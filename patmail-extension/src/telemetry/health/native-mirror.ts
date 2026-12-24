import type { TelemetryEventV1 } from '../contracts/events'
import { TelemetryOutboxStore } from '../persistence/indexed-db'
import { sanitizeTelemetryEvent } from '../redaction/sanitizer'

export type NativeBridgeSender = (
  command: 'telemetry_append_batch' | 'telemetry_query_status' | 'telemetry_sync_request',
  payload: Record<string, unknown>
) => Promise<{ ok?: boolean; acceptedEventIds?: string[]; error?: string; mirroredCount?: number }>

export interface NativeMirrorOptions {
  store: TelemetryOutboxStore
  sendCommand?: NativeBridgeSender
  maxBatch?: number
}

/**
 * Optional Desktop Manager SQLite mirror via Native Messaging.
 * Automatically degrades to IndexedDB-only mode when Native Host is unavailable.
 */
export class TelemetryNativeMirror {
  private readonly store: TelemetryOutboxStore
  private readonly sendCommand?: NativeBridgeSender
  private readonly maxBatch: number
  private available = false
  private lastCheckAtMs = 0

  constructor(options: NativeMirrorOptions) {
    this.store = options.store
    this.sendCommand = options.sendCommand
    this.maxBatch = options.maxBatch ?? 50
  }

  get isAvailable(): boolean {
    return this.available
  }

  async checkStatus(): Promise<boolean> {
    if (!this.sendCommand) {
      this.available = false
      return false
    }
    this.lastCheckAtMs = Date.now()
    try {
      const reply = await this.sendCommand('telemetry_query_status', {})
      this.available = reply?.ok === true
    } catch {
      this.available = false
    }
    return this.available
  }

  async mirrorPending(): Promise<{ mirrored: number; degraded: boolean }> {
    if (!this.sendCommand) return { mirrored: 0, degraded: true }
    if (!this.available && Date.now() - this.lastCheckAtMs < 60_000) {
      return { mirrored: 0, degraded: true }
    }
    try {
      const pending = await this.store.listPendingEvents(this.maxBatch)
      const unmirrored = pending.filter(r => !r.desktopMirrored)
      if (unmirrored.length === 0) return { mirrored: 0, degraded: !this.available }

      const events: TelemetryEventV1[] = unmirrored.map(r => sanitizeTelemetryEvent(r.event))
      const reply = await this.sendCommand('telemetry_append_batch', {
        protocolVersion: 1,
        events,
      })
      if (reply?.ok === true && Array.isArray(reply.acceptedEventIds)) {
        this.available = true
        await this.store.markDesktopMirrored(reply.acceptedEventIds)
        return { mirrored: reply.acceptedEventIds.length, degraded: false }
      }
      this.available = false
      return { mirrored: 0, degraded: true }
    } catch {
      this.available = false
      this.lastCheckAtMs = Date.now()
      return { mirrored: 0, degraded: true }
    }
  }
}
