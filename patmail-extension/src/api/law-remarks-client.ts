import { isRecord } from './response-guards'
import type { EasyOperation, EasyTransport } from './transport'
import { apiError, type ApiResult } from './types'
import { isLawId, type LawRemarkRow, type LawRemarkWrite } from '../shared/law-remarks'
import { isWriteSwitchOpen } from '../settings/write-switch'
import {
  appendMissingLaws,
  buildProcSaveElement,
  normalizeLawRemark,
  parseProcInfoSchema,
  type ProcInfoColumnDef,
} from '../workflow/law-remarks'
import { sha256Hex as lawRemarkDigest } from '../automation/sha256'
import { PATENT_CASE_TYPE_ID } from './notice-params'

const casePage = 'CaseManage.aspx'
const processPage = 'CaseProcInfo.aspx'
const reviewProcess = '处理审查意见'
const xmlField = (key: string, value = '') => `&lt;${key}&gt;${value}&lt;/${key}&gt;`
const str = (value: unknown): string => typeof value === 'string' ? value : ''
const equalId = (left: unknown, right: string) => str(left).toLowerCase() === right.toLowerCase()

const procSchemaCache = new Map<string, Promise<readonly ProcInfoColumnDef[]>>()

async function defaultLoadProcInfoSchema(): Promise<readonly ProcInfoColumnDef[]> {
  if (typeof globalThis.location === 'undefined' || !/^https?:$/i.test(globalThis.location.protocol)) {
    return []
  }
  const origin = globalThis.location.origin
  const cached = procSchemaCache.get(origin)
  if (cached) return cached
  const pending = (async () => {
    try {
      const res = await fetch('/Scripts/Page/Patent/CaseProcInfo.js', { credentials: 'same-origin' })
      if (!res.ok) return []
      const cols = parseProcInfoSchema(await res.text())
      if (!cols.length) procSchemaCache.delete(origin)
      return cols
    } catch {
      procSchemaCache.delete(origin)
      return []
    }
  })()
  procSchemaCache.set(origin, pending)
  return pending
}

export class LawRemarksClient {
  constructor(
    private readonly transport: Pick<EasyTransport, 'postImmediately'>,
    private readonly loadSchema: () => Promise<readonly ProcInfoColumnDef[]> = defaultLoadProcInfoSchema,
  ) {}

  private async read(operation: EasyOperation, fields: Record<string, string>): Promise<Record<string, unknown>> {
    const result = await this.transport.postImmediately(operation, new URLSearchParams(fields))
    if (!result.ok) throw new Error(result.error.message)
    const raw = result.data
    if (!isRecord(raw) || !isRecord(raw.ClientInfo) || raw.ClientInfo.IsLogin !== true || raw.ClientInfo.Status !== true) {
      throw new Error(isRecord(raw) && isRecord(raw.ClientInfo)
        ? str(raw.ClientInfo.Message) || 'EASY 会话或查询状态无效。'
        : 'EASY 查询回执格式无效。')
    }
    return raw
  }

  private async readProcess(procId: string, caseId: string): Promise<{ note: string; marketOrder: string; reviewed: boolean }> {
    const raw = await this.read('patentCaseData', {
      Call: 'GetPatentData', KeyColumn: 'proc_id',
      Element: xmlField('p_proc_info', xmlField('proc_id', procId) +
        xmlField('case_id') + xmlField('proc_note') + xmlField('market_order_no') + xmlField('is_review')),
      log_pagename: processPage
    })
    const row: unknown = Array.isArray(raw.p_proc_info) && raw.p_proc_info.length === 1 ? raw.p_proc_info[0] : null
    if (!isRecord(row) || !equalId(row.proc_id, procId) || !equalId(row.case_id, caseId) ||
        (row.proc_note !== null && typeof row.proc_note !== 'string')) {
      throw new Error('无法确认事项归属或原有备注，已停止此文号。')
    }
    return {
      note: normalizeLawRemark(str(row.proc_note)), marketOrder: str(row.market_order_no).trim(),
      reviewed: row.is_review === '1' || row.is_review === 1 || row.is_review === true
    }
  }

  async preview(volume: string, onlyProcId?: string): Promise<LawRemarkRow[]> {
    const cases = await this.read('icSearch', {
      Call: 'ICSearchList', case_type_id: PATENT_CASE_TYPE_ID, colsel: '', is_top_volume_search: '1',
      PageIndex: '1', PageSize: '100', log_pagename: casePage,
      Element: xmlField('case_type', PATENT_CASE_TYPE_ID) + xmlField('case_volume', volume) +
        xmlField('case_volume_customer', volume)
    })
    if (cases.TableRows !== null && !Array.isArray(cases.TableRows)) throw new Error('案件查询缺少结果列表。')
    const rows = Array.isArray(cases.TableRows) ? cases.TableRows : []
    const count = Number(cases.TableRowsCount)
    const matches = rows.filter(isRecord).filter(row => equalId(str(row.case_volume).trim(), volume))
    if (matches.length > 1 || count > rows.length || rows.length >= 100) {
      return [{ volume, status: 'ambiguous', message: '匹配多条或列表未读全，无法唯一确认案件。' }]
    }
    if (!matches.length) return [{ volume, status: 'not-found', message: '未找到精确匹配的我方文号。' }]
    if (['结案', '已结案'].includes(str(matches[0].case_status).trim())) {
      return [{ volume, status: 'unsupported', message: '案件已结案，请在 EASY 查看事项。' }]
    }
    const caseId = matches[0].case_id
    if (!isLawId(caseId)) throw new Error('案件 ID 无效。')

    const proc = await this.read('getProcList', {
      Call: 'GetProcList', case_id: caseId, Recent: 'true', tag: 'true', nofinish: '', proc_stage_pat: '',
      ctrlproc_class: '', search_no_key_fd: '', create_date_start: '', create_date_end: '',
      _PK: 'proc_id', pageIndex: '1', pageSize: '200', log_pagename: casePage
    })
    if (proc.TableRows !== null && !Array.isArray(proc.TableRows)) throw new Error('处理事项查询缺少结果列表。')
    const processes = Array.isArray(proc.TableRows) ? proc.TableRows : []
    if (processes.length >= 200 || Number(proc.TableRowsCount) > processes.length) throw new Error('事项列表未读全。')
    const targets = new Map<string, { procId: string; stage: string }>()
    for (const row of processes.filter(isRecord)) {
      if (str(row.ctrl_proc).trim() !== reviewProcess || (onlyProcId && !equalId(row.proc_id, onlyProcId))) continue
      if (!isLawId(row.proc_id) || !equalId(row.case_id, caseId)) throw new Error('处理审查意见的案件绑定无效。')
      targets.set(row.proc_id.toLowerCase(), { procId: row.proc_id, stage: str(row.review_stage).trim() })
    }
    if (!targets.size) return [{ volume, status: 'no-process', message: '未找到对应的处理审查意见事项。' }]

    const results: LawRemarkRow[] = []
    for (const { procId, stage } of targets.values()) {
      const row = { volume, process: reviewProcess, procId, stage }
      try {
        results.push(await this.previewProcess(row, caseId))
      } catch (error) {
        results.push({ ...row, status: 'failed', message: error instanceof Error ? error.message : '事项预检失败。' })
      }
    }
    return results
  }

  private async previewProcess(
    row: { volume: string; process: string; procId: string; stage: string },
    caseId: string,
  ): Promise<LawRemarkRow> {
    const { procId } = row
    const notice = await this.read('lawLoadNotice', { Call: 'LoadNoticeInfo', proc_id: procId, log_pagename: processPage })
    if (notice.HeBoList !== null && !Array.isArray(notice.HeBoList)) throw new Error('来文响应缺少引用法条列表。')
    const laws = (Array.isArray(notice.HeBoList) ? notice.HeBoList : []).filter(isRecord).map(row => str(row.reject_law))
    if (!appendMissingLaws('', laws)) {
      return { ...row, status: 'no-laws', message: '该事项关联的来文没有引用法条。' }
    }
    const { note: original, marketOrder, reviewed } = await this.readProcess(procId, caseId)
    const proposed = appendMissingLaws(original, laws)
    const preview = { ...row, original, proposed }
    if (proposed === original) return { ...preview, status: 'already-present', message: '引用法条已全部存在。' }
    if (reviewed || marketOrder || proposed.includes('\\') || proposed.length > 16_000) {
      return { ...preview, status: 'unsupported', message: '事项已审核、关联市场订单或备注格式受限，请在 EASY 核对。' }
    }
    const snapshot = lawRemarkDigest(original)
    const receipt = lawRemarkDigest(proposed)
    return { ...preview, target: { caseId, procId, snapshot, receipt }, status: 'ready', message: '待写入引用法条。' }
  }

  async write(input: LawRemarkWrite, canWrite: () => Promise<boolean>, verifyReceipt?: string): Promise<ApiResult<LawRemarkRow>> {
    const result = (status: LawRemarkRow['status'], message: string): ApiResult<LawRemarkRow> =>
      ({ ok: true, data: { volume: input.volume, status, message } })
    const verify = async (receipt: string): Promise<boolean> => {
      const { note } = await this.readProcess(input.procId, input.caseId)
      return lawRemarkDigest(note) === receipt
    }
    if (verifyReceipt) {
      try {
        if (await verify(verifyReceipt)) return result('verified', '已从 EASY 核实上次写入。')
      } catch { /* 原站暂时不可用时保留 WAL */ }
      return result('pending', '上次写入仍待核验，稍后可以再次回读。')
    }

    const version = await this.read('lawOldUpdateTime', { Call: 'GetOldUpdateTime', proc_id: input.procId, log_pagename: processPage })
    const oldUpdateTime = str(version.oldUpdateTime)
    if (!oldUpdateTime.trim()) return result('unsupported', '原站未提供事项更新时间。')
    const [fresh] = await this.preview(input.volume, input.procId)
    if (fresh.status !== 'ready' || !fresh.target || !equalId(fresh.target.procId, input.procId) ||
        !equalId(fresh.target.caseId, input.caseId) || fresh.target.snapshot !== input.snapshot ||
        fresh.target.receipt !== input.receipt || fresh.proposed === undefined) {
      if (await verify(input.receipt)) return result('verified', 'EASY 备注已包含本次写入结果。')
      return result('stale', '案件事项、引用法条或原备注已变化，请重新预检。')
    }
    if (!(await canWrite())) return apiError('BUSINESS_ERROR', '写入前 EASY 会话或写开关已变化。')
    const current = await this.read('lawIsNewInfo', {
      Call: 'IsNewInfo', proc_id: input.procId, old_update_time: oldUpdateTime, log_pagename: processPage
    })
    if (!isRecord(current.ClientInfo) || current.ClientInfo.Result !== true) return result('stale', '事项在预检期间发生变化，请重新预检。')
    if (!isWriteSwitchOpen()) return apiError('BUSINESS_ERROR', '写开关已关闭。')

    // EASY 先解码 Element 外层，再解析 XML。优先按原站 CaseProcPara.BaseInfo 完整栏位序列化，不可用时回退精简提交。
    const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/&/g, '&amp;')
    const schema = await this.loadSchema().catch(() => [] as readonly ProcInfoColumnDef[])
    let element: string
    if (schema.length > 0) {
      const loadElement = xmlField(
        'p_proc_info',
        xmlField('proc_id', input.procId) +
          schema.filter(col => col.name !== 'proc_id').map(col => xmlField(col.name)).join(''),
      )
      const full = await this.read('patentCaseData', {
        Call: 'GetPatentData',
        KeyColumn: 'proc_id',
        TableList: 'p_proc_info;',
        Element: loadElement,
        log_pagename: processPage,
      })
      const fullRow: unknown = Array.isArray(full.p_proc_info) && full.p_proc_info.length === 1 ? full.p_proc_info[0] : null
      if (!isRecord(fullRow) || !equalId(fullRow.proc_id, input.procId) || !equalId(fullRow.case_id, input.caseId)) {
        throw new Error('无法确认完整事项信息，已停止写入。')
      }
      element = buildProcSaveElement(input.procId, schema, fullRow, fresh.proposed)
    } else {
      element = xmlField('p_proc_info', xmlField('proc_id', input.procId) + xmlField('proc_note', escape(fresh.proposed)))
    }
    const body = new URLSearchParams({
      Call: 'SaveProcInfo', KeyColumn: 'proc_id', is_new: '0', is_notice: '', ctrl_notice: '', order_info: '',
      proc_agencyid: '', proc_casevolumeagency: '',
      log_pagename: processPage,
      Element: element,
    })
    let acknowledged = false
    let rejectedMessage = ''
    try {
      const saved = await this.transport.postImmediately('lawSaveProcInfo', body)
      if (saved.ok && isRecord(saved.data) && isRecord(saved.data.ClientInfo)) {
        const info = saved.data.ClientInfo
        acknowledged = info.IsLogin === true && info.Status === true && info.Result === true
        if (!acknowledged) {
          rejectedMessage = str(info.Message).trim() || 'EASY 拒绝了本次保存，备注未写入。'
        }
      }
    } catch { /* 写回执丢失后只回读 */ }
    try {
      const matched = await verify(input.receipt)
      if (matched) return result(acknowledged ? 'saved' : 'verified', '已回读确认 EASY 的事项备注。')
      if (rejectedMessage) return result('failed', rejectedMessage)
    } catch { /* 保留待核验记录 */ }
    return result('pending', '写入结果尚未确认，请稍后核验。')
  }
}
