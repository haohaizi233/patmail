import {
  MIDEA_IPMS_ORIGIN,
  isMideaUploadAttachment,
  type MideaCaseSubmitPayload,
  type MideaExecutionStep,
  type MideaSubmitCaseReply,
  type MideaZtreeTypeLabel,
} from '../shared/midea-oa-channel'

export const MIDEA_DOMESTIC_OA_WORK_ID = '000005PTG98E90000A00'
export const MIDEA_WFOINS_SERVER_ID = '000005J9WPJAP0000A63'

export const MIDEA_FTYPE_IDS: Record<MideaZtreeTypeLabel, string> = {
  '官方回执（Official Receipt）': '00001KU0KUNP70000A00',
  '意见陈述书（OA Response/Argument）': '0000188HJ0MSX0000A0G',
}

const REQUEST_TIMEOUT_MS = 25_000
const RETRY_DELAYS_MS = [600, 1500] as const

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

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binStr = atob(base64)
  const bytes = new Uint8Array(binStr.length)
  for (let i = 0; i < binStr.length; i += 1) {
    bytes[i] = binStr.charCodeAt(i)
  }
  return new Blob([bytes], { type: mimeType || 'application/pdf' })
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.message === '已停止执行')
}

function isNonRetryableError(err: unknown): boolean {
  if (isAbortError(err)) return true
  const msg = err instanceof Error ? err.message : String(err)
  return /登录|会话|参数|HTTP 4\d\d|未找到|校验|不完整|失败（/.test(msg)
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms))
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function fetchJsonWithRetry(
  path: string,
  init: RequestInit,
  signal?: AbortSignal,
  retry = true
): Promise<unknown> {
  let lastErr: unknown
  const retryCount = retry ? RETRY_DELAYS_MS.length : 0
  for (let attempt = 0; attempt <= retryCount; attempt += 1) {
    if (signal?.aborted) throw new Error('已停止执行')
    const reqController = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      reqController.abort()
    }, REQUEST_TIMEOUT_MS)
    const onCallerAbort = (): void => reqController.abort()
    signal?.addEventListener('abort', onCallerAbort, { once: true })

    try {
      const res = await fetch(`${MIDEA_IPMS_ORIGIN}${path}`, {
        ...init,
        credentials: 'include',
        signal: reqController.signal,
      })
      const text = await res.text()
      if (!res.ok) {
        throw new Error(`美的 IPMS 接口 ${path} 失败 (HTTP ${res.status})`)
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error(`美的 IPMS 会话未登录或已过期，请先登录 ${MIDEA_IPMS_ORIGIN}`)
      }
      const rec = asRecord(parsed)
      if (rec.Error === true) {
        throw new Error(asText(rec.Msg) || `美的 IPMS 接口 ${path} 返回错误`)
      }
      return parsed
    } catch (err) {
      lastErr = timedOut ? new Error(`美的 IPMS 请求超时 (${path})`) : err
      if (attempt >= retryCount || isNonRetryableError(lastErr)) {
        throw lastErr
      }
      await delayWithAbort(RETRY_DELAYS_MS[attempt], signal)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onCallerAbort)
    }
  }
  throw lastErr
}

async function postGetDataList(
  filters: readonly Record<string, unknown>[],
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const res = await fetchJsonWithRetry(
    '/common/getdataList',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: new URLSearchParams({ filters: JSON.stringify(filters) }).toString(),
    },
    signal
  )
  return asRecord(res)
}

async function postInvoke(
  funcCode: string,
  parms: readonly unknown[],
  signal?: AbortSignal,
  retry = true
): Promise<unknown> {
  return fetchJsonWithRetry(
    '/Common/invoke',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: new URLSearchParams({
        funcCode,
        parms: JSON.stringify(parms),
      }).toString(),
    },
    signal,
    retry
  )
}

async function postUploadFile(
  fields: Record<string, string>,
  base64: string,
  fileName: string,
  mimeType: string,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  if (!base64.trim()) {
    throw new Error('美的 IPMS 附件内容为空（0 字节），已拦截上传')
  }
  const blob = base64ToBlob(base64, mimeType)
  if (blob.size <= 0) {
    throw new Error('美的 IPMS 附件内容为空（0 字节），已拦截上传')
  }
  const uuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) {
    form.append(k, v)
  }
  form.append('qquuid', uuid)
  form.append('qqfilename', fileName)
  form.append('qqtotalfilesize', String(blob.size))
  form.append('qqfile', blob, fileName)

  const res = await fetchJsonWithRetry(
    '/uploadHandler.ashx?flag=file',
    {
      method: 'POST',
      body: form,
    },
    signal,
    false
  )
  const rec = asRecord(res)
  if (rec.error || rec.success === false) {
    throw new Error(asText(rec.msg) || asText(rec.Msg) || asText(rec.error) || '美的 IPMS 附件上传失败')
  }
  return rec
}

function matchesMideaCaseName(finsidName: string, caseNumber: string): boolean {
  const name = finsidName.trim().toUpperCase()
  const target = caseNumber.trim().toUpperCase()
  if (!name || !target) return false
  return name === target || (name.startsWith(target) && /^[ _（(]/.test(name.slice(target.length)))
}

function isAgencySubmitNode(value: unknown): boolean {
  const name = asText(value).trim()
  return /^代理机构递交(?:\s*\(Filed by agency\))?$/i.test(name)
}

function pickPendingSubmitRow(
  rows: Array<Record<string, unknown>>,
  caseNumber: string
): Record<string, unknown> | undefined {
  const pending = rows.filter(r => r.EDATE == null || asText(r.EDATE).trim() === '')
  const pool = pending.filter(r =>
    matchesMideaCaseName(asText(r.FINSIDNAME), caseNumber) &&
    asText(r.WORKID).trim() === MIDEA_DOMESTIC_OA_WORK_ID &&
    isAgencySubmitNode(r.TASKIDNAME) &&
    Boolean(asText(r.ID).trim())
  )
  return pool.length === 1 ? pool[0] : undefined
}

export interface MideaPendingSubmitTask {
  id: string
  name: string
  workflowInstanceId: string
  taskId: string
}

async function readMideaWorkflowRows(
  caseNumber: string,
  signal?: AbortSignal
): Promise<Array<Record<string, unknown>>> {
  const pageSize = 50
  const allRows: Array<Record<string, unknown>> = []
  const seenIds = new Set<string>()
  let expectedCount: number | undefined
  for (let pageIndex = 1; pageIndex <= 20; pageIndex += 1) {
    const wfRes = await postGetDataList(
      [
        {
          TableName: 'WFOINS',
          PageIndex: pageIndex,
          PageSize: pageSize,
          QueryType: '2',
          ServerId: MIDEA_WFOINS_SERVER_ID,
          Parms: '["",""]',
          Mode: 1,
          TableFilter: {
            And: true,
            Not: false,
            OperateMode: '3',
            ChildFilters: [
              { And: true, Not: false, FilterName: 'FINSID.NAME', FilterValue: caseNumber, OperateMode: '0', ChildFilters: null },
            ],
          },
        },
      ],
      signal
    )
    const block = asRecord(wfRes.WFOINS)
    const pageRows = asRecordArray(block.Data)
    const countValue = Number(block.Total ?? block.Count ?? Number.NaN)
    if (Number.isInteger(countValue) && countValue >= 0) {
      if (expectedCount !== undefined && expectedCount !== countValue) return []
      expectedCount = countValue
    }
    if (pageRows.length > pageSize) return []
    for (const row of pageRows) {
      const id = asText(row.ID).trim()
      if (!id) continue
      if (seenIds.has(id)) return []
      seenIds.add(id)
    }
    allRows.push(...pageRows)
    if (expectedCount !== undefined) {
      if (allRows.length === expectedCount) return allRows
      if (allRows.length > expectedCount || pageRows.length < pageSize) return []
    } else {
      if (pageRows.length < pageSize) return allRows
    }
  }
  return []
}

/** Resolve the IPMS task before reserving its WAL entry. */
export async function resolveMideaSubmitTask(
  caseNumber: string,
  signal?: AbortSignal
): Promise<MideaPendingSubmitTask | undefined> {
  const clean = caseNumber.trim()
  if (!clean) return undefined
  const wfRows = await readMideaWorkflowRows(clean, signal)
  const activeRow = pickPendingSubmitRow(wfRows, clean)
  const id = asText(activeRow?.ID).trim()
  if (!activeRow || !id) return undefined
  return {
    id,
    name: asText(activeRow.TASKIDNAME),
    workflowInstanceId: asText(activeRow.FINSID),
    taskId: asText(activeRow.TASKID),
  }
}

/**
 * Execute a single Midea IPMS OA feedback case strictly via backend HTTP RPCs
 * (zero DOM manipulation, zero chrome.scripting, zero sleep).
 */
export async function executeMideaSubmitCaseApi(
  payload: MideaCaseSubmitPayload,
  signal?: AbortSignal,
  execution?: { task: MideaPendingSubmitTask; beforeWrite: () => Promise<void> }
): Promise<MideaSubmitCaseReply> {
  const steps: MideaExecutionStep[] = []
  const nowIso = () => new Date().toISOString()
  const caseNumber = payload.caseNumber.trim()

  const fail = (error: string, appNo?: string): MideaSubmitCaseReply => ({
    ok: false,
    error,
    receipt: {
      caseNumber,
      status: 'failed',
      ...(appNo ? { appNo } : {}),
      steps,
      finishedAt: nowIso(),
      error,
    },
  })

  try {
    if (!Array.isArray(payload.files) || payload.files.length === 0 || !payload.files.every(isMideaUploadAttachment)) {
      return fail('美的 IPMS 提交至少需要一个有效附件。', payload.appNo)
    }
    const task = await resolveMideaSubmitTask(caseNumber, signal)
    if (!task) {
      return fail(`美的 IPMS 待我处理未找到「${caseNumber}」的待递交（代理机构递交）流程。`, payload.appNo)
    }
    if (
      execution &&
      (execution.task.id !== task.id ||
        (execution.task.taskId && execution.task.taskId !== task.taskId) ||
        (execution.task.workflowInstanceId && execution.task.workflowInstanceId !== task.workflowInstanceId))
    ) {
      return fail('美的 IPMS 待办节点已变化或不匹配，请刷新后重新选择。', payload.appNo)
    }
    if (!task.taskId || !task.workflowInstanceId) {
      return fail('美的 IPMS 待办节点缺少稳定的任务标识，请刷新后重新选择。', payload.appNo)
    }
    if (payload.expectedTask && (
      payload.expectedTask.pendingTaskId !== task.id ||
      payload.expectedTask.workflowInstanceId !== task.workflowInstanceId ||
      payload.expectedTask.taskId !== task.taskId
    )) {
      return fail('美的 IPMS 当前待办已进入新轮次，请刷新任务列表后重新选择。', payload.appNo)
    }
    const { id: wfOInsId, name: rowTaskName } = task
    steps.push({ name: '定位待办流程', ok: true, detail: `${wfOInsId} (${rowTaskName})` })

    // 2. Load 010501 workflow metadata
    const wfInfo = asRecord(
      await postInvoke('010501:000005K17DGJR0000A00', [JSON.stringify({ wfOInsId, mode: 3 })], signal)
    )
    const formId = asText(wfInfo.formId)
    const dataId = asText(wfInfo.dataId)
    const wfFInsId = asText(wfInfo.wfFInsId)
    const currentTaskId = asText(wfInfo.currentTaskId)
    if (currentTaskId !== task.taskId || wfFInsId !== task.workflowInstanceId) {
      return fail('美的 IPMS 待办节点已变化，请刷新后重新选择。', payload.appNo)
    }
    const defaultInterface = asText(wfInfo.defaultInterface) || null
    const taskName = asText(asRecord(wfInfo.currentTask).NAME) || asText(wfInfo.currentTaskName) || rowTaskName
    if (!isAgencySubmitNode(taskName)) {
      return fail('美的 IPMS 待办已离开代理机构递交节点，请刷新后重新选择。', payload.appNo)
    }
    const cmds = asRecordArray(wfInfo.currentCmds)
    const submitCmds = cmds.filter(c => {
      const type = asText(c.CMDTYPE).trim()
      const name = asText(c.CMDDIS).trim()
      return (type === '2' && (!name || name === '提交')) || (!type && name === '提交')
    })
    const submitIds = [...new Set(submitCmds.map(c => asText(c.ID).trim()).filter(Boolean))]
    const cmdId = submitIds.length === 1 ? submitIds[0] : undefined
    if (!formId || !dataId || !cmdId) {
      return fail(`美的 010501 流程元数据不完整 (formId=${formId}, dataId=${dataId}, cmdId=${cmdId})`, payload.appNo)
    }

    // 3. Load PDACTION entity
    const formInitRaw = asRecord(
      await postInvoke('010501:000005OMRX5WV0000A00', [formId, dataId, defaultInterface, null], signal)
    )
    const dataBlock = asRecord(formInitRaw.data)
    const tableName = asText(dataBlock.TableName) || 'PDACTION'
    const entity = asRecord(asRecordArray(dataBlock.Data)[0])
    const actionId = asText(entity.ID)
    const patentId = asText(entity.PATENTID)
    if (!actionId || !patentId) {
      return fail(`美的 010501 表单元数据未返回有效实体 (ID=${actionId}, PATENTID=${patentId})`, payload.appNo)
    }

    const workClassName = asText(entity.WORKCLASSNAME)
    entity.State = 2
    entity.ACTIONDATE = payload.officialPostDate
    entity.InputModule = 'WkflowTrigger'
    entity.ModifyMemo = `流程${taskName}`
    steps.push({ name: '装配官方发文日与实体', ok: true, detail: `${payload.officialPostDate} / ${actionId}` })

    // 4. Upload attachments via FineUploader endpoint
    for (const fileItem of payload.files) {
      const fTypeId = MIDEA_FTYPE_IDS[fileItem.targetTypeLabel]
      if (!fTypeId) {
        return fail(`不支持的文件类型标签：${fileItem.targetTypeLabel}`, payload.appNo)
      }
      await execution?.beforeWrite()
      await postUploadFile(
        {
          BIZTYPE: 'PATENT',
          MAINID: patentId,
          ACTIONID: actionId,
          GROUPNAME: workClassName,
          MEMO: taskName,
          FINSID: wfFInsId,
          TASKID: currentTaskId,
          WFOINSID: wfOInsId,
          LOGICKEY: caseNumber,
          fType: fTypeId,
        },
        fileItem.base64,
        fileItem.name,
        fileItem.mimeType,
        signal
      )
    }
    steps.push({ name: '纯接口上传附件', ok: true, detail: `${payload.files.length} 个文件` })

    // 5. Submit workflow approval
    const dataJson = JSON.stringify({ TableName: tableName, Data: [entity] })
    const cmdData = JSON.stringify({
      ApprovalState: 2,
      ApprovalComments: '',
      CmdId: cmdId,
      InputTime: '',
      nextdeadline: '',
    })
    await execution?.beforeWrite()
    const approveRes = await postInvoke(
      '010501:000005OWWN1ID0000A00',
      [dataJson, wfOInsId, cmdData, null],
      signal,
      false
    )
    const approval = typeof approveRes === 'string' && approveRes.trimStart().startsWith('{')
      ? JSON.parse(approveRes) as unknown : approveRes
    const approvalData = asRecord(approval)
    if (approvalData.error || approvalData.success === false) {
      return fail(asText(approvalData.message) || '美的 IPMS 流程提交校验未通过', payload.appNo)
    }
    if (approval !== true && approvalData.success !== true && asText(approval).trim() !== '流程已提交') {
      // Some approvals return the next node's name. Only close the WAL if this exact task is now finished.
      const rows = await readMideaWorkflowRows(caseNumber, signal)
      const finished = rows.some(row => asText(row.ID).trim() === wfOInsId && asText(row.EDATE).trim() !== '')
      if (!finished) return fail('美的 IPMS 未返回可确认的审批回执。', payload.appNo)
    }
    steps.push({ name: '纯接口提交流程审批', ok: true, detail: cmdId })

    return {
      ok: true,
      receipt: {
        caseNumber,
        status: 'submitted',
        ...(payload.appNo ? { appNo: payload.appNo } : {}),
        steps,
        finishedAt: nowIso(),
      },
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : '美的 IPMS 提交异常。'
    if (steps.length > 0) {
      return fail(msg, payload.appNo)
    }
    return {
      ok: false,
      error: msg,
      receipt: {
        caseNumber,
        status: 'failed',
        ...(payload.appNo ? { appNo: payload.appNo } : {}),
        steps,
        finishedAt: nowIso(),
        error: msg,
      },
    }
  }
}
