import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  classifyCnipaError,
  inferPatentTypeFromAppNo,
  parseBatchPayableResponse,
  parseCpqueryFeeDetailResponse,
  parseFeeReductionFilingResponse,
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

  it('parses cpquery /api/view/gn/sqxx basic info and infers patent type', () => {
    expect(inferPatentTypeFromAppNo('2024200107046')).toBe('实用新型')
    expect(inferPatentTypeFromAppNo('2019100111543')).toBe('发明专利')
    expect(inferPatentTypeFromAppNo('202130814324X')).toBe('外观设计')

    const res = parseCpqueryFeeDetailResponse({
      applicationNumber: '2024200107046',
      httpStatus: 200,
      body: {
        code: 200,
        msg: '成功',
        data: { yijiaofei: { svYijfList: [] }, yingjiaofei: { svYingjfList: [] }, zhinajin: null },
      },
      basicBody: {
        code: 200,
        msg: '成功',
        data: {
          zhuluxmxx: {
            zhuluxmxx: {
              zhuanlimc: '一种集装箱的底板结构',
              zhuanlisqh: '2024200107046',
              shenqingr: '2024-01-03',
              anjianywzt: '专利权维持',
              falvzt: '专利权有效',
            },
          },
          shenqingren: {
            shenqingrenList: [{ shenqingrxm: '深圳市科陆电子科技股份有限公司' }],
          },
        },
      },
    })
    expect(res.basicInfo).toEqual({
      applicationDate: '2024-01-03',
      patentTitle: '一种集装箱的底板结构',
      applicant: '深圳市科陆电子科技股份有限公司',
      patentType: '实用新型',
      officialCaseStatus: '专利权维持',
      legalStatusText: '专利权有效',
    })
  })

  it('parses /zlswfw/fjba/fjbagzcx/list fee-reduction filing records and error states', () => {
    const res = parseFeeReductionFilingResponse({
      filerName: '北京璟石知识产权管理有限公司',
      idNumber: '911101053182906931',
      httpStatus: 200,
      body: {
        code: 200,
        message: '请求成功',
        result: {
          total: 2,
          records: [
            {
              beianlx_: '新备案',
              beianrlx_: '企业',
              beianrmc: '北京璟石知识产权管理有限公司',
              zhengjianhm: '911101053182906931',
              zhengjianlx_: '统一社会信用代码',
              beianrq: '2026-10-13',
              beiannd: '2026',
              beianyxr: '20261231',
              beianzt_: '备案通过',
              beianzt: 1,
            },
            {
              beianlx_: '新备案',
              beianrlx_: '企业',
              beianrmc: '北京璟石知识产权管理有限公司',
              zhengjianhm: '911101053182906931',
              zhengjianlx_: '统一社会信用代码',
              beianrq: '2023-08-04',
              beiannd: '2023',
              beianyxr: '',
              beianzt_: '备案不通过',
              beianzt: 2,
            },
          ],
        },
      },
    })
    expect(res.outcome).toBe('has_records')
    expect(res.records).toHaveLength(2)
    expect(res.records[0].filingDate).toBe('2026-10-13')
    expect(res.records[0].filingYear).toBe('2026')
    expect(res.records[0].validUntil).toBe('20261231')
    expect(res.records[0].filingStatus).toBe('备案通过')

    const authErr = parseFeeReductionFilingResponse({
      filerName: 'A',
      idNumber: '911101053182906931',
      httpStatus: 401,
      body: null,
    })
    expect(authErr.outcome).toBe('auth_required')

    const rateErr = parseFeeReductionFilingResponse({
      filerName: 'A',
      idNumber: '911101053182906931',
      httpStatus: 429,
      body: null,
    })
    expect(rateErr.outcome).toBe('rate_limited')
  })

  it('parses cpquery zhinajin.svZnjList 5-tier live surcharge schedules accurately', () => {
    const res1 = parseCpqueryFeeDetailResponse({
      applicationNumber: '2020227705350',
      httpStatus: 200,
      body: {
        code: 200,
        msg: '成功',
        data: {
          yijiaofei: { svYijfList: [], isShow: false },
          yingjiaofei: {
            svYingjfList: [
              { yingjiaoje: '1200', yingjiaoffyzlmc: '实用新型专利第7年年费', jiaofeijzr: '2027-05-25', yingjiaoffyzt: '未缴' },
            ],
            isShow: true,
          },
          zhinajin: {
            svZnjList: [
              { zhinajdqnfje: '1200', zhinajyjznje: '60', zhinajjfsj: '2026年12月26日到2027年01月25日', zhinajzj: '1260' },
              { zhinajdqnfje: '1200', zhinajyjznje: '120', zhinajjfsj: '2027年01月26日到2027年02月25日', zhinajzj: '1320' },
              { zhinajdqnfje: '1200', zhinajyjznje: '180', zhinajjfsj: '2027年02月26日到2027年03月25日', zhinajzj: '1380' },
              { zhinajdqnfje: '1200', zhinajyjznje: '240', zhinajjfsj: '2027年03月26日到2027年04月26日', zhinajzj: '1440' },
              { zhinajdqnfje: '1200', zhinajyjznje: '300', zhinajjfsj: '2027年04月27日到2027年05月25日', zhinajzj: '1500' },
            ],
            isShow: true,
          },
        },
      },
    })
    expect(res1.surchargeSchedule).toHaveLength(5)
    expect(res1.surchargeSchedule?.[0]).toEqual({
      periodText: '2026年12月26日到2027年01月25日',
      startDate: '2026-12-26',
      endDate: '2027-01-25',
      annualFeeAmount: '1200',
      surchargeAmount: '60',
      totalAmount: '1260',
    })
    expect(res1.surchargeSchedule?.[4].endDate).toBe('2027-05-25')
    const surFees1 = res1.fees.filter(f => f.isSurcharge)
    expect(surFees1).toHaveLength(5)
    expect(surFees1[0].feeTypeRaw).toBe('年费滞纳金（2026年12月26日到2027年01月25日）')
    expect(surFees1[0].payableAmount).toBe('60')
    expect(surFees1[0].dueDate).toBe('2027-01-25')
    expect(surFees1[0].remark).toBe('总计：1260')

    const res2 = parseCpqueryFeeDetailResponse({
      applicationNumber: '2023231913932',
      httpStatus: 200,
      body: {
        code: 200,
        msg: '成功',
        data: {
          yijiaofei: { svYijfList: [], isShow: false },
          yingjiaofei: {
            svYingjfList: [
              { yingjiaoje: '135', yingjiaoffyzlmc: '实用新型专利第4年年费', jiaofeijzr: '2027-05-24', yingjiaoffyzt: '未缴' },
            ],
            isShow: true,
          },
          zhinajin: {
            svZnjList: [
              { zhinajdqnfje: '135', zhinajyjznje: '45', zhinajjfsj: '2026年12月25日到2027年01月25日', zhinajzj: '180' },
              { zhinajdqnfje: '135', zhinajyjznje: '90', zhinajjfsj: '2027年01月26日到2027年02月24日', zhinajzj: '225' },
              { zhinajdqnfje: '135', zhinajyjznje: '135', zhinajjfsj: '2027年02月25日到2027年03月24日', zhinajzj: '270' },
              { zhinajdqnfje: '135', zhinajyjznje: '180', zhinajjfsj: '2027年03月25日到2027年04月26日', zhinajzj: '315' },
              { zhinajdqnfje: '135', zhinajyjznje: '225', zhinajjfsj: '2027年04月27日到2027年05月24日', zhinajzj: '360' },
            ],
            isShow: true,
          },
        },
      },
    })
    expect(res2.surchargeSchedule).toHaveLength(5)
    expect(res2.surchargeSchedule?.[0].annualFeeAmount).toBe('135')
    expect(res2.surchargeSchedule?.[0].surchargeAmount).toBe('45')
    expect(res2.surchargeSchedule?.[0].totalAmount).toBe('180')
  })
})
