import { describe, expect, it } from 'vitest'
import type { BasicDataSnapshot, FileTypeTreeSnapshot } from '../../src/api/dictionaries/types'
import { readXlsxRows } from '../../src/customer/xlsx-table'
import {
  GEELY_DISCLOSURE_HEADERS,
  buildGeelyCaseRemark,
  buildGeelyDisclosureRows,
  buildGeelyDisclosureUploadPayload,
  buildGeelyWorkbookSheets,
  computeGeelyDueDate,
  parseGeelyCaseNumbers,
  parseGeelyMailBatch,
  resolveGeelyAgentName,
  resolveGeelyDictionaryIds,
  resolveGeelyProcMode,
  toGeelySubmitPayload,
} from '../../src/workflow/geely-proposal'
import { encodeExmailGbkParam } from '../../src/background/geely-proposal-page-world'

describe('geely-proposal parsing & derivation', () => {
  it('parses multiple Geely entrustment mails and flags suffixed case numbers as skipped', () => {
    const raw = [
      '主题：JL264960_代理机构确认收到委托',
      '专利名称：一种新能源电池热管理系统',
      '专利类型：发明',
      '专利工程师：张三(13800138000 / zhangsan@geely.com)',
      '技术联系人：李四(13900139000 / lisi@geely.com)',
      '发明人：王五，赵六、孙七',
      '申请人：浙江吉利控股集团有限公司',
      '要求递交期限：2026-12-20',
      '委案要求：需先做案前检索',
      '代理人：周八(主)',
      '是否加急：是',
      '---',
      '主题：JL264961A_代理机构确认收到委托',
      '专利名称：衍生分案测试',
      '专利类型：外观设计',
      '专利工程师：张三(13800138000 / zhangsan@geely.com)',
      '技术联系人：钱九(qianjiu@geely.com)',
      '发明人：孙八',
      '要求递交期限：无',
      '委案要求：无',
      '代理人：无',
      '是否加急：无'
    ].join('\n')

    const items = parseGeelyMailBatch(raw, new Date(2026, 11, 8)) // 2026-12-08 (Tue)
    expect(items).toHaveLength(2)

    expect(items[0]).toMatchObject({
      caseNumber: 'JL264960',
      patentName: '一种新能源电池热管理系统',
      patentType: '发明',
      skip: false,
      resolvedAgent: '周八',
      dueDate: '2026-12-14', // Dec 8 + 5 = Dec 13 (Sun) -> Dec 14 (Mon)
      procMode: { allocate: true, procName: '案前检索' }
    })
    expect(items[0].inventorNames).toEqual(['王五', '赵六', '孙七'])
    expect(items[0].engineer).toEqual({ name: '张三', phone: '13800138000', email: 'zhangsan@geely.com' })

    expect(items[1]).toMatchObject({
      caseNumber: 'JL264961A',
      skip: true,
      resolvedAgent: '罗炜墙',
      dueDate: '2026-12-15', // Dec 8 + 7 = Dec 15 (Tue)
      procMode: { allocate: false, procName: '新申请' }
    })
    expect(items[1].technical).toEqual({ name: '钱九', phone: '/', email: 'qianjiu@geely.com' })
    expect(items[1].remark).toBe('')
  })

  it('computes due date, default agent, proc mode, and remark accurately', () => {
    expect(computeGeelyDueDate('发明', new Date(2026, 11, 7))).toBe('2026-12-14') // Mon + 5 = Sat -> Mon
    expect(computeGeelyDueDate('外观设计', new Date(2026, 11, 5))).toBe('2026-12-14') // Sat + 7 = Sat -> Mon
    expect(resolveGeelyAgentName('', '发明')).toBe('晏波')
    expect(resolveGeelyAgentName('', '外观设计')).toBe('罗炜墙')
    expect(resolveGeelyAgentName('李明（主办）', '实用新型')).toBe('李明')
    expect(resolveGeelyProcMode('发明')).toEqual({ allocate: true, procName: '案前检索' })
    expect(resolveGeelyProcMode('实用新型')).toEqual({ allocate: true, procName: '案前检索' })
    expect(resolveGeelyProcMode('外观设计')).toEqual({ allocate: false, procName: '新申请' })
    expect(resolveGeelyProcMode('其他')).toEqual({ allocate: true, procName: '新申请' })
    expect(buildGeelyCaseRemark({ urgent: '是', deadline: '', assignmentRequirement: '优先', agent: '晏波' })).toBe(
      '是否加急：是\n委案要求：优先\n代理人：晏波'
    )
  })

  it('resolves .66 dictionary IDs and exports two sheets', () => {
    const basic: BasicDataSnapshot = {
      kind: 'basic',
      responseKeys: [],
      dictionaries: {
        caseType: { key: 'caseType', status: 'ready', warnings: [], options: [{ value: 'P-ID', label: '专利', metadata: { code: 'P' } }] },
        applyType: {
          key: 'applyType',
          status: 'ready',
          warnings: [],
          options: [
            { value: 'AT-INV', label: '发明', metadata: { caseTypeId: 'P-ID' } },
            { value: 'AT-UM', label: '实用新型', metadata: { caseTypeId: 'P-ID' } }
          ]
        },
        ctrlProc: {
          key: 'ctrlProc',
          status: 'ready',
          warnings: [],
          options: [
            { value: 'PROC-PRE', label: '案前检索', metadata: { caseTypeId: 'P-ID' } },
            { value: 'PROC-NEW', label: '新申请', metadata: { caseTypeId: 'P-ID' } }
          ]
        }
      }
    }
    const ft: FileTypeTreeSnapshot = {
      kind: 'fileType',
      caseTypeId: 'P-ID',
      rootIds: [],
      diagnostics: [],
      nodes: [{ id: 'FT-JD', name: '技术交底书', parentId: '', order: 1, childIds: [] }]
    }
    const resolved = resolveGeelyDictionaryIds(basic, ft)
    expect(resolved.ok).toBe(true)
    expect(resolved.fileTypeJiaodiId).toBe('FT-JD')

    const items = parseGeelyMailBatch(
      '主题：JL264960\n专利名称：测试专利\n专利类型：发明\n专利工程师：张三(13800138000 / a@b.com)\n技术联系人：李四(c@d.com)\n发明人：王五\n---\n主题：JL264961B\n专利名称：跳过\n专利类型：发明'
    )
    const sheets = buildGeelyWorkbookSheets(items)
    expect(sheets).toHaveLength(2)
    expect(sheets[0].name).toBe('吉利建案清单')
    expect(sheets[0].rows).toHaveLength(2)
    expect(sheets[1].name).toBe('跳过与异常项')
    expect(sheets[1].rows).toHaveLength(2)
  })

  it('parses Geely case number lists and builds submit payloads without hardcoded applyTypeIds', () => {
    const parsed = parseGeelyCaseNumbers('jl264960, JL264936；JL264876\nJL264960 JL264961A bad-id')
    expect(parsed.valid).toEqual(['JL264960', 'JL264936', 'JL264876'])
    expect(parsed.invalid).toEqual(['JL264961A', 'bad-id'])

    const items = parseGeelyMailBatch(
      '主题：JL264960\n专利名称：热管理专利\n专利类型：实用新型\n专利工程师：张三(13800138000 / a@b.com)\n技术联系人：李四(c@d.com)\n发明人：王五'
    )
    const payload = toGeelySubmitPayload(items[0], null)
    expect(payload.caseNumber).toBe('JL264960')
    expect(payload.applyTypeId).toBe('')
    expect(payload.procMode).toEqual({ allocate: true, procName: '案前检索' })
  })

  it('parses real JL267361 design mail with NBSP and multi-inventor formatting', () => {
    const raw = [
      '主题：JL267361_代理机构确认收到委托',
      '案卷编号： JL267361',
      '专利名称： 21寸轮毂',
      '专利类型： 外观设计',
      '发\u00a0明\u00a0人： 王现强,郑晓楠,阮喆一,万艳娟,王少忠',
      '技术联系人： 徐要刚(Yaogang.Xu@geely.com,在职)',
      '专利工程师： 刘帅(18946771108,Shuai.Liu10@geely.com,在职)',
      '是否加急： ',
      '要求递交期限： ',
      '委案要求： 无',
      '代理人： ',
    ].join('\n')

    const items = parseGeelyMailBatch(raw, new Date(2026, 11, 9))
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      caseNumber: 'JL267361',
      patentName: '21寸轮毂',
      patentType: '外观设计',
      resolvedAgent: '罗炜墙',
      procMode: { allocate: false, procName: '新申请' },
      engineer: { name: '刘帅', phone: '18946771108', email: 'Shuai.Liu10@geely.com' },
      technical: { name: '徐要刚', phone: '/', email: 'Yaogang.Xu@geely.com' },
      inventorNames: ['王现强', '郑晓楠', '阮喆一', '万艳娟', '王少忠'],
    })
  })

  it('skips foreign/PCT suffixes and generates standard 10-column disclosure xlsx', async () => {
    const raw = [
      '主题：JL267361_代理机构确认收到委托',
      '案卷编号： JL267361',
      '专利名称： 21寸轮毂',
      '专利类型： 外观设计',
      '发\u00a0明\u00a0人： 王现强,郑晓楠',
      '技术联系人： 徐要刚(Yaogang.Xu@geely.com,在职)',
      '专利工程师： 刘帅(18946771108,Shuai.Liu10@geely.com,在职)',
      '委案要求： 无',
      '---',
      '主题：JL264677P1US_代理机构确认收到委托',
      '案卷编号： JL264677P1US',
      '专利名称： 储能电源及其主体',
      '专利类型： 发明',
      '---',
      '主题：JL211867PCTCN_代理机构确认收到委托',
      '案卷编号： JL211867PCTCN',
      '专利名称： 数据索引方法',
      '专利类型： 发明',
    ].join('\n')

    const items = parseGeelyMailBatch(raw, new Date(2026, 11, 9))
    expect(items).toHaveLength(3)
    expect(items[0].skip).toBe(false)
    expect(items[1].skip).toBe(true)
    expect(items[2].skip).toBe(true)

    const rows = buildGeelyDisclosureRows(items)
    expect(rows[0]).toEqual([...GEELY_DISCLOSURE_HEADERS])
    expect(rows).toHaveLength(2)
    expect(rows[1]).toEqual([
      'JL267361',
      '21寸轮毂',
      '外观设计',
      '王现强,郑晓楠',
      '徐要刚(Yaogang.Xu@geely.com,在职)',
      '刘帅(18946771108,Shuai.Liu10@geely.com,在职)',
      '',
      '',
      '无',
      '',
    ])

    const payload = buildGeelyDisclosureUploadPayload(items, 'test-jds.xlsx')
    expect(payload.name).toBe('test-jds.xlsx')
    const bin = Buffer.from(payload.base64, 'base64')
    const parsedRows = await readXlsxRows(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength))
    expect(parsedRows).toEqual(rows)
  })

  it('encodes Exmail GBK search keywords accurately for Chinese and mixed ASCII text', () => {
    expect(encodeExmailGbkParam('代理机构递交')).toBe('%B4%FA%C0%ED%BB%FA%B9%B9%B5%DD%BD%BB')
    expect(encodeExmailGbkParam('代理机构确认收到委托')).toBe(
      '%B4%FA%C0%ED%BB%FA%B9%B9%C8%B7%C8%CF%CA%D5%B5%BD%CE%AF%CD%D0'
    )
    expect(encodeExmailGbkParam('geelyip@geely.com')).toBe('geelyip%40geely.com')
    expect(encodeExmailGbkParam('JL266873_代理机构递交')).toBe(
      'JL266873_%B4%FA%C0%ED%BB%FA%B9%B9%B5%DD%BD%BB'
    )
  })
})
