// In-memory unforgeable trial evidence registry for Phase 14.9.
// Uses a private Symbol brand + module-private Map so UI JSON payloads can NEVER forge trial evidence.
// Strictly ZERO persistence: cleared immediately on close, cancel, revoke, scope/epoch/gate/route change.

import {
  RELEASE_MATRIX_VERSION,
  type ReleaseStepCapabilityEvidence,
} from '../../workflow/releases/contracts'
import type { VerifiedTrialEvidenceSnapshot } from '../../workflow/releases/evidence'
import type { TrustedDesignScope } from '../../workflow/designs/scope'

const RUNNER_TOKEN_BRAND = Symbol('patmail.trialRunnerEvidenceToken')
const HOST_HANDLE_BRAND = Symbol('patmail.hostTrialEvidenceHandle')

export interface RunnerTrialEvidenceMintInput {
  readonly runId: string
  readonly completedAt: string
  readonly trialPolicyVersion: string
  readonly fixtureVersion: string
  readonly designId: string
  readonly designVersion: number
  readonly designRevision: number
  readonly designContentDigest: string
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

const runnerTokens = new Map<string, StoredRunnerRecord>()
const hostHandles = new Map<string, StoredHostRecord>()
let seq = 0

function nextId(prefix: string): string {
  seq += 1
  const rand = Math.random().toString(36).slice(2, 10)
  return `${prefix}-${seq}-${rand}`
}

/** Called strictly by trial runner finalize('succeeded') after final sync auth & deadline checks. */
export function mintRunnerTrialEvidence(
  input: RunnerTrialEvidenceMintInput,
): RunnerTrialEvidenceToken | null {
  if (input.terminalStatus !== 'succeeded') return null
  if (!input.stepCapabilities.length || input.stepCapabilities.some(s => s.status !== 'succeeded')) {
    return null
  }
  const tokenId = nextId('kt-rtok')
  runnerTokens.set(tokenId, { input: { ...input, stepCapabilities: input.stepCapabilities.map(s => ({ ...s })), manualConfirmedStepIds: [...input.manualConfirmedStepIds] }, consumed: false })
  return Object.freeze({
    [RUNNER_TOKEN_BRAND]: true as const,
    tokenId,
    runId: input.runId,
  })
}

/** Bind a genuine runner token into a session-scoped host handle usable for Release Review. */
export function bindHostTrialEvidenceHandle(
  token: unknown,
  ctx: {
    readonly scope: TrustedDesignScope
    readonly sessionEpoch: number
    readonly planDigest: string
  },
): TrustedTrialEvidenceHandle | null {
  if (!token || typeof token !== 'object') return null
  const candidate = token as Partial<RunnerTrialEvidenceToken>
  if (candidate[RUNNER_TOKEN_BRAND] !== true || typeof candidate.tokenId !== 'string') return null
  const stored = runnerTokens.get(candidate.tokenId)
  if (!stored || stored.consumed) return null
  stored.consumed = true
  runnerTokens.delete(candidate.tokenId)

  const handleId = nextId('kt-ev')
  const snapshot: VerifiedTrialEvidenceSnapshot = {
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
    graphContentId: stored.input.graphContentId,
    catalogSignature: stored.input.catalogSignature,
    rulesVersion: stored.input.rulesVersion,
    terminalStatus: 'succeeded',
    manualConfirmedStepIds: [...stored.input.manualConfirmedStepIds],
    stepCapabilities: stored.input.stepCapabilities.map(s => ({ ...s })),
  }
  hostHandles.set(handleId, {
    scopeKey: ctx.scope.scopeKey,
    connectionVersion: ctx.scope.connectionVersion,
    accountEpoch: ctx.scope.accountEpoch,
    authEpoch: ctx.scope.authEpoch,
    telemetryScopeEpoch: ctx.scope.telemetryScopeEpoch,
    sessionEpoch: ctx.sessionEpoch,
    snapshot,
    revoked: false,
  })
  return Object.freeze({
    [HOST_HANDLE_BRAND]: true as const,
    handleId,
    runId: stored.input.runId,
    designId: stored.input.designId,
    designVersion: stored.input.designVersion,
    designRevision: stored.input.designRevision,
  })
}

/** Verify a host evidence handle against live scope & epochs. Returns null for forged/revoked/mismatched handles. */
export function resolveTrustedTrialEvidenceHandle(
  handle: unknown,
  live: { readonly scope: TrustedDesignScope; readonly sessionEpoch: number },
): VerifiedTrialEvidenceSnapshot | null {
  if (!handle || typeof handle !== 'object') return null
  const candidate = handle as Partial<TrustedTrialEvidenceHandle>
  if (candidate[HOST_HANDLE_BRAND] !== true || typeof candidate.handleId !== 'string') return null
  const rec = hostHandles.get(candidate.handleId)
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
  return rec.snapshot
}

export function revokeTrialEvidenceHandle(handle: unknown): void {
  if (!handle || typeof handle !== 'object') return
  const candidate = handle as Partial<TrustedTrialEvidenceHandle>
  if (candidate[HOST_HANDLE_BRAND] !== true || typeof candidate.handleId !== 'string') return
  const rec = hostHandles.get(candidate.handleId)
  if (rec) {
    rec.revoked = true
    hostHandles.delete(candidate.handleId)
  }
}

export function revokeAllTrialEvidenceForScope(scopeKey?: string): void {
  if (!scopeKey) {
    runnerTokens.clear()
    hostHandles.clear()
    return
  }
  for (const [id, rec] of hostHandles.entries()) {
    if (rec.scopeKey === scopeKey) {
      rec.revoked = true
      hostHandles.delete(id)
    }
  }
}
