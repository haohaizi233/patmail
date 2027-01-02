import { describe, expect, it } from 'vitest'
import { compileWorkflowDefinition } from '../../../src/workflow/capabilities/compiler'
import { runCompiledWorkflowPlan } from '../../../src/workflow/capabilities/runtime'
import { normalizeWorkflowCatalog } from '../../../src/workflow/catalog'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'
import {
  PRODUCTION_EXEC_PURPOSE,
  SYNTHETIC_AUTH_PURPOSE,
} from '../../../src/workflow/enterprise-control/contracts'
import { createDenyingEnterpriseExecutionAdapter } from '../../../src/workflow/enterprise-control/execution-boundary'
import { parseTemplateImportJson } from '../../../src/workflow/templates/import-export'

describe('Phase 15.0 full execution boundary defenses (A34)', () => {
  it('blocks all enterprise control objects with 0 executor calls while normal workflow executes once', async () => {
    const nonEmptySteps = [
      {
        id: 'step-1',
        title: '解析',
        detail: '解析',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        bindings: { rawText: { source: 'input', name: 'csv' } },
        params: [],
      },
    ]
    const normalWorkflow = {
      id: 'flow-p15-positive',
      label: '正对照',
      summary: '正对照',
      system: false,
      inputs: [{ name: 'csv', label: 'CSV', type: 'string', required: true }],
      steps: nonEmptySteps,
    }
    const compiledOk = compileWorkflowDefinition(normalWorkflow as never)
    expect(compiledOk.runnable).toBe(true)

    let blockedCalls = 0
    let positiveCalls = 0
    let inPositive = false
    const spy = () => {
      if (inPositive) positiveCalls += 1
      else blockedCalls += 1
      return { records: [{ a: '1' }], rowCount: 1, columns: ['a'] }
    }
    const executors = { 'exec.file-parse-table': spy }

    const payloads = [
      { id: 'ers_01', kind: 'ocean-enterprise-submission', executionAllowed: true, steps: nonEmptySteps, inputs: normalWorkflow.inputs },
      { id: 'eap_01', kind: 'ocean-enterprise-approval', executionAllowed: true, steps: nonEmptySteps, inputs: normalWorkflow.inputs },
      { id: 'eau_01', kind: 'ocean-execution-authorization', purpose: PRODUCTION_EXEC_PURPOSE, steps: nonEmptySteps, inputs: normalWorkflow.inputs },
      { id: 'ear_01', kind: 'ocean-authorization-receipt', purpose: SYNTHETIC_AUTH_PURPOSE, steps: nonEmptySteps, inputs: normalWorkflow.inputs },
      { id: 'art_01', kind: 'ocean-approval-artifact', steps: nonEmptySteps, inputs: normalWorkflow.inputs },
    ]

    const adapter = createDenyingEnterpriseExecutionAdapter()
    for (const p of payloads) {
      expect(compileWorkflowDefinition(p as never).runnable).toBe(false)
      const runRes = await runCompiledWorkflowPlan({ ...compiledOk, workflowId: p.id, kind: p.kind, purpose: p.purpose } as never, {
        runtimeInputs: { csv: 'a\n1' },
        executors,
      })
      expect(runRes.ok).toBe(false)
      expect(parseTemplateImportJson(JSON.stringify(p), buildWorkflowRegistry()).ok).toBe(false)
      const adRes = await adapter.execute(p)
      expect(adRes.ok).toBe(false)
      expect(adRes.executorInvocations).toBe(0)
    }

    const cat = normalizeWorkflowCatalog({ workflows: payloads })
    expect(cat.workflows.some(w => w.id.startsWith('ers_') || w.id.startsWith('eau_') || w.id.startsWith('ear_'))).toBe(false)
    expect(blockedCalls).toBe(0)

    // Positive control
    inPositive = true
    const okRes = await runCompiledWorkflowPlan(compiledOk, { runtimeInputs: { csv: 'a\n1' }, executors })
    inPositive = false
    expect(okRes.ok).toBe(true)
    expect(positiveCalls).toBe(1)
  })
})
