import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MIDEA_DOMESTIC_OA_WORK_ID,
  MIDEA_FTYPE_IDS,
  executeMideaSubmitCaseApi,
  resolveMideaSubmitTask,
} from '../../../src/api/midea-ipms-executor'
import type { MideaCaseSubmitPayload } from '../../../src/shared/midea-oa-channel'

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function urlText(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
}

function asText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : ''
}

function makePayload(overrides: Partial<MideaCaseSubmitPayload> = {}): MideaCaseSubmitPayload {
  return {
    caseNumber: 'P202503855-D1',
    officialPostDate: '2026-12-09',
    appNo: '202630315983.9',
    dateRange: '2026-12-09~2026-12-10',
    files: [
      {
        name: 'PA2637595CND-分案-电子申请回执.pdf',
        mimeType: 'application/pdf',
        base64: btoa('receipt-bytes'),
        targetTypeLabel: '官方回执（Official Receipt）',
      },
      {
        name: '100006.pdf',
        mimeType: 'application/pdf',
        base64: btoa('argument-bytes'),
        targetTypeLabel: '意见陈述书（OA Response/Argument）',
      },
    ],
    ...overrides,
  }
}

describe('midea-ipms-executor', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('resolves only a unique pending domestic OA agency-submit node for the exact case', async () => {
    const rows = [
      { ID: 'wrong-node', TASKIDNAME: '申请人确认', FINSIDNAME: 'P202503855-D1_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: null },
      { ID: 'wrong-work', TASKIDNAME: '代理机构递交', FINSIDNAME: 'P202503855-D1_标题', WORKID: 'foreign-work', EDATE: null },
      { ID: 'wrong-case', TASKIDNAME: '代理机构递交', FINSIDNAME: 'P202503855-D10_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: null },
      { ID: 'completed', TASKIDNAME: '代理机构递交', FINSIDNAME: 'P202503855-D1_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: 'done' },
      { ID: 'target', TASKIDNAME: '代理机构递交(Filed by agency)', FINSIDNAME: 'P202503855-D1_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: null, TASKID: 'task', FINSID: 'workflow' },
    ]
    vi.stubGlobal('fetch', vi.fn(async () => jsonResp({ WFOINS: { Count: rows.length, Total: rows.length, Data: rows } })))

    await expect(resolveMideaSubmitTask('P202503855-D1')).resolves.toMatchObject({ id: 'target', taskId: 'task' })
  })

  it('returns no task when multiple trustworthy pending agency-submit rows match', async () => {
    const rows = ['one', 'two'].map(ID => ({
      ID, TASKIDNAME: '代理机构递交', FINSIDNAME: 'P202503855-D1_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: null,
    }))
    vi.stubGlobal('fetch', vi.fn(async () => jsonResp({ WFOINS: { Count: 2, Total: 2, Data: rows } })))

    await expect(resolveMideaSubmitTask('P202503855-D1')).resolves.toBeUndefined()
  })

  it('rejects an empty attachment set before resolving a task or making network requests', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)

    const result = await executeMideaSubmitCaseApi(makePayload({ files: [] }))

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('至少需要一个有效附件')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects a different pending task round before loading its form or uploading files', async () => {
    let requests = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      requests += 1
      return jsonResp({ WFOINS: { Count: 1, Data: [{
        ID: 'current-row', TASKID: 'current-node', TASKIDNAME: '代理机构递交', FINSID: 'current-workflow',
        FINSIDNAME: 'P202503855-D1_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: null,
      }] } })
    }))

    const result = await executeMideaSubmitCaseApi(makePayload({
      expectedTask: { pendingTaskId: 'old-row', workflowInstanceId: 'old-workflow', taskId: 'old-node' },
    }))

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('新轮次')
    expect(requests).toBe(1)
  })

  it('does not use the first page when the result set is truncated', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({
      ID: String(i), TASKIDNAME: '代理机构递交', FINSIDNAME: 'P202503855-D1_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: null,
    }))
    vi.stubGlobal('fetch', vi.fn(async () => jsonResp({ WFOINS: { Count: 51, Total: 51, Data: rows } })))

    await expect(resolveMideaSubmitTask('P202503855-D1')).resolves.toBeUndefined()
  })

  it('continues a full page without a count and resolves a unique row on the next page', async () => {
    let page = 0
    const firstPage = Array.from({ length: 50 }, (_, i) => ({
      ID: `unrelated-${i}`, TASKIDNAME: '申请人确认', FINSIDNAME: 'OTHER_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: null,
    }))
    const secondPage = [{
      ID: 'target', TASKID: 'task', TASKIDNAME: '代理机构递交', FINSID: 'workflow', FINSIDNAME: 'P202503855-D1_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: null,
    }]
    vi.stubGlobal('fetch', vi.fn(async () => jsonResp({ WFOINS: { Data: page++ === 0 ? firstPage : secondPage } })))

    await expect(resolveMideaSubmitTask('P202503855-D1')).resolves.toMatchObject({ id: 'target' })
    expect(page).toBe(2)
  })

  it('never falls back to an unrelated command when submit is absent', async () => {
    let uploads = 0
    let approvals = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.endsWith('/common/getdataList')) return jsonResp({ WFOINS: { Count: 1, Data: [{
        ID: 'target', TASKID: 'task', TASKIDNAME: '代理机构递交', FINSID: 'workflow', FINSIDNAME: 'P202503855-D1_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: null,
      }] } })
      if (url.endsWith('/Common/invoke')) {
        const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
        const code = params.get('funcCode')
        if (code === '010501:000005K17DGJR0000A00') return jsonResp({
          formId: 'F', dataId: 'D', wfFInsId: 'workflow', currentTaskId: 'task', currentCmds: [{ ID: 'cancel', CMDTYPE: '2', CMDDIS: '退回' }],
        })
        if (code === '010501:000005OWWN1ID0000A00') approvals += 1
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) uploads += 1
      throw new Error(`Unexpected URL: ${url}`)
    }))

    const result = await executeMideaSubmitCaseApi(makePayload())
    expect(result.ok).toBe(false)
    expect(uploads).toBe(0)
    if (!result.ok) expect(result.error).toContain('cmdId=')
    expect(approvals).toBe(0)
  })

  it('rejects a previously resolved task when a different exact task is now pending', async () => {
    const fetchMock = vi.fn(async () => jsonResp({ WFOINS: { Count: 1, Data: [{
      ID: 'new-task', TASKID: 'new-node', TASKIDNAME: '代理机构递交', FINSID: 'new-workflow', FINSIDNAME: 'P202503855-D1_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: null,
    }] } }))
    vi.stubGlobal('fetch', fetchMock)
    const beforeWrite = vi.fn(async () => {})

    const result = await executeMideaSubmitCaseApi(makePayload(), undefined, {
      task: { id: 'old-task', taskId: 'old-node', workflowInstanceId: 'old-workflow', name: '代理机构递交' },
      beforeWrite,
    })
    expect(result.ok).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(beforeWrite).not.toHaveBeenCalled()
  })

  it('rejects ambiguous explicit submit commands before uploading', async () => {
    let uploads = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.endsWith('/common/getdataList')) return jsonResp({ WFOINS: { Count: 1, Data: [{
        ID: 'target', TASKID: 'task', TASKIDNAME: '代理机构递交', FINSID: 'workflow', FINSIDNAME: 'P202503855-D1_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: null,
      }] } })
      if (url.endsWith('/Common/invoke')) {
        const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
        if (params.get('funcCode') === '010501:000005K17DGJR0000A00') return jsonResp({
          formId: 'F', dataId: 'D', wfFInsId: 'workflow', currentTaskId: 'task', currentCmds: [
            { ID: 'submit-a', CMDTYPE: '2', CMDDIS: '提交' },
            { ID: 'submit-b', CMDTYPE: '2', CMDDIS: '提交' },
          ],
        })
        if (params.get('funcCode') === '010501:000005OMRX5WV0000A00') return jsonResp({
          data: { TableName: 'PDACTION', Data: [{ ID: 'D', PATENTID: 'P', WORKCLASSNAME: '一通' }] },
        })
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) uploads += 1
      throw new Error(`Unexpected URL: ${url}`)
    }))

    const result = await executeMideaSubmitCaseApi(makePayload())
    expect(result.ok).toBe(false)
    expect(uploads).toBe(0)
  })

  it('rejects metadata for a different workflow instance before uploading', async () => {
    let uploads = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.endsWith('/common/getdataList')) return jsonResp({ WFOINS: { Count: 1, Data: [{
        ID: 'target', TASKID: 'task', TASKIDNAME: '代理机构递交', FINSID: 'workflow', FINSIDNAME: 'P202503855-D1_标题', WORKID: MIDEA_DOMESTIC_OA_WORK_ID, EDATE: null,
      }] } })
      if (url.endsWith('/Common/invoke')) {
        const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
        if (params.get('funcCode') === '010501:000005K17DGJR0000A00') return jsonResp({
          formId: 'F', dataId: 'D', wfFInsId: 'other-workflow', currentTaskId: 'task', currentCmds: [{ ID: 'submit', CMDTYPE: '2', CMDDIS: '提交' }],
        })
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) uploads += 1
      throw new Error(`Unexpected URL: ${url}`)
    }))

    const result = await executeMideaSubmitCaseApi(makePayload())
    expect(result.ok).toBe(false)
    expect(uploads).toBe(0)
  })

  it.each(['success', 'upload response lost', 'approval response lost', 'ambiguous approval', 'confirmed next step'] as const)('handles the IPMS submission sequence when %s', async outcome => {
    const uploadFields: Array<Record<string, string>> = []
    let submittedDataJson = ''
    let submittedCmdData = ''
    let approvalRequests = 0
    let uploadRequests = 0

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.endsWith('/common/getdataList')) {
        return jsonResp({
          WFOINS: {
            Count: 2,
            Total: 2,
            Data: [
              {
                ID: '00002OLD',
                TASKIDNAME: '代理机构递交(Filed by agency)',
                FINSID: 'F1',
                FINSIDNAME: 'P202503855-D1_空调的导风板',
                WORKID: MIDEA_DOMESTIC_OA_WORK_ID,
                EDATE: '2026-06-22 11:09:34',
              },
              {
                ID: '00002BPI7KMKPOPVNAOP',
                TASKID: '00002B761JVGYAGH4AGP',
                TASKIDNAME: '代理机构递交(Filed by agency)',
                FINSID: '00002B761JVC1AGH4AGM',
                FINSIDNAME: 'P202503855-D1_空调的导风板',
                DATAID: '00002B761JMAUAGH4AG4',
                WORKID: MIDEA_DOMESTIC_OA_WORK_ID,
                EDATE: outcome === 'confirmed next step' && approvalRequests > 0 ? '2026-12-10 10:45:00' : null,
              },
            ],
          },
        })
      }
      if (url.endsWith('/Common/invoke')) {
        const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
        const funcCode = params.get('funcCode')
        const parms = JSON.parse(params.get('parms') ?? '[]') as unknown[]

        if (funcCode === '010501:000005K17DGJR0000A00') {
          return jsonResp({
            formId: '000005Q3IYOSK0000A89',
            dataId: '00002B761JMAUAGH4AG4',
            wfFInsId: '00002B761JVC1AGH4AGM',
            currentTaskId: '00002B761JVGYAGH4AGP',
            defaultInterface: '00001BVJYM1WF0000A00',
            currentTask: { NAME: '代理机构递交(Filed by agency)' },
            currentCmds: [{ ID: '00002B761JVOWAGH4AHI', CMDTYPE: '2', CMDDIS: '提交' }],
          })
        }
        if (funcCode === '010501:000005OMRX5WV0000A00') {
          return jsonResp({
            data: {
              TableName: 'PDACTION',
              Data: [
                {
                  State: 0,
                  ID: '00002B761JMAUAGH4AG4',
                  PATENTID: '00002A48V3ZGYOPVNA01',
                  WORKCLASSNAME: '第一次外观审查',
                  ACTIONDATE: null,
                },
              ],
            },
          })
        }
        if (funcCode === '010501:000005OWWN1ID0000A00') {
          approvalRequests += 1
          if (outcome === 'approval response lost') throw new TypeError('connection reset')
          submittedDataJson = asText(parms[0])
          submittedCmdData = asText(parms[2])
          if (outcome === 'ambiguous approval') return jsonResp('系统暂时不可用')
          if (outcome === 'confirmed next step') return jsonResp('后续节点')
          return jsonResp('流程已提交')
        }
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) {
        uploadRequests += 1
        if (outcome === 'upload response lost') throw new TypeError('connection reset')
        const form = init?.body as FormData
        const rec: Record<string, string> = {}
        for (const [k, v] of form.entries()) {
          if (typeof v === 'string') rec[k] = v
        }
        uploadFields.push(rec)
        return jsonResp({ success: true })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await executeMideaSubmitCaseApi(makePayload())
    if (outcome !== 'success' && outcome !== 'confirmed next step') {
      expect(result.ok).toBe(false)
      expect(uploadRequests).toBe(outcome === 'upload response lost' ? 1 : 2)
      expect(approvalRequests).toBe(outcome === 'upload response lost' ? 0 : 1)
      return
    }
    expect(result.ok).toBe(true)
    expect(result.receipt?.status).toBe('submitted')
    expect(result.receipt?.steps.map(s => s.name)).toEqual([
      '定位待办流程',
      '装配官方发文日与实体',
      '纯接口上传附件',
      '纯接口提交流程审批',
    ])

    expect(uploadFields).toHaveLength(2)
    expect(uploadFields[0]).toMatchObject({
      BIZTYPE: 'PATENT',
      MAINID: '00002A48V3ZGYOPVNA01',
      ACTIONID: '00002B761JMAUAGH4AG4',
      GROUPNAME: '第一次外观审查',
      WFOINSID: '00002BPI7KMKPOPVNAOP',
      LOGICKEY: 'P202503855-D1',
      fType: MIDEA_FTYPE_IDS['官方回执（Official Receipt）'],
      qqfilename: 'PA2637595CND-分案-电子申请回执.pdf',
    })
    expect(uploadFields[1]).toMatchObject({
      fType: MIDEA_FTYPE_IDS['意见陈述书（OA Response/Argument）'],
      qqfilename: '100006.pdf',
    })

    const saved = JSON.parse(submittedDataJson) as { TableName: string; Data: Array<Record<string, unknown>> }
    expect(saved.TableName).toBe('PDACTION')
    expect(saved.Data[0]).toMatchObject({
      State: 2,
      ACTIONDATE: '2026-12-09',
      InputModule: 'WkflowTrigger',
    })

    const cmd = JSON.parse(submittedCmdData) as Record<string, unknown>
    expect(cmd).toMatchObject({ ApprovalState: 2, CmdId: '00002B761JVOWAGH4AHI' })
  })

  it('does not confuse parent case P202503855 with divisional P202503855-D1', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResp({
          WFOINS: {
            Data: [
              {
                ID: 'DIV-ROW',
                TASKIDNAME: '代理机构递交(Filed by agency)',
                FINSIDNAME: 'P202503855-D1_空调的导风板',
                WORKID: MIDEA_DOMESTIC_OA_WORK_ID,
                EDATE: null,
              },
            ],
          },
        })
      )
    )

    const result = await executeMideaSubmitCaseApi(makePayload({ caseNumber: 'P202503855' }))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain('未找到「P202503855」的待递交')
    }
  })

  it('retries transient network failures and fails cleanly on 010501 error:-99', async () => {
    let listAttempt = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlText(input)
        if (url.endsWith('/common/getdataList')) {
          listAttempt += 1
          if (listAttempt === 1) throw new TypeError('Failed to fetch')
          return jsonResp({
            WFOINS: {
              Data: [
                {
                  ID: 'WF-1',
                  TASKIDNAME: '代理机构递交(Filed by agency)',
                  FINSID: 'WF',
                  TASKID: 'T',
                  FINSIDNAME: 'P202503855-D1_空调的导风板',
                  WORKID: MIDEA_DOMESTIC_OA_WORK_ID,
                  EDATE: null,
                },
              ],
            },
          })
        }
        if (url.endsWith('/Common/invoke')) {
          const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
          const funcCode = params.get('funcCode')
          if (funcCode === '010501:000005K17DGJR0000A00') {
            return jsonResp({
              formId: 'F',
              dataId: 'D',
              wfFInsId: 'WF',
              currentTaskId: 'T',
              currentTask: { NAME: '代理机构递交' },
              currentCmds: [{ ID: 'C', CMDTYPE: '2' }],
            })
          }
          if (funcCode === '010501:000005OMRX5WV0000A00') {
            return jsonResp({
              data: { TableName: 'PDACTION', Data: [{ ID: 'D', PATENTID: 'P1', WORKCLASSNAME: '一通' }] },
            })
          }
          if (funcCode === '010501:000005OWWN1ID0000A00') {
            return jsonResp(JSON.stringify({ error: -99, message: '缺少必需的官方回执附件' }))
          }
        }
        if (url.endsWith('/uploadHandler.ashx?flag=file')) {
          return jsonResp({ success: true })
        }
        throw new Error(`Unexpected URL: ${url}`)
      })
    )

    const result = await executeMideaSubmitCaseApi(makePayload())
    expect(listAttempt).toBe(2)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toBe('缺少必需的官方回执附件')
    }
  })
})
