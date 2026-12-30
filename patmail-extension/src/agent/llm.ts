import { agentConnectionIssue, agentEndpointIssue, effectiveAgentApiKey, resolveFallbackConfig, type AgentConfig } from './config'
import {
  bgNetContext,
  buildNetworkTelemetryEvent,
  emitTelemetryEvent,
  getUnambiguousActiveRunContext,
  normalizeNetworkObservation,
  runWithBypassedNetworkObserver,
  type NetworkCorrelationContext,
} from '../telemetry'

function resolveLlmTelemetryContext(): NetworkCorrelationContext | undefined {
  const swCtx = bgNetContext.getUnambiguousSwContext()
  if (swCtx) return swCtx
  const active = getUnambiguousActiveRunContext()
  if (!active) return undefined
  return {
    workflowId: active.workflowId,
    runId: active.runId,
    traceId: active.traceId,
    attemptId: active.attemptId,
    contextSource: 'active',
  }
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } }

/** OpenAI 兼容的对话消息。tool 相关字段供后续 agent 循环使用。 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  toolCallId?: string
  toolCalls?: AssistantToolCall[]
}

/** 支持图文多模态 content 数组的对话消息。 */
export interface MultimodalChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | ChatContentPart[]
  toolCallId?: string
  toolCalls?: AssistantToolCall[]
}

export interface AssistantToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface ToolSchema {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

export interface ChatChoice {
  content: string
  /** 思考链。只有设置里打开思考模式时才展示。 */
  reasoning: string
  finishReason: string
  toolCalls: AssistantToolCall[]
}

export interface ChatUsage {
  promptTokens: number
  completionTokens: number
}

export interface ChatOutcome {
  choices: ChatChoice[]
  usage: ChatUsage | null
  raw: unknown
}

/** 服务端回传的 model 优先。没有这一栏时，用这次实际发出去的模型名。 */
export function servedModel(outcome: ChatOutcome, requested: string): string {
  const raw = outcome.raw
  if (typeof raw === 'object' && raw !== null) {
    const name = (raw as Record<string, unknown>).model
    if (typeof name === 'string' && name.trim()) return name.trim().slice(0, 200)
  }
  return requested.trim().slice(0, 200)
}

export type LlmFailureKind = 'rate_limit' | 'upstream' | 'transient' | 'auth' | 'overflow' | 'timeout' | 'other'

export class LlmError extends Error {
  readonly code: 'NETWORK_ERROR' | 'REQUEST_TIMEOUT' | 'HTTP_ERROR' | 'INVALID_RESPONSE'
  readonly status?: number

  constructor(code: LlmError['code'], message: string, status?: number) {
    super(message)
    this.code = code
    this.status = status
  }
}

/** 502 一类网关失败可以再试，认证失败不试。连不上时由备用模型接手，不在这里换。 */
export function llmFailureKind(error: LlmError): LlmFailureKind {
  if (error.code === 'REQUEST_TIMEOUT') return 'timeout'
  if (error.status === 429) return 'rate_limit'
  if (error.status === 502 || error.status === 503 || error.status === 504) return 'upstream'
  if (error.code === 'NETWORK_ERROR') return 'transient'
  if (error.status === 401 || error.status === 403) return 'auth'
  if (error.status === 413 || /context length|maximum context|too many tokens|context_length_exceeded/i.test(error.message)) return 'overflow'
  return 'other'
}

/** 小米 MiMo 用 thinking / api-key；本地 Qwen 用 chat_template_kwargs。 */
export function modelDialect(config: Pick<AgentConfig, 'baseUrl'>): 'qwen' | 'mimo' {
  try {
    if (new URL(config.baseUrl).hostname === 'api.xiaomimimo.com') return 'mimo'
  } catch {
    // 地址不合法时仍按主模型的请求格式发。
  }
  return 'qwen'
}

/** 只有用户主动停止和上下文超长不触发避退；其余故障均尝试切换备用模型。 */
export function isFailoverEligible(error: LlmError): boolean {
  if (error.message === '已停下。') return false
  if (llmFailureKind(error) === 'overflow') return false
  return true
}

export interface FailoverNotice {
  from: AgentConfig
  to: AgentConfig
  error: LlmError
}

export interface ChatWithFallbackOutcome extends ChatOutcome {
  activeConfig: AgentConfig
  usedFallback: boolean
  fallbackReason?: string
}

export interface ChatDelta {
  reasoning: string
  content: string
}

export interface ChatOptions {
  messages: ChatMessage[]
  tools?: ToolSchema[]
  temperature?: number
  responseFormat?: { type: 'json_object' }
  timeoutMs?: number
  fetcher?: typeof fetch
  signal?: AbortSignal
  /** 有这个回调时走流式响应，思考链会边生成边送回来。 */
  onDelta?: (partial: ChatDelta) => void
}

export function redactModelCredentials(text: string, apiKey: string): string {
  const scrubbed = apiKey ? text.replaceAll(apiKey, '[已隐藏]') : text
  return scrubbed
    .replace(/(^|[\r\n])(\s*(?:authorization|cookie|set-cookie|x-api-key|api-key)\s*:)\s*[^\r\n]*/gi, '$1$2 [已隐藏]')
    .replace(/("(?:authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password)"\s*:\s*")((?:\\.|[^"\\])*)"/gi, '$1[已隐藏]"')
}

function redactMessageContent(content: string | ChatContentPart[], apiKey: string): string | ChatContentPart[] {
  if (typeof content === 'string') return redactModelCredentials(content, apiKey)
  return content.map((part): ChatContentPart => {
    if (part.type === 'text') {
      return { type: 'text', text: redactModelCredentials(part.text, apiKey) }
    }
    const url = part.image_url.url
    if (url.startsWith('data:image/')) {
      return part.image_url.detail
        ? { type: 'image_url', image_url: { url, detail: part.image_url.detail } }
        : { type: 'image_url', image_url: { url } }
    }
    const redactedUrl = redactModelCredentials(url, apiKey)
    return part.image_url.detail
      ? { type: 'image_url', image_url: { url: redactedUrl, detail: part.image_url.detail } }
      : { type: 'image_url', image_url: { url: redactedUrl } }
  })
}

function redactChoice(choice: ChatDelta, apiKey: string): ChatDelta {
  return {
    content: redactModelCredentials(choice.content, apiKey),
    reasoning: redactModelCredentials(choice.reasoning, apiKey),
  }
}

function redactToolCalls(calls: AssistantToolCall[], apiKey: string): AssistantToolCall[] {
  return calls.map(call => ({
    ...call, function: { ...call.function, arguments: redactModelCredentials(call.function.arguments, apiKey) },
  }))
}

function endpointOf(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  return `${trimmed}/chat/completions`
}

function requestHeaders(config: Pick<AgentConfig, 'baseUrl'>, apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    // 本地端点用 x-api-key；小米端点用 api-key。Bearer 两边都带。
    'x-api-key': apiKey,
    ...(modelDialect(config) === 'mimo' ? { 'api-key': apiKey } : {}),
    Authorization: `Bearer ${apiKey}`,
    Accept: 'text/event-stream, application/json'
  }
}

function completionLimit(config: AgentConfig): Record<string, unknown> {
  if (config.maxTokens <= 0) return {}
  return modelDialect(config) === 'mimo'
    ? { max_completion_tokens: config.maxTokens }
    : { max_tokens: config.maxTokens }
}

function thinkingBody(config: AgentConfig): Record<string, unknown> {
  if (modelDialect(config) === 'mimo') return { thinking: { type: config.thinking ? 'enabled' : 'disabled' } }
  // Qwen3 系用这个字段开关思考链。关掉时必须显式传 false，只省略字段时服务端仍可能在想。
  return { chat_template_kwargs: { enable_thinking: config.thinking } }
}

interface ToolDraft { id: string; name: string; arguments: string }

function draftsToCalls(tools: ToolDraft[]): AssistantToolCall[] {
  return tools.filter(tool => tool.id && tool.name).map(tool => ({
    id: tool.id,
    type: 'function' as const,
    function: { name: tool.name, arguments: tool.arguments }
  }))
}

function absorbToolDelta(tools: ToolDraft[], raw: unknown): void {
  if (!Array.isArray(raw)) return
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const index = typeof record.index === 'number' ? record.index : tools.length
    const current = tools[index] ?? { id: '', name: '', arguments: '' }
    if (typeof record.id === 'string' && record.id) current.id = record.id
    const fn = record.function
    if (typeof fn === 'object' && fn !== null) {
      const call = fn as Record<string, unknown>
      if (typeof call.name === 'string') current.name += call.name
      if (typeof call.arguments === 'string') current.arguments += call.arguments
    }
    tools[index] = current
  }
}

function choiceFromPayload(parsed: unknown): ChatChoice {
  const record = parsed as Record<string, unknown>
  if (!Array.isArray(record.choices) || record.choices.length === 0) {
    throw new LlmError('INVALID_RESPONSE', '模型服务响应里没有 choices。')
  }
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- 存量豁免：外部 XML/JSON any 数据流，类型收口待后续
  const first = record.choices[0]
  const choice = (typeof first === 'object' && first !== null ? first : {}) as Record<string, unknown>
  const message = (typeof choice.message === 'object' && choice.message !== null ? choice.message : {}) as Record<string, unknown>
  return {
    content: typeof message.content === 'string' ? message.content : '',
    reasoning: typeof message.reasoning_content === 'string' ? message.reasoning_content : '',
    finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : '',
    toolCalls: parseToolCalls(message.tool_calls)
  }
}

/** 读 OpenAI 兼容的 SSE。服务端如果仍回整段 JSON，也按整段解析。 */
async function readChatStream(response: Response, onDelta: (partial: ChatDelta) => void): Promise<ChatChoice> {
  const reader = response.body?.getReader()
  if (!reader) return choiceFromPayload(JSON.parse(await response.text()))
  const decoder = new TextDecoder()
  let buffer = ''
  let sawEvent = false
  const choice: ChatChoice = { content: '', reasoning: '', finishReason: '', toolCalls: [] }
  const tools: ToolDraft[] = []
  const emit = (): void => onDelta({ reasoning: choice.reasoning, content: choice.content })
  const applyEvent = (data: string): void => {
    if (!data || data === '[DONE]') return
    const parsed = JSON.parse(data) as Record<string, unknown>
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- 存量豁免：外部 XML/JSON any 数据流，类型收口待后续
    const first = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined
    const row = (typeof first === 'object' && first !== null ? first : {}) as Record<string, unknown>
    const delta = (typeof row.delta === 'object' && row.delta !== null ? row.delta : {}) as Record<string, unknown>
    if (typeof delta.reasoning_content === 'string') choice.reasoning += delta.reasoning_content
    else if (typeof delta.reasoning === 'string') choice.reasoning += delta.reasoning
    if (typeof delta.content === 'string') choice.content += delta.content
    if (typeof row.finish_reason === 'string' && row.finish_reason) choice.finishReason = row.finish_reason
    absorbToolDelta(tools, delta.tool_calls)
    emit()
  }
  const takeLine = (line: string): void => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return
    sawEvent = true
    applyEvent(trimmed.slice(5).trim())
  }
  while (true) {
    const step = await reader.read()
    if (step.done) break
    buffer += decoder.decode(step.value, { stream: true })
    if (!sawEvent && buffer.trimStart().startsWith('{')) {
      while (true) {
        const rest = await reader.read()
        if (rest.done) break
        buffer += decoder.decode(rest.value, { stream: true })
      }
      const whole = choiceFromPayload(JSON.parse(buffer))
      onDelta({ reasoning: whole.reasoning, content: whole.content })
      return whole
    }
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) takeLine(line)
  }
  if (buffer.trim()) takeLine(buffer)
  if (!sawEvent && buffer.trim().startsWith('{')) {
    const whole = choiceFromPayload(JSON.parse(buffer))
    onDelta({ reasoning: whole.reasoning, content: whole.content })
    return whole
  }
  choice.toolCalls = draftsToCalls(tools)
  return choice
}

function parseToolCalls(raw: unknown): AssistantToolCall[] {
  if (!Array.isArray(raw)) return []
  const calls: AssistantToolCall[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const functionPart = record.function
    if (typeof record.id !== 'string' || typeof functionPart !== 'object' || functionPart === null) continue
    const fn = functionPart as Record<string, unknown>
    if (typeof fn.name !== 'string' || typeof fn.arguments !== 'string') continue
    calls.push({ id: record.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } })
  }
  return calls
}

/** 单次（非流式）chat/completions 调用。地址与密钥只来自后台读取的配置。 */
export async function chatCompletion(config: AgentConfig, options: ChatOptions): Promise<ChatOutcome> {
  return runChatCompletion(config, options)
}

/** 支持图文多模态 content 数组（text + image_url）的 chat/completions 调用。 */
export async function chatCompletionMultimodal(
  config: AgentConfig,
  options: Omit<ChatOptions, 'messages'> & { messages: MultimodalChatMessage[] }
): Promise<ChatOutcome> {
  return runChatCompletion(config, options)
}

/** 主模型失效时自动避退路由到配置中的备用模型（默认小米 MiMo）。 */
export async function chatCompletionWithFallback(
  config: AgentConfig,
  options: ChatOptions & { onFallback?: (notice: FailoverNotice) => void }
): Promise<ChatWithFallbackOutcome> {
  return runWithFallback(config, options)
}

/** 支持图文多模态的主备容灾调用。 */
export async function chatCompletionMultimodalWithFallback(
  config: AgentConfig,
  options: Omit<ChatOptions, 'messages'> & { messages: MultimodalChatMessage[]; onFallback?: (notice: FailoverNotice) => void }
): Promise<ChatWithFallbackOutcome> {
  return runWithFallback(config, options)
}

async function runWithFallback(
  config: AgentConfig,
  options: Omit<ChatOptions, 'messages'> & {
    messages: Array<ChatMessage | MultimodalChatMessage>
    onFallback?: (notice: FailoverNotice) => void
  }
): Promise<ChatWithFallbackOutcome> {
  try {
    const outcome = await runChatCompletion(config, options)
    return { ...outcome, activeConfig: config, usedFallback: false }
  } catch (error) {
    if (!(error instanceof LlmError)) throw error
    if (options.signal?.aborted || !isFailoverEligible(error)) {
      throw error
    }
    const fallback = resolveFallbackConfig(config)
    if (!fallback) {
      throw error
    }
    emitTelemetryEvent({
      eventType: 'agent.model.failover',
      eventClass: 'diagnostic',
      severity: 'warning',
      source: 'background',
      attributes: { module: 'agent-llm', model: config.model, fallbackModel: fallback.model, failoverReason: error.code },
      outcome: { status: 'recovered', errorCategory: 'MODEL_ERROR', errorCode: error.code },
    })
    options.onFallback?.({ from: config, to: fallback, error })
    try {
      const outcome = await runChatCompletion(fallback, options)
      return { ...outcome, activeConfig: fallback, usedFallback: true, fallbackReason: error.message }
    } catch (fallbackError) {
      if (fallbackError instanceof LlmError) {
        if (options.signal?.aborted || fallbackError.message === '已停下。') throw fallbackError
        throw new LlmError(
          fallbackError.code,
          `主模型（${config.model}）不可用：${error.message}；备用模型（${fallback.model}）也失败：${fallbackError.message}`,
          fallbackError.status
        )
      }
      throw fallbackError
    }
  }
}

function extractModelIds(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null) return []
  const record = payload as Record<string, unknown>
  const rawList = Array.isArray(record.data) ? record.data : (Array.isArray(record.models) ? record.models : [])
  const seen = new Set<string>()
  const ids: string[] = []
  for (const item of rawList) {
    let raw = ''
    if (typeof item === 'string') raw = item
    else if (typeof item === 'object' && item !== null) {
      const entry = item as Record<string, unknown>
      if (typeof entry.id === 'string') raw = entry.id
      else if (typeof entry.name === 'string') raw = entry.name
    }
    const trimmed = raw.trim().slice(0, 200)
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    ids.push(trimmed)
    if (ids.length >= 200) break
  }
  return ids
}

/** 热载模型列表（GET /models）。 */
export async function listModels(
  config: Pick<AgentConfig, 'baseUrl' | 'apiKey' | 'model'>,
  options: { timeoutMs?: number; fetcher?: typeof fetch; signal?: AbortSignal } = {}
): Promise<string[]> {
  if (options.signal?.aborted) throw new LlmError('REQUEST_TIMEOUT', '已停下。')
  const baseUrl = config.baseUrl.trim().replace(/\/+$/, '')
  const issue = agentEndpointIssue({ ...config, baseUrl })
  if (issue) throw new LlmError('HTTP_ERROR', issue, 403)
  const apiKey = effectiveAgentApiKey({ ...config, baseUrl })
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis)
  const controller = new AbortController()
  let timedOut = false
  const onExternalAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onExternalAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, options.timeoutMs ?? 10_000)
  const reqUrl = `${baseUrl}/models`
  const reqStartMs = Date.now()
  const llmCtx = resolveLlmTelemetryContext()
  let reqStatus: number | null = null
  let reqErrKind: 'timeout' | 'aborted' | 'network' | 'http_error' | null = null
  let reqErrCode: string | undefined
  try {
    const response = await runWithBypassedNetworkObserver(() =>
      fetcher(reqUrl, {
        method: 'GET',
        headers: {
          ...requestHeaders({ baseUrl }, apiKey),
          Accept: 'application/json'
        },
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal
      }),
    )
    reqStatus = response.status
    if (!response.ok) {
      reqErrKind = 'http_error'
      reqErrCode = `HTTP_${response.status}`
      throw new LlmError('HTTP_ERROR', `模型列表服务返回 HTTP ${response.status}。`, response.status)
    }
    const body = await response.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      reqErrKind = 'http_error'
      reqErrCode = 'INVALID_RESPONSE'
      throw new LlmError('INVALID_RESPONSE', '模型列表响应不是有效 JSON。')
    }
    return extractModelIds(parsed).map(id => redactModelCredentials(id, apiKey))
  } catch (error) {
    if (error instanceof LlmError) {
      if (!reqErrKind) {
        reqErrKind = error.code === 'REQUEST_TIMEOUT' ? 'timeout' : error.code === 'NETWORK_ERROR' ? 'network' : 'http_error'
        reqErrCode = error.code
      }
      throw error
    }
    if (options.signal?.aborted && !timedOut) {
      reqErrKind = 'aborted'
      reqErrCode = 'USER_CANCELLED'
      throw new LlmError('REQUEST_TIMEOUT', '已停下。')
    }
    if (timedOut) {
      reqErrKind = 'timeout'
      reqErrCode = 'REQUEST_TIMEOUT'
      throw new LlmError('REQUEST_TIMEOUT', '拉取模型列表超时。')
    }
    if (controller.signal.aborted) {
      reqErrKind = 'aborted'
      reqErrCode = 'ABORTED'
      throw new LlmError('REQUEST_TIMEOUT', '拉取模型列表已取消。')
    }
    reqErrKind = 'network'
    reqErrCode = 'NETWORK_ERROR'
    throw new LlmError('NETWORK_ERROR', '无法连接模型列表接口，请检查地址、密钥和网络。')
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
    const norm = normalizeNetworkObservation({
      method: 'GET',
      url: reqUrl,
      status: reqStatus,
      durationMs: Math.max(0, Date.now() - reqStartMs),
      errorKind: reqErrKind,
      errorCode: reqErrCode,
      transport: 'llm-fetch',
      provider: modelDialect({ baseUrl }),
      model: config.model,
    })
    if (norm) emitTelemetryEvent(buildNetworkTelemetryEvent(norm, 'background', llmCtx))
  }
}

async function runChatCompletion(
  config: AgentConfig,
  options: Omit<ChatOptions, 'messages'> & { messages: Array<ChatMessage | MultimodalChatMessage> }
): Promise<ChatOutcome> {
  if (options.signal?.aborted) throw new LlmError('REQUEST_TIMEOUT', '已停下。')
  const issue = agentConnectionIssue(config)
  if (issue) throw new LlmError('HTTP_ERROR', issue, 403)
  const apiKey = effectiveAgentApiKey(config)
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis)
  const controller = new AbortController()
  let timedOut = false
  const onExternalAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onExternalAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, options.timeoutMs ?? 120_000)
  const reqUrl = endpointOf(config.baseUrl)
  const reqStartMs = Date.now()
  const llmCtx = resolveLlmTelemetryContext()
  let reqStatus: number | null = null
  let reqErrKind: 'timeout' | 'aborted' | 'network' | 'http_error' | null = null
  let reqErrCode: string | undefined
  try {
    const response = await runWithBypassedNetworkObserver(() =>
      fetcher(reqUrl, {
        method: 'POST',
        headers: requestHeaders(config, apiKey),
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        body: JSON.stringify({
          model: redactModelCredentials(config.model, apiKey),
          messages: options.messages.map(message => ({
            role: message.role,
            content: redactMessageContent(message.content, apiKey),
            ...(message.toolCallId === undefined ? {} : { tool_call_id: message.toolCallId }),
            ...(message.toolCalls === undefined || message.toolCalls.length === 0 ? {} : {
              tool_calls: redactToolCalls(message.toolCalls, apiKey).map(call => ({
                id: call.id, type: call.type,
                function: call.function,
              }))
            })
          })),
          ...(options.tools === undefined || options.tools.length === 0 ? {} : { tools: options.tools }),
          ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
          ...(options.responseFormat ? { response_format: options.responseFormat } : {}),
          ...completionLimit(config),
          ...thinkingBody(config),
          ...(options.onDelta ? { stream: true } : {})
        }),
        signal: controller.signal
      }),
    )
    reqStatus = response.status
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      const contextLimit = response.status === 400 && /context length|maximum context|too many tokens|context_length_exceeded/i.test(body)
      reqErrKind = 'http_error'
      reqErrCode = contextLimit ? 'HTTP_413' : `HTTP_${response.status}`
      throw new LlmError('HTTP_ERROR', `模型服务返回 HTTP ${response.status}。`, contextLimit ? 413 : response.status)
    }
    if (options.onDelta && response.body) {
      const choice = await readChatStream(response, delta => options.onDelta?.(redactChoice(delta, apiKey)))
      return { choices: [{ ...choice, ...redactChoice(choice, apiKey), toolCalls: redactToolCalls(choice.toolCalls, apiKey) }], usage: null, raw: null }
    }
    const body = await response.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      reqErrKind = 'http_error'
      reqErrCode = 'INVALID_RESPONSE'
      throw new LlmError('INVALID_RESPONSE', '模型服务响应不是有效 JSON。')
    }
    const record = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
    if (!Array.isArray(record.choices) || record.choices.length === 0) {
      reqErrKind = 'http_error'
      reqErrCode = 'INVALID_RESPONSE'
      throw new LlmError('INVALID_RESPONSE', '模型服务响应里没有 choices。')
    }
    const usageRaw = record.usage
    const usage = typeof usageRaw === 'object' && usageRaw !== null &&
      typeof (usageRaw as Record<string, unknown>).prompt_tokens === 'number' &&
      typeof (usageRaw as Record<string, unknown>).completion_tokens === 'number'
      ? { promptTokens: (usageRaw as Record<string, number>).prompt_tokens, completionTokens: (usageRaw as Record<string, number>).completion_tokens }
      : null
    const choices = (record.choices as unknown[]).map((item): ChatChoice => {
      const choice = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>
      const message = (typeof choice.message === 'object' && choice.message !== null ? choice.message : {}) as Record<string, unknown>
      const content = typeof message.content === 'string' ? message.content : ''
      const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : ''
      return {
        ...redactChoice({ content, reasoning }, apiKey),
        finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : '',
        toolCalls: redactToolCalls(parseToolCalls(message.tool_calls), apiKey)
      }
    })
    return { choices, usage, raw: { model: typeof record.model === 'string' ? redactModelCredentials(record.model, apiKey) : undefined } }
  } catch (error) {
    if (error instanceof LlmError) {
      if (!reqErrKind) {
        reqErrKind = error.code === 'REQUEST_TIMEOUT' ? 'timeout' : error.code === 'NETWORK_ERROR' ? 'network' : 'http_error'
        reqErrCode = error.code
      }
      throw error
    }
    if (options.signal?.aborted && !timedOut) {
      reqErrKind = 'aborted'
      reqErrCode = 'USER_CANCELLED'
      throw new LlmError('REQUEST_TIMEOUT', '已停下。')
    }
    if (timedOut) {
      reqErrKind = 'timeout'
      reqErrCode = 'REQUEST_TIMEOUT'
      throw new LlmError('REQUEST_TIMEOUT', '模型服务请求超时。')
    }
    if (controller.signal.aborted) {
      reqErrKind = 'aborted'
      reqErrCode = 'ABORTED'
      throw new LlmError('REQUEST_TIMEOUT', '模型服务请求已取消。')
    }
    reqErrKind = 'network'
    reqErrCode = 'NETWORK_ERROR'
    throw new LlmError('NETWORK_ERROR', '无法连接模型服务，请检查地址、密钥和网络。')
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
    const norm = normalizeNetworkObservation({
      method: 'POST',
      url: reqUrl,
      status: reqStatus,
      durationMs: Math.max(0, Date.now() - reqStartMs),
      errorKind: reqErrKind,
      errorCode: reqErrCode,
      transport: 'llm-fetch',
      provider: modelDialect(config),
      model: config.model,
    })
    if (norm) emitTelemetryEvent(buildNetworkTelemetryEvent(norm, 'background', llmCtx))
  }
}
