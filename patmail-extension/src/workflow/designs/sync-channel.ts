// Zero-payload cross-tab invalidation channel for Personal Workflow Designs.
// Signals contain ONLY { eventId, ts, kind: 'changed' } — never scopeKey, title, or design content.

export const DESIGN_SYNC_CHANNEL_NAME = 'patmail.oceanDesigns.invalidation.v1'
export const DESIGN_SYNC_STORAGE_KEY = 'patmail.oceanDesigns.invalidation.v1'

export interface DesignInvalidationSignal {
  readonly eventId: string
  readonly ts: number
  readonly kind: 'changed'
}

let seq = 0

function createSignal(): DesignInvalidationSignal {
  seq += 1
  return {
    eventId: `sig-${Date.now()}-${seq}-${Math.random().toString(36).slice(2, 8)}`,
    ts: Date.now(),
    kind: 'changed',
  }
}

export function broadcastDesignInvalidation(): void {
  const signal = createSignal()
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel(DESIGN_SYNC_CHANNEL_NAME)
      ch.postMessage(signal)
      ch.close()
    } catch {
      // Ignore BroadcastChannel restriction errors
    }
  }
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      globalThis.localStorage.setItem(DESIGN_SYNC_STORAGE_KEY, JSON.stringify(signal))
    }
  } catch {
    // Ignore storage restriction errors
  }
}

export function subscribeDesignInvalidation(listener: () => void): () => void {
  const seen = new Set<string>()
  const handle = (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return
    const rec = raw as { eventId?: unknown; kind?: unknown }
    if (rec.kind !== 'changed' || typeof rec.eventId !== 'string') return
    if (seen.has(rec.eventId)) return
    seen.add(rec.eventId)
    if (seen.size > 128) {
      const first = seen.values().next().value
      if (first) seen.delete(first)
    }
    listener()
  }

  let channel: BroadcastChannel | null = null
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(DESIGN_SYNC_CHANNEL_NAME)
      channel.onmessage = ev => handle(ev.data)
    } catch {
      channel = null
    }
  }

  const onStorage = (ev: StorageEvent) => {
    if (ev.key !== DESIGN_SYNC_STORAGE_KEY || !ev.newValue) return
    try {
      handle(JSON.parse(ev.newValue))
    } catch {
      // Ignore malformed signal
    }
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage)
  }

  return () => {
    if (channel) {
      try {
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
