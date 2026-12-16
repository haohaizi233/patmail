import { buildIcSearchParams } from '../api/ic-search'
import type { RecoveryTransport } from '../recovery/client'
import type { EasyConnectionContext } from '../shared/connection'
import type {
  GeelyEasyCaseSnapshot,
  GeelyEasyProcItem,
  GeelyExecuteFilingSyncReply,
  GeelyExecutionStep,
  GeelyFilingSyncPayload,
  GeelyFilingSyncReceipt,
  GeelyGrantCaseSnapshot,
  GeelyInspectFilingCaseReply,
  GeelyInspectGrantCaseReply,
  GeelySyncFilingWalStatesReply,
} from '../shared/geely-proposal-channel'
import { isRecord } from '../shared/guards'
import { isGeelyFilingPayloadSatisfied } from '../workflow/geely-business'
import { WorkflowWal } from '../workflow/wal'

export interface GeelyBusinessHost {
  journal: RecoveryTransport
  getConnectionContext(): Promise<EasyConnectionContext>
  isWriteSwitchOpen(): boolean
  allowsEasyOrigin(origin: string): boolean
  executeScript(injection: {
    target: chrome.scripting.InjectionTarget
    world: 'MAIN'
    func: (...args: never[]) => unknown
    args: unknown[]
  }): Promise<Array<{ result?: unknown }>>
}

class GeelyFilingSyncWal extends WorkflowWal<
  { ok: boolean; error?: string; writeStarted?: boolean; verifiedByReadback?: boolean; steps: GeelyExecutionStep[] },
  { phase: 'init' | 'writing' | 'completed'; writeStarted: boolean; lastStep?: string }
> {
  protected completed(res: { ok: boolean; verifiedByReadback?: boolean }): boolean {
    return res.ok === true && res.verifiedByReadback === true
  }
  protected notSent(res: { ok: boolean; writeStarted?: boolean }): boolean {
    return !res.ok && res.writeStarted === false
  }
}

export function buildGeelyCaseSearchParams(caseNumber: string): Record<string, string> {
  const built = buildIcSearchParams(caseNumber, Date.now, 'case_volume_customer', 10)
  if (!built.ok) throw new Error(built.error.message)
  return Object.fromEntries(built.data.entries())
}

/**
 * Self-contained MAIN-world reader for `代理机构递交`:
 * Looks up case via ICSearchList (prefers CN / exact customer volume), then reads
 * GetPatentData + GetApplicantList + GetCaseInventor + GetCustApplicant.
 */
export async function runGeelyInspectFilingCasePageWorld(
  searchParams: Record<string, string>,
  caseNumber: string
): Promise<GeelyInspectFilingCaseReply> {
  const TIMEOUT_MS = 25_000
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const asBool = (v: unknown): boolean => v === true || String(v).toLowerCase() === 'true'
  const isBusy = (msg: string): boolean => /系统繁忙|稍后重试|请稍候|busy/i.test(msg)
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const postForm = async (url: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, TIMEOUT_MS)
      try {
        const resp = await fetch(url, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: new URLSearchParams(params).toString(),
          signal: controller.signal,
        })
        if (!resp.ok) throw Object.assign(new Error(`HTTP ${resp.status}`), { httpStatus: resp.status })
        const json = asRec(JSON.parse(await resp.text()))
        const ci = asRec(json.ClientInfo)
        if (ci.IsLogin === false) throw Object.assign(new Error('EASY 登录态已失效，请重新登录。'), { fatal: true })
        if (ci.Status === false && isBusy(asText(ci.Message)) && attempt < 3) {
          await waitMs(250 * attempt)
          continue
        }
        return json
      } catch (err) {
        lastErr = timedOut ? new Error('请求超时') : err
        if (err && typeof err === 'object' && 'fatal' in err) throw err
        if (attempt < 3 && /超时|HTTP\s*(?:408|429|5\d\d)|Failed to fetch|NetworkError/i.test(String(lastErr))) {
          await waitMs(250 * attempt)
          continue
        }
        throw lastErr
      } finally {
        clearTimeout(timer)
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('EASY 请求失败')
  }

  try {
    const searchRes = await postForm('/AjaxServers/CaseInfo.ashx', searchParams)
    const rows = Array.isArray(searchRes.TableRows) ? searchRes.TableRows.map(asRec) : []
    const targetUpper = caseNumber.trim().toUpperCase()
    const exactRows = rows.filter(r => asText(r.case_volume_customer).toUpperCase() === targetUpper)
    const pool = exactRows.length ? exactRows : rows
    if (!pool.length) {
      return { ok: false, notFound: true, error: `EASY 未查到客户文号「${caseNumber}」对应案件。` }
    }
    const picked =
      pool.find(r => /中国|^CN$/i.test(asText(r.country_name) || asText(r.country_id))) ?? pool[0]
    const caseId = asText(picked.case_id)
    if (!caseId) {
      return { ok: false, notFound: true, error: `案件「${caseNumber}」缺少 case_id。` }
    }

    const element =
      `&lt;p_case_info&gt;&lt;case_id&gt;${caseId}&lt;/case_id&gt;` +
      `&lt;case_name&gt;&lt;/case_name&gt;&lt;customer_id&gt;&lt;/customer_id&gt;` +
      `&lt;is_essence_exam&gt;&lt;/is_essence_exam&gt;&lt;is_ahead_pub&gt;&lt;/is_ahead_pub&gt;` +
      `&lt;is_confidential_request&gt;&lt;/is_confidential_request&gt;&lt;is_speed_checkd&gt;&lt;/is_speed_checkd&gt;` +
      `&lt;is_request_das&gt;&lt;/is_request_das&gt;&lt;hearing_the_case&gt;&lt;/hearing_the_case&gt;` +
      `&lt;is_fast_services_case&gt;&lt;/is_fast_services_case&gt;&lt;is_fee_reduce&gt;&lt;/is_fee_reduce&gt;` +
      `&lt;fee_reduce_stage&gt;&lt;/fee_reduce_stage&gt;&lt;fee_reduce_grade&gt;&lt;/fee_reduce_grade&gt;` +
      `&lt;is_examine_delay&gt;&lt;/is_examine_delay&gt;&lt;/p_case_info&gt;` +
      `&lt;p_case_advance_info&gt;&lt;case_id&gt;${caseId}&lt;/case_id&gt;&lt;examine_delay&gt;&lt;/examine_delay&gt;&lt;/p_case_advance_info&gt;`

    const [patentRes, appsRes, invsRes] = await Promise.all([
      postForm('/AjaxServers/PatentAction.ashx', {
        Call: 'GetPatentData',
        KeyColumn: 'case_id',
        Element: element,
        log_pagename: 'CaseInfo.aspx',
      }),
      postForm('/AjaxServers/CaseInfo.ashx', {
        Call: 'GetApplicantList',
        obj_id: caseId,
        pageIndex: '1',
        pageSize: '50',
        log_pagename: 'CaseInfo.aspx',
      }),
      postForm('/AjaxServers/PatentAction.ashx', {
        Call: 'GetCaseInventor',
        apply_id: caseId,
        pageIndex: '1',
        pageSize: '50',
        log_pagename: 'CaseInfo.aspx',
      }),
    ])

    for (const [label, res] of [
      ['基本信息', patentRes],
      ['申请人列表', appsRes],
      ['发明人列表', invsRes],
    ] as const) {
      const ci = asRec(res.ClientInfo)
      if (ci.Status === false) {
        return { ok: false, error: `读取案件${label}失败：${asText(ci.Message) || 'EASY 返回异常'}` }
      }
    }

    const info = asRec(Array.isArray(patentRes.p_case_info) ? patentRes.p_case_info[0] : undefined)
    const adv = asRec(Array.isArray(patentRes.p_case_advance_info) ? patentRes.p_case_advance_info[0] : undefined)
    const customerId = asText(info.customer_id) || asText(picked.customer_id)
    const cleanCustomerName = asText(picked.customer_name).replace(/^\([^)]+\)\s*/, '').trim()

    type CachedPoolEntry = {
      expiresAt: number
      data?: GeelyEasyCaseSnapshot['customerApplicants']
      promise?: Promise<GeelyEasyCaseSnapshot['customerApplicants']>
    }
    const POOL_CACHE_TTL_MS = 5 * 60 * 1000
    const cacheRoot = window as unknown as {
      __patmailGeelyApplicantPoolCache?: Map<string, CachedPoolEntry>
    }
    if (!cacheRoot.__patmailGeelyApplicantPoolCache) {
      cacheRoot.__patmailGeelyApplicantPoolCache = new Map()
    }
    const poolCache = cacheRoot.__patmailGeelyApplicantPoolCache
    const poolCacheKey = `${customerId}::${cleanCustomerName}`

    const loadCustomerApplicantsUncached = async (): Promise<GeelyEasyCaseSnapshot['customerApplicants']> => {
      const applicantMap = new Map<string, GeelyEasyCaseSnapshot['customerApplicants'][number]>()
      const upsertApplicantRow = (r: Record<string, unknown>, fromFullList: boolean) => {
        const applicantId = asText(r.applicant_id)
        const name = asText(r.applicant_name_cn) || asText(r.applicant_name)
        if (!applicantId || !name) return
        const prev = applicantMap.get(applicantId)
        const next: GeelyEasyCaseSnapshot['customerApplicants'][number] = {
          applicantId,
          name,
          customerId: asText(r.customer_id) || prev?.customerId || '',
          applicantNameEn: asText(r.applicant_name_en) || prev?.applicantNameEn || '',
          contactAddressCn: asText(r.contact_address_cn) || prev?.contactAddressCn || '',
          tel: asText(r.tel) || prev?.tel || '',
          proxyNo: asText(r.proxy_no) || prev?.proxyNo || '',
          idNumber: asText(r.id_number) || prev?.idNumber || '',
          postcode: asText(r.postcode) || prev?.postcode || '',
          applicantCode: asText(r.applicant_code) || prev?.applicantCode || '',
        }
        if (!prev || fromFullList) {
          applicantMap.set(applicantId, next)
        }
      }

      if (cleanCustomerName) {
        const fetchCustomerApplicantsPage = async (pageIndex: number) =>
          postForm('/AjaxServers/Customer.ashx', {
            Call: 'GetApplicantList',
            pageIndex: String(pageIndex),
            pageSize: '500',
            customer_name: cleanCustomerName,
            applicant_name: '',
            contact_address: '',
            applicant_type_id: '',
            is_feereduction: '',
            startday: '',
            endday: '',
            record_start_date_one: '',
            record_start_date_two: '',
            searchrole: '1',
            country_id: '',
            is_feemonitor: '',
            head_user: '',
            applicant_code: '',
            contact_address_en: '',
            colsel: '',
            _t: String(Date.now()),
            log_pagename: 'ApplicantList.aspx',
          }).catch(() => ({ TableRows: [], TableRowsCount: '0' }))

        const page1 = await fetchCustomerApplicantsPage(1)
        const rows1 = Array.isArray(page1.TableRows) ? page1.TableRows.map(asRec) : []
        for (const r of rows1) upsertApplicantRow(r, true)
        const totalCount = Number.parseInt(asText(page1.TableRowsCount) || String(rows1.length), 10) || 0
        if (totalCount > 500 && rows1.length >= 500) {
          const page2 = await fetchCustomerApplicantsPage(2)
          const rows2 = Array.isArray(page2.TableRows) ? page2.TableRows.map(asRec) : []
          for (const r of rows2) upsertApplicantRow(r, true)
        }
      }

      if (customerId) {
        const custRes = await postForm('/AjaxServers/PatentAction.ashx', {
          Call: 'GetCustApplicant',
          customer_id: customerId,
          log_pagename: 'CaseInfo.aspx',
        }).catch(() => ({ TableRows: [] }))
        const custRows = Array.isArray(custRes.TableRows) ? custRes.TableRows.map(asRec) : []
        for (const r of custRows) upsertApplicantRow(r, false)
      }

      return [...applicantMap.values()]
    }

    let customerApplicants: GeelyEasyCaseSnapshot['customerApplicants'] = []
    if (customerId || cleanCustomerName) {
      const now = Date.now()
      const cached = poolCache.get(poolCacheKey)
      if (cached?.data && cached.expiresAt > now) {
        customerApplicants = cached.data
      } else if (cached?.promise) {
        customerApplicants = await cached.promise
      } else {
        const inflight = loadCustomerApplicantsUncached()
          .then(list => {
            if (list.length > 0) {
              poolCache.set(poolCacheKey, { expiresAt: Date.now() + POOL_CACHE_TTL_MS, data: list })
            } else {
              poolCache.delete(poolCacheKey)
            }
            return list
          })
          .catch(err => {
            poolCache.delete(poolCacheKey)
            throw err
          })
        poolCache.set(poolCacheKey, { expiresAt: now + POOL_CACHE_TTL_MS, promise: inflight })
        customerApplicants = await inflight
      }
    }

    const appRows = Array.isArray(appsRes.TableRows) ? appsRes.TableRows.map(asRec) : []
    const invRows = Array.isArray(invsRes.TableRows) ? invsRes.TableRows.map(asRec) : []

    const snapshot: GeelyEasyCaseSnapshot = {
      caseId,
      caseVolume: asText(picked.case_volume),
      customerVolume: asText(picked.case_volume_customer) || caseNumber,
      customerId,
      caseName: asText(info.case_name) || asText(picked.case_name),
      appNo: asText(picked.app_no),
      caseStatus: asText(picked.case_status),
      countryName: asText(picked.country_name),
      flags: {
        is_essence_exam: asBool(info.is_essence_exam),
        is_ahead_pub: asBool(info.is_ahead_pub),
        is_confidential_request: asBool(info.is_confidential_request),
        is_speed_checkd: asBool(info.is_speed_checkd),
        is_request_das: asBool(info.is_request_das),
        hearing_the_case: asBool(info.hearing_the_case),
        is_fast_services_case: asBool(info.is_fast_services_case),
        is_fee_reduce: asBool(info.is_fee_reduce),
        is_examine_delay: asBool(info.is_examine_delay),
      },
      feeReduceStage: asText(info.fee_reduce_stage),
      feeReduceGrade: asText(info.fee_reduce_grade),
      examineDelay: asText(adv.examine_delay),
      applicants: appRows
        .map(r => ({
          applicantId: asText(r.applicant_id),
          name: asText(r.applicant_name_cn) || asText(r.applicant_name),
        }))
        .filter(a => a.name),
      inventors: invRows
        .map(r => ({
          inventorId: asText(r.inventor_id),
          name: asText(r.inventor_name_cn) || asText(r.name_cn) || asText(r.inventor_name),
          idNumber: asText(r.id_number) || asText(r.identity_card) || asText(r.id_no) || asText(r.card_no) || asText(r.certificate_no),
          country: asText(r.country_name) || asText(r.country),
        }))
        .filter(i => i.name),
      customerApplicants,
    }
    return { ok: true, snapshot }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Self-contained MAIN-world writer for `代理机构递交`:
 * Incrementally updates basic info (UpdatePatentInfo), adds missing matched applicants (AddApplicant),
 * adds missing inventors (AddInventor for existing customer pool, InsertInventorNew for brand new),
 * and verifies every step via live readback.
 */
export async function runGeelyExecuteFilingSyncPageWorld(
  payload: GeelyFilingSyncPayload
): Promise<{
  ok: boolean
  steps: GeelyExecutionStep[]
  verifiedByReadback: boolean
  writeStarted: boolean
  error?: string
}> {
  const TIMEOUT_MS = 25_000
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const asField = (v: unknown): string =>
    typeof v === 'string'
      ? v.trim()
      : typeof v === 'boolean'
        ? v
          ? '1'
          : '0'
        : typeof v === 'number'
          ? String(v).trim()
          : ''
  const asBool = (v: unknown): boolean =>
    v === true || (typeof v === 'string' && v.toLowerCase() === 'true')
  const norm = (v: string): string => v.replace(/\s+/g, '').replace(/（/g, '(').replace(/）/g, ')').toLowerCase()
  const escXml = (v: string): string => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

  const isBusy = (msg: string): boolean => /系统繁忙|稍后重试|请稍候|busy/i.test(msg)
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const postForm = async (url: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, TIMEOUT_MS)
    try {
      const resp = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams(params).toString(),
        signal: controller.signal,
      })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const json = asRec(JSON.parse(await resp.text()))
      const ci = asRec(json.ClientInfo)
      if (ci.IsLogin === false) throw Object.assign(new Error('EASY 登录态已失效，请重新登录。'), { fatal: true })
      return json
    } catch (err) {
      if (timedOut) throw new Error('请求超时')
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  const postReadForm = async (url: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const json = await postForm(url, params)
        const ci = asRec(json.ClientInfo)
        if (ci.Status === false && isBusy(asText(ci.Message)) && attempt < 3) {
          await waitMs(250 * attempt)
          continue
        }
        return json
      } catch (err) {
        lastErr = err
        if (err && typeof err === 'object' && 'fatal' in err) throw err
        if (attempt < 3 && /超时|HTTP\s*(?:408|429|5\d\d)|Failed to fetch|NetworkError/i.test(String(err))) {
          await waitMs(250 * attempt)
          continue
        }
        throw err
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('EASY 回查失败')
  }

  const postWriteWithRetry = async (
    url: string,
    params: Record<string, string>,
    checkAlreadyDone?: () => Promise<boolean>
  ): Promise<Record<string, unknown>> => {
    let lastJson: Record<string, unknown> | null = null
    let lastErr: unknown
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (attempt > 1 && checkAlreadyDone) {
        try {
          if (await checkAlreadyDone()) {
            return { ClientInfo: { Status: true, Result: true, Message: '回查已生效' } }
          }
        } catch {
          // continue retry
        }
      }
      try {
        const json = await postForm(url, params)
        lastJson = json
        const ci = asRec(json.ClientInfo)
        if (ci.Status === false && isBusy(asText(ci.Message)) && attempt < 3) {
          await waitMs(400 * attempt)
          continue
        }
        return json
      } catch (err) {
        lastErr = err
        if (err && typeof err === 'object' && 'fatal' in err) throw err
        if (attempt < 3 && /超时|HTTP\s*(?:408|429|5\d\d)|Failed to fetch|NetworkError/i.test(String(err))) {
          await waitMs(400 * attempt)
          continue
        }
        throw err
      }
    }
    if (lastJson) return lastJson
    throw lastErr instanceof Error ? lastErr : new Error('EASY 写入失败')
  }

  const steps: GeelyExecutionStep[] = []
  let writeStarted = false

  try {
    // Step 1: UpdatePatentInfo (basic + advance fields)
    const basicEntries = Object.entries(payload.basicFields || {})
    const advEntries = Object.entries(payload.advanceFields || {})
    if (basicEntries.length > 0 || advEntries.length > 0) {
      let xml = ''
      if (basicEntries.length > 0) {
        xml += `&lt;p_case_info&gt;&lt;case_id&gt;${escXml(payload.caseId)}&lt;/case_id&gt;`
        for (const [k, v] of basicEntries) {
          xml += `&lt;${k}&gt;${escXml(v)}&lt;/${k}&gt;`
        }
        xml += '&lt;/p_case_info&gt;'
      }
      if (advEntries.length > 0) {
        xml += `&lt;p_case_advance_info&gt;&lt;case_id&gt;${escXml(payload.caseId)}&lt;/case_id&gt;`
        for (const [k, v] of advEntries) {
          xml += `&lt;${k}&gt;${escXml(v)}&lt;/${k}&gt;`
        }
        xml += '&lt;/p_case_advance_info&gt;'
      }
      const verifyXml =
        `&lt;p_case_info&gt;&lt;case_id&gt;${escXml(payload.caseId)}&lt;/case_id&gt;` +
        basicEntries.map(([k]) => `&lt;${k}&gt;&lt;/${k}&gt;`).join('') +
        '&lt;/p_case_info&gt;' +
        (advEntries.length > 0
          ? `&lt;p_case_advance_info&gt;&lt;case_id&gt;${escXml(payload.caseId)}&lt;/case_id&gt;` +
            advEntries.map(([k]) => `&lt;${k}&gt;&lt;/${k}&gt;`).join('') +
            '&lt;/p_case_advance_info&gt;'
          : '')
      const verifyUpdateReadback = async (): Promise<string[]> => {
        const readRes = await postReadForm('/AjaxServers/PatentAction.ashx', {
          Call: 'GetPatentData',
          KeyColumn: 'case_id',
          Element: verifyXml,
          log_pagename: 'CaseInfo.aspx',
        })
        const info = asRec(Array.isArray(readRes.p_case_info) ? readRes.p_case_info[0] : undefined)
        const adv = asRec(Array.isArray(readRes.p_case_advance_info) ? readRes.p_case_advance_info[0] : undefined)
        const mismatches: string[] = []
        for (const [k, wanted] of basicEntries) {
          const actual = info[k]
          if (wanted === 'true') {
            if (!asBool(actual)) mismatches.push(k)
          } else if (asText(actual) !== wanted) {
            mismatches.push(k)
          }
        }
        for (const [k, wanted] of advEntries) {
          if (asText(adv[k]) !== wanted) mismatches.push(k)
        }
        return mismatches
      }
      writeStarted = true
      const updateRes = await postWriteWithRetry(
        '/AjaxServers/PatentAction.ashx',
        {
          Call: 'UpdatePatentInfo',
          KeyColumn: 'case_id',
          Element: xml,
          log_pagename: 'CaseInfo.aspx',
        },
        async () => (await verifyUpdateReadback()).length === 0
      )
      const uci = asRec(updateRes.ClientInfo)
      if (uci.Status === false) {
        steps.push({ name: '更新基本信息', ok: false, detail: asText(uci.Message) || 'UpdatePatentInfo 未返回成功' })
        return { ok: false, steps, verifiedByReadback: false, writeStarted, error: asText(uci.Message) || '更新基本信息失败' }
      }
      // Readback verify (runs even when Status !== false && Result !== true to avoid false negatives)
      const mismatches = await verifyUpdateReadback()
      if (mismatches.length > 0) {
        const detail = uci.Result !== true && asText(uci.Message)
          ? `${asText(uci.Message)}（回查不一致：${mismatches.join('、')}）`
          : `回查不一致字段：${mismatches.join('、')}`
        steps.push({ name: '更新基本信息', ok: false, detail })
        return { ok: false, steps, verifiedByReadback: false, writeStarted, error: detail }
      }
      steps.push({ name: '更新基本信息', ok: true, detail: `已回查确认 ${basicEntries.length + advEntries.length} 项` })
    }

    // Step 2: Add missing applicants (prefer full EASY applicant library first; auto-create only if absent)
    const createNames = (payload.applicantsToCreate ?? []).map(n => n.trim()).filter(Boolean)
    const allApplicantsToBind: Array<{ applicantId: string; name: string }> = [...payload.applicantsToAdd]
    let matchedPoolCount = 0
    let createdAppCount = 0
    if (createNames.length > 0) {
      const scorePoolCandidate = (r: Record<string, unknown>): number => {
        let completeness = 0
        if (asText(r.contact_address_cn)) completeness += 30
        if (asText(r.proxy_no)) completeness += 30
        const idNum = asText(r.id_number)
        if (idNum && idNum !== '0') completeness += 20
        if (asText(r.applicant_name_en)) completeness += 15
        if (asText(r.tel)) completeness += 10
        const postcode = asText(r.postcode)
        if (postcode && postcode !== '0') completeness += 5
        const code = asText(r.applicant_code)
        if (code) completeness += 5
        let score = completeness
        if (payload.customerId && asText(r.customer_id) === payload.customerId) {
          score += completeness > 0 ? 1000 : 10
        }
        if (code) {
          if (/预审/.test(code)) score += payload.isPreExam ? 40 : -40
          if (/PCT/i.test(code)) score += payload.isPct ? 40 : -40
          if (/国内/.test(code) && !payload.isPct) score += 10
        }
        return score
      }

      const findBestInLibrary = async (name: string): Promise<string> => {
        const res = await postReadForm('/AjaxServers/Customer.ashx', {
          Call: 'GetApplicantList',
          pageIndex: '1',
          pageSize: '50',
          customer_name: '',
          applicant_name: name,
          contact_address: '',
          applicant_type_id: '',
          is_feereduction: '',
          startday: '',
          endday: '',
          record_start_date_one: '',
          record_start_date_two: '',
          searchrole: '1',
          country_id: '',
          is_feemonitor: '',
          head_user: '',
          applicant_code: '',
          contact_address_en: '',
          colsel: '',
          _t: String(Date.now()),
          log_pagename: 'ApplicantList.aspx',
        }).catch(() => ({ TableRows: [] }))
        const targetKey = norm(name)
        const exactRows = (Array.isArray(res.TableRows) ? res.TableRows.map(asRec) : []).filter(
          r => asText(r.applicant_id) && norm(asText(r.applicant_name_cn) || asText(r.applicant_name)) === targetKey
        )
        let bestId = ''
        let bestScore = -Infinity
        for (const r of exactRows) {
          const s = scorePoolCandidate(r)
          if (s > bestScore) {
            bestScore = s
            bestId = asText(r.applicant_id)
          }
        }
        if (bestId) return bestId
        if (payload.customerId) {
          const custRes = await postReadForm('/AjaxServers/PatentAction.ashx', {
            Call: 'GetCustApplicant',
            customer_id: payload.customerId,
            log_pagename: 'CaseInfo.aspx',
          }).catch(() => ({ TableRows: [] }))
          const hit = (Array.isArray(custRes.TableRows) ? custRes.TableRows.map(asRec) : []).find(
            r => asText(r.applicant_id) && norm(asText(r.applicant_name_cn) || asText(r.applicant_name)) === targetKey
          )
          if (hit) return asText(hit.applicant_id)
        }
        return ''
      }

      for (const name of createNames) {
        let aid = await findBestInLibrary(name)
        if (aid) {
          matchedPoolCount += 1
        } else {
          if (!payload.customerId) {
            const msg = '缺少 customer_id，无法新建客户申请人'
            steps.push({ name: '补充申请人', ok: false, detail: msg })
            return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
          }
          writeStarted = true
          const createRes = await postWriteWithRetry(
            '/AjaxServers/Customer.ashx',
            {
              Call: 'SaveApplicantInfo',
              customer_id: payload.customerId,
              applicant_id: '',
              old_applicant_name_cn: '',
              old_applicant_code: '',
              applicant_invoice_title: '',
              applicant_invoice_code: '',
              applicant_name_cn: name,
              applicant_name_en: '',
              applicant_code: '',
              contact_address_cn: '',
              contact_address_en: '',
              applicant_type_id: 'D342061A-1837-4F4D-B9AD-E6A468D12A65',
              applicant_entity_type_id: '',
              applicant_name_other: '',
              contact_name: '',
              tel: '',
              mobile: '',
              fax: '',
              email: '',
              country_id: 'CN',
              province_id: '',
              city_id: '',
              trade_area_id: '',
              postcode: '',
              applicant_pay_fees: '0',
              id_type: '',
              id_number: '',
              o_cer_no: '',
              remark: '',
              is_default: '0',
              applicantproxy: '',
              applicantFeeReduction: '',
              residence_country: 'CN',
              first: '0',
              is_tel_showqqs: '0',
              is_invoice: '0',
              proxy_no: '',
              pct_proxy_no: '',
              is_feemonitor: '0',
              monitor_type: '',
              feemonitor_direction: '',
              is_long_entrust_feemonitor: '0',
              long_entrust_monitor_type: '',
              long_entrust_feemonitor_direction: '',
              business_no: '',
              jc_id: '',
              first_name_en: '',
              first_name_cn: '',
              last_name_cn: '',
              last_name_en: '',
              floor_en: '',
              floor_cn: '',
              city_en: '',
              city_cn: '',
              registration_code: '',
              is_fee_reduce_record: '0',
              case_type: '',
              is_essence_exam: '0',
              is_ahead_pub: '0',
              is_speed_checkd: '0',
              is_request_das: '0',
              is_fee_reduce: '0',
              is_confidential_request: '0',
              examine_delay: '',
              other_address: '',
              creditworthiness: '',
              charge_dept_id: '',
              APPagencyFeeOA: '0',
              jx_applicant_discount: '0',
              APPagencyFeeXSQ: '0',
              APPtermDiscountOA: '0',
              APPtermDiscountXSQ: '0',
              applicant_name_jp: '',
              applicant_name_sk: '',
              cpc_c_name: '',
              cpc_c_tel: '',
              cpc_c_postalcode: '',
              cpc_c_email: '',
              cpc_c_country_id: '',
              cpc_c_province_id: '',
              cpc_c_city: '',
              cpc_c_city_cn: '',
              cpc_c_addr: '',
              hague_c_name: '',
              hague_c_tel: '',
              hague_c_postalcode: '',
              hague_c_email: '',
              hague_c_country_id: '',
              hague_c_province_id: '',
              hague_c_city: '',
              hague_c_city_cn: '',
              hague_c_addr: '',
              cepct_name_cn: '',
              cepct_first_name_cn: '',
              cepct_name_en: '',
              cepct_first_name_en: '',
              cepct_country_id: '',
              cepct_divprovince_id: '',
              cepct_city_id_cn: '',
              cepct_city_id_en: '',
              cepct_contact_address_cn: '',
              cepct_contact_address_en: '',
              cepct_floor_cn: '',
              cepct_floor_en: '',
              cepct_phone: '',
              cepct_postcode: '',
              cepct_fax: '',
              cepct_email: '',
              cepct_purpose: '',
              cepct_type: '',
              poa_name: '',
              poa_title: '',
              samename_applicant: '',
              log_pagename: 'Applicant.aspx',
            },
            async () => Boolean(await findBestInLibrary(name))
          )
          const cci = asRec(createRes.ClientInfo)
          const infoArr = Array.isArray(createRes.ApplicantInfo) ? createRes.ApplicantInfo.map(asRec) : []
          aid = asText(infoArr[0]?.applicant_id) || (await findBestInLibrary(name))
          if (!aid && (cci.Result !== true || cci.Status === false)) {
            aid = await findBestInLibrary(name)
            if (!aid) {
              const msg = asText(cci.Message) || `新建申请人失败：${name}`
              steps.push({ name: '补充申请人', ok: false, detail: msg })
              return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
            }
          } else if (aid) {
            createdAppCount += 1
          }
        }
        if (!aid) {
          const msg = `新建申请人未返回 applicant_id：${name}`
          steps.push({ name: '补充申请人', ok: false, detail: msg })
          return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
        }
        allApplicantsToBind.push({ applicantId: aid, name })
      }
      if (createdAppCount > 0) {
        const cache = (window as unknown as { __patmailGeelyApplicantPoolCache?: Map<string, unknown> })
          .__patmailGeelyApplicantPoolCache
        if (cache) {
          const prefix = `${payload.customerId}::`
          for (const key of [...cache.keys()]) {
            if (!payload.customerId || key.startsWith(prefix)) {
              cache.delete(key)
            }
          }
        }
      }
    }

    if (allApplicantsToBind.length > 0) {
      const readCaseApplicantNames = async (): Promise<Set<string>> => {
        const res = await postReadForm('/AjaxServers/CaseInfo.ashx', {
          Call: 'GetApplicantList',
          obj_id: payload.caseId,
          pageIndex: '1',
          pageSize: '50',
          log_pagename: 'CaseInfo.aspx',
        })
        return new Set(
          (Array.isArray(res.TableRows) ? res.TableRows.map(asRec) : [])
            .map(r => norm(asText(r.applicant_name_cn) || asText(r.applicant_name)))
        )
      }
      const preExistingApps = await readCaseApplicantNames().catch(() => new Set<string>())
      for (const app of allApplicantsToBind) {
        if (preExistingApps.has(norm(app.name))) continue
        writeStarted = true
        const addRes = await postWriteWithRetry(
          '/AjaxServers/PatentAction.ashx',
          {
            Call: 'AddApplicant',
            applicantid: app.applicantId,
            applyid: payload.caseId,
            log_pagename: 'CaseInfo.aspx',
          },
          async () => (await readCaseApplicantNames()).has(norm(app.name))
        )
        const aci = asRec(addRes.ClientInfo)
        if (aci.Status === false) {
          const msg = asText(aci.Message) || `补充申请人失败：${app.name}`
          steps.push({ name: '补充申请人', ok: false, detail: msg })
          return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
        }
        if (aci.Result !== true && !(await readCaseApplicantNames()).has(norm(app.name))) {
          const msg = asText(aci.Message) || `补充申请人失败：${app.name}`
          steps.push({ name: '补充申请人', ok: false, detail: msg })
          return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
        }
      }
      const curNames = await readCaseApplicantNames()
      const missing = allApplicantsToBind.filter(a => !curNames.has(norm(a.name)))
      if (missing.length > 0) {
        const msg = `申请人回查未命中：${missing.map(m => m.name).join('、')}`
        steps.push({ name: '补充申请人', ok: false, detail: msg })
        return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
      }
      const detailParts: string[] = []
      if (matchedPoolCount > 0) detailParts.push(`库内优选 ${matchedPoolCount}`)
      if (createdAppCount > 0) detailParts.push(`新建入池 ${createdAppCount}`)
      steps.push({
        name: '补充申请人',
        ok: true,
        detail: detailParts.length > 0
          ? `已回查确认 ${allApplicantsToBind.length} 位（${detailParts.join('，')}）`
          : `已回查确认 ${allApplicantsToBind.length} 位`,
      })
    }

    // Helper: fill missing id_number on an existing inventor record while preserving all existing fields
    const patchInventorIdNumber = async (
      inventorId: string,
      inv: { name: string; country: string; idType: string; idNumber: string }
    ): Promise<{ ok: true; patched: boolean } | { ok: false; error: string }> => {
      const targetId = inv.idNumber.trim().toUpperCase()
      if (!inventorId || !targetId) return { ok: true, patched: false }
      const infoRes = await postReadForm('/AjaxServers/Customer.ashx', {
        Call: 'GetInventorInfo',
        inventor_id: inventorId,
        log_pagename: 'Inventor.aspx',
      })
      const infoCi = asRec(infoRes.ClientInfo)
      if (infoCi.Status === false) {
        return { ok: false, error: asText(infoCi.Message) || `读取发明人详情失败：${inv.name}` }
      }
      const row = asRec(Array.isArray(infoRes.InventorInfo) ? infoRes.InventorInfo[0] : undefined)
      if (asText(row.id_number).toUpperCase() === targetId) {
        return { ok: true, patched: false }
      }
      const saveParams: Record<string, string> = {
        Call: 'SaveInventorInfo',
        customer_id: asField(row.customer_id) || payload.customerId,
        inventor_id: inventorId,
        inventor_name_cn: asField(row.inventor_name_cn) || inv.name,
        inventor_name_en: asField(row.inventor_name_en),
        contact_address_cn: asField(row.contact_address_cn),
        contact_address_en: asField(row.contact_address_en),
        country_id: asField(row.country_id) || (inv.country === '中国' || !inv.country ? 'CN' : ''),
        country_district: asField(row.country_district),
        id_number: targetId,
        id_type: asField(row.id_type) || (inv.idType === '居民身份证' ? '身份证' : inv.idType || '身份证'),
        tel: asField(row.tel),
        mobile: asField(row.mobile),
        email: asField(row.email),
        qq: asField(row.qq),
        inventor_employer: asField(row.inventor_employer),
        remark: asField(row.remark),
        code: asField(row.code),
        postcode: asField(row.postcode),
        is_techContact: asField(row.is_techContact) || '0',
        inventor_name_jp: asField(row.inventor_name_jp),
        inventor_name_sk: asField(row.inventor_name_sk),
        city_id: asField(row.city_id),
        province_id: asField(row.province_id),
        first_name_en: asField(row.first_name_en),
        first_name_cn: asField(row.first_name_cn),
        last_name_cn: asField(row.last_name_cn),
        last_name_en: asField(row.last_name_en),
        floor_en: asField(row.floor_en),
        floor_cn: asField(row.floor_cn),
        city_en: asField(row.city_en),
        city_cn: asField(row.city_cn),
        log_pagename: 'Inventor.aspx',
      }
      writeStarted = true
      const saveRes = await postWriteWithRetry(
        '/AjaxServers/Customer.ashx',
        saveParams,
        async () => {
          const checkRes = await postReadForm('/AjaxServers/Customer.ashx', {
            Call: 'GetInventorInfo',
            inventor_id: inventorId,
            log_pagename: 'Inventor.aspx',
          })
          const r2 = asRec(Array.isArray(checkRes.InventorInfo) ? checkRes.InventorInfo[0] : undefined)
          return asText(r2.id_number).toUpperCase() === targetId
        }
      )
      const sci = asRec(saveRes.ClientInfo)
      if (sci.Status === false) {
        return { ok: false, error: asText(sci.Message) || `补写发明人证件号失败：${inv.name}` }
      }
      const savedArr = Array.isArray(saveRes.InventorInfo) ? saveRes.InventorInfo.map(asRec) : []
      if (sci.Result !== true && savedArr.length === 0) {
        const checkRes = await postReadForm('/AjaxServers/Customer.ashx', {
          Call: 'GetInventorInfo',
          inventor_id: inventorId,
          log_pagename: 'Inventor.aspx',
        }).catch(() => ({ InventorInfo: [] }))
        const r2 = asRec(Array.isArray(checkRes.InventorInfo) ? checkRes.InventorInfo[0] : undefined)
        if (asText(r2.id_number).toUpperCase() !== targetId) {
          return { ok: false, error: asText(sci.Message) || `补写发明人证件号失败：${inv.name}` }
        }
      }
      return { ok: true, patched: true }
    }

    // Step 3: Patch missing inventor IDs + add missing inventors (patch pool entry ID before AddInventor if needed)
    const idUpdates = payload.inventorsToUpdateId ?? []
    if (payload.inventorsToAdd.length > 0 || idUpdates.length > 0) {
      let patchedIdCount = 0
      for (const u of idUpdates) {
        const patchRes = await patchInventorIdNumber(u.inventorId, u)
        if (!patchRes.ok) {
          steps.push({ name: '补充发明人', ok: false, detail: patchRes.error })
          return { ok: false, steps, verifiedByReadback: false, writeStarted, error: patchRes.error }
        }
        if (patchRes.patched) patchedIdCount += 1
      }

      const readCaseInventors = async (): Promise<Map<string, { inventorId: string; idNumber: string }>> => {
        const res = await postReadForm('/AjaxServers/PatentAction.ashx', {
          Call: 'GetCaseInventor',
          apply_id: payload.caseId,
          pageIndex: '1',
          pageSize: '50',
          log_pagename: 'CaseInfo.aspx',
        })
        const m = new Map<string, { inventorId: string; idNumber: string }>()
        for (const r of Array.isArray(res.TableRows) ? res.TableRows.map(asRec) : []) {
          const n = norm(asText(r.inventor_name_cn) || asText(r.name_cn) || asText(r.inventor_name))
          const idNum = (asText(r.id_number) || asText(r.identity_card) || asText(r.id_no) || asText(r.card_no)).toUpperCase()
          const iid = asText(r.inventor_id)
          if (n) m.set(n, { inventorId: iid, idNumber: idNum })
        }
        return m
      }

      const preCaseInvMap = await readCaseInventors().catch(() => new Map<string, { inventorId: string; idNumber: string }>())

      let poolRows: Array<Record<string, unknown>> = []
      if (payload.inventorsToAdd.length > 0 && payload.customerId) {
        const poolRes = await postReadForm('/AjaxServers/PatentAction.ashx', {
          Call: 'GetCustomerInventors',
          customer_id: payload.customerId,
          log_pagename: 'AddInventorNew.aspx',
        }).catch(() => ({ TableRows: [] }))
        poolRows = Array.isArray(poolRes.TableRows) ? poolRes.TableRows.map(asRec) : []
      }
      const toBind: Array<{ inventorId: string; inv: { name: string; country: string; idType: string; idNumber: string }; poolHasId: boolean }> = []
      const toInsert: Array<{ name: string; country: string; idType: string; idNumber: string }> = []
      for (const inv of payload.inventorsToAdd) {
        const targetId = inv.idNumber.trim().toUpperCase()
        const targetName = norm(inv.name)
        const alreadyOnCase = preCaseInvMap.get(targetName)
        if (alreadyOnCase) {
          if (targetId && !alreadyOnCase.idNumber && alreadyOnCase.inventorId) {
            const patchRes = await patchInventorIdNumber(alreadyOnCase.inventorId, inv)
            if (!patchRes.ok) {
              steps.push({ name: '补充发明人', ok: false, detail: patchRes.error })
              return { ok: false, steps, verifiedByReadback: false, writeStarted, error: patchRes.error }
            }
            if (patchRes.patched) patchedIdCount += 1
          }
          continue
        }
        const hit = poolRows.find(r => {
          const rId = (asText(r.id_number) || asText(r.identity_card) || asText(r.id_no) || asText(r.card_no)).toUpperCase()
          const rName = norm(asText(r.inventor_name_cn) || asText(r.name_cn) || asText(r.inventor_name))
          if (targetId && rId && rId === targetId) return true
          if (targetName && rName === targetName && (!targetId || !rId)) return true
          return false
        })
        const hitId = hit ? asText(hit.inventor_id) : ''
        if (hitId) {
          const rId = (asText(hit?.id_number) || asText(hit?.identity_card) || asText(hit?.id_no) || asText(hit?.card_no)).trim()
          toBind.push({ inventorId: hitId, inv, poolHasId: Boolean(rId) })
        } else {
          toInsert.push(inv)
        }
      }
      for (const item of toBind) {
        if (!item.poolHasId && item.inv.idNumber.trim()) {
          const patchRes = await patchInventorIdNumber(item.inventorId, item.inv)
          if (!patchRes.ok) {
            steps.push({ name: '补充发明人', ok: false, detail: patchRes.error })
            return { ok: false, steps, verifiedByReadback: false, writeStarted, error: patchRes.error }
          }
          if (patchRes.patched) patchedIdCount += 1
        }
        writeStarted = true
        const bindRes = await postWriteWithRetry(
          '/AjaxServers/PatentAction.ashx',
          {
            Call: 'AddInventor',
            inventor_id: item.inventorId,
            apply_id: payload.caseId,
            log_pagename: 'SelectInventors.aspx',
          },
          async () => (await readCaseInventors()).has(norm(item.inv.name))
        )
        const bci = asRec(bindRes.ClientInfo)
        if (bci.Status === false) {
          const msg = asText(bci.Message) || '绑定已有发明人失败'
          steps.push({ name: '补充发明人', ok: false, detail: msg })
          return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
        }
        if (bci.Result !== true && !(await readCaseInventors()).has(norm(item.inv.name))) {
          const msg = asText(bci.Message) || '绑定已有发明人失败'
          steps.push({ name: '补充发明人', ok: false, detail: msg })
          return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
        }
      }
      if (toInsert.length > 0) {
        writeStarted = true
        const insRes = await postWriteWithRetry(
          '/AjaxServers/PatentAction.ashx',
          {
            Call: 'InsertInventorNew',
            customer_id: payload.customerId,
            apply_id: payload.caseId,
            inventors: JSON.stringify(toInsert),
            log_pagename: 'AddInventorNew.aspx',
          },
          async () => {
            const cur = await readCaseInventors()
            return toInsert.every(item => cur.has(norm(item.name)))
          }
        )
        const ici = asRec(insRes.ClientInfo)
        if (ici.Status === false) {
          const msg = asText(ici.Message) || '批量新增发明人失败'
          steps.push({ name: '补充发明人', ok: false, detail: msg })
          return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
        }
        if (ici.Result !== true) {
          const cur = await readCaseInventors()
          if (!toInsert.every(item => cur.has(norm(item.name)))) {
            const msg = asText(ici.Message) || '批量新增发明人失败'
            steps.push({ name: '补充发明人', ok: false, detail: msg })
            return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
          }
        }
      }
      const curByNameMap = await readCaseInventors()
      const missingInv = payload.inventorsToAdd.filter(i => {
        const got = curByNameMap.get(norm(i.name))
        if (!got) return true
        const wantId = i.idNumber.trim().toUpperCase()
        return Boolean(wantId) && got.idNumber !== wantId
      })
      const missingUpdatedIds = idUpdates.filter(u => {
        const got = curByNameMap.get(norm(u.name))
        return !got || got.idNumber !== u.idNumber.trim().toUpperCase()
      })
      if (missingInv.length > 0 || missingUpdatedIds.length > 0) {
        const names = [...missingInv.map(m => m.name), ...missingUpdatedIds.map(m => m.name)]
        const msg = `发明人及证件号回查不一致：${names.join('、')}`
        steps.push({ name: '补充发明人', ok: false, detail: msg })
        return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
      }
      const parts: string[] = []
      if (payload.inventorsToAdd.length > 0) parts.push(`关联 ${toBind.length}，新增 ${toInsert.length}`)
      if (patchedIdCount > 0) parts.push(`补全证件号 ${patchedIdCount}`)
      steps.push({
        name: '补充发明人',
        ok: true,
        detail: `已回查确认${parts.length ? `（${parts.join('，')}）` : ''}`,
      })
    }

    return { ok: true, steps, verifiedByReadback: true, writeStarted }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      steps,
      verifiedByReadback: false,
      writeStarted: err && typeof err === 'object' && 'fatal' in err ? false : writeStarted,
      error: msg,
    }
  }
}

/**
 * Self-contained MAIN-world reader for `授权办登意见` (zero writes):
 * Looks up case via ICSearchList, then fetches GetPatentData (fee reduce) + GetProcList.
 */
export async function runGeelyInspectGrantCasePageWorld(
  searchParams: Record<string, string>,
  caseNumber: string
): Promise<GeelyInspectGrantCaseReply> {
  const TIMEOUT_MS = 25_000
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const asBool = (v: unknown): boolean => v === true || String(v).toLowerCase() === 'true'
  const isBusy = (msg: string): boolean => /系统繁忙|稍后重试|请稍候|busy/i.test(msg)
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const postForm = async (url: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, TIMEOUT_MS)
      try {
        const resp = await fetch(url, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: new URLSearchParams(params).toString(),
          signal: controller.signal,
        })
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        const json = asRec(JSON.parse(await resp.text()))
        const ci = asRec(json.ClientInfo)
        if (ci.IsLogin === false) throw Object.assign(new Error('EASY 登录态已失效，请重新登录。'), { fatal: true })
        if (ci.Status === false && isBusy(asText(ci.Message)) && attempt < 3) {
          await waitMs(250 * attempt)
          continue
        }
        return json
      } catch (err) {
        lastErr = timedOut ? new Error('请求超时') : err
        if (err && typeof err === 'object' && 'fatal' in err) throw err
        if (attempt < 3 && /超时|HTTP\s*(?:408|429|5\d\d)|Failed to fetch|NetworkError/i.test(String(lastErr))) {
          await waitMs(250 * attempt)
          continue
        }
        throw lastErr
      } finally {
        clearTimeout(timer)
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('EASY 请求失败')
  }

  try {
    const searchRes = await postForm('/AjaxServers/CaseInfo.ashx', searchParams)
    const rows = Array.isArray(searchRes.TableRows) ? searchRes.TableRows.map(asRec) : []
    const targetUpper = caseNumber.trim().toUpperCase()
    const exactRows = rows.filter(r => asText(r.case_volume_customer).toUpperCase() === targetUpper)
    const pool = exactRows.length ? exactRows : rows
    if (!pool.length) {
      return { ok: false, notFound: true, error: `EASY 未查到客户文号「${caseNumber}」对应案件。` }
    }
    const picked =
      pool.find(r => /中国|^CN$/i.test(asText(r.country_name) || asText(r.country_id))) ?? pool[0]
    const caseId = asText(picked.case_id)
    if (!caseId) {
      return { ok: false, notFound: true, error: `案件「${caseNumber}」缺少 case_id。` }
    }

    const [patentRes, procRes] = await Promise.all([
      postForm('/AjaxServers/PatentAction.ashx', {
        Call: 'GetPatentData',
        KeyColumn: 'case_id',
        Element: `&lt;p_case_info&gt;&lt;case_id&gt;${caseId}&lt;/case_id&gt;&lt;is_fee_reduce&gt;&lt;/is_fee_reduce&gt;&lt;fee_reduce_grade&gt;&lt;/fee_reduce_grade&gt;&lt;/p_case_info&gt;`,
        log_pagename: 'CaseInfo.aspx',
      }),
      postForm('/AjaxServers/CaseInfo.ashx', {
        Call: 'GetProcList',
        case_id: caseId,
        nofinish: 'false',
        pageIndex: '1',
        pageSize: '50',
        log_pagename: 'CaseInfo.aspx',
      }),
    ])
    for (const [label, res] of [
      ['基本信息', patentRes],
      ['处理事项', procRes],
    ] as const) {
      const ci = asRec(res.ClientInfo)
      if (ci.Status === false) {
        return { ok: false, error: `读取办登案件${label}失败：${asText(ci.Message) || 'EASY 返回异常'}` }
      }
    }
    const info = asRec(Array.isArray(patentRes.p_case_info) ? patentRes.p_case_info[0] : undefined)
    const procRows = Array.isArray(procRes.TableRows) ? procRes.TableRows.map(asRec) : []
    const procs: GeelyEasyProcItem[] = procRows.map(p => ({
      procId: asText(p.proc_id),
      ctrlProc: asText(p.ctrl_proc),
      reviewStage: asText(p.review_stage),
      procStatus: asText(p.proc_status),
      intDueDate: asText(p.int_due_date),
      cusDueDate: asText(p.cus_due_date),
      legalDueDate: asText(p.legal_due_date),
      finishDate: asText(p.finish_date),
      pics: asText(p.pics),
      foreignPics: asText(p.foreign_pics),
      reviseUser: asText(p.revise_user),
      procNote: asText(p.proc_note),
    }))
    const snapshot: GeelyGrantCaseSnapshot = {
      caseId,
      caseVolume: asText(picked.case_volume),
      customerVolume: asText(picked.case_volume_customer) || caseNumber,
      caseName: asText(picked.case_name),
      appNo: asText(picked.app_no),
      caseStatus: asText(picked.case_status),
      countryName: asText(picked.country_name),
      isFeeReduce: asBool(info.is_fee_reduce),
      feeReduceGrade: asText(info.fee_reduce_grade),
      procs,
    }
    return { ok: true, snapshot }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function stablePatchHash(payload: GeelyFilingSyncPayload): string {
  const canonical = JSON.stringify({
    b: Object.entries(payload.basicFields).sort(),
    a: Object.entries(payload.advanceFields).sort(),
    ap: payload.applicantsToAdd.map(x => x.applicantId).sort(),
    apc: [...(payload.applicantsToCreate ?? [])].sort(),
    iv: payload.inventorsToAdd.map(x => `${x.name}:${x.idNumber}`).sort(),
    ivu: (payload.inventorsToUpdateId ?? []).map(x => `${x.inventorId}:${x.idNumber}`).sort(),
  })
  let h = 2166136261
  for (let i = 0; i < canonical.length; i += 1) {
    h ^= canonical.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16)
}

export function createGeelyBusinessActions(host: GeelyBusinessHost) {
  const wal = new GeelyFilingSyncWal(host.journal)

  const executeEasyReadScriptWithRetry = async <T extends { ok: boolean; error?: string }, TArgs extends unknown[]>(
    func: (...args: TArgs) => Promise<T>,
    args: TArgs,
    fallbackError: string
  ): Promise<T | { ok: false; error: string }> => {
    let lastError = ''
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const ctx = await host.getConnectionContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号。' }
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' }
      }
      try {
        const res = await host.executeScript({
          target: { tabId: ctx.easyTabId, frameIds: [0] },
          world: 'MAIN',
          func,
          args,
        })
        const reply = res?.[0]?.result as T | undefined
        if (reply && typeof reply === 'object') {
          return reply
        }
        lastError = fallbackError
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
      }
      if (attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 350))
      }
    }
    return { ok: false, error: lastError || fallbackError }
  }

  return {
    async inspectFilingCase(caseNumberRaw: string): Promise<GeelyInspectFilingCaseReply> {
      const caseNumber = caseNumberRaw.trim().toUpperCase()
      if (!caseNumber) return { ok: false, error: '缺少客户文号。' }
      return executeEasyReadScriptWithRetry(
        runGeelyInspectFilingCasePageWorld,
        [buildGeelyCaseSearchParams(caseNumber), caseNumber],
        'EASY 页面未返回案件信息。'
      )
    },

    async executeFilingSync(payload: GeelyFilingSyncPayload): Promise<GeelyExecuteFilingSyncReply> {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截吉利递交信息回填。' }
      }
      const hasChanges =
        Object.keys(payload.basicFields || {}).length > 0 ||
        Object.keys(payload.advanceFields || {}).length > 0 ||
        (payload.applicantsToAdd || []).length > 0 ||
        (payload.applicantsToCreate || []).length > 0 ||
        (payload.inventorsToAdd || []).length > 0 ||
        (payload.inventorsToUpdateId || []).length > 0
      if (!hasChanges) {
        const receipt: GeelyFilingSyncReceipt = {
          caseNumber: payload.caseNumber,
          caseId: payload.caseId,
          caseVolume: payload.caseVolume,
          status: 'no_changes',
          steps: [],
          finishedAt: new Date().toISOString(),
        }
        return { ok: true, receipt }
      }

      const ctx = await host.getConnectionContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号。' }
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' }
      }
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const easyTabId = ctx.easyTabId
      const canDispatch = async () => {
        const latest = await host.getConnectionContext()
        return (
          host.isWriteSwitchOpen() &&
          latest.sessionStatus === 'authenticated' &&
          latest.easyOrigin === expectedOrigin &&
          latest.operatorId.toLowerCase() === expectedOperator &&
          latest.easyTabId === easyTabId
        )
      }
      const scope = JSON.stringify([
        'geely-filing-sync',
        expectedOrigin,
        expectedOperator,
        payload.caseNumber.toUpperCase(),
        payload.caseId,
        stablePatchHash(payload),
      ])

      const verifyLiveSatisfied = async (): Promise<boolean | null> => {
        try {
          const check = await host.executeScript({
            target: { tabId: easyTabId, frameIds: [0] },
            world: 'MAIN',
            func: runGeelyInspectFilingCasePageWorld,
            args: [buildGeelyCaseSearchParams(payload.caseNumber), payload.caseNumber],
          })
          const liveReply = check[0]?.result as GeelyInspectFilingCaseReply | undefined
          if (!liveReply?.ok) return null
          return isGeelyFilingPayloadSatisfied(payload, liveReply.snapshot)
        } catch {
          return null
        }
      }

      try {
        let verifiedAlreadySatisfied = false
        const execRes = await wal.run(
          scope,
          true,
          'geely-filing-sync',
          canDispatch,
          async checkpoint => {
            if (verifiedAlreadySatisfied) {
              await checkpoint({ phase: 'completed', writeStarted: false, lastStep: '回查已一致，自动结单' })
              return {
                ok: true,
                steps: [{ name: 'WAL 核验', ok: true, detail: '已回查确认 EASY 原站状态一致' }],
                verifiedByReadback: true,
                writeStarted: false,
              }
            }
            await checkpoint({ phase: 'writing', writeStarted: true, lastStep: '开始回填' })
            const injected = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runGeelyExecuteFilingSyncPageWorld,
              args: [payload],
            })
            const reply = (injected[0]?.result as {
              ok: boolean
              steps: GeelyExecutionStep[]
              verifiedByReadback: boolean
              writeStarted: boolean
              error?: string
            } | undefined) ?? {
              ok: false,
              steps: [],
              verifiedByReadback: false,
              writeStarted: true,
              error: 'EASY 页面未返回回填回执。',
            }
            if (reply.ok && reply.verifiedByReadback) {
              await checkpoint({ phase: 'completed', writeStarted: true, lastStep: '已回查确认' })
            }
            return reply
          },
          {
            initial: { phase: 'init', writeStarted: false },
            canResume: (v): v is { phase: 'init' | 'writing' | 'completed'; writeStarted: boolean; lastStep?: string } =>
              isRecord(v) && v.writeStarted === false,
            verifyPending: async () => {
              const satisfied = await verifyLiveSatisfied()
              if (satisfied === true) {
                verifiedAlreadySatisfied = true
                return { phase: 'init', writeStarted: false }
              }
              if (satisfied === false) return { phase: 'init', writeStarted: false }
              return undefined
            },
          }
        )
        const receipt: GeelyFilingSyncReceipt = {
          caseNumber: payload.caseNumber,
          caseId: payload.caseId,
          caseVolume: payload.caseVolume,
          status: execRes.ok ? 'synced' : execRes.writeStarted ? 'pending_verification' : 'failed',
          steps: execRes.steps,
          finishedAt: new Date().toISOString(),
          verifiedByReadback: execRes.verifiedByReadback,
          writeStarted: execRes.writeStarted,
          ...(execRes.error ? { error: execRes.error } : {}),
        }
        return execRes.ok ? { ok: true, receipt } : { ok: false, error: execRes.error || '回填未完成', receipt }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const isWalCompleted = msg.includes('该工作流写入已完成')
        const isWalPending = msg.includes('上次工作流写入结果未确认')
        if (isWalCompleted || isWalPending) {
          const satisfied = await verifyLiveSatisfied()
          if (satisfied === true) {
            const receipt: GeelyFilingSyncReceipt = {
              caseNumber: payload.caseNumber,
              caseId: payload.caseId,
              caseVolume: payload.caseVolume,
              status: 'synced',
              steps: [{ name: 'WAL 核验', ok: true, detail: '已回查确认 EASY 原站状态一致' }],
              finishedAt: new Date().toISOString(),
              verifiedByReadback: true,
            }
            return { ok: true, receipt }
          }
          if (satisfied === false) {
            const retryRes = await wal.run(
              scope,
              false,
              'geely-filing-sync-reverify',
              canDispatch,
              async checkpoint => {
                await checkpoint({ phase: 'writing', writeStarted: true, lastStep: '补写重试' })
                const injected = await host.executeScript({
                  target: { tabId: easyTabId, frameIds: [0] },
                  world: 'MAIN',
                  func: runGeelyExecuteFilingSyncPageWorld,
                  args: [payload],
                })
                const reply = (injected[0]?.result as {
                  ok: boolean
                  steps: GeelyExecutionStep[]
                  verifiedByReadback: boolean
                  writeStarted: boolean
                  error?: string
                } | undefined) ?? {
                  ok: false,
                  steps: [],
                  verifiedByReadback: false,
                  writeStarted: true,
                  error: 'EASY 页面未返回回填回执。',
                }
                if (reply.ok && reply.verifiedByReadback) {
                  await checkpoint({ phase: 'completed', writeStarted: true, lastStep: '已回查确认' })
                }
                return reply
              },
              {
                initial: { phase: 'init', writeStarted: false },
                canResume: (v): v is { phase: 'init' | 'writing' | 'completed'; writeStarted: boolean; lastStep?: string } =>
                  isRecord(v) && v.writeStarted === false,
                verifyPending: async () => {
                  const s = await verifyLiveSatisfied()
                  if (s === false) return { phase: 'init', writeStarted: false }
                  return undefined
                },
              }
            )
            const receipt: GeelyFilingSyncReceipt = {
              caseNumber: payload.caseNumber,
              caseId: payload.caseId,
              caseVolume: payload.caseVolume,
              status: retryRes.ok ? 'synced' : retryRes.writeStarted ? 'pending_verification' : 'failed',
              steps: retryRes.steps,
              finishedAt: new Date().toISOString(),
              verifiedByReadback: retryRes.verifiedByReadback,
              writeStarted: retryRes.writeStarted,
              ...(retryRes.error ? { error: retryRes.error } : {}),
            }
            return retryRes.ok ? { ok: true, receipt } : { ok: false, error: retryRes.error || '回填未完成', receipt }
          }
          const receipt: GeelyFilingSyncReceipt = {
            caseNumber: payload.caseNumber,
            caseId: payload.caseId,
            caseVolume: payload.caseVolume,
            status: 'pending_verification',
            steps: [{ name: 'WAL 核验', ok: false, detail: '无法连通 EASY 核验，请稍后重试' }],
            finishedAt: new Date().toISOString(),
            error: msg,
          }
          return { ok: false, error: msg, receipt }
        }
        const receipt: GeelyFilingSyncReceipt = {
          caseNumber: payload.caseNumber,
          caseId: payload.caseId,
          caseVolume: payload.caseVolume,
          status: 'failed',
          steps: [{ name: 'WAL 保护', ok: false, detail: msg }],
          finishedAt: new Date().toISOString(),
          error: msg,
        }
        return { ok: false, error: msg, receipt }
      }
    },

    async inspectGrantCase(caseNumberRaw: string): Promise<GeelyInspectGrantCaseReply> {
      const caseNumber = caseNumberRaw.trim().toUpperCase()
      if (!caseNumber) return { ok: false, error: '缺少客户文号。' }
      return executeEasyReadScriptWithRetry(
        runGeelyInspectGrantCasePageWorld,
        [buildGeelyCaseSearchParams(caseNumber), caseNumber],
        'EASY 页面未返回案件处理事项。'
      )
    },

    async syncFilingWalStates(caseNumbers: string[]): Promise<GeelySyncFilingWalStatesReply> {
      const ctx = await host.getConnectionContext()
      if (!ctx.easyOrigin || !ctx.operatorId) {
        return { ok: true, receipts: {} }
      }
      const wanted = new Set(caseNumbers.map(c => c.trim().toUpperCase()).filter(Boolean))
      if (!wanted.size) return { ok: true, receipts: {} }
      try {
        const headsReply = await host.journal({ slot: 'workflow-write', op: 'heads' })
        const heads = Array.isArray(headsReply.payload) ? headsReply.payload : []
        const expectedOrigin = ctx.easyOrigin
        const expectedOperator = ctx.operatorId.toLowerCase()
        const latestAt = new Map<string, number>()
        const receipts: Record<string, GeelyFilingSyncReceipt> = {}
        for (const rawHead of heads) {
          if (!isRecord(rawHead) || typeof rawHead.scope !== 'string') continue
          let parsed: unknown
          try {
            parsed = JSON.parse(rawHead.scope)
          } catch {
            continue
          }
          if (!Array.isArray(parsed) || parsed[0] !== 'geely-filing-sync') continue
          if (parsed[1] !== expectedOrigin || String(parsed[2] || '').toLowerCase() !== expectedOperator) continue
          const caseNumber = String(parsed[3] || '').toUpperCase()
          const caseId = String(parsed[4] || '')
          if (!wanted.has(caseNumber)) continue
          const rec = isRecord(rawHead.payload) ? rawHead.payload : null
          if (!rec) continue
          const state = typeof rec.state === 'string' ? rec.state : ''
          const progress = isRecord(rec.progress) ? rec.progress : null
          const atMs = typeof rec.at === 'number' ? rec.at : Date.parse(typeof rawHead.at === 'string' ? rawHead.at : '') || 0
          if ((latestAt.get(caseNumber) ?? -1) > atMs) continue
          let status: GeelyFilingSyncReceipt['status'] | null = null
          if (state === 'completed') status = 'synced'
          else if (state === 'pending' && progress?.writeStarted !== false) status = 'pending_verification'
          if (!status) continue
          latestAt.set(caseNumber, atMs)
          receipts[caseNumber] = {
            caseNumber,
            caseId,
            caseVolume: '',
            status,
            steps: [{ name: 'WAL 账本', ok: status === 'synced', detail: status === 'synced' ? '历史回查已确认' : '上次写入结果待核验' }],
            finishedAt: atMs ? new Date(atMs).toISOString() : '',
            verifiedByReadback: status === 'synced',
          }
        }
        return { ok: true, receipts }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}
