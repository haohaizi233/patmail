import { describe, expect, it } from 'vitest'
import type { BasicDataSnapshot, FileTypeTreeSnapshot } from '../../src/api/dictionaries/types'
import {
  buildGeelyCaseRemark,
  buildGeelyWorkbookSheets,
  computeGeelyDueDate,
  parseGeelyCaseNumbers,
  parseGeelyMailBatch,
  resolveGeelyAgentName,
  resolveGeelyDictionaryIds,
  resolveGeelyProcMode,
  toGeelySubmitPayload,
} from '../../src/workflow/geely-proposal'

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
      procMode: { allocate: false, procName: '不分配' }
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
    expect(resolveGeelyProcMode('实用新型')).toEqual({ allocate: true, procName: '案前检索' })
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

  it('parses Geely case number lists and builds submit payloads with fallback applyTypeIds', () => {
    const parsed = parseGeelyCaseNumbers('jl264960, JL264936；JL264876\nJL264960 JL264961A bad-id')
    expect(parsed.valid).toEqual(['JL264960', 'JL264936', 'JL264876'])
    expect(parsed.invalid).toEqual(['JL264961A', 'bad-id'])

    const items = parseGeelyMailBatch(
      '主题：JL264960\n专利名称：热管理专利\n专利类型：实用新型\n专利工程师：张三(13800138000 / a@b.com)\n技术联系人：李四(c@d.com)\n发明人：王五'
    )
    const payload = toGeelySubmitPayload(items[0], null)
    expect(payload.caseNumber).toBe('JL264960')
    expect(payload.applyTypeId).toBe('31993036-DF8E-4A30-BBBD-B24E2F8BC31F')
    expect(payload.procMode).toEqual({ allocate: true, procName: '案前检索' })
  })
})
