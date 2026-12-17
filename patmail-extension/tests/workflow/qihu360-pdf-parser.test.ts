import { MessageChannel } from 'node:worker_threads'
import { describe, expect, it, vi } from 'vitest'
import {
  extract360TaskFieldsFromPdfText,
  extractPdfTextFromBytes,
  format360DesignBriefText,
  normalize360OpenNo,
  parse360AcceptanceInfoFromText,
  parse360DateFromText,
  parse360OpenNoFromText,
  parse360ReviewRoundFromText,
  parse360YearFromText,
} from '../../src/workflow/qihu360-pdf-parser'
import type { Qihu360TransferTask } from '../../src/workflow/qihu360-transfer'

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument({ data }: { data: Uint8Array }) {
    const { port1, port2 } = new MessageChannel()
    try {
      port1.postMessage(data, [data.buffer as ArrayBuffer])
    } finally {
      port1.close()
      port2.close()
    }
    return {
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({ getTextContent: async () => ({ items: [{ str: 'PDF text' }] }) }),
      }),
      destroy: async () => {},
    }
  },
}))

function makeTask(overrides: Partial<Qihu360TransferTask>): Qihu360TransferTask {
  return {
    taskKey: 'general:f1',
    branch: 'general',
    branchLabel: '普通官文分支',
    targetAction: '1409 → btnFileUpload (Office/OfficeFileUpload)',
    workClass: '普通通知书',
    customerVolume: 'P20260001',
    caseVolume: 'PA260001CN',
    applicationNo: '202610000001.1',
    applicationType: '发明',
    caseName: '测试专利',
    fileDescription: '办理登记手续通知书',
    fileName: '办理登记手续通知书.pdf',
    fileStatus: 'UN',
    targetNoticeType: '办理登记手续通知书',
    requiredFields: ['REGPAYYEAR', 'REGISTERDATE'],
    officialPostDate: '2026-10-20',
    uploadTime: '2026-10-20',
    reviewRound: null,
    isDesignCase: false,
    fileId: 'f1',
    fileNo: 'FN001',
    ...overrides,
  }
}

describe('qihu360-pdf-parser', () => {
  it('preserves PDF bytes for upload after PDF.js transfers its input to a worker', async () => {
    const bytes = new Uint8Array([37, 80, 68, 70])
    expect(await extractPdfTextFromBytes(bytes)).toBe('PDF text')
    expect(Array.from(bytes)).toEqual([37, 80, 68, 70])
  })

  it('parses review round, fee year, open no, and dates from spaced PDF text', () => {
    expect(parse360ReviewRoundFromText('第 二 次 审 查 意 见 通 知 书')).toBe(2)
    expect(parse360ReviewRoundFromText('第 12 次审查意见通知书')).toBe(12)
    expect(parse360YearFromText('请缴纳 第 3 年 度 年 费')).toBe(3)
    expect(parse360OpenNoFromText('申 请 公 布 号 ： CN118000123A')).toBe('CN118000123A')
    expect(parse360DateFromText('发 文 日 ： 2026 年 7 月 5 日')).toBe('2026-07-05')
    expect(parse360DateFromText('授 权 公 告 日 ： 2026 年 11 月 12 日', ['授权公告日'])).toBe('2026-11-12')
  })

  it('normalizes a spaced publication number and rejects unrelated values', () => {
    expect(normalize360OpenNo(' cn 123270501 a ')).toBe('CN123270501A')
    expect(normalize360OpenNo('202611382077.9')).toBe('')
    expect(normalize360OpenNo('42卷5002期')).toBe('')
  })

  it('falls back to EASY pub_no when the publication notice PDF omits the publication number', () => {
    const task = makeTask({
      customerVolume: 'P20260172',
      fileDescription: '发明专利申请公布通知书',
      requiredFields: ['OPENNO', 'OPENDATE'],
      officialPostDate: '2026-12-11',
      publicationNo: 'CN 123270501 A',
    })
    const parsed = extract360TaskFieldsFromPdfText(
      task,
      '申请号或专利号：202611382077.9 在42卷5002期2026年12月11日专利公报上予以公布。',
      '发明专利申请公布通知书.pdf'
    )
    expect(parsed.fieldValues).toEqual({ OPENNO: 'CN123270501A', OPENDATE: '2026-12-11' })
    expect(parsed.missingFields).toEqual([])

    const pdfFirst = extract360TaskFieldsFromPdfText(
      { ...task, publicationNo: 'CN999999999A' },
      '申请公布号：CN123270501A 发文日：2026年12月11日',
      '公布通知书.pdf'
    )
    expect(pdfFirst.fieldValues.OPENNO).toBe('CN123270501A')
  })

  it('parses acceptance info (appNo, appDate, claimsCount)', () => {
    const info = parse360AcceptanceInfoFromText(
      '专 利 申 请 受 理 通 知 书\n申 请 号 ： 202610123456.X\n申 请 日 ： 2026 年 7 月 30 日\n权 利 要 求 项 数 ： 10 项\n申请号：202610123456X'
    )
    expect(info).toEqual({
      appNo: '202610123456.X',
      appDate: '2026-07-30',
      claimsCount: '10',
    })
  })

  it('cleans and splits design brief text into numbered lines', () => {
    const raw = `
      外 观 设 计 简 要 说 明
      1300022022.101
      1.本外观设计产品的名称：智能路由器。
      2.本外观设计产品的用途：用于无线网络转发。
      123 45
    `
    expect(format360DesignBriefText(raw)).toBe(
      '1.本外观设计产品的名称：智能路由器\n2.本外观设计产品的用途：用于无线网络转发。'
    )
  })

  it('extracts required fields for registration and design acceptance tasks', () => {
    const regTask = makeTask({})
    const regParsed = extract360TaskFieldsFromPdfText(
      regTask,
      '办理登记手续通知书\n发文日：2026年10月19日\n第2年度年费',
      'notice.pdf'
    )
    expect(regParsed.fieldValues).toEqual({
      REGPAYYEAR: '2',
      REGISTERDATE: '2026-10-20',
    })
    expect(regParsed.missingFields).toEqual([])

    const accTask = makeTask({
      branch: 'acceptance',
      isDesignCase: true,
      requiredFields: ['APPNO', 'APPDATE', 'CLAIMSCOUNT', '外观设计简要说明'],
    })
    const accParsed = extract360TaskFieldsFromPdfText(
      accTask,
      '申请号：202630001111.X 申请日：2026年8月9日 权利要求项数：0项',
      'acc.pdf',
      '外观设计简要说明\n1.产品名称：手机壳。\n2.用途：保护手机。'
    )
    expect(accParsed.fieldValues).toEqual({
      APPNO: '202630001111.X',
      APPDATE: '2026-08-09',
      CLAIMSCOUNT: '0',
      外观设计简要说明: '1.产品名称：手机壳\n2.用途：保护手机。',
    })
    expect(accParsed.missingFields).toEqual([])
  })
})
