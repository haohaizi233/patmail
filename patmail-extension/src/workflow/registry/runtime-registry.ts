import { defaultWorkflowCatalog, type WorkflowCatalog } from '../catalog'
import { loadWorkflowCatalog, watchWorkflowCatalog } from '../catalog-store'
import { buildWorkflowRegistry } from './registry'
import type { WorkflowRecord, WorkflowRegistry } from './types'

export interface WorkflowRegistrySnapshot {
  readonly revision: number
  readonly fingerprint: string
  readonly generatedAt: number
  readonly hydrated: boolean
  readonly workflows: readonly WorkflowRecord[]
  readonly byId: ReadonlyMap<string, WorkflowRecord>
  readonly registry: WorkflowRegistry
}

export type RegistryChangeListener = (snapshot: WorkflowRegistrySnapshot) => void

export interface RuntimeWorkflowRegistryOptions {
  loadCatalog?: () => Promise<WorkflowCatalog>
  watchCatalog?: (listener: (catalog: WorkflowCatalog) => void) => () => void
  debounceMs?: number
  now?: () => number
}

function computeRegistryFingerprint(registry: WorkflowRegistry): string {
  const parts = registry.workflows
    .map(r => {
      const m = r.metadata
      const meas = m.measurement
      const caps = [...r.entry.requiredCapabilities].sort().join(',')
      return [
        m.id,
        m.source,
        m.categoryId,
        m.operationType,
        m.recommendation.lifecycle,
        meas?.profile ?? '',
        meas?.unit ?? '',
        meas?.measurementVersion ?? '',
        caps,
        m.title,
      ].join(':')
    })
    .sort()
    .join('|')

  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < parts.length; i += 1) {
    const ch = parts.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch + ((i + 1) << 1)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `reg_${registry.workflows.length}_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

function buildSnapshot(
  registry: WorkflowRegistry,
  revision: number,
  hydrated: boolean,
  generatedAt: number
): WorkflowRegistrySnapshot {
  const byId = new Map<string, WorkflowRecord>()
  for (const wf of registry.workflows) {
    byId.set(wf.metadata.id, wf)
  }
  return Object.freeze({
    revision,
    fingerprint: computeRegistryFingerprint(registry),
    generatedAt,
    hydrated,
    workflows: Object.freeze([...registry.workflows]),
    byId,
    registry,
  })
}

/**
 * Single authoritative runtime workflow registry shared by workbench, execution runtime,
 * telemetry discovery, and catalog reporting. Reuses catalog-store and buildWorkflowRegistry.
 */
export class RuntimeWorkflowRegistry {
  private readonly loadCatalog: () => Promise<WorkflowCatalog>
  private readonly watchCatalog: (listener: (catalog: WorkflowCatalog) => void) => () => void
  private readonly debounceMs: number
  private readonly now: () => number
  private readonly listeners = new Set<RegistryChangeListener>()

  private snapshot: WorkflowRegistrySnapshot
  private revision = 0
  private watchSeq = 0
  private hydrated = false
  private disposed = false
  private unwatch: (() => void) | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private pendingCatalog: WorkflowCatalog | null = null
  private hydratePromise: Promise<void> | null = null

  constructor(options: RuntimeWorkflowRegistryOptions = {}) {
    this.loadCatalog = options.loadCatalog ?? loadWorkflowCatalog
    this.watchCatalog = options.watchCatalog ?? watchWorkflowCatalog
    this.debounceMs = options.debounceMs ?? 0
    this.now = options.now ?? (() => Date.now())

    const initialRegistry = buildWorkflowRegistry(defaultWorkflowCatalog().workflows)
    this.snapshot = buildSnapshot(initialRegistry, this.revision, false, this.now())
    this.attachWatch()
  }

  private attachWatch(): void {
    if (this.unwatch || this.disposed) return
    try {
      this.unwatch = this.watchCatalog(catalog => {
        if (this.disposed) return
        this.watchSeq += 1
        this.hydrated = true
        this.scheduleApply(catalog)
      })
    } catch {
      this.unwatch = null
    }
  }

  private scheduleApply(catalog: WorkflowCatalog): void {
    if (this.debounceMs <= 0) {
      this.applyCatalog(catalog, true)
      return
    }
    this.pendingCatalog = catalog
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      const next = this.pendingCatalog
      this.pendingCatalog = null
      if (next && !this.disposed) {
        this.applyCatalog(next, true)
      }
    }, this.debounceMs)
  }

  flushPending(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.pendingCatalog && !this.disposed) {
      const next = this.pendingCatalog
      this.pendingCatalog = null
      this.applyCatalog(next, true)
    }
  }

  private applyCatalog(catalog: WorkflowCatalog, hydrated: boolean): boolean {
    let nextRegistry: WorkflowRegistry
    try {
      nextRegistry = buildWorkflowRegistry(catalog.workflows)
    } catch {
      // Keep last valid snapshot on invalid catalog payloads.
      return false
    }
    const nextFingerprint = computeRegistryFingerprint(nextRegistry)
    const changed = nextFingerprint !== this.snapshot.fingerprint
    if (!changed && this.snapshot.hydrated === hydrated) {
      return false
    }
    if (changed) {
      this.revision += 1
    }
    this.hydrated = hydrated
    this.snapshot = buildSnapshot(nextRegistry, this.revision, hydrated, this.now())
    if (changed) {
      for (const listener of this.listeners) {
        try {
          listener(this.snapshot)
        } catch {
          // Isolate subscriber errors.
        }
      }
    }
    return changed
  }

  async hydrate(): Promise<void> {
    if (this.disposed) return
    if (this.hydratePromise) return this.hydratePromise
    const startedSeq = this.watchSeq
    this.hydratePromise = (async () => {
      try {
        const catalog = await this.loadCatalog()
        // Never let a stale async load overwrite a newer watchCatalog push.
        if (this.disposed || this.watchSeq !== startedSeq) return
        this.applyCatalog(catalog, true)
      } catch {
        // Retain last valid snapshot on storage load failure.
      } finally {
        this.hydratePromise = null
      }
    })()
    return this.hydratePromise
  }

  async refresh(): Promise<WorkflowRegistrySnapshot> {
    this.flushPending()
    const startedSeq = this.watchSeq
    try {
      const catalog = await this.loadCatalog()
      if (!this.disposed && this.watchSeq === startedSeq) {
        this.applyCatalog(catalog, true)
      }
    } catch {
      // Retain last valid snapshot.
    }
    return this.snapshot
  }

  getSnapshot(): WorkflowRegistrySnapshot {
    this.flushPending()
    return this.snapshot
  }

  isHydrated(): boolean {
    return this.hydrated
  }

  subscribe(listener: RegistryChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.pendingCatalog = null
    if (this.unwatch) {
      this.unwatch()
      this.unwatch = null
    }
    this.listeners.clear()
  }
}

let sharedRuntimeRegistry: RuntimeWorkflowRegistry | null = null

export function getRuntimeWorkflowRegistry(): RuntimeWorkflowRegistry {
  if (!sharedRuntimeRegistry) {
    sharedRuntimeRegistry = new RuntimeWorkflowRegistry()
  }
  return sharedRuntimeRegistry
}

export function resetRuntimeWorkflowRegistryForTests(): void {
  if (sharedRuntimeRegistry) {
    sharedRuntimeRegistry.dispose()
    sharedRuntimeRegistry = null
  }
}
