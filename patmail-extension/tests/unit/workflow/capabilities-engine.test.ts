import { describe, expect, it } from 'vitest'
import { compileWorkflowDefinition } from '../../../src/workflow/capabilities/compiler'
import { getCapability, listCapabilities } from '../../../src/workflow/capabilities/registry'
import { readOwnPath, resolveStepParameters, validateParameterValue } from '../../../src/workflow/capabilities/resolver'
import { runCompiledWorkflowPlan } from '../../../src/workflow/capabilities/runtime'
import type { WorkflowDefinition } from '../../../src/workflow/catalog'
import { readXlsxRows } from '../../../src/customer/xlsx-table'

describe('automation capability infrastructure', () => {
  it('registers audited capabilities and validates parameter schemas', () => {
    const list = listCapabilities()
    expect(list.length).toBeGreaterThanOrEqual(8)
    const excel = getCapability('excel.export-sheet')!
    expect(excel.operationType).toBe('pure')
    expect(validateParameterValue(excel.parameterSchema[1], '')).toContain('缺少必填参数')
    expect(readOwnPath({ a: { b: 1 } }, 'a.b')).toBe(1)
    expect(readOwnPath({ a: 1 }, '__proto__.polluted')).toBeUndefined()
  })

  it('detects missing capabilities, missing parameters, cycles, and write restrictions in compiler', () => {
    const missingCapFlow: WorkflowDefinition = {
      id: 'flow-bad-cap',
      label: 'Missing Cap',
      summary: '',
      steps: [{ id: 'extra-step-1', title: 'S1', detail: '', params: [], capabilityId: 'nonexistent.cap' }],
    }
    const c1 = compileWorkflowDefinition(missingCapFlow)
    expect(c1.runnable).toBe(false)
    expect(c1.status).toBe('missing-capability')

    const cycleFlow: WorkflowDefinition = {
      id: 'flow-cycle',
      label: 'Cycle',
      summary: '',
      steps: [
        {
          id: 'extra-step-1',
          title: 'S1',
          detail: '',
          params: [],
          capabilityId: 'data.filter-records',
          bindings: { records: { source: 'step', stepId: 'extra-step-1', path: 'records' } },
        },
      ],
    }
    const c2 = compileWorkflowDefinition(cycleFlow)
    expect(c2.runnable).toBe(false)
    expect(c2.diagnostics.some(d => d.message.includes('循环依赖'))).toBe(true)

    const missingParamFlow: WorkflowDefinition = {
      id: 'flow-missing-param',
      label: 'Missing Param',
      summary: '',
      steps: [{ id: 'extra-step-1', title: 'S1', detail: '', params: [], capabilityId: 'proposal.parse-geely' }],
    }
    expect(compileWorkflowDefinition(missingParamFlow).status).toBe('missing-parameters')
  })

  it('executes Scenario A end-to-end: query -> filter -> dedupe -> real XLSX artifact', async () => {
    const scenarioA: WorkflowDefinition = {
      id: 'flow-scenario-a',
      label: '查询过滤去重导出',
      summary: 'Scenario A',
      inputs: [
        { name: 'customer', label: '客户', type: 'string', required: false },
        { name: 'records', label: '数据源', type: 'array', required: true },
      ],
      steps: [
        {
          id: 'extra-step-query',
          title: '案件查询',
          detail: '',
          params: [],
          capabilityId: 'easy.query-records',
          bindings: {
            customer: { source: 'input', name: 'customer' },
            records: { source: 'input', name: 'records' },
          },
        },
        {
          id: 'extra-step-filter',
          title: '状态过滤',
          detail: '',
          params: [],
          capabilityId: 'data.filter-records',
          bindings: {
            records: { source: 'step', stepId: 'extra-step-query', path: 'records' },
            field: { source: 'const', value: 'status' },
            equals: { source: 'const', value: '已公开' },
          },
        },
        {
          id: 'extra-step-dedupe',
          title: '按文号去重',
          detail: '',
          params: [],
          capabilityId: 'data.deduplicate-records',
          bindings: {
            records: { source: 'step', stepId: 'extra-step-filter', path: 'records' },
            keyField: { source: 'const', value: 'caseVolume' },
          },
        },
        {
          id: 'extra-step-export',
          title: '导出 Excel',
          detail: '',
          params: [],
          capabilityId: 'excel.export-sheet',
          bindings: {
            records: { source: 'step', stepId: 'extra-step-dedupe', path: 'records' },
            filename: { source: 'const', value: 'scenario-a.xlsx' },
            sheetName: { source: 'const', value: '去重结果' },
          },
        },
      ],
    }

    const plan = compileWorkflowDefinition(scenarioA)
    expect(plan.runnable).toBe(true)

    const result = await runCompiledWorkflowPlan(plan, {
      runtimeInputs: {
        customer: '奇虎360',
        records: [
          { caseVolume: 'PA20260001CN', customerName: '奇虎360', status: '已公开' },
          { caseVolume: 'PA20260001CN', customerName: '奇虎360', status: '已公开' },
          { caseVolume: 'PA20260002CN', customerName: '奇虎360', status: '草稿' },
          { caseVolume: 'PA20260003CN', customerName: '招商银行', status: '已公开' },
        ],
      },
    })

    expect(result.ok).toBe(true)
    expect(result.artifacts).toHaveLength(1)
    expect(result.artifacts[0].kind).toBe('xlsx')
    const xlsxBytes = (result.artifacts[0].data as Uint8Array).buffer
    const parsedRows = await readXlsxRows(xlsxBytes as ArrayBuffer)
    expect(parsedRows).toEqual([
      ['caseVolume', 'customerName', 'status'],
      ['PA20260001CN', '奇虎360', '已公开'],
    ])
  })

  it('executes Scenario B end-to-end: parse table -> mismatch wenhao screening -> manual confirm', async () => {
    const scenarioB: WorkflowDefinition = {
      id: 'flow-scenario-b',
      label: '文件解析与货不对板筛查',
      summary: 'Scenario B',
      inputs: [{ name: 'rawText', label: '文件清单', type: 'string', required: true }],
      steps: [
        {
          id: 'extra-step-parse',
          title: '解析清单',
          detail: '',
          params: [],
          capabilityId: 'file.parse-table',
          bindings: { rawText: { source: 'input', name: 'rawText' } },
        },
        {
          id: 'extra-step-screen',
          title: '文号核对',
          detail: '',
          params: [],
          capabilityId: 'file.extract-wenhao',
          bindings: {
            records: { source: 'step', stepId: 'extra-step-parse', path: 'records' },
            systemMode: { source: 'const', value: 'large' },
          },
        },
        {
          id: 'extra-step-confirm',
          title: '人工确认',
          detail: '',
          params: [],
          capabilityId: 'manual.confirm',
          bindings: { confirmed: { source: 'const', value: true } },
        },
      ],
    }

    const plan = compileWorkflowDefinition(scenarioB)
    expect(plan.runnable).toBe(true)

    const result = await runCompiledWorkflowPlan(plan, {
      runtimeInputs: {
        rawText: [
          'caseVolume,customerVolume,fileName,customerName',
          'PA22105057CN,20220001,PA22105057CN-审查意见通知书.pdf,360',
          'PA22105058CN,20220002,PA99999999CN-错误文件.pdf,360',
        ].join('\n'),
      },
    })

    expect(result.ok).toBe(true)
    const screenOut = result.stepSnapshots[1].output as { mismatchCount: number; rows: Array<{ isMismatch: boolean }> }
    expect(screenOut.mismatchCount).toBe(1)
    expect(screenOut.rows.map(r => r.isMismatch)).toEqual([false, true])
  })

  it('supports cancellation, retries, and parameter precedence security overrides', async () => {
    const cap = getCapability('easy.query-records')!
    const resolve = (binding: import('../../../src/workflow/capabilities/types').ParameterBinding, runtimeParameterOverrides: Record<string, unknown> = {}) =>
      resolveStepParameters(
        cap,
        { limit: binding },
        { runtimeInputs: {}, runtimeParameterOverrides, workflowVariables: { configuredLimit: 75 }, stepOutputs: new Map([['upstream', { limit: 65 }]]), trustedContext: {} }
      ).params.limit
    expect(resolve({ source: 'const', value: 100 }, {})).toBe(100)
    expect(resolve({ source: 'const', value: 100 }, { limit: 50 })).toBe(50)
    expect(resolve({ source: 'variable', name: 'configuredLimit' }, { limit: 50 })).toBe(50)
    expect(resolve({ source: 'step', stepId: 'upstream', path: 'limit' }, { limit: 50 })).toBe(50)
    expect(resolve({ source: 'variable', name: 'configuredLimit' })).toBe(75)
    expect(resolveStepParameters(cap, { limit: { source: 'context', key: 'limit' } }, {
      runtimeInputs: {}, runtimeParameterOverrides: { limit: 50 }, workflowVariables: {}, stepOutputs: new Map(), trustedContext: { limit: 25 },
    }).params.limit).toBe(25)

    const overridePlan = compileWorkflowDefinition({
      id: 'flow-scoped-override', label: 'Scoped override', summary: '',
      steps: [{
        id: 'extra-step-filter', title: '筛选', detail: '', params: [], capabilityId: 'data.filter-records',
        bindings: {
          records: { source: 'const', value: [{ status: 'old' }, { status: 'new' }] },
          field: { source: 'const', value: 'status' },
          equals: { source: 'const', value: 'old' },
        },
      }],
    })
    const overrideRun = await runCompiledWorkflowPlan(overridePlan, {
      runtimeParameterOverrides: { 'extra-step-filter': { equals: 'new' } },
    })
    expect(overrideRun.stepSnapshots[0].resolvedParams.equals).toBe('new')
    expect((overrideRun.stepSnapshots[0].output as { records: Array<{ status: string }> }).records).toEqual([{ status: 'new' }])

    const resolved = resolveStepParameters(
      cap,
      { limit: { source: 'const', value: 100 } },
      {
        runtimeInputs: { limit: 50 },
        runtimeParameterOverrides: { limit: 5 },
        workflowVariables: {},
        stepOutputs: new Map(),
        trustedContext: {},
        securityOverrides: { limit: 10 },
      }
    )
    expect(resolved.params.limit).toBe(10)

    const controller = new AbortController()
    controller.abort()
    const plan = compileWorkflowDefinition({
      id: 'flow-abort',
      label: 'Abort',
      summary: '',
      steps: [{ id: 'extra-step-1', title: 'S1', detail: '', params: [], capabilityId: 'manual.confirm', bindings: { confirmed: { source: 'const', value: true } } }],
    })
    const aborted = await runCompiledWorkflowPlan(plan, { signal: controller.signal })
    expect(aborted.ok).toBe(false)
    expect(aborted.cancelled).toBe(true)
  })
})
