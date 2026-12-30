import { describe, expect, it, vi } from 'vitest'
import { LawRemarksClient } from '../../../src/api/law-remarks-client'
import { sha256Hex } from '../../../src/automation/sha256'
import { EasyTransport } from '../../../src/api/transport'
import type { LawRemarkWrite } from '../../../src/shared/law-remarks'
import { lawRemarkVolumesFromSheet } from '../../../src/workflow/law-remarks'

const caseId = '11111111-1111-1111-1111-111111111111'
const firstProc = '22222222-2222-2222-2222-222222222222'
const lastProc = '33333333-3333-3333-3333-333333333333'
const correctionProc = '44444444-4444-4444-4444-444444444444'
const origin = 'http://183.36.43.66:88'
const volume = 'P-DEMO-01'

function fixture() {
  const state = { note: '人工备注 & 原因\r\n第22条', writes: 0, duplicateCase: false, lists: true, lostResponse: false, applied: true, versionOkay: true, failReadOnce: false, gatewayFailOnce: false }
  const post = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body !== 'string' || typeof _url !== 'string') throw new Error('Expected URL and form strings')
    const form = new URLSearchParams(init.body)
    const call = form.get('Call')
    const reply = (data: object, result = false) => Response.json({ ClientInfo: { Status: true, IsLogin: true, Result: result }, ...data })
    switch (call) {
      case 'ICSearchList':
        return reply({
          TableRowsCount: state.duplicateCase ? 2 : 1,
          TableRows: [{ case_id: caseId, case_volume: volume }, ...(state.duplicateCase ? [{ case_id: lastProc, case_volume: volume }] : [])]
        }, true)
      case 'GetProcList':
        return reply({ TableRows: [{ case_id: caseId, proc_id: firstProc }, { case_id: caseId, proc_id: lastProc, ctrl_proc: '处理审查意见' }] })
      case 'LoadNoticeInfo':
        expect(form.get('proc_id')).toBe(lastProc)
        if (state.failReadOnce) {
          state.failReadOnce = false
          throw new TypeError('Failed to fetch')
        }
        if (state.gatewayFailOnce) {
          state.gatewayFailOnce = false
          return new Response('', { status: 502 })
        }
        return reply({ HeBoList: state.lists ? [{ reject_law: '第22条\n第26条' }, { reject_law: '第26条' }] : null })
      case 'GetPatentData':
        return reply({ p_proc_info: [{ case_id: caseId, proc_id: lastProc, proc_note: state.note }] })
      case 'GetOldUpdateTime':
        return reply({ oldUpdateTime: '2026-12-14 10:20:30' })
      case 'IsNewInfo':
        expect(form.get('old_update_time')).toBe('2026-12-14 10:20:30')
        return reply({}, state.versionOkay)
      case 'SaveProcInfo':
        state.writes++
        expect(_url).toContain('/AjaxServers/PatentAction.ashx')
        expect(form.get('Element')).toBe(`&lt;p_proc_info&gt;&lt;proc_id&gt;${lastProc}&lt;/proc_id&gt;&lt;proc_note&gt;人工备注 &amp;amp; 原因\n第22条\n第26条&lt;/proc_note&gt;&lt;/p_proc_info&gt;`)
        if (state.applied) state.note = '人工备注 & 原因\r\n第22条\r\n第26条'
        if (state.lostResponse) return new Response('', { status: 503 })
        return reply({}, true)
      default: throw new Error(`Unexpected Call ${call}`)
    }
  })
  const client = new LawRemarksClient(new EasyTransport(origin, { fetcher: post }))
  const prepare = async (): Promise<LawRemarkWrite> => {
    const [row] = await client.preview(volume)
    expect(row).toMatchObject({ status: 'ready', original: '人工备注 & 原因\n第22条', proposed: '人工备注 & 原因\n第22条\n第26条' })
    if (!row.target) throw new Error('No preview target')
    return { ...row.target, volume, expectedScope: { easyOrigin: origin, easyTabId: 1, operatorId: 'operator', connectionVersion: 1 } }
  }
  return { state, post, client, prepare }
}

describe('EASY law remarks workflow', () => {
  it('reads the alternate Excel heading and keeps the first occurrence of duplicate volumes', () => {
    expect(lawRemarkVolumesFromSheet([['汇总'], ['行号', '文号'], ['1', 'P1'], ['2', 'p1'], ['3', 'P2']])).toEqual(['P1', 'P2'])
    expect(lawRemarkVolumesFromSheet([['文号', '我方文号'], ['客户-1', 'P1']])).toEqual(['P1'])
  })

  it('preserves the manual note and confirms the save by reading back', async () => {
    const { client, state, prepare } = fixture()
    const target = await prepare()
    expect(await client.write(target, async () => true)).toMatchObject({ ok: true, data: { status: 'saved' } })
    expect(state.writes).toBe(1)
    expect(await client.preview(volume)).toMatchObject([{ status: 'already-present' }])
  })

  it('does not write on ambiguous case matches, absent clauses or a changed version', async () => {
    const { client, state, prepare } = fixture()
    state.duplicateCase = true
    expect(await client.preview(volume)).toMatchObject([{ status: 'ambiguous' }])
    state.duplicateCase = false
    state.lists = false
    expect(await client.preview(volume)).toMatchObject([{ status: 'no-laws' }])
    state.lists = true
    const target = await prepare()
    state.versionOkay = false
    expect(await client.write(target, async () => true)).toMatchObject({ ok: true, data: { status: 'stale' } })
    expect(state.writes).toBe(0)
  })

  it('never resends a write after a lost receipt and can confirm it by a later read', async () => {
    const { client, state, prepare } = fixture()
    const target = await prepare()
    state.lostResponse = true
    state.applied = false
    expect(await client.write(target, async () => true)).toMatchObject({ ok: true, data: { status: 'pending' } })
    expect(await client.write(target, async () => true, target.receipt)).toMatchObject({ ok: true, data: { status: 'pending' } })
    state.note += '\n第26条'
    expect(await client.write(target, async () => true, target.receipt)).toMatchObject({ ok: true, data: { status: 'verified' } })
    expect(state.writes).toBe(1)
  })

  it('surfaces explicit EASY SaveProcInfo rejection as failed instead of locking in pending', async () => {
    const { client, state, prepare } = fixture()
    const target = await prepare()
    state.applied = false
    const origPost = client['transport'].postImmediately.bind(client['transport'])
    vi.spyOn(client['transport'], 'postImmediately').mockImplementation(async (op, fields) => {
      if (op === 'lawSaveProcInfo') {
        return {
          ok: true,
          data: {
            ClientInfo: {
              IsLogin: true,
              Status: false,
              Result: false,
              Message: '系统繁忙，请求失败，请稍后重试！',
            },
          },
        }
      }
      return origPost(op, fields)
    })

    const res = await client.write(target, async () => true)
    expect(res).toMatchObject({
      ok: true,
      data: {
        status: 'failed',
        message: '系统繁忙，请求失败，请稍后重试！',
      },
    })
  })

  it('serializes full CaseProcPara fields when schema is loaded', async () => {
    const schema = [
      { name: 'case_id', editable: true, nullableType: false },
      { name: 'int_due_date', editable: true, nullableType: true },
      { name: 'finish_date', editable: true, nullableType: true },
      { name: 'proc_note', editable: true, nullableType: false },
    ]
    const state = { note: '人工备注 & 原因\r\n第22条', savedElement: '' }
    const post = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      const call = form.get('Call')
      const reply = (data: object, result = false) =>
        Response.json({ ClientInfo: { Status: true, IsLogin: true, Result: result }, ...data })
      switch (call) {
        case 'ICSearchList':
          return reply({ TableRowsCount: 1, TableRows: [{ case_id: caseId, case_volume: volume }] }, true)
        case 'GetProcList':
          expect(form.get('nofinish')).toBe('')
          return reply({ TableRows: [
            { case_id: caseId, proc_id: firstProc, ctrl_proc: '处理审查意见', review_stage: '一通' },
            { case_id: caseId, proc_id: lastProc, ctrl_proc: '处理审查意见', review_stage: '二通', proc_status: '完成', finish_date: '2026-12-15' },
            { case_id: caseId, proc_id: correctionProc, ctrl_proc: '电话补正' },
          ] })
        case 'LoadNoticeInfo':
          expect(form.get('proc_id')).not.toBe(correctionProc)
          return reply({ HeBoList: form.get('proc_id') === firstProc ? null : [{ reject_law: '第26条' }] })
        case 'GetPatentData':
          return reply({
            p_proc_info: [{
              case_id: caseId,
              proc_id: lastProc,
              int_due_date: '2027-02-12',
              finish_date: '2026-12-15',
              proc_note: state.note,
            }],
          })
        case 'GetOldUpdateTime':
          return reply({ oldUpdateTime: '2026-12-14 10:20:30' })
        case 'IsNewInfo':
          return reply({}, true)
        case 'SaveProcInfo':
          state.savedElement = form.get('Element') ?? ''
          state.note = '人工备注 & 原因\r\n第22条\r\n第26条'
          return reply({}, true)
        default:
          throw new Error(`Unexpected Call ${call}`)
      }
    })
    const client = new LawRemarksClient(new EasyTransport(origin, { fetcher: post }), async () => schema)
    const results = await client.preview(volume)
    expect(results).toMatchObject([
      { procId: firstProc, stage: '一通', status: 'no-laws' },
      { procId: lastProc, stage: '二通', status: 'ready' },
    ])
    const [, preview] = results
    if (!preview.target) throw new Error('Missing preview target')
    const writeRes = await client.write(
      { ...preview.target, volume, expectedScope: { easyOrigin: origin, easyTabId: 1, operatorId: 'op', connectionVersion: 1 } },
      async () => true,
    )
    expect(writeRes).toMatchObject({ ok: true, data: { status: 'saved' } })
    expect(state.savedElement).toContain(`&lt;proc_id&gt;${lastProc}&lt;/proc_id&gt;`)
    expect(state.savedElement).toContain(`&lt;case_id&gt;${caseId}&lt;/case_id&gt;`)
    expect(state.savedElement).toContain('&lt;int_due_date&gt;2027-02-12&lt;/int_due_date&gt;')
    expect(state.savedElement).toContain('&lt;finish_date&gt;2026-12-15&lt;/finish_date&gt;')
    expect(state.savedElement).toContain('&lt;proc_note&gt;人工备注 &amp;amp; 原因\n第22条\n第26条&lt;/proc_note&gt;')
  })

  it('retries fetch and gateway failures during preflight without scheduling a fixed wait', async () => {
    const { state, prepare } = fixture()
    state.failReadOnce = true
    state.gatewayFailOnce = true
    const timer = vi.spyOn(globalThis, 'setTimeout')
    try {
      await prepare()
      expect(state.failReadOnce || state.gatewayFailOnce).toBe(false)
      expect(state.writes).toBe(0)
      expect(timer.mock.calls.some(([, delay]) => delay !== undefined && delay <= 500)).toBe(false)
    } finally {
      timer.mockRestore()
    }
  })

  it('recovers laws from GetImportNoticeList + GetNoticehebo when LoadNoticeInfo loses oa_id (PE22121761CN case)', async () => {
    const oaId = '7ABEEA08-3FC4-4195-8EF4-108EE959ACD2'
    const state = { note: '', writes: 0 }
    const post = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      const call = form.get('Call')
      const reply = (data: object, result = false) =>
        Response.json({ ClientInfo: { Status: true, IsLogin: true, Result: result }, ...data })
      switch (call) {
        case 'ICSearchList':
          return reply({ TableRowsCount: 1, TableRows: [{ case_id: caseId, case_volume: 'PE22121761CN', case_status: '一通' }] }, true)
        case 'GetProcList':
          return reply({ TableRows: [{ case_id: caseId, proc_id: lastProc, ctrl_proc: '处理审查意见', review_stage: '一通' }] })
        case 'LoadNoticeInfo':
          return reply({
            NoticeInfo: { oa_id: '', doc_no: '2026091900036370', doc_date: '2026-09-19', doc_name: '第一次审查意见通知书' },
            HeBoList: null,
          })
        case 'GetImportNoticeList':
          expect(form.get('status')).toBe('1')
          expect(form.get('case_volume')).toBe('PE22121761CN')
          return reply({
            TableRowsCount: 1,
            TableRows: [{
              case_id: caseId,
              case_volume: 'PE22121761CN',
              oa_id: oaId,
              oa_name: '第一次审查意见通知书',
              FaWenRQ: '2026-09-19',
              file_no: 'A00111008368',
              file_name: 'PE22121761CN-第一次审查意见通知书.pdf',
            }],
          }, true)
        case 'GetNoticehebo':
          expect(form.get('oa_id')).toBe(oaId)
          return reply({ TableRowsCount: 1, TableRows: [{ reject_law: '专利法第22条第3款' }] }, true)
        case 'GetPatentData':
          return reply({ p_proc_info: [{ case_id: caseId, proc_id: lastProc, proc_note: state.note }] })
        case 'GetOldUpdateTime':
          return reply({ oldUpdateTime: '2026-12-29 11:19:38' })
        case 'IsNewInfo':
          return reply({}, true)
        case 'SaveProcInfo':
          state.writes++
          state.note = '专利法第22条第3款'
          return reply({}, true)
        default:
          throw new Error(`Unexpected Call ${call}`)
      }
    })
    const client = new LawRemarksClient(new EasyTransport(origin, { fetcher: post }))
    const [row] = await client.preview('PE22121761CN')
    expect(row).toMatchObject({
      volume: 'PE22121761CN',
      status: 'ready',
      proposed: '专利法第22条第3款',
      message: '待写入引用法条（已从来文库补齐）。',
    })
    if (!row.target) throw new Error('Expected target')
    const writeRes = await client.write(
      { ...row.target, volume: 'PE22121761CN', expectedScope: { easyOrigin: origin, easyTabId: 1, operatorId: 'op', connectionVersion: 1 } },
      async () => true,
    )
    expect(writeRes).toMatchObject({ ok: true, data: { status: 'saved' } })
    expect(state.writes).toBe(1)
  })

  it('refuses ambiguous notice matches and surfaces pdfRef when GetNoticehebo is also empty', async () => {
    const oaA = '7ABEEA08-3FC4-4195-8EF4-108EE959ACD2'
    const oaB = '8ABEEA08-3FC4-4195-8EF4-108EE959ACD3'
    const state = { ambiguous: true, note: '原有人工备注', writes: 0 }
    const post = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      const call = form.get('Call')
      const reply = (data: object, result = false) =>
        Response.json({ ClientInfo: { Status: true, IsLogin: true, Result: result }, ...data })
      switch (call) {
        case 'ICSearchList':
          return reply({ TableRowsCount: 1, TableRows: [{ case_id: caseId, case_volume: volume }] }, true)
        case 'GetProcList':
          return reply({ TableRows: [{ case_id: caseId, proc_id: lastProc, ctrl_proc: '处理审查意见', review_stage: '一通' }] })
        case 'LoadNoticeInfo':
          return reply({
            NoticeInfo: { oa_id: '', doc_date: '2026-09-01', doc_name: '第一次审查意见通知书' },
            HeBoList: null,
          })
        case 'GetImportNoticeList':
          return reply({
            TableRowsCount: state.ambiguous ? 2 : 1,
            TableRows: [
              {
                case_id: caseId, case_volume: volume, oa_id: oaA,
                oa_name: '第一次审查意见通知书', FaWenRQ: '2026-09-01',
                file_no: 'A00110943732', file_name: 'PA2313668CN-第一次审查意见通知书.pdf',
              },
              ...(state.ambiguous ? [{
                case_id: caseId, case_volume: volume, oa_id: oaB,
                oa_name: '第一次审查意见通知书', FaWenRQ: '2026-09-01',
                file_no: 'A00110943733', file_name: 'dup.pdf',
              }] : []),
            ],
          }, true)
        case 'GetNoticehebo':
          return reply({ TableRowsCount: 0, TableRows: null }, true)
        case 'GetPatentData':
          return reply({ p_proc_info: [{ case_id: caseId, proc_id: lastProc, proc_note: state.note }] })
        case 'GetOldUpdateTime':
          return reply({ oldUpdateTime: '2026-12-29 11:19:38' })
        case 'IsNewInfo':
          return reply({}, true)
        case 'SaveProcInfo':
          state.writes++
          state.note = '原有人工备注\n专利法第9条第1款'
          return reply({}, true)
        default:
          throw new Error(`Unexpected Call ${call}`)
      }
    })
    const client = new LawRemarksClient(new EasyTransport(origin, { fetcher: post }))
    const [ambiguousRow] = await client.preview(volume)
    expect(ambiguousRow).toMatchObject({ status: 'no-laws' })
    expect(ambiguousRow.pdfRef).toBeUndefined()

    state.ambiguous = false
    const [pdfRow] = await client.preview(volume)
    expect(pdfRow).toMatchObject({
      status: 'no-laws',
      original: '原有人工备注',
      pdfRef: { caseId, procId: lastProc, fileNo: 'A00110943732', fileName: 'PA2313668CN-第一次审查意见通知书.pdf' },
    })

    const proposed = '原有人工备注\n专利法第9条第1款'
    const badRes = await client.write({
      caseId,
      procId: lastProc,
      snapshot: sha256Hex('原有人工备注'),
      receipt: sha256Hex('原有人工备注\n任意伪造内容'),
      pdfLaws: ['任意伪造内容'],
      volume,
      expectedScope: { easyOrigin: origin, easyTabId: 1, operatorId: 'op', connectionVersion: 1 },
    }, async () => true)
    expect(badRes).toMatchObject({ ok: true, data: { status: 'stale' } })
    expect(state.writes).toBe(0)

    const okRes = await client.write({
      caseId,
      procId: lastProc,
      snapshot: sha256Hex('原有人工备注'),
      receipt: sha256Hex(proposed),
      pdfLaws: ['专利法第9条第1款'],
      volume,
      expectedScope: { easyOrigin: origin, easyTabId: 1, operatorId: 'op', connectionVersion: 1 },
    }, async () => true)
    expect(okRes).toMatchObject({ ok: true, data: { status: 'saved' } })
    expect(state.writes).toBe(1)
  })
})
