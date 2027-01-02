// In-memory unforgeable trial evidence registry for Phase 14.9-R (R06).
// Uses private Symbol brands + module-private WeakMaps for EXACT reference identity
// (copied/spread objects & Vue Proxies are rejected), strict owner binding, deep-frozen
// internal snapshots returning mutable defensive deep clones, bounded registries, and cleanup.

import {
  RELEASE_MATRIX_VERSION,
  isValidAuthoritativeGraphContentId,
  type ReleaseStepCapabilityEvidence,
} from '../../workflow/releases/contracts'
import type { VerifiedTrialEvidenceSnapshot } from '../../workflow/releases/evidence'
import { isValidDesignScopeKey, type TrustedDesignScope } from '../../workflow/designs/scope'

const RUNNER_TOKEN_BRAND = Symbol('patmail.trialRunnerEvidenceToken')
const HOST_HANDLE_BRAND = Symbol('patmail.hostTrialEvidenceHandle')
const MAX_ACTIVE_RUNNER_TOKENS = 64
const MAX_ACTIVE_HOST_HANDLES = 64

export interface RunnerTrialEvidenceOwner {
  readonly scopeKey: string
  readonly connectionVersion: number
  readonly accountEpoch: number
  readonly authEpoch: number
  readonly telemetryScopeEpoch: string
  readonly sessionEpoch: number
  readonly trialPlanDigest?: string
  readonly runNonce?: string
  readonly routeGeneration?: number
  readonly gateGeneration?: number
}

export interface RunnerTrialEvidenceMintInput {
  readonly owner: RunnerTrialEvidenceOwner
  readonly runId: string
  readonly completedAt: string
  readonly trialPolicyVersion: string
  readonly fixtureVersion: string
  readonly designId: string
  readonly designVersion: number
  readonly designRevision: number
  readonly designContentDigest: string
  readonly trialPlanDigest?: string
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly terminalStatus: 'succeeded'
  readonly manualConfirmedStepIds: readonly string[]
  readonly stepCapabilities: readonly ReleaseStepCapabilityEvidence[]
}

export interface RunnerTrialEvidenceToken {
  readonly [RUNNER_TOKEN_BRAND]: true
  readonly tokenId: string
  readonly runId: string
}

export interface TrustedTrialEvidenceHandle {
  readonly [HOST_HANDLE_BRAND]: true
  readonly handleId: string
  readonly runId: string
  readonly designId: string
  readonly designVersion: number
  readonly designRevision: number
}

interface StoredRunnerRecord {
  readonly owner: RunnerTrialEvidenceOwner
  readonly input: RunnerTrialEvidenceMintInput
  consumed: boolean
}

interface StoredHostRecord {
  readonly scopeKey: string
  readonly connectionVersion: number
  readonly accountEpoch: number
  readonly authEpoch: number
  readonly telemetryScopeEpoch: string
  readonly sessionEpoch: number
  readonly snapshot: VerifiedTrialEvidenceSnapshot
  revoked: boolean
}

const runnerTokenMap = new WeakMap<object, StoredRunnerRecord>()
const hostHandleMap = new WeakMap<object, StoredHostRecord>()
const activeRunnerTokenOrder: RunnerTrialEvidenceToken[] = []
const activeHostHandleOrder: TrustedTrialEvidenceHandle[] = []
let seq = 0

function nextId(prefix: string): string {
  seq += 1
  const rand = Math.random().toString(36).slice(2, 10)
  return `${prefix}-${seq}-${rand}`
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object') return value
  Object.freeze(value)
  for (const key of Object.keys(value)) {
    const child = (value as Record<string, unknown>)[key]
    if (child && typeof child === 'object' && !Object.isFrozen(child)) {
      deepFreeze(child)
    }
  }
  return value
}

function removeFromOrder<T extends object>(list: T[], item: T): void {
  const idx = list.indexOf(item)
  if (idx >= 0) list.splice(idx, 1)
}

function isValidOwner(owner: unknown): owner is RunnerTrialEvidenceOwner {
  if (!owner || typeof owner !== 'object') return false
  const o = owner as Partial<RunnerTrialEvidenceOwner>
  if (!isValidDesignScopeKey(o.scopeKey)) return false
  if (!Number.isSafeInteger(o.connectionVersion) || (o.connectionVersion as number) < 0) return false
  if (!Number.isSafeInteger(o.accountEpoch) || (o.accountEpoch as number) < 0) return false
  if (!Number.isSafeInteger(o.authEpoch) || (o.authEpoch as number) < 0) return false
  if (!Number.isSafeInteger(o.sessionEpoch) || (o.sessionEpoch as number) < 0) return false
  if (typeof o.telemetryScopeEpoch !== 'string') return false
  return true
}

function cloneSnapshot(src: VerifiedTrialEvidenceSnapshot): VerifiedTrialEvidenceSnapshot {
  return {
    scopeKey: src.scopeKey,
    runId: src.runId,
    completedAt: src.completedAt,
    trialPolicyVersion: src.trialPolicyVersion,
    fixtureVersion: src.fixtureVersion,
    matrixVersion: src.matrixVersion,
    designId: src.designId,
    designVersion: src.designVersion,
    designRevision: src.designRevision,
    designContentDigest: src.designContentDigest,
    planDigest: src.planDigest,
    ...(src.trialPlanDigest ? { trialPlanDigest: src.trialPlanDigest } : {}),
    graphContentId: src.graphContentId,
    catalogSignature: src.catalogSignature,
    rulesVersion: src.rulesVersion,
    terminalStatus: 'succeeded',
    manualConfirmedStepIds: [...src.manualConfirmedStepIds],
    stepCapabilities: src.stepCapabilities.map(s => ({
      stepId: s.stepId,
      capabilityId: s.capabilityId,
      capabilityVersion: s.capabilityVersion,
      mode: s.mode,
      status: s.status,
    })),
  }
}

export function getTrialEvidenceRegistryCounters(): {
  readonly activeRunnerTokens: number
  readonly activeHostHandles: number
} {
  return {
    activeRunnerTokens: activeRunnerTokenOrder.length,
    activeHostHandles: activeHostHandleOrder.length,
  }
}

/** Called strictly by trial runner finalize('succeeded') with authoritative runner owner. */
export function mintRunnerTrialEvidence(
  input: RunnerTrialEvidenceMintInput,
): RunnerTrialEvidenceToken | null {
  if (!isValidOwner(input?.owner)) return null
  if (input.terminalStatus !== 'succeeded') return null
  if (!isValidAuthoritativeGraphContentId(input.graphContentId)) return null
  if (!Array.isArray(input.stepCapabilities) || !input.stepCapabilities.length) {
    return null
  }
  const rawSteps: readonly ReleaseStepCapabilityEvidence[] = input.stepCapabilities
  const normalizedSteps: ReleaseStepCapabilityEvidence[] = rawSteps.map(s => ({ ...s }))
  if (normalizedSteps.some(s => s.status !== 'succeeded' || s.mode === 'disabled')) {
    return null
  }

  // Enforce bounded runner token registry (evict oldest unconsumed token).
  while (activeRunnerTokenOrder.length >= MAX_ACTIVE_RUNNER_TOKENS) {
    const oldest = activeRunnerTokenOrder.shift()
    if (oldest) {
      const oldRec = runnerTokenMap.get(oldest)
      if (oldRec) oldRec.consumed = true
      runnerTokenMap.delete(oldest)
    }
  }

  const tokenId = nextId('kt-rtok')
  const frozenOwner = deepFreeze({ ...input.owner })
  const frozenInput = deepFreeze({
    ...input,
    owner: frozenOwner,
    manualConfirmedStepIds: [...input.manualConfirmedStepIds],
    stepCapabilities: normalizedSteps,
  })
  const token: RunnerTrialEvidenceToken = Object.freeze({
    [RUNNER_TOKEN_BRAND]: true as const,
    tokenId,
    runId: input.runId,
  })
  runnerTokenMap.set(token, { owner: frozenOwner, input: frozenInput, consumed: false })
  activeRunnerTokenOrder.push(token)
  return token
}

/** Bind a genuine runner token into a session-scoped host handle usable for Release Review. */
export function bindHostTrialEvidenceHandle(
  token: unknown,
  ctx: {
    readonly scope: TrustedDesignScope
    readonly sessionEpoch: number
    readonly planDigest: string
    readonly trialPlanDigest?: string
    readonly runNonce?: string
    readonly routeGeneration?: number
    readonly gateGeneration?: number
  },
): TrustedTrialEvidenceHandle | null {
  if (!token || typeof token !== 'object') return null
  const stored = runnerTokenMap.get(token)
  if (!stored || stored.consumed) return null
  // Consume & remove atomically on first bind attempt (even if owner mismatches).
  stored.consumed = true
  runnerTokenMap.delete(token)
  removeFromOrder(activeRunnerTokenOrder, token as RunnerTrialEvidenceToken)

  const o = stored.owner
  if (
    o.scopeKey !== ctx.scope.scopeKey ||
    o.connectionVersion !== ctx.scope.connectionVersion ||
    o.accountEpoch !== ctx.scope.accountEpoch ||
    o.authEpoch !== ctx.scope.authEpoch ||
    o.telemetryScopeEpoch !== ctx.scope.telemetryScopeEpoch ||
    o.sessionEpoch !== ctx.sessionEpoch
  ) {
    return null
  }
  if (o.trialPlanDigest !== undefined && ctx.trialPlanDigest !== o.trialPlanDigest) {
    return null
  }
  if (o.runNonce !== undefined && ctx.runNonce !== o.runNonce) {
    return null
  }
  if (o.routeGeneration !== undefined && ctx.routeGeneration !== o.routeGeneration) {
    return null
  }
  if (o.gateGeneration !== undefined && ctx.gateGeneration !== o.gateGeneration) {
    return null
  }

  // Enforce bounded host handle registry (evict oldest handle).
  while (activeHostHandleOrder.length >= MAX_ACTIVE_HOST_HANDLES) {
    const oldest = activeHostHandleOrder.shift()
    if (oldest) {
      const oldRec = hostHandleMap.get(oldest)
      if (oldRec) oldRec.revoked = true
      hostHandleMap.delete(oldest)
    }
  }

  const handleId = nextId('kt-ev')
  const frozenSnapshot: VerifiedTrialEvidenceSnapshot = deepFreeze({
    scopeKey: ctx.scope.scopeKey,
    runId: stored.input.runId,
    completedAt: stored.input.completedAt,
    trialPolicyVersion: stored.input.trialPolicyVersion,
    fixtureVersion: stored.input.fixtureVersion,
    matrixVersion: RELEASE_MATRIX_VERSION,
    designId: stored.input.designId,
    designVersion: stored.input.designVersion,
    designRevision: stored.input.designRevision,
    designContentDigest: stored.input.designContentDigest,
    planDigest: ctx.planDigest,
    ...(stored.input.trialPlanDigest ? { trialPlanDigest: stored.input.trialPlanDigest } : {}),
    graphContentId: stored.input.graphContentId,
    catalogSignature: stored.input.catalogSignature,
    rulesVersion: stored.input.rulesVersion,
    terminalStatus: 'succeeded' as const,
    manualConfirmedStepIds: [...stored.input.manualConfirmedStepIds],
    stepCapabilities: stored.input.stepCapabilities.map(s => ({ ...s })),
  })
  const handle: TrustedTrialEvidenceHandle = Object.freeze({
    [HOST_HANDLE_BRAND]: true as const,
    handleId,
    runId: stored.input.runId,
    designId: stored.input.designId,
    designVersion: stored.input.designVersion,
    designRevision: stored.input.designRevision,
  })
  hostHandleMap.set(handle, {
    scopeKey: ctx.scope.scopeKey,
    connectionVersion: ctx.scope.connectionVersion,
    accountEpoch: ctx.scope.accountEpoch,
    authEpoch: ctx.scope.authEpoch,
    telemetryScopeEpoch: ctx.scope.telemetryScopeEpoch,
    sessionEpoch: ctx.sessionEpoch,
    snapshot: frozenSnapshot,
    revoked: false,
  })
  activeHostHandleOrder.push(handle)
  return handle
}

/**
 * Verify a host evidence handle against live scope & epochs.
 * Returns a fresh defensive deep clone of the deep-frozen internal snapshot.
 */
export function resolveTrustedTrialEvidenceHandle(
  handle: unknown,
  live: { readonly scope: TrustedDesignScope; readonly sessionEpoch: number },
): VerifiedTrialEvidenceSnapshot | null {
  if (!handle || typeof handle !== 'object') return null
  const rec = hostHandleMap.get(handle)
  if (!rec || rec.revoked) return null
  if (
    rec.scopeKey !== live.scope.scopeKey ||
    rec.connectionVersion !== live.scope.connectionVersion ||
    rec.accountEpoch !== live.scope.accountEpoch ||
    rec.authEpoch !== live.scope.authEpoch ||
    rec.telemetryScopeEpoch !== live.scope.telemetryScopeEpoch ||
    rec.sessionEpoch !== live.sessionEpoch
  ) {
    return null
  }
  return cloneSnapshot(rec.snapshot)
}

export function revokeRunnerTrialEvidenceToken(token: unknown): void {
  if (!token || typeof token !== 'object') return
  const rec = runnerTokenMap.get(token)
  if (rec) {
    rec.consumed = true
    runnerTokenMap.delete(token)
    removeFromOrder(activeRunnerTokenOrder, token as RunnerTrialEvidenceToken)
  }
}

export function revokeTrialEvidenceHandle(handle: unknown): void {
  if (!handle || typeof handle !== 'object') return
  const rec = hostHandleMap.get(handle)
  if (rec) {
    rec.revoked = true
    hostHandleMap.delete(handle)
    removeFromOrder(activeHostHandleOrder, handle as TrustedTrialEvidenceHandle)
  }
}

export function revokeAllTrialEvidenceForScope(scopeKey?: string): void {
  if (!scopeKey) {
    for (const tok of activeRunnerTokenOrder.splice(0)) {
      const rec = runnerTokenMap.get(tok)
      if (rec) rec.consumed = true
      runnerTokenMap.delete(tok)
    }
    for (const h of activeHostHandleOrder.splice(0)) {
      const rec = hostHandleMap.get(h)
      if (rec) rec.revoked = true
      hostHandleMap.delete(h)
    }
    return
  }
  for (let i = activeRunnerTokenOrder.length - 1; i >= 0; i -= 1) {
    const tok = activeRunnerTokenOrder[i]
    const rec = runnerTokenMap.get(tok)
    if (rec && rec.owner.scopeKey === scopeKey) {
      rec.consumed = true
      runnerTokenMap.delete(tok)
      activeRunnerTokenOrder.splice(i, 1)
    }
  }
  for (let i = activeHostHandleOrder.length - 1; i >= 0; i -= 1) {
    const h = activeHostHandleOrder[i]
    const rec = hostHandleMap.get(h)
    if (rec && rec.scopeKey === scopeKey) {
      rec.revoked = true
      hostHandleMap.delete(h)
      activeHostHandleOrder.splice(i, 1)
    }
  }
}
