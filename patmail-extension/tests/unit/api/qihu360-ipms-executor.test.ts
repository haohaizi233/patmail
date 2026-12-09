import { afterEach, describe, expect, it, vi } from 'vitest'
import { execute360TaskInTab, type Qihu360ExecRequest } from '../../../src/api/qihu360-ipms-executor'

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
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
})
