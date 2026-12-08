import type { Qihu360IpmsMatch } from '../workflow/qihu360-transfer'

export const QIHU360_IPMS_ORIGIN = 'https://11.139.66.114:8080'

export interface Qihu360SessionCheckResult {
  ok: boolean
  totalCases?: number
  message: string
}

interface GetDataListEnvelope {
  Error?: boolean
  Msg?: string
  PMPATENTMAIN?: {
    Count?: number
    Total?: number
    Data?: Array<Record<string, unknown>>
  }
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

const DEFAULT_FIX_FIELD = 'ID,MANAGERNO,PATENTTITLE,WORKFLOWNAME,TASKNAME,APPTYPE,APPNO,APPDATE,STATUSCODE'

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000

/**
 * Call 360 IPMS `/common/getdataList` strictly read-only.
 * Expects `filters` form parameter containing a JSON array of LinkNet QueryOption objects.
 */
async function postGetDataList(
  filters: readonly Record<string, unknown>[],
  signal?: AbortSignal,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
): Promise<GetDataListEnvelope> {
  if (signal?.aborted) {
    throw new Error('已停止')
  }

  const reqController = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    reqController.abort()
  }, timeoutMs)

  const onCallerAbort = (): void => {
    reqController.abort()
  }
  signal?.addEventListener('abort', onCallerAbort, { once: true })

  let res: Response
  let text: string
  try {
    res = await fetch(`${QIHU360_IPMS_ORIGIN}/common/getdataList`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: new URLSearchParams({ filters: JSON.stringify(filters) }).toString(),
      signal: reqController.signal,
    })
    text = await res.text()
  } catch (err) {
    if (timedOut) {
      throw new Error('360 IPMS 请求超时，请稍后重试')
    }
    throw err
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onCallerAbort)
  }

  let parsed: GetDataListEnvelope
  try {
    parsed = JSON.parse(text) as GetDataListEnvelope
  } catch {
    throw new Error(`360 IPMS 会话未登录或已过期，请先在 360 浏览器中登录 ${QIHU360_IPMS_ORIGIN}/`)
  }

  if (!res.ok || parsed.Error === true) {
    throw new Error(String(parsed.Msg || `360 IPMS 查询失败 (HTTP ${res.status})`))
  }
  return parsed
}

/** Verify whether the current browser profile has an authenticated 360 IPMS session. */
export async function check360IpmsSession(signal?: AbortSignal): Promise<Qihu360SessionCheckResult> {
  try {
    const json = await postGetDataList(
      [
        {
          TableName: 'PMPATENTMAIN',
          PageIndex: 1,
          PageSize: 1,
          QueryType: '1',
          FixField: 'ID,MANAGERNO',
          Mode: 1,
          TableFilter: {
            And: true,
            Not: false,
            OperateMode: '3',
            ChildFilters: [
              { And: true, Not: false, FilterName: 'IDEASTATUS', FilterValue: '2', OperateMode: '3', ChildFilters: null },
              { And: true, Not: false, FilterName: 'COUNTRYCODE', FilterValue: 'CN', OperateMode: '3', ChildFilters: null },
            ],
          },
        },
      ],
      signal
    )
    const totalCases = Number(json.PMPATENTMAIN?.Total ?? json.PMPATENTMAIN?.Count ?? 0)
    return {
      ok: true,
      totalCases,
      message: `360 IPMS 会话已就绪（国内专利库共 ${totalCases} 条）`,
    }
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

/** Read-only lookup of a single 360 IPMS patent case by its MANAGERNO (customerVolume). */
export async function lookup360CaseByManagerNo(
  managerNo: string,
  signal?: AbortSignal
): Promise<Qihu360IpmsMatch> {
  const cleanNo = managerNo.trim()
  if (!cleanNo) {
    return {
      managerNo: cleanNo,
      found: false,
      caseId: '',
      statusCode: '',
      statusName: '',
      workflowName: '',
      taskName: '',
      appTypeName: '',
      appNo: '',
      appDate: '',
      error: '管理编号为空',
    }
  }

  try {
    const json = await postGetDataList(
      [
        {
          TableName: 'PMPATENTMAIN',
          PageIndex: 1,
          PageSize: 5,
          QueryType: '1',
          FixField: DEFAULT_FIX_FIELD,
          Mode: 1,
          TableFilter: {
            And: true,
            Not: false,
            OperateMode: '3',
            ChildFilters: [
              {
                And: true,
                Not: false,
                FilterName: 'MANAGERNO',
                FilterValue: cleanNo,
                OperateMode: '3',
                ChildFilters: null,
              },
            ],
          },
        },
      ],
      signal
    )
    const rows = json.PMPATENTMAIN?.Data ?? []
    const row = rows.find(r => asText(r.MANAGERNO).trim() === cleanNo) ?? rows[0]
    if (!row) {
      return {
        managerNo: cleanNo,
        found: false,
        caseId: '',
        statusCode: '',
        statusName: '',
        workflowName: '',
        taskName: '',
        appTypeName: '',
        appNo: '',
        appDate: '',
      }
    }
    return {
      managerNo: cleanNo,
      found: true,
      caseId: asText(row.ID),
      statusCode: asText(row.STATUSCODE),
      statusName: asText(row.STATUSCODENAME) || asText(row.STATUSCODE),
      workflowName: asText(row.WORKFLOWNAME),
      taskName: asText(row.TASKNAME),
      appTypeName: asText(row.APPTYPENAME) || asText(row.APPTYPE),
      appNo: asText(row.APPNO),
      appDate: asText(row.APPDATE),
    }
  } catch (err) {
    return {
      managerNo: cleanNo,
      found: false,
      caseId: '',
      statusCode: '',
      statusName: '',
      workflowName: '',
      taskName: '',
      appTypeName: '',
      appNo: '',
      appDate: '',
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
