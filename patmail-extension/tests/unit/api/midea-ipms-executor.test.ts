import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MIDEA_APPROVE03_FUNC_CODE,
  MIDEA_FTYPE_IDS,
  executeMideaSubmitCaseApi,
  fetchMideaDomesticPendingTasks,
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

function approve03Row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ID: 'target',
    FINSID: 'workflow',
    'FINSID.NAME': 'P202503855-D1_标题',
    'FINSID.CTASKMEMO': '代理机构递交(Filed by agency)',
    'DATAID.PATENTID.MANAGERNO': 'P202503855-D1',
    'DATAID.PATENTID.APPNO': '202630315983.9',
    'DATAID.WORKCLASSNAME': '第一次外观审查',
    'FINSID.CDATE': '2026-10-13 11:52',
    SDATE: '2026-12-14 10:01:39',
    DEADLINE: '2026-12-07',
    ...overrides,
  }
}

function invokeCode(init?: RequestInit): string {
  const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
  return params.get('funcCode') ?? ''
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

describe('midea-ipms-executor (Approve03 protocol)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('fetches all domestic OA work classes via Approve03 and filters -WO and non-submit nodes', async () => {
    const rows = [
      approve03Row({ ID: 'r1', 'DATAID.PATENTID.MANAGERNO': 'P202603045', 'FINSID.NAME': 'P202603045_热水器', 'DATAID.WORKCLASSNAME': '第一次外观审查' }),
      approve03Row({ ID: 'r2', 'DATAID.PATENTID.MANAGERNO': 'P202203166', 'FINSID.NAME': 'P202203166_空调', 'DATAID.WORKCLASSNAME': '驳回' }),
      approve03Row({ ID: 'r3', 'DATAID.PATENTID.MANAGERNO': 'P202005510', 'FINSID.NAME': 'P202005510_油烟机', 'DATAID.WORKCLASSNAME': '一次复审通知' }),
      approve03Row({ ID: 'r4', 'DATAID.PATENTID.MANAGERNO': 'P202301654', 'FINSID.NAME': 'P202301654_评价', 'DATAID.WORKCLASSNAME': '申请专利权评价报告' }),
      approve03Row({ ID: 'r-wo', 'DATAID.PATENTID.MANAGERNO': 'P202500001-WO', 'FINSID.NAME': 'P202500001-WO_涉外' }),
      approve03Row({ ID: 'r-node', 'DATAID.PATENTID.MANAGERNO': 'P202500002', 'FINSID.CTASKMEMO': '申请人确认' }),
    ]
    vi.stubGlobal('fetch', vi.fn(async () => jsonResp({ Count: rows.length, Total: rows.length, Data: rows })))

    const tasks = await fetchMideaDomesticPendingTasks()
    expect(tasks.map(t => t.caseNumber)).toEqual(['P202603045', 'P202203166', 'P202005510', 'P202301654'])
    expect(tasks[1]).toMatchObject({
      caseNumber: 'P202203166',
      workClass: '驳回',
      pendingTaskId: 'r2',
      workflowInstanceId: 'workflow',
      processStartDate: '2026-10-13',
      submitNodeStartDate: '2026-12-14',
      deadline: '2026-12-07',
    })
  })

  it('resolves non-design-OA work classes (e.g. 驳回) via Approve03 + 010501 metadata', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const code = invokeCode(init)
      if (code === MIDEA_APPROVE03_FUNC_CODE) {
        return jsonResp({
          Count: 1,
          Total: 1,
          Data: [
            approve03Row({
              ID: '00002BQZ41XQGF8KIAZO',
              FINSID: '00002B3Q9TY2QAGH4A2L',
              'DATAID.PATENTID.MANAGERNO': 'P202203166',
              'FINSID.NAME': 'P202203166_空调器',
              'DATAID.WORKCLASSNAME': '驳回',
            }),
          ],
        })
      }
      if (code === '010501:000005K17DGJR0000A00') {
        return jsonResp({
          workId: '000005PTOKFNF0000A00',
          formId: '000005Q3IYOSK0000A89',
          dataId: '00002B3Q9TR7YAGH4A29',
          wfFInsId: '00002B3Q9TY2QAGH4A2L',
          currentTaskId: '00002B3Q9TY8GAGH4A2N',
          currentTask: { NAME: '代理机构递交(Filed by agency)' },
          currentCmds: [{ ID: '00002B3Q9TYJEAGH4A3I', CMDTYPE: '2', CMDDIS: '提交' }],
        })
      }
      throw new Error(`Unexpected funcCode: ${code}`)
    }))

    const resolved = await resolveMideaSubmitTask('P202203166')
    expect(resolved).toMatchObject({
      id: '00002BQZ41XQGF8KIAZO',
      workflowInstanceId: '00002B3Q9TY2QAGH4A2L',
      taskId: '00002B3Q9TY8GAGH4A2N',
    })
    expect(resolved?.wfInfo).toBeDefined()
  })

  it('returns no task when multiple pending agency-submit rows match the same case', async () => {
    const rows = [approve03Row({ ID: 'one' }), approve03Row({ ID: 'two' })]
    vi.stubGlobal('fetch', vi.fn(async () => jsonResp({ Count: 2, Total: 2, Data: rows })))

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
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const code = invokeCode(init)
      if (code === MIDEA_APPROVE03_FUNC_CODE) {
        return jsonResp({ Count: 1, Total: 1, Data: [approve03Row({ ID: 'current-row', FINSID: 'current-workflow' })] })
      }
      if (code === '010501:000005K17DGJR0000A00') {
        return jsonResp({
          formId: 'F',
          dataId: 'D',
          wfFInsId: 'current-workflow',
          currentTaskId: 'current-node',
          currentTask: { NAME: '代理机构递交' },
          currentCmds: [{ ID: 'submit', CMDTYPE: '2', CMDDIS: '提交' }],
        })
      }
      throw new Error(`Unexpected funcCode: ${code}`)
    }))

    const result = await executeMideaSubmitCaseApi(makePayload({
      expectedTask: { pendingTaskId: 'old-row', workflowInstanceId: 'old-workflow', taskId: 'old-node' },
    }))

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('新轮次')
  })

  it('does not use the first page when the result set is truncated', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => approve03Row({ ID: String(i) }))
    vi.stubGlobal('fetch', vi.fn(async () => jsonResp({ Count: 100, Total: 101, Data: rows })))

    await expect(fetchMideaDomesticPendingTasks()).resolves.toEqual([])
  })

  it('continues a full page without a count and resolves a unique row on the next page', async () => {
    let page = 0
    const firstPage = Array.from({ length: 100 }, (_, i) =>
      approve03Row({ ID: `unrelated-${i}`, 'DATAID.PATENTID.MANAGERNO': `OTHER-${i}`, 'FINSID.CTASKMEMO': '申请人确认' })
    )
    const secondPage = [approve03Row({ ID: 'target', FINSID: 'workflow' })]
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const code = invokeCode(init)
      if (code === MIDEA_APPROVE03_FUNC_CODE) {
        return jsonResp({ Data: page++ === 0 ? firstPage : secondPage })
      }
      if (code === '010501:000005K17DGJR0000A00') {
        return jsonResp({
          wfFInsId: 'workflow',
          currentTaskId: 'task',
          currentTask: { NAME: '代理机构递交' },
        })
      }
      throw new Error(`Unexpected funcCode: ${code}`)
    }))

    await expect(resolveMideaSubmitTask('P202503855-D1')).resolves.toMatchObject({ id: 'target', taskId: 'task' })
    expect(page).toBe(2)
  })

  it('never falls back to an unrelated command when submit is absent', async () => {
    let uploads = 0
    let approvals = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.endsWith('/Common/invoke')) {
        const code = invokeCode(init)
        if (code === MIDEA_APPROVE03_FUNC_CODE) return jsonResp({ Count: 1, Total: 1, Data: [approve03Row()] })
        if (code === '010501:000005K17DGJR0000A00') {
          return jsonResp({
            formId: 'F',
            dataId: 'D',
            wfFInsId: 'workflow',
            currentTaskId: 'task',
            currentTask: { NAME: '代理机构递交' },
            currentCmds: [{ ID: 'cancel', CMDTYPE: '2', CMDDIS: '退回' }],
          })
        }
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

  it('reuses cached wfInfo from execution.task without re-calling Approve03 or 010501 metadata', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.endsWith('/Common/invoke')) {
        const code = invokeCode(init)
        calls.push(code)
        if (code === '010501:000005OMRX5WV0000A00') {
          return jsonResp({
            data: { TableName: 'PDACTION', Data: [{ ID: 'D', PATENTID: 'P', WORKCLASSNAME: '驳回' }] },
          })
        }
        if (code === '010501:000005OWWN1ID0000A00') {
          return jsonResp('流程已提交')
        }
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) {
        calls.push('upload')
        return jsonResp({ success: true })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }))

    const result = await executeMideaSubmitCaseApi(
      makePayload({ expectedTask: { pendingTaskId: 'target', workflowInstanceId: 'workflow', taskId: '' } }),
      undefined,
      {
        task: {
          id: 'target',
          name: '代理机构递交',
          workflowInstanceId: 'workflow',
          taskId: 'task',
          wfInfo: {
            formId: 'F',
            dataId: 'D',
            wfFInsId: 'workflow',
            currentTaskId: 'task',
            currentTask: { NAME: '代理机构递交' },
            currentCmds: [{ ID: 'submit', CMDTYPE: '2', CMDDIS: '提交' }],
          },
        },
        beforeWrite: async () => {},
      }
    )
    expect(result.ok).toBe(true)
    expect(calls).toEqual(['010501:000005OMRX5WV0000A00', 'upload', 'upload', '010501:000005OWWN1ID0000A00'])
  })

  it('rejects ambiguous explicit submit commands before uploading', async () => {
    let uploads = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.endsWith('/Common/invoke')) {
        const code = invokeCode(init)
        if (code === MIDEA_APPROVE03_FUNC_CODE) return jsonResp({ Count: 1, Total: 1, Data: [approve03Row()] })
        if (code === '010501:000005K17DGJR0000A00') {
          return jsonResp({
            formId: 'F',
            dataId: 'D',
            wfFInsId: 'workflow',
            currentTaskId: 'task',
            currentTask: { NAME: '代理机构递交' },
            currentCmds: [
              { ID: 'submit-a', CMDTYPE: '2', CMDDIS: '提交' },
              { ID: 'submit-b', CMDTYPE: '2', CMDDIS: '提交' },
            ],
          })
        }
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
      if (url.endsWith('/Common/invoke')) {
        const code = invokeCode(init)
        if (code === MIDEA_APPROVE03_FUNC_CODE) return jsonResp({ Count: 1, Total: 1, Data: [approve03Row()] })
        if (code === '010501:000005K17DGJR0000A00') {
          return jsonResp({
            formId: 'F',
            dataId: 'D',
            wfFInsId: 'other-workflow',
            currentTaskId: 'task',
            currentTask: { NAME: '代理机构递交' },
            currentCmds: [{ ID: 'submit', CMDTYPE: '2', CMDDIS: '提交' }],
          })
        }
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) uploads += 1
      throw new Error(`Unexpected URL: ${url}`)
    }))

    const result = await executeMideaSubmitCaseApi(makePayload())
    expect(result.ok).toBe(false)
    expect(uploads).toBe(0)
  })

  it.each(['success', 'upload response lost', 'approval response lost', 'ambiguous approval', 'confirmed next step'] as const)(
    'handles the IPMS submission sequence when %s',
    async outcome => {
      const uploadFields: Array<Record<string, string>> = []
      let submittedDataJson = ''
      let submittedCmdData = ''
      let approvalRequests = 0
      let uploadRequests = 0

      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlText(input)
        if (url.endsWith('/Common/invoke')) {
          const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
          const funcCode = params.get('funcCode')
          const parms = JSON.parse(params.get('parms') ?? '[]') as unknown[]

          if (funcCode === MIDEA_APPROVE03_FUNC_CODE) {
            const done = outcome === 'confirmed next step' && approvalRequests > 0
            return jsonResp({
              Count: done ? 0 : 1,
              Total: done ? 0 : 1,
              Data: done
                ? []
                : [approve03Row({ ID: '00002BPI7KMKPOPVNAOP', FINSID: '00002B761JVC1AGH4AGM' })],
            })
          }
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
      }))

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
    }
  )

  it('does not confuse parent case P202503855 with divisional P202503855-D1', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResp({ Count: 1, Total: 1, Data: [approve03Row({ ID: 'DIV-ROW' })] }))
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
        if (url.endsWith('/Common/invoke')) {
          const funcCode = invokeCode(init)
          if (funcCode === MIDEA_APPROVE03_FUNC_CODE) {
            listAttempt += 1
            if (listAttempt === 1) throw new TypeError('Failed to fetch')
            return jsonResp({ Count: 1, Total: 1, Data: [approve03Row({ ID: 'WF-1', FINSID: 'WF' })] })
          }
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

  it('resolves dynamic fType IDs from currentTask SHOWUPLOADFILE and falls back to static MIDEA_FTYPE_IDS', async () => {
    const uploadedFtypes: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.endsWith('/Common/invoke')) {
        const code = invokeCode(init)
        if (code === '010501:000005OMRX5WV0000A00') {
          return jsonResp({
            data: { TableName: 'PDACTION', Data: [{ ID: 'D', PATENTID: 'P1', WORKCLASSNAME: '第一次外观审查' }] },
          })
        }
        if (code === '010501:000005OWWN1ID0000A00') {
          return jsonResp('流程已提交')
        }
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) {
        const form = init?.body as FormData
        const fType = form.get('fType')
        uploadedFtypes.push(typeof fType === 'string' ? fType : '')
        return jsonResp({ success: true })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }))

    const dynamicResult = await executeMideaSubmitCaseApi(makePayload(), undefined, {
      task: {
        id: 'target',
        name: '代理机构递交',
        workflowInstanceId: 'workflow',
        taskId: 'task',
        wfInfo: {
          formId: 'F',
          dataId: 'D',
          wfFInsId: 'workflow',
          currentTaskId: 'task',
          currentTask: {
            NAME: '代理机构递交',
            SHOWUPLOADFILE: 'LIVE-RECEIPT-ID,LIVE-OTHER-ID,LIVE-OPINION-ID',
            SHOWUPLOADFILENAME: '官方回执（Official Receipt）,其他（Others）,意见陈述书（OA Response/Argument）',
          },
          currentCmds: [{ ID: 'submit', CMDTYPE: '2', CMDDIS: '提交' }],
        },
      },
      beforeWrite: async () => {},
    })
    expect(dynamicResult.ok).toBe(true)
    expect(uploadedFtypes).toEqual(['LIVE-RECEIPT-ID', 'LIVE-OPINION-ID'])

    uploadedFtypes.length = 0
    const fallbackResult = await executeMideaSubmitCaseApi(makePayload(), undefined, {
      task: {
        id: 'target',
        name: '代理机构递交',
        workflowInstanceId: 'workflow',
        taskId: 'task',
        wfInfo: {
          formId: 'F',
          dataId: 'D',
          wfFInsId: 'workflow',
          currentTaskId: 'task',
          currentTask: { NAME: '代理机构递交' },
          currentCmds: [{ ID: 'submit', CMDTYPE: '2', CMDDIS: '提交' }],
        },
      },
      beforeWrite: async () => {},
    })
    expect(fallbackResult.ok).toBe(true)
    expect(uploadedFtypes).toEqual([
      MIDEA_FTYPE_IDS['官方回执（Official Receipt）'],
      MIDEA_FTYPE_IDS['意见陈述书（OA Response/Argument）'],
    ])
  })
})
