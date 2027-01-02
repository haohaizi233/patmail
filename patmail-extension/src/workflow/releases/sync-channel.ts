// Zero-payload cross-tab invalidation channel for Phase 14.9 Release Candidates.
// Broadcasts ONLY `{ seq, ts }` — never scopeKey, releaseId, inputs, outputs, or secrets.

const CHANNEL_NAME = 'patmail-ocean-releases-invalidation-v1'
const STORAGE_KEY = 'patmail.oceanReleases.invalidation.v1'

let localSeq = 0

export interface ReleaseInvalidationSignal {
  readonly seq: number
  readonly ts: number
}

export function publishReleaseInvalidation(): void {
  localSeq += 1
  const signal: ReleaseInvalidationSignal = { seq: localSeq, ts: Date.now() }
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel(CHANNEL_NAME)
      ch.postMessage(signal)
      ch.close()
    } catch {
      // Ignore broadcast channel errors
    }
  }
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(signal))
    } catch {
      // Ignore storage errors
    }
  }
}

export function subscribeReleaseInvalidation(onSignal: () => void): () => void {
  let channel: BroadcastChannel | null = null
  let unsubscribed = false

  const safeNotify = () => {
    if (!unsubscribed) onSignal()
  }

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(CHANNEL_NAME)
      channel.onmessage = () => safeNotify()
    } catch {
      channel = null
    }
  }

  const onStorage = (ev: StorageEvent) => {
    if (ev.key === STORAGE_KEY) safeNotify()
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage)
  }

  return () => {
    unsubscribed = true
    if (channel) {
      try {
        channel.onmessage = null
        channel.close()
      } catch {
        // Ignore close errors
      }
      channel = null
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorage)
    }
  }
}
