import { isRecord, readClientInfo } from '../api/response-guards'
import type { EasyTransport } from '../api/transport'
import { apiError, type ApiResult } from '../api/types'
import type { MailContactRow } from '../mail/easy/mail-contacts'
import { isQueryGuid } from '../query/query-validator'
import { loadCustomerDirectory, type CustomerDirectoryAsset, type CustomerDirectoryContact } from './customer-page'
import { planPctRecipients, type PctRecipientMode, type PctRecipientPlan } from './pct-recipients'
import type { PctTaskRow } from './types'

const CASE_PAGE = 'CaseManage.aspx'
const DIRECTORY_PAGE_SIZE = 100
const DIRECTORY_MAX_PAGES = 30
const CASE_CONTACT_PAGE_SIZE = 100

/** 整封信默认时间预算，较 full-page-bridge 的 180s 预留 25s 安全余量，防止僵尸协程。 */
export const LETTER_DEADLINE_MS = 155_000
/** 强制为 SaveMailInfo + 流程读取 + MailSubmit 保留的最小时间余量。 */
export const RESERVE_FOR_SAVE_SUBMIT_MS = 35_000
/** 客户联系人分页拉取总预算。 */
export const FALLBACK_DIRECTORY_BUDGET_MS = 35_000
/** 案件联系人去重与补录总预算（P1，超时降级让位于 P0 邮件保存提交）。 */
export const FALLBACK_BACKFILL_BUDGET_MS = 25_000
export const DIRECTORY_PAGE_TIMEOUT_MS = 15_000
export const CASE_CONTACT_TIMEOUT_MS = 10_000
export const ADD_CONTACT_TIMEOUT_MS = 15_000
export const CACHE_TTL_MS = 120_000
const DIRECTORY_CACHE_LIMIT = 50
const CASE_CACHE_LIMIT = 500
const MIN_CASE_READ_REMAINING_MS = 2_000
const MIN_ADD_CONTACT_REMAINING_MS = 3_000
const BACKFILL_CONCURRENCY = 2

export interface FallbackBudgets {
  directoryMs?: number
  backfillMs?: number
  reserveMs?: number
  pageTimeoutMs?: number
  caseContactTimeoutMs?: number
  addContactTimeoutMs?: number
}

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

interface AddOutcome {
  ok: boolean
  loginExpired: boolean
  already: boolean
  message?: string
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | 'aborted'> {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve('aborted')
  return new Promise<T | 'aborted'>((resolve, reject) => {
    const onAbort = (): void => resolve('aborted')
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      err => {
        signal.removeEventListener('abort', onAbort)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    )
  })
}

function pruneMap<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * 兜底联系人协调器：
 * - 按 userId 隔离缓存，切换账号或登录失效立即清空；
 * - 对客户全量联系人分页查询做 Singleflight 合并与 2 分钟 TTL 缓存；
 * - 对案件已有联系人 ID 做 2 分钟 TTL 缓存，并对 (caseId, contactId) 的 AddContact 做在途去重。
 */
export class FallbackContactCoordinator {
  private ownerKey = ''
  private readonly directoryCache = new Map<string, CacheEntry<CustomerDirectoryAsset>>()
  private readonly inFlightDirectories = new Map<string, Promise<ApiResult<CustomerDirectoryAsset>>>()
  private readonly knownCaseContacts = new Map<string, CacheEntry<Set<string>>>()
  private readonly inFlightAdds = new Map<string, Promise<AddOutcome>>()

  constructor(private readonly ttlMs: number = CACHE_TTL_MS) {}

  private ensureOwner(userId: string): string {
    const normalized = userId.trim().toLowerCase()
    if (this.ownerKey !== normalized) {
      this.clear()
      this.ownerKey = normalized
    }
    return normalized
  }

  clear(): void {
    this.directoryCache.clear()
    this.inFlightDirectories.clear()
    this.knownCaseContacts.clear()
    this.inFlightAdds.clear()
  }

  async loadDirectory(input: {
    userId: string
    customerId: string
    transport: EasyTransport
    budgetMs: number
    pageTimeoutMs: number
    callerSignal?: AbortSignal
  }): Promise<ApiResult<CustomerDirectoryAsset>> {
    this.ensureOwner(input.userId)
    const key = input.customerId.trim().toLowerCase()
    const now = Date.now()
    const cached = this.directoryCache.get(key)
    if (cached && cached.expiresAt > now) {
      return { ok: true, data: cached.value }
    }
    if (cached) this.directoryCache.delete(key)

    let inflight = this.inFlightDirectories.get(key)
    if (!inflight) {
      // 内部使用独立预算 AbortController，避免单封取消误杀同客户其它在途等待者。
      const sharedController = new AbortController()
      const budgetMs = Math.max(1, input.budgetMs)
      const sharedDeadline = Date.now() + budgetMs
      const sharedTimer = setTimeout(() => sharedController.abort(), budgetMs)
      inflight = loadCustomerDirectory(
        input.customerId,
        (params, signal) => {
          const remaining = sharedDeadline - Date.now()
          if (remaining <= 0 || signal?.aborted) {
            return Promise.resolve(apiError('REQUEST_TIMEOUT', '拉取客户联系人超出时间预算。'))
          }
          const pageTimeout = Math.max(1, Math.min(input.pageTimeoutMs, remaining))
          return input.transport.post('customerPageContact', params, signal, pageTimeout)
        },
        sharedController.signal,
        { pageSize: DIRECTORY_PAGE_SIZE, maxPages: DIRECTORY_MAX_PAGES }
      ).then(result => {
        if (result.ok && result.data.complete) {
          this.directoryCache.set(key, { value: result.data, expiresAt: Date.now() + this.ttlMs })
          pruneMap(this.directoryCache, DIRECTORY_CACHE_LIMIT)
        } else if (!result.ok && result.error.code === 'SESSION_EXPIRED') {
          this.clear()
        }
        return result
      }).finally(() => {
        clearTimeout(sharedTimer)
        if (this.inFlightDirectories.get(key) === inflight) {
          this.inFlightDirectories.delete(key)
        }
      })
      this.inFlightDirectories.set(key, inflight)
    }

    const raced = await raceWithAbort(inflight, input.callerSignal)
    if (raced === 'aborted') {
      return apiError('REQUEST_TIMEOUT', '拉取客户联系人超出本封时间预算。')
    }
    return raced
  }

  getCachedCaseContactIds(userId: string, caseId: string): Set<string> | null {
    this.ensureOwner(userId)
    const key = caseId.trim().toLowerCase()
    const cached = this.knownCaseContacts.get(key)
    if (!cached) return null
    if (cached.expiresAt <= Date.now()) {
      this.knownCaseContacts.delete(key)
      return null
    }
    return new Set(cached.value)
  }

  setCachedCaseContactIds(userId: string, caseId: string, ids: ReadonlySet<string>): void {
    this.ensureOwner(userId)
    const key = caseId.trim().toLowerCase()
    this.knownCaseContacts.set(key, { value: new Set(ids), expiresAt: Date.now() + this.ttlMs })
    pruneMap(this.knownCaseContacts, CASE_CACHE_LIMIT)
  }

  markCaseContactBound(userId: string, caseId: string, contactId: string): void {
    this.ensureOwner(userId)
    const key = caseId.trim().toLowerCase()
    const existing = this.knownCaseContacts.get(key)
    if (existing && existing.expiresAt > Date.now()) {
      existing.value.add(contactId.trim().toLowerCase())
      return
    }
    this.knownCaseContacts.set(key, { value: new Set([contactId.trim().toLowerCase()]), expiresAt: Date.now() + this.ttlMs })
    pruneMap(this.knownCaseContacts, CASE_CACHE_LIMIT)
  }

  async addCaseContactOnce(input: {
    userId: string
    caseId: string
    contactId: string
    transport: EasyTransport
    timeoutMs: number
  }): Promise<AddOutcome> {
    this.ensureOwner(input.userId)
    const caseKey = input.caseId.trim().toLowerCase()
    const contactKey = input.contactId.trim().toLowerCase()
    const cached = this.getCachedCaseContactIds(input.userId, input.caseId)
    if (cached?.has(contactKey)) {
      return { ok: true, loginExpired: false, already: true }
    }
    const pairKey = `${caseKey}:${contactKey}`
    const existing = this.inFlightAdds.get(pairKey)
    if (existing) {
      const outcome = await existing
      return outcome.ok ? { ...outcome, already: true } : outcome
    }
    const addParams = addCaseContactParams(input.contactId, input.caseId)
    if (!addParams) return { ok: false, loginExpired: false, already: false, message: '案件或联系人编号无效' }

    const job = (async (): Promise<AddOutcome> => {
      const added = await input.transport.post('addCaseContact', addParams, undefined, input.timeoutMs)
      if (!added.ok) {
        if (added.error.code === 'SESSION_EXPIRED') {
          this.clear()
          return { ok: false, loginExpired: true, already: false, message: 'EASY 登录已失效，请在原网站重新登录。' }
        }
        return { ok: false, loginExpired: false, already: false, message: added.error.message || '补录案件联系人失败' }
      }
      const parsed = readAddCaseContact(added.data)
      if (!parsed.ok) {
        if (parsed.loginExpired) this.clear()
        return { ok: false, loginExpired: parsed.loginExpired, already: false, message: parsed.message }
      }
      this.markCaseContactBound(input.userId, input.caseId, input.contactId)
      return { ok: true, loginExpired: false, already: false }
    })().finally(() => {
      if (this.inFlightAdds.get(pairKey) === job) {
        this.inFlightAdds.delete(pairKey)
      }
    })

    this.inFlightAdds.set(pairKey, job)
    return job
  }
}

/**
 * 判断初次发文联系人匹配失败是否属于“联系人缺失”。
 * 多邮箱冲突、仲裁规则冲突或指定业务问题不走兜底，避免掩盖真实配置异常。
 */
export function isMissingContactFailure(plan: PctRecipientPlan): boolean {
  const blocking = plan.notes.filter(note => !/请认真核对/.test(note))
  if (
    blocking.some(note =>
      /对上了多个邮箱|旧仲裁只写了「只发业务」|请拆开|请按客户拆开|指定业务/.test(note)
    )
  ) {
    return false
  }
  if (
    blocking.some(note =>
      note.includes('没有在发文联系人里对上邮箱') || note.includes('没有可用的「第一发明人」邮箱')
    )
  ) {
    return true
  }
  return blocking.length === 0 && !plan.to.includes('@')
}

export function addCaseContactParams(contactId: string, caseId: string): URLSearchParams | null {
  if (!isQueryGuid(contactId) || !isQueryGuid(caseId)) return null
  const params = new URLSearchParams()
  params.set('Call', 'AddContact')
  params.set('contactid', contactId)
  params.set('applyid', caseId)
  params.set('log_pagename', CASE_PAGE)
  return params
}

export function readAddCaseContact(
  data: unknown
): { ok: true } | { ok: false; loginExpired: boolean; message: string } {
  if (!isRecord(data)) return { ok: false, loginExpired: false, message: '补录案件联系人的响应无法确认。' }
  const client = readClientInfo(data.ClientInfo)
  if (!client.ok) return { ok: false, loginExpired: false, message: '补录案件联系人的响应缺少状态信息。' }
  if (client.data.IsLogin === false) {
    return { ok: false, loginExpired: true, message: 'EASY 登录已失效，请在原网站重新登录。' }
  }
  if (client.data.Result === true && client.data.Status !== false) return { ok: true }
  return {
    ok: false,
    loginExpired: false,
    message: client.data.Message || 'EASY 未接受补录案件联系人请求。'
  }
}

export function caseContactListParams(caseId: string): URLSearchParams | null {
  if (!isQueryGuid(caseId)) return null
  const params = new URLSearchParams()
  params.set('Call', 'GetCaseContact')
  params.set('id', caseId)
  params.set('pageSize', String(CASE_CONTACT_PAGE_SIZE))
  params.set('pageIndex', '1')
  params.set('_PK', 'contact_id')
  params.set('searchKey', '')
  params.set('colsel', ';contact_name;contact_type;tel;mobile;email;contact_address_cn;contact_id;')
  params.set('log_pagename', CASE_PAGE)
  return params
}

export function readExistingCaseContactIds(
  data: unknown
): { ok: true; ids: Set<string> } | { ok: false; loginExpired: boolean; message: string } {
  if (!isRecord(data)) return { ok: false, loginExpired: false, message: '案件联系人响应不是对象。' }
  const client = readClientInfo(data.ClientInfo)
  if (!client.ok) return { ok: false, loginExpired: false, message: '案件联系人响应缺少状态信息。' }
  if (client.data.IsLogin === false) {
    return { ok: false, loginExpired: true, message: 'EASY 登录已失效，请在原网站重新登录。' }
  }
  if (data.TableRows === null) return { ok: true, ids: new Set() }
  if (!Array.isArray(data.TableRows)) {
    return { ok: false, loginExpired: false, message: '案件联系人响应缺少 TableRows。' }
  }
  const ids = new Set<string>()
  for (const row of data.TableRows) {
    if (!isRecord(row) || typeof row.contact_id !== 'string') continue
    const id = row.contact_id.trim()
    if (isQueryGuid(id)) ids.add(id.toLowerCase())
  }
  return { ok: true, ids }
}

function extractRecipientEmails(field: string): string[] {
  const out: string[] = []
  for (const part of field.split(/[;；]/)) {
    const match = part.match(/\(([^()]+@[^()]+)\)/)
    const email = match?.[1]?.trim().toLowerCase()
    if (email) out.push(email)
  }
  return out
}

function fallbackContactsToBind(
  plan: PctRecipientPlan,
  originalContacts: readonly MailContactRow[],
  directoryContacts: readonly CustomerDirectoryContact[]
): CustomerDirectoryContact[] {
  const knownEmails = new Set(
    originalContacts
      .map(row => row.email.trim().toLowerCase())
      .filter(Boolean)
  )
  const wantedEmails = new Set(
    [...extractRecipientEmails(plan.to), ...extractRecipientEmails(plan.cc)]
      .filter(email => !knownEmails.has(email))
  )
  if (!wantedEmails.size) return []
  const picked: CustomerDirectoryContact[] = []
  const seenIds = new Set<string>()
  for (const contact of directoryContacts) {
    if (contact.disabled) continue
    const email = contact.email.trim().toLowerCase()
    const id = contact.contactId.trim()
    if (!email || !wantedEmails.has(email) || !isQueryGuid(id)) continue
    const key = id.toLowerCase()
    if (seenIds.has(key)) continue
    seenIds.add(key)
    picked.push(contact)
  }
  return picked
}

export interface RecoverMissingMailContactsInput {
  transport: EasyTransport
  userId?: string
  coordinator?: FallbackContactCoordinator
  deadlineAt?: number
  budgets?: FallbackBudgets
  customerId: string
  caseIds: readonly string[]
  /** 可选：与目录拉取并行的案件 ID 来源，阶段 A 完成后再汇合，节省 1 个串行 RTT。 */
  caseIdsPromise?: Promise<readonly string[]>
  hintRow: PctTaskRow
  mailContacts: MailContactRow[]
  sales: readonly MailContactRow[]
  specials: ReadonlySet<string>
  mode: PctRecipientMode
  sanitizeField: (value: string) => string
}

export async function recoverMissingMailContacts(
  input: RecoverMissingMailContactsInput
): Promise<{ ok: true; plan: PctRecipientPlan; note: string } | { ok: false; message: string }> {
  const coordinator = input.coordinator ?? new FallbackContactCoordinator()
  const userId = input.userId ?? ''
  const deadlineAt = input.deadlineAt ?? (Date.now() + LETTER_DEADLINE_MS)
  const reserveMs = input.budgets?.reserveMs ?? RESERVE_FOR_SAVE_SUBMIT_MS
  const directoryMs = input.budgets?.directoryMs ?? FALLBACK_DIRECTORY_BUDGET_MS
  const backfillMs = input.budgets?.backfillMs ?? FALLBACK_BACKFILL_BUDGET_MS
  const pageTimeoutMs = input.budgets?.pageTimeoutMs ?? DIRECTORY_PAGE_TIMEOUT_MS
  const caseContactTimeoutMs = input.budgets?.caseContactTimeoutMs ?? CASE_CONTACT_TIMEOUT_MS
  const addContactTimeoutMs = input.budgets?.addContactTimeoutMs ?? ADD_CONTACT_TIMEOUT_MS

  // 阶段 A：拉取客户全部联系人（Singleflight + TTL 缓存 + 独立预算中止）
  const dirBudget = Math.min(directoryMs, Math.max(0, deadlineAt - Date.now() - reserveMs))
  if (dirBudget <= 0) {
    return { ok: false, message: '本封剩余时间不足，未拉取客户联系人，请稍后重试。' }
  }

  const callerController = new AbortController()
  const callerTimer = setTimeout(() => callerController.abort(), dirBudget)
  let loaded: ApiResult<CustomerDirectoryAsset>
  try {
    loaded = await coordinator.loadDirectory({
      userId,
      customerId: input.customerId,
      transport: input.transport,
      budgetMs: dirBudget,
      pageTimeoutMs,
      callerSignal: callerController.signal
    })
  } finally {
    clearTimeout(callerTimer)
  }

  if (!loaded.ok) {
    const reason = loaded.error.code === 'SESSION_EXPIRED'
      ? 'EASY 登录已失效，请在原网站重新登录。'
      : loaded.error.message || '客户联系人读取失败。'
    return { ok: false, message: `兜底读取客户联系人失败：${reason}` }
  }

  const activeDirectory = loaded.data.rows.filter(item => !item.disabled)
  const fallbackRows: MailContactRow[] = activeDirectory.map(item => ({
    group: 'customer',
    name: item.name,
    email: item.email,
    role: item.contactType
  }))

  const plan = planPctRecipients(
    [input.hintRow],
    [...input.mailContacts, ...fallbackRows],
    { to: '', cc: '' },
    input.specials,
    input.mode
  )
  plan.to = input.sanitizeField(plan.to)
  plan.cc = input.sanitizeField(plan.cc)

  const caution = plan.notes.find(note => /请认真核对/.test(note)) ?? ''
  const blocking = plan.notes.find(note => note !== caution)
  const salesInCc = input.sales.every(row => plan.cc.toLowerCase().includes(row.email.trim().toLowerCase()))
  if (blocking || !plan.to.includes('@') || !salesInCc) {
    return { ok: false, message: blocking || (!plan.to.includes('@') ? '收件人没有对上邮箱，没有提交。' : '商务没有写进抄送，没有提交。') }
  }

  const toBind = fallbackContactsToBind(plan, input.mailContacts, activeDirectory)
  const names = [...new Set(toBind.map(item => item.name.trim()).filter(Boolean))]
  const label = names.length ? `「${names.join('、')}」` : '缺失联系人'

  const resolvedCaseIds = input.caseIdsPromise ? await input.caseIdsPromise : input.caseIds
  const uniqueCaseIds: string[] = []
  const seenCases = new Set<string>()
  for (const raw of resolvedCaseIds) {
    const id = raw.trim()
    if (!isQueryGuid(id)) continue
    const key = id.toLowerCase()
    if (seenCases.has(key)) continue
    seenCases.add(key)
    uniqueCaseIds.push(id)
  }

  if (!toBind.length || !uniqueCaseIds.length) {
    const note = toBind.length
      ? `已从客户联系人兜底补全${label}邮箱（未读到案件编号，未补录案件联系人）。`
      : `已从客户联系人兜底补全邮箱。`
    return { ok: true, plan, note }
  }

  // 阶段 B：P1 案件联系人去重与补录（2 并发受限池 + backfillMs/reserveMs 双重保护，超时优雅降级让位于 P0 保存提交）
  const backfillBudget = Math.min(backfillMs, Math.max(0, deadlineAt - Date.now() - reserveMs))
  if (backfillBudget <= 0) {
    return {
      ok: true,
      plan,
      note: `已从客户联系人兜底补全${label}邮箱，因耗时保护跳过案件联系人补录。`
    }
  }
  const backfillDeadline = Date.now() + backfillBudget

  let addedCount = 0
  let alreadyCount = 0
  let skippedCases = 0
  let nextIndex = 0
  let loginExpiredError: string | null = null
  const warnings: string[] = []
  const skippedCaseSet = new Set<string>()

  const runBackfillWorker = async (): Promise<void> => {
    for (;;) {
      if (loginExpiredError) return
      const index = nextIndex
      if (index >= uniqueCaseIds.length) return
      nextIndex += 1
      const caseId = uniqueCaseIds[index]
      const caseRemaining = backfillDeadline - Date.now()
      if (caseRemaining < MIN_CASE_READ_REMAINING_MS) {
        skippedCaseSet.add(caseId)
        continue
      }

      let existingIds: Set<string> | null = coordinator.getCachedCaseContactIds(userId, caseId)
      if (!existingIds) {
        const listParams = caseContactListParams(caseId)
        if (listParams) {
          const readController = new AbortController()
          const readTimeout = Math.max(1, Math.min(caseContactTimeoutMs, caseRemaining))
          const readTimer = setTimeout(() => readController.abort(), readTimeout)
          let existingResp: ApiResult<unknown>
          try {
            existingResp = await input.transport.post('caseRecordContact', listParams, readController.signal, readTimeout)
          } finally {
            clearTimeout(readTimer)
          }
          if (loginExpiredError) return
          if (!existingResp.ok) {
            if (existingResp.error.code === 'SESSION_EXPIRED') {
              coordinator.clear()
              loginExpiredError = 'EASY 登录已失效，请在原网站重新登录。'
              return
            }
            warnings.push(existingResp.error.message || '读取案件现有联系人失败')
          } else {
            const parsed = readExistingCaseContactIds(existingResp.data)
            if (!parsed.ok) {
              if (parsed.loginExpired) {
                coordinator.clear()
                loginExpiredError = parsed.message
                return
              }
              warnings.push(parsed.message)
            } else {
              existingIds = parsed.ids
              coordinator.setCachedCaseContactIds(userId, caseId, parsed.ids)
            }
          }
        }
      }

      for (const contact of toBind) {
        if (loginExpiredError) return
        if (existingIds?.has(contact.contactId.toLowerCase())) {
          alreadyCount += 1
          continue
        }
        const addRemaining = backfillDeadline - Date.now()
        if (addRemaining < MIN_ADD_CONTACT_REMAINING_MS) {
          skippedCaseSet.add(caseId)
          break
        }
        const outcome = await coordinator.addCaseContactOnce({
          userId,
          caseId,
          contactId: contact.contactId,
          transport: input.transport,
          timeoutMs: Math.max(1, Math.min(addContactTimeoutMs, addRemaining))
        })
        if (!outcome.ok) {
          if (outcome.loginExpired) {
            loginExpiredError = outcome.message || 'EASY 登录已失效，请在原网站重新登录。'
            return
          }
          warnings.push(outcome.message || '补录案件联系人失败')
          continue
        }
        if (outcome.already) alreadyCount += 1
        else addedCount += 1
      }
    }
  }

  const workerCount = Math.min(BACKFILL_CONCURRENCY, uniqueCaseIds.length)
  await Promise.all(Array.from({ length: workerCount }, () => runBackfillWorker()))

  if (loginExpiredError) {
    return { ok: false, message: loginExpiredError }
  }
  skippedCases = skippedCaseSet.size

  const skipSuffix = skippedCases > 0
    ? `其余 ${skippedCases} 个案件因耗时保护跳过补录，已使用客户联系人邮箱继续提交。`
    : ''

  if (warnings.length) {
    const reason = [...new Set(warnings)].join('；')
    return {
      ok: true,
      plan,
      note: `已从客户联系人兜底补全${label}邮箱，但案件补录联系人未成功（${reason}）。${skipSuffix}`
    }
  }
  if (skippedCases > 0) {
    return {
      ok: true,
      plan,
      note: `已从客户联系人兜底补全${label}邮箱。${skipSuffix}`
    }
  }
  if (addedCount > 0) {
    return {
      ok: true,
      plan,
      note: `已从客户联系人兜底补全${label}并补录到案件联系人。`
    }
  }
  return {
    ok: true,
    plan,
    note: alreadyCount > 0
      ? `已从客户联系人兜底补全${label}邮箱。`
      : `已从客户联系人兜底补全${label}邮箱。`
  }
}
