// Pure single-use application-layer commit permit for Phase 14.9 Release Candidates.
// Backed by a module-private WeakMap so arbitrary callers cannot forge a permit without
// going through release-service.ts after authoritative review & ticket consumption.
// NOTE: This is an application-layer integrity boundary (NOT defense against device-owner JS).

const COMMIT_PERMIT_BRAND = Symbol('patmail.releaseCommitPermit')

export interface ReleaseCommitPermitBinding {
  readonly scopeKey: string
  readonly releaseId: string
  readonly operationId: string
  readonly intent: 'create_rc' | 'append_rc' | 'revoke_rc'
  readonly expectedRevision: number
  readonly requestDigest: string
}

export interface ReleaseCommitPermit {
  readonly [COMMIT_PERMIT_BRAND]: true
}

const activePermits = new WeakMap<object, ReleaseCommitPermitBinding>()

/** Issue a single-use frozen permit bound to exact target, intent, revision & requestDigest. */
export function issueTrustedReleaseCommitPermit(
  binding: ReleaseCommitPermitBinding,
): ReleaseCommitPermit {
  const permit: ReleaseCommitPermit = Object.freeze({
    [COMMIT_PERMIT_BRAND]: true as const,
  })
  activePermits.set(permit, Object.freeze({ ...binding }))
  return permit
}

/** Atomically consume and verify a permit. Always deletes on lookup (single-use even on mismatch). */
export function consumeTrustedReleaseCommitPermit(
  permit: unknown,
  expected: ReleaseCommitPermitBinding,
): boolean {
  if (!permit || typeof permit !== 'object') return false
  const stored = activePermits.get(permit)
  if (!stored) return false
  activePermits.delete(permit)
  return (
    stored.scopeKey === expected.scopeKey &&
    stored.releaseId === expected.releaseId &&
    stored.operationId === expected.operationId &&
    stored.intent === expected.intent &&
    stored.expectedRevision === expected.expectedRevision &&
    stored.requestDigest === expected.requestDigest
  )
}
