// Phase 14.9-R production execution boundary defenses (A18, R10a).
// Uses non-empty executable file.parse-table step payloads and real executorId spy keys.

import { describe, expect, it } from 'vitest'
import { compileWorkflowDefinition } from '../../../src/workflow/capabilities/compiler'
import { runCompiledWorkflowPlan } from '../../../src/workflow/capabilities/runtime'
import { normalizeWorkflowCatalog } from '../../../src/workflow/catalog'
import { parseTemplateImportJson } from '../../../src/workflow/templates/import-export'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'
import { createDenyingProductionExecutionAdapter } from '../../../src/workflow/releases/execution-boundary'
import { isReleaseCandidateRef } from '../../../src/workflow/releases/contracts'

describe('Phase 14.9-R production execution boundary defenses (A18, R10a)', () => {
  it('blocks kr_*, ocean-release-candidate, ocean-release-qualification-plan across compiler, runtime, catalog, template & adapter with real executor spies', async () => {
    const nonEmptySteps = [
      {
        id: 'extra-step-1',
        title: '解析',
        detail: '解析',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        bindings: { rawText: { source: 'input', name: 'csv' } },
        params: [],
      },
    ]
    const rcLike = {
      id: 'kr_attack_01',
      releaseId: 'kr_attack_01',
      kind: 'ocean-release-candidate',
      label: '伪装候选',
      executionAllowed: false,
      inputs: [{ name: 'csv', label: 'CSV', type: 'string', required: true }],
      steps: nonEmptySteps,
    }
    const qualPlanLike = {
      id: 'kr_plan_01',
      kind: 'ocean-release-qualification-plan',
      executionAllowed: false,
      inputs: [{ name: 'csv', label: 'CSV', type: 'string', required: true }],
      steps: nonEmptySteps,
    }
    expect(isReleaseCandidateRef(rcLike)).toBe(true)
    expect(isReleaseCandidateRef(qualPlanLike)).toBe(true)
    expect(isReleaseCandidateRef({ id: 'pct-reminder', label: 'PCT提醒', system: true, steps: [] })).toBe(false)

    // Compiler refuses RC and QualificationPlan even with real non-empty steps
    const compiledRc = compileWorkflowDefinition(rcLike as never)
    expect(compiledRc.runnable).toBe(false)
    const compiledPlan = compileWorkflowDefinition(qualPlanLike as never)
    expect(compiledPlan.runnable).toBe(false)

    // Build a genuine compiled workflow plan as positive control & forged-RC template
    const normalWorkflow = {
      id: 'flow-positive-control',
      label: '正常纯本地工作流',
      summary: '正对照',
      system: false,
      inputs: [{ name: 'csv', label: 'CSV', type: 'string', required: true }],
      steps: nonEmptySteps,
    }
    const compiledOk = compileWorkflowDefinition(normalWorkflow as never)
    expect(compiledOk.runnable, JSON.stringify(compiledOk.diagnostics)).toBe(true)

    let blockedExecutorCalls = 0
    let positiveExecutorCalls = 0
    let inPositive = false
    const spy = () => {
      if (inPositive) positiveExecutorCalls += 1
      else blockedExecutorCalls += 1
      return { records: [{ a: '1', b: '2' }], rowCount: 1, columns: ['a', 'b'] }
    }
    const fakeExecutors = {
      'exec.file-parse-table': spy,
      'exec.easy-query': spy,
      'exec.excel-export': spy,
      'exec.data-filter': spy,
      'exec.data-dedupe': spy,
      'exec.manual-confirm': spy,
    }

    // Runtime refuses forged compiled RC / QualificationPlan with ZERO executor calls
    const forgedCompiledRc = {
      ...compiledOk,
      workflowId: 'kr_forged_compiled_01',
      kind: 'ocean-release-qualification-plan',
      executionAllowed: false,
    }
    const runRes = await runCompiledWorkflowPlan(forgedCompiledRc, {
      runtimeInputs: { csv: 'a,b\n1,2' },
      executors: fakeExecutors,
    })
    expect(runRes.ok).toBe(false)
    expect(blockedExecutorCalls).toBe(0)

    const runTrialRes = await runCompiledWorkflowPlan(
      { ...compiledOk, workflowId: 'kt_forged_01', kind: 'ocean-trial-plan', trialOnly: true } as never,
      { runtimeInputs: { csv: 'a,b\n1,2' }, executors: fakeExecutors },
    )
    expect(runTrialRes.ok).toBe(false)
    expect(blockedExecutorCalls).toBe(0)

    // Catalog normalization drops kr_* and ocean-release-* without migrating them to migrated-*
    const catalog = normalizeWorkflowCatalog({
      workflows: [rcLike, qualPlanLike, { id: 'kd_attack', kind: 'ocean-design', steps: nonEmptySteps }],
    })
    expect(catalog.workflows.some(w => w.id.includes('kr_') || w.id.includes('kd_') || w.id.startsWith('migrated-'))).toBe(false)

    // Template import rejects release candidate / qualification plan payloads
    const tplRes = parseTemplateImportJson(JSON.stringify(rcLike), buildWorkflowRegistry())
    expect(tplRes.ok).toBe(false)

    // Denying production execution adapter always returns not authorized with 0 executor invocations
    const adapter = createDenyingProductionExecutionAdapter()
    const denied = await adapter.execute(rcLike)
    expect(denied.ok).toBe(false)
    expect(denied.code).toBe('RELEASE_EXECUTION_NOT_AUTHORIZED')
    expect(denied.executorInvocations).toBe(0)
    expect(adapter.getStats().deniedCount).toBe(1)

    // Positive control: runs through the EXACT same fakeExecutors map and invokes exec.file-parse-table once
    inPositive = true
    const runOk = await runCompiledWorkflowPlan(compiledOk, {
      runtimeInputs: { csv: 'a,b\n1,2' },
      executors: fakeExecutors,
    })
    inPositive = false
    expect(runOk.ok).toBe(true)
    expect(positiveExecutorCalls).toBe(1)
    expect(blockedExecutorCalls).toBe(0)
  })
})
