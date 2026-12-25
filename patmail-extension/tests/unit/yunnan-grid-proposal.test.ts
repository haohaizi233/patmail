import { configure, Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  runGeelyEasyCheckFlowStatesPageWorld,
  runGeelyEasyInspectProposalPageWorld,
  runGeelyEasySubmitProposalFlowPageWorld,
} from '../../src/background/geely-proposal-page-world'
import {
  buildYunnanGridEasyDuplicateSearchParams,
  createYunnanGridProposalAutomationHandler,
  runYunnanGridEasyCreateProposalPageWorld,
  runYunnanGridEasyInspectProposalPageWorld,
} from '../../src/background/yunnan-grid-proposal-page-world'
import { YUNNAN_GRID_PROPOSAL_CHANNEL } from '../../src/shared/yunnan-grid-proposal-channel'
import type { YunnanGridParsedFileMeta } from '../../src/shared/yunnan-grid-proposal-channel'
import {
  buildSearchReportDocxBytes,
  buildSearchReportFileName,
  computeUploadFingerprint,
  expandUploadedFiles,
  extractDisclosureDocxMeta,
  inferCandidateTitleFromFileName,
  inferPatentTypeFromFileName,
  isLikelyWindowsFilePathText,
} from '../../src/workflow/yunnan-grid-docx'
import {
  buildYunnanGridCaseRemark,
  computeYunnanGridDueDate,
  matchYunnanGridFilesToItems,
  buildYunnanGridBusinessKey,
  normalizeYunnanGridPatentType,
  parseYunnanGridProposalDeskSnapshot,
  parseYunnanGridWechatBatch,
  splitApplicantNames,
  YUNNAN_GRID_DEFAULT_AGENT_NAME,
  YUNNAN_GRID_DEFAULT_CUSTOMER_NAME,
  YUNNAN_GRID_DEFAULT_PROC_NAME,
  YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION,
  YUNNAN_GRID_SAMPLE_WECHAT_TEXT,
} from '../../src/workflow/yunnan-grid-proposal'

configure({ useWebWorkers: false })

async function makeMockDisclosureDocx(xmlBody: string): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter())
  const xml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${xmlBody}</w:body></w:document>`
  await writer.add('word/document.xml', new Uint8ArrayReader(new TextEncoder().encode(xml)))
  return writer.close()
}

describe('yunnan-grid-proposal', () => {
  it('parses the real single-case WeChat message with fixed rules', () => {
    const base = new Date(2026, 11, 21) // Mon 2026-12-21
    const items = parseYunnanGridWechatBatch(YUNNAN_GRID_SAMPLE_WECHAT_TEXT, { baseDate: base })
    expect(items).toHaveLength(1)
    const item = items[0]
    expect(item.patentTitle).toBe('一种极端气象典型场景库生成方法及系统')
    expect(item.patentType).toBe('发明')
    expect(item.applicantNames).toEqual(['云南电网有限责任公司'])
    expect(item.contactName).toBe('张聪通')
    expect(item.contactPhone).toBe('18314120314')
    expect(item.contactEmail).toBe('zcongtong@163.com')
    expect(item.agentName).toBe(YUNNAN_GRID_DEFAULT_AGENT_NAME)
    expect(item.procName).toBe(YUNNAN_GRID_DEFAULT_PROC_NAME)
    expect(item.dueDate).toBe('2026-12-24')
    expect(item.isEssenceExam).toBe(true)
    expect(item.isAheadPub).toBe(true)
    expect(item.isFeeReduce).toBe(false)
    expect(item.remark).toBe(
      `发明人及技术联系人：张聪通18314120314，邮箱：zcongtong@163.com。${YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION}`
    )
  })

  it('parses multi-case WeChat batch and propagates shared header fields', () => {
    const text = [
      '您好，请查收发明专利新申请2件，申请人：云南电网有限责任公司，发明人及技术联系人：李明13800138000，邮箱：liming@example.com。',
      '1. 案件名称：一种配电网故障定位方法',
      '2. 案件名称：一种输电线路覆冰监测系统',
    ].join('\n')
    const items = parseYunnanGridWechatBatch(text, { baseDate: new Date(2026, 11, 21) })
    expect(items).toHaveLength(2)
    expect(items[0].patentTitle).toBe('一种配电网故障定位方法')
    expect(items[1].patentTitle).toBe('一种输电线路覆冰监测系统')
    for (const item of items) {
      expect(item.applicantNames).toEqual(['云南电网有限责任公司'])
      expect(item.contactName).toBe('李明')
      expect(item.contactPhone).toBe('13800138000')
      expect(item.contactEmail).toBe('liming@example.com')
    }
  })

  it('parses screenshot multi-title shared-header format and matches both disclosures', () => {
    const text = [
      '您好，请查收发明专利新申请2件，申请人：云南电网有限责任公司，发明人：李运龙19539966239，邮箱：738258714@qq.com，技术联系人电话：',
      '15825268070',
      '案件名称：',
      '多时间尺度未来态运行方式连续生成及并行校核方法',
      '一种多市场可调备用容量的可交付性校核方法、系统及介质',
      '要求：2027年2月至3月前受理',
    ].join('\n')

    const items = parseYunnanGridWechatBatch(text, { baseDate: new Date(2026, 11, 21) })
    expect(items).toHaveLength(2)
    expect(items[0].patentTitle).toBe('多时间尺度未来态运行方式连续生成及并行校核方法')
    expect(items[1].patentTitle).toBe('一种多市场可调备用容量的可交付性校核方法、系统及介质')

    for (const item of items) {
      expect(item.patentType).toBe('发明')
      expect(item.applicantNames).toEqual(['云南电网有限责任公司'])
      expect(item.contactName).toBe('李运龙')
      expect(item.contactPhone).toBe('19539966239')
      expect(item.contactEmail).toBe('738258714@qq.com')
      expect(item.contacts).toEqual([
        { role: '发明人', name: '李运龙', phone: '19539966239', email: '738258714@qq.com' },
      ])
      expect(item.extraContactPhone).toBe('15825268070')
      expect(item.isFeeMonitor).toBe(true)
      expect(item.remark).toBe(
        `发明人：李运龙19539966239，邮箱：738258714@qq.com，技术联系人电话：15825268070。${YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION}`
      )
      expect(item.extraNote).toContain('要求：2027年2月至3月前受理')
      expect(item.extraNote).not.toContain('多时间尺度未来态运行方式连续生成及并行校核方法')
      expect(item.extraNote).not.toContain('一种多市场可调备用容量的可交付性校核方法、系统及介质')
    }

    const files: YunnanGridParsedFileMeta[] = [
      {
        id: 'f1',
        name: '一种多时间尺度未来态运行方式连续生成及并行校核方法.docx',
        size: 100,
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        extractedTitle: '',
        extractedPatentType: '',
        extractedApplicants: [],
        extractedContact: null,
        candidateTitleFromName: '一种多时间尺度未来态运行方式连续生成及并行校核方法',
      },
      {
        id: 'f2',
        name: '1116一种多市场可调备用容量的可交付性校核方法、系统及介质.docx',
        size: 100,
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        extractedTitle: '',
        extractedPatentType: '',
        extractedApplicants: [],
        extractedContact: null,
        candidateTitleFromName: '1116一种多市场可调备用容量的可交付性校核方法、系统及介质',
      },
    ]
    const matched = matchYunnanGridFilesToItems(items, files)
    expect(matched[0].matchedFileId).toBe('f1')
    expect(matched[1].matchedFileId).toBe('f2')
  })

  it('splits different entrustments separated by a blank line without leaking shared headers', () => {
    const text = [
      '您好，请查收发明专利新申请2件，申请人：云南电网有限责任公司，发明人：李运龙19539966239，邮箱：738258714@qq.com',
      '案件名称：',
      '多时间尺度未来态运行方式连续生成及并行校核方法',
      '一种多市场可调备用容量的可交付性校核方法、系统及介质',
      '',
      '实用新型新申请2件，申请人：云南电网有限责任公司电科院，技术联系人：王明13900139000，邮箱：wangming@example.com',
      '案件名称：',
      '一种防鸟害绝缘子保护罩',
      '一种便携式电缆测试夹具',
    ].join('\n')

    const items = parseYunnanGridWechatBatch(text, { baseDate: new Date(2026, 11, 21) })
    expect(items).toHaveLength(4)
    expect(new Set(items.map(i => i.id)).size).toBe(4)

    expect(items[0].patentType).toBe('发明')
    expect(items[0].applicantNames).toEqual(['云南电网有限责任公司'])
    expect(items[0].contactName).toBe('李运龙')
    expect(items[1].patentType).toBe('发明')
    expect(items[1].contactEmail).toBe('738258714@qq.com')

    expect(items[2].patentType).toBe('实用新型')
    expect(items[2].applicantNames).toEqual(['云南电网有限责任公司电科院'])
    expect(items[2].contactName).toBe('王明')
    expect(items[2].contactPhone).toBe('13900139000')
    expect(items[2].contactEmail).toBe('wangming@example.com')
    expect(items[3].patentType).toBe('实用新型')
    expect(items[3].applicantNames).toEqual(['云南电网有限责任公司电科院'])
    expect(items[3].contactName).toBe('王明')
  })

  it('merges blank-line-separated trailing instructions and header-to-titles pairs cleanly', () => {
    const trailingNoteText = [
      '您好，请查收发明专利新申请1件，申请人：云南电网有限责任公司，案件名称：一种极端气象典型场景库生成方法及系统，发明人及技术联系人：张聪通18314120314，邮箱：zcongtong@163.com。',
      '',
      YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION,
    ].join('\n')
    const singleItems = parseYunnanGridWechatBatch(trailingNoteText)
    expect(singleItems).toHaveLength(1)
    expect(singleItems[0].patentTitle).toBe('一种极端气象典型场景库生成方法及系统')

    const splitHeaderText = [
      '申请人：云南电网有限责任公司，技术联系人：赵六13700137000，邮箱：zhaoliu@example.com',
      '',
      '案件名称：',
      '一种配电网重构优化方法',
      '一种变电站巡检路径规划系统',
    ].join('\n')
    const mergedItems = parseYunnanGridWechatBatch(splitHeaderText)
    expect(mergedItems).toHaveLength(2)
    for (const item of mergedItems) {
      expect(item.applicantNames).toEqual(['云南电网有限责任公司'])
      expect(item.contactName).toBe('赵六')
      expect(item.contactPhone).toBe('13700137000')
      expect(item.contactEmail).toBe('zhaoliu@example.com')
    }
  })

  it('supports first title on same line as label and numbered multi-line titles', () => {
    const sameLineText = [
      '申请人：云南电网有限责任公司，发明人：孙七13600136000',
      '案件名称：一种电压暂降治理方法',
      '一种电能质量在线监测装置',
    ].join('\n')
    const sameLineItems = parseYunnanGridWechatBatch(sameLineText)
    expect(sameLineItems.map(i => i.patentTitle)).toEqual([
      '一种电压暂降治理方法',
      '一种电能质量在线监测装置',
    ])

    const numberedText = [
      '申请人：云南电网有限责任公司，发明人：周八13500135000',
      '案件名称：',
      '1. 一种输电线塔倾斜预警方法',
      '2、一种无人机自动巡检方法',
    ].join('\n')
    const numberedItems = parseYunnanGridWechatBatch(numberedText)
    expect(numberedItems.map(i => i.patentTitle)).toEqual([
      '一种输电线塔倾斜预警方法',
      '一种无人机自动巡检方法',
    ])
  })

  it('computes due date as today + 3 business days skipping weekends', () => {
    // Monday 2026-12-21 + 3 business days -> Thursday 2026-12-24
    expect(computeYunnanGridDueDate(new Date(2026, 11, 21), 3)).toBe('2026-12-24')
    // Wednesday 2026-12-23 + 3 business days -> Monday 2026-12-28 (Thu 24, Fri 25, Mon 28)
    expect(computeYunnanGridDueDate(new Date(2026, 11, 23), 3)).toBe('2026-12-28')
    // Thursday 2026-12-24 + 3 business days -> Tuesday 2026-12-29 (Fri 25, Mon 28, Tue 29)
    expect(computeYunnanGridDueDate(new Date(2026, 11, 24), 3)).toBe('2026-12-29')
    // Friday 2026-12-25 + 3 business days -> Wednesday 2026-12-30 (Mon 28, Tue 29, Wed 30)
    expect(computeYunnanGridDueDate(new Date(2026, 11, 25), 3)).toBe('2026-12-30')
  })

  it('normalizes patent and applicant values used by proposal matching', () => {
    expect(normalizeYunnanGridPatentType('实用新型专利')).toBe('实用新型')
    expect(normalizeYunnanGridPatentType('外观设计专利')).toBe('外观设计')
    expect(normalizeYunnanGridPatentType('未知类型')).toBe('发明')
    expect(splitApplicantNames('云南电网有限责任公司； 云南电网有限责任公司, 电科院。')).toEqual([
      '云南电网有限责任公司',
      '电科院',
    ])
    expect(buildYunnanGridBusinessKey('云南电网', ' 一种-方法 ')).toBe('云南电网::一种方法')
    expect(buildYunnanGridBusinessKey('云南电网', '   ')).toBe('')
  })

  it('builds case remark omitting empty phone or email gracefully', () => {
    expect(
      buildYunnanGridCaseRemark({
        contactName: '王五',
        contactPhone: '',
        contactEmail: 'wangwu@example.com',
      })
    ).toBe(`发明人及技术联系人：王五，邮箱：wangwu@example.com。${YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION}`)

    expect(
      buildYunnanGridCaseRemark({
        contactName: '',
        contactPhone: '',
        contactEmail: '',
      })
    ).toBe(YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION)
  })

  it('generates a valid built-in 查新检索报告.docx containing title and required sections', async () => {
    const title = '一种极端气象典型场景库生成方法及系统'
    const bytes = await buildSearchReportDocxBytes(title)
    expect(buildSearchReportFileName(title)).toBe(`查新检索报告-${title}.docx`)

    const reader = new ZipReader(new Uint8ArrayReader(bytes))
    try {
      const entries = await reader.getEntries()
      const docEntry = entries.find(e => e.filename === 'word/document.xml' && !e.directory)
      expect(docEntry).toBeDefined()
      if (!docEntry || docEntry.directory || !('getData' in docEntry) || typeof docEntry.getData !== 'function') {
        throw new Error('word/document.xml missing getData')
      }
      const xmlBytes = await docEntry.getData(new Uint8ArrayWriter())
      const xml = new TextDecoder('utf-8').decode(xmlBytes)
      expect(xml).toContain('查新检索报告')
      expect(xml).toContain('发明创造名称')
      expect(xml).toContain(title)
      expect(xml).toContain('非正常申请风险核查')
      expect(xml).toContain('新颖性评价')
      expect(xml).toContain('创造性评价')
      expect(xml).toContain('是否建议预审及领域')
    } finally {
      await reader.close()
    }
  })

  it('extracts metadata from disclosure .docx and smartly matches files to items', async () => {
    const mockBytes = await makeMockDisclosureDocx(
      '<w:tbl>' +
        '<w:tr><w:tc><w:p><w:r><w:t>专利名称</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>一种极端气象典型场景库生成方法及系统</w:t></w:r></w:p></w:tc></w:tr>' +
        '<w:tr><w:tc><w:p><w:r><w:t>专利类型</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>☑发明 □实用新型</w:t></w:r></w:p></w:tc></w:tr>' +
        '<w:tr><w:tc><w:p><w:r><w:t>申请人</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>第一申请人名称</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>云南电网有限责任公司电科院</w:t></w:r></w:p></w:tc></w:tr>' +
        '<w:tr><w:tc><w:p><w:r><w:t>院内联系人</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>姓名</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>张聪通</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>电话</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>18314120314</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>邮箱</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>zcongtong@163.com</w:t></w:r></w:p></w:tc></w:tr>' +
      '</w:tbl>'
    )
    const meta = await extractDisclosureDocxMeta(mockBytes, '附件2 技术交底书.docx')
    expect(meta.extractedTitle).toBe('一种极端气象典型场景库生成方法及系统')
    expect(meta.extractedPatentType).toBe('发明')
    expect(meta.extractedApplicants).toEqual(['云南电网有限责任公司电科院'])
    expect(meta.extractedContact).toEqual({
      name: '张聪通',
      phone: '18314120314',
      email: 'zcongtong@163.com',
    })

    const fileList: YunnanGridParsedFileMeta[] = [
      { id: 'f1', name: '附件2 技术交底书.docx', size: mockBytes.byteLength, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ...meta },
      { id: 'f2', name: '一种配电网故障定位方法-交底书.docx', size: 100, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', extractedTitle: '', extractedPatentType: '', extractedApplicants: [], extractedContact: null, candidateTitleFromName: '一种配电网故障定位方法' },
    ]
    const parsedItems = parseYunnanGridWechatBatch(
      '1. 案件名称：一种极端气象典型场景库生成方法及系统\n2. 案件名称：一种配电网故障定位方法'
    )
    const matched = matchYunnanGridFilesToItems(parsedItems, fileList)
    expect(matched[0].matchedFileId).toBe('f1')
    expect(matched[0].matchConfidence).toBe('exact_docx')
    expect(matched[0].applicantNames).toEqual(['云南电网有限责任公司电科院'])
    expect(matched[1].matchedFileId).toBe('f2')
    expect(matched[1].matchConfidence).toBe('exact_filename')
  })

  it('builds duplicate search params with customer_name_vague and case_name', () => {
    const params = buildYunnanGridEasyDuplicateSearchParams('一种极端气象典型场景库生成方法及系统')
    expect(params.customer_name_vague).toBe('云南电网')
    expect(params.case_name).toBe('一种极端气象典型场景库生成方法及系统')
  })

  it('detects Windows plain-text file paths vs normal text', () => {
    expect(isLikelyWindowsFilePathText('"D:\\Docs\\附件2 技术交底书.docx"')).toBe(true)
    expect(isLikelyWindowsFilePathText('C:\\a\\b.docx\r\n\\\\server\\share\\c.pdf')).toBe(true)
    expect(isLikelyWindowsFilePathText('您好，请查收发明专利新申请1件')).toBe(false)
    expect(isLikelyWindowsFilePathText('')).toBe(false)
  })
})

describe('yunnan-grid page-world resilience', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  function parseBody(init?: RequestInit): Record<string, string> {
    if (init?.body instanceof FormData) {
      const call = init.body.get('Call')
      return { Call: typeof call === 'string' ? call : '' }
    }
    if (typeof init?.body === 'string') return Object.fromEntries(new URLSearchParams(init.body).entries())
    return {}
  }

  function jsonResp(data: unknown): Response {
    return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }

  it('uses two-phase case_type_id lookup, &lt;&gt; XML, and recovers SaveApplyCase busy error', async () => {
    const calls: Array<{ url: string; params: Record<string, string> }> = []
    let saveCaseAttempts = 0
    let subcaseSaved = false
    let proposalSaved = false
    const uploaded = new Set<string>()
    const applyId = '11111111-1111-1111-1111-111111111111'
    const caseTypeId = '31D1A147-2931-43B5-94AE-B72B1525BA8A'

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const params = parseBody(init)
      calls.push({ url, params })

      if (params.Call === 'GetSearchFiles') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
      if (params.Call === 'GetGUID') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: applyId })
      if (params.Call === 'IPGetBasicData') {
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          CaseType: [{ case_type_id: caseTypeId, case_type_code: 'P', case_type: '专利' }],
          ApplyType: [{ apply_type_id: 'AT-INV', apply_type: '发明', case_type_id: caseTypeId }],
        })
      }
      if (params.Call === 'GetUserInfo') {
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, UserList: [{ id: 'U-YAN', name: '晏波' }] })
      }
      if (params.Call === 'LoadCustomer') {
        expect(params.case_type_id).toBe(caseTypeId)
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          customer: [{ id: 'CUST-YN', name: '云南电网' }],
        })
      }
      if (params.Call === 'Initalization') {
        expect(params.case_type_id).toBe(caseTypeId)
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          CtrlProc: [{ ctrl_proc_id: 'CP-SEARCH', ctrl_proc: '案前检索' }],
          ApplyType: [{ apply_type_id: 'AT-INV', apply_type: '发明' }],
        })
      }
      if (params.Call === 'LoadBusinessType') {
        expect(params.Case_type).toBe(caseTypeId)
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          businesstype: [{ id: 'BT-CP', code: 'CP', name: '普通新申请' }],
        })
      }
      if (params.Call === 'LoadFileTypeByCaseType') {
        expect(params.case_type).toBe(caseTypeId)
        expect(params.official).toBe('1')
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          FileType: [{ id: 'FT-JDS', name: '技术交底书' }],
        })
      }
      if (params.Call === 'SaveApplyInfo') {
        expect(params.Element).toContain('&lt;a_apply_info&gt;')
        proposalSaved = true
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true } })
      }
      if (params.Call === 'GetPatentData') {
        expect(params.Element).toContain('&lt;a_apply_info&gt;')
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          a_apply_info: proposalSaved ? [{ apply_id: applyId, apply_name: '一种极端气象典型场景库生成方法及系统' }] : [],
        })
      }
      if (params.Call === 'GetCaseApplicant') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
      if (params.Call === 'Selectapplicant') {
        expect(params.SearchKey).toBe('云南电网有限责任公司')
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [{ applicant_id: 'APP-YN', applicant_name_cn: '云南电网有限责任公司' }],
        })
      }
      if (params.Call === 'AddApplicant') return jsonResp({ ClientInfo: { IsLogin: true, Status: true } })
      if (params.Call === 'GetCaseList') {
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: subcaseSaved
            ? [{ apply_case_id: 'SUB-1', case_volume: 'YN2026-001', case_name: '一种极端气象典型场景库生成方法及系统' }]
            : [],
        })
      }
      if (params.Call === 'InitNewApplyCase') {
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: 'SUB-1', GUIDTWO: 'CASE-1', dept_id: 'D1' })
      }
      if (params.Call === 'SaveAgent' || params.Call === 'SaveUndertaker' || params.Call === 'SaveRelation') {
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true } })
      }
      if (params.Call === 'GetUserDeptInfo') {
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, DeptInfo: { dept_id: 'D2' } })
      }
      if (params.Call === 'SaveApplyCase') {
        expect(params.Element).toContain('&lt;a_apply_case_list&gt;')
        expect(params.Element).toContain('&lt;is_essence_exam&gt;true&lt;/is_essence_exam&gt;')
        saveCaseAttempts += 1
        subcaseSaved = true
        if (saveCaseAttempts === 1) {
          return jsonResp({ ClientInfo: { IsLogin: true, Status: false, Message: '系统繁忙，请稍后重试' } })
        }
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true } })
      }
      if (params.Call === 'GetFileList') {
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [...uploaded].map(name => ({ file_name: name })),
        })
      }
      if (url.includes('UploadFile.ashx')) {
        const fd = init?.body as FormData
        const f = fd.get('Files[]') as File
        uploaded.add(f.name)
        return new Response('True|ok', { status: 200 })
      }
      return jsonResp({ ClientInfo: { IsLogin: true, Status: true } })
    })

    const receipt = await runYunnanGridEasyCreateProposalPageWorld(
      {
        businessKey: 'yn::test',
        patentTitle: '一种极端气象典型场景库生成方法及系统',
        patentType: '发明',
        applyTypeId: '',
        customerName: '云南电网',
        applicantNames: ['云南电网有限责任公司'],
        contactName: '张聪通',
        contactPhone: '18314120314',
        contactEmail: 'zcongtong@163.com',
        bindContact: false,
        agentName: '晏波',
        procName: '案前检索',
        dueDate: '2026-12-25',
        isEssenceExam: true,
        isAheadPub: true,
        isFeeReduce: false,
        remark: '测试备注',
      },
      [
        { name: '交底书.docx', mimeType: 'application/octet-stream', base64: btoa('hello') },
        { name: '查新检索报告.docx', mimeType: 'application/octet-stream', base64: btoa('world') },
      ]
    )

    expect(receipt.status).toBe('created')
    expect(receipt.applyId).toBe(applyId)
    expect(receipt.applyCaseId).toBe('SUB-1')
    expect(receipt.caseVolume).toBe('YN2026-001')
    expect(uploaded.size).toBe(2)
    expect(saveCaseAttempts).toBe(1) // recovered via GetCaseList readback without duplicate write
    expect(calls.some(c => c.params.Call === 'UpdatePatentInfo')).toBe(false)
    expect(calls.filter(c => c.params.Call === 'SaveApplyInfo')).toHaveLength(2)
  })

  it('omits applyId and disables canResume on pre-write LoadCustomer failure', async () => {
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = parseBody(init)
      if (params.Call === 'GetSearchFiles') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
      if (params.Call === 'GetGUID') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '22222222-2222-2222-2222-222222222222' })
      if (params.Call === 'IPGetBasicData') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, CaseType: [{ case_type_id: 'CT1', case_type_code: 'P' }] })
      if (params.Call === 'GetUserInfo') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, UserList: [] })
      if (params.Call === 'LoadCustomer') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, customer: [] })
      return jsonResp({ ClientInfo: { IsLogin: true, Status: true } })
    })

    const receipt = await runYunnanGridEasyCreateProposalPageWorld(
      {
        businessKey: 'yn::missing-cust',
        patentTitle: '测试案',
        patentType: '发明',
        applyTypeId: '',
        customerName: '不存在的客户',
        applicantNames: ['不存在的客户'],
        contactName: '',
        contactPhone: '',
        contactEmail: '',
        bindContact: false,
        agentName: '晏波',
        procName: '案前检索',
        dueDate: '2026-12-25',
        isEssenceExam: true,
        isAheadPub: true,
        isFeeReduce: false,
        remark: '',
      },
      []
    )

    expect(receipt.status).toBe('failed')
    expect(receipt.writeStarted).toBe(false)
    expect(receipt.canResume).toBe(false)
    expect(receipt.applyId).toBeUndefined()
  })

  it('inspects Yunnan Grid proposals by case_name and never crashes when title/caseNumber is undefined', async () => {
    const applyId = '33333333-3333-3333-3333-333333333333'
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = parseBody(init)
      if (params.Call === 'GetPatentData') {
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          a_apply_info: [{ apply_id: applyId, apply_name: '一种多市场可调备用容量的可交付性校核方法、系统及介质' }],
        })
      }
      if (params.Call === 'GetCaseList') {
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [{ apply_case_id: 'SC-1', case_volume: 'YN-002', customer_volume: '', case_name: '一种多市场可调备用容量的可交付性校核方法、系统及介质' }],
        })
      }
      if (params.Call === 'GetFileList') {
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [{ file_name: '交底书.docx' }],
        })
      }
      return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
    })

    const ynRes = await runYunnanGridEasyInspectProposalPageWorld(applyId, '一种多市场可调备用容量的可交付性校核方法、系统及介质')
    expect(ynRes.ok).toBe(true)
    if (ynRes.ok) {
      expect(ynRes.state.proposalExists).toBe(true)
      expect(ynRes.state.subcase?.caseVolume).toBe('YN-002')
      expect(ynRes.state.fileNames).toEqual(['交底书.docx'])
    }

    const ynEmptyTitle = await runYunnanGridEasyInspectProposalPageWorld(applyId, undefined as unknown as string)
    expect(ynEmptyTitle.ok).toBe(true)

    const geelyRes = await runGeelyEasyInspectProposalPageWorld(applyId, undefined as unknown as string)
    expect(geelyRes.ok).toBe(true)
  })

  it('uses 云南电网 as default customer name and migrates legacy saved snapshot', () => {
    expect(YUNNAN_GRID_DEFAULT_CUSTOMER_NAME).toBe('云南电网')
    const snap = parseYunnanGridProposalDeskSnapshot({
      version: 1,
      savedAt: 1,
      rawText: '',
      customerName: '云南电网有限责任公司',
      items: [
        {
          customerName: '云南电网有限责任公司',
          businessKey: '云南电网有限责任公司::测试案a',
          applicantNames: ['云南电网有限责任公司'],
        },
        {
          customerName: '云南电网有限责任公司',
          businessKey: '云南电网有限责任公司::测试案b',
          applicantNames: ['云南电网有限责任公司'],
        },
      ],
      selectedIds: [],
      receipts: {
        '云南电网有限责任公司::测试案a': { businessKey: '云南电网有限责任公司::测试案a', status: 'failed' },
        '云南电网有限责任公司::测试案b': { businessKey: '云南电网有限责任公司::测试案b', status: 'failed' },
        '云南电网::测试案b': { businessKey: '云南电网::测试案b', status: 'created' },
      },
    })
    expect(snap?.customerName).toBe('云南电网')
    expect(snap?.items[0].customerName).toBe('云南电网')
    expect(snap?.items[0].businessKey).toBe('云南电网::测试案a')
    expect(snap?.items[0].applicantNames).toEqual(['云南电网有限责任公司'])
    expect(snap?.receipts['云南电网::测试案a']?.status).toBe('failed')
    expect(snap?.receipts['云南电网::测试案a']?.businessKey).toBe('云南电网::测试案a')
    expect(snap?.receipts['云南电网::测试案b']?.status).toBe('created')
  })

  it('recovers draft proposal from GetProcessByTypeAP when applyId is stale or empty and resets returned flow state', async () => {
    const staleId = '00000000-0000-0000-0000-000000000000'
    const realId = '43606DCF-ACB3-4316-87A5-964A779683FB'
    const title = '一种多市场可调备用容量的可交付性校核方法、系统及介质'

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = parseBody(init)
      if (params.Call === 'GetProcessByTypeAP') {
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [{ obj_id: realId, apply_name: title }],
        })
      }
      if (params.Call === 'GetPatentData') {
        const hit = params.Element.includes(realId)
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          a_apply_info: hit ? [{ apply_id: realId, apply_name: title }] : [],
        })
      }
      if (params.Call === 'GetCaseList') {
        const hit = params.id === realId
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: hit ? [{ apply_case_id: 'SC-REAL', case_volume: 'YN-REAL', customer_volume: '', case_name: title }] : [],
        })
      }
      if (params.Call === 'GetFileList') {
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [{ file_name: '交底书.docx' }],
        })
      }
      if (params.Call === 'GetFlowInfo') {
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          Result: { is_enabled: true, status: 0, node_code: 'FIRST', node_name_zh_cn: '起草' },
        })
      }
      return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
    })

    const res = await runYunnanGridEasyInspectProposalPageWorld(staleId, title)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.state.proposalExists).toBe(true)
      expect(res.state.applyId).toBe(realId)
      expect(res.state.subcase?.caseVolume).toBe('YN-REAL')
      expect(res.state.fileNames).toEqual(['交底书.docx'])
      expect(res.state.flowSubmitted).toBe(false)
      expect(res.state.flowSubmitLabel).toBe('待提审')
    }
  })

  it('intercepts duplicate draft creation when GetProcessByTypeAP already has the same title', async () => {
    const existingDraftId = '43606DCF-ACB3-4316-87A5-964A779683FB'
    const title = '一种多市场可调备用容量的可交付性校核方法、系统及介质'

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = parseBody(init)
      if (params.Call === 'GetSearchFiles') {
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
      }
      if (params.Call === 'GetProcessByTypeAP') {
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [{ obj_id: existingDraftId, apply_name: title }],
        })
      }
      return jsonResp({ ClientInfo: { IsLogin: true, Status: true } })
    })

    const receipt = await runYunnanGridEasyCreateProposalPageWorld(
      {
        businessKey: '云南电网::dup-draft',
        patentTitle: title,
        patentType: '发明',
        applyTypeId: '',
        customerName: '云南电网',
        applicantNames: ['云南电网有限责任公司'],
        contactName: '',
        contactPhone: '',
        contactEmail: '',
        bindContact: false,
        agentName: '晏波',
        procName: '案前检索',
        dueDate: '2026-12-25',
        isEssenceExam: true,
        isAheadPub: true,
        isFeeReduce: false,
        remark: '',
      },
      []
    )
    expect(receipt.status).toBe('pending_verification')
    expect(receipt.applyId).toBe(existingDraftId)
    expect(receipt.canResume).toBe(true)
  })

  it('unlocks submitProposalFlow WAL when proposal is returned to draft and skips when still submitted', async () => {
    const applyId = '43606DCF-ACB3-4316-87A5-964A779683FB'
    const origin = 'http://183.36.43.66:88'
    const operatorId = 'u-test'
    const subScope = JSON.stringify(['yunnan-grid-proposal-submit', origin, operatorId, applyId.toLowerCase()])

    const store = new Map<string, { revision: number; payload: unknown }>()
    store.set(`workflow-write::${subScope}`, {
      revision: 2,
      payload: {
        step: 'submit-flow',
        at: Date.now(),
        state: 'completed',
        progress: { phase: 'completed', writeStarted: true, applyId, businessKey: '云南电网::a' },
      },
    })

    let liveSubmitted = false
    let submitCalls = 0
    const handler = createYunnanGridProposalAutomationHandler({
      extensionId: 'ext-id',
      journal: async req => {
        const key = `${req.slot}::${req.scope}`
        if (req.op === 'get') {
          const hit = store.get(key)
          return { ok: true, slot: req.slot, scope: req.scope, revision: hit?.revision, payload: hit?.payload ?? null }
        }
        const nextRev = (store.get(key)?.revision ?? 0) + 1
        store.set(key, { revision: nextRev, payload: req.payload })
        return { ok: true, slot: req.slot, scope: req.scope, revision: nextRev, payload: req.payload }
      },
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyTabId: 9,
        easyOrigin: origin,
        operatorId,
        displayName: '测试员',
        mode: 'live',
      }) as never,
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      executeScript: async injection => {
        if (injection.func === runGeelyEasyCheckFlowStatesPageWorld) {
          return [{ result: { [applyId]: { submitted: liveSubmitted, nodeLabel: liveSubmitted ? '审核中' : '待提审' } } }]
        }
        if (injection.func === runGeelyEasySubmitProposalFlowPageWorld) {
          submitCalls += 1
          return [{ result: { ok: true, applyId, submitted: true, nodeLabel: '已提审', pendingVerification: false } }]
        }
        return [{ result: undefined }]
      },
    })

    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html' } as chrome.runtime.MessageSender
    const msg = {
      channel: YUNNAN_GRID_PROPOSAL_CHANNEL,
      action: 'submitProposalFlow',
      applyId,
      businessKey: '云南电网::a',
      options: { reviewerId: 'r1', reviewerName: '审核人', urgencyId: 'u1', remark: '' },
    }

    // Case 1: Returned to draft -> unlocks WAL and re-submits
    liveSubmitted = false
    const res1 = await handler(msg, sender) as { ok: boolean; submitted: boolean }
    expect(res1.ok).toBe(true)
    expect(res1.submitted).toBe(true)
    expect(submitCalls).toBe(1)

    // Case 2: Actually still submitted on EASY -> does not re-submit
    liveSubmitted = true
    const res2 = await handler(msg, sender) as { ok: boolean; submitted: boolean; nodeLabel?: string }
    expect(res2.ok).toBe(true)
    expect(res2.submitted).toBe(true)
    expect(res2.nodeLabel).toBe('审核中')
    expect(submitCalls).toBe(1)
  })

  it('parses both inventor and tech contact when both are present', () => {
    const text = [
      '您好，请查收发明专利新申请1件，申请人：云南电网有限责任公司，发明人：李运龙19539966239，邮箱：738258714@qq.com，技术联系人：王五15825268070，邮箱：wangwu@example.com。',
      '案件名称：一种电网调频控制方法',
    ].join('\n')
    const items = parseYunnanGridWechatBatch(text, { baseDate: new Date(2026, 11, 22) })
    expect(items).toHaveLength(1)
    expect(items[0].contacts).toEqual([
      { role: '发明人', name: '李运龙', phone: '19539966239', email: '738258714@qq.com' },
      { role: '技术联系人', name: '王五', phone: '15825268070', email: 'wangwu@example.com' },
    ])
    expect(items[0].isFeeMonitor).toBe(true)
    expect(items[0].remark).toContain('发明人：李运龙19539966239')
    expect(items[0].remark).toContain('技术联系人：王五15825268070')
  })

  it('migrates legacy desk snapshot to default bindContact=true and isFeeMonitor=true', () => {
    const migrated = parseYunnanGridProposalDeskSnapshot({
      version: 1,
      savedAt: 1,
      rawText: '',
      customerName: '云南电网有限责任公司',
      bindContact: false,
      items: [
        {
          id: 'yn-1',
          businessKey: '云南电网有限责任公司::测试案件',
          patentTitle: '测试案件',
          patentType: '发明',
          customerName: '云南电网有限责任公司',
          applicantNames: ['云南电网有限责任公司'],
          contactLabel: '发明人',
          contactName: '李运龙',
          contactPhone: '19539966239',
          contactEmail: '',
          agentName: '晏波',
          procName: '案前检索',
          dueDate: '2026-12-25',
          isEssenceExam: true,
          isAheadPub: true,
          isFeeReduce: false,
          remark: '',
          extraNote: '',
          includeSearchReport: true,
          matchedFileId: '',
          matchedFileName: '',
          matchConfidence: 'unmatched',
          matchScore: 0,
          checkStatus: 'pending',
          checkMessage: '',
          existingCount: 0,
          warnings: [],
        },
      ],
      selectedIds: [],
      receipts: {},
      statusMessage: '',
    })
    expect(migrated?.bindContact).toBe(true)
    expect(migrated?.items[0].isFeeMonitor).toBe(true)

    const explicitFalse = parseYunnanGridProposalDeskSnapshot({
      version: 1,
      savedAt: 1,
      bindContact: false,
      bindContactExplicit: true,
      items: [],
      selectedIds: [],
      receipts: {},
    })
    expect(explicitFalse?.bindContact).toBe(false)
  })

  it('binds both inventor and tech contact via AddContact and sets is_feemonitor=1 by default', async () => {
    const addContactIds: string[] = []
    let savedSubcaseXml = ''
    const boundIds = new Set<string>()
    const parseBody = (init?: RequestInit): Record<string, string> =>
      Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
    const jsonResp = (data: unknown) =>
      new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const p = parseBody(init)
      switch (p.Call) {
        case 'GetSearchFiles':
        case 'GetProcessByTypeAP':
        case 'GetCaseApplicant':
        case 'GetCaseList':
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'LoadCustomer':
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-yn', name: '云南电网' }] })
        case 'IPGetBasicData':
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, case_type: [{ id: 'ct-pat', text: '专利' }] })
        case 'Initalization':
          return jsonResp({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ value: 'proc-1', text_zh_cn: '案前检索' }],
            ApplyType: [{ value: 'at-inv', text_zh_cn: '发明' }],
          })
        case 'LoadBusinessType':
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, BusinessType: [{ value: 'bt-1', text_zh_cn: '普通新申请' }] })
        case 'GetUserInfo':
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, UserInfo: [] })
        case 'GetGUID':
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE' })
        case 'GetPatentData':
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, a_apply_info: [{ apply_id: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE' }] })
        case 'ContactInit':
          return jsonResp({
            ClientInfo: { IsLogin: true, Status: true },
            contacttype: [
              { value: 'type-inv', text_zh_cn: '发明人' },
              { value: 'type-tech', text_zh_cn: '技术联系人' },
            ],
          })
        case 'SearchContact':
          if (p.SearchKey === '李运龙') {
            return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ contact_id: 'c-inv-1', contact_name: '李运龙' }] })
          }
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'SaveContactInfo':
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, ContactInfo: [{ contact_id: 'c-tech-2' }] })
        case 'AddContact':
          addContactIds.push(p.contactid)
          boundIds.add(p.contactid)
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true } })
        case 'GetCaseContact':
          return jsonResp({
            ClientInfo: { IsLogin: true, Status: true },
            TableRows: [...boundIds].map(id => ({
              contact_id: id,
              contact_name: id === 'c-inv-1' ? '李运龙' : '王五',
            })),
          })
        case 'InitNewApplyCase':
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: 'ac-1', GUIDTWO: 'c-1' })
        case 'SaveApplyCase':
          savedSubcaseXml = p.Element || ''
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true } })
        default:
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true } })
      }
    })

    const receipt = await runYunnanGridEasyCreateProposalPageWorld(
      {
        businessKey: '云南电网::dual-contact',
        patentTitle: '一种电网调频控制方法',
        patentType: '发明',
        applyTypeId: '',
        customerName: '云南电网',
        applicantNames: [],
        contactName: '李运龙',
        contactPhone: '19539966239',
        contactEmail: '738258714@qq.com',
        contacts: [
          { role: '发明人', name: '李运龙', phone: '19539966239', email: '738258714@qq.com' },
          { role: '技术联系人', name: '王五', phone: '15825268070', email: '' },
        ],
        bindContact: true,
        agentName: '晏波',
        procName: '案前检索',
        dueDate: '2026-12-25',
        isEssenceExam: true,
        isAheadPub: true,
        isFeeReduce: false,
        isFeeMonitor: true,
        remark: '',
      },
      []
    )
    expect(receipt.status).toBe('created')
    expect(addContactIds).toEqual(['c-inv-1', 'c-tech-2'])
    expect(savedSubcaseXml).toContain('&lt;is_feemonitor&gt;1&lt;/is_feemonitor&gt;')
  })
})

async function makeMockZipFile(name: string, entries: Array<{ path: string; bytes: Uint8Array }>): Promise<File> {
  const writer = new ZipWriter(new Uint8ArrayWriter())
  for (const entry of entries) {
    await writer.add(entry.path, new Uint8ArrayReader(entry.bytes))
  }
  const zipBytes = await writer.close()
  const copy = new Uint8Array(zipBytes.byteLength)
  copy.set(zipBytes)
  return new File([copy], name, { type: 'application/zip' })
}

describe('yunnan-grid ZIP bundle handling', () => {
  it('infers patent type and clean title from ZIP filenames with type prefixes', () => {
    expect(inferPatentTypeFromFileName('（发明）一种多源异构数据融合处理方法及系统.zip')).toBe('发明')
    expect(inferCandidateTitleFromFileName('（发明）一种多源异构数据融合处理方法及系统.zip')).toBe(
      '一种多源异构数据融合处理方法及系统'
    )
    expect(inferPatentTypeFromFileName('发明-一种电力市场多维边界预测方法及系统.zip')).toBe('发明')
    expect(inferCandidateTitleFromFileName('发明-一种电力市场多维边界预测方法及系统.zip')).toBe(
      '一种电力市场多维边界预测方法及系统'
    )
    expect(inferPatentTypeFromFileName('【实用新型】一种电缆接头保护装置.zip')).toBe('实用新型')
    expect(inferCandidateTitleFromFileName('【实用新型】一种电缆接头保护装置.zip')).toBe('一种电缆接头保护装置')
  })

  it('keeps single-case ZIP bundles intact (root or single-subfolder) and matches both WeChat items', async () => {
    const docxA = await makeMockDisclosureDocx(
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>专利名称</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>一种多源异构数据融合处理方法及系统</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    )
    const docxB = await makeMockDisclosureDocx(
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>专利名称</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>一种电力市场多维边界预测方法及系统</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    )
    const zip1 = await makeMockZipFile('（发明）一种多源异构数据融合处理方法及系统.zip', [
      { path: '一种多源异构数据融合处理方法及系统.docx', bytes: docxA },
      { path: '交底资料.doc', bytes: new TextEncoder().encode('资料A') },
      { path: '技术交底书.doc', bytes: new TextEncoder().encode('交底A') },
    ])
    const zip2 = await makeMockZipFile('发明-一种电力市场多维边界预测方法及系统.zip', [
      { path: '一种电力市场多维边界预测方法及系统/一种电力市场多维边界预测方法及系统.docx', bytes: docxB },
      { path: '一种电力市场多维边界预测方法及系统/交底.doc', bytes: new TextEncoder().encode('资料B') },
      { path: '一种电力市场多维边界预测方法及系统/技术交底书.doc', bytes: new TextEncoder().encode('交底B-不同长度') },
    ])

    const items = parseYunnanGridWechatBatch(
      [
        '您好，请查收发明专利新申请2件，申请人：云南电网能源投资有限责任公司，发明人及技术联系人：钱凯13988269694，邮箱：280333205@qq.com，案件名称：',
        '一种多源异构数据融合处理方法及系统',
        '一种电力市场多维边界预测方法及系统',
      ].join('\n')
    )
    expect(items).toHaveLength(2)

    const expanded = await expandUploadedFiles([zip1, zip2], {
      knownTitles: items.map(i => i.patentTitle),
    })
    expect(expanded).toHaveLength(2)
    expect(expanded[0]?.isArchiveBundle).toBe(true)
    expect(expanded[0]?.mimeType).toBe('application/zip')
    expect(expanded[0]?.archiveEntries).toHaveLength(3)
    expect(expanded[1]?.isArchiveBundle).toBe(true)
    expect(expanded[1]?.mimeType).toBe('application/zip')
    expect(expanded[1]?.archiveEntries).toHaveLength(3)

    const metas: YunnanGridParsedFileMeta[] = await Promise.all(
      expanded.map(async (f, idx) => ({
        id: `zip-${idx + 1}`,
        name: f.name,
        size: f.size,
        mimeType: f.mimeType,
        ...(await extractDisclosureDocxMeta(f.bytes, f.name)),
        fingerprint: computeUploadFingerprint(f.name, f.bytes, f.sourceArchive),
        isArchiveBundle: f.isArchiveBundle,
        archiveEntries: f.archiveEntries,
      }))
    )

    expect(metas[0]?.extractedTitle).toBe('一种多源异构数据融合处理方法及系统')
    expect(metas[1]?.extractedTitle).toBe('一种电力市场多维边界预测方法及系统')
    expect(metas[0]?.parseWarning).toBeUndefined()
    expect(metas[1]?.parseWarning).toBeUndefined()

    const matched = matchYunnanGridFilesToItems(items, metas)
    expect(matched[0]?.matchedFileName).toBe('（发明）一种多源异构数据融合处理方法及系统.zip')
    expect(matched[0]?.matchConfidence).toBe('exact_docx')
    expect(matched[1]?.matchedFileName).toBe('发明-一种电力市场多维边界预测方法及系统.zip')
    expect(matched[1]?.matchConfidence).toBe('exact_docx')
  })

  it('splits multi-case batch ZIPs by subfolder into separate case bundles without dropping same-named files', async () => {
    const batch = await makeMockZipFile('批量委案.zip', [
      { path: '案件甲/方案甲.docx', bytes: new TextEncoder().encode('docA') },
      { path: '案件甲/技术交底书.doc', bytes: new TextEncoder().encode('baseA') },
      { path: '案件乙/方案乙.docx', bytes: new TextEncoder().encode('docB') },
      { path: '案件乙/技术交底书.doc', bytes: new TextEncoder().encode('baseB-longer') },
    ])

    const expanded = await expandUploadedFiles([batch])
    expect(expanded).toHaveLength(2)
    expect(expanded.map(f => f.name).sort()).toEqual(['案件乙.zip', '案件甲.zip'])
    expect(expanded.every(f => f.isArchiveBundle && f.sourceArchive === '批量委案.zip')).toBe(true)
    expect(expanded[0]?.archiveEntries).toHaveLength(2)
    expect(expanded[1]?.archiveEntries).toHaveLength(2)
  })

  it('unpacks flat multi-case batch ZIPs and distinguishes same-named files by fingerprint', async () => {
    const flatBatch = await makeMockZipFile('本周交底合集.zip', [
      { path: '一种配电网故障定位方法.docx', bytes: new TextEncoder().encode('a') },
      { path: '一种储能调度优化系统.docx', bytes: new TextEncoder().encode('b') },
    ])
    const expanded = await expandUploadedFiles([flatBatch])
    expect(expanded).toHaveLength(2)
    expect(expanded.map(f => f.name).sort()).toEqual(['一种储能调度优化系统.docx', '一种配电网故障定位方法.docx'])
    expect(expanded.every(f => f.sourceArchive === '本周交底合集.zip')).toBe(true)

    const fp1 = computeUploadFingerprint('技术交底书.doc', new TextEncoder().encode('content-1'))
    const fp2 = computeUploadFingerprint('技术交底书.doc', new TextEncoder().encode('content-2'))
    const fp1Again = computeUploadFingerprint('技术交底书.doc', new TextEncoder().encode('content-1'))
    expect(fp1).not.toBe(fp2)
    expect(fp1).toBe(fp1Again)
  })
})

describe('yunnan-grid sales_user_id auto-fill', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  function parseBody(init?: RequestInit): Record<string, string> {
    if (init?.body instanceof FormData) {
      const call = init.body.get('Call')
      return { Call: typeof call === 'string' ? call : '' }
    }
    if (typeof init?.body === 'string') return Object.fromEntries(new URLSearchParams(init.body).entries())
    return {}
  }

  function jsonResp(data: unknown): Response {
    return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }

  it('fetches GetContactByCustomer and writes sales_user_id and sales_help_user_id into initial and final SaveApplyInfo', async () => {
    const saveApplyElements: string[] = []
    let saveCaseFeeRule: string | undefined
    let sawGetContactByCustomer = false
    const applyId = '22222222-2222-4222-8222-222222222222'
    const caseTypeId = '31D1A147-2931-43B5-94AE-B72B1525BA8A'

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = parseBody(init)
      if (params.Call === 'GetSearchFiles') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
      if (params.Call === 'GetProcessByTypeAP') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
      if (params.Call === 'GetGUID') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: applyId })
      if (params.Call === 'IPGetBasicData') {
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          CaseType: [{ case_type_id: caseTypeId, case_type_code: 'P', case_type: '专利' }],
          ApplyType: [{ apply_type_id: 'AT-INV', apply_type: '发明', case_type_id: caseTypeId }],
        })
      }
      if (params.Call === 'GetUserInfo') {
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, UserList: [{ id: 'U-YAN', name: '晏波' }] })
      }
      if (params.Call === 'LoadCustomer') {
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'CUST-YN', name: '云南电网' }] })
      }
      if (params.Call === 'GetContactByCustomer') {
        sawGetContactByCustomer = true
        return jsonResp({
          ClientInfo: { IsLogin: true, Status: true },
          salesinfo: [{ user_id: 'D10AA459-A0E6-4F3E-B8BF-7EDF360BCEA4', cn_name: '刘冰' }],
          saleshelpinfo: [{ user_id: 'HELP-001', cn_name: '助理甲' }],
          customerinfo: { introducer: '推荐人A', inside_introducer: '内部推荐人B' },
        })
      }
      if (params.Call === 'Initalization') {
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, CtrlProc: [{ ctrl_proc_id: 'CP-1', ctrl_proc: '案前检索' }] })
      }
      if (params.Call === 'LoadBusinessType') {
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, businesstype: [{ id: 'BT-1', code: 'CP', name: '普通新申请' }] })
      }
      if (params.Call === 'SaveApplyInfo') {
        saveApplyElements.push(params.Element || '')
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetCaseList') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
      if (params.Call === 'InitNewApplyCase') {
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: 'AC-1', GUIDTWO: 'C-1', dept_id: 'D-1' })
      }
      if (params.Call === 'GetUserDeptInfo') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, dept_id: 'D-1' })
      if (params.Call === 'SaveAgent' || params.Call === 'SaveUndertaker' || params.Call === 'SaveApplyCase' || params.Call === 'SaveRelation') {
        if (params.Call === 'SaveApplyCase') saveCaseFeeRule = params.agency_fee_rule
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
    })

    const receipt = await runYunnanGridEasyCreateProposalPageWorld(
      {
        businessKey: '云南电网::测试业务人员自动带出',
        patentTitle: '测试业务人员自动带出',
        patentType: '发明',
        applyTypeId: '',
        customerName: '云南电网',
        applicantNames: [],
        contactName: '',
        contactPhone: '',
        contactEmail: '',
        bindContact: false,
        agentName: '晏波',
        procName: '案前检索',
        dueDate: '2026-12-28',
        isEssenceExam: true,
        isAheadPub: true,
        isFeeReduce: false,
        remark: 'test',
      },
      []
    )

    expect(receipt.status).toBe('created')
    expect(sawGetContactByCustomer).toBe(true)
    expect(saveCaseFeeRule).toBe('')
    expect(saveApplyElements).toHaveLength(2)
    for (const xml of saveApplyElements) {
      expect(xml).toContain('&lt;sales_user_id&gt;D10AA459-A0E6-4F3E-B8BF-7EDF360BCEA4&lt;/sales_user_id&gt;')
      expect(xml).toContain('&lt;sales_help_user_id&gt;HELP-001&lt;/sales_help_user_id&gt;')
      expect(xml).toContain('&lt;introducer&gt;推荐人A&lt;/introducer&gt;')
      expect(xml).toContain('&lt;inside_introducer&gt;内部推荐人B&lt;/inside_introducer&gt;')
    }
    expect(receipt.steps.find(s => s.name === '读取动态字典与客户')?.detail).toContain('业务：刘冰')
  })

  it('falls back to window._UserModel.user_id when GetContactByCustomer returns no salesinfo', async () => {
    const saveApplyElements: string[] = []
    const applyId = '33333333-3333-4333-8333-333333333333'
    const caseTypeId = '31D1A147-2931-43B5-94AE-B72B1525BA8A'
    const win = window as unknown as { _UserModel?: Record<string, string> }
    const prevUserModel = win._UserModel
    win._UserModel = { user_id: 'ab1832b0-cc45-4feb-b9b4-13b98ca3b583', Name: '胡翼' }

    try {
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const params = parseBody(init)
        if (params.Call === 'GetSearchFiles') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        if (params.Call === 'GetProcessByTypeAP') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        if (params.Call === 'GetGUID') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: applyId })
        if (params.Call === 'IPGetBasicData') {
          return jsonResp({
            ClientInfo: { IsLogin: true, Status: true },
            CaseType: [{ case_type_id: caseTypeId, case_type_code: 'P', case_type: '专利' }],
            ApplyType: [{ apply_type_id: 'AT-INV', apply_type: '发明', case_type_id: caseTypeId }],
          })
        }
        if (params.Call === 'GetUserInfo') {
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, UserList: [{ id: 'U-YAN', name: '晏波' }] })
        }
        if (params.Call === 'LoadCustomer') {
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'CUST-YN', name: '云南电网' }] })
        }
        if (params.Call === 'GetContactByCustomer') {
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, salesinfo: [], saleshelpinfo: [] })
        }
        if (params.Call === 'Initalization') {
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, CtrlProc: [{ ctrl_proc_id: 'CP-1', ctrl_proc: '案前检索' }] })
        }
        if (params.Call === 'LoadBusinessType') {
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, businesstype: [{ id: 'BT-1', code: 'CP', name: '普通新申请' }] })
        }
        if (params.Call === 'SaveApplyInfo') {
          saveApplyElements.push(params.Element || '')
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        }
        if (params.Call === 'GetCaseList') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        if (params.Call === 'InitNewApplyCase') {
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: 'AC-2', GUIDTWO: 'C-2', dept_id: 'D-1' })
        }
        if (params.Call === 'GetUserDeptInfo') return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, dept_id: 'D-1' })
        if (params.Call === 'SaveAgent' || params.Call === 'SaveUndertaker' || params.Call === 'SaveApplyCase' || params.Call === 'SaveRelation') {
          return jsonResp({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        }
        return jsonResp({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
      })

      const receipt = await runYunnanGridEasyCreateProposalPageWorld(
        {
          businessKey: '云南电网::回退当前登录业务人员',
          patentTitle: '回退当前登录业务人员',
          patentType: '发明',
          applyTypeId: '',
          customerName: '云南电网',
          applicantNames: [],
          contactName: '',
          contactPhone: '',
          contactEmail: '',
          bindContact: false,
          agentName: '晏波',
          procName: '案前检索',
          dueDate: '2026-12-28',
          isEssenceExam: true,
          isAheadPub: true,
          isFeeReduce: false,
          remark: 'test',
        },
        []
      )

      expect(receipt.status).toBe('created')
      expect(saveApplyElements).toHaveLength(2)
      for (const xml of saveApplyElements) {
        expect(xml).toContain('&lt;sales_user_id&gt;ab1832b0-cc45-4feb-b9b4-13b98ca3b583&lt;/sales_user_id&gt;')
      }
      expect(receipt.steps.find(s => s.name === '读取动态字典与客户')?.detail).toContain('业务：胡翼')
    } finally {
      win._UserModel = prevUserModel
    }
  })
})

describe('yunnan-grid ghost state machine alignment with Geely', () => {
  it('syncWalStates marks completed WAL as unverified and forwards removed tombstones', async () => {
    const store = new Map<string, { revision: number; payload: Record<string, unknown> }>()
    const origin = 'http://183.36.43.66:88'
    const operator = 'op-1'
    const keyDone = '云南电网::已完成待核验'
    const keyRemoved = '云南电网::原站已删除'
    const scopeDone = JSON.stringify(['yunnan-grid-proposal', origin, operator, keyDone])
    const scopeRemoved = JSON.stringify(['yunnan-grid-proposal', origin, operator, keyRemoved])

    store.set(scopeDone, {
      revision: 1,
      payload: {
        state: 'completed',
        at: 1700000000000,
        progress: { phase: 'completed', writeStarted: true, applyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', caseVolume: 'PA26001CN' },
      },
    })
    store.set(scopeRemoved, {
      revision: 2,
      payload: {
        state: 'not-sent',
        at: 1700000001000,
        progress: { phase: 'init', writeStarted: false, originState: 'removed' },
      },
    })

    const handler = createYunnanGridProposalAutomationHandler({
      extensionId: 'ext-id',
      journal: async req => {
        if (req.op === 'get') {
          const hit = store.get(req.scope ?? '')
          return hit ? { ok: true, revision: hit.revision, payload: hit.payload } : { ok: true, revision: 0, payload: null }
        }
        return { ok: true, revision: 1 }
      },
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyTabId: null,
        easyOrigin: origin,
        operatorId: operator,
        displayName: '胡翼',
        mode: 'live',
      }) as never,
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      executeScript: async () => [{ result: {} }],
    })

    const reply = (await handler(
      { channel: YUNNAN_GRID_PROPOSAL_CHANNEL, action: 'syncWalStates', businessKeys: [keyDone, keyRemoved] },
      { id: 'ext-id', url: 'chrome-extension://ext-id/app.html' }
    )) as { ok: true; receipts: Record<string, Record<string, unknown>> }

    expect(reply.ok).toBe(true)
    expect(reply.receipts[keyDone]).toMatchObject({
      status: 'created',
      originState: 'unverified',
      caseVolume: 'PA26001CN',
    })
    expect(reply.receipts[keyRemoved]).toMatchObject({
      status: 'failed',
      originState: 'removed',
      confirmedAbsent: true,
      writeStarted: false,
      retryable: true,
    })
  })

  it('verifyProposal releases both proposal WAL and submit WAL when origin proposal is deleted', async () => {
    const store = new Map<string, { revision: number; payload: Record<string, unknown> }>()
    const origin = 'http://183.36.43.66:88'
    const operator = 'op-1'
    const businessKey = '云南电网::草稿已删'
    const applyId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const propScope = JSON.stringify(['yunnan-grid-proposal', origin, operator, businessKey])
    const subScope = JSON.stringify(['yunnan-grid-proposal-submit', origin, operator, applyId.toLowerCase()])

    store.set(propScope, {
      revision: 3,
      payload: { state: 'completed', at: 1700000000000, progress: { phase: 'completed', writeStarted: true, applyId } },
    })
    store.set(subScope, {
      revision: 4,
      payload: { state: 'completed', at: 1700000000000, progress: { phase: 'completed', writeStarted: true, applyId, businessKey } },
    })

    const handler = createYunnanGridProposalAutomationHandler({
      extensionId: 'ext-id',
      journal: async req => {
        const key = req.scope ?? ''
        if (req.op === 'get') {
          const hit = store.get(key)
          return hit ? { ok: true, revision: hit.revision, payload: hit.payload } : { ok: true, revision: 0, payload: null }
        }
        if (req.op === 'put') {
          const prev = store.get(key)
          const nextRev = (prev?.revision ?? 0) + 1
          store.set(key, { revision: nextRev, payload: req.payload as Record<string, unknown> })
          return { ok: true, revision: nextRev }
        }
        return { ok: true, revision: 0 }
      },
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyTabId: 77,
        easyOrigin: origin,
        operatorId: operator,
        displayName: '胡翼',
        mode: 'live',
      }) as never,
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      executeScript: async () => [
        {
          result: {
            ok: true,
            state: {
              applyId,
              proposalExists: false,
              patentName: '',
              contactNames: [],
              inventorNames: [],
              applicantNames: [],
              subcase: null,
              fileNames: [],
            },
          },
        },
      ],
    })

    const reply = (await handler(
      { channel: YUNNAN_GRID_PROPOSAL_CHANNEL, action: 'verifyProposal', businessKey, patentTitle: '草稿已删', applyId },
      { id: 'ext-id', url: 'chrome-extension://ext-id/app.html' }
    )) as { ok: true; receipt: { originState: string; confirmedAbsent: boolean } }

    expect(reply.ok).toBe(true)
    expect(reply.receipt.originState).toBe('removed')
    expect(reply.receipt.confirmedAbsent).toBe(true)
    expect(store.get(propScope)?.payload).toMatchObject({
      state: 'not-sent',
      progress: { originState: 'removed', writeStarted: false },
    })
    expect(store.get(subScope)?.payload).toMatchObject({
      state: 'not-sent',
      progress: { writeStarted: false },
    })
  })

  it('parseYunnanGridProposalDeskSnapshot resets interrupted checking status back to pending', () => {
    const snap = parseYunnanGridProposalDeskSnapshot({
      version: 1,
      items: [
        {
          id: 'yn-1',
          businessKey: '云南电网::测试',
          patentTitle: '测试',
          customerName: '云南电网',
          checkStatus: 'checking',
          checkMessage: '查重中…',
        },
      ],
      selectedIds: [],
      receipts: {},
    })
    expect(snap?.items[0]?.checkStatus).toBe('pending')
    expect(snap?.items[0]?.checkMessage).toBe('待查重')
  })
})
