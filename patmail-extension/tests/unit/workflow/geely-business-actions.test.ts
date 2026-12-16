import { describe, expect, it, vi } from 'vitest'
import { createGeelyBusinessActions, type GeelyBusinessHost } from '../../../src/background/geely-business-page-world'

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
