/**
 * Unified RunContext & ExecutionContext for PatMail workflow telemetry.
 * Strictly isolated per workflowId stack (no global mutable single-run slot)
 * so concurrent workflows never contaminate each other's runId / traceId.
 */

export interface RunContext {
  schemaVersion: 1
  runId: string
  traceId: string
  workflowId: string
  categoryId?: string
  attemptId: string
  parentRunId?: string
  rootRunId?: string
  policyRevision?: number
  profileVersion?: number
  measurementVersion?: number
  startedAt: string
}

export interface ExecutionContext {
  run: RunContext
  spanId: string
  parentSpanId?: string
  stepId?: string
  capabilityId?: string
  requestId?: string
  operationId?: string
}

export function generateTelemetryId(prefix: string): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`
  }
  const bytes = new Uint8Array(16)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${prefix}_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function createRunContext(input: {
  workflowId: string
  categoryId?: string
  runId?: string
  traceId?: string
  attemptId?: string
  parentRunId?: string
  rootRunId?: string
  policyRevision?: number
  profileVersion?: number
  measurementVersion?: number
  startedAt?: string
}): RunContext {
  const runId = input.runId || generateTelemetryId('run')
  return {
    schemaVersion: 1,
    runId,
    traceId: input.traceId || generateTelemetryId('trc'),
    workflowId: input.workflowId,
    ...(input.categoryId ? { categoryId: input.categoryId } : {}),
    attemptId: input.attemptId || generateTelemetryId('att'),
    ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
    rootRunId: input.rootRunId || input.parentRunId || runId,
    ...(input.policyRevision !== undefined ? { policyRevision: input.policyRevision } : {}),
    ...(input.profileVersion !== undefined ? { profileVersion: input.profileVersion } : {}),
    ...(input.measurementVersion !== undefined ? { measurementVersion: input.measurementVersion } : {}),
    startedAt: input.startedAt || new Date().toISOString(),
  }
}

const activeStacksByWorkflow = new Map<string, RunContext[]>()

export function pushActiveRunContext(ctx: RunContext): void {
  const stack = activeStacksByWorkflow.get(ctx.workflowId)
  if (stack) {
    stack.push(ctx)
  } else {
    activeStacksByWorkflow.set(ctx.workflowId, [ctx])
  }
}

export function popActiveRunContext(workflowId: string, runId?: string): RunContext | undefined {
  const stack = activeStacksByWorkflow.get(workflowId)
  if (!stack || stack.length === 0) return undefined
  if (!runId) {
    const popped = stack.pop()
    if (stack.length === 0) activeStacksByWorkflow.delete(workflowId)
    return popped
  }
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (stack[i].runId === runId) {
      const [removed] = stack.splice(i, 1)
      if (stack.length === 0) activeStacksByWorkflow.delete(workflowId)
      return removed
    }
  }
  return undefined
}

export function getActiveRunContext(workflowId?: string): RunContext | undefined {
  if (!workflowId) return undefined
  const exact = activeStacksByWorkflow.get(workflowId)
  if (exact && exact.length > 0) return exact[exact.length - 1]
  // Normalized fallback so kebab-case bridge IDs (e.g. 'pct-notice', 'tcl-ipms-transfer', 'law-remarks')
  // correlate with camelCase registry IDs (e.g. 'pctNotice', 'tclTransfer', 'lawArticleRemarks').
  const norm = workflowId.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!norm) return undefined
  for (const [key, stack] of activeStacksByWorkflow.entries()) {
    if (stack.length === 0) continue
    const keyNorm = key.toLowerCase().replace(/[^a-z0-9]/g, '')
    if (keyNorm === norm) return stack[stack.length - 1]
  }
  return undefined
}

/**
 * Returns the active RunContext ONLY when exactly one distinct runId is currently executing
 * across all workflows (including concurrent runs of the SAME workflow).
 * Prevents cross-contamination when multiple runs execute concurrently (CR-02).
 */
export function getUnambiguousActiveRunContext(): RunContext | undefined {
  let found: RunContext | undefined
  for (const stack of activeStacksByWorkflow.values()) {
    for (const ctx of stack) {
      if (!found) {
        found = ctx
      } else if (ctx.runId !== found.runId) {
        return undefined
      }
    }
  }
  return found
}

export function clearActiveRunContextsForTests(): void {
  activeStacksByWorkflow.clear()
}
