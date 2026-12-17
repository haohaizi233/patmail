import { describe, expect, it, vi } from 'vitest'
import { createGeelyBusinessActions, runGeelyExecuteFilingSyncPageWorld, type GeelyBusinessHost } from '../../../src/background/geely-business-page-world'
import type { GeelyFilingSyncPayload } from '../../../src/shared/geely-proposal-channel'

function createMockHost(executeScriptImpl: GeelyBusinessHost['executeScript']): GeelyBusinessHost {
  return {
    getConnectionContext: vi.fn().mockResolvedValue({
      sessionStatus: 'authenticated',
      easyTabId: 101,
      easyOrigin: 'http://183.36.43.66:88',
      operatorId: 'tester',
    }),
    allowsEasyOrigin: () => true,
    isWriteSwitchOpen: () => false,
    executeScript: executeScriptImpl,
    journal: vi.fn().mockResolvedValue({ ok: true, payload: [] }),
  }
}

describe('createGeelyBusinessActions inspect fault tolerance', () => {
  it('retries inspectFilingCase when executeScript throws transiently and succeeds on 2nd attempt', async () => {
    const executeScript = vi
      .fn<GeelyBusinessHost['executeScript']>()
      .mockRejectedValueOnce(new Error('Frame with ID 0 was removed'))
      .mockResolvedValueOnce([
        {
          result: {
            ok: true,
            snapshot: {
              caseId: 'c1',
              caseVolume: 'PA26001CND',
              customerVolume: 'JL263922',
              caseName: '测试专利',
              caseStatus: '新申请',
              isEssenceExam: true,
              isAheadPub: true,
              isConfidentialRequest: false,
              isSpeedChecked: false,
              isRequestDas: false,
              hearingTheCase: false,
              isFastServicesCase: false,
              isFeeReduce: false,
              feeReduceStage: '',
              feeReduceGrade: '',
              isExamineDelay: false,
              examineDelay: '',
              applicants: [],
              inventors: [],
              customerApplicants: [],
            },
          },
        },
      ])

    const actions = createGeelyBusinessActions(createMockHost(executeScript))
    const res = await actions.inspectFilingCase('JL263922')

    expect(executeScript).toHaveBeenCalledTimes(2)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.snapshot.customerVolume).toBe('JL263922')
    }
  })

  it('returns structured { ok: false, error } without throwing when inspectFilingCase fails twice', async () => {
    const executeScript = vi
      .fn<GeelyBusinessHost['executeScript']>()
      .mockRejectedValue(new Error('Cannot access contents of the page'))

    const actions = createGeelyBusinessActions(createMockHost(executeScript))
    const res = await actions.inspectFilingCase('JL263922')

    expect(executeScript).toHaveBeenCalledTimes(2)
    expect(res).toEqual({
      ok: false,
      error: 'Cannot access contents of the page',
    })
  })

  it('retries inspectGrantCase when executeScript returns empty result first and succeeds on 2nd attempt', async () => {
    const executeScript = vi
      .fn<GeelyBusinessHost['executeScript']>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          result: {
            ok: true,
            snapshot: {
              caseId: 'c2',
              caseVolume: 'PA26002CND',
              customerVolume: 'JL266873',
              caseName: '办登测试',
              appNo: '202610000001.1',
              caseStatus: '授权办登',
              countryName: '中国',
              isFeeReduce: false,
              feeReduceGrade: '',
              procs: [],
            },
          },
        },
      ])

    const actions = createGeelyBusinessActions(createMockHost(executeScript))
    const res = await actions.inspectGrantCase('JL266873')

    expect(executeScript).toHaveBeenCalledTimes(2)
    expect(res.ok).toBe(true)
  })
})
const exactPayload: GeelyFilingSyncPayload = {
  caseNumber: 'JL123456', caseId: 'case-1', caseVolume: 'PA01', customerId: 'customer-1',
  basicFields: {}, advanceFields: {}, applicantsToAdd: [], inventorsToAdd: [],
  exactApplicants: ['甲公司'],
  exactInventors: [{ name: '甲', idNumber: 'TEST-1', country: '中国', idType: '身份证' }],
  approvedApplicantRemovals: ['a-old'], approvedInventorRemovals: ['i-old'],
}

it('makes no writes when an old diff proposes replacing a bilingual inventor with the same passport', async () => {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const call = new URLSearchParams(typeof init.body === 'string' ? init.body : '').get('Call') ?? ''
    calls.push(call)
    if (call !== 'GetCaseInventor') throw new Error('unexpected write or lookup')
    return Response.json({ ClientInfo: { Status: true }, TableRows: [
      { inventor_id: 'i1', inventor_name_cn: '陈某', inventor_name_en: 'ALEX CHEN', id_number: 'TEST-PASS' },
    ] })
  }))
  try {
    const desired = { name: 'Alex Chen', idNumber: 'TEST-PASS', country: '美国', idType: '护照' }
    const result = await runGeelyExecuteFilingSyncPageWorld({
      ...exactPayload, exactApplicants: undefined, exactInventors: [desired],
      inventorsToAdd: [desired], approvedInventorRemovals: ['i1'],
    })
    expect(result).toMatchObject({ ok: true, verifiedByReadback: true, writeStarted: false })
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every(call => call === 'GetCaseInventor')).toBe(true)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('reopens the same durable mail intent after losing the browser execution reply', async () => {
  let revision = 0
  let saved: unknown
  let liveApplicants = [{ applicantId: 'old', name: '旧公司' }, { applicantId: 'a1', name: '甲公司' }]
  let writeCount = 0
  const host = createMockHost(async ({ func }) => {
    if (func === runGeelyExecuteFilingSyncPageWorld) {
      writeCount += 1
      liveApplicants = [{ applicantId: 'a1', name: '甲公司' }]
      throw new Error('frame disconnected')
    }
    return [{ result: {
      ok: true, snapshot: { caseId: exactPayload.caseId, applicants: liveApplicants,
        applicantRosterComplete: true, inventors: [], flags: {} },
    } }]
  })
  host.isWriteSwitchOpen = () => true
  const scopes = new Set<string>()
  host.journal = async req => {
    if (req.scope) scopes.add(req.scope)
    if (req.op === 'put') {
      expect(req.expectedRevision).toBe(revision)
      revision += 1
      saved = req.payload
    }
    return { payload: saved, revision }
  }
  const payload = { ...exactPayload, exactInventors: undefined, filingMailId: 'latest-mail-1' }
  expect(await createGeelyBusinessActions(host).executeFilingSync(payload)).toMatchObject({
    ok: false, receipt: { status: 'pending_verification', writeStarted: true },
  })
  expect(await createGeelyBusinessActions(host).executeFilingSync({ ...payload, approvedApplicantRemovals: [] })).toMatchObject({
    ok: true, receipt: { status: 'synced', verifiedByReadback: true },
  })
  expect(writeCount).toBe(1)
  expect(scopes.size).toBe(1)
  expect(saved).toMatchObject({ state: 'completed' })
})

it('unlinks only approved case associations, and a lost reply is recovered by reading current rows', async () => {
  let applicants = [
    { applicant_id: 'a-ok', applicant_name_cn: '甲公司', flag: 'true' },
    { applicant_id: 'a-old', applicant_name_cn: '旧公司', flag: 'false' },
  ]
  let inventors = [
    { inventor_id: 'i-ok', inventor_name_cn: '甲', id_number: 'TEST-1' },
    { inventor_id: 'i-old', inventor_name_cn: '旧人', id_number: 'TEST-2' },
  ]
  const calls: Array<[string, URLSearchParams]> = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const form = new URLSearchParams(typeof init.body === 'string' ? init.body : '')
    calls.push([url, form])
    switch (form.get('Call')) {
      case 'GetApplicantList': return Response.json({ ClientInfo: { Status: true }, TableRows: applicants })
      case 'GetCaseInventor': return Response.json({ ClientInfo: { Status: true }, TableRows: inventors })
      case 'DelApplicant':
        applicants = applicants.filter(row => row.applicant_id !== form.get('applicant_id'))
        throw new Error('lost deletion reply')
      case 'DelCaseInventor':
        inventors = inventors.filter(row => row.inventor_id !== form.get('inventor_id'))
        return Response.json({ ClientInfo: { Status: true, Result: true } })
      default: throw new Error('unexpected operation')
    }
  }))
  try {
    const first = await runGeelyExecuteFilingSyncPageWorld(exactPayload)
    expect(first.ok && first.verifiedByReadback).toBe(true)
    expect(await runGeelyExecuteFilingSyncPageWorld(exactPayload)).toMatchObject({ ok: true, writeStarted: false })
    expect(calls.filter(([, form]) => form.get('Call')?.startsWith('Del')).map(([url, form]) => [url, Object.fromEntries(form)])).toEqual([
      ['/AjaxServers/CaseInfo.ashx', { Call: 'DelApplicant', applicant_id: 'a-old', objid: 'case-1', flag: 'false', log_pagename: 'CaseManage.aspx' }],
      ['/AjaxServers/PatentAction.ashx', { Call: 'DelCaseInventor', inventor_id: 'i-old', apply_id: 'case-1', log_pagename: 'CaseManage.aspx' }],
    ])
  } finally {
    vi.unstubAllGlobals()
  }
})

it('stops on a newly added case association and resumes a separately confirmed sort from current order', async () => {
  let applicants = [
    { applicant_id: 'a2', applicant_name_cn: '乙公司', flag: 'true' },
    { applicant_id: 'a1', applicant_name_cn: '甲公司', flag: 'true' },
    { applicant_id: 'external', applicant_name_cn: '外部新增', flag: 'true' },
  ]
  let sorts = 0
  let deletes = 0
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const form = new URLSearchParams(typeof init.body === 'string' ? init.body : '')
    if (form.get('Call') === 'GetApplicantList') return Response.json({ ClientInfo: { Status: true }, TableRows: applicants })
    if (form.get('Call') === 'DelApplicant') {
      deletes += 1
      return Response.json({ ClientInfo: { Status: false } })
    }
    if (form.get('Call') !== 'ApplicantSort' || form.get('applicant_id') !== 'a1' || form.get('Sort') !== 'UP') {
      throw new Error('unexpected write')
    }
    sorts += 1
    applicants = [applicants[1], applicants[0]]
    throw new Error('lost sort reply')
  }))
  try {
    const payload = { ...exactPayload, exactApplicants: ['甲公司', '乙公司'], exactInventors: undefined }
    expect(await runGeelyExecuteFilingSyncPageWorld(payload)).toMatchObject({ ok: false, writeStarted: false })
    expect(sorts + deletes).toBe(0)
    applicants = applicants.slice(0, 2)
    expect(await runGeelyExecuteFilingSyncPageWorld(payload)).toMatchObject({ ok: true, verifiedByReadback: true })
    expect(await runGeelyExecuteFilingSyncPageWorld(payload)).toMatchObject({ ok: true, writeStarted: false })
    expect(sorts).toBe(1)
    expect(deletes).toBe(0)
  } finally {
    vi.unstubAllGlobals()
  }
})
