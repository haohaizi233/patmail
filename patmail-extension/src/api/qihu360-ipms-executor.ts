import { numberToChineseRound, type Qihu360BranchId } from '../workflow/qihu360-transfer'
import { createQihu360Requester } from './qihu360-ipms-transport'

export interface Qihu360ExecRequest {
  branch: Qihu360BranchId
  managerNo: string
  workClass: string
  targetNoticeType: string
  reviewRound: number | null
  isDesignCase: boolean
  fieldValues: Record<string, string>
  abstractText: string
  pdfBase64: string
  pdfFileName: string
  dryRun: boolean
}

export interface Qihu360ExecResult {
  status: 'success' | 'dry_run' | 'skipped' | 'error' | 'pending'
  message: string
  steps: string[]
}

export type Qihu360ResumePhase = 'legacy' | 'fields' | 'upload' | 'uploaded' |
  'action-upload' | 'action-trigger' | 'action-save' | 'acceptance-upload' | 'acceptance-approve'
export type Qihu360WritePhase = Exclude<Qihu360ResumePhase, 'legacy'> | 'write'

type Qihu360ActionTarget = { kind: 'action'; caseId: string; actionId: string; workClassId: string; fileTypeId: string }
type Qihu360AcceptanceTarget = {
  kind: 'acceptance'; caseId: string; workflowRowId: string; taskId: string; workflowId: string; fileTypeId: string; commandId: string
}
export type Qihu360WriteTarget = Qihu360ActionTarget | Qihu360AcceptanceTarget

export interface Qihu360Execution {
  resume?: Qihu360ResumePhase
  resumeTarget?: Qihu360WriteTarget
  /** True when the previous pending WAL checkpoint is old enough (>= 120s) for any in-flight HTTP call to have settled. */
  settled?: boolean
  beforeWrite(phase: Qihu360WritePhase, target?: Qihu360WriteTarget): Promise<void>
}

type IpmsRequest = ReturnType<typeof createQihu360Requester>

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    binary += String.fromCharCode(...sub)
  }
  return btoa(binary)
}

function mimeTypeForFileName(fileName: string): string {
  const lower = fileName.trim().toLowerCase()
  if (lower.endsWith('.pdf')) return 'application/pdf'
  if (lower.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  if (lower.endsWith('.doc')) return 'application/msword'
  if (lower.endsWith('.xlsx')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  if (lower.endsWith('.zip')) return 'application/zip'
  return 'application/octet-stream'
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asRecordArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    : []
}

function hasPositiveReceipt(value: unknown): boolean {
  if (value === true) return true
  const rec = asRecord(value)
  const hasError = (rec.Error != null && rec.Error !== false && rec.Error !== 0 && rec.Error !== '') ||
    (rec.error != null && rec.error !== false && rec.error !== 0 && rec.error !== '')
  if (hasError || rec.success === false || rec.isSuccess === false || rec.Success === false) return false
  return rec.success === true || rec.isSuccess === true || rec.Success === true
}

function matchesFullManagerNo(name: unknown, managerNo: string): boolean {
  const value = asText(name).trim()
  return value === managerNo || value.startsWith(`${managerNo}_`) || value.startsWith(`${managerNo} `)
}

async function postGetDataList(
  request: IpmsRequest,
  filters: readonly Record<string, unknown>[],
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return asRecord(await request('/common/getdataList', new URLSearchParams({ filters: JSON.stringify(filters) }).toString(), signal))
}

async function readExactIpmsRecord(
  request: IpmsRequest, table: 'PDACTION' | 'WFOINS', id: string, fields: string, signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  const result = await postGetDataList(request, [{
    TableName: table, PageIndex: 1, PageSize: 2, QueryType: '1', Mode: 1, FixField: fields,
    TableFilter: { And: true, Not: false, OperateMode: '3', ChildFilters: [
      { And: true, Not: false, FilterName: 'ID', FilterValue: id, OperateMode: '3', ChildFilters: null },
    ] },
  }], signal)
  const rows = asRecordArray(asRecord(result[table]).Data)
  return rows.length === 1 && asText(rows[0].ID) === id ? rows[0] : undefined
}

async function readActionAttachments(
  request: IpmsRequest, target: Qihu360ActionTarget, fileName: string, signal?: AbortSignal,
): Promise<Array<Record<string, unknown>>> {
  const { caseId, actionId, workClassId, fileTypeId } = target
  const result = asRecord(await postInvoke(request, '010515:000005PL6C70I0000A00',
    ['', caseId, actionId, workClassId, null, 'notRefrence', 0], signal, true))
  const rows = asRecordArray(result.Data)
  if (!Array.isArray(result.Data) || (result.Count != null && Number(result.Count) !== rows.length)) {
    throw new Error('360 答复附件列表回执不完整，已暂停后续保存。')
  }
  const candidates = rows.filter(row => asText(row.FILENAME).trim() === fileName.trim())
  if (candidates.length === 1 && asText(candidates[0].FILESIZE).trim() && Number(candidates[0].FILESIZE) === 0) {
    throw new Error('360 IPMS 答复附件为 0 KB，已暂停后续保存。')
  }
  if (candidates.length !== 1 || !asText(candidates[0].ID) || asText(candidates[0].ACTIONNAME) !== fileTypeId ||
    !(Number(candidates[0].FILESIZE) > 0)) {
    throw new Error('360 答复附件绑定、类型或大小未确认，已暂停后续保存。')
  }
  return rows
}

function postInvoke(
  request: IpmsRequest,
  funcCode: string,
  parms: readonly unknown[],
  signal?: AbortSignal,
  retrySafe = false,
): Promise<unknown> {
  return request('/Common/invoke', new URLSearchParams({ funcCode, parms: JSON.stringify(parms) }).toString(), signal, retrySafe)
}

async function postSaveData(
  request: IpmsRequest,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const res = await request('/Common/SaveData', new URLSearchParams({ json: JSON.stringify(payload) }).toString(), signal, false)
  const expectedIds = asRecordArray(payload.Data).map(row => asText(row.ID)).filter(Boolean)
  const returnedIds = Array.isArray(res) ? res.map(asText) : []
  const matchedIds = expectedIds.length > 0 && expectedIds.length === returnedIds.length &&
    expectedIds.every(id => returnedIds.includes(id))
  if (!hasPositiveReceipt(res) && !matchedIds) {
    throw new Error('360 IPMS 保存数据回执不明确，需核验后再继续')
  }
  return res
}

const FINE_UPLOADER_PARAM_KEYS = [
  'BIZTYPE',
  'MAINID',
  'ACTIONID',
  'GROUPNAME',
  'FINSID',
  'TASKID',
  'WFOINSID',
  'MEMO',
  'PID',
  'LOGICKEY',
  'SELECTFIRST',
  'fType',
  'fPID',
  'fRemark',
] as const

async function postUploadFile(
  request: IpmsRequest,
  fields: Record<string, string>,
  pdfBase64: string,
  pdfFileName: string,
  signal?: AbortSignal
): Promise<void> {
  const base64 = pdfBase64.replace(/\s/g, '')
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const bytes = Math.floor(base64.length * 3 / 4) - padding
  if (bytes <= 0) {
    throw new Error('官文文件内容为空（0 字节），已拦截上传')
  }
  const uuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const mergedParams: Record<string, string> = {}
  for (const key of FINE_UPLOADER_PARAM_KEYS) {
    mergedParams[key] = ''
  }
  for (const [k, v] of Object.entries(fields)) {
    mergedParams[k] = v
  }
  const res = await request('/uploadHandler.ashx?flag=file', {
    fields: [...Object.entries(mergedParams), ['qquuid', uuid], ['qqfilename', pdfFileName], ['qqtotalfilesize', String(bytes)]],
    file: { name: pdfFileName, base64, mime: mimeTypeForFileName(pdfFileName) },
  }, signal, false)
  const rec = asRecord(res)
  if (!hasPositiveReceipt(rec) || rec.error) {
    throw new Error(asText(rec.msg) || asText(rec.Msg) || '360 PDF 上传失败')
  }
}

function getInoutCode(countryCode: string): string {
  if (countryCode === 'CN') return '01'
  if (countryCode === 'WO') return 'WO'
  return '02'
}

function formatYmd(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function parseYmd(value: string): Date | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(value.trim())
  if (!m) return null
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

function addDaysAndMonths(base: Date, days: number, months: number): Date {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate())
  if (days) d.setDate(d.getDate() + days)
  if (months) d.setMonth(d.getMonth() + months)
  return d
}

function pickActionMatch(
  rows: Array<Record<string, unknown>>,
  targetName: string
): Record<string, unknown> | undefined {
  const cleanTarget = targetName.trim()
  return (
    rows.find(r => asText(r.ACTIONNAME).trim() === cleanTarget) ??
    rows.find(r => asText(r.ACTIONNAME).trim().includes(cleanTarget)) ??
    rows.find(r => cleanTarget.includes(asText(r.ACTIONNAME).trim()) && asText(r.ACTIONNAME).trim().length > 0)
  )
}

async function fetchPatentMain(request: IpmsRequest, managerNo: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const res = await postGetDataList(
    request,
    [
      {
        TableName: 'PMPATENTMAIN',
        PageIndex: 1,
        PageSize: 5,
        QueryType: '1',
        FixField: 'ID,MANAGERNO,PATENTTITLE,COUNTRYCODE,APPTYPE,APPNO,APPDATE,STATUSCODE,TRANSACTOR',
        Mode: 1,
        TableFilter: {
          And: true,
          Not: false,
          OperateMode: '3',
          ChildFilters: [
            { And: true, Not: false, FilterName: 'MANAGERNO', FilterValue: managerNo, OperateMode: '3', ChildFilters: null },
          ],
        },
      },
    ],
    signal
  )
  const block = asRecord(res.PMPATENTMAIN)
  const matches = asRecordArray(block.Data).filter(row => asText(row.MANAGERNO).trim() === managerNo)
  const hit = matches[0]
  if (matches.length !== 1 || !hit || !asText(hit.ID)) {
    throw new Error(`360 IPMS 未找到管理编号为「${managerNo}」的唯一案件`)
  }
  return hit
}

async function fetchTsActions(
  request: IpmsRequest,
  appType: string,
  inout: string,
  normalOnly: boolean,
  signal?: AbortSignal
): Promise<Array<Record<string, unknown>>> {
  const childFilters: Array<Record<string, unknown>> = [
    { And: true, Not: false, FilterName: 'APPTYPE', FilterValue: appType, OperateMode: '0', ChildFilters: null },
    { And: true, Not: false, FilterName: 'ACTIONINOUT', FilterValue: inout, OperateMode: '0', ChildFilters: null },
  ]
  if (normalOnly) {
    childFilters.push({ And: true, Not: false, FilterName: 'NORMALFILE', FilterValue: '1', OperateMode: '3', ChildFilters: null })
  }
  const res = await postGetDataList(
    request,
    [
      {
        TableName: 'TSACTION',
        PageIndex: 1,
        PageSize: 200,
        QueryType: '1',
        FixField: 'ID,ACTIONNAME,APPTYPE,ACTIONINOUT,NORMALFILE',
        Mode: 1,
        Sort: 'ORDERID ASC',
        TableFilter: { And: true, Not: false, OperateMode: '3', ChildFilters: childFilters },
      },
    ],
    signal
  )
  return asRecordArray(asRecord(res.TSACTION).Data)
}

async function executeActionBranch(
  request: IpmsRequest,
  req: Qihu360ExecRequest,
  patent: Record<string, unknown>,
  expectedSkipToken: string,
  steps: string[],
  signal?: AbortSignal,
  execution?: Qihu360Execution,
): Promise<Qihu360ExecResult> {
  const resumeTarget = execution?.resumeTarget
  const caseId = asText(patent.ID)
  if (resumeTarget?.kind === 'action') {
    if (resumeTarget.caseId !== caseId) throw new Error('360 答复核验时案件标识已变化。')
    if (execution?.resume === 'action-save' || execution?.resume === 'action-trigger') {
      const saved = await readExactIpmsRecord(request, 'PDACTION', resumeTarget.actionId, 'ID,PATENTID,WORKCLASS,OFFICIALSENDDATE', signal)
      if (!saved || asText(saved.PATENTID) !== caseId || asText(saved.WORKCLASS) !== resumeTarget.workClassId ||
        (req.fieldValues.OFFICIALSENDDATE && !sameIpmsField(asText(saved.OFFICIALSENDDATE), req.fieldValues.OFFICIALSENDDATE))) {
        throw new Error('IPMS 暂未确认该答复已保存，请核验原站答复记录。')
      }
      await readActionAttachments(request, resumeTarget, req.pdfFileName, signal)
      return { status: 'success', message: '已核验 IPMS 答复及附件', steps }
    }
  }
  const statusName = asText(patent.STATUSCODENAME) || asText(patent.STATUSCODE)
  if (!resumeTarget && req.branch === 'examination' && expectedSkipToken && statusName.includes(expectedSkipToken)) {
    return {
      status: 'skipped',
      message: `360 案件状态为「${statusName}」，触发「${expectedSkipToken}」自动跳过`,
      steps,
    }
  }

  const appType = asText(patent.APPTYPE) || '1'
  const countryCode = asText(patent.COUNTRYCODE) || 'CN'
  const inout = getInoutCode(countryCode)
  steps.push(`查询 360 案件 ${req.managerNo} (${caseId})`)

  const limitRes = await postGetDataList(
    request,
    [
      {
        TableName: 'TSACTIONLIMIT',
        PageIndex: 1,
        PageSize: 20,
        QueryType: '1',
        FixField: 'WORKCLASS,COUNTRYCODE,INNERDAYS,ACTIONDAYS,ACTIONMONTHS,WORKFLWID,ISALARM,ISCOMPUTELIMIT,FIRSTDRAFTDAYS,MEMO,ALLOWSAME,STATUSCODE,MUSTFIELD',
        Mode: 1,
        Sort: 'SEQNO ASC',
        TableFilter: {
          And: true,
          Not: false,
          OperateMode: '3',
          ChildFilters: [
            { And: true, Not: false, FilterName: 'INOUT', FilterValue: inout, OperateMode: '3', ChildFilters: null },
            { And: true, Not: false, FilterName: 'APPTYPE', FilterValue: appType, OperateMode: '0', ChildFilters: null },
            { And: true, Not: false, FilterName: 'ISVALID', FilterValue: '1', OperateMode: '0', ChildFilters: null },
            { And: true, Not: false, FilterName: 'WORKCLASS', FilterValue: req.workClass, OperateMode: '0', ChildFilters: null },
          ],
        },
      },
    ],
    signal
  )
  const limitRows = asRecordArray(asRecord(limitRes.TSACTIONLIMIT).Data)
  const pickedLimit = req.branch === 'rejection'
    ? limitRows[0]
    : limitRows.find(r => !asText(r.WORKCLASS).includes('优先审查')) ?? limitRows[0]
  if (!pickedLimit || !asText(pickedLimit.ID)) {
    throw new Error(`360 TSACTIONLIMIT 未找到答复类型「${req.workClass}」`)
  }
  const workClassId = asText(pickedLimit.ID)
  const workClassName = asText(pickedLimit.WORKCLASS)
  steps.push(`匹配答复类型: ${workClassName} (${workClassId})`)

  const [agentRaw, actionIdRaw, actions, formInitRaw] = await Promise.all([
    postInvoke(request, '1409:000018IKTOMGI0000A02', [caseId, 'NEWESTOFFICECODE,NEWESTTRANSACTOR,COMPOSETYPE,ATTORNEY,ATTORNEYLINK'], signal, true),
    resumeTarget?.kind === 'action' ? Promise.resolve(resumeTarget.actionId) : postInvoke(request, '010515:000005LUUO5NH0000A00', [], signal),
    fetchTsActions(request, appType, inout, false, signal),
    postInvoke(request, '010515:000005OMRX5WV0000A00', ['000018VCJ3PHS000AA0W', '', '00001BVJYM1WF0000A00', workClassId], signal, true),
  ])

  const agentRow = asRecordArray(asRecord(agentRaw).Data)[0] ?? {}
  const actionId = asText(actionIdRaw)
  if (!actionId) throw new Error('生成答复主键 actionId 失败')

  const matchedFileType = pickActionMatch(actions, req.targetNoticeType)
  if (!matchedFileType && req.branch === 'examination') {
    throw new Error(`360 TSACTION 未找到附件类型「${req.targetNoticeType}」`)
  }
  const fTypeId = asText(matchedFileType?.ID) || workClassId
  const target: Qihu360ActionTarget = { kind: 'action', caseId, actionId, workClassId, fileTypeId: fTypeId }
  if (resumeTarget?.kind === 'action' && (resumeTarget.workClassId !== workClassId || resumeTarget.fileTypeId !== fTypeId)) {
    throw new Error('360 答复类型或附件类型已变化，无法续跑原答复。')
  }

  const pdData = asRecord(asRecordArray(asRecord(asRecord(formInitRaw).data).Data)[0])
  pdData.State = 1
  pdData.ID = actionId
  pdData.PATENTID = caseId
  pdData.WORKCLASS = workClassId
  pdData.WORKCLASSNAME = workClassName
  pdData.TRANSACTOR = asText(agentRow.NEWESTTRANSACTOR) || null
  pdData.TRANSACTORNAME = asText(agentRow.NEWESTTRANSACTORNAME) || null
  pdData.OFFICECODE = asText(agentRow.NEWESTOFFICECODE) || null
  pdData.OFFICECODENAME = asText(agentRow.NEWESTOFFICECODENAME) || null
  pdData.ATTORNEYID = asText(agentRow.ATTORNEY) || null
  pdData.ATTORNEYIDNAME = asText(agentRow.ATTORNEYNAME) || null
  pdData.ATTORNEYLINK = asText(agentRow.ATTORNEYLINK) || null
  pdData.WRITETYPE = asText(agentRow.COMPOSETYPE) || '02'
  pdData.WRITETYPENAME = asText(agentRow.COMPOSETYPENAME) || '外部撰写'
  pdData.InputModule = 'ACTION'
  pdData.ModifyMemo = `OA通知：${workClassName}`

  const officialSendDate = req.fieldValues.OFFICIALSENDDATE?.trim()
  if (officialSendDate) {
    pdData.OFFICIALSENDDATE = officialSendDate
    const sendDt = parseYmd(officialSendDate)
    if (sendDt && Number(pickedLimit.ISCOMPUTELIMIT) === 1) {
      const actionDays = Number(pickedLimit.ACTIONDAYS ?? 0)
      const actionMonths = Number(pickedLimit.ACTIONMONTHS ?? 0)
      const innerDays = Number(pickedLimit.INNERDAYS ?? 0)
      const firstDraftDays = pickedLimit.FIRSTDRAFTDAYS != null ? Number(pickedLimit.FIRSTDRAFTDAYS) : null
      if (actionDays || actionMonths) {
        const limitDt = addDaysAndMonths(sendDt, actionDays, actionMonths)
        pdData.ACTIONDATELIMIT = formatYmd(limitDt)
        if (innerDays) {
          pdData.INNERLIMITDATE = formatYmd(addDaysAndMonths(limitDt, -innerDays, 0))
        }
      }
      if (firstDraftDays !== null) {
        pdData.FIRSTDRAFTLIMIT = formatYmd(addDaysAndMonths(sendDt, firstDraftDays, 0))
      }
    }
    steps.push(`装配 OFFICIALSENDDATE=${officialSendDate}`)
  }

  if (req.dryRun) {
    steps.push(`干跑校验就绪: actionId=${actionId}, fType=${fTypeId}`)
    return { status: 'dry_run', message: '纯接口干跑校验通过（已拉取并装配答复实体，未上传及保存）', steps }
  }

  if (!resumeTarget) {
    await execution?.beforeWrite('action-upload', target)
    await postUploadFile(
      request,
      {
        BIZTYPE: 'PATENT',
        MAINID: caseId,
        ACTIONID: actionId,
        GROUPNAME: workClassName,
        MEMO: `OA通知:${workClassName}`,
        LOGICKEY: `${req.managerNo} ${workClassName}`,
        fType: fTypeId,
      },
      req.pdfBase64,
      req.pdfFileName,
      signal
    )
  } else if (execution?.resume === 'action-upload' && execution?.settled) {
    const alreadyUploaded = await findGeneralAttachment(request, caseId, fTypeId, req.pdfFileName, true, signal)
    if (!alreadyUploaded) {
      steps.push('原站核验确认答复附件尚未上传，执行安全续传')
      await execution.beforeWrite('action-upload', target)
      await postUploadFile(
        request,
        {
          BIZTYPE: 'PATENT',
          MAINID: caseId,
          ACTIONID: actionId,
          GROUPNAME: workClassName,
          MEMO: `OA通知:${workClassName}`,
          LOGICKEY: `${req.managerNo} ${workClassName}`,
          fType: fTypeId,
        },
        req.pdfBase64,
        req.pdfFileName,
        signal
      )
    }
  }
  const attachedRows = await readActionAttachments(request, target, req.pdfFileName, signal)
  steps.push('已核验原站答复附件')
  const fileNamesList = attachedRows.map(r => asText(r.ACTIONNAME)).filter(Boolean).join(',') || req.targetNoticeType
  await execution?.beforeWrite('action-trigger', target)
  const actionTrig = await postInvoke(request, '010515:000005PZ6CZG50000A00', [actionId, appType, countryCode, fileNamesList], signal)
  if (actionTrig && typeof actionTrig === 'object') {
    pdData.ISALREADYTRIGGER = 1
  }

  await execution?.beforeWrite('action-save', target)
  await postSaveData(request, { TableName: 'PDACTION', Data: [pdData] }, signal)
  steps.push(`已保存 PDACTION (${actionId})`)
  return { status: 'success', message: '已通过纯接口提交答复并上传官文', steps }
}

function acceptanceFields(req: Qihu360ExecRequest): Record<string, string> {
  const keys = req.isDesignCase ? ['APPNO', 'APPDATE'] : ['APPNO', 'APPDATE', 'CLAIMSCOUNT']
  const fields = Object.fromEntries(keys.filter(key => req.fieldValues[key]).map(key => [key, req.fieldValues[key]]))
  if (req.isDesignCase && req.abstractText.trim()) fields.ABSTRACT = req.abstractText
  return fields
}

async function executeAcceptanceBranch(
  request: IpmsRequest,
  req: Qihu360ExecRequest,
  steps: string[],
  signal?: AbortSignal,
  execution?: Qihu360Execution,
): Promise<Qihu360ExecResult> {
  const resumeTarget = execution?.resumeTarget
  if (execution?.resume === 'acceptance-approve' && resumeTarget?.kind === 'acceptance') {
    const row = await readExactIpmsRecord(request, 'WFOINS', resumeTarget.workflowRowId, 'ID,EDATE,FINSID,TASKID,OCMD', signal)
    if (!row || !asText(row.EDATE).trim() || asText(row.FINSID) !== resumeTarget.workflowId || asText(row.TASKID) !== resumeTarget.taskId) {
      throw new Error('IPMS 暂未确认原受理待办已结束，已保留审批待核验。')
    }
    if (asText(row.OCMD) !== resumeTarget.commandId) {
      throw new Error('IPMS 原受理待办已结束，但无法确认使用了原提交命令。')
    }
    const detail = asRecord(await postInvoke(request, '1409:000005OMRX5WV0000A00',
      ['000018EN4HW2S0000A0C', resumeTarget.caseId, null, null], signal, true))
    const rows = asRecordArray(asRecord(detail.data).Data)
    const fields = Object.entries(acceptanceFields(req))
    if (rows.length !== 1 || asText(rows[0].ID) !== resumeTarget.caseId || fields.length === 0 ||
      fields.some(([key, value]) => !sameIpmsField(asText(rows[0][key]), value))) {
      throw new Error('IPMS 原受理待办已结束，案件采集字段尚无法确认。')
    }
    await requireCaseAttachment(request, resumeTarget.caseId, resumeTarget.fileTypeId, req.pdfFileName, signal)
    return { status: 'success', message: '已核验 IPMS 受理审批及附件', steps }
  }
  if (req.isDesignCase && !req.abstractText.trim()) {
    return {
      status: 'skipped',
      message: '外观设计受理通知书未能提取到「外观设计简要说明」，按原业务规则自动跳过',
      steps,
    }
  }

  const wfRes = await postGetDataList(
    request,
    [
      {
        TableName: 'WFOINS',
        PageIndex: 1,
        PageSize: 20,
        QueryType: '2',
        ServerId: '000005J9WPJAP0000A63',
        Parms: '["",""]',
        Mode: 1,
        TableFilter: {
          And: true,
          Not: false,
          OperateMode: '3',
          ChildFilters: [
            { And: true, Not: false, FilterName: 'FINSID.NAME', FilterValue: req.managerNo, OperateMode: '0', ChildFilters: null },
          ],
        },
      },
    ],
    signal
  )
  const wfRows = asRecordArray(asRecord(wfRes.WFOINS).Data)
  const acceptanceTaskName = '代理机构上传受理通知书'
  const matchingRows = wfRows.filter(r =>
    matchesFullManagerNo(r.FINSIDNAME, req.managerNo) &&
    r.EDATE == null &&
    asText(r.TASKIDNAME) === acceptanceTaskName
  )
  const activeRow = matchingRows.length === 1 ? matchingRows[0] : undefined
  if (!activeRow || !asText(activeRow.ID)) {
    throw new Error(`360 待我处理 (0603) 未找到「${req.managerNo}」的待办流程`)
  }
  const wfOInsId = asText(activeRow.ID)
  if (resumeTarget?.kind === 'acceptance' && resumeTarget.workflowRowId !== wfOInsId) {
    throw new Error('IPMS 待办已变化，无法续跑原受理流程。')
  }
  steps.push(`定位 0603 待办: ${wfOInsId} (${asText(activeRow.TASKIDNAME)})`)

  const wfInfo = asRecord(
    await postInvoke(request, '010501:000005K17DGJR0000A00', [JSON.stringify({ wfOInsId, mode: 3 })], signal, true)
  )
  const formId = asText(wfInfo.formId)
  const dataId = asText(wfInfo.dataId)
  const wfFInsId = asText(wfInfo.wfFInsId)
  const currentTaskId = asText(wfInfo.currentTaskId)
  const taskName = asText(asRecord(wfInfo.currentTask).NAME)
  const cmds = asRecordArray(wfInfo.currentCmds)
  const submitCmds = cmds.filter(c => asText(c.CMDTYPE) === '2' && asText(c.CMDDIS) === '提交')
  const submitCmd = submitCmds.length === 1 ? submitCmds[0] : undefined
  const cmdId = asText(submitCmd?.ID)
  const rowTaskId = asText(activeRow.TASKID) || asText(activeRow.TASKIDID)
  if (!formId || !dataId || !wfFInsId || !currentTaskId || (rowTaskId && rowTaskId !== currentTaskId) || taskName !== acceptanceTaskName || !cmdId) {
    throw new Error(`0603 流程元数据不完整 (formId=${formId}, dataId=${dataId}, cmdId=${cmdId})`)
  }

  const [formInitRaw, accActions] = await Promise.all([
    postInvoke(request, '010501:000005OMRX5WV0000A00', [formId, dataId, asText(wfInfo.defaultInterface) || null, null], signal, true),
    fetchTsActions(request, '1,2,3', '01', false, signal),
  ])
  const entity = asRecord(asRecordArray(asRecord(asRecord(formInitRaw).data).Data)[0])
  if (asText(entity.ID) !== dataId) {
    throw new Error('0603 受理表单元数据未返回有效案件实体')
  }

  const accAction = pickActionMatch(accActions, '专利申请受理通知书')
  const fTypeId = asText(accAction?.ID) || '0000188HJ0MSX0000A2E'
  const target: Qihu360AcceptanceTarget = {
    kind: 'acceptance', caseId: dataId, workflowRowId: wfOInsId, taskId: currentTaskId, workflowId: wfFInsId, fileTypeId: fTypeId, commandId: cmdId,
  }
  if (resumeTarget?.kind === 'acceptance' && (resumeTarget.caseId !== dataId || resumeTarget.taskId !== currentTaskId ||
    resumeTarget.workflowId !== wfFInsId || resumeTarget.fileTypeId !== fTypeId || resumeTarget.commandId !== cmdId)) {
    throw new Error('IPMS 受理流程或附件类型已变化，无法续跑原待办。')
  }

  entity.State = 2
  entity.InputModule = 'WkflowTrigger'
  entity.ModifyMemo = `流程${taskName}`
  for (const [key, value] of Object.entries(acceptanceFields(req))) {
    entity[key] = value
    steps.push(key === 'ABSTRACT' ? `装配 ABSTRACT (${value.split('\n').length} 行)` : `装配 ${key}=${value}`)
  }

  if (req.dryRun) {
    steps.push(`干跑校验就绪: wfOInsId=${wfOInsId}, cmdId=${cmdId}, fType=${fTypeId}`)
    return { status: 'dry_run', message: '纯接口干跑校验通过（已拉取 0603 待办并装配受理字段，未上传及提交）', steps }
  }

  if (!resumeTarget) {
    await execution?.beforeWrite('acceptance-upload', target)
    await postUploadFile(
      request,
      {
        BIZTYPE: 'PATENT',
        MAINID: dataId,
        ACTIONID: '',
        GROUPNAME: '',
        MEMO: taskName,
        FINSID: wfFInsId,
        TASKID: currentTaskId,
        WFOINSID: wfOInsId,
        LOGICKEY: req.managerNo,
        fType: fTypeId,
      },
      req.pdfBase64,
      req.pdfFileName,
      signal
    )
  } else if (execution?.resume === 'acceptance-upload' && execution?.settled) {
    const alreadyUploaded = await findGeneralAttachment(request, dataId, fTypeId, req.pdfFileName, true, signal)
    if (!alreadyUploaded) {
      steps.push('原站核验确认受理附件尚未上传，执行安全续传')
      await execution.beforeWrite('acceptance-upload', target)
      await postUploadFile(
        request,
        {
          BIZTYPE: 'PATENT',
          MAINID: dataId,
          ACTIONID: '',
          GROUPNAME: '',
          MEMO: taskName,
          FINSID: wfFInsId,
          TASKID: currentTaskId,
          WFOINSID: wfOInsId,
          LOGICKEY: req.managerNo,
          fType: fTypeId,
        },
        req.pdfBase64,
        req.pdfFileName,
        signal
      )
    }
  }
  await requireCaseAttachment(request, dataId, fTypeId, req.pdfFileName, signal)
  steps.push('已核验原站受理通知书附件')

  const dataJson = JSON.stringify({ TableName: 'PMPATENTMAIN', Data: [entity] })
  const cmdData = JSON.stringify({ ApprovalState: 2, ApprovalComments: '', CmdId: cmdId, InputTime: '' })
  await execution?.beforeWrite('acceptance-approve', target)
  const approveRes = await postInvoke(request, '010501:000005OWWN1ID0000A00', [dataJson, wfOInsId, cmdData, null], signal)
  let approval = approveRes
  if (typeof approveRes === 'string' && approveRes.trim().startsWith('{')) {
    try {
      approval = JSON.parse(approveRes) as unknown
    } catch {
      throw new Error('0603 流程审批回执格式无效，保持待核验状态')
    }
  }
  if (asText(approval).trim() !== '流程已提交' && !hasPositiveReceipt(approval)) {
    const receipt = asRecord(approval)
    throw new Error(asText(receipt.message) || asText(receipt.Msg) || '0603 流程审批回执不明确，保持待核验状态')
  }
  steps.push(`已提交流程审批 (${cmdId})`)
  return { status: 'success', message: '已通过纯接口提交受理通知书流程', steps }
}

async function findGeneralAttachment(
  request: IpmsRequest,
  caseId: string, fileTypeId: string, fileName: string, checkTypeCollision: boolean, signal?: AbortSignal,
): Promise<boolean> {
  const result = asRecord(await postInvoke(request, '1409:000005PL6C70I0000A00', ['Patent', caseId, '', '', false, '', 0], signal, true))
  const rows = asRecordArray(result.Data)
  if (!Array.isArray(result.Data) || result.Count !== rows.length || result.Total !== rows.length) {
    throw new Error('IPMS 附件列表回执不完整，暂不能核验转文。')
  }
  const candidates = rows.filter(row => asText(row.FILENAME).trim() === fileName.trim())
  if (candidates.length === 0) {
    if (checkTypeCollision && rows.some(row => asText(row.ACTIONNAME) === fileTypeId)) {
      throw new Error('IPMS 已有同类型但不同名的附件，旧记录暂不能自动补传。')
    }
    return false
  }
  if (candidates.length === 1 && asText(candidates[0].FILESIZE).trim() && Number(candidates[0].FILESIZE) === 0) {
    throw new Error('IPMS 同名附件大小为 0 KB，上传结果待核验。')
  }
  if (candidates.length !== 1 || asText(candidates[0].ACTIONNAME) !== fileTypeId ||
      !asText(candidates[0].ID) || !(Number(candidates[0].FILESIZE) > 0)) {
    throw new Error('IPMS 存在同名附件，但类型、大小或唯一性无法确认。')
  }
  return true
}

async function requireCaseAttachment(
  request: IpmsRequest, caseId: string, fileTypeId: string, fileName: string, signal?: AbortSignal,
): Promise<void> {
  if (!await findGeneralAttachment(request, caseId, fileTypeId, fileName, false, signal)) {
    throw new Error('IPMS 暂未返回该附件，上传结果仍未确认。')
  }
}

function sameIpmsField(existingValue: string, desiredValue: string): boolean {
  const existing = existingValue.trim()
  const desired = desiredValue.trim()
  if (existing === desired) return true
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desired)) return false
  const serialized = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(existing)
  if (serialized) {
    // IPMS serializes its UTC+8 calendar dates as UTC epoch milliseconds.
    const date = new Date(Number(serialized[1]) + 8 * 60 * 60 * 1000)
    return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === desired
  }
  return /^\d{4}-\d{2}-\d{2}[T ]/.test(existing) && existing.slice(0, 10) === desired
}

function checkGeneralFields(entity: Record<string, unknown>, fields: Record<string, string>): boolean {
  let needsSave = false
  for (const [name, value] of Object.entries(fields)) {
    if (!value) continue
    if (!Object.hasOwn(entity, name)) throw new Error(`IPMS 未返回字段 ${name}，暂不能核验。`)
    const existing = asText(entity[name]).trim()
    const wanted = value.trim()
    if (sameIpmsField(existing, wanted)) continue
    if (existing) throw new Error(`IPMS 字段 ${name} 已有不同值，已暂停恢复。`)
    needsSave = true
  }
  return needsSave
}

async function executeGeneralBranch(
  request: IpmsRequest,
  req: Qihu360ExecRequest,
  patent: Record<string, unknown>,
  steps: string[],
  signal?: AbortSignal,
  execution?: Qihu360Execution,
): Promise<Qihu360ExecResult> {
  const statusName = asText(patent.STATUSCODENAME) || asText(patent.STATUSCODE)
  if (req.targetNoticeType.includes('办理登记手续通知书') && statusName === '授权办登') {
    return {
      status: 'skipped',
      message: '360 案件状态为「授权办登」，自动跳过',
      steps,
    }
  }

  const caseId = asText(patent.ID)
  const appType = asText(patent.APPTYPE) || '1'
  const countryCode = asText(patent.COUNTRYCODE) || 'CN'
  const inout = getInoutCode(countryCode)
  steps.push(`查询 360 案件 ${req.managerNo} (${caseId})`)

  const normalActions = await fetchTsActions(request, appType, inout, true, signal)
  const matchedAction = pickActionMatch(normalActions, req.targetNoticeType)
  if (!matchedAction || !asText(matchedAction.ID)) {
    const sample = normalActions.slice(0, 6).map(a => asText(a.ACTIONNAME)).filter(Boolean).join(' / ')
    throw new Error(`360 TSACTION 未找到通知书类型「${req.targetNoticeType}」（候选共 ${normalActions.length} 项${sample ? `，如：${sample}` : ''}）`)
  }
  const fileTypeId = asText(matchedAction.ID)
  const fileTypeName = asText(matchedAction.ACTIONNAME)
  steps.push(`匹配通知书类型: ${fileTypeName} (${fileTypeId})`)

  const trigRes = asRecord(
    await postInvoke(request, '1409:000005PZ6CZG50000A00', ['', appType, countryCode, fileTypeId], signal, true)
  )
  let entityToSave: Record<string, unknown> | null = null
  let runWorkflowId = ''
  const resume = execution?.resume
  if (resume && (typeof trigRes.isTrigger !== 'boolean' || (trigRes.isTrigger && !asText(trigRes.triggerList)))) {
    throw new Error('IPMS 未明确回传通知书采集配置，暂不能核验。')
  }

  if (trigRes.isTrigger && asText(trigRes.triggerList)) {
    const triggerList = asText(trigRes.triggerList)
    const [entityRes, wfIdRaw] = await Promise.all([
      postInvoke(request, '1409:000005PZG55D30000A01', [caseId, triggerList], signal, true),
      postInvoke(request, '1409:00001G74242DK0000A00', [triggerList], signal, true),
    ])
    runWorkflowId = asText(wfIdRaw).trim()
    if (resume && wfIdRaw != null && typeof wfIdRaw !== 'string') {
      throw new Error('IPMS 未明确回传后续流程配置，暂不能核验。')
    }
    const entity = asRecord(asRecordArray(asRecord(entityRes).Data)[0])
    if (asText(entity.ID)) {
      entity.State = 2
      entity.InputModule = 'PATENT'
      entity.ModifyMemo = `代理机构上传文件：${fileTypeName}`
      const shouldSave = !resume || (asText(entity.ID) === caseId && checkGeneralFields(entity, req.fieldValues))
      if (resume && asText(entity.ID) !== caseId) throw new Error('IPMS 返回的采集表单不属于当前案件。')
      for (const [k, v] of Object.entries(req.fieldValues)) {
        if (v) {
          entity[k] = v
          steps.push(`装配 ${k}=${v}`)
        }
      }
      if (shouldSave) entityToSave = entity
    } else if (resume) {
      throw new Error('IPMS 未返回当前案件的采集字段，暂不能核验。')
    }
  } else {
    for (const [k, v] of Object.entries(req.fieldValues)) {
      if (v) steps.push(`已解析字段 ${k}=${v}（该通知书无触发采集字段）`)
    }
  }

  if (req.dryRun) {
    steps.push(`干跑校验就绪: fileType=${fileTypeId}${runWorkflowId ? `, runWorkflow=${runWorkflowId}` : ''}`)
    return { status: 'dry_run', message: '纯接口干跑校验通过（已匹配类型与采集字段，未上传及保存）', steps }
  }

  let alreadyUploaded = false
  if (resume) {
    if (runWorkflowId && resume === 'legacy') {
      throw new Error('该通知书配置了后续流程，尚无法确认此前的流程启动结果。')
    }
    const isSettled = Boolean(execution?.settled)
    alreadyUploaded = await findGeneralAttachment(request, caseId, fileTypeId, req.pdfFileName, resume === 'legacy' || isSettled, signal)
    const canReplayUpload = isSettled && resume === 'upload'
    if (!alreadyUploaded && ((resume === 'upload' && !canReplayUpload) || resume === 'uploaded')) {
      throw new Error('IPMS 暂未返回该附件，上传结果仍未确认。')
    }
    const canReplayFields = resume === 'legacy' || (isSettled && (resume === 'fields' || resume === 'upload'))
    if (entityToSave && !canReplayFields) {
      throw new Error('IPMS 采集字段暂未读到本次保存结果，已暂停恢复。')
    }
    if (entityToSave && isSettled && resume !== 'legacy') {
      steps.push('原站核验确认采集字段尚未写入，执行安全续传')
    }
    if (!alreadyUploaded && isSettled && resume !== 'legacy') {
      steps.push('原站核验确认附件尚未上传，执行安全续传')
    }
    if (alreadyUploaded) steps.push('IPMS 已核验同名、同类型附件')
  }

  if (entityToSave) {
    await execution?.beforeWrite('fields')
    await postSaveData(request, { TableName: 'PMPATENTMAIN', Data: [entityToSave] }, signal)
    steps.push('已保存触发采集字段')
  }

  if (!alreadyUploaded) {
    await execution?.beforeWrite('upload')
    await postUploadFile(
      request,
      {
        BIZTYPE: 'Patent',
        MAINID: caseId,
        ACTIONID: '',
        LOGICKEY: req.managerNo,
        FINSID: '',
        MEMO: `代理机构上传文件：${fileTypeName}`,
        fType: fileTypeId,
      },
      req.pdfBase64,
      req.pdfFileName,
      signal
    )
    await requireCaseAttachment(request, caseId, fileTypeId, req.pdfFileName, signal)
    steps.push(`已核验原站普通通知书附件 (${req.pdfFileName})`)
    await execution?.beforeWrite('uploaded')
  }

  if (runWorkflowId) {
    await execution?.beforeWrite('write')
    const wfStartRes = await postInvoke(request, '1409:000005J8ZUHRY0000A27', [runWorkflowId, caseId, null, '', null, null], signal)
    if (!hasPositiveReceipt(wfStartRes)) {
      throw new Error(`启动后续流程回执不明确，保持待核验状态 (${runWorkflowId})`)
    }
    steps.push(`已启动后续流程 (${runWorkflowId})`)
  }

  const transactor = asText(patent.TRANSACTOR)
  if (transactor && !alreadyUploaded) {
    try {
      const mailMsg = `${fileTypeName}：${req.pdfFileName}`
      const mailAdd = Object.entries(req.fieldValues)
        .filter(([, v]) => Boolean(v))
        .map(([k, v]) => `${k}：${v}`)
        .join('，')
      await postInvoke(request, '1409:00001AQRY3FFI0000A00', [mailMsg, mailAdd, transactor, caseId], signal)
      steps.push('已通知经办人')
    } catch {
      steps.push('经办人邮件通知跳过（不影响上传结果）')
    }
  }
  return { status: 'success', message: alreadyUploaded ? '已核验 IPMS 普通通知书及采集结果' : '已通过纯接口上传普通通知书并保存', steps }
}

/**
 * Execute a single 360 IPMS transfer task strictly via backend HTTP RPCs
 * (zero DOM manipulation, zero chrome.scripting, zero sleep).
 */
export async function execute360TaskInTab(
  req: Qihu360ExecRequest,
  signal?: AbortSignal,
  execution?: Qihu360Execution,
): Promise<Qihu360ExecResult> {
  const steps: string[] = []
  const request = createQihu360Requester(() => steps.push('IPMS 后台连接中断，已切换到原站标签页会话'))
  const expectedSkipToken =
    req.branch === 'examination' && req.reviewRound !== null && req.reviewRound >= 2
      ? `${numberToChineseRound(req.reviewRound)}通答复`
      : ''

  try {
    if (req.branch === 'acceptance') {
      return await executeAcceptanceBranch(request, req, steps, signal, execution)
    }
    const patent = await fetchPatentMain(request, req.managerNo, signal)
    if (req.branch === 'rejection' || req.branch === 'examination') {
      return await executeActionBranch(request, req, patent, expectedSkipToken, steps, signal, execution)
    }
    return await executeGeneralBranch(request, req, patent, steps, signal, execution)
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : String(err),
      steps,
    }
  }
}
