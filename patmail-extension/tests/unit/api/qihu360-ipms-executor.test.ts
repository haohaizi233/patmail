import { afterEach, describe, expect, it, vi } from 'vitest'
import { execute360TaskInTab, type Qihu360ExecRequest } from '../../../src/api/qihu360-ipms-executor'

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function attachedNotice(typeId: string, fileName = 'test.pdf'): Response {
  return jsonResponse({ Count: 1, Total: 1, Data: [{ ID: 'FILE1', ACTIONNAME: typeId, FILENAME: fileName, FILESIZE: 12 }] })
}


function urlText(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
}

function baseReq(overrides: Partial<Qihu360ExecRequest> = {}): Qihu360ExecRequest {
  return {
    branch: 'examination',
    managerNo: 'P20210378',
    workClass: '第三次审查',
    targetNoticeType: '第三次审查意见通知书',
    reviewRound: 3,
    isDesignCase: false,
    fieldValues: { OFFICIALSENDDATE: '2026-12-08' },
    abstractText: '',
    pdfBase64: btoa('%PDF-1.4 mock'),
    pdfFileName: 'test.pdf',
    dryRun: true,
    ...overrides,
  }
}

describe('qihu360-ipms-executor pure API', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps a general notice pending when successful upload is followed by a zero-size attachment', async () => {
    const writes: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      if (params.get('filters')?.includes('PMPATENTMAIN')) return jsonResponse({ PMPATENTMAIN: { Data: [{ ID: 'CASE1', MANAGERNO: 'P20210378' }] } })
      if (params.get('filters')?.includes('TSACTION')) return jsonResponse({ TSACTION: { Data: [{ ID: 'TYPE1', ACTIONNAME: '普通通知书' }] } })
      if (params.get('funcCode') === '1409:000005PZ6CZG50000A00') return jsonResponse({ isTrigger: false })
      if (params.get('funcCode') === '1409:000005PL6C70I0000A00') return jsonResponse({
        Count: 1, Total: 1, Data: [{ ID: 'FILE1', FILENAME: 'test.pdf', ACTIONNAME: 'TYPE1', FILESIZE: 0 }],
      })
      if (urlText(input).includes('uploadHandler')) {
        writes.push('upload')
        return jsonResponse({ success: true })
      }
      throw new Error('unexpected request')
    })

    const result = await execute360TaskInTab(baseReq({ branch: 'general', targetNoticeType: '普通通知书', dryRun: false }))
    expect(result.status).toBe('error')
    expect(result.message).toContain('大小')
    expect(writes).toEqual(['upload'])
  })

  it('reconciles an interrupted reply save against the exact action and its bound attachment', async () => {
    const calls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      const filters = params.get('filters') ?? ''
      calls.push(params.get('funcCode') ?? urlText(input))
      if (filters.includes('PMPATENTMAIN')) return jsonResponse({ PMPATENTMAIN: { Data: [{ ID: 'CASE1', MANAGERNO: 'P20210378' }] } })
      if (filters.includes('PDACTION')) return jsonResponse({ PDACTION: { Data: [{ ID: 'ACTION1', PATENTID: 'CASE1', WORKCLASS: 'WORK1', OFFICIALSENDDATE: '2026-12-08' }] } })
      if (params.get('funcCode') === '010515:000005PL6C70I0000A00') return jsonResponse({
        Count: 1, Data: [{ ID: 'FILE1', FILENAME: 'test.pdf', ACTIONNAME: 'TYPE1', FILESIZE: 9 }],
      })
      throw new Error('unexpected request')
    })

    const result = await execute360TaskInTab(baseReq({ dryRun: false }), undefined, {
      resume: 'action-save',
      resumeTarget: { kind: 'action', caseId: 'CASE1', actionId: 'ACTION1', workClassId: 'WORK1', fileTypeId: 'TYPE1' },
      beforeWrite: async () => { throw new Error('reconciliation must not write') },
    })
    expect(result.status, result.message).toBe('success')
    expect(calls).toContain('010515:000005PL6C70I0000A00')
    expect(calls).not.toContain('010515:000005LUUO5NH0000A00')
  })

  it.each([true, false])('reconciles acceptance only when the exact finished workflow used the original submit command (%s)', async accepted => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      const filters = params.get('filters') ?? ''
      if (filters.includes('WFOINS')) return jsonResponse({ WFOINS: { Data: [{
        ID: 'WFO1', TASKID: 'TASK1', FINSID: 'FLOW1', EDATE: '2026-12-11', OCMD: accepted ? 'SUBMIT1' : 'RETURN1',
      }] } })
      if (params.get('funcCode') === '1409:000005OMRX5WV0000A00') return jsonResponse({
        data: { Data: [{ ID: 'CASE1', APPNO: '123', APPDATE: '/Date(1796918400000)/' }] },
      })
      if (params.get('funcCode') === '1409:000005PL6C70I0000A00') return jsonResponse({
        Count: 1, Total: 1, Data: [{ ID: 'FILE1', FILENAME: 'test.pdf', ACTIONNAME: 'TYPE1', FILESIZE: 9 }],
      })
      throw new Error('unexpected request')
    })
    const result = await execute360TaskInTab(baseReq({
      branch: 'acceptance', dryRun: false, fieldValues: { APPNO: '123', APPDATE: '2026-12-11' },
    }), undefined, {
      resume: 'acceptance-approve',
      resumeTarget: { kind: 'acceptance', caseId: 'CASE1', workflowRowId: 'WFO1', taskId: 'TASK1', workflowId: 'FLOW1', fileTypeId: 'TYPE1', commandId: 'SUBMIT1' },
      beforeWrite: async () => { throw new Error('reconciliation must not write') },
    })
    expect(result.status, result.message).toBe(accepted ? 'success' : 'error')
  })

  it.each([false, true])('falls back to the logged-in IPMS tab and only attempts one upload (upload fails: %s)', async uploadFails => {
    const direct = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'))
    const requests: string[] = []
    const executeScript = vi.fn(async ({ args }: { args: [{ path: string; body: unknown }] }) => {
      const [request] = args
      requests.push(request.path)
      let value: unknown
      if (request.path === '/common/getdataList') {
        value = String(request.body).includes('PMPATENTMAIN')
          ? { PMPATENTMAIN: { Data: [{ ID: 'CASE1', MANAGERNO: 'P20210378' }] } }
          : { TSACTION: { Data: [{ ID: 'TYPE1', ACTIONNAME: '普通通知书' }] } }
      } else if (request.path === '/Common/invoke') {
        value = String(request.body).includes('000005PL6C70I0000A00')
          ? { Count: 1, Total: 1, Data: [{ ID: 'FILE1', ACTIONNAME: 'TYPE1', FILENAME: 'test.pdf', FILESIZE: 12 }] }
          : { isTrigger: false }
      } else {
        expect(request.path).toBe('/uploadHandler.ashx?flag=file')
        expect(request.body).toMatchObject({ file: { name: 'test.pdf', base64: baseReq().pdfBase64 } })
        if (uploadFails) return [{ result: { failure: 'network' } }]
        value = { success: true }
      }
      return [{ result: { status: 200, text: JSON.stringify(value) } }]
    })
    vi.stubGlobal('chrome', {
      tabs: { query: async () => [{ id: 1, url: 'https://other.example/' }, { id: 7, url: 'https://11.139.66.114:8080/' }] },
      scripting: { executeScript },
    })

    const result = await execute360TaskInTab(baseReq({ branch: 'general', targetNoticeType: '普通通知书', dryRun: false }))
    expect(result.status, result.message).toBe(uploadFails ? 'error' : 'success')
    expect(result.steps.some(step => step.includes('切换到原站标签页'))).toBe(true)
    expect(executeScript.mock.calls[0]?.[0]).toMatchObject({ target: { tabId: 7, frameIds: [0] }, world: 'ISOLATED' })
    expect(requests).toEqual([
      '/common/getdataList', '/common/getdataList', '/Common/invoke', '/uploadHandler.ashx?flag=file',
      ...(uploadFails ? [] : ['/Common/invoke']),
    ])
    expect(direct).toHaveBeenCalledOnce()
  })

  it.each([
    ['legacy', false, false, ['save', 'upload']],
    ['upload', true, true, []],
    ['fields', true, false, ['upload']],
    ['upload', false, false, null],
    ['legacy', true, true, []],
  ] as const)('reconciles %s using IPMS fields and attachment evidence', async (phase, fieldsMatch, fileExists, expected) => {
    const writes: string[] = []
    const noticeType = '发明专利申请公布通知书'
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const body = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/common/getdataList') && body.includes('PMPATENTMAIN')) {
        return jsonResponse({ PMPATENTMAIN: { Data: [{ ID: 'CASE1', MANAGERNO: 'P20210378' }] } })
      }
      if (url.endsWith('/common/getdataList') && body.includes('TSACTION')) {
        return jsonResponse({ TSACTION: { Data: [{ ID: 'TYPE1', ACTIONNAME: noticeType }] } })
      }
      if (body.includes('000005PZ6CZG50000A00')) return jsonResponse({ isTrigger: true, triggerList: 'OPENNO' })
      if (body.includes('000005PZG55D30000A01')) {
        return jsonResponse({ Data: [{ ID: 'CASE1', OPENNO: fieldsMatch ? 'CN123456789A' : '' }] })
      }
      if (body.includes('00001G74242DK0000A00')) return jsonResponse('')
      if (body.includes('1409%3A000005PL6C70I0000A00')) {
        return fileExists || writes.includes('upload') ? attachedNotice('TYPE1') : jsonResponse({ Count: 0, Total: 0, Data: [] })
      }
      if (url.endsWith('/Common/SaveData')) {
        writes.push('save')
        return jsonResponse(['CASE1'])
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) {
        writes.push('upload')
        return jsonResponse({ success: true })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const result = await execute360TaskInTab(baseReq({
      branch: 'general', targetNoticeType: noticeType, dryRun: false, fieldValues: { OPENNO: 'CN123456789A' },
    }), undefined, { resume: phase, beforeWrite: async () => {} })
    expect(result.status, result.message).toBe(expected === null ? 'error' : 'success')
    expect(writes).toEqual(expected ?? [])
  })

  it('executes examination dry-run strictly via HTTP RPCs without uploading or saving', async () => {
    const calls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      calls.push(`${url} ${bodyStr.slice(0, 80)}`)
      if (url.endsWith('/common/getdataList')) {
        if (bodyStr.includes('PMPATENTMAIN')) {
          return jsonResponse({
            PMPATENTMAIN: {
              Data: [{ ID: 'CASE1', MANAGERNO: 'P20210378', APPTYPE: '1', COUNTRYCODE: 'CN', STATUSCODENAME: '二通答复' }],
            },
          })
        }
        if (bodyStr.includes('TSACTIONLIMIT')) {
          return jsonResponse({
            TSACTIONLIMIT: {
              Data: [
                { ID: 'LIM_PRI', WORKCLASS: '第三次审查(优先审查)', ISCOMPUTELIMIT: 1, ACTIONMONTHS: 1, INNERDAYS: 15, FIRSTDRAFTDAYS: 15 },
                { ID: 'LIM_STD', WORKCLASS: '第三次审查', ISCOMPUTELIMIT: 1, ACTIONMONTHS: 2, INNERDAYS: 45, FIRSTDRAFTDAYS: 15 },
              ],
            },
          })
        }
        if (bodyStr.includes('TSACTION')) {
          return jsonResponse({
            TSACTION: { Data: [{ ID: 'ACT_OA3', ACTIONNAME: '第三次审查意见通知书' }] },
          })
        }
      }
      if (url.endsWith('/Common/invoke')) {
        if (bodyStr.includes('000018IKTOMGI0000A02')) {
          return jsonResponse({ Data: [{ NEWESTTRANSACTOR: 'U1', NEWESTTRANSACTORNAME: '张三', NEWESTOFFICECODE: 'O1', NEWESTOFFICECODENAME: '世纪恒程', COMPOSETYPE: '02', COMPOSETYPENAME: '外部撰写' }] })
        }
        if (bodyStr.includes('000005LUUO5NH0000A00')) {
          return jsonResponse('ACT_NEW_1')
        }
        if (bodyStr.includes('000005OMRX5WV0000A00')) {
          return jsonResponse({ data: { Data: [{ State: 1, ID: 'ACT_NEW_1' }] } })
        }
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await execute360TaskInTab(baseReq())
    expect(res.status).toBe('dry_run')
    expect(res.steps.some(s => s.includes('第三次审查 (LIM_STD)'))).toBe(true)
    expect(res.steps.some(s => s.includes('OFFICIALSENDDATE=2026-12-08'))).toBe(true)
    expect(calls.some(c => c.includes('uploadHandler') || c.includes('SaveData'))).toBe(false)
  })

  it('skips N>=2 examination when 360 status already contains N通答复', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        PMPATENTMAIN: {
          Data: [{ ID: 'CASE1', MANAGERNO: 'P20210378', APPTYPE: '1', COUNTRYCODE: 'CN', STATUSCODENAME: '三通答复' }],
        },
      })
    )

    const res = await execute360TaskInTab(baseReq())
    expect(res.status).toBe('skipped')
    expect(res.message).toContain('三通答复')
  })

  it('executes 0603 acceptance dry-run for design case via WFOINS and 010501 RPCs', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/common/getdataList')) {
        if (bodyStr.includes('WFOINS')) {
          return jsonResponse({
            WFOINS: { Data: [{ ID: 'WFO_1', FINSIDNAME: 'P20260099G_测试外观', TASKIDNAME: '代理机构上传受理通知书', EDATE: null }] },
          })
        }
        if (bodyStr.includes('TSACTION')) {
          return jsonResponse({
            TSACTION: { Data: [{ ID: 'ACT_ACC', ACTIONNAME: '专利申请受理通知书' }] },
          })
        }
      }
      if (url.endsWith('/Common/invoke')) {
        if (bodyStr.includes('000005K17DGJR0000A00')) {
          return jsonResponse({ formId: 'F1', dataId: 'D1', wfFInsId: 'WF1', currentTaskId: 'T1', currentTask: { NAME: '代理机构上传受理通知书' }, currentCmds: [{ ID: 'CMD1', CMDTYPE: '2', CMDDIS: '提交' }] })
        }
        if (bodyStr.includes('000005OMRX5WV0000A00')) {
          return jsonResponse({ data: { Data: [{ ID: 'D1', State: 2 }] } })
        }
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await execute360TaskInTab(
      baseReq({
        branch: 'acceptance',
        managerNo: 'P20260099G',
        isDesignCase: true,
        fieldValues: { APPNO: '202630649388.1', APPDATE: '2026-12-08' },
        abstractText: '1.产品名称：智能音箱。',
      })
    )
    expect(res.status).toBe('dry_run')
    expect(res.steps.some(s => s.includes('WFO_1'))).toBe(true)
    expect(res.steps.some(s => s.includes('ABSTRACT'))).toBe(true)
  })

  it('executes general notice dry-run with trigger fields and retries transient 502', async () => {
    let getListAttempts = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/common/getdataList')) {
        if (bodyStr.includes('PMPATENTMAIN')) {
          getListAttempts += 1
          if (getListAttempts === 1) {
            return new Response('Bad Gateway', { status: 502 })
          }
          return jsonResponse({
            PMPATENTMAIN: { Data: [{ ID: 'CASE_BD', MANAGERNO: 'P20250251', APPTYPE: '1', COUNTRYCODE: 'CN', STATUSCODENAME: '一通答复' }] },
          })
        }
        if (bodyStr.includes('TSACTION')) {
          return jsonResponse({
            TSACTION: { Data: [{ ID: 'ACT_BD', ACTIONNAME: '办理登记手续通知书和授予专利权通知书' }] },
          })
        }
      }
      if (url.endsWith('/Common/invoke')) {
        if (bodyStr.includes('000005PZ6CZG50000A00')) {
          return jsonResponse({ isTrigger: true, triggerList: '1,TRG1' })
        }
        if (bodyStr.includes('000005PZG55D30000A01')) {
          return jsonResponse({ Data: [{ ID: 'CASE_BD', REGPAYYEAR: null, REGISTERDATE: null }] })
        }
        if (bodyStr.includes('00001G74242DK0000A00')) {
          return jsonResponse('WF_BD')
        }
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await execute360TaskInTab(
      baseReq({
        branch: 'general',
        managerNo: 'P20250251',
        targetNoticeType: '办理登记手续通知书',
        fieldValues: { REGPAYYEAR: '2', REGISTERDATE: '2026-12-09' },
      })
    )
    expect(getListAttempts).toBe(2)
    expect(res.status).toBe('dry_run')
    expect(res.steps.some(s => s.includes('REGPAYYEAR=2'))).toBe(true)
    expect(res.steps.some(s => s.includes('runWorkflow=WF_BD'))).toBe(true)
  })

  it.each([false, true])('commits examination after checking the bound file (resumed: %s)', async resumed => {
    const calls: string[] = []
    const functionCalls: string[] = []
    let uploadedForm: FormData | null = null
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      calls.push(url)
      if (url.endsWith('/common/getdataList')) {
        if (bodyStr.includes('PMPATENTMAIN')) {
          return jsonResponse({ PMPATENTMAIN: { Data: [{ ID: 'CASE1', MANAGERNO: 'P20210378', APPTYPE: '1', COUNTRYCODE: 'CN', STATUSCODENAME: '二通答复' }] } })
        }
        if (bodyStr.includes('TSACTIONLIMIT')) {
          return jsonResponse({ TSACTIONLIMIT: { Data: [{ ID: 'LIM_STD', WORKCLASS: '第三次审查', ISCOMPUTELIMIT: 1, ACTIONMONTHS: 2, INNERDAYS: 45, FIRSTDRAFTDAYS: 15 }] } })
        }
        if (bodyStr.includes('TSACTION')) {
          return jsonResponse({ TSACTION: { Data: [{ ID: 'ACT_OA3', ACTIONNAME: '第三次审查意见通知书' }] } })
        }
      }
      if (url.endsWith('/Common/invoke')) {
        functionCalls.push(new URLSearchParams(bodyStr).get('funcCode') ?? '')
        if (bodyStr.includes('000018IKTOMGI0000A02')) return jsonResponse({ Data: [{}] })
        if (bodyStr.includes('000005LUUO5NH0000A00')) return jsonResponse('ACT_NEW_1')
        if (bodyStr.includes('000005OMRX5WV0000A00')) return jsonResponse({ data: { Data: [{ State: 1, ID: 'ACT_NEW_1' }] } })
        if (bodyStr.includes('000005PL6C70I0000A00')) return attachedNotice('ACT_OA3')
        if (bodyStr.includes('000005PZ6CZG50000A00')) return jsonResponse({ isTrigger: false })
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) {
        uploadedForm = init?.body instanceof FormData ? init.body : null
        return jsonResponse({ success: true })
      }
      if (url.endsWith('/Common/SaveData')) return jsonResponse(['ACT_NEW_1'])
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await execute360TaskInTab(baseReq({ dryRun: false }), undefined, resumed ? {
      resume: 'action-upload',
      resumeTarget: { kind: 'action', caseId: 'CASE1', actionId: 'ACT_NEW_1', workClassId: 'LIM_STD', fileTypeId: 'ACT_OA3' },
      beforeWrite: async () => {},
    } : undefined)
    expect(res.status).toBe('success')
    if (resumed) {
      expect(uploadedForm).toBeNull()
      expect(functionCalls).not.toContain('010515:000005LUUO5NH0000A00')
    } else {
      expect(uploadedForm).not.toBeNull()
      expect(uploadedForm!.get('qqfilename')).toBe('test.pdf')
      expect(uploadedForm!.get('qquuid')).toMatch(/\S/)
      expect(Number(uploadedForm!.get('qqtotalfilesize'))).toBeGreaterThan(0)
      expect(uploadedForm!.get('qqfile')).toBeTruthy()
    }
    expect(calls.some(u => u.endsWith('/uploadHandler.ashx?flag=file'))).toBe(!resumed)
    expect(calls.some(u => u.endsWith('/Common/SaveData'))).toBe(true)
    expect(res.steps.some(s => s.includes('已保存 PDACTION'))).toBe(true)
  })

  it('rejects 0603 acceptance production submit when server returns error -99', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/common/getdataList')) {
        if (bodyStr.includes('WFOINS')) {
          return jsonResponse({ WFOINS: { Data: [{ ID: 'WFO_1', FINSIDNAME: 'P20260099G_测试', TASKIDNAME: '代理机构上传受理通知书', EDATE: null }] } })
        }
        if (bodyStr.includes('TSACTION')) {
          return jsonResponse({ TSACTION: { Data: [{ ID: 'ACT_ACC', ACTIONNAME: '专利申请受理通知书' }] } })
        }
      }
      if (url.endsWith('/Common/invoke')) {
        if (bodyStr.includes('000005K17DGJR0000A00')) {
          return jsonResponse({ formId: 'F1', dataId: 'D1', wfFInsId: 'WF1', currentTaskId: 'T1', currentTask: { NAME: '代理机构上传受理通知书' }, currentCmds: [{ ID: 'CMD1', CMDTYPE: '2', CMDDIS: '提交' }] })
        }
        if (bodyStr.includes('000005OMRX5WV0000A00')) return jsonResponse({ data: { Data: [{ ID: 'D1', State: 2 }] } })
        if (bodyStr.includes('000005PL6C70I0000A00')) return attachedNotice('ACT_ACC')
        if (bodyStr.includes('000005OWWN1ID0000A00')) return jsonResponse(JSON.stringify({ success: true, error: -99, message: '请上传受理通知书附件' }))
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) return jsonResponse({ success: true })
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await execute360TaskInTab(
      baseReq({
        branch: 'acceptance',
        managerNo: 'P20260099G',
        isDesignCase: true,
        fieldValues: { APPNO: '202630649388.1', APPDATE: '2026-12-08' },
        abstractText: '1.产品名称：智能音箱。',
        dryRun: false,
      })
    )
    expect(res.status).toBe('error')
    expect(res.message).toContain('请上传受理通知书附件')
  })

  it('commits general production write (SaveData + upload + workflow + non-fatal mail notify)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/common/getdataList')) {
        if (bodyStr.includes('PMPATENTMAIN')) {
          return jsonResponse({ PMPATENTMAIN: { Data: [{ ID: 'CASE_BD', MANAGERNO: 'P20250251', APPTYPE: '1', COUNTRYCODE: 'CN', STATUSCODENAME: '一通答复', TRANSACTOR: 'U1' }] } })
        }
        if (bodyStr.includes('TSACTION')) {
          return jsonResponse({ TSACTION: { Data: [{ ID: 'ACT_BD', ACTIONNAME: '办理登记手续通知书和授予专利权通知书' }] } })
        }
      }
      if (url.endsWith('/Common/invoke')) {
        if (bodyStr.includes('000005PZ6CZG50000A00')) return jsonResponse({ isTrigger: true, triggerList: '1,TRG1' })
        if (bodyStr.includes('000005PZG55D30000A01')) return jsonResponse({ Data: [{ ID: 'CASE_BD', REGPAYYEAR: null, REGISTERDATE: null }] })
        if (bodyStr.includes('00001G74242DK0000A00')) return jsonResponse('WF_BD')
        if (bodyStr.includes('000005PL6C70I0000A00')) return attachedNotice('ACT_BD')
        if (bodyStr.includes('000005J8ZUHRY0000A27')) return jsonResponse(true)
        if (bodyStr.includes('00001AQRY3FFI0000A00')) return new Response('Mail Error', { status: 500 })
      }
      if (url.endsWith('/Common/SaveData')) return jsonResponse(['CASE_BD'])
      if (url.endsWith('/uploadHandler.ashx?flag=file')) return jsonResponse({ success: true })
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await execute360TaskInTab(
      baseReq({
        branch: 'general',
        managerNo: 'P20250251',
        targetNoticeType: '办理登记手续通知书',
        fieldValues: { REGPAYYEAR: '2', REGISTERDATE: '2026-12-09' },
        dryRun: false,
      })
    )
    expect(res.status).toBe('success')
    expect(res.steps).toContain('已保存触发采集字段')
    expect(res.steps).toContain('已启动后续流程 (WF_BD)')
    expect(res.steps.some(s => s.includes('经办人邮件通知跳过'))).toBe(true)
  })

  it('uploads .docx attachment with OOXML MIME type instead of application/pdf', async () => {
    let uploadedMime = ''
    let uploadedName = ''
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/common/getdataList')) {
        if (bodyStr.includes('PMPATENTMAIN')) {
          return jsonResponse({ PMPATENTMAIN: { Data: [{ ID: 'CASE_DOCX', MANAGERNO: 'P20250252', APPTYPE: '1', COUNTRYCODE: 'CN', STATUSCODENAME: '一通答复', TRANSACTOR: 'U1' }] } })
        }
        if (bodyStr.includes('TSACTION')) {
          return jsonResponse({ TSACTION: { Data: [{ ID: 'ACT_DOCX', ACTIONNAME: '办理登记手续通知书和授予专利权通知书' }] } })
        }
      }
      if (url.endsWith('/Common/invoke')) {
        if (bodyStr.includes('000005PZ6CZG50000A00')) return jsonResponse({ isTrigger: false })
        if (bodyStr.includes('00001G74242DK0000A00')) return jsonResponse('WF_DOCX')
        if (bodyStr.includes('000005PL6C70I0000A00')) return attachedNotice('ACT_DOCX', uploadedName)
        if (bodyStr.includes('000005J8ZUHRY0000A27')) return jsonResponse(true)
        if (bodyStr.includes('00001AQRY3FFI0000A00')) return jsonResponse(true)
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) {
        const form = init?.body as FormData
        const file = form.get('qqfile') as File | null
        uploadedMime = file?.type ?? ''
        const name = form.get('qqfilename')
        uploadedName = typeof name === 'string' ? name : ''
        return jsonResponse({ success: true })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await execute360TaskInTab(
      baseReq({
        branch: 'general',
        managerNo: 'P20250252',
        targetNoticeType: '办理登记手续通知书',
        pdfFileName: 'P20250252-PA25-办理登记手续通知书.docx',
        dryRun: false,
      })
    )
    expect(res.status).toBe('success')
    expect(uploadedName).toBe('P20250252-PA25-办理登记手续通知书.docx')
    expect(uploadedMime).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  })
  it.each([false, true])('does not retry or fail over a SaveData request (network error: %s)', async networkError => {
    let saves = 0
    const query = vi.fn()
    vi.stubGlobal('chrome', { tabs: { query }, scripting: { executeScript: vi.fn() } })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/common/getdataList')) {
        if (bodyStr.includes('PMPATENTMAIN')) return jsonResponse({ PMPATENTMAIN: { Data: [{ ID: 'CASE1', MANAGERNO: 'P20210378', APPTYPE: '1', COUNTRYCODE: 'CN', STATUSCODENAME: '二通答复' }] } })
        if (bodyStr.includes('TSACTIONLIMIT')) return jsonResponse({ TSACTIONLIMIT: { Data: [{ ID: 'LIM_STD', WORKCLASS: '第三次审查', ISCOMPUTELIMIT: 1 }] } })
        if (bodyStr.includes('TSACTION')) return jsonResponse({ TSACTION: { Data: [{ ID: 'ACT_OA3', ACTIONNAME: '第三次审查意见通知书' }] } })
      }
      if (url.endsWith('/Common/invoke')) {
        if (bodyStr.includes('000018IKTOMGI0000A02')) return jsonResponse({ Data: [{}] })
        if (bodyStr.includes('000005LUUO5NH0000A00')) return jsonResponse('ACT_NEW_1')
        if (bodyStr.includes('000005OMRX5WV0000A00')) return jsonResponse({ data: { Data: [{ State: 1, ID: 'ACT_NEW_1' }] } })
        if (bodyStr.includes('000005PL6C70I0000A00')) return attachedNotice('ACT_OA3')
        if (bodyStr.includes('000005PZ6CZG50000A00')) return jsonResponse({ isTrigger: false })
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) return jsonResponse({ success: true })
      if (url.endsWith('/Common/SaveData')) {
        saves += 1
        if (networkError) throw new TypeError('Failed to fetch')
        return new Response('Gateway timeout', { status: 502 })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })
    const res = await execute360TaskInTab(baseReq({ dryRun: false }))
    expect(res.status).toBe('error')
    expect(saves).toBe(1)
    expect(query).not.toHaveBeenCalled()
  })

  it('does not select an acceptance workflow whose full manager number differs', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/common/getdataList') && bodyStr.includes('WFOINS')) return jsonResponse({ WFOINS: { Data: [{ ID: 'WFO_WRONG', FINSIDNAME: 'P202600990G_测试', TASKIDNAME: '代理机构上传受理通知书', EDATE: null }] } })
      throw new Error(`Unexpected fetch: ${url}`)
    })
    const res = await execute360TaskInTab(baseReq({ branch: 'acceptance', managerNo: 'P20260099G' }))
    expect(res.status).toBe('error')
    expect(res.message).toContain('未找到')
  })

  it('rejects neighboring case numbers before executing a non-acceptance branch', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        PMPATENTMAIN: {
          Data: [{ ID: 'OTHER', MANAGERNO: 'P202103780', APPTYPE: '1', STATUSCODENAME: '三通答复' }],
        },
      })
    )

    const res = await execute360TaskInTab(baseReq({ dryRun: false }))
    expect(res.status).toBe('error')
    expect(res.message).toContain('未找到')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not fall back to a closed acceptance workflow row', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/common/getdataList') && bodyStr.includes('WFOINS')) return jsonResponse({ WFOINS: { Data: [{ ID: 'WFO_CLOSED', FINSIDNAME: 'P20260099G_测试', TASKIDNAME: '代理机构上传受理通知书', EDATE: '2026-12-09' }] } })
      throw new Error(`Unexpected fetch: ${url}`)
    })
    const res = await execute360TaskInTab(baseReq({ branch: 'acceptance', managerNo: 'P20260099G' }))
    expect(res.status).toBe('error')
    expect(res.message).toContain('未找到')
  })

  it('keeps acceptance approval pending when RPC receipt is ambiguous', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/common/getdataList')) {
        if (bodyStr.includes('WFOINS')) return jsonResponse({ WFOINS: { Data: [{ ID: 'WFO_1', FINSIDNAME: 'P20260099G_测试', TASKIDNAME: '代理机构上传受理通知书', EDATE: null }] } })
        if (bodyStr.includes('TSACTION')) return jsonResponse({ TSACTION: { Data: [{ ID: 'ACT_ACC', ACTIONNAME: '专利申请受理通知书' }] } })
      }
      if (url.endsWith('/Common/invoke')) {
        if (bodyStr.includes('000005K17DGJR0000A00')) return jsonResponse({ formId: 'F1', dataId: 'D1', wfFInsId: 'WF1', currentTaskId: 'T1', currentTask: { NAME: '代理机构上传受理通知书' }, currentCmds: [{ ID: 'CMD1', CMDTYPE: '2', CMDDIS: '提交' }] })
        if (bodyStr.includes('000005OMRX5WV0000A00')) return jsonResponse({ data: { Data: [{ ID: 'D1', State: 2 }] } })
        if (bodyStr.includes('000005PL6C70I0000A00')) return attachedNotice('ACT_ACC')
        if (bodyStr.includes('000005OWWN1ID0000A00')) return jsonResponse(null)
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) return jsonResponse({ success: true })
      throw new Error(`Unexpected fetch: ${url}`)
    })
    const res = await execute360TaskInTab(baseReq({ branch: 'acceptance', managerNo: 'P20260099G', isDesignCase: true, abstractText: '说明', dryRun: false }))
    expect(res.status).toBe('error')
    expect(res.message).toMatch(/回执|确认|pending/i)
  })

  it('rejects 0-byte or empty pdfBase64 before calling uploadHandler', async () => {
    let uploadCalled = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/uploadHandler.ashx?flag=file')) {
        uploadCalled = true
        return jsonResponse({ success: true })
      }
      if (url.endsWith('/common/getdataList')) {
        if (bodyStr.includes('PMPATENTMAIN')) {
          return jsonResponse({
            PMPATENTMAIN: {
              Data: [{ ID: 'CASE1', MANAGERNO: 'P20210378', APPTYPE: '1', COUNTRYCODE: 'CN', STATUSCODENAME: '二通答复' }],
            },
          })
        }
        if (bodyStr.includes('TSACTIONLIMIT')) {
          return jsonResponse({
            TSACTIONLIMIT: { Data: [{ ID: 'LIM_STD', WORKCLASS: '第三次审查', ISCOMPUTELIMIT: 1, ACTIONMONTHS: 2 }] },
          })
        }
        if (bodyStr.includes('TSACTION')) {
          return jsonResponse({
            TSACTION: { Data: [{ ID: 'ACT_OA3', ACTIONNAME: '第三次审查意见通知书' }] },
          })
        }
      }
      if (url.endsWith('/Common/invoke')) {
        if (bodyStr.includes('000018IKTOMGI0000A02')) return jsonResponse({ Data: [{}] })
        if (bodyStr.includes('000005LUUO5NH0000A00')) return jsonResponse('ACT_NEW_1')
        if (bodyStr.includes('000005OMRX5WV0000A00')) return jsonResponse({ data: { Data: [{ State: 1, ID: 'ACT_NEW_1' }] } })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await execute360TaskInTab(baseReq({ pdfBase64: '', dryRun: false }))
    expect(res.status).toBe('error')
    expect(res.message).toContain('0 字节')
    expect(uploadCalled).toBe(false)
  })

  it('sends complete FineUploader metadata and intercepts save when >=1KB upload records FILESIZE=0', async () => {
    let capturedForm: FormData | null = null
    const largeBytes = new Uint8Array(1536).fill(0x41)
    let binary = ''
    for (let i = 0; i < largeBytes.length; i += 1) binary += String.fromCharCode(largeBytes[i])
    const largeBase64 = btoa(binary)

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlText(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/common/getdataList')) {
        if (bodyStr.includes('PMPATENTMAIN')) {
          return jsonResponse({
            PMPATENTMAIN: {
              Data: [{ ID: 'CASE1', MANAGERNO: 'P20210378', APPTYPE: '1', COUNTRYCODE: 'CN', STATUSCODENAME: '二通答复' }],
            },
          })
        }
        if (bodyStr.includes('TSACTIONLIMIT')) {
          return jsonResponse({
            TSACTIONLIMIT: { Data: [{ ID: 'LIM_STD', WORKCLASS: '第三次审查', ISCOMPUTELIMIT: 1, ACTIONMONTHS: 2 }] },
          })
        }
        if (bodyStr.includes('TSACTION')) {
          return jsonResponse({
            TSACTION: { Data: [{ ID: 'ACT_OA3', ACTIONNAME: '第三次审查意见通知书' }] },
          })
        }
      }
      if (url.endsWith('/Common/invoke')) {
        if (bodyStr.includes('000018IKTOMGI0000A02')) return jsonResponse({ Data: [{}] })
        if (bodyStr.includes('000005LUUO5NH0000A00')) return jsonResponse('ACT_NEW_1')
        if (bodyStr.includes('000005OMRX5WV0000A00')) return jsonResponse({ data: { Data: [{ State: 1, ID: 'ACT_NEW_1' }] } })
        if (bodyStr.includes('000005PL6C70I0000A00')) {
          return jsonResponse({
            Count: 1,
            Data: [{ ID: 'ATT1', FILENAME: 'test.pdf', ACTIONNAME: '第三次审查意见通知书', FILESIZE: 0 }],
          })
        }
      }
      if (url.endsWith('/uploadHandler.ashx?flag=file')) {
        capturedForm = init?.body as FormData
        return jsonResponse({ success: true })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await execute360TaskInTab(baseReq({ pdfBase64: largeBase64, dryRun: false }))
    expect(capturedForm).not.toBeNull()
    expect(capturedForm!.get('qqtotalfilesize')).toBe('1536')
    expect(capturedForm!.get('qqfilename')).toBe('test.pdf')
    expect(typeof capturedForm!.get('qquuid')).toBe('string')
    for (const key of ['BIZTYPE', 'MAINID', 'ACTIONID', 'FINSID', 'TASKID', 'WFOINSID', 'PID', 'SELECTFIRST', 'fType', 'fPID', 'fRemark']) {
      expect(capturedForm!.has(key)).toBe(true)
    }
    expect(res.status).toBe('error')
    expect(res.message).toContain('0 KB')
  })

  it('replays settled general notice writes safely after readback confirms empty fields/missing attachment', async () => {
    const setupGeneralFetch = (opts: { openNo: string | null; openDate: string | null; attached: boolean }) => {
      let saveCalls = 0
      let uploadCalls = 0
      let uploaded = opts.attached
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = urlText(input)
        const bodyStr = typeof init?.body === 'string' ? init.body : ''
        if (url.endsWith('/common/getdataList')) {
          if (bodyStr.includes('PMPATENTMAIN')) {
            return jsonResponse({ PMPATENTMAIN: { Data: [{ ID: 'CASE_P', MANAGERNO: 'P20260294', APPTYPE: '1', COUNTRYCODE: 'CN', STATUSCODENAME: '实审请求' }] } })
          }
          if (bodyStr.includes('TSACTION')) {
            return jsonResponse({ TSACTION: { Data: [{ ID: 'ACT_PUB', ACTIONNAME: '发明专利申请公布通知书' }] } })
          }
        }
        if (url.endsWith('/Common/invoke')) {
          if (bodyStr.includes('000005PZ6CZG50000A00')) return jsonResponse({ isTrigger: true, triggerList: '1,TRG_PUB' })
          if (bodyStr.includes('000005PZG55D30000A01')) {
            return jsonResponse({ Data: [{ ID: 'CASE_P', OPENNO: opts.openNo, OPENDATE: opts.openDate }] })
          }
          if (bodyStr.includes('00001G74242DK0000A00')) return jsonResponse('')
          if (bodyStr.includes('000005PL6C70I0000A00')) {
            return uploaded
              ? attachedNotice('ACT_PUB', 'pub.pdf')
              : jsonResponse({ Count: 0, Total: 0, Data: [] })
          }
        }
        if (url.endsWith('/Common/SaveData')) {
          saveCalls += 1
          return jsonResponse(['CASE_P'])
        }
        if (url.endsWith('/uploadHandler.ashx?flag=file')) {
          uploadCalls += 1
          uploaded = true
          return jsonResponse({ success: true })
        }
        throw new Error(`Unexpected fetch: ${url}`)
      })
      return { getSaveCalls: () => saveCalls, getUploadCalls: () => uploadCalls }
    }

    const req = baseReq({
      branch: 'general',
      managerNo: 'P20260294',
      targetNoticeType: '发明专利申请公布通知书',
      pdfFileName: 'pub.pdf',
      fieldValues: { OPENNO: 'CN123456A', OPENDATE: '2026-12-10' },
      dryRun: false,
    })

    // Unsettled: must NOT replay
    const unsettled = setupGeneralFetch({ openNo: null, openDate: null, attached: false })
    const resUnsettled = await execute360TaskInTab(req, undefined, { resume: 'fields', settled: false, beforeWrite: async () => {} })
    expect(resUnsettled.status).toBe('error')
    expect(resUnsettled.message).toContain('IPMS 采集字段暂未读到本次保存结果')
    expect(unsettled.getSaveCalls()).toBe(0)
    expect(unsettled.getUploadCalls()).toBe(0)

    // Settled with empty fields & missing attachment: safe replay of both
    const settledBoth = setupGeneralFetch({ openNo: null, openDate: null, attached: false })
    const resBoth = await execute360TaskInTab(req, undefined, { resume: 'fields', settled: true, beforeWrite: async () => {} })
    expect(resBoth.status).toBe('success')
    expect(settledBoth.getSaveCalls()).toBe(1)
    expect(settledBoth.getUploadCalls()).toBe(1)

    // Settled during upload phase when fields already saved: skip SaveData, only upload
    const settledUpload = setupGeneralFetch({ openNo: 'CN123456A', openDate: '2026-12-10', attached: false })
    const resUpload = await execute360TaskInTab(req, undefined, { resume: 'upload', settled: true, beforeWrite: async () => {} })
    expect(resUpload.status).toBe('success')
    expect(settledUpload.getSaveCalls()).toBe(0)
    expect(settledUpload.getUploadCalls()).toBe(1)

    // Settled with conflicting non-empty field value: fail closed without overwriting
    const settledConflict = setupGeneralFetch({ openNo: 'CN999999A', openDate: null, attached: false })
    const resConflict = await execute360TaskInTab(req, undefined, { resume: 'fields', settled: true, beforeWrite: async () => {} })
    expect(resConflict.status).toBe('error')
    expect(resConflict.message).toContain('已有不同值')
    expect(settledConflict.getSaveCalls()).toBe(0)
    expect(settledConflict.getUploadCalls()).toBe(0)
  })

})
