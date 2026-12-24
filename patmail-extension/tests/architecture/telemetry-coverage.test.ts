import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildWorkflowRegistry } from '../../src/workflow/registry/registry'
import { listResolvedTelemetryPlans, listWorkflowTelemetryCoverage } from '../../src/telemetry/adapters/workflow-coverage'

function discoverStandaloneWorkflowPages(pagesDir: string): Map<string, string> {
  const index = new Map<string, string>()
  for (const file of readdirSync(pagesDir)) {
    if (!file.endsWith('.vue')) continue
    const rel = `src/app/pages/${file}`
    const src = readFileSync(resolve(pagesDir, file), 'utf8')
    const match = /executeWorkflowAction\s*(?:<[^>]*>)?\s*\(\s*\{[\s\S]{0,160}?workflowId:\s*['"]([^'"]+)['"]/.exec(src)
    if (match) {
      index.set(match[1], rel)
    }
  }
  return index
}

describe('telemetry workflow coverage gate (Phase 10.3 dynamic discovery)', () => {
  it('auto-discovers every registered system workflow with a resolved typed measurement plan', () => {
    const registry = buildWorkflowRegistry()
    const coverage = listWorkflowTelemetryCoverage()
    const plans = listResolvedTelemetryPlans()

    expect(coverage.length).toBe(registry.workflows.length)
    expect(plans.length).toBe(registry.workflows.length)

    for (const wf of registry.workflows) {
      const plan = plans.find(p => p.workflowId === wf.metadata.id)
      expect(plan, `missing plan for ${wf.metadata.id}`).toBeDefined()
      expect(plan?.lifecycleEnabled).toBe(true)
      expect(plan?.businessUnit).toBeTruthy()
      expect(plan?.metrics.length).toBeGreaterThanOrEqual(1)
      expect(plan?.resolutionSource).not.toBe('default')
    }
  })

  it('dynamically verifies every standalone workflow page and shared runtime uses business-neutral workflow/runtime', () => {
    const root = resolve(__dirname, '../..')
    const registry = buildWorkflowRegistry()
    const pageIndex = discoverStandaloneWorkflowPages(resolve(root, 'src/app/pages'))
    const missingIntegration: string[] = []
    const forbiddenTelemetryImports: string[] = []

    for (const wf of registry.workflows) {
      if (wf.entry.entryType === 'catalog') continue
      const wfId = wf.metadata.id
      const relPath = pageIndex.get(wfId)
      if (!relPath) {
        missingIntegration.push(`${wfId}: no Vue page invokes executeWorkflowAction({ workflowId: '${wfId}' })`)
        continue
      }
      const source = readFileSync(resolve(root, relPath), 'utf8')
      if (source.includes('createWorkflowTelemetrySession')) {
        forbiddenTelemetryImports.push(`${wfId} (${relPath}) still imports createWorkflowTelemetrySession`)
      }
      if (!source.includes('executeWorkflowAction')) {
        missingIntegration.push(`${wfId} (${relPath}) missing executeWorkflowAction`)
      }
    }

    const runtimeSource = readFileSync(resolve(root, 'src/workflow/capabilities/runtime.ts'), 'utf8')
    expect(runtimeSource).not.toContain('createWorkflowTelemetrySession')
    expect(runtimeSource).toContain('executeWorkflowAction')
    expect(runtimeSource).not.toContain('run-${Date.now()}')

    const workflowPageSource = readFileSync(resolve(root, 'src/app/pages/WorkflowPage.vue'), 'utf8')
    expect(workflowPageSource).not.toContain('createWorkflowTelemetrySession')
    expect(workflowPageSource).toContain('recordWorkflowVisit')

    const bgSource = readFileSync(resolve(root, 'src/background/index.ts'), 'utf8')
    expect(bgSource).toMatch(/bootstrapTelemetryRuntime\(\)|ensureTelemetryLifecycleObserver\(\)/)

    const mainSource = readFileSync(resolve(root, 'src/app/main.ts'), 'utf8')
    expect(mainSource).toMatch(/bootstrapTelemetryRuntime\(\)|ensureTelemetryLifecycleObserver\(\)/)

    expect(forbiddenTelemetryImports).toEqual([])
    expect(missingIntegration).toEqual([])
  })
})
