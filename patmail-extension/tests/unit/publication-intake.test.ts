import { describe, expect, it } from 'vitest'
import {
  buildPublicationCsv,
  buildPublicationTsv,
  extractTopReplyText,
  mergeAttachmentPublicationResults,
  normalizePublicationDate,
  normalizePublicationNo,
  parsePublicationFromText,
  parsePublicationLlmJson,
  scorePublicationEmailCandidate,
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
})
