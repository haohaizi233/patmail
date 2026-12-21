import { configure, Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js'
import { describe, expect, it } from 'vitest'
import { buildYunnanGridEasyDuplicateSearchParams } from '../../src/background/yunnan-grid-proposal-page-world'
import type { YunnanGridParsedFileMeta } from '../../src/shared/yunnan-grid-proposal-channel'
import {
  buildSearchReportDocxBytes,
  buildSearchReportFileName,
  extractDisclosureDocxMeta,
  isLikelyWindowsFilePathText,
} from '../../src/workflow/yunnan-grid-docx'
import {
  buildYunnanGridCaseRemark,
  computeYunnanGridDueDate,
  matchYunnanGridFilesToItems,
  buildYunnanGridBusinessKey,
  normalizeYunnanGridPatentType,
  parseYunnanGridWechatBatch,
  splitApplicantNames,
  YUNNAN_GRID_DEFAULT_AGENT_NAME,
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

  it('computes due date as today + 3 days rolling weekends to Monday', () => {
    // Wednesday 2026-12-23 + 3 = Saturday 2026-12-26 -> Monday 2026-12-28
    expect(computeYunnanGridDueDate(new Date(2026, 11, 23), 3)).toBe('2026-12-28')
    // Thursday 2026-12-24 + 3 = Sunday 2026-12-27 -> Monday 2026-12-28
    expect(computeYunnanGridDueDate(new Date(2026, 11, 24), 3)).toBe('2026-12-28')
    // Friday 2026-12-25 + 3 = Monday 2026-12-28
    expect(computeYunnanGridDueDate(new Date(2026, 11, 25), 3)).toBe('2026-12-28')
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
