import { describe, expect, it } from 'vitest'
import {
  buildProcSaveElement,
  chunkLawRemarkVolumes,
  classifyLawRemarkGuardReason,
  LAW_REMARKS_CONCURRENCY,
  lawRemarksDeskScope,
  lawRemarkVolumesFromSheet,
  parseLawRemarkDeskSnapshot,
  parseProcInfoSchema,
  runLawRemarkPipeline,
} from '../../../src/workflow/law-remarks'

describe('law-remarks multi-batch & guard helpers', () => {
  it('splits large volume lists into fixed-size sequential batches', () => {
    const volumes = Array.from({ length: 650 }, (_, idx) => `PA2026${String(idx + 1).padStart(4, '0')}`)
    const batches = chunkLawRemarkVolumes(volumes, 300)
    expect(batches).toHaveLength(3)
    expect(batches[0]).toHaveLength(300)
    expect(batches[1]).toHaveLength(300)
    expect(batches[2]).toHaveLength(50)
  })

  it('classifies write-safety guard reasons accurately', () => {
    expect(classifyLawRemarkGuardReason('案件已结案，请在 EASY 查看事项。')).toBe('closed')
    expect(classifyLawRemarkGuardReason('事项已审核、关联市场订单或备注格式受限，请在 EASY 核对。')).toBe('reviewed-or-order')
    expect(classifyLawRemarkGuardReason('原站未提供事项更新时间。')).toBe('format-limit')
    expect(classifyLawRemarkGuardReason('其他原因')).toBe('other')
  })

  it('extracts deduplicated volumes from sheet rows (first or second header row)', () => {
    const rows = [
      ['导出说明'],
      ['序号', '我方文号', '客户'],
      ['1', 'PA20260001CN', '华为'],
      ['2', 'pa20260001cn', '华为'],
      ['3', 'PA20260002CN', '美的'],
    ]
    expect(lawRemarkVolumesFromSheet(rows)).toEqual(['PA20260001CN', 'PA20260002CN'])
  })

  it('parses valid law-remarks WAL desk snapshots including PA23112906CND-NYS and rejects malformed payloads', () => {
    const scopeKey = lawRemarksDeskScope('http://183.36.43.66:88', '11111111-1111-4111-8111-111111111111', 'large')
    expect(scopeKey).toContain('law-article-remarks')

    const valid = parseLawRemarkDeskSnapshot({
      version: 1,
      savedAt: 1700000000000,
      mode: 'large',
      text: 'PA23112906CND-NYS',
      rows: [
        {
          volume: 'PA23112906CND-NYS',
          status: 'ready',
          message: '可写入',
          target: {
            caseId: '00000000-0000-4000-8000-000000000001',
            procId: '00000000-0000-4000-8000-000000000003',
            snapshot: 'a'.repeat(64),
            receipt: 'b'.repeat(64),
          },
        },
      ],
      selected: ['PA23112906CND-NYS'],
      statusFilter: 'all',
      scope: {
        easyOrigin: 'http://183.36.43.66:88',
        operatorId: '11111111-1111-4111-8111-111111111111',
        easyTabId: 12,
        connectionVersion: 1,
      },
      phase: 'preflighting',
      progressDone: 1,
      progressTotal: 2,
      notice: '',
    })

    expect(valid).not.toBeNull()
    expect(valid?.rows[0]?.volume).toBe('PA23112906CND-NYS')
    expect(valid?.phase).toBe('preflighting')
    expect(parseLawRemarkDeskSnapshot({ version: 2 })).toBeNull()
    expect(parseLawRemarkDeskSnapshot({ version: 1, rows: [{ bad: true }] })).toBeNull()
  })

  it('runs pipeline with capped concurrency and stops pulling new items when shouldStop becomes true', async () => {
    expect(LAW_REMARKS_CONCURRENCY).toBe(6)
    const items = Array.from({ length: 15 }, (_, i) => i)
    let active = 0
    let maxActive = 0
    const processed: number[] = []
    let stop = false

    await runLawRemarkPipeline(
      items,
      LAW_REMARKS_CONCURRENCY,
      async item => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise(resolve => setTimeout(resolve, item % 3 === 0 ? 15 : 3))
        processed.push(item)
        active -= 1
      },
      () => stop,
    )

    expect(maxActive).toBe(6)
    expect(processed).toHaveLength(15)

    const stoppedProcessed: number[] = []
    stop = false
    await runLawRemarkPipeline(
      items,
      6,
      async item => {
        await new Promise(resolve => setTimeout(resolve, 5))
        stoppedProcessed.push(item)
        if (stoppedProcessed.length >= 6) stop = true
      },
      () => stop,
    )
    expect(stoppedProcessed.length).toBeLessThan(15)
  })

  it('parses CaseProcPara.BaseInfo schema without eval and serializes full SaveProcInfo Element', () => {
    const sampleScript = `
      CaseProcPara = {};
      CaseProcPara.BaseInfo = {
        KeyColumn: 'proc_id',
        p_proc_info: {
          case_id: {},
          ctrl_proc_id: { Object: true, IsMust: true },
          int_due_date: { dataType: 'datetime' },
          finish_date: { dataType: 'datetime' },
          is_valid: { dataType: 'int' },
          create_time: { dataType: 'datetime', Edit: 'false' },
          /* comment */
          proc_note: {},
          order_amount: { dataType: 'int' }
        }
      };
    `
    const schema = parseProcInfoSchema(sampleScript)
    expect(schema).toEqual([
      { name: 'case_id', editable: true, nullableType: false },
      { name: 'ctrl_proc_id', editable: true, nullableType: false },
      { name: 'int_due_date', editable: true, nullableType: true },
      { name: 'finish_date', editable: true, nullableType: true },
      { name: 'is_valid', editable: false, nullableType: true },
      { name: 'create_time', editable: false, nullableType: true },
      { name: 'proc_note', editable: true, nullableType: false },
      { name: 'order_amount', editable: true, nullableType: true },
    ])

    const xml = buildProcSaveElement(
      'proc-1',
      schema,
      {
        case_id: 'case-1',
        ctrl_proc_id: 'ctrl-1',
        int_due_date: '2027-02-12',
        finish_date: '',
        is_valid: false,
        create_time: '2026-01-01',
        proc_note: 'old',
        order_amount: null,
      },
      '专利法第22条第3款',
    )
    expect(xml).toContain('&lt;proc_id&gt;proc-1&lt;/proc_id&gt;')
    expect(xml).toContain('&lt;case_id&gt;case-1&lt;/case_id&gt;')
    expect(xml).toContain('&lt;int_due_date&gt;2027-02-12&lt;/int_due_date&gt;')
    expect(xml).toContain('&lt;finish_date&gt;_date_null&lt;/finish_date&gt;')
    expect(xml).toContain('&lt;order_amount&gt;_date_null&lt;/order_amount&gt;')
    expect(xml).toContain('&lt;proc_note&gt;专利法第22条第3款&lt;/proc_note&gt;')
    expect(xml).not.toContain('&lt;is_valid&gt;')
    expect(xml).not.toContain('&lt;create_time&gt;')
  })
})
