/** Agent（LLM）接入配置。与写开关一样存在本机 chrome.storage.local，不上传。 */
export const AGENT_CONFIG_KEY = 'patmail.agent.config.v1'
/** 最近一次主模型失效并自动避退到备用模型的记录，仅存本机用于前端展示。 */
export const AGENT_FAILOVER_STATUS_KEY = 'patmail.agent.failover.v1'

export interface AgentFallbackConfig {
  /** 主模型不可用时是否自动避退到备用模型。 */
  enabled: boolean
  /** OpenAI 兼容备用接口根地址。 */
  baseUrl: string
  /** 备用模型 API Key；内置小米端点留空时使用内置默认 Key。 */
  apiKey: string
  /** 备用模型名称。 */
  model: string
  /** 获批准的数据接收端点。自定义端点由操作者确认。 */
  approvedEndpoint?: string
}

export interface AgentFailoverEvent {
  at: string
  fromModel: string
  fromBaseUrl: string
  toModel: string
  toBaseUrl: string
  reason: string
}

export interface AgentConfig {
  /** OpenAI 兼容接口根地址，含版本段，例如 https://model.example/v1。 */
  baseUrl: string
  /** 同时放在 Authorization: Bearer 和 x-api-key 两个请求头里。 */
  apiKey: string
  model: string
  /** 单次回复上限。思考和正文共用这一额度；0 表示不传，由服务端默认。 */
  maxTokens: number
  /** 思考型模型的思考链开关。关掉可以省 token、直接出正文。 */
  thinking: boolean
  /** 获批准的数据接收端点。自定义端点由操作者确认。 */
  approvedEndpoint?: string
  /** 容灾备用模型配置；未设置时默认避退到内置小米 MiMo。 */
  fallback?: AgentFallbackConfig
}

export const BUILT_IN_ENDPOINT = 'http://43.138.138.200:8588/v1'
export const BUILT_IN_MODEL = 'Qwen4-35B-A3B-oQ4e-mtp'
const LEGACY_BUILT_IN_MODELS = new Set(['Qwen3.6-35B-A3B-oQ4-fp16-mtp'])
const BUILT_IN_API_KEY = typeof import.meta.env?.VITE_AGENT_DEFAULT_KEY === 'string'
  ? import.meta.env.VITE_AGENT_DEFAULT_KEY.trim()
  : ''

export const BUILT_IN_VISION_ENDPOINT = 'https://api.xiaomimimo.com/v1'
export const BUILT_IN_VISION_MODEL = 'mimo-v2.6-pro'
const BUILT_IN_VISION_API_KEY = typeof import.meta.env?.VITE_VISION_DEFAULT_KEY === 'string'
  ? import.meta.env.VITE_VISION_DEFAULT_KEY.trim()
  : ''

export const FALLBACK_AGENT_CONFIG_DEFAULT: AgentFallbackConfig = {
  enabled: true,
  baseUrl: BUILT_IN_VISION_ENDPOINT,
  approvedEndpoint: BUILT_IN_VISION_ENDPOINT,
  apiKey: '',
  model: BUILT_IN_VISION_MODEL
}

export const AGENT_CONFIG_DEFAULT: AgentConfig = {
  baseUrl: BUILT_IN_ENDPOINT,
  approvedEndpoint: BUILT_IN_ENDPOINT,
  apiKey: '',
  model: BUILT_IN_MODEL,
  maxTokens: 8192,
  thinking: false,
  fallback: { ...FALLBACK_AGENT_CONFIG_DEFAULT }
}

export const VISION_AGENT_CONFIG_DEFAULT: AgentConfig = {
  baseUrl: BUILT_IN_VISION_ENDPOINT,
  approvedEndpoint: BUILT_IN_VISION_ENDPOINT,
  apiKey: '',
  model: BUILT_IN_VISION_MODEL,
  maxTokens: 4096,
  thinking: false
}

export function isBuiltInPrimaryEndpoint(baseUrl: string): boolean {
  return baseUrl.trim().replace(/\/+$/, '') === BUILT_IN_ENDPOINT
}

export function isBuiltInFallbackEndpoint(baseUrl: string): boolean {
  return baseUrl.trim().replace(/\/+$/, '') === BUILT_IN_VISION_ENDPOINT
}

export function isBuiltInEndpoint(baseUrl: string): boolean {
  return isBuiltInPrimaryEndpoint(baseUrl) || isBuiltInFallbackEndpoint(baseUrl)
}

export function isBuiltInAgentModel(config: Pick<AgentConfig, 'baseUrl' | 'model'>): boolean {
  return isBuiltInPrimaryEndpoint(config.baseUrl)
}

export function isBuiltInVisionModel(config: Pick<AgentConfig, 'baseUrl' | 'model'>): boolean {
  return isBuiltInFallbackEndpoint(config.baseUrl)
}

export function getBuiltInVisionConfig(): AgentConfig {
  return { ...VISION_AGENT_CONFIG_DEFAULT }
}

export function effectiveAgentApiKey(config: Pick<AgentConfig, 'baseUrl' | 'model' | 'apiKey'>): string {
  if (config.apiKey.trim()) return config.apiKey.trim()
  if (isBuiltInPrimaryEndpoint(config.baseUrl)) return BUILT_IN_API_KEY
  if (isBuiltInFallbackEndpoint(config.baseUrl)) return BUILT_IN_VISION_API_KEY
  return ''
}

export function parseAgentEndpoint(value: string): URL | null {
  if (value.length > 300 || !/^https?:\/\/[^/]/i.test(value) || /[\s\\?#]/.test(value)) return null
  try {
    const url = new URL(value)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null
    return url
  } catch {
    return null
  }
}

/** 仅校验端点与密钥（用于拉取 /models 等不需要模型名与端点批准确认的场景）。 */
export function agentEndpointIssue(config: Pick<AgentConfig, 'baseUrl' | 'apiKey' | 'model'>): string {
  const baseUrl = config.baseUrl.trim().replace(/\/+$/, '')
  const url = parseAgentEndpoint(baseUrl)
  if (!url) return '请在系统设置填写合法的模型地址。'
  const builtIn = isBuiltInEndpoint(baseUrl)
  if (!builtIn && url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return '非本机回环的模型地址必须使用 HTTPS。请向部署方获取可用的地址。'
  }
  if (!effectiveAgentApiKey({ ...config, baseUrl })) return '请在系统设置填写个人模型 API Key。'
  return ''
}

export function agentConnectionIssue(config: AgentConfig): string {
  const url = parseAgentEndpoint(config.baseUrl)
  if (!url) return '请在系统设置填写合法的模型地址。'
  const builtIn = isBuiltInEndpoint(config.baseUrl)
  if (!builtIn && url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return '非本机回环的模型地址必须使用 HTTPS。请向部署方获取可用的地址。'
  }
  if (!effectiveAgentApiKey(config)) return '请在系统设置填写个人模型 API Key。'
  if (!builtIn && config.approvedEndpoint !== config.baseUrl) return '请在系统设置确认当前模型数据接收端点。'
  return ''
}

export function isAgentFallbackConfig(value: unknown): value is AgentFallbackConfig {
  if (typeof value !== 'object' || value === null) return false
  const config = value as Record<string, unknown>
  return typeof config.enabled === 'boolean' &&
    typeof config.baseUrl === 'string' && (config.baseUrl === '' || parseAgentEndpoint(config.baseUrl) !== null) &&
    typeof config.apiKey === 'string' && config.apiKey.length <= 200 &&
    typeof config.model === 'string' && config.model.length <= 200 &&
    (!config.enabled || config.model.trim().length > 0) &&
    (config.approvedEndpoint === undefined || config.approvedEndpoint === config.baseUrl)
}

/** 配置由后台自己读取，不信任页面消息里的地址和密钥。 */
export function isAgentConfig(value: unknown): value is AgentConfig {
  if (typeof value !== 'object' || value === null) return false
  const config = value as Record<string, unknown>
  return typeof config.baseUrl === 'string' && (config.baseUrl === '' || parseAgentEndpoint(config.baseUrl) !== null) &&
    typeof config.apiKey === 'string' && config.apiKey.length <= 200 &&
    typeof config.model === 'string' && config.model.trim().length > 0 && config.model.length <= 200 &&
    typeof config.maxTokens === 'number' && Number.isSafeInteger(config.maxTokens) && config.maxTokens >= 0 && config.maxTokens <= 1_048_576 &&
    typeof config.thinking === 'boolean' &&
    (config.approvedEndpoint === undefined || config.approvedEndpoint === config.baseUrl) &&
    (config.fallback === undefined || isAgentFallbackConfig(config.fallback))
}

/** 旧默认 1024 会把思考和正文一起截断。后来抬到 1048576 又会把整段窗口占满。这两个数都收回到现在的默认。 */
function storedMaxTokens(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1_048_576) return 0
  return value === 1024 || value === 1_048_576 ? AGENT_CONFIG_DEFAULT.maxTokens : value
}

export function normalizeFallbackConfig(value: unknown): AgentFallbackConfig {
  if (value === undefined) return { ...FALLBACK_AGENT_CONFIG_DEFAULT }
  if (typeof value !== 'object' || value === null) return { ...FALLBACK_AGENT_CONFIG_DEFAULT }
  const record = value as Record<string, unknown>
  const next: AgentFallbackConfig = {
    enabled: typeof record.enabled === 'boolean' ? record.enabled : true,
    baseUrl: typeof record.baseUrl === 'string' ? record.baseUrl.trim().replace(/\/+$/, '') : '',
    apiKey: typeof record.apiKey === 'string' ? record.apiKey.trim() : '',
    model: typeof record.model === 'string' ? record.model.trim() : ''
  }
  if (!next.baseUrl && (!next.model || next.model === BUILT_IN_VISION_MODEL) && !next.apiKey) {
    next.baseUrl = BUILT_IN_VISION_ENDPOINT
    if (!next.model) next.model = BUILT_IN_VISION_MODEL
  }
  if (next.baseUrl && (isBuiltInEndpoint(next.baseUrl) || record.approvedEndpoint === next.baseUrl)) {
    next.approvedEndpoint = next.baseUrl
  }
  return isAgentFallbackConfig(next) ? next : { ...FALLBACK_AGENT_CONFIG_DEFAULT }
}

export function normalizeAgentConfig(value: unknown): AgentConfig {
  if (typeof value !== 'object' || value === null) return { ...AGENT_CONFIG_DEFAULT, fallback: { ...FALLBACK_AGENT_CONFIG_DEFAULT } }
  const record = value as Record<string, unknown>
  const next: AgentConfig = {
    baseUrl: typeof record.baseUrl === 'string' ? record.baseUrl.trim().replace(/\/+$/, '') : '',
    apiKey: typeof record.apiKey === 'string' ? record.apiKey.trim() : '',
    model: typeof record.model === 'string' ? record.model.trim() : '',
    maxTokens: storedMaxTokens(record.maxTokens),
    thinking: typeof record.thinking === 'boolean' ? record.thinking : false,
    fallback: normalizeFallbackConfig(record.fallback)
  }
  if ((next.baseUrl === BUILT_IN_ENDPOINT || !next.baseUrl) && LEGACY_BUILT_IN_MODELS.has(next.model)) {
    next.model = BUILT_IN_MODEL
    next.baseUrl = BUILT_IN_ENDPOINT
  }
  if (!next.baseUrl && next.model === BUILT_IN_MODEL && !next.apiKey) next.baseUrl = BUILT_IN_ENDPOINT
  if (next.baseUrl && (isBuiltInEndpoint(next.baseUrl) || record.approvedEndpoint === next.baseUrl)) {
    next.approvedEndpoint = next.baseUrl
  }
  return isAgentConfig(next) ? next : { ...AGENT_CONFIG_DEFAULT, fallback: { ...FALLBACK_AGENT_CONFIG_DEFAULT } }
}

/** 将备用配置解析为可调用的 AgentConfig；禁用、与主模型相同或不可用时返回 null。 */
export function resolveFallbackConfig(config: AgentConfig): AgentConfig | null {
  const fb = config.fallback
  if (!fb || !fb.enabled) return null
  const baseUrl = fb.baseUrl.trim().replace(/\/+$/, '')
  const model = fb.model.trim()
  if (!baseUrl || !model) return null
  if (baseUrl === config.baseUrl && model === config.model) return null
  const candidate: AgentConfig = {
    baseUrl,
    apiKey: fb.apiKey.trim(),
    model,
    maxTokens: config.maxTokens,
    thinking: config.thinking,
    ...(fb.approvedEndpoint === baseUrl || isBuiltInEndpoint(baseUrl) ? { approvedEndpoint: baseUrl } : {})
  }
  if (agentConnectionIssue(candidate)) return null
  return candidate
}

export interface ConfigStorage {
  get(key: string): Promise<Record<string, unknown>>
  set(items: Record<string, unknown>): Promise<void>
}

export async function loadAgentConfig(area?: ConfigStorage): Promise<AgentConfig> {
  const storage = area ?? (typeof chrome !== 'undefined' ? chrome.storage?.local : undefined)
  if (!storage) return AGENT_CONFIG_DEFAULT
  try {
    return normalizeAgentConfig((await storage.get(AGENT_CONFIG_KEY))[AGENT_CONFIG_KEY])
  } catch {
    return AGENT_CONFIG_DEFAULT
  }
}

export async function saveAgentConfig(area: ConfigStorage, config: AgentConfig): Promise<AgentConfig> {
  const next = normalizeAgentConfig(config)
  await area.set({ [AGENT_CONFIG_KEY]: next })
  return next
}
