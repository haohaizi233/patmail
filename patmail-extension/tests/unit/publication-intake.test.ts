import { describe, expect, it } from 'vitest'
import {
  buildPublicationCsv,
  buildPublicationTsv,
  extractSenderDomain,
  extractTopReplyText,
  mergeAttachmentPublicationResults,
  normalizePublicationDate,
  normalizePublicationNo,
  parsePublicationFromText,
  parsePublicationLlmJson,
  preFilterExmailListRow,
  scorePublicationEmailCandidate,
  shouldInspectPdfAttachment,
  shouldInvokeTextLlmFallback,
  type PublicationAttachmentAnalysis,
} from '../../src/workflow/publication-intake'

const SAMPLE_USPTO_NOTICE_TEXT = `
UNITED STATES PATENT AND TRADEMARK OFFICE
APPLICATION NUMBER: 19/082,464
FILING OR 371(C) DATE: 03/18/2025
FIRST NAMED APPLICANT: Huajun YAO
ATTY. DOCKET NO./TITLE: P-25HC1727US
CONFIRMATION NO. 2539
PUBLICATION NOTICE
Date Mailed: 09/25/2025
Title: PRESS-TYPE CUP LID AND NOZZLE CUP
Publication No. US-2025-0296743-A1
Publication Date: 09/25/2025
NOTICE OF PUBLICATION OF APPLICATION
`

const SAMPLE_USPTO_PUB_FRONT_TEXT = `
US 20250296743A1
(19) United States
(12) Patent Application Publication
(10) Pub. No.: US 2025/0296743 A1
(43) Pub. Date: Sep. 25, 2025
(54) PRESS-TYPE CUP LID AND NOZZLE CUP
(71) Applicant: EVERICH AND TOMIC HOUSEWARES CO., LTD.
(21) Appl. No.: 19/082,464
(22) Filed: Mar. 18, 2025
`

describe('publication-intake domain logic', () => {
  it('strips quoted Chinese and English thread history from top reply', () => {
    const cnThread = [
      'Dear Colleagues,',
      'We received the Publication Notice for this case.',
      '发件人: Docket-WB <docket@westbridgeip.com>',
      '发送时间: 2026年12月10日 13:57',
      'We received the Issue Notification earlier.',
    ].join('\n')
    expect(extractTopReplyText(cnThread)).toBe(
      'Dear Colleagues,\nWe received the Publication Notice for this case.'
    )

    const enThread = [
      'Please find attached the official document.',
      '-----Original Message-----',
      'From: someone@example.com',
      'Old history text',
    ].join('\n')
    expect(extractTopReplyText(enThread)).toBe('Please find attached the official document.')
  })

  it('scores external thread with PDF and case ref even when subject lacks Publication', () => {
    const score = scorePublicationEmailCandidate({
      subject: '回复: RE: U.S. Utility Application 19/082,464 | Your Ref.: P-25HC1727US | CENFO Ref: PA2510188CN-US',
      sender: 'Docket-WB <docket@westbridgeip.com>',
      topReplyText: 'Please see attached official document.',
      attachmentNames: ['Communication.pdf'],
    })
    expect(score.shouldInspectPdf).toBe(true)
    expect(score.priority).toBe('normal')
    expect(score.inferredAppNos).toContain('19/082,464')
    expect(score.inferredDocketNos).toContain('P-25HC1727US')
  })

  it('skips internal domains or emails without PDF attachments', () => {
    expect(
      scorePublicationEmailCandidate({
        subject: 'Publication Notice P-25HC1727US',
        sender: 'someone@centips.com',
        topReplyText: 'FYI',
        attachmentNames: ['notice.pdf'],
      }).shouldInspectPdf
    ).toBe(false)

    expect(
      scorePublicationEmailCandidate({
        subject: 'Publication Notice P-25HC1727US',
        sender: 'docket@westbridgeip.com',
        topReplyText: 'FYI',
        attachmentNames: ['table.xlsx'],
      }).shouldInspectPdf
    ).toBe(false)
  })

  it('normalizes publication numbers and dates across USPTO variants', () => {
    expect(normalizePublicationNo('US 2025/0296743 A1')).toBe('US-2025-0296743-A1')
    expect(normalizePublicationNo('US20250296743A1')).toBe('US-2025-0296743-A1')
    expect(normalizePublicationNo('US-2025-0296743-A1')).toBe('US-2025-0296743-A1')

    expect(normalizePublicationDate('09/25/2025')).toBe('2025-09-25')
    expect(normalizePublicationDate('Sep. 25, 2025')).toBe('2025-09-25')
    expect(normalizePublicationDate('September 25, 2025')).toBe('2025-09-25')
    expect(normalizePublicationDate('2025年9月25日')).toBe('2025-09-25')
    expect(normalizePublicationDate('2025/09/25')).toBe('2025-09-25')
  })

  it('parses USPTO Publication Notice and Patent Application Publication front page', () => {
    const notice = parsePublicationFromText(SAMPLE_USPTO_NOTICE_TEXT, 'notice.pdf')
    expect(notice.isPublication).toBe(true)
    expect(notice.country).toBe('US')
    expect(notice.docKind).toBe('publication_notice')
    expect(notice.publicationNo).toBe('US-2025-0296743-A1')
    expect(notice.publicationDate).toBe('2025-09-25')
    expect(notice.applicationNo).toBe('19/082,464')
    expect(notice.docketNo).toBe('P-25HC1727US')
    expect(notice.title).toBe('PRESS-TYPE CUP LID AND NOZZLE CUP')
    expect(notice.missingFields).toEqual([])

    const front = parsePublicationFromText(SAMPLE_USPTO_PUB_FRONT_TEXT, 'pub.pdf')
    expect(front.isPublication).toBe(true)
    expect(front.docKind).toBe('patent_publication')
    expect(front.publicationNo).toBe('US-2025-0296743-A1')
    expect(front.publicationDate).toBe('2025-09-25')
    expect(front.applicationNo).toBe('19/082,464')
    expect(front.title).toBe('PRESS-TYPE CUP LID AND NOZZLE CUP')
  })

  it('parses fenced LLM JSON and normalizes fields', () => {
    const parsed = parsePublicationLlmJson(`\`\`\`json
{
  "isPublication": true,
  "country": "us",
  "docKind": "publication_notice",
  "publicationNo": "US 2025/0296743 A1",
  "publicationDate": "Sep. 25, 2025",
  "applicationNo": "19/082,464",
  "docketNo": "P-25HC1727US",
  "title": "PRESS-TYPE CUP LID AND NOZZLE CUP",
  "confidence": 0.94,
  "reason": "USPTO 公开通知书"
}
\`\`\``)
    expect(parsed.isPublication).toBe(true)
    expect(parsed.country).toBe('US')
    expect(parsed.publicationNo).toBe('US-2025-0296743-A1')
    expect(parsed.publicationDate).toBe('2025-09-25')
    expect(parsed.confidence).toBe(0.94)
  })

  it('confirms matching dual PDFs and flags conflicting publication numbers/dates', () => {
    const baseMail = {
      mailid: 'm1',
      subject: 'Test Mail',
      sender: 'docket@westbridgeip.com',
      senderDomain: 'westbridgeip.com',
      sentAt: 1700000000000,
      sentTimeText: '2025-09-25 10:00',
      topReplyText: 'Attached.',
    }

    const att1: PublicationAttachmentAnalysis = {
      fileName: 'notice.pdf',
      href: 'https://exmail.qq.com/1',
      pdfKind: 'image',
      meaningfulChars: 0,
      detectMethod: 'llm-vision',
      parsed: parsePublicationFromText(SAMPLE_USPTO_NOTICE_TEXT),
    }
    const att2Match: PublicationAttachmentAnalysis = {
      fileName: 'pub.pdf',
      href: 'https://exmail.qq.com/2',
      pdfKind: 'image',
      meaningfulChars: 0,
      detectMethod: 'llm-vision',
      parsed: parsePublicationFromText(SAMPLE_USPTO_PUB_FRONT_TEXT),
    }

    const confirmed = mergeAttachmentPublicationResults(baseMail, [att1, att2Match])
    expect(confirmed.reviewStatus).toBe('confirmed')
    expect(confirmed.reviewNote).toContain('2 份附件交叉校验一致')

    const att2Conflict: PublicationAttachmentAnalysis = {
      ...att2Match,
      parsed: {
        ...att2Match.parsed,
        publicationNo: 'US-2025-9999999-A1',
      },
    }
    const conflicted = mergeAttachmentPublicationResults(baseMail, [att1, att2Conflict])
    expect(conflicted.reviewStatus).toBe('conflict')
    expect(conflicted.reviewNote).toContain('公开号不一致')

    const csv = buildPublicationCsv([confirmed])
    expect(csv.startsWith('\uFEFF')).toBe(true)
    expect(csv).toContain('"19/082,464"')
    expect(csv).toContain('US-2025-0296743-A1')

    const tsv = buildPublicationTsv([confirmed])
    expect(tsv).toContain('US-2025-0296743-A1\t2025-09-25')
  })

  it('pre-filters obvious non-publication subjects while keeping generic US threads', () => {
    const skipSubjects = [
      '【官方期限2027-01-16】关于转达-PA2410164CN-US-18/618,026-第二次OA答复一撰事宜-深圳市普瑞美泰环保科技有限公司',
      'NOTICE OF GRANT: Multiple Industrial Design Application in Malaysia',
      '[Intention to Grant] European patent application 23 189 374.4',
      'CENFO Intellectual Property 恒程知识产权 - Outstanding invoice (OVERDUE)',
      '【商标审查意见答复提交汇报】TOPOAK - TY240376CN-US',
      'SE CLEAR REPORT: Industrial Design Application',
      'Re: 【签字文件】关于：美的 - 巴西外观签字文件转达事宜',
      '转让报告: [NIPC] Y/R: TA250252CN-KR',
    ]
    for (const subject of skipSubjects) {
      expect(
        preFilterExmailListRow({
          subject,
          sender: 'docket@example.com',
          senderDomain: 'example.com',
          hasAttachment: true,
        }).keep,
        subject
      ).toBe(false)
    }

    expect(
      preFilterExmailListRow({
        subject: '回复: RE: U.S. Utility Application 19/082,464 | Your Ref.: P-25HC1727US | CENFO Ref: PA2510188CN-US',
        sender: 'Docket-WB <docket@westbridgeip.com>',
        senderDomain: 'westbridgeip.com',
        hasAttachment: true,
      }).keep
    ).toBe(true)

    expect(
      preFilterExmailListRow({
        subject: 'Publication Notice - P-25HC1727US',
        sender: 'docket@westbridgeip.com',
        senderDomain: 'westbridgeip.com',
        hasAttachment: true,
      }).keep
    ).toBe(true)
  })

  it('skips non-publication PDF filenames and gates text-LLM fallback', () => {
    expect(shouldInspectPdfAttachment('Outstanding_Invoice.pdf')).toBe(false)
    expect(shouldInspectPdfAttachment('OA1_Draft_Response.pdf')).toBe(false)
    expect(shouldInspectPdfAttachment('对比文件1.pdf')).toBe(false)
    expect(shouldInspectPdfAttachment('P-25HC1727US-Publication Notice.pdf')).toBe(true)
    expect(shouldInspectPdfAttachment('Communication.pdf')).toBe(true)

    expect(shouldInvokeTextLlmFallback('INVOICE #2026-001 Total Due: $500.00', 'inv.pdf')).toBe(false)
    expect(shouldInvokeTextLlmFallback('United States Patent Application Publication No. US 2025/0296743 A1', 'doc.pdf')).toBe(true)
  })

  it('rejects OA cited prior art (CDP real-world regression: US-2007-0095637-A1)', () => {
    const oaMail = {
      mailid: 'oa-1',
      subject: '【官方期限2027-01-16】关于转达-PA2410164CN-US-18/618,026-第二次OA答复一撰事宜-深圳市普瑞美泰环保科技有限公司',
      sender: 'panweizhuo@hcipi.com',
      senderDomain: 'hcipi.com',
      sentAt: Date.UTC(2026, 11, 20),
      sentTimeText: '2026-12-20 10:00',
      topReplyText: '随附对比文件供答复审查意见参考。',
    }
    const priorArtAtt: PublicationAttachmentAnalysis = {
      fileName: 'D1.pdf',
      href: 'https://exmail.qq.com/d1',
      pdfKind: 'text',
      meaningfulChars: 800,
      detectMethod: 'rule',
      parsed: {
        isPublication: true,
        country: 'US',
        docKind: 'patent_publication',
        publicationNo: 'US-2007-0095637-A1',
        publicationDate: '2007-05-03',
        applicationNo: '11/263,559',
        docketNo: '',
        title: 'Prior art device',
        confidence: 0.96,
        missingFields: [],
        reason: '命中 USPTO Patent Application Publication 首页文字特征',
      },
    }

    const result = mergeAttachmentPublicationResults(oaMail, [priorArtAtt])
    expect(result.reviewStatus).toBe('not-publication')
    expect(result.publicationNo).toBe('')
    expect(result.reviewNote).toContain('疑似对比文件')
  })
})

describe('publication-intake prefilter and normalization branches', () => {
  it('skips rows without attachments and internal domains', () => {
    expect(
      preFilterExmailListRow({ subject: 'Publication Notice', sender: 'a@b.com', senderDomain: 'b.com', hasAttachment: false })
    ).toEqual({ keep: false, skipReason: '无附件' })

    expect(
      preFilterExmailListRow({ subject: 'Publication Notice', sender: 'a@centips.com', senderDomain: 'centips.com', hasAttachment: true })
    ).toEqual({ keep: false, skipReason: '内部域名' })

    expect(
      preFilterExmailListRow({ subject: 'Publication Notice', sender: 'a@mail.centips.com', senderDomain: '', hasAttachment: true })
    ).toEqual({ keep: false, skipReason: '内部域名' })

    expect(
      preFilterExmailListRow(
        { subject: 'Publication Notice', sender: 'a@partner.io', senderDomain: 'partner.io', hasAttachment: true },
        ['partner.io']
      )
    ).toEqual({ keep: false, skipReason: '内部域名' })

    expect(
      preFilterExmailListRow({ subject: 'Publication Notice', sender: 'no-domain-sender', senderDomain: '', hasAttachment: true }).keep
    ).toBe(true)
  })

  it('rejects non-PDF attachments but keeps publication overrides', () => {
    expect(shouldInspectPdfAttachment('notice.docx')).toBe(false)
    expect(shouldInspectPdfAttachment(' Publication Notice.TXT ')).toBe(false)
    expect(shouldInspectPdfAttachment('对比文件-公布公开声明.pdf')).toBe(true)
  })

  it('returns empty date for invalid publication dates', () => {
    expect(normalizePublicationDate('2025-02-30')).toBe('')
    expect(normalizePublicationDate('13/40/2025')).toBe('')
    expect(normalizePublicationDate('not a date')).toBe('')
    expect(normalizePublicationDate('')).toBe('')
  })

  it('extracts sender domains case-insensitively and tolerates missing ones', () => {
    expect(extractSenderDomain('Docket-WB <Docket@WestBridgeIP.com>')).toBe('westbridgeip.com')
    expect(extractSenderDomain('plain address')).toBe('')
  })

  it('falls back to a bare US application number and keeps empty when absent', () => {
    const bare = parsePublicationFromText(
      'UNITED STATES PATENT AND TRADEMARK OFFICE\nPUBLICATION NOTICE\nApp 19/082,464 published',
      'n.pdf'
    )
    expect(bare.applicationNo).toBe('19/082,464')
    const none = parsePublicationFromText('UNITED STATES PATENT AND TRADEMARK OFFICE\nPUBLICATION NOTICE without numbers', 'n.pdf')
    expect(none.applicationNo).toBe('')
  })
})
