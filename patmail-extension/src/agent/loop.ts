import { HAGUE_ARBITRATION_SYSTEM, type HAGUE_ARBITRATION_SKILL } from './hague-skill'
import { activityDetail } from './trace'
import { effectiveAgentApiKey, type AgentConfig } from './config'
import { chatCompletion, LlmError, llmFailureKind, redactModelCredentials, type AssistantToolCall, type ChatChoice, type ChatMessage, type ChatOutcome } from './llm'
import { applySummary, contextChars, dropOldTurns, factsForPrompt, foldDigest, modelAnswer, needsCompression, OVERFLOW_RETRY_CHARS, projectOldToolText, splitForCompression, trimToolResults, visibleHistory, type AgentMemoryState, type AgentWork, type MemoryTurn } from './memory'
import { readArbitrationDecisions } from '../customer/pct-workbook'
import { planFromCalls, remainingWork, type WorkStep } from './plan'
import { resolveSlash } from './slash'
import { agentToolSchemas, executeAgentTool, type ToolContext } from './tools'
import { DIGEST_MISS_LIMIT, MAX_NUDGES, RATE_LIMIT_BACKOFF_MS, STEP_LIMIT_REPLY, UNKNOWN_STOP_AT, WRAP_NOTE, asksToSubmit, canonicalArgs, groundedMemoryText, failedQueryText, groupToolCalls, isUnknownTool, previousTrace, repeatNote, requiredTools, reviewReply, sameResultAgain, shouldStopFailures, shouldStopRepeat, skippedToolText, stepLimit, stuckQueryText, unknownStopNote, type ToolTrace } from './turn-policy'

const THOUGHT_MARK = '\u001e'

const TOOL_ACTIVITY: Record<string, string> = {
  connection_status: '正在看连接',
  search_cases: '正在查案件',
  search_deadlines: '正在查期限',
  list_customers: '正在查客户',
  describe_workflows: '正在看工作流',
  list_skills: '正在看本领',
  lookup_api: '正在查接口',
  call_easy: '正在调用接口',
  review_case_fields: '正在读案件字段',
  ask_user: '正在等你回答',
  plan_work: '正在拆开这几步',
  remember: '正在记下',
  recall: '正在翻记忆',
  create_workflow: '正在建工作流',
  set_workflow_field: '正在改工作流',
  create_task: '正在建任务',
  read_customer: '正在读客户',
  preview_workflow: '正在预览工作流',
  draft_mail: '正在起草',
  list_tasks: '正在列任务',
  list_history: '正在看记录',
  list_reviewers: '正在看审核人',
  list_processes: '正在列流程',
  list_acceptance: '正在看验收',
  readonly_acceptance: '正在做只读验收',
  diagnose_mail: '正在核对邮件',
  export_contacts: '正在导出联系人',
  submit_easy: '正在提交到 EASY'
}

export function toolActivity(name: string): string {
  return TOOL_ACTIVITY[name] ?? '正在办理'
}

function mostlyChinese(text: string): boolean {
  const cjk = text.match(/[\u4e00-\u9fff]/g)?.length ?? 0
  const latin = text.match(/[A-Za-z]/g)?.length ?? 0
  return cjk >= 4 && cjk > latin
}

/** 旧回复把思考写成 **思考** 标题。中文正文从第一段起算，英文推理留在折叠里。 */
function splitLegacyThought(content: string): { thought: string; answer: string } | null {
  const match = content.match(/^\*\*思考\*\*\s*\n+([\s\S]*)$/)
  if (!match) return null
  const parts = match[1].trim().split(/\n{2,}/).map(part => part.trim()).filter(Boolean)
  if (parts.length <= 1) return { thought: '', answer: parts[0] ?? '' }
  const index = parts.findIndex(part => mostlyChinese(part))
  if (index > 0) return { thought: parts.slice(0, index).join('\n\n'), answer: parts.slice(index).join('\n\n') }
  return { thought: parts.slice(0, -1).join('\n\n'), answer: parts[parts.length - 1] ?? '' }
}

/** 思考链和正文分开。没有思考时原文照旧。 */
export function splitAgentReply(content: string): { thought: string; answer: string } {
  const head = `${THOUGHT_MARK}thought${THOUGHT_MARK}`
  if (content.startsWith(head)) {
    const rest = content.slice(head.length)
    const cut = rest.indexOf(THOUGHT_MARK)
    if (cut >= 0) return { thought: rest.slice(0, cut), answer: rest.slice(cut + THOUGHT_MARK.length) }
  }
  const tagged = content.match(/^<think>([\s\S]*?)<\/think>\s*([\s\S]*)$/i)
  if (tagged) return { thought: tagged[1].trim(), answer: tagged[2].trim() }
  const unclosed = content.match(/^<think>([\s\S]*)$/i)
  if (unclosed) return { thought: unclosed[1].trim(), answer: '' }
  return splitLegacyThought(content) ?? { thought: '', answer: content }
}

export interface JournalViewEntry {
  kind: 'thought' | 'step'
  text: string
  detail: string
}

/** 把收好的过程拆开。一整段都是「- 」的是步骤，其余是思考。 */
export function journalEntries(thought: string): JournalViewEntry[] {
  const entries: JournalViewEntry[] = []
  for (const block of thought.split(/\n{2,}/)) {
    const lines = block.split('\n').map(line => line.trim()).filter(Boolean)
    if (lines.length > 0 && lines.every(line => line.startsWith('- '))) {
      for (const line of lines) {
        const body = line.slice(2)
        const cut = body.indexOf('：')
        entries.push(cut > 0
          ? { kind: 'step', text: body.slice(0, cut), detail: body.slice(cut + 1) }
          : { kind: 'step', text: body, detail: '' })
      }
      continue
    }
    if (block.trim()) entries.push({ kind: 'thought', text: block.trim(), detail: '' })
  }
  return entries
}

/** 收起时优先露最近一步。没有步骤才露思考的第一行。 */
export function thoughtLead(thought: string): string {
  const step = [...journalEntries(thought)].reverse().find(item => item.kind === 'step')
  const line = step
    ? (step.detail ? `${step.text}：${step.detail}` : step.text)
    : (thought.split('\n').map(item => item.trim()).find(Boolean) ?? '')
  const plain = line.replace(/^#{1,6}\s*/, '').replace(/[*_`]/g, '').replace(/^- /, '')
  return plain.length > 36 ? `${plain.slice(0, 36)}…` : plain
}

const SYSTEM_PROMPT = [
  '你是 PatMail 的执行助手，使用者是不懂接口的专利流程人员。',
  '用户用大白话说要办的事。你调用工具，把工作流和发文任务直接做出来，不要只给一份查询清单。',
  '规则：',
  '1. 要建工作流就调用 create_workflow。要改某一栏就调用 set_workflow_field。要建发文任务就调用 create_task。缺了只有用户知道的名字、文号或步骤时调用 ask_user。问什么、给哪些选项由你决定。用户答完再做。不要只在正文里写还要补上。',
  '2. 查案件、期限、客户和接口，是为了把工作流或任务做对。不要编造文号、客户或日期。查文件和文件查询页一样，默认每页 20 条，也可以 50 或 100。没看完就用同样的条件把页码加 1。查期限和期限页一样，每页 10 条；一次给出多个文号时会全部查完。查到的文件和期限会留在这段对话里，下一句还能接着用。',
  '3. 查 EASY 之前先看连接状态。没连上就告诉用户打开已经登录的 EASY 页面，然后重新打开工作台。',
  '4. 用户要提交到 EASY 或提交审核时调用 submit_easy。它和页面上的「提交到 EASY」一样，创建发文并交给默认审核人。写开关关着、事项还在审核里、或还没有发文类型时，按工具原文说明，不要说已经提交。create_task 只记计划。起草、对信、合成一封调用 draft_mail，占位符由这一轮查到的文件填写。看任务、查询记录、客户资料分别调用 list_tasks、list_history、read_customer。',
  '5. 长期记忆里的偏好优先遵守。用户明确的偏好（包括给助手起名）用 remember 记下，同时提供 source：从用户消息或本次成功工具结果中逐字复制的原句（最多240字）。text可以概括意图，但系统实际保存source原话，不能把概括、猜测或思考独白当成证据。文号、客户、日期也必须有这样的原话依据。若校验拒绝，只能补正确原话纠正一次；仍失败就说明没有记住并停下，不要反复换措辞调用。',
  '6. 用简体中文，先说做成了什么，再列依据。',
  '7. 不确定接口、字段或 Call 时，先用 lookup_api 查文档。用户要看实时响应时调用 call_easy。页面上已经固定的组合用 recipe，只填 case_id：biology 是生物材料，case-info 是案件信息，case-flow 是案件流程，case-demand 是案件要求。其它接口用 steps 按顺序调用，下一步字段用 @{1.路径} 取第 1 步响应里的值。查案件、查期限给出的案件编号和事项编号原样填进去。不要只调一个就停，回答里不要念这些编号。它使用当前登录会话，只发不会改数据的请求。不要说无法调用 HTTP。问一共有多少接口时，检索词用「多少接口」，只报工具给出的个数。文档篇数不是接口数，不要再写一段分类介绍。会改数据的动作仍用现有工具。',
  '8. 以 /技能名 开头的是用户点名的技能。说明附在这句后面，只办这一件。',
  '9. 更早对话只留原文摘录，不是查证结论。文号、客户、日期、个数以这次工具返回为准。摘录里没有对应工具原文的，要重新查，不要顺着旧说法补细节。',
  '10. 一件事要分好几步时，先调用 plan_work，写 2 到 6 步。每步一个短标题，并写上要用的工具名。查案件或查期限时把参数写进 args。然后按顺序做，一步的工具和参数都对上再做下一步。只查一次的小事不要写计划。',
  '11. 用户要仲裁收件人时，表格字段、客户信息和著录项目已经写在这句话里。每一行单独裁，第一客户联系人不同就不能收成同一个人。IPR 就是技术联系人。身份只能是发明人、客户联系人、IPR。不要写商务、登录人、密送、技术负责人，这些由系统默认追加。这批若是提醒申请 PCT 或 PCT 进国家，先看单独点名这封提醒的句子，否则只看所有邮件、官文转达、流程事务、提醒，不看初稿、检索、看稿、年费、办登。不发 PCT 提醒、不用发涉外提醒写成：客户文号 我方文号｜事项 表格处理事项照抄｜不用发｜依据 一句话。单独点名这封提醒（含提醒 PCT、进国家提醒）发给谁，就写那个人。所有邮件只发业务或不要发给客户，或点名的人只是业务人员，写成：客户文号 我方文号｜事项 表格处理事项照抄｜只发业务｜依据 一句话。只发某个技术联系人或客户联系人时写这个人，不要写成只发业务。不要把业务员姓名写成收件人，不用发和只发业务也不要写成拿不准。有明确发信要求时，IPR、发明人、客户联系人可以任意组合当收件人或抄送。客户要求没有指定收件人时，按这一批说明里的优先级行事：说明允许时才把技术联系人写成收件人，否则写成拿不准，收件人留空，交给「全选联系人」。每一行写成：文号 我方文号｜事项 表格处理事项照抄｜收件人 人名｜身份 发明人、客户联系人或IPR｜抄送 人名或无｜抄送身份 同上或无｜依据 一句话。拿不准写成：文号 我方文号｜事项 表格处理事项照抄｜拿不准｜依据 一句话。同一文号在表里出现两行时，两行各写一条，事项列写各自的处理事项，不要合并成一条。文号和人名外面不要加尖括号。不要调用工具，不要构造接口，不要自己去查，不要创建任务，不要让用户挑选。裁完就停，不要自己要下一批。'
].join('\n')

const ARBITRATION_SYSTEM = [
  '你是 PatMail 的收件人仲裁。表格字段、客户信息和著录项目已经写在用户这句话里，那是插件自己读好的原文。',
  '每一行单独裁。第一客户联系人不同的，不能收成同一个人。',
  'IPR 就是技术联系人。身份只能是发明人、客户联系人、IPR。不要写商务、登录人、密送、技术负责人。这批若是提醒申请 PCT 或 PCT 进国家，先看单独点名这封提醒的句子，否则只看所有邮件、官文转达、流程事务、提醒，不看初稿、检索、看稿、年费、办登。不发 PCT 提醒、不用发涉外提醒优先于主送技术联系人，整行写成：客户文号 我方文号｜事项 表格处理事项照抄｜不用发｜依据 一句简体中文。单独写了 PCT 提醒、提醒 PCT、进国家提醒或国家提醒发给谁，就写那个人，不要改成只发业务。所有邮件只发业务或不要发给客户，或点名的人只是业务人员，整行写成：客户文号 我方文号｜事项 表格处理事项照抄｜只发业务｜依据 一句简体中文。只发某个技术联系人或客户联系人时写这个人。不要把业务员姓名写成收件人，这两行也不要写成拿不准。按案件备注发文就用这一行的案件备注；备注没有人名又写了主送负责人，就用这一行的公司负责人，身份写客户联系人。主送第一申请人的 IPR 就用对上该申请人的联系人。只有客户要求原文写了主送技术联系人，才用这一行著录项目里的那个人；著录项目里有名字不等于客户要求主送他。客户要求明确写了发给谁时，永远按要求组合这三种人，不要因为兜底规则漏写。客户要求没有指定收件人时，按这一批说明里的优先级行事：说明允许写技术联系人时，收件人才写技术联系人；说明说交给「全选联系人」时，收件人留空并写成拿不准，不要写按著录项目主送技术联系人。有客户文号时写成：客户文号 我方文号｜事项 表格处理事项照抄｜收件人 人名｜身份 发明人、客户联系人或IPR｜抄送 人名或无｜抄送身份 同上或无｜依据 一句简体中文。没有客户文号就写成：空 我方文号｜事项 表格处理事项照抄｜收件人 人名｜身份 身份｜抄送 人名或无｜抄送身份 身份或无｜依据 一句简体中文。同一文号在表里出现两行时，两行各写一条，事项列写各自的处理事项，不要合并成一条。文号和人名外面不要加尖括号。',
  '每一行只写一行。没有客户文号就写空。拿不准写成：客户文号 我方文号｜事项 表格处理事项照抄｜拿不准｜依据 一句简体中文。依据写完立刻换行。身份写在单独一栏，不要写进人名括号，也不要加尖括号。',
  '只输出裁决行。不要解释，不要写英文，不要复述提示词，不要写思考过程。不要调用工具，不要构造接口，不要自己去查，不要创建任务，不要让用户挑选文件。'
].join('\n')

export interface AgentTurnResult {
  reply: string
  steps: number
  memory: AgentMemoryState
  history: Array<{ role: 'user' | 'assistant'; content: string }>
}

export type Complete = typeof chatCompletion

function wait(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

function messageOf(turn: { role: string; content: string; guidance?: string }): string {
  if (turn.role === 'assistant') {
    const split = splitAgentReply(turn.content)
    return omitVerdict(split.thought ? split.answer : turn.content)
  }
  if (turn.role === 'user' && turn.guidance) return `${turn.content}\n\n${turn.guidance}`
  return turn.content
}

/** 裁决行不送回模型。页面上仍保留原文，下一句普通提问不会照着抄。 */
function omitVerdict(text: string): string {
  const lines = text.split('\n')
  const kept: string[] = []
  let dropped = 0
  for (const line of lines) {
    if (line.trim() && readArbitrationDecisions(line).length > 0) {
      dropped += 1
      continue
    }
    kept.push(line)
  }
  if (!dropped) return text
  const rest = kept.join('\n').trim()
  const note = `上一轮收件人裁决共 ${dropped} 行，原文已略去，不要照抄。`
  return rest ? `${note}\n${rest}` : note
}

function isArbitrationAsk(text: string): boolean {
  return text.includes('请仲裁收件人和抄送')
}

function repeatsPrevious(state: AgentMemoryState, reply: string): boolean {
  const answer = (splitAgentReply(reply).answer || reply).replace(/\s+/g, '')
  if (!answer) return false
  const visible = state.turns.filter(turn => !turn.hidden && (turn.role === 'user' || turn.role === 'assistant'))
  for (let index = visible.length - 1; index >= 0; index -= 1) {
    const turn = visible[index]
    if (!turn || turn.role !== 'assistant') continue
    const prior = modelAnswer(turn.content).replace(/\s+/g, '')
    return prior.length > 0 && prior === answer
  }
  return false
}

/** 仲裁只看这一批材料。更早的闲聊留在记忆里，但不送给模型，避免它顺着上一轮的英文接着写。续写时仍带上这一轮刚加的隐藏提示。 */
function plainTurns(turns: AgentMemoryState['turns']): AgentMemoryState['turns'] {
  let start = turns.length - 1
  while (start > 0 && turns[start]?.hidden) start -= 1
  return turns.slice(Math.max(0, start))
}

/** 系统提示保持不变。摘录和长期记忆挂在这一轮的用户消息上，不改已经发出的历史。 */
function toChat(state: AgentMemoryState, system = SYSTEM_PROMPT): ChatMessage[] {
  const asked = [...state.turns].reverse().find(turn => turn.role === 'user' && !turn.hidden)?.content ?? ''
  const facts = factsForPrompt(state, asked).map(fact => `- ${fact.text}`).join('\n')
  const visibleUsers = state.turns.flatMap((turn, index) => turn.role === 'user' && !turn.hidden ? [index] : [])
  const firstUser = visibleUsers[0]
  const lastUser = visibleUsers[visibleUsers.length - 1]
  return [
    { role: 'system', content: system },
    ...state.turns.map((turn, index): ChatMessage => ({
      role: turn.role,
      content: outgoingContent(turn, index, firstUser, lastUser, state.summary, facts),
      ...(turn.toolCallId ? { toolCallId: turn.toolCallId } : {}),
      ...(turn.toolCalls ? { toolCalls: turn.toolCalls } : {})
    }))
  ]
}

function outgoingContent(turn: MemoryTurn, index: number, firstUser: number | undefined, lastUser: number | undefined, summary: string, facts: string): string {
  let text = messageOf(turn)
  if (turn.role === 'tool' && lastUser !== undefined && index < lastUser) return projectOldToolText(text)
  if (turn.role !== 'user' || turn.hidden) return text
  if (index !== lastUser && isArbitrationAsk(text)) return '上一轮已经仲裁过收件人。材料不重复附上，不要照抄裁决行。'
  if (index === firstUser && summary) text = `更早对话的原文摘录：\n${summary}\n\n${text}`
  if (index === lastUser && facts) text = `${text}\n\n本轮可以参考的长期记忆：\n${facts}`
  return text
}

function withTool(state: AgentMemoryState, id: string, text: string): AgentMemoryState {
  return { ...state, turns: [...state.turns, { role: 'tool', content: text, toolCallId: id }] }
}

function sealSkipped(state: AgentMemoryState, calls: AssistantToolCall[]): AgentMemoryState {
  return calls.reduce((current, call) => withTool(current, call.id, skippedToolText()), state)
}

/** 先把超长工具结果收成头尾，再摘更早的原话。摘录连续三次没变短就停。 */
// eslint-disable-next-line @typescript-eslint/require-await -- 存量豁免：保留 async 接口契约（Promise 返回）
async function compress(_config: AgentConfig, state: AgentMemoryState, _complete: Complete): Promise<AgentMemoryState> {
  const trimmed = trimToolResults(state)
  if ((trimmed.digestMisses ?? 0) >= DIGEST_MISS_LIMIT) return trimmed
  if (!needsCompression(trimmed)) return trimmed
  const { older } = splitForCompression(trimmed)
  if (older.length === 0) return { ...trimmed, digestMisses: Math.min(DIGEST_MISS_LIMIT, (trimmed.digestMisses ?? 0) + 1) }
  const next = applySummary(trimmed, foldDigest(trimmed.summary, older))
  if (!next.summary || contextChars(next) >= contextChars(trimmed)) {
    return { ...trimmed, digestMisses: Math.min(DIGEST_MISS_LIMIT, (trimmed.digestMisses ?? 0) + 1) }
  }
  return { ...next, digestMisses: 0 }
}

/** 手动收摘录。最近一大段原话照留，缓存还没超出这段时不动。 */
// eslint-disable-next-line @typescript-eslint/require-await -- 存量豁免：保留 async 接口契约（Promise 返回）
export async function compactAgentMemory(_config: AgentConfig, memory: AgentMemoryState, _complete: Complete = chatCompletion): Promise<{ memory: AgentMemoryState; reply: string }> {
  const trimmed = trimToolResults(memory)
  const { older } = splitForCompression(trimmed)
  if (older.length === 0) return { memory: trimmed, reply: '这段对话还没到要收的长度，先不用压。' }
  const next = applySummary(trimmed, foldDigest(trimmed.summary, older))
  return { memory: { ...next, digestMisses: 0 }, reply: '更早的对话已收成原文摘录，最近一大段原话还在。' }
}

const SAVED_STEPS = new Set<string>([...Object.values(TOOL_ACTIVITY), '正在办理', '已拆成计划', '连着失败已停下', '重复查询已停下'])

interface JournalEntry { kind: 'thought' | 'step'; text: string; detail: string }

function appendThought(items: JournalEntry[], text: string): void {
  const cleaned = text.trim()
  if (!cleaned) return
  const last = items.at(-1)
  if (last?.kind === 'thought') {
    if (cleaned === last.text || cleaned.startsWith(last.text)) {
      last.text = cleaned
      return
    }
    if (last.text.startsWith(cleaned)) return
  }
  items.push({ kind: 'thought', text: cleaned, detail: '' })
}

function appendStep(items: JournalEntry[], label: string, detail?: string): void {
  if (!SAVED_STEPS.has(label)) return
  if (detail) {
    const open = [...items].reverse().find(item => item.kind === 'step' && item.text === label && !item.detail)
    if (open) {
      open.detail = detail
      return
    }
    items.push({ kind: 'step', text: label, detail })
    return
  }
  const last = items.at(-1)
  if (last?.kind === 'step' && last.text === label && !last.detail) return
  items.push({ kind: 'step', text: label, detail: '' })
}

function renderJournal(items: readonly JournalEntry[]): string {
  const blocks: string[] = []
  let steps: string[] = []
  const flush = (): void => {
    if (steps.length === 0) return
    blocks.push(steps.join('\n'))
    steps = []
  }
  for (const item of items) {
    if (item.kind === 'step') {
      steps.push(item.detail ? `- ${item.text}：${item.detail}` : `- ${item.text}`)
      continue
    }
    flush()
    if (item.text.trim()) blocks.push(item.text.trim())
  }
  flush()
  return blocks.join('\n\n')
}

function isStepBlock(block: string): boolean {
  const lines = block.split('\n').map(line => line.trim()).filter(Boolean)
  return lines.length > 0 && lines.every(line => line.startsWith('- '))
}

/** 超长时先丢掉前面的思考，步骤留下。否则结束后折叠里就只剩思考。 */
function clipJournal(body: string): string {
  if (body.length <= 12_000) return body
  const blocks = body.split(/\n{2,}/).map(block => block.trim()).filter(Boolean)
  const chosen: string[] = []
  let used = 0
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index] ?? ''
    const next = used + block.length + 2
    if (next > 12_000 && (!isStepBlock(block) || used > 0)) continue
    chosen.push(block)
    used = next
  }
  return chosen.reverse().join('\n\n')
}

/** 思考和步骤按发生顺序收成一段。展开后先看到先发生的那一件。 */
export function packJournal(reply: string, journal: readonly JournalEntry[]): string {
  const split = splitAgentReply(reply)
  const answer = (split.answer || reply).trim()
  const items = journal.map(item => ({ ...item }))
  if (split.thought.trim() && split.thought.trim() !== answer) appendThought(items, split.thought)
  const body = renderJournal(items)
  if (!body) return answer
  return `${THOUGHT_MARK}thought${THOUGHT_MARK}${clipJournal(body)}${THOUGHT_MARK}${answer}`
}

/** 思考模式打开时，把思考链放在正文前面。正文还没写出来时不把思考当成回复。 */
function replyText(choice: { content: string; reasoning?: string }, thinking: boolean): string {
  const answer = choice.content.trim()
  const thought = thinking ? (choice.reasoning ?? '').trim() : ''
  if (!answer || !thought || thought === answer) return answer
  return `${THOUGHT_MARK}thought${THOUGHT_MARK}${thought}${THOUGHT_MARK}${answer}`
}

/** 模型把推理写进了正文。这种半截独白不能当给用户的回复。 */
function isSelfTalk(text: string): boolean {
  return (text.match(/我应该|让我|规则说|不符合规则|再仔细看/g) ?? []).length >= 3
}

function hitLength(reason: string): boolean {
  return reason === 'length' || reason === 'max_tokens'
}

function thinkLeftOpen(text: string): boolean {
  return /^<think>/i.test(text) && !/<\/think>/i.test(text)
}

function shouldResume(choice: { content: string; reasoning?: string; finishReason: string; toolCalls: unknown[] }, thinking: boolean): boolean {
  if (choice.toolCalls.length > 0) return false
  if (thinkLeftOpen(choice.content) || isSelfTalk(choice.content)) return true
  if (hitLength(choice.finishReason)) return true
  return thinking && !choice.content.trim() && Boolean(choice.reasoning?.trim())
}

/** 半截正文留下来接着写。推理独白不送回去，避免模型顺着独白继续。 */
function resumePartial(choice: { content: string }): string {
  if (!choice.content.trim() || isSelfTalk(choice.content) || thinkLeftOpen(choice.content)) return ''
  return choice.content.trim()
}

function mergeCut(partial: string, next: string): string {
  const head = partial.trim()
  const tail = next.trim()
  if (!head) return tail
  if (!tail) return head
  if (tail.startsWith(head)) return tail
  return /[。！？]$/.test(head) ? `${head}\n${tail}` : `${head}${tail}`
}

function groundSources(state: AgentMemoryState, traces: ToolTrace[], userText: string): string[] {
  const said = state.turns.filter(turn => turn.role === 'user' && !turn.hidden).map(turn => turn.content)
  // Memory acknowledgements and recalls are not independent evidence for new facts.
  const found = traces.filter(trace => trace.ok && trace.name !== 'remember' && trace.name !== 'recall').map(trace => trace.text)
  return [userText, ...said, ...found]
}

interface ToolBatch {
  state: AgentMemoryState
  traces: ToolTrace[]
  unknownStreak: number
  halt: boolean
}

/** 并行查到的文件和期限各留各的，后写上的那一边不要把另一边盖掉。 */
function absorbWork(current: AgentMemoryState, returned: AgentMemoryState, name: string): AgentMemoryState {
  const previous = current.work
  const patch = returned.work
  if ((name !== 'search_cases' && name !== 'search_deadlines') || !patch) {
    return previous ? { ...returned, work: previous } : returned
  }
  const work: AgentWork = {
    files: name === 'search_cases' ? patch.files : (previous?.files ?? []),
    deadlines: name === 'search_deadlines' ? patch.deadlines : (previous?.deadlines ?? []),
    ...(name === 'search_cases'
      ? (patch.fileQuery ? { fileQuery: patch.fileQuery } : {})
      : (previous?.fileQuery ? { fileQuery: previous.fileQuery } : {})),
    ...(name === 'search_deadlines'
      ? (patch.deadlineQuery ? { deadlineQuery: patch.deadlineQuery } : {})
      : (previous?.deadlineQuery ? { deadlineQuery: previous.deadlineQuery } : {}))
  }
  return { ...returned, work }
}

/** 每个工具调用都回一条结果。只读查询同一波一起跑，写操作仍按顺序。重复查询和无此工具在这里停。 */
async function runToolBatch(state: AgentMemoryState, calls: AssistantToolCall[], traces: ToolTrace[], unknownStreak: number, ctx: ToolContext, userText: string, apiKey: string, onActivity?: (label: string, thought?: string, detail?: string) => void, compacted = false): Promise<ToolBatch> {
  let next = state
  const seen = traces.map(trace => ({ ...trace }))
  let unknown = unknownStreak
  let halt = false
  const groups = groupToolCalls(calls.map(call => call.function.name))
  for (const group of groups) {
    if (halt) break
    const ready: AssistantToolCall[] = []
    for (const index of group) {
      const call = calls[index]
      if (!call) continue
      const args = canonicalArgs(call.function.arguments)
      if (shouldStopFailures(seen, call.function.name, args)) {
        onActivity?.('连着失败已停下', undefined, activityDetail(failedQueryText(call.function.name)))
        const text = failedQueryText(call.function.name)
        next = withTool(next, call.id, text)
        seen.push({ name: call.function.name, args, text, ok: false })
        next = sealSkipped(next, calls.slice(index + 1))
        halt = true
        break
      }
      if (shouldStopRepeat(seen, call.function.name, args)) {
        onActivity?.('重复查询已停下', undefined, activityDetail(stuckQueryText(call.function.name, args)))
        const text = stuckQueryText(call.function.name, args)
        next = withTool(next, call.id, text)
        seen.push({ name: call.function.name, args, text, ok: false })
        next = sealSkipped(next, calls.slice(index + 1))
        halt = true
        break
      }
      ready.push(call)
    }
    if (ready.length === 0) break
    for (const call of ready) onActivity?.(toolActivity(call.function.name))
    const base = next
    const fresh: AssistantToolCall[] = []
    const reused = new Map<string, ToolTrace>()
    for (const call of ready) {
      const prior = previousTrace(seen, call.function.name, canonicalArgs(call.function.arguments))
      if (prior) reused.set(call.id, prior)
      else fresh.push(call)
    }
    const executed = new Map<string, { text: string; memory: AgentMemoryState; ok: boolean }>()
    if (fresh.length > 0) {
      const batch = await Promise.all(fresh.map(async call => {
        if (ctx.signal?.aborted) throw new LlmError('REQUEST_TIMEOUT', '已停下。')
        let verifiedArgs = call.function.arguments
        if (call.function.name === 'remember') {
          let requested: Record<string, unknown> | undefined
          try {
            const parsed: unknown = JSON.parse(verifiedArgs)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) requested = parsed as Record<string, unknown>
          } catch { /* Let the tool report malformed JSON in its usual way. */ }
          if (requested) {
            const original = groundedMemoryText(requested.text, requested.source, groundSources(base, seen, userText))
            if (!original) return [call.id, {
              text: '没有写入长期记忆：未能核对到原话。请在source中逐字复制用户消息或本次成功工具结果中的原句，不能提供改写；只允许纠正一次。',
              memory: base, ok: false
            }] as const
            verifiedArgs = JSON.stringify({ text: original })
          }
        }
        const result = await executeAgentTool(call.function.name, verifiedArgs, ctx, base)
        return [call.id, result] as const
      }))
      for (const [id, result] of batch) executed.set(id, result)
    }
    for (const call of ready) {
      const args = canonicalArgs(call.function.arguments)
      const prior = reused.get(call.id)
      const result = prior ? { text: prior.text, memory: base, ok: prior.ok } : executed.get(call.id)
      if (!result) continue
      const text = redactModelCredentials(result.text, apiKey)
      const memory = prior ? next : absorbWork(next, result.memory, call.function.name)
      const ok = result.ok
      const note = isUnknownTool(text) ? '' : repeatNote(seen, call.function.name, args, text)
      if (isUnknownTool(text)) unknown += 1
      else unknown = 0
      const stopUnknown = unknown >= UNKNOWN_STOP_AT
      const again = compacted && sameResultAgain(seen, call.function.name, args, text)
      const stored = `${text}${note}${again ? '\n整理过更早对话之后，同一结果又出现了一次，不再重复查。' : ''}${stopUnknown ? unknownStopNote() : ''}`
      seen.push({ name: call.function.name, args, text, ok })
      onActivity?.(toolActivity(call.function.name), undefined, activityDetail(stored))
      next = { ...memory, turns: [...next.turns, { role: 'tool', content: stored, toolCallId: call.id }] }
      if (call.function.name === 'remember' && shouldStopFailures(seen, 'remember', args)) {
        onActivity?.('记忆写入已停下', undefined, activityDetail(failedQueryText('remember')))
        next = sealSkipped(next, calls.slice(calls.indexOf(call) + 1))
        halt = true
        break
      }
      if (again) {
        const lastIndex = calls.indexOf(call)
        next = sealSkipped(next, calls.slice(lastIndex + 1))
        halt = true
        break
      }
      if (stopUnknown) {
        const lastIndex = calls.indexOf(call)
        next = sealSkipped(next, calls.slice(lastIndex + 1))
        halt = true
        break
      }
    }
  }
  return { state: next, traces: seen, unknownStreak: unknown, halt }
}

/** 一轮用户请求：先裁工具结果，再按工具调用循环。正文要过闸门，步数用尽时再要一次不带工具的收尾。 */
export async function runAgentTurn(config: AgentConfig, memory: AgentMemoryState, userText: string, ctx: ToolContext, complete: Complete = chatCompletion, onMemory?: (state: AgentMemoryState) => Promise<void>, onActivity?: (label: string, thought?: string, detail?: string) => void, plain: boolean | typeof HAGUE_ARBITRATION_SKILL = false): Promise<AgentTurnResult> {
  const resolved = resolveSlash(userText)
  if (resolved.kind === 'local' || resolved.kind === 'unknown') {
    return { reply: resolved.message, steps: 0, memory, history: visibleHistory(memory) }
  }
  const content = resolved.kind === 'skill' ? resolved.display : userText
  const guidance = resolved.kind === 'skill' ? resolved.guidance : undefined
  const required = requiredTools(content)
  const submitAsked = asksToSubmit(content)
  const factsAtStart = memory.facts
  let state: AgentMemoryState = {
    ...memory,
    turns: [...memory.turns, { role: 'user', content, ...(guidance ? { guidance } : {}) }]
  }
  if (needsCompression(state)) onActivity?.('正在整理更早的对话')
  const summaryBefore = state.summary
  state = trimToolResults(state)
  state = await compress(config, state, complete)
  const compacted = Boolean(state.summary) && state.summary !== summaryBefore
  const persistTranscript = async (): Promise<void> => {
    if (ctx.signal?.aborted) return
    await onMemory?.({ ...state, facts: factsAtStart })
  }
  let plan: WorkStep[] = []
  const journal: JournalEntry[] = []
  const watch = (label: string, thought?: string, detail?: string): void => {
    onActivity?.(label, thought, detail)
    appendStep(journal, label, detail)
  }
  const finish = async (reply: string, steps: number): Promise<AgentTurnResult> => {
    const packed = packJournal(reply, journal)
    state = { ...state, turns: [...state.turns.filter(turn => !turn.hidden), { role: 'assistant', content: packed }] }
    if (ctx.signal?.aborted) throw new LlmError('REQUEST_TIMEOUT', '已停下。')
    await onMemory?.(state)
    return { reply: packed, steps, memory: state, history: visibleHistory(state) }
  }
  const ask = async (withTools: boolean, override?: AgentConfig): Promise<ChatOutcome> => {
    const active = override ?? config
    const send = (current: AgentMemoryState): Promise<ChatOutcome> => {
      let thought = ''
      let draft = ''
      let shownThought = ''
      let shownDraft = ''
      let last = 0
      let timer: ReturnType<typeof setTimeout> | undefined
      const pushLive = (force = false): void => {
        const nextThought = thought.trim()
        const nextDraft = draft.trim()
        if ((nextThought === shownThought && nextDraft === shownDraft) || (!nextThought && !nextDraft)) return
        const now = Date.now()
        if (!force && last !== 0 && now - last < 80) {
          if (timer === undefined) timer = setTimeout(() => { timer = undefined; pushLive(true) }, 80)
          return
        }
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        last = now
        if (nextThought && nextThought !== shownThought) {
          shownThought = nextThought
          onActivity?.('正在思考', shownThought)
        }
        if (nextDraft && nextDraft !== shownDraft) {
          shownDraft = nextDraft
          onActivity?.('正在写', shownDraft)
        }
      }
      const chatState = plain ? {
        ...current,
        summary: '',
        turns: plainTurns(current.turns),
        ...(plain === 'hague-filing-arbitration' ? { facts: [] } : {})
      } : current
      return complete(active, {
        messages: toChat(chatState, plain === 'hague-filing-arbitration' ? HAGUE_ARBITRATION_SYSTEM : plain ? ARBITRATION_SYSTEM : SYSTEM_PROMPT),
        ...(withTools && !plain ? { tools: agentToolSchemas([
          ...state.turns.filter(turn => turn.role === 'user').map(turn => [turn.content, turn.guidance].filter(Boolean).join('\n')),
          ...plan.map(step => [step.tool, step.args].filter(Boolean).join(' ')),
          ...traces.filter(trace => trace.ok).map(trace => trace.text)
        ]) } : {}),
        temperature: plain ? 0 : 0.2,
        onDelta: partial => {
          thought = partial.reasoning.trim()
          draft = partial.content.trim()
          pushLive()
        }
      }).finally(() => pushLive(true))
    }
    let upstreamTries = 0
    let transientTries = 0
    let overflowTries = 0
    let rateTries = 0
    let timeoutTries = 0
    for (;;) {
      try {
        return await send(state)
      } catch (error) {
        if (!(error instanceof LlmError)) throw error
        if (error.message === '已停下。') throw error
        const kind = llmFailureKind(error)
        if (kind === 'rate_limit' && rateTries < 2) {
          rateTries += 1
          onActivity?.('模型忙，稍等再试')
          await wait(RATE_LIMIT_BACKOFF_MS * rateTries)
          continue
        }
        if (kind === 'timeout' && timeoutTries < 1) {
          timeoutTries += 1
          onActivity?.('模型响应超时，再试一次')
          await wait(RATE_LIMIT_BACKOFF_MS)
          continue
        }
        if (kind === 'transient' && transientTries < 1) {
          transientTries += 1
          onActivity?.('网络不稳，再试一次')
          await wait(RATE_LIMIT_BACKOFF_MS)
          continue
        }
        if (kind === 'upstream' && upstreamTries < 2) {
          upstreamTries += 1
          onActivity?.('模型暂时没接上，再试一次')
          await wait(RATE_LIMIT_BACKOFF_MS)
          continue
        }
        if (kind === 'overflow' && overflowTries < 2) {
          overflowTries += 1
          let next = overflowTries === 1 ? trimToolResults(state, OVERFLOW_RETRY_CHARS) : dropOldTurns(state)
          if (contextChars(next) >= contextChars(state) && overflowTries === 1) {
            overflowTries = 2
            next = dropOldTurns(state)
          }
          if (contextChars(next) < contextChars(state)) {
            onActivity?.(overflowTries === 1 ? '正在缩短查询结果' : '正在整理更早的对话')
            state = next
            continue
          }
        }
        throw error
      }
    }
  }

  const askOrKeep = async (withTools: boolean, override?: AgentConfig): Promise<ChatOutcome> => {
    try {
      return await ask(withTools, override)
    } catch (error) {
      if (!(error instanceof LlmError) || error.message !== '已停下。') await onMemory?.(state)
      throw error
    }
  }

  const cutShort = '这轮回答写到一半被长度截断了，结论没有写完。再说一次我接着办。'
  const resumeCut = async (choice: ChatChoice): Promise<ChatChoice> => {
    if (!shouldResume(choice, config.thinking)) return choice
    onActivity?.('正在把剩下的写完')
    const partial = resumePartial(choice)
    const note = partial
      ? '上一句被输出长度截断了。从断句接着写完，不要重头再说，不要写思考过程。'
      : '思考已经够了。用简体中文直接给出结论，不要写思考过程。'
    const bookmark = state
    state = {
      ...state,
      turns: [
        ...state.turns,
        ...(partial ? [{ role: 'assistant' as const, content: partial, hidden: true }] : []),
        { role: 'user', content: note, hidden: true }
      ]
    }
    const fallback = (): ChatChoice => (
      partial
        ? { ...choice, content: partial, reasoning: '', finishReason: 'stop' }
        : { ...choice, content: cutShort, reasoning: '', finishReason: 'stop' }
    )
    try {
      const more = await askOrKeep(false, { ...config, thinking: false, maxTokens: Math.max(config.maxTokens, 4096) })
      const next = more.choices[0]
      state = bookmark
      if (!next || next.toolCalls.length > 0 || !next.content.trim() || isSelfTalk(next.content) || thinkLeftOpen(next.content)) return fallback()
      return { ...next, content: partial ? mergeCut(partial, next.content) : next.content.trim(), reasoning: '', finishReason: 'stop' }
    } catch (error) {
      state = bookmark
      if (error instanceof LlmError && error.message === '已停下。') throw error
      return fallback()
    }
  }

  const traces: ToolTrace[] = []
  if (plain) {
    onActivity?.(plain === 'hague-filing-arbitration' ? '正在仲裁海牙申请材料' : '正在仲裁收件人和抄送')
    const outcome = await askOrKeep(false)
    const choice = outcome.choices[0]
    if (!choice || choice.toolCalls.length > 0) return finish(choice?.content.trim() || (plain === 'hague-filing-arbitration' ? '本批海牙材料未返回有效结果。' : '这批没有裁出收件人。'), 1)
    const settled = await resumeCut(choice)
    return finish(replyText(settled, config.thinking) || (plain === 'hague-filing-arbitration' ? '本批海牙材料未返回有效结果。' : '这批没有裁出收件人。'), 1)
  }
  let unknownStreak = 0
  let candidate = ''
  let nudges = 0
  let steps = 0
  let halt = false
  const toolNames = new Set(agentToolSchemas().map(tool => tool.function.name))
  while (steps < stepLimit(plan.length) && !halt) {
    steps += 1
    onActivity?.(config.thinking ? '正在思考' : '正在组织回答')
    const outcome = await askOrKeep(true)
    const choice = outcome.choices[0]
    if (!choice) { halt = true; break }
    if (choice.toolCalls.length > 0) {
      if (config.thinking) appendThought(journal, choice.reasoning ?? '')
      state = { ...state, turns: [...state.turns, { role: 'assistant', content: choice.content, toolCalls: choice.toolCalls }] }
      const expected = plan[0]
      const batch = await runToolBatch(state, choice.toolCalls, traces, unknownStreak, ctx, content, effectiveAgentApiKey(config), watch, compacted)
      state = batch.state
      traces.splice(0, traces.length, ...batch.traces)
      unknownStreak = batch.unknownStreak
      halt = batch.halt
      const written = planFromCalls(choice.toolCalls, traces, toolNames)
      if (written) {
        plan = written
        watch('已拆成计划', undefined, written.map((step, index) => `${index + 1}.${step.title}`).join(' '))
      } else if (expected && !choice.toolCalls.some(call => call.function.name === expected.tool && (!expected.args || expected.args === canonicalArgs(call.function.arguments)))) {
        const argsNote = expected.args ? `，参数 ${expected.args}` : ''
        state = {
          ...state,
          turns: [...state.turns, { role: 'user', content: `计划的下一步是「${expected.title}」，要调用 ${expected.tool}${argsNote}。刚才做的不是这一步。`, hidden: true }]
        }
      }
      await persistTranscript()
      if (halt && traces.at(-1)?.name === 'remember' && !traces.at(-1)?.ok) return finish(failedQueryText('remember'), steps)
      if (halt) break
      continue
    }
    const settled = await resumeCut(choice)
    const reply = replyText(settled, config.thinking)
    if (!reply) { halt = true; break }
    if (!plain && repeatsPrevious(state, reply)) {
      if (nudges < MAX_NUDGES) {
        nudges += 1
        state = {
          ...state,
          turns: [
            ...state.turns,
            { role: 'assistant', content: reply, hidden: true },
            { role: 'user', content: '这和上一轮回复相同。直接回答用户这一句，不要照抄上一轮裁决或上一轮回复。', hidden: true }
          ]
        }
        continue
      }
      return finish('这次回复和上一轮一样，没有采用。请换个说法再问。', steps)
    }
    const planLeft = remainingWork(plan, traces).map(step => step.title)
    const gate = reviewReply({ answer: splitAgentReply(reply).answer || reply, required, traces, submitAsked, planLeft })
    if (gate.action === 'nudge' && nudges < MAX_NUDGES) {
      candidate = reply
      nudges += 1
      state = {
        ...state,
        turns: [
          ...state.turns,
          { role: 'assistant', content: reply, hidden: true },
          { role: 'user', content: gate.note, hidden: true }
        ]
      }
      continue
    }
    if (gate.action === 'nudge') {
      candidate = reply
      break
    }
    return finish(reply, steps)
  }
  if (candidate) return finish(candidate, steps)
  onActivity?.('正在整理这轮结果')
  const unfinished = remainingWork(plan, traces).map(step => step.title)
  const wrap = unfinished.length ? `${WRAP_NOTE}\n还没做完：${unfinished.join('、')}。` : WRAP_NOTE
  state = { ...state, turns: [...state.turns, { role: 'user', content: wrap, hidden: true }] }
  try {
    const outcome = await askOrKeep(false)
    const choice = outcome.choices[0]
    const settled = choice && choice.toolCalls.length === 0 ? await resumeCut(choice) : null
    const reply = settled ? replyText(settled, config.thinking) : ''
    if (reply && (plain || !repeatsPrevious(state, reply))) return finish(reply, steps)
  } catch (error) {
    if (error instanceof LlmError && error.message === '已停下。') throw error
  }
  const stuck = unfinished.length ? `${STEP_LIMIT_REPLY}\n还没做完：${unfinished.join('、')}。` : STEP_LIMIT_REPLY
  return finish(stuck, steps)
}
