import { describe, expect, it } from 'vitest'
import {
  build360ProposalExportSheets,
  build360Remark,
  compute360DueDate,
  normalizeOaDelegation,
  parseDotNetDate,
  parseQihu360ProposalDeskSnapshot,
  parseTransactor,
  qihu360ProposalDeskScope,
} from '../../src/workflow/qihu360-proposal'

describe('qihu360-proposal workflow helpers', () => {
  it('parses ASP.NET dates, transactor contact info, due dates, and remarks', () => {
    expect(parseDotNetDate('/Date(1801152000000)/')).toBe('2027-01-29')
    expect(parseDotNetDate('2026-12-21')).toBe('2026-12-21')
    expect(parseDotNetDate('')).toBe('')

    expect(parseTransactor('张行素(zhangxingsu)', 'zhangxingsu@360.cn,13810880521')).toEqual({
      name: '张行素',
      email: 'zhangxingsu@360.cn',
      phone: '13810880521',
    })

    // 2027-01-29 - 21 days = 2027-01-08 (Friday)
    expect(compute360DueDate('2027-01-29', new Date(2026, 11, 21))).toBe('2027-01-08')
    // Fallback without deliverDate: 2026-12-21 + 18 days = 2027-01-08
    expect(compute360DueDate('', new Date(2026, 11, 21))).toBe('2027-01-08')
    // Weekend roll-forward: 2027-01-30 - 21 = 2027-01-09 (Saturday) -> 2027-01-11 (Monday)
    expect(compute360DueDate('2027-01-30', new Date(2026, 11, 21))).toBe('2027-01-11')

    expect(build360Remark('王艳飞', '2027-01-29', '')).toBe('指定代理人：王艳飞\n要求递交期限：2027-01-29')
    expect(build360Remark('王艳飞', '2027-01-29', '请加急')).toBe('指定代理人：王艳飞\n要求递交期限：2027-01-29\n委托说明：请加急')
  })

  it('normalizes 360 OA delegation rows, exports xlsx, and round-trips desk snapshot', () => {
    const item = normalizeOaDelegation(
      {
        ID: 'wf-1',
        DATAID: 'data-1',
        'FINSID.CTASKMEMO': '代理机构确认撰写委托',
        'DATAID.MANAGERNO': 'P20260411',
      },
      {
        ID: 'data-1',
        MANAGERNO: 'P20260411',
        PATENTTITLE: '一种大模型强化学习训练方法',
        APPTYPENAME: '发明',
        COUNTRYCODE: 'CN',
        COUNTRYCODENAME: '中国',
        TRANSACTORNAME: '张行素(zhangxingsu)',
        TRANSACTORLINK: 'zhangxingsu@360.cn,13810880521',
        ALLAPPLICANTCODENAME: '北京奇虎科技有限公司',
        ALLINVENTORNAME: '童嘉；潘剑锋；杨玉奇',
        ATTORNEYNAME: '王艳飞',
        CONSIGNDATE: '/Date(1797782400000)/',
        DELIVERDATE: '/Date(1801152000000)/',
      },
      [
        {
          ID: 'att-1',
          ACTIONNAMENAME: '技术交底书',
          FILENAME: '一种大模型强化学习训练方法.docx',
          FILESIZE: 314,
          UPLOADDATE: '/Date(1797823365000)/',
        },
      ],
      new Date(2026, 11, 21)
    )

    expect(item.managerNo).toBe('P20260411')
    expect(item.transactorName).toBe('张行素')
    expect(item.inventorNames).toEqual(['童嘉', '潘剑锋', '杨玉奇'])
    expect(item.deliverDate).toBe('2027-01-29')
    expect(item.dueDate).toBe('2027-01-08')
    expect(item.selectedAttachmentId).toBe('att-1')
    expect(item.warnings).toEqual([])

    const sheets = build360ProposalExportSheets([item], {})
    expect(sheets[0]?.rows).toHaveLength(2)
    expect(sheets[0]?.rows[1]?.[0]).toBe('P20260411')

    const scope = qihu360ProposalDeskScope({ easyOrigin: 'http://183.36.43.66:88', operatorId: 'OP1', easyTabId: 1, connectionVersion: 1 })
    expect(scope).toContain('qihu360-proposal:op1')

    const snap = parseQihu360ProposalDeskSnapshot({
      version: 1,
      savedAt: 123,
      scope: 'confirm_delegate',
      items: [item],
      selectedIds: [item.id],
      receipts: {},
      statusMessage: 'ok',
    })
    expect(snap?.items).toHaveLength(1)
    expect(snap?.scope).toBe('confirm_delegate')
  })
})
