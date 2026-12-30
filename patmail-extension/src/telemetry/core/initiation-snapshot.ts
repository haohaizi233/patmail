import type { EnrollmentScopeSnapshot, TelemetryActorInfo } from '../contracts/events'

/**
 * Immutable identity/enrollment snapshot captured synchronously when a network request starts.
 * Zero runtime imports so `architecture:check` stays cycle-free and Chrome 108 compatible.
 */
export interface InitiationClientSnapshot {
  actor?: TelemetryActorInfo
  actorUnresolved?: boolean
  enrollmentScope?: EnrollmentScopeSnapshot
  orgSwitchEpoch: number
}

export type InitiationSnapshotsMap = ReadonlyMap<object, InitiationClientSnapshot>

type SnapshotProvider = () => InitiationClientSnapshot

const MAX_PROVIDERS = 16
const providers = new Map<object, SnapshotProvider>()
let orgSwitchEpoch = 0

export function bumpOrgSwitchEpoch(): number {
  orgSwitchEpoch += 1
  return orgSwitchEpoch
}

export function getCurrentOrgSwitchEpoch(): number {
  return orgSwitchEpoch
}

/**
 * Registers a client snapshot provider keyed by an opaque token (the TelemetryClient instance).
 * Bounded at MAX_PROVIDERS to avoid unbounded growth in tests.
 */
export function registerInitiationSnapshotProvider(token: object, provider: SnapshotProvider): () => void {
  if (!providers.has(token) && providers.size >= MAX_PROVIDERS) {
    const oldestKey = providers.keys().next().value
    if (oldestKey !== undefined) providers.delete(oldestKey)
  }
  providers.set(token, provider)
  return () => {
    providers.delete(token)
  }
}

export function captureInitiationSnapshots(): InitiationSnapshotsMap | undefined {
  if (providers.size === 0) return undefined
  const out = new Map<object, InitiationClientSnapshot>()
  for (const [token, provider] of providers.entries()) {
    try {
      const snap = provider()
      out.set(token, {
        ...(snap.actor ? { actor: { ...snap.actor } } : {}),
        ...(snap.actorUnresolved ? { actorUnresolved: true } : {}),
        ...(snap.enrollmentScope ? { enrollmentScope: { ...snap.enrollmentScope } } : {}),
        orgSwitchEpoch: snap.orgSwitchEpoch,
      })
    } catch {
      // Never break request initiation if a snapshot provider throws.
    }
  }
  return out.size > 0 ? out : undefined
}
