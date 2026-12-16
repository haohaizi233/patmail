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

    let customerApplicants: Array<{ applicantId: string; name: string }> = []
    if (customerId) {
      const custRes = await postForm('/AjaxServers/PatentAction.ashx', {
        Call: 'GetCustApplicant',
        customer_id: customerId,
        log_pagename: 'CaseInfo.aspx',
      }).catch(() => ({ TableRows: [] }))
      const custRows = Array.isArray(custRes.TableRows) ? custRes.TableRows.map(asRec) : []
      customerApplicants = custRows
        .map(r => ({
          applicantId: asText(r.applicant_id),
          name: asText(r.applicant_name_cn) || asText(r.applicant_name),
        }))
        .filter(a => a.applicantId && a.name)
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
  const asBool = (v: unknown): boolean => v === true || String(v).toLowerCase() === 'true'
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
      writeStarted = true
      const updateRes = await postForm('/AjaxServers/PatentAction.ashx', {
        Call: 'UpdatePatentInfo',
        KeyColumn: 'case_id',
        Element: xml,
        log_pagename: 'CaseInfo.aspx',
      })
      const uci = asRec(updateRes.ClientInfo)
      if (uci.Result !== true || uci.Status === false) {
        steps.push({ name: '更新基本信息', ok: false, detail: asText(uci.Message) || 'UpdatePatentInfo 未返回成功' })
        return { ok: false, steps, verifiedByReadback: false, writeStarted, error: asText(uci.Message) || '更新基本信息失败' }
      }
      // Readback verify
      const verifyXml =
        `&lt;p_case_info&gt;&lt;case_id&gt;${escXml(payload.caseId)}&lt;/case_id&gt;` +
        basicEntries.map(([k]) => `&lt;${k}&gt;&lt;/${k}&gt;`).join('') +
        '&lt;/p_case_info&gt;' +
        (advEntries.length > 0
          ? `&lt;p_case_advance_info&gt;&lt;case_id&gt;${escXml(payload.caseId)}&lt;/case_id&gt;` +
            advEntries.map(([k]) => `&lt;${k}&gt;&lt;/${k}&gt;`).join('') +
            '&lt;/p_case_advance_info&gt;'
          : '')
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
      if (mismatches.length > 0) {
        const detail = `回查不一致字段：${mismatches.join('、')}`
        steps.push({ name: '更新基本信息', ok: false, detail })
        return { ok: false, steps, verifiedByReadback: false, writeStarted, error: detail }
      }
      steps.push({ name: '更新基本信息', ok: true, detail: `已回查确认 ${basicEntries.length + advEntries.length} 项` })
    }

    // Step 2: Add missing matched applicants
    if (payload.applicantsToAdd.length > 0) {
      for (const app of payload.applicantsToAdd) {
        writeStarted = true
        const addRes = await postForm('/AjaxServers/PatentAction.ashx', {
          Call: 'AddApplicant',
          applicantid: app.applicantId,
          applyid: payload.caseId,
          log_pagename: 'CaseInfo.aspx',
        })
        const aci = asRec(addRes.ClientInfo)
        if (aci.Result !== true || aci.Status === false) {
          const msg = asText(aci.Message) || `补充申请人失败：${app.name}`
          steps.push({ name: '补充申请人', ok: false, detail: msg })
          return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
        }
      }
      const appsRead = await postReadForm('/AjaxServers/CaseInfo.ashx', {
        Call: 'GetApplicantList',
        obj_id: payload.caseId,
        pageIndex: '1',
        pageSize: '50',
        log_pagename: 'CaseInfo.aspx',
      })
      const curNames = new Set(
        (Array.isArray(appsRead.TableRows) ? appsRead.TableRows.map(asRec) : [])
          .map(r => norm(asText(r.applicant_name_cn) || asText(r.applicant_name)))
      )
      const missing = payload.applicantsToAdd.filter(a => !curNames.has(norm(a.name)))
      if (missing.length > 0) {
        const msg = `申请人回查未命中：${missing.map(m => m.name).join('、')}`
        steps.push({ name: '补充申请人', ok: false, detail: msg })
        return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
      }
      steps.push({ name: '补充申请人', ok: true, detail: `已回查确认 ${payload.applicantsToAdd.length} 位` })
    }

    // Step 3: Add missing inventors (bind existing pool entries first, InsertInventorNew for truly new)
    if (payload.inventorsToAdd.length > 0) {
      let poolRows: Array<Record<string, unknown>> = []
      if (payload.customerId) {
        const poolRes = await postReadForm('/AjaxServers/PatentAction.ashx', {
          Call: 'GetCustomerInventors',
          customer_id: payload.customerId,
          log_pagename: 'AddInventorNew.aspx',
        }).catch(() => ({ TableRows: [] }))
        poolRows = Array.isArray(poolRes.TableRows) ? poolRes.TableRows.map(asRec) : []
      }
      const toBind: string[] = []
      const toInsert: Array<{ name: string; country: string; idType: string; idNumber: string }> = []
      for (const inv of payload.inventorsToAdd) {
        const targetId = inv.idNumber.trim().toUpperCase()
        const targetName = norm(inv.name)
        const hit = poolRows.find(r => {
          const rId = (asText(r.id_number) || asText(r.identity_card) || asText(r.id_no) || asText(r.card_no)).toUpperCase()
          const rName = norm(asText(r.inventor_name_cn) || asText(r.name_cn) || asText(r.inventor_name))
          if (targetId && rId && rId === targetId) return true
          if (targetName && rName === targetName && (!targetId || !rId)) return true
          return false
        })
        const hitId = hit ? asText(hit.inventor_id) : ''
        if (hitId) toBind.push(hitId)
        else toInsert.push(inv)
      }
      for (const invId of toBind) {
        writeStarted = true
        const bindRes = await postForm('/AjaxServers/PatentAction.ashx', {
          Call: 'AddInventor',
          inventor_id: invId,
          apply_id: payload.caseId,
          log_pagename: 'SelectInventors.aspx',
        })
        const bci = asRec(bindRes.ClientInfo)
        if (bci.Result !== true || bci.Status === false) {
          const msg = asText(bci.Message) || '绑定已有发明人失败'
          steps.push({ name: '补充发明人', ok: false, detail: msg })
          return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
        }
      }
      if (toInsert.length > 0) {
        writeStarted = true
        const insRes = await postForm('/AjaxServers/PatentAction.ashx', {
          Call: 'InsertInventorNew',
          customer_id: payload.customerId,
          apply_id: payload.caseId,
          inventors: JSON.stringify(toInsert),
          log_pagename: 'AddInventorNew.aspx',
        })
        const ici = asRec(insRes.ClientInfo)
        if (ici.Result !== true || ici.Status === false) {
          const msg = asText(ici.Message) || '批量新增发明人失败'
          steps.push({ name: '补充发明人', ok: false, detail: msg })
          return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
        }
      }
      const invRead = await postReadForm('/AjaxServers/PatentAction.ashx', {
        Call: 'GetCaseInventor',
        apply_id: payload.caseId,
        pageIndex: '1',
        pageSize: '50',
        log_pagename: 'CaseInfo.aspx',
      })
      const curInvNames = new Set(
        (Array.isArray(invRead.TableRows) ? invRead.TableRows.map(asRec) : [])
          .map(r => norm(asText(r.inventor_name_cn) || asText(r.name_cn) || asText(r.inventor_name)))
      )
      const missingInv = payload.inventorsToAdd.filter(i => !curInvNames.has(norm(i.name)))
      if (missingInv.length > 0) {
        const msg = `发明人回查未命中：${missingInv.map(m => m.name).join('、')}`
        steps.push({ name: '补充发明人', ok: false, detail: msg })
        return { ok: false, steps, verifiedByReadback: false, writeStarted, error: msg }
      }
      steps.push({ name: '补充发明人', ok: true, detail: `已回查确认 ${payload.inventorsToAdd.length} 位（关联 ${toBind.length}，新增 ${toInsert.length}）` })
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
    iv: payload.inventorsToAdd.map(x => `${x.name}:${x.idNumber}`).sort(),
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

  return {
    async inspectFilingCase(caseNumberRaw: string): Promise<GeelyInspectFilingCaseReply> {
      const caseNumber = caseNumberRaw.trim().toUpperCase()
      if (!caseNumber) return { ok: false, error: '缺少客户文号。' }
      const ctx = await host.getConnectionContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号。' }
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' }
      }
      const res = await host.executeScript({
        target: { tabId: ctx.easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runGeelyInspectFilingCasePageWorld,
        args: [buildGeelyCaseSearchParams(caseNumber), caseNumber],
      })
      return (res[0]?.result as GeelyInspectFilingCaseReply | undefined) ?? {
        ok: false,
        error: 'EASY 页面未返回案件信息。',
      }
    },

    async executeFilingSync(payload: GeelyFilingSyncPayload): Promise<GeelyExecuteFilingSyncReply> {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截吉利递交信息回填。' }
      }
      const hasChanges =
        Object.keys(payload.basicFields || {}).length > 0 ||
        Object.keys(payload.advanceFields || {}).length > 0 ||
        (payload.applicantsToAdd || []).length > 0 ||
        (payload.inventorsToAdd || []).length > 0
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
        const execRes = await wal.run(
          scope,
          true,
          'geely-filing-sync',
          canDispatch,
          async checkpoint => {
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
      const ctx = await host.getConnectionContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号。' }
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' }
      }
      const res = await host.executeScript({
        target: { tabId: ctx.easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runGeelyInspectGrantCasePageWorld,
        args: [buildGeelyCaseSearchParams(caseNumber), caseNumber],
      })
      return (res[0]?.result as GeelyInspectGrantCaseReply | undefined) ?? {
        ok: false,
        error: 'EASY 页面未返回案件处理事项。',
      }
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
