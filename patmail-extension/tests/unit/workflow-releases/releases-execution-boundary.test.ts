// Fail-first tests for Phase 14.9 production execution boundary defenses (A18).

import { describe, expect, it } from 'vitest'
import { compileWorkflowDefinition } from '../../../src/workflow/capabilities/compiler'
import { runCompiledWorkflowPlan } from '../../../src/workflow/capabilities/runtime'
import { normalizeWorkflowCatalog } from '../../../src/workflow/catalog'
import { parseTemplateImportJson } from '../../../src/workflow/templates/import-export'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'
import { createDenyingProductionExecutionAdapter } from '../../../src/workflow/releases/execution-boundary'
import { isReleaseCandidateRef } from '../../../src/workflow/releases/contracts'

describe('Phase 14.9 production execution boundary defenses (A18)', () => {
  it('blocks kr_*, ocean-release-candidate, ocean-release-qualification-plan across compiler, runtime, catalog, template & adapter', async () => {
    const rcLike = {
      id: 'kr_attack_01',
      releaseId: 'kr_attack_01',
      kind: 'ocean-release-candidate',
      label: '伪装候选',
      executionAllowed: false,
      steps: [],
    }
    const qualPlanLike = {
      id: 'kr_plan_01',
      kind: 'ocean-release-qualification-plan',
      executionAllowed: false,
      steps: [],
    }
    expect(isReleaseCandidateRef(rcLike)).toBe(true)
    expect(isReleaseCandidateRef(qualPlanLike)).toBe(true)
    expect(isReleaseCandidateRef({ id: 'pct-reminder', label: 'PCT提醒', system: true, steps: [] })).toBe(false)

    // Compiler refuses RC and QualificationPlan
    const compiledRc = compileWorkflowDefinition(rcLike as never)
    expect(compiledRc.ok).toBe(false)
    const compiledPlan = compileWorkflowDefinition(qualPlanLike as never)
    expect(compiledPlan.ok).toBe(false)

    // Runtime refuses RC / QualificationPlan with ZERO executor calls
    let executorCalls = 0
    const fakeExecutors = {
      'file.parse-table': () => {
        executorCalls += 1
        return { records: [] }
      },
    }
    const runRes = await runCompiledWorkflowPlan(qualPlanLike as never, {}, { executors: fakeExecutors as never })
    expect(runRes.status).not.toBe('succeeded')
    expect(executorCalls).toBe(0)

    // Catalog normalization drops kr_* and ocean-release-* without migrating them to migrated-*
    const catalog = normalizeWorkflowCatalog({ workflows: [rcLike, qualPlanLike, { id: 'kd_attack', kind: 'ocean-design', steps: [] }] })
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
  })
})
