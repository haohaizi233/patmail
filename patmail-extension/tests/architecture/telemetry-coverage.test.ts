import { describe, expect, it } from 'vitest'
import { buildWorkflowRegistry } from '../../src/workflow/registry/registry'
import { WORKFLOW_TELEMETRY_SPECS, listWorkflowTelemetryCoverage } from '../../src/telemetry/adapters/workflow-coverage'

describe('telemetry workflow coverage gate', () => {
  it('ensures every registered system workflow has an explicit telemetry contract and business unit', () => {
    const registry = buildWorkflowRegistry()
    const coverage = listWorkflowTelemetryCoverage()
    expect(coverage.length).toBe(registry.workflows.length)

    const missing = registry.workflows
      .filter(wf => !Object.hasOwn(WORKFLOW_TELEMETRY_SPECS, wf.metadata.id))
      .map(wf => wf.metadata.id)

    expect(missing).toEqual([])
  })
})
