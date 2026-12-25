import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  classifyCnipaError,
  parseBatchPayableResponse,
  parseCpqueryFeeDetailResponse,
} from '../../src/cnipa/parsers'
import { CNIPA_CAPABILITIES, CNIPA_READONLY_OPERATION_WHITELIST } from '../../src/cnipa/types'

function loadFixture(name: string): unknown {
  const path = resolve(__dirname, '../../../API/external-platforms/CNIPA/fixtures', name)
  return JSON.parse(readFileSync(path, 'utf8'))
}

describe('CNIPA contract tests (sanitized live fixtures)', () => {
  it('exposes only read-only whitelist operations and verified capabilities', () => {
    expect(CNIPA_READONLY_OPERATION_WHITELIST.has('query_batch_payable_fees')).toBe(true)
    expect(CNIPA_READONLY_OPERATION_WHITELIST.has('query_cpquery_fee_detail')).toBe(true)
    expect(CNIPA_CAPABILITIES.queryBatchPayableFees).toBe('AVAILABLE')
    expect(CNIPA_CAPABILITIES.queryHistoricalFees).toBe('AVAILABLE')
    expect(CNIPA_CAPABILITIES.queryLegalStatus).toBe('UNKNOWN')
  })

  it('parses batch empty fixture as no_payable_record (never PAID) and matches by shenqingh out of order', () => {
    const body = loadFixture('fee-batch-empty.json')
    const res = parseBatchPayableResponse({
      requestedApplicationNumbers: ['2099100000018', '2099100000003'],
      httpStatus: 200,
      body,
    })
    expect(res.ok).toBe(true)
    expect(res.missingApplicationNumbers).toEqual([])
    expect(res.outcomes).toHaveLength(2)
    expect(res.outcomes[0].applicationNumber).toBe('2099100000018')
    expect(res.outcomes[0].outcome).toBe('no_payable_record')
    expect(res.outcomes[1].applicationNumber).toBe('2099100000003')
    expect(res.outcomes[1].outcome).toBe('no_payable_record')
  })

  it('parses single no-payable HTTP 400 fixture as business empty result', () => {
    const body = loadFixture('fee-single-no-payable.json')
    const res = parseBatchPayableResponse({
      requestedApplicationNumbers: ['2099100000003'],
      httpStatus: 400,
      body,
    })
    expect(res.ok).toBe(true)
    expect(res.code).toBe('NO_PAYABLE_RECORD')
    expect(res.outcomes[0].outcome).toBe('no_payable_record')
  })

  it('parses HTTP 401 unauthenticated fixture as manual_intervention AUTH_REQUIRED', () => {
    const body = loadFixture('fee-unauthenticated.json')
    const res = parseBatchPayableResponse({
      requestedApplicationNumbers: ['2099100000003'],
      httpStatus: 401,
      body,
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('AUTH_REQUIRED')
    expect(res.errorClass).toBe('manual_intervention')
    expect(res.outcomes[0].outcome).toBe('auth_required')
  })

  it('parses business code 939016 fixture as non_retryable invalid number', () => {
    const body = loadFixture('fee-invalid-business-type.json')
    const res = parseBatchPayableResponse({
      requestedApplicationNumbers: ['0000000000000'],
      httpStatus: 400,
      body,
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('INVALID_APPLICATION_NUMBER')
    expect(res.errorClass).toBe('non_retryable')
    expect(res.outcomes[0].outcome).toBe('invalid_number')
  })

  it('does not treat HTTP 200 with code 999998 as success', () => {
    const body = loadFixture('cpquery-permission-denied.json')
    const res = parseBatchPayableResponse({
      requestedApplicationNumbers: ['2099100000003'],
      httpStatus: 200,
      body,
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('PERMISSION_DENIED')
    expect(res.errorClass).toBe('manual_intervention')
    expect(res.outcomes[0].outcome).toBe('permission_denied')
  })

  it('handles HTTP 429, non-JSON, schema changes, and payable feeList rows', () => {
    expect(classifyCnipaError(429, null, 'Too Many Requests').code).toBe('RATE_LIMITED')

    const nonJson = parseBatchPayableResponse({
      requestedApplicationNumbers: ['2099100000003'],
      httpStatus: 200,
      body: '<html>error</html>',
    })
    expect(nonJson.ok).toBe(false)
    expect(nonJson.code).toBe('NON_JSON_RESPONSE')
    expect(nonJson.outcomes[0].outcome).toBe('parse_error')

    const mutated = parseBatchPayableResponse({
      requestedApplicationNumbers: ['2099100000003'],
      httpStatus: 200,
      body: { code: 200, result: { unexpected: true } },
    })
    expect(mutated.ok).toBe(false)
    expect(mutated.code).toBe('SCHEMA_CHANGED')

    const payable = parseBatchPayableResponse({
      requestedApplicationNumbers: ['2099100000003'],
      httpStatus: 200,
      body: {
        code: 200,
        message: '请求成功',
        result: {
          records: [
            {
              shenqingh: '2099100000003',
              feeList: [
                {
                  feiyongmc: '发明专利第3年年费',
                  feiyongdm: '100103',
                  yingjiaoje: '900.00',
                  bizhong: 1,
                  jiaofeiqxjmr: '2027-01-15',
                },
              ],
            },
          ],
          total: 1,
          size: 10,
          current: 1,
        },
      },
    })
    expect(payable.ok).toBe(true)
    expect(payable.outcomes[0].outcome).toBe('has_payable')
    expect(payable.outcomes[0].fees[0].payableAmount).toBe('900.00')
    expect(payable.outcomes[0].fees[0].currency).toBe('CNY')
  })

  it('parses the 9-patent live verified payable fixture accurately (18 annual fees)', () => {
    const body = loadFixture('fee-batch-payable-live.json')
    const appNos = [
      '2024200107046',
      '2023200320822',
      '2019100111543',
      '2024200727570',
      '2023100407267',
      '2024200746302',
      '2024200939786',
      '2024300430983',
      '2024300431007',
    ]
    const res = parseBatchPayableResponse({
      requestedApplicationNumbers: appNos,
      httpStatus: 200,
      body,
    })
    expect(res.ok).toBe(true)
    expect(res.total).toBe(9)
    expect(res.missingApplicationNumbers).toEqual([])
    expect(res.outcomes).toHaveLength(9)
    const totalFees = res.outcomes.reduce((sum, item) => sum + item.fees.length, 0)
    expect(totalFees).toBe(18)
    const invention9 = res.outcomes.find(item => item.applicationNumber === '2019100111543')
    expect(invention9?.outcome).toBe('has_payable')
    expect(invention9?.fees[0].feeTypeRaw).toBe('发明专利第9年年费')
    expect(invention9?.fees[0].payableAmount).toBe('300')
    expect(invention9?.fees[0].dueDate).toBe('2027-02-15')
  })

  it('parses cpquery /api/view/gn/fyxx distinguishing 费足 (PAID) from 未缴 (UNPAID) and merging paid history', () => {
    const body = loadFixture('cpquery-fyxx-live.json')
    const res = parseCpqueryFeeDetailResponse({
      applicationNumber: '2019100111543',
      httpStatus: 200,
      body,
    })
    expect(res.dataSource).toBe('cpquery')
    expect(res.outcome).toBe('has_payable')
    const year9 = res.fees.find(f => f.feeTypeRaw === '发明专利第9年年费')
    expect(year9?.paymentStatus).toBe('PAID')
    expect(year9?.paidAmount).toBe('300')
    expect(year9?.actualPaymentDate).toBe('2026-12-18')
    expect(year9?.receiptNumber).toBe('0000000001')
    expect(res.fees.filter(f => f.feeTypeRaw === '发明专利第9年年费')).toHaveLength(1)

    const year10 = res.fees.find(f => f.feeTypeRaw === '发明专利第10年年费')
    expect(year10?.paymentStatus).toBe('UNPAID')
    expect(year10?.payableAmount).toBe('600')
    expect(year10?.dueDate).toBe('2028-02-07')

    const year8 = res.fees.find(f => f.feeTypeRaw === '发明专利第8年年费')
    expect(year8?.paymentStatus).toBe('PAID')
    expect(year8?.payableAmount).toBeNull()
    expect(year8?.paidAmount).toBe('300')
  })

  it('classifies cpquery HTTP 400 empty body as rate_limited and empty valid response as no_payable_record', () => {
    const limited = parseCpqueryFeeDetailResponse({
      applicationNumber: '2024300431007',
      httpStatus: 400,
      body: null,
    })
    expect(limited.outcome).toBe('rate_limited')
    expect(limited.errorClass).toBe('retryable')

    const empty = parseCpqueryFeeDetailResponse({
      applicationNumber: '2099100000010',
      httpStatus: 200,
      body: {
        code: 200,
        msg: '成功',
        data: {
          yijiaofei: { svYijfList: [], isShow: false },
          yingjiaofei: null,
          zhinajin: null,
        },
      },
    })
    expect(empty.outcome).toBe('no_payable_record')
    expect(empty.fees).toHaveLength(0)
  })
})
