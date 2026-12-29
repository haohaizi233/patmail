/**
 * Persistence adapter for compact activity recovery summaries.
 * Survives MV3 Service Worker recycling without storing user content or raw errors.
 */

import { ACTIVITY_SUMMARY_STORAGE_KEY, type PersistedActivitySummary } from './contracts'

export interface ActivityStorageAdapter {
  load(): Promise<PersistedActivitySummary | null>
  save(summary: PersistedActivitySummary): Promise<void>
}

export class MemoryActivityStorageAdapter implements ActivityStorageAdapter {
  private snapshot: PersistedActivitySummary | null = null

  load(): Promise<PersistedActivitySummary | null> {
    return Promise.resolve(this.snapshot)
  }

  save(summary: PersistedActivitySummary): Promise<void> {
    this.snapshot = summary
    return Promise.resolve()
  }
}

export class ChromeActivityStorageAdapter implements ActivityStorageAdapter {
  private readonly fallback = new MemoryActivityStorageAdapter()

  async load(): Promise<PersistedActivitySummary | null> {
    if (typeof chrome === 'undefined' || !chrome.storage?.local?.get) {
      return this.fallback.load()
    }
    try {
      const data = await chrome.storage.local.get(ACTIVITY_SUMMARY_STORAGE_KEY)
      const raw = data?.[ACTIVITY_SUMMARY_STORAGE_KEY] as PersistedActivitySummary | undefined
      if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.activeRecords)) {
        return null
      }
      return raw
    } catch {
      return this.fallback.load()
    }
  }

  async save(summary: PersistedActivitySummary): Promise<void> {
    if (typeof chrome === 'undefined' || !chrome.storage?.local?.set) {
      return this.fallback.save(summary)
    }
    try {
      await chrome.storage.local.set({ [ACTIVITY_SUMMARY_STORAGE_KEY]: summary })
    } catch {
      await this.fallback.save(summary)
    }
  }
}
