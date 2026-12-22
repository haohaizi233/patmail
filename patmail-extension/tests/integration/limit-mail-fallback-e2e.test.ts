import http from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EasyTransport } from '../../src/api/transport'
import {
  FallbackContactCoordinator,
  recoverMissingMailContacts
} from '../../src/customer/limit-mail-contact-fallback'
import {
  runMailLetterPool,
  submitLimitMailBatch,
  type LimitMailSubmitItem
} from '../../src/customer/limit-mail-submit'
import { PermitPool } from '../../src/utils/permit-pool'

const EASY_ORIGIN = 'http://183.36.43.66:88'
const USER_ID = '88888888-8888-4888-8888-888888888888'
const REVIEWER_ID = '77777777-7777-4777-8777-777777777777'
const MAIL_TYPE_ID = '55555555-5555-4555-8555-555555555555'
const MAILSET_ID = '66666666-6666-4666-8666-666666666666'
const FLOW_ID = '99999999-9999-4999-8999-999999999999'
const NODE_FIRST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const NODE_NEXT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const NODE_END = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const LIST_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const URGENCY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const CUST_BIG = '10000000-0000-4000-8000-000000000001'
const CUST_POISON = '10000000-0000-4000-8000-000000000002'
const CUST_HEALTHY = '10000000-0000-4000-8000-000000000003'
const CUST_BIG2 = '10000000-0000-4000-8000-000000000004'
const CUST_EMPTY_EMAIL = '10000000-0000-4000-8000-000000000005'
const CUST_PERM_DENY = '10000000-0000-4000-8000-000000000006'
const CONTACT_MISSING_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

const uuid = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`

function percentile(values: number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx] ?? 0
}

function okClient(extra: Record<string, unknown> = {}) {
  return { ClientInfo: { IsLogin: true, Status: true, Result: true, Message: null }, ...extra }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer | string) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

interface ServerStats {
  inFlight: number
  maxInFlight: number
  totalRequests: number
  sumRequestMs: number
  busyChannelMs: number
  lastEventAt: number
  abortedRequests: number
  dirCallsByCustomer: Map<string, number>
  addCalls: string[]
  heartbeats: number[]
  transient502Injected: Set<string>
}

function createStats(): ServerStats {
  return {
    inFlight: 0,
    maxInFlight: 0,
    totalRequests: 0,
    sumRequestMs: 0,
    busyChannelMs: 0,
    lastEventAt: Date.now(),
    abortedRequests: 0,
    dirCallsByCustomer: new Map(),
    addCalls: [],
    heartbeats: [],
    transient502Injected: new Set()
  }
}

function markChannel(s: ServerStats, delta: 1 | -1): void {
  const now = Date.now()
  s.busyChannelMs += s.inFlight * Math.max(0, now - s.lastEventAt)
  s.lastEventAt = now
  s.inFlight += delta
  if (delta === 1) {
    s.totalRequests += 1
    s.maxInFlight = Math.max(s.maxInFlight, s.inFlight)
  }
}

describe('PCT 联系人兜底真实 HTTP E2E 容灾与时间利用率压测', () => {
  let server: http.Server
  let baseUrl = ''
  let stats = createStats()
  let latencyScale = {
    standardMs: 25,
    dirPageMs: 60,
    caseContactMs: 40,
    addContactMs: 40,
    poisonDirHang: false,
    slowBackfillMs: 0,
    injectTransient502OnBig2: false
  }
  const mailToMeta = new Map<string, { customerId: string; caseIds: string[]; missing: boolean; slowBackfill?: boolean; permDeny?: boolean }>()

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const startedAt = Date.now()
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const body = await readBody(req)
      const params = new URLSearchParams(body)
      const call = params.get('Call') ?? ''

      markChannel(stats, 1)
      let finished = false
      const done = (aborted = false) => {
        if (finished) return
        finished = true
        markChannel(stats, -1)
        stats.sumRequestMs += Date.now() - startedAt
        if (aborted) stats.abortedRequests += 1
      }
      res.on('close', () => { if (!res.writableEnded) done(true) })

      const reply = (payload: unknown) => {
        if (res.writableEnded || res.destroyed) return
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
        done(false)
      }

      try {
        if (url.pathname === '/AjaxServers/Login.ashx' && call === 'GetUserModel') {
          await delay(5)
          const elapsed = Date.now() - startedAt
          stats.heartbeats.push(elapsed)
          reply(okClient({ UserModel: { user_id: USER_ID } }))
          return
        }

        if (url.pathname === '/AjaxServers/Notice.ashx' && call === 'LimitMailCustomer') {
          await delay(latencyScale.standardMs)
          const procId = (params.get('_file_ids') ?? '').split(';')[0] ?? ''
          const mailId = procId.replace(/^20000000/, '30000000')
          reply({ ClientInfo: { IsLogin: true, Status: true, Result: true }, objid: mailId })
          return
        }

        if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetMailInfo') {
          await delay(latencyScale.standardMs)
          const mailId = params.get('mail_id') ?? ''
          const meta = mailToMeta.get(mailId) ?? { customerId: CUST_BIG, caseIds: [uuid('40000000', 1)], missing: true }
          reply(okClient({
            MailInfo: [{
              mail_id: mailId, mail_type_id: MAIL_TYPE_ID, mail_type: '提醒申请PCT', customer_id: meta.customerId,
              mailset_id: MAILSET_ID, mail_to: '', mail_cc: '', mail_bcc: '', mail_subject: '主题', mail_body: '正文',
              is_zip: false, zip_pwd: '', rename_zip: '', reply_date: '', proc_ids: mailId, express_id: '',
              message_id: '', subject_desc: '', mail_tags: '', finish_ctrl_proc: ''
            }]
          }))
          return
        }

        if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetRecentContact') {
          await delay(latencyScale.standardMs); reply(okClient({ RecentContact: null })); return
        }
        if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetCustomerContact') {
          await delay(latencyScale.standardMs)
          const mailId = params.get('mail_id') ?? ''
          const meta = mailToMeta.get(mailId)
          reply(okClient({
            CustomerContact: meta && !meta.missing
              ? [{ contact_name: '王缺失', contact_type_zh_cn: 'IPR经办人', email: 'wang@example.com' }]
              : []
          }))
          return
        }
        if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetCaseContact') {
          await delay(latencyScale.standardMs); reply(okClient({ CaseContact: [] })); return
        }
        if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetSalesContact') {
          await delay(latencyScale.standardMs); reply(okClient({ SalesContact: [{ cn_name: '商务甲', email: 'sales@example.com' }] })); return
        }
        if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetPicsContact') {
          await delay(latencyScale.standardMs); reply(okClient({ PicsContact: [] })); return
        }
        if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetCaseAgentContact') {
          await delay(latencyScale.standardMs); reply(okClient({ CaseAgentContact: [] })); return
        }
        if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetMailCase') {
          await delay(latencyScale.standardMs)
          const mailId = params.get('mail_id') ?? ''
          const meta = mailToMeta.get(mailId) ?? { customerId: CUST_BIG, caseIds: [uuid('40000000', 1)], missing: true }
          reply(okClient({
            TableRows: meta.caseIds.map((caseId, i) => ({ case_id: caseId, case_volume: `PA26${i}`, ctrl_proc_id: uuid('50000000', i + 1) })),
            TableRowsCount: String(meta.caseIds.length)
          }))
          return
        }
        if (url.pathname === '/AjaxServers/Customer.ashx' && call === 'GetCustomerContact') {
          const customerId = params.get('customer_id') ?? ''
          stats.dirCallsByCustomer.set(customerId, (stats.dirCallsByCustomer.get(customerId) ?? 0) + 1)
          if (customerId === CUST_POISON && latencyScale.poisonDirHang) {
            // 模拟对端永不返回，直到客户端 AbortSignal 断开
            await new Promise<void>(resolve => {
              res.on('close', () => resolve())
            })
            return
          }
          if (customerId === CUST_BIG2 && latencyScale.injectTransient502OnBig2 && !stats.transient502Injected.has(customerId)) {
            stats.transient502Injected.add(customerId)
            await delay(10)
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(502, { 'Content-Type': 'text/plain' })
              res.end('Bad Gateway')
              done(false)
            }
            return
          }
          await delay(latencyScale.dirPageMs)
          const pageIndex = Number(params.get('pageIndex') || '1')
          if (customerId === CUST_EMPTY_EMAIL) {
            reply(okClient({
              TableRows: [{ contact_id: uuid('61000000', 1), contact_name: '其他联系人', contact_type: '技术联系人', email: 'other@example.com', is_enabled: '是' }],
              TableRowsCount: '1'
            }))
            return
          }
          const total = customerId === CUST_BIG ? 250 : customerId === CUST_BIG2 ? 200 : 1
          const start = (pageIndex - 1) * 100
          const count = Math.max(0, Math.min(100, total - start))
          const rows = Array.from({ length: count }, (_, idx) => {
            const globalIdx = start + idx + 1
            if (globalIdx === total) {
              return { contact_id: CONTACT_MISSING_ID, contact_name: '王缺失', contact_type: 'IPR经办人', email: 'wang@example.com', is_enabled: '是' }
            }
            return { contact_id: uuid('60000000', globalIdx), contact_name: `普通联系人${globalIdx}`, contact_type: '技术联系人', email: `u${globalIdx}@example.com`, is_enabled: '是' }
          })
          reply(okClient({ TableRows: rows, TableRowsCount: String(total) }))
          return
        }
        if (url.pathname === '/AjaxServers/PatentAction.ashx' && call === 'GetCaseContact') {
          await delay(latencyScale.slowBackfillMs || latencyScale.caseContactMs)
          reply(okClient({ TableRows: [] }))
          return
        }
        if (url.pathname === '/AjaxServers/PatentAction.ashx' && call === 'AddContact') {
          const applyId = params.get('applyid') ?? ''
          stats.addCalls.push(`${applyId}:${params.get('contactid')}`)
          await delay(latencyScale.slowBackfillMs || latencyScale.addContactMs)
          if (applyId.startsWith('49000000')) {
            reply({ ClientInfo: { IsLogin: true, Status: true, Result: false, Message: '无权限编辑案件联系人' } })
            return
          }
          reply(okClient())
          return
        }
        if (url.pathname === '/AjaxServers/Common.ashx' && call === 'GetFlowInfo') {
          await delay(latencyScale.standardMs)
          reply(okClient({
            Result: {
              obj_id: params.get('obj_id') ?? '', flow_id: FLOW_ID, flow_type: 'CO', flow_sub_type: '', dept_id: LIST_ID,
              dept_full_name: '部门', status: -1, cur_node_id: '', cur_user_id: '', node_code: '', cn_name: '',
              is_skip: false, is_enabled: true, urgency_id: '', update_time: '2026-12-22', update_time_dd: '2026-12-22',
              update_time_mm: '2026-12-22 09:00', update_time_ss: '2026-12-22 09:00:00'
            }
          }))
          return
        }
        if (url.pathname === '/AjaxServers/Common.ashx' && call === 'GetFlowSubmit') {
          await delay(latencyScale.standardMs)
          reply(okClient({
            flow_type_name: '发文',
            Result: [
              { seq: 1, next: '2', node_code: 'FIRST', node_id: NODE_FIRST, list_id: LIST_ID, node_name_zh_cn: '发起', allow_edit: true, allow_skip: '', is_parallel: 0, need_all_audit: 0, user_list_id: '', user_list_name: '', user_list: '' },
              { seq: 2, next: '3', node_code: '', node_id: NODE_NEXT, list_id: LIST_ID, node_name_zh_cn: '审核', allow_edit: true, allow_skip: '', is_parallel: 0, need_all_audit: 0, user_type: '用户', user_list_id: REVIEWER_ID, user_list_name: '审核人', user_list: '' },
              { seq: 3, next: '0', node_code: 'END', node_id: NODE_END, list_id: LIST_ID, node_name_zh_cn: '结束', allow_edit: false, allow_skip: '', is_parallel: 0, need_all_audit: 0, user_list_id: '', user_list_name: '' }
            ]
          }))
          return
        }
        if (url.pathname === '/AjaxServers/Common.ashx' && call === 'GetUrgencyList') {
          await delay(latencyScale.standardMs)
          reply(okClient({ UrgencyList: [{ urgency_id: URGENCY_ID, urgency_code: 'CM', urgency_name: '普通', seq: 1 }] }))
          return
        }
        if (url.pathname === '/AjaxServers/Common.ashx' && call === 'GetFlowLastStatus') {
          await delay(latencyScale.standardMs)
          reply(okClient({ last_status: null }))
          return
        }
        await delay(latencyScale.standardMs)
        reply(okClient({ Result: true }))
      } catch {
        done(true)
      }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('failed to bind local server')
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  function makeTransport() {
    const fetcher: typeof fetch = (input, init) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const rewritten = rawUrl.replace(EASY_ORIGIN, baseUrl)
      return globalThis.fetch(rewritten, init)
    }
    return new EasyTransport(EASY_ORIGIN, { fetcher, timeoutMs: 15_000 })
  }

  function makeItem(n: number, customerId: string, caseIds: string[], missing: boolean): LimitMailSubmitItem {
    const procId = uuid('20000000', n)
    const mailId = uuid('30000000', n)
    mailToMeta.set(mailId, { customerId, caseIds, missing })
    return {
      procId,
      procIds: [procId],
      caseIdsByProc: Object.fromEntries(caseIds.map((c, idx) => [idx === 0 ? procId : uuid('21000000', n * 10 + idx), c])),
      mailTypeId: MAIL_TYPE_ID,
      mailStyle: '1',
      mode: 'ipr',
      customerName: '测试客户',
      contactName: '',
      iprName: '王缺失',
      leadName: '',
      reviewerId: REVIEWER_ID,
      senderId: MAILSET_ID,
      fallbackCustomerContacts: true
    }
  }

  it('场景 A：12 封批量并发（4 并发 + 大客户 250 联系人 3 页 + 8 封触发兜底）', async () => {
    stats = createStats()
    latencyScale = { standardMs: 25, dirPageMs: 60, caseContactMs: 40, addContactMs: 40, poisonDirHang: false, slowBackfillMs: 0, injectTransient502OnBig2: false }
    mailToMeta.clear()

    const transport = makeTransport()
    const pool = new PermitPool(5)
    const coordinator = new FallbackContactCoordinator()
    const items = Array.from({ length: 12 }, (_, i) =>
      makeItem(i + 1, CUST_BIG, [uuid('40000000', i + 1)], i < 8)
    )

    const t0 = Date.now()
    const results: string[] = []
    const pooled = await runMailLetterPool(items, 4, async item => {
      const out = await submitLimitMailBatch(transport, USER_ID, [item], {
        networkPool: pool,
        fallbackCoordinator: coordinator
      })
      results.push(out.results[0]?.state ?? 'missing')
      return false
    })
    const wallMs = Date.now() - t0
    const speedup = stats.sumRequestMs / Math.max(1, wallMs)

    console.info(`[E2E-A] wall=${wallMs}ms sumReq=${stats.sumRequestMs}ms speedup=${speedup.toFixed(2)}x maxInFlight=${stats.maxInFlight} totalReq=${stats.totalRequests} dirCalls=${stats.dirCallsByCustomer.get(CUST_BIG) ?? 0} addCalls=${stats.addCalls.length}`)

    expect(pooled.halted).toBe(false)
    expect(results).toHaveLength(12)
    expect(results.every(s => s === 'submitted')).toBe(true)
    expect(stats.maxInFlight).toBeLessThanOrEqual(5)
    expect(stats.dirCallsByCustomer.get(CUST_BIG)).toBe(3)
    expect(stats.addCalls).toHaveLength(8)
    expect(speedup).toBeGreaterThan(2.0)
  })

  it('场景 B：多案件合并封 2 并发补录（1 封 6 案件）', async () => {
    stats = createStats()
    latencyScale = { standardMs: 15, dirPageMs: 30, caseContactMs: 60, addContactMs: 60, poisonDirHang: false, slowBackfillMs: 0, injectTransient502OnBig2: false }
    mailToMeta.clear()

    const transport = makeTransport()
    const pool = new PermitPool(5)
    const coordinator = new FallbackContactCoordinator()
    const caseIds = Array.from({ length: 6 }, (_, i) => uuid('41000000', i + 1))

    const t0 = Date.now()
    const res = await recoverMissingMailContacts({
      transport: { post: (op, p, s, t, b, o) => transport.post(op, p, s, t, b, o ?? pool) } as EasyTransport,
      userId: USER_ID,
      coordinator,
      deadlineAt: Date.now() + 60_000,
      customerId: CUST_HEALTHY,
      caseIds,
      hintRow: { ourVolume: '', customerVolume: '', customerName: '测试客户', contactName: '', iprName: '王缺失', leadName: '', procLabel: '', mailTypeLabel: '' },
      mailContacts: [{ group: 'sales', name: '商务甲', email: 'sales@example.com', role: '' }],
      sales: [{ group: 'sales', name: '商务甲', email: 'sales@example.com', role: '' }],
      specials: new Set(),
      mode: 'ipr',
      sanitizeField: v => v
    })
    const wallMs = Date.now() - t0
    const serialEstimateMs = 30 + 6 * (60 + 60)
    console.info(`[E2E-B] wall=${wallMs}ms serialEst=${serialEstimateMs}ms maxInFlight=${stats.maxInFlight} addCalls=${stats.addCalls.length}`)

    expect(res.ok).toBe(true)
    expect(stats.addCalls).toHaveLength(6)
    expect(stats.maxInFlight).toBeLessThanOrEqual(5)
    expect(wallMs).toBeLessThan(serialEstimateMs * 0.85)
  })

  it('场景 C：P1 案件补录超时优雅降级（1 封 8 案件，慢补录，紧凑 backfillMs 预算）', async () => {
    stats = createStats()
    latencyScale = { standardMs: 15, dirPageMs: 25, caseContactMs: 40, addContactMs: 40, poisonDirHang: false, slowBackfillMs: 120, injectTransient502OnBig2: false }
    mailToMeta.clear()

    const transport = makeTransport()
    const pool = new PermitPool(5)
    const caseIds = Array.from({ length: 8 }, (_, i) => uuid('42000000', i + 1))

    const t0 = Date.now()
    const res = await recoverMissingMailContacts({
      transport: { post: (op, p, s, t, b, o) => transport.post(op, p, s, t, b, o ?? pool) } as EasyTransport,
      userId: USER_ID,
      deadlineAt: Date.now() + 60_000,
      budgets: { reserveMs: 1_000, directoryMs: 5_000, backfillMs: 180 },
      customerId: CUST_HEALTHY,
      caseIds,
      hintRow: { ourVolume: '', customerVolume: '', customerName: '测试客户', contactName: '', iprName: '王缺失', leadName: '', procLabel: '', mailTypeLabel: '' },
      mailContacts: [{ group: 'sales', name: '商务甲', email: 'sales@example.com', role: '' }],
      sales: [{ group: 'sales', name: '商务甲', email: 'sales@example.com', role: '' }],
      specials: new Set(),
      mode: 'ipr',
      sanitizeField: v => v
    })
    const wallMs = Date.now() - t0
    console.info(`[E2E-C] wall=${wallMs}ms addCalls=${stats.addCalls.length} note=${res.ok ? res.note : res.message}`)

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.plan.to).toBe('王缺失(wang@example.com);')
      expect(res.note).toContain('耗时保护跳过补录')
    }
    expect(wallMs).toBeLessThan(1_200)
  })

  it('场景 D：毒丸客户卡死隔离（1 封卡死客户 X + 3 封健康客户 Y 并发）', async () => {
    stats = createStats()
    latencyScale = { standardMs: 20, dirPageMs: 40, caseContactMs: 30, addContactMs: 30, poisonDirHang: true, slowBackfillMs: 0, injectTransient502OnBig2: false }
    mailToMeta.clear()

    const transport = makeTransport()
    const pool = new PermitPool(5)
    const coordinator = new FallbackContactCoordinator()

    const poisonPromise = recoverMissingMailContacts({
      transport: { post: (op, p, s, t, b, o) => transport.post(op, p, s, t, b, o ?? pool) } as EasyTransport,
      userId: USER_ID,
      coordinator,
      deadlineAt: Date.now() + 60_000,
      budgets: { reserveMs: 1_000, directoryMs: 200, pageTimeoutMs: 180 },
      customerId: CUST_POISON,
      caseIds: [uuid('43000000', 1)],
      hintRow: { ourVolume: '', customerVolume: '', customerName: '毒丸客户', contactName: '', iprName: '王缺失', leadName: '', procLabel: '', mailTypeLabel: '' },
      mailContacts: [{ group: 'sales', name: '商务甲', email: 'sales@example.com', role: '' }],
      sales: [{ group: 'sales', name: '商务甲', email: 'sales@example.com', role: '' }],
      specials: new Set(),
      mode: 'ipr',
      sanitizeField: v => v
    })

    const healthyItems = [1, 2, 3].map(i => makeItem(100 + i, CUST_HEALTHY, [uuid('44000000', i)], true))
    const healthyStates: string[] = []
    const healthyPromise = runMailLetterPool(healthyItems, 3, async item => {
      const out = await submitLimitMailBatch(transport, USER_ID, [item], {
        networkPool: pool,
        fallbackCoordinator: coordinator
      })
      healthyStates.push(out.results[0]?.state ?? 'missing')
      return false
    })

    const [poisonRes] = await Promise.all([poisonPromise, healthyPromise])
    await delay(30)
    console.info(`[E2E-D] poisonOk=${poisonRes.ok} healthy=${healthyStates.join(',')} aborted=${stats.abortedRequests} maxInFlight=${stats.maxInFlight}`)

    expect(poisonRes.ok).toBe(false)
    expect(healthyStates).toEqual(['submitted', 'submitted', 'submitted'])
    expect(stats.maxInFlight).toBeLessThanOrEqual(5)
    expect(stats.abortedRequests).toBeGreaterThanOrEqual(1)
  })

  it('场景 E：第 6 连接心跳无饥饿验证（4 封并发期间发起 GetUserModel）', async () => {
    stats = createStats()
    latencyScale = { standardMs: 30, dirPageMs: 60, caseContactMs: 40, addContactMs: 40, poisonDirHang: false, slowBackfillMs: 0, injectTransient502OnBig2: false }
    mailToMeta.clear()

    const transport = makeTransport()
    const pool = new PermitPool(5)
    const coordinator = new FallbackContactCoordinator()
    const items = Array.from({ length: 4 }, (_, i) =>
      makeItem(200 + i, CUST_BIG, [uuid('45000000', i + 1)], true)
    )

    const batchPromise = runMailLetterPool(items, 4, async item => {
      await submitLimitMailBatch(transport, USER_ID, [item], {
        networkPool: pool,
        fallbackCoordinator: coordinator
      })
      return false
    })

    await delay(20)
    const heartbeatRes = await transport.post('session', new URLSearchParams({ Call: 'GetUserModel', log_pagename: '' }))
    await batchPromise

    console.info(`[E2E-E] heartbeatOk=${heartbeatRes.ok} heartbeatMs=${stats.heartbeats[0] ?? -1} maxInFlight=${stats.maxInFlight}`)
    expect(heartbeatRes.ok).toBe(true)
    expect(heartbeatRes.ok && stats.heartbeats[0] < 300).toBe(true)
    expect(stats.maxInFlight).toBeLessThanOrEqual(6)
  })

  function build520RowWorkload(): LimitMailSubmitItem[] {
    // 520 行导表，按 4 行/封合并为 130 封（含 10 封典型异常穿插在前、中、后段）
    const items: LimitMailSubmitItem[] = []
    const anomalyMap = new Map<number, { customerId: string; casePrefix: string; caseCount: number }>([
      // 4 封同大客户（250 联系人 3 页）缺失联系人 → Singleflight + TTL 缓存
      [5, { customerId: CUST_BIG, casePrefix: '46000000', caseCount: 4 }],
      [6, { customerId: CUST_BIG, casePrefix: '46000000', caseCount: 4 }],
      [40, { customerId: CUST_BIG, casePrefix: '46000000', caseCount: 4 }],
      [95, { customerId: CUST_BIG, casePrefix: '46000000', caseCount: 4 }],
      // 2 封另一大客户（200 联系人 2 页，第 1 次注入瞬时 502）缺失联系人
      [18, { customerId: CUST_BIG2, casePrefix: '47000000', caseCount: 4 }],
      [72, { customerId: CUST_BIG2, casePrefix: '47000000', caseCount: 4 }],
      // 1 封多案件合并封（8 案）补录
      [55, { customerId: CUST_HEALTHY, casePrefix: '48000000', caseCount: 8 }],
      // 1 封 AddContact 权限拒绝（保留邮箱照常提交并告警）
      [84, { customerId: CUST_PERM_DENY, casePrefix: '49000000', caseCount: 4 }],
      // 1 封毒丸客户 GetCustomerContact 永不返回
      [25, { customerId: CUST_POISON, casePrefix: '4a000000', caseCount: 4 }],
      // 1 封客户目录里也真缺失邮箱
      [110, { customerId: CUST_EMPTY_EMAIL, casePrefix: '4b000000', caseCount: 4 }]
    ])
    for (let i = 1; i <= 130; i += 1) {
      const anomaly = anomalyMap.get(i)
      if (anomaly) {
        const caseIds = Array.from({ length: anomaly.caseCount }, (_, k) => uuid(anomaly.casePrefix, i * 10 + k))
        items.push(makeItem(1000 + i, anomaly.customerId, caseIds, true))
      } else {
        const caseIds = Array.from({ length: 4 }, (_, k) => uuid('40000000', i * 10 + k))
        items.push(makeItem(1000 + i, CUST_BIG, caseIds, false))
      }
    }
    return items
  }

  async function runPool(items: LimitMailSubmitItem[], concurrency: number, worker: (item: LimitMailSubmitItem) => Promise<void>) {
    let next = 0
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (;;) {
        const idx = next
        if (idx >= items.length) return
        next += 1
        const item = items[idx]
        if (item) await worker(item)
      }
    })
    await Promise.all(workers)
  }

  it('场景 F1：520 行大表生产配置压测（130 封 / 4 并发 / PermitPool(5) + 第 6 通道心跳 + 10 类异常）', async () => {
    stats = createStats()
    latencyScale = {
      standardMs: 12,
      dirPageMs: 30,
      caseContactMs: 18,
      addContactMs: 18,
      poisonDirHang: true,
      slowBackfillMs: 0,
      injectTransient502OnBig2: true
    }
    mailToMeta.clear()

    const rawTransport = makeTransport()
    const pool = new PermitPool(5)
    const coordinator = new FallbackContactCoordinator()
    const items = build520RowWorkload()

    let stopHeartbeat = false
    const heartbeatOkList: boolean[] = []
    const heartbeatLoop = (async () => {
      while (!stopHeartbeat) {
        await delay(80)
        if (stopHeartbeat) break
        const hb = await rawTransport.post('session', new URLSearchParams({ Call: 'GetUserModel', log_pagename: '' }))
        heartbeatOkList.push(hb.ok)
      }
    })()

    const states: string[] = []
    const messages: string[] = []
    const letterDurations: number[] = []
    const t0 = Date.now()
    stats.lastEventAt = t0

    await runPool(items, 4, async item => {
      const ls = Date.now()
      const out = await submitLimitMailBatch(rawTransport, USER_ID, [item], {
        networkPool: pool,
        fallbackCoordinator: coordinator,
        fallbackBudgets: { directoryMs: 1_200, pageTimeoutMs: 900 }
      })
      letterDurations.push(Date.now() - ls)
      states.push(out.results[0]?.state ?? 'missing')
      messages.push(out.results[0]?.message ?? '')
    })

    stopHeartbeat = true
    await heartbeatLoop
    const wallMs = Date.now() - t0
    const finalBusy = stats.busyChannelMs + stats.inFlight * Math.max(0, Date.now() - stats.lastEventAt)
    const util5Pct = (finalBusy / (5 * wallMs)) * 100
    const util6Pct = (finalBusy / (6 * wallMs)) * 100
    const submittedCount = states.filter(s => s === 'submitted').length
    const failedCount = states.filter(s => s !== 'submitted').length
    const permWarnCount = messages.filter(m => m.includes('案件补录联系人未成功')).length

    console.info(
      `[E2E-F1] rows=520 letters=130 wall=${wallMs}ms submitted=${submittedCount} failed=${failedCount} ` +
      `util5=${util5Pct.toFixed(1)}% util6=${util6Pct.toFixed(1)}% maxInFlight=${stats.maxInFlight} inFlightEnd=${stats.inFlight} ` +
      `aborted=${stats.abortedRequests} bigDir=${stats.dirCallsByCustomer.get(CUST_BIG) ?? 0} big2Dir=${stats.dirCallsByCustomer.get(CUST_BIG2) ?? 0} ` +
      `permWarn=${permWarnCount} p50=${percentile(letterDurations, 50)}ms p95=${percentile(letterDurations, 95)}ms p99=${percentile(letterDurations, 99)}ms ` +
      `hbCount=${heartbeatOkList.length} hbP99=${percentile(stats.heartbeats, 99)}ms`
    )

    expect(submittedCount).toBe(128)
    expect(failedCount).toBe(2)
    expect(permWarnCount).toBe(1)
    expect(stats.dirCallsByCustomer.get(CUST_BIG)).toBe(3)
    expect(stats.dirCallsByCustomer.get(CUST_BIG2)).toBe(3) // 1 次瞬时 502 + 重试成功 2 页
    expect(stats.maxInFlight).toBeLessThanOrEqual(6)
    expect(stats.inFlight).toBe(0)
    expect(stats.abortedRequests).toBeGreaterThanOrEqual(1)
    expect(heartbeatOkList.length).toBeGreaterThan(5)
    expect(heartbeatOkList.every(Boolean)).toBe(true)
  }, 30_000)

  it('场景 F2：520 行大表 6 通道极限走钢丝压测（130 封 / 8 协程争抢 PermitPool(6) + 10 类异常）', async () => {
    stats = createStats()
    latencyScale = {
      standardMs: 14,
      dirPageMs: 32,
      caseContactMs: 18,
      addContactMs: 18,
      poisonDirHang: true,
      slowBackfillMs: 0,
      injectTransient502OnBig2: true
    }
    mailToMeta.clear()

    const rawTransport = makeTransport()
    const pool = new PermitPool(6)
    const coordinator = new FallbackContactCoordinator()
    const items = build520RowWorkload()

    const states: string[] = []
    const messages: string[] = []
    const letterDurations: number[] = []
    const t0 = Date.now()
    stats.lastEventAt = t0

    await runPool(items, 8, async item => {
      const ls = Date.now()
      const out = await submitLimitMailBatch(rawTransport, USER_ID, [item], {
        networkPool: pool,
        fallbackCoordinator: coordinator,
        fallbackBudgets: { directoryMs: 1_200, pageTimeoutMs: 900 }
      })
      letterDurations.push(Date.now() - ls)
      states.push(out.results[0]?.state ?? 'missing')
      messages.push(out.results[0]?.message ?? '')
    })

    const wallMs = Date.now() - t0
    const finalBusy = stats.busyChannelMs + stats.inFlight * Math.max(0, Date.now() - stats.lastEventAt)
    const util6Pct = (finalBusy / (6 * wallMs)) * 100
    const submittedCount = states.filter(s => s === 'submitted').length
    const failedCount = states.filter(s => s !== 'submitted').length
    const permWarnCount = messages.filter(m => m.includes('案件补录联系人未成功')).length

    console.info(
      `[E2E-F2] rows=520 letters=130 wall=${wallMs}ms submitted=${submittedCount} failed=${failedCount} ` +
      `util6=${util6Pct.toFixed(1)}% maxInFlight=${stats.maxInFlight} inFlightEnd=${stats.inFlight} ` +
      `aborted=${stats.abortedRequests} bigDir=${stats.dirCallsByCustomer.get(CUST_BIG) ?? 0} big2Dir=${stats.dirCallsByCustomer.get(CUST_BIG2) ?? 0} ` +
      `permWarn=${permWarnCount} totalReq=${stats.totalRequests} ` +
      `p50=${percentile(letterDurations, 50)}ms p95=${percentile(letterDurations, 95)}ms p99=${percentile(letterDurations, 99)}ms`
    )

    expect(submittedCount).toBe(128)
    expect(failedCount).toBe(2)
    expect(permWarnCount).toBe(1)
    expect(stats.dirCallsByCustomer.get(CUST_BIG)).toBe(3)
    expect(stats.dirCallsByCustomer.get(CUST_BIG2)).toBe(3)
    expect(stats.maxInFlight).toBeLessThanOrEqual(6)
    expect(stats.inFlight).toBe(0)
    expect(stats.abortedRequests).toBeGreaterThanOrEqual(1)
    expect(util6Pct).toBeGreaterThanOrEqual(65)
  }, 30_000)
})
