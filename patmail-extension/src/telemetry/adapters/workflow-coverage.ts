import type { WorkflowTelemetrySpec } from '../contracts/events'
import { getDiscoverySnapshot, resolveTelemetryPlan, type ResolvedTelemetryPlan } from '../discovery/plan-builder'

function planToSpec(plan: ResolvedTelemetryPlan): WorkflowTelemetrySpec {
  return {
    workflowId: plan.workflowId,
    categoryId: plan.categoryId,
    businessUnit: plan.businessUnit,
    businessUnitLabel: plan.businessUnitLabel,
    runtimeType: plan.runtimeType,
    operationType: plan.operationType,
  }
}

/**
 * Registry-driven workflow telemetry coverage.
 * Replaces the legacy hardcoded 21-entry WORKFLOW_TELEMETRY_SPECS table.
 * New system and custom workflows are automatically discovered via WorkflowRegistry + Capabilities.
 */
export function listWorkflowTelemetryCoverage(): WorkflowTelemetrySpec[] {
  return getDiscoverySnapshot().list.map(planToSpec)
}

export function listResolvedTelemetryPlans(): readonly ResolvedTelemetryPlan[] {
  return getDiscoverySnapshot().list
}

export function getWorkflowTelemetrySpec(workflowId: string): WorkflowTelemetrySpec {
  const snapshot = getDiscoverySnapshot()
  const found = snapshot.plans.get(workflowId)
  if (found) return planToSpec(found)
  const fallback = resolveTelemetryPlan({
    workflowId,
    categoryId: 'uncategorized',
    operationType: 'unknown',
    capabilities: [],
  })
  return planToSpec(fallback)
}
