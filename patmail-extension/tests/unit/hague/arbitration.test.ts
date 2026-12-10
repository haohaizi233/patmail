import { expect, it } from 'vitest'
import { parseArbitrationJson, parseDecision } from '../../../src/hague/arbitration'
it('rejects unstructured decisions and forces creator address reuse', () => {
  expect(() => parseDecision('looks good')).toThrow()
  const d = parseDecision(JSON.stringify({ applicant: { name: 'A', address: 'Nanshan District', city: 'Shenzhen', region: 'Guangdong', postalCode: '518000', country: 'CN' }, creators: [{ givenName: 'Li', familyName: 'Wang', address: 'WRONG' }], parties: ['US'], publicationMonths: 6, priorities: [], warnings: [], evidence: ['申请人地址：原文'] }))
  expect(d.creators[0].address).toEqual(d.applicant)
})
it('does not accept an incomplete applicant or invalid designated parties', () => {
  expect(() => parseDecision('{}')).toThrow()
  expect(() => parseDecision(JSON.stringify({ applicant: {}, creators: [], parties: ['whatever'] }))).toThrow()
})
it('normalizes common nullable and alternate-name model fields before source validation', () => {
  const result = parseDecision(JSON.stringify({ applicant: { name: 'Example Ltd.', address: null, city: 'Shenzhen', region: 'Guangdong', postal_code: '518000', country: 'CN' }, creators: [{ given_name: 'Lisi', family_name: 'CHEN' }], parties: ['EM'], publicationMonths: '6', priorities: null, warnings: null, evidence: { applicant: '接口英文原文' } }))
  expect(result.publicationMonths).toBe(6)
  expect(result.applicant.postalCode).toBe('518000')
  expect(result.creators[0].familyName).toBe('CHEN')
  expect(result.evidence).toContain('applicant：接口英文原文')
})

it('repairs common LLM JSON formatting defects in arbitration replies', () => {
  // 1. Explanatory prose + fenced JSON + trailing commas
  const fenced = `以下是仲裁结果：\n\`\`\`json\n{"results":[{"caseVolume":"H1","decision":{"parties":["US"],},}],}\n\`\`\`\n请核对。`
  expect(parseArbitrationJson(fenced)).toEqual({ results: [{ caseVolume: 'H1', decision: { parties: ['US'] } }] })

  // 2. Unescaped inner double quotes inside array string elements
  const unescaped = '{"results":[{"caseVolume":"H2","warnings":["原文写了"立即公开"，请核对"]}]}'
  expect(parseArbitrationJson(unescaped)).toEqual({
    results: [{ caseVolume: 'H2', warnings: ['原文写了"立即公开"，请核对'] }],
  })

  // 3. Missing comma between multiline array elements + raw newline in string
  const missingComma = `{
    "warnings": [
      "第一行\n换行"
      "第二行"
    ]
  }`
  expect(parseArbitrationJson(missingComma)).toEqual({
    warnings: ['第一行\n换行', '第二行'],
  })

  // 4. Truly unstructured text still throws
  expect(() => parseArbitrationJson('不是 JSON 内容')).toThrow()
})

it('preserves punctuation inside strings when removing trailing commas', () => {
  expect(parseArbitrationJson('{"warnings":["原文片段 [, ] 和 {, }",],}')).toEqual({
    warnings: ['原文片段 [, ] 和 {, }'],
  })
})
