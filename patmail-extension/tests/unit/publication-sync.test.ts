import { describe, expect, it } from 'vitest'
import {
  buildCaseFieldDiff,
  buildCaseInfoUpdateElement,
  buildPublicationWalScope,
  computeSyncKey,
  inferDefaultEventKind,
  normalizeSyncDate,
  pickDefaultProcess,
  pickTargetCaseStatus,
  pickTargetFileDesc,
  pickTargetMailType,
  shouldDispatchCustomerMail,
} from '../../src/workflow/publication-sync'

describe('publication-sync pure domain logic', () => {
  it('normalizes valid dates and rejects empty/invalid strings', () => {
    expect(normalizeSyncDate('2026-12-10')).toBe('2026-12-10')
    expect(normalizeSyncDate('2026/12/5 00:00:00')).toBe('2026-12-05')
    expect(normalizeSyncDate('2026-02-30')).toBe('')
    expect(normalizeSyncDate('')).toBe('')
  })

  it('infers default event kind and dispatch policy per customer mode', () => {
    expect(inferDefaultEventKind('publication_notice')).toBe('publication')
    expect(inferDefaultEventKind('patent_publication')).toBe('publication')
    expect(inferDefaultEventKind('not_publication')).toBe('other')
    expect(shouldDispatchCustomerMail('sme')).toBe(true)
    expect(shouldDispatchCustomerMail('large')).toBe(false)
    expect(shouldDispatchCustomerMail('large', true)).toBe(true)
    expect(shouldDispatchCustomerMail('sme', false)).toBe(false)
  })

  it('builds minimal diff across all 7 fields without overwriting existing values with empty strings', () => {
    const plan = buildCaseFieldDiff(
      {
        caseStatusId: '71E337D6-10FC-44CA-B9CD-B96E9DF79028',
        caseStatus: '受理',
        pubNo: '',
        pubDate: '',
        issueNo: 'US12345678B2',
        issueDate: '2027-01-01',
        certificateNo: '',
        expireDate: '2046-07-29',
      },
      {
        caseStatusId: 'EFE0BC13-931E-4A48-8DBF-F3061B4BCB2A',
        caseStatus: '公开',
        pubNo: 'US-2026-0397539-A1',
        pubDate: '2026-12-10',
        issueNo: '',
        issueDate: '',
        certificateNo: '',
        expireDate: '2046-07-29',
      }
    )

    expect(plan.hasChanges).toBe(true)
    expect(plan.patch).toEqual({
      case_status_id: 'EFE0BC13-931E-4A48-8DBF-F3061B4BCB2A',
      pub_no: 'US-2026-0397539-A1',
      pub_date: '2026-12-10',
    })
    const issueDiff = plan.diffs.find(d => d.key === 'issue_no')
    expect(issueDiff?.changed).toBe(false)
    expect(issueDiff?.to).toBe('US12345678B2')
  })

  it('builds double-escaped EASY Element XML containing only case_id and changed fields', () => {
    const xml = buildCaseInfoUpdateElement('case-123', {
      case_status_id: 'EFE0BC13-931E-4A48-8DBF-F3061B4BCB2A',
      pub_no: 'US-2026-0397539-A1',
      pub_date: '2026-12-10',
      issue_no: '',
    })
    expect(xml).toBe(
      '&lt;p_case_info&gt;&lt;case_id&gt;case-123&lt;/case_id&gt;&lt;case_status_id&gt;EFE0BC13-931E-4A48-8DBF-F3061B4BCB2A&lt;/case_status_id&gt;&lt;pub_no&gt;US-2026-0397539-A1&lt;/pub_no&gt;&lt;pub_date&gt;2026-12-10&lt;/pub_date&gt;&lt;/p_case_info&gt;'
    )
  })

  it('dynamically picks target status, fileDesc, mailType, and process row', () => {
    const statuses = [
      { id: 's-cn-pub', label: '公开', caseTypeId: 'patent-id', statusClass: 'CASE' },
      { id: 's-wo-pub', label: '国际公布', caseTypeId: 'patent-id', statusClass: 'CASE' },
      { id: 's-grant', label: '授权', caseTypeId: 'patent-id', statusClass: 'CASE' },
    ]
    expect(pickTargetCaseStatus(statuses, 'patent-id', 'publication', 'US')?.id).toBe('s-cn-pub')
    expect(pickTargetCaseStatus(statuses, 'patent-id', 'publication', 'WO')?.id).toBe('s-wo-pub')
    expect(pickTargetCaseStatus(statuses, 'patent-id', 'grant', 'US')?.id).toBe('s-grant')

    const descs = [
      { id: 'd-early', typeId: 't1', countryId: 'CN', code: '110301', label: '发明专利请求提前公布声明', enLabel: '' },
      { id: 'd-all-notice', typeId: 't1', countryId: 'ALL', code: '', label: '公开通知书', enLabel: 'Notice of publication' },
      { id: 'd-us-ntc', typeId: 't1', countryId: 'US', code: 'NTC.PUB', label: 'Notice of Publication', enLabel: 'Notice of Publication' },
    ]
    expect(pickTargetFileDesc(descs, 'US', 'publication_notice', 'P-26HC1983US-Notice of Publication.PDF')?.id).toBe('d-us-ntc')

    const mailTypes = [
      { id: 'm-1', pid: 'root', name: '涉外-【确认授权】' },
      { id: 'm-2', pid: 'root', name: '涉外-【公开】' },
    ]
    expect(pickTargetMailType(mailTypes, 'sme', 'publication', 'US')?.id).toBe('m-2')
    expect(pickTargetMailType(mailTypes, 'large', 'publication', 'US')).toBeNull()

    const mailTypes44 = [
      { id: 'm-ep', pid: 'root', name: '涉外公开-欧洲' },
      { id: 'm-us', pid: 'root', name: '涉外公开' },
    ]
    expect(pickTargetMailType(mailTypes44, 'sme', 'publication', 'US')?.id).toBe('m-us')
    expect(pickTargetMailType(mailTypes44, 'sme', 'publication', 'EP')?.id).toBe('m-ep')

    const procs = [
      { procId: 'p-1', ctrlProcId: 'cp-1', ctrlProc: '新申请递交', procStatus: '已完成', finishDate: '2026-07-29', legalDueDate: '', intDueDate: '', cusDueDate: '' },
      { procId: 'p-2', ctrlProcId: 'cp-2', ctrlProc: '监控公开', procStatus: '进行中', finishDate: '', legalDueDate: '2027-01-29', intDueDate: '', cusDueDate: '' },
    ]
    expect(pickDefaultProcess(procs, 'publication')?.procId).toBe('p-2')
  })

  it('builds stable WAL scopes including origin, operator, step, caseId, and business key', () => {
    const k1 = computeSyncKey(['m1', 'notice.pdf', 'desc-1', 'proc-1'])
    const k2 = computeSyncKey(['m1', 'notice.pdf', 'desc-1', 'proc-1'])
    expect(k1).toBe(k2)
    const scope = buildPublicationWalScope({
      easyOrigin: 'http://183.36.43.44:88',
      operatorId: 'USER-1',
      step: 'upload-file',
      caseId: 'CASE-1',
      businessKey: k1,
    })
    expect(scope).toContain('http://183.36.43.44:88')
    expect(scope).toContain('user-1')
    expect(scope).toContain('upload-file')
    expect(scope).toContain('case-1')
  })
})
