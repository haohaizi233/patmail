import { describe, expect, it } from 'vitest'
import {
  buildPublicationCsv,
  buildPublicationTsv,
  classifyEmailBeforePdfDownload,
  extractPubNoFromFileName,
  extractSenderDomain,
  extractTopReplyText,
  mergeAttachmentPublicationResults,
  normalizePublicationDate,
  normalizePublicationNo,
  parsePublicationFromEmailBody,
  parsePublicationFromText,
  parsePublicationLlmJson,
  preFilterExmailListRow,
  scorePublicationEmailCandidate,
  shouldInspectPdfAttachment,
  shouldInvokeTextLlmFallback,
  sortPublicationPdfAttachments,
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

describe('publication-intake live-audit regressions', () => {
  it('extracts pub no from labeled filenames and tolerates size suffix', () => {
    expect(extractPubNoFromFileName('PUBLICATION 20260407810.pdf')).toBe('US-2026-0407810-A1')
    expect(extractPubNoFromFileName('US20260332956A1.pdf (2.29M)')).toBe('US-2026-0332956-A1')
  })

  it('normalizes natural-language docKind and rejects empty LLM output', () => {
    const parsed = parsePublicationLlmJson(
      '{"isPublication":true,"docKind":"Notice of Publication of Application","publicationNo":"US-2026-0332956-A1","publicationDate":"2026-10-22","confidence":0.99}'
    )
    expect(parsed.docKind).toBe('publication_notice')
    expect(() => parsePublicationLlmJson('  ')).toThrow(SyntaxError)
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

  it('recognizes all 3 US law firm patterns (Westbridge, Fideli Law, Hauptman Ham)', () => {
    // 1. Westbridge: generic thread subject, publication cue ONLY in top reply + Notice filename
    const wbPub = classifyEmailBeforePdfDownload({
      subject: 'RE: RE: U.S. Utility Application 19/082,464 | Your Ref.: P-25HC1727US | CENFO Ref: PA2510188CN-US',
      sender: 'Docket-WB <docket@westbridgeip.com>',
      topReplyText: 'Dear Sally, 关于题述申请，我们收到了官方的公开通知，另外我们同时从网上下载了公开文本。',
      attachmentNames: ['P-25HC1727US-Patent Application Publication.pdf', 'P-25HC1727US-Notice of Publication.PDF'],
    })
    expect(wbPub.shouldInspectPdf).toBe(true)
    expect(wbPub.hasStrongPubCue).toBe(true)

    // Westbridge eGrant / Issue Notification on the EXACT same thread MUST be skipped
    const wbEgrant = classifyEmailBeforePdfDownload({
      subject: '回复: RE: U.S. Utility Application 19/082,464 | Your Ref.: P-25HC1727US | CENFO Ref: PA2510188CN-US',
      sender: 'Docket-WB <docket@westbridgeip.com>',
      topReplyText: '关于题述申请，我们收到了USPTO下发的eGrant Notification并下载了电子证书。',
      attachmentNames: ['P-25HC1727US-Egrant Notification.PDF', 'P-25HC1727US-Patent Certificate.pdf'],
    })
    expect(wbEgrant.shouldInspectPdf).toBe(false)

    // 2. Fideli Law: body fast-path extracts pubNo & pubDate with zero PDF download
    const fideliParsed = parsePublicationFromEmailBody({
      subject: '[Report of Publication] Your Ref.:PA2610533PCT-US Our Ref.:CNF075WOUS10',
      topReplyText: [
        '题述美国专利申请已收到美国专利商标局（USPTO）下发的公开通知书，敬请查收。',
        'Publication No.【公开号】：US-2026-0384769-A1',
        'Publication Date【公开日】：2026-12-03',
      ].join('\n'),
      attachmentNames: ['PA2610533PCT-US CNF075WOUS10-Notice of Publication US-2026-0384769-A1.PDF'],
    })
    expect(fideliParsed).not.toBeNull()
    expect(fideliParsed?.publicationNo).toBe('US-2026-0384769-A1')
    expect(fideliParsed?.publicationDate).toBe('2026-12-03')
    expect(fideliParsed?.docketNo).toBe('PA2610533PCT-US')

    // 3. Hauptman Ham, LLP: sort puts small NTC.PUB first, extracts pubNo from filename & PA ref from subject
    const hhSorted = sortPublicationPdfAttachments([
      { name: 'US20260390568A1.pdf' },
      { name: '19752957 20261203 NTC.PUB67368981.pdf' },
    ])
    expect(hhSorted[0].name).toBe('19752957 20261203 NTC.PUB67368981.pdf')
    expect(extractPubNoFromFileName('US20260390568A1.pdf')).toBe('US-2026-0390568-A1')

    const hhMerged = mergeAttachmentPublicationResults(
      {
        mailid: 'hh-1',
        subject: '(RTC) Your Ref: PA2610571PCT-US - Our Ref: C6143-280 - Notice of Publication and Published Application',
        sender: 'tstepney@ipfirm.com',
        senderDomain: 'ipfirm.com',
        sentAt: Date.UTC(2026, 11, 7),
        sentTimeText: '2026-12-07 08:39',
        topReplyText: 'Attached are the Notice of Publication and Published Application for the referenced application.',
      },
      [
        {
          fileName: '19752957 20261203 NTC.PUB67368981.pdf',
          href: 'https://exmail.qq.com/hh1',
          pdfKind: 'image',
          meaningfulChars: 0,
          detectMethod: 'llm-vision',
          parsed: {
            isPublication: true,
            country: 'US',
            docKind: 'publication_notice',
            publicationNo: 'US-2026-0390568-A1',
            publicationDate: '2026-12-03',
            applicationNo: '19/752,957',
            docketNo: 'C6143-280',
            title: 'Test',
            confidence: 0.95,
            missingFields: [],
            reason: 'USPTO Publication Notice',
          },
        },
      ]
    )
    expect(hhMerged.docketNo).toBe('PA2610571PCT-US')
    expect(hhMerged.reviewStatus).toBe('confirmed')
  })

  it('eliminates 3-year historical false positives discovered via live CDP audit', () => {
    // Fideli Law: Request for Early Publication, Trademark, Statement of Grant of Protection, PCT/RO/132
    expect(
      classifyEmailBeforePdfDownload({
        subject: '【美国专利请求提前公开汇报】贵方卷号：PA2511362CN-US 我方卷号：CNF056CNUS10',
        sender: 'us-ip@fidelilaw.com',
        topReplyText: '请求提前公开文件已递交。',
        attachmentNames: ['CNF056CNUS10 REQUEST FOR EARLY PUBLICATION.pdf'],
      }).shouldInspectPdf
    ).toBe(false)

    expect(
      classifyEmailBeforePdfDownload({
        subject: '【证据获准汇报】FORLIFA - TA250056CN-US - CNF231US50',
        sender: 'us-tm@fidelilaw.com',
        topReplyText: '题述美国证据现已获准。',
        attachmentNames: ['FORLIFA美国商标新申请证据核准通知.pdf'],
      }).shouldInspectPdf
    ).toBe(false)

    expect(
      classifyEmailBeforePdfDownload({
        subject: '【Statement of Grant of Protection授予保护声明报告汇报】Your Ref.:PA2530816CN-HAGUE',
        sender: 'us-ip@fidelilaw.com',
        topReplyText: '授予保护声明报告。',
        attachmentNames: ['PA2530816CN-HAGUE-Statement of Grant of Protection.PDF'],
      }).shouldInspectPdf
    ).toBe(false)

    expect(
      classifyEmailBeforePdfDownload({
        subject: '【PCT/RO/132 communication答复提交汇报】贵方卷号：PA2601252PCT',
        sender: 'us-ip@fidelilaw.com',
        topReplyText: 'PCT/RO/132 response filed.',
        attachmentNames: ['Notice Response.pdf'],
      }).shouldInspectPdf
    ).toBe(false)

    // Westbridge: US Design Applications, Abandonment, Notice Regarding POA ("已经公开")
    expect(
      preFilterExmailListRow({
        subject: '回复: U.S. Design Application 30/064,108 | Your Ref.: D-26HC2849US',
        sender: 'docket@westbridgeip.com',
        senderDomain: 'westbridgeip.com',
        hasAttachment: true,
      }).keep
    ).toBe(false)

    expect(
      classifyEmailBeforePdfDownload({
        subject: 'U.S. Utility Application 19/193,562 | Your Ref.: P-26HC1877US',
        sender: 'docket@westbridgeip.com',
        topReplyText: '关于题述申请，我们收到了USPTO对新的POA的确认。由于这件申请已经公开，我们就不再发送之前的官方来往文件了。',
        attachmentNames: ['P-26HC1877US-Notice Regarding POA.pdf'],
      }).shouldInspectPdf
    ).toBe(false)

    expect(
      classifyEmailBeforePdfDownload({
        subject: 'U.S. Utility Application 18/447,571 | Your Ref.: P-23HC1436US',
        sender: 'docket@westbridgeip.com',
        topReplyText: '关于题述申请，我们收到了视撤通知书。',
        attachmentNames: ['P-23HC1436US-Notice of Abandonment.PDF'],
      }).shouldInspectPdf
    ).toBe(false)

    // Hauptman Ham: Post Allowance Review, Notice of Recordation, Expiration, Statement, Filing Receipt
    const hhNoise = [
      {
        subject: '(RTC) Our Ref: C6143-180 - Your Ref: PA2410356PCT-US - Post Allowance Review - Issue Fee due February 04, 2027',
        topReplyText: 'We have completed our post-allowance review.',
        attachmentNames: ['C6143-180_Post Allowance Review Letter.pdf'],
      },
      {
        subject: '(RTC) Our Ref: C6143-236 - Your Ref: PA2510422PCT-US - Notice of Recordation',
        topReplyText: 'Notice of Recordation received from USPTO.',
        attachmentNames: ['Notice.pdf'],
      },
      {
        subject: '(RTC); Your Ref. PA2110637PCT-US; Our Ref. C6143-068; Filing Receipt',
        topReplyText: 'Attached is the Official Filing Receipt. The projected publication date is January 6, 2022.',
        attachmentNames: ['Filing Receipt.pdf'],
      },
      {
        subject: 'Statement of Account - Hauptman Ham',
        topReplyText: 'Our records indicate an outstanding balance.',
        attachmentNames: ['Statement of Account.PDF'],
      },
    ]
    for (const item of hhNoise) {
      expect(
        classifyEmailBeforePdfDownload({
          ...item,
          sender: 'tstepney@ipfirm.com',
        }).shouldInspectPdf,
        item.subject
      ).toBe(false)
    }

    // Hauptman Ham 2025 bare 11-digit filename
    expect(extractPubNoFromFileName('20250196715.pdf')).toBe('US-2025-0196715-A1')
    expect(extractPubNoFromFileName('20250199338.pdf')).toBe('US-2025-0199338-A1')
  })

  it('eliminates all 4 remaining edge cases from the 21,320-email full-history audit', () => {
    // 1. Notice of New or Revised [Projected] Publication Date (all 3 firms: 33 WB + 6 Fideli + 1 HH)
    expect(
      classifyEmailBeforePdfDownload({
        subject: '回复: U.S. Utility Application 19/843,872 | Your Ref.: P-26HC5029US; CENFO Ref: PA2611359PCT-US',
        sender: 'docket@westbridgeip.com',
        topReplyText: '关于题述申请，我们收到了来自USPTO的Notice of New or Revised Publication Date，其中更新了本申请的预计公开日期。',
        attachmentNames: ['P-26HC5029US-Notice of New or Revised Publication Date.PDF'],
      }).shouldInspectPdf
    ).toBe(false)

    expect(
      classifyEmailBeforePdfDownload({
        subject: '【Notice of New or Revised Projected Publication Date(预计公布日期通知书)】贵方卷号：PA2611147PCT-US',
        sender: 'us-patent@fidelilaw.com',
        topReplyText: '随函附上本案有关预计公布日期（2026-11-05）的官文供您查阅。',
        attachmentNames: ['PA2611147PCT-US CNF077WOUS10-Notice of New or Revised Publication Date.PDF'],
      }).shouldInspectPdf
    ).toBe(false)

    expect(
      classifyEmailBeforePdfDownload({
        subject: '(RTC) Your Ref: PA2610572PCT-US - Our Ref: C6143-281 - Notice of Recordation and Notice of Revised Publication',
        sender: 'tstepney@ipfirm.com',
        topReplyText: 'You will find attached a Notice of Recordation. Also attached is a Notice of Revised Publication Date.',
        attachmentNames: ['19727518 20260911 NTC.PUB.DATE51192232.pdf', 'Notice.pdf'],
      }).shouldInspectPdf
    ).toBe(false)
    expect(shouldInspectPdfAttachment('19727518 20260911 NTC.PUB.DATE51192232.pdf')).toBe(false)
    expect(shouldInspectPdfAttachment('P-26HC5029US-Notice of New or Revised Publication Date.PDF')).toBe(false)

    // 2. Old Notice of Publication subject reused for IDS filing
    expect(
      classifyEmailBeforePdfDownload({
        subject: '(RTC) Your Ref: PA2410287PCT-US - Our Ref: C6143-182 - Notice of Publication and Published Application',
        sender: 'tstepney@ipfirm.com',
        topReplyText: 'In accordance with your instructions, attached please find a copy of the IDS filed with the USPTO.',
        attachmentNames: ['2025-04-23_EAR.pdf', 'F_IDS.pdf', 'INVOICE NO. 281511.pdf'],
      }).shouldInspectPdf
    ).toBe(false)
    expect(shouldInspectPdfAttachment('F_IDS.pdf')).toBe(false)
    expect(shouldInspectPdfAttachment('2025-04-23_EAR.pdf')).toBe(false)

    // 3. WO translation / inbound CN filing inquiries
    expect(
      classifyEmailBeforePdfDownload({
        subject: 'RE: RE: 【Public Comment】 | Your Ref: C6143-M1588 | CENFO Ref: PY2610475CN-US',
        sender: 'akendall@ipfirm.com',
        topReplyText: 'Please provide us with an English translation of the attached WO publication to proceed with the submission.',
        attachmentNames: ['5-WO2019016419A1.pdf'],
      }).shouldInspectPdf
    ).toBe(false)

    expect(
      classifyEmailBeforePdfDownload({
        subject: 'Potential new case to file in CN',
        sender: 'ysuo@ipfirm.com',
        topReplyText: 'We received an inquiry from a prospective client in Japan for filing applications in China.',
        attachmentNames: ['WO_2017_169826 A1.pdf'],
      }).shouldInspectPdf
    ).toBe(false)

    // 4. Real Corrected Published Application (A9) & historical 2019-2020 _NP.pdf MUST still be kept & prioritized!
    expect(
      classifyEmailBeforePdfDownload({
        subject: '(RTC) Your Ref: PA2311399PCT-US - Our Ref: C6143-158 - Notice of Publication and Corrected Published Application',
        sender: 'tstepney@ipfirm.com',
        topReplyText: 'Attached is the Notice of Publication and Corrected Published Application for the referenced application.',
        attachmentNames: ['18403981 20240715 NTC.PUB85262897.pdf', 'US20240235013A9.pdf'],
      }).shouldInspectPdf
    ).toBe(true)

    expect(
      sortPublicationPdfAttachments([
        { name: 'Other.pdf' },
        { name: '2020-08-27_NP.pdf' },
      ])[0].name
    ).toBe('2020-08-27_NP.pdf')
  })

  it('prefers PDF result with applicationNo over email body cross-check and verifies consistency', () => {
    const baseMail = {
      mailid: 'm-fideli',
      subject: '[Report of Publication] Your Ref.:PA2610533PCT-US Our Ref.:CNF075WOUS10',
      sender: 'patent@fidelilaw.com',
      senderDomain: 'fidelilaw.com',
      sentAt: 1764800000000,
      sentTimeText: '2026-12-04 15:59',
      topReplyText: 'Publication No.【公开号】：US-2026-0384769-A1\nPublication Date【公开日】：2026-12-03',
    }

    const bodyCrossCheck: PublicationAttachmentAnalysis = {
      fileName: '邮件正文',
      href: '',
      pdfKind: 'unknown',
      meaningfulChars: baseMail.topReplyText.length,
      detectMethod: 'rule',
      parsed: {
        isPublication: true,
        country: 'US',
        docKind: 'publication_notice',
        publicationNo: 'US-2026-0384769-A1',
        publicationDate: '2026-12-03',
        applicationNo: '',
        docketNo: 'PA2610533PCT-US',
        title: '',
        confidence: 0.96,
        missingFields: [],
        reason: '邮件正文含公开号与公开日（与 PDF 交叉校验）',
      },
    }

    const pdfVision: PublicationAttachmentAnalysis = {
      fileName: 'PA2610533PCT-US CNF075WOUS10-Notice of Publication US-2026-0384769-A1.PDF',
      href: 'https://exmail.qq.com/download/1',
      pdfKind: 'image',
      meaningfulChars: 0,
      detectMethod: 'llm-vision',
      parsed: {
        isPublication: true,
        country: 'US',
        docKind: 'publication_notice',
        publicationNo: 'US-2026-0384769-A1',
        publicationDate: '2026-12-03',
        applicationNo: '19/123,456',
        docketNo: 'PA2610533PCT-US',
        title: 'TEST PATENT',
        confidence: 0.92,
        missingFields: [],
        reason: 'USPTO 公开通知书',
      },
    }

    // 1. Consistent PDF + email body -> PDF wins as primary, applicationNo filled, confirmed
    const merged = mergeAttachmentPublicationResults(baseMail, [pdfVision, bodyCrossCheck])
    expect(merged.pdfKind).toBe('image')
    expect(merged.detectMethod).toBe('llm-vision')
    expect(merged.applicationNo).toBe('19/123,456')
    expect(merged.publicationNo).toBe('US-2026-0384769-A1')
    expect(merged.publicationDate).toBe('2026-12-03')
    expect(merged.reviewStatus).toBe('confirmed')
    expect(merged.reviewNote).toContain('邮件正文交叉校验一致')

    // 2. Conflicting publicationNo or publicationDate -> conflict
    const conflicted = mergeAttachmentPublicationResults(baseMail, [
      {
        ...pdfVision,
        parsed: { ...pdfVision.parsed, publicationNo: 'US-2026-9999999-A1' },
      },
      bodyCrossCheck,
    ])
    expect(conflicted.reviewStatus).toBe('conflict')
    expect(conflicted.reviewNote).toContain('公开号不一致')

    // 3. PDF failed -> falls back to email body values
    const pdfFailed: PublicationAttachmentAnalysis = {
      ...pdfVision,
      detectMethod: 'rule',
      error: '下载失败',
      parsed: {
        isPublication: false,
        country: '',
        docKind: 'unknown',
        publicationNo: '',
        publicationDate: '',
        applicationNo: '',
        docketNo: '',
        title: '',
        confidence: 0,
        missingFields: ['publicationNo', 'publicationDate'],
        reason: '下载失败',
      },
    }
    const fallback = mergeAttachmentPublicationResults(baseMail, [pdfFailed, bodyCrossCheck])
    expect(fallback.publicationNo).toBe('US-2026-0384769-A1')
    expect(fallback.publicationDate).toBe('2026-12-03')
    expect(fallback.applicationNo).toBe('')
    expect(fallback.reviewStatus).toBe('confirmed')
  })
})
