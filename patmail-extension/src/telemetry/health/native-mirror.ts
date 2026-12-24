import type { TelemetryEventV1 } from '../contracts/events'
import { TelemetryOutboxStore } from '../persistence/indexed-db'
import { sanitizeTelemetryEvent, utf8ByteLength } from '../redaction/sanitizer'

export const NATIVE_FRAME_MAX_BYTES = 52 * 1024

export type NativeBridgeSender = (
  command: 'telemetry_append_batch' | 'telemetry_query_status' | 'telemetry_sync_request',
  payload: Record<string, unknown>
) => Promise<{ ok?: boolean; acceptedEventIds?: string[]; error?: string; mirroredCount?: number }>

export interface NativeMirrorOptions {
  store: TelemetryOutboxStore
  sendCommand?: NativeBridgeSender
  maxBatch?: number
  maxFrameBytes?: number
}

/**
 * Split events into byte-bounded chunks strictly below the 64 KiB Native Messaging frame limit (REG-015).
 */
export function chunkEventsByFrameBytes(
  events: readonly TelemetryEventV1[],
  maxFrameBytes = NATIVE_FRAME_MAX_BYTES
): TelemetryEventV1[][] {
  const chunks: TelemetryEventV1[][] = []
  let current: TelemetryEventV1[] = []
  let currentBytes = 256 // Reserve headroom for protocol envelope/nonce/requestId

  for (const ev of events) {
    const evBytes = utf8ByteLength(JSON.stringify(ev)) + 2
    if (evBytes > maxFrameBytes) {
      // Skip oversized single event without blocking remaining mirror batches
      continue
    }
    if (current.length > 0 && currentBytes + evBytes > maxFrameBytes) {
      chunks.push(current)
      current = []
      currentBytes = 256
    }
    current.push(ev)
    currentBytes += evBytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/**
 * Optional Desktop Manager SQLite mirror via Native Messaging.
 * Automatically degrades to IndexedDB-only mode when Native Host is unavailable.
 */
export class TelemetryNativeMirror {
  private readonly store: TelemetryOutboxStore
  private readonly sendCommand?: NativeBridgeSender
  private readonly maxBatch: number
  private readonly maxFrameBytes: number
  private available = false
  private lastCheckAtMs = 0

  constructor(options: NativeMirrorOptions) {
    this.store = options.store
    this.sendCommand = options.sendCommand
    this.maxBatch = options.maxBatch ?? 50
    this.maxFrameBytes = options.maxFrameBytes ?? NATIVE_FRAME_MAX_BYTES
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

      const sanitized: TelemetryEventV1[] = unmirrored.map(r => sanitizeTelemetryEvent(r.event))
      const chunks = chunkEventsByFrameBytes(sanitized, this.maxFrameBytes)
      let mirrored = 0

      for (const chunk of chunks) {
        const reply = await this.sendCommand('telemetry_append_batch', {
          protocolVersion: 1,
          events: chunk,
        })
        if (reply?.ok === true && Array.isArray(reply.acceptedEventIds)) {
          this.available = true
          await this.store.markDesktopMirrored(reply.acceptedEventIds)
          mirrored += reply.acceptedEventIds.length
        } else {
          this.available = false
          return { mirrored, degraded: true }
        }
      }
      return { mirrored, degraded: false }
    } catch {
      this.available = false
      this.lastCheckAtMs = Date.now()
      return { mirrored: 0, degraded: true }
    }
  }
}
