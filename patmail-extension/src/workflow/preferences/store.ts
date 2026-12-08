import { isRecord } from '../../shared/guards'
import type { PreferencePatch, UserWorkspacePreferences } from './types'

export const WORKSPACE_PREFERENCES_PREFIX = 'patmail.workspacePreferences.v1.'
const LOCAL_SCOPE = 'local:default'
const DAY_MS = 86_400_000
const HISTORY_LIMIT = 100
const REFERENCE_LIMIT = 2048
const localMemory = new Map<string, UserWorkspacePreferences>()
const listeners = new Map<string, Set<(value: UserWorkspacePreferences) => void>>()
const queues = new Map<string, Promise<unknown>>()
let storageListenerReady = false

function clone(value: UserWorkspacePreferences): UserWorkspacePreferences {
  return structuredClone(value)
}

export function preferenceScope(input?: { easyOrigin?: string; operatorId?: string }): string {
  const operator = input?.operatorId?.trim().toLowerCase()
  if (!input?.easyOrigin || !operator) return LOCAL_SCOPE
  try {
    const origin = new URL(input.easyOrigin)
    if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return LOCAL_SCOPE
    return `easy:${encodeURIComponent(origin.origin)}:${encodeURIComponent(operator)}`
  } catch {
    return LOCAL_SCOPE
  }
}

export function defaultWorkspacePreferences(userScope = LOCAL_SCOPE): UserWorkspacePreferences {
  return {
    schemaVersion: 1, userScope, revision: 0, updatedAt: new Date(0).toISOString(),
    categoryOrder: [], hiddenCategoryIds: [], workflowOrderByCategory: {}, flatWorkflowOrder: [], hiddenWorkflowIds: [],
    pinnedWorkflowIds: [], favoriteWorkflowIds: [], favoriteOrder: [], recentWorkflowIds: [],
    usageStatistics: {}, preferredLandingView: 'workspace', showRecent: false,
    showRecommendations: false, selectedRoleTemplate: null
  }
}

function safeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 100
    && value !== '__proto__' && value !== 'constructor' && value !== 'prototype'
}

function unique(value: unknown, limit = REFERENCE_LIMIT): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(safeId))].slice(0, limit)
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

export function normalizeWorkspacePreferences(value: unknown, scope = LOCAL_SCOPE): UserWorkspacePreferences {
  const base = defaultWorkspacePreferences(scope)
  if (!isRecord(value) || value.userScope && value.userScope !== scope) return base
  const stats: UserWorkspacePreferences['usageStatistics'] = {}
  if (isRecord(value.usageStatistics)) {
    for (const [id, row] of Object.entries(value.usageStatistics).slice(0, REFERENCE_LIMIT)) {
      if (!safeId(id) || !isRecord(row)) continue
      stats[id] = {
        workflowId: id, openCount: count(row.openCount), lastUsedAt: typeof row.lastUsedAt === 'string' ? row.lastUsedAt : '',
        recentOpenEvents: unique(row.recentOpenEvents).slice(-HISTORY_LIMIT)
      }
    }
  }
  const order: Record<string, string[]> = {}
  if (isRecord(value.workflowOrderByCategory)) {
    for (const [id, items] of Object.entries(value.workflowOrderByCategory).slice(0, REFERENCE_LIMIT)) {
      if (safeId(id)) order[id] = unique(items)
    }
  }
  const landing = value.preferredLandingView
  return {
    ...base, revision: count(value.revision), updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : base.updatedAt,
    categoryOrder: unique(value.categoryOrder), hiddenCategoryIds: unique(value.hiddenCategoryIds), workflowOrderByCategory: order,
    flatWorkflowOrder: unique(value.flatWorkflowOrder),
    hiddenWorkflowIds: unique(value.hiddenWorkflowIds), pinnedWorkflowIds: unique(value.pinnedWorkflowIds),
    favoriteWorkflowIds: unique(value.favoriteWorkflowIds), favoriteOrder: unique(value.favoriteOrder),
    recentWorkflowIds: unique(value.recentWorkflowIds, 10), usageStatistics: stats,
    preferredLandingView: landing === 'classic' || landing === 'all' || landing === 'favorites' ? landing : 'workspace',
    showRecent: value.showRecent === true, showRecommendations: value.showRecommendations === true,
    selectedRoleTemplate: typeof value.selectedRoleTemplate === 'string' ? value.selectedRoleTemplate.slice(0, 140) : null
  }
}

function storageKey(scope: string): string {
  return WORKSPACE_PREFERENCES_PREFIX + encodeURIComponent(scope)
}

function publish(value: UserWorkspacePreferences): void {
  for (const listener of listeners.get(value.userScope) ?? []) listener(clone(value))
}

function ensureStorageListener(): void {
  if (storageListenerReady || typeof chrome === 'undefined' || !chrome.storage?.onChanged) return
  storageListenerReady = true
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return
    for (const [key, change] of Object.entries(changes)) {
      if (!key.startsWith(WORKSPACE_PREFERENCES_PREFIX)) continue
      let scope: string
      try {
        scope = decodeURIComponent(key.slice(WORKSPACE_PREFERENCES_PREFIX.length))
      } catch {
        continue
      }
      publish(normalizeWorkspacePreferences(change.newValue, scope))
    }
  })
}

export function watchWorkspacePreferences(scope: string, listener: (value: UserWorkspacePreferences) => void): () => void {
  ensureStorageListener()
  const group = listeners.get(scope) ?? new Set()
  group.add(listener)
  listeners.set(scope, group)
  return () => {
    group.delete(listener)
    if (!group.size) listeners.delete(scope)
  }
}

export async function loadWorkspacePreferences(scope = LOCAL_SCOPE): Promise<UserWorkspacePreferences> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return clone(localMemory.get(scope) ?? defaultWorkspacePreferences(scope))
  }
  const key = storageKey(scope)
  const data = await chrome.storage.local.get(key)
  return normalizeWorkspacePreferences(data[key], scope)
}

/** A mutator runs under the same origin-wide lock as the storage read and write. */
export type PreferenceUpdate = PreferencePatch | ((current: UserWorkspacePreferences) => PreferencePatch)

export async function updateWorkspacePreferences(scope: string, update: PreferenceUpdate): Promise<UserWorkspacePreferences> {
  const key = storageKey(scope)
  const storage = typeof chrome === 'undefined' ? undefined : chrome.storage?.local
  const commit = async (): Promise<UserWorkspacePreferences> => {
    const before = await loadWorkspacePreferences(scope)
    const patch = typeof update === 'function' ? update(clone(before)) : update
    if (!Object.keys(patch).length) return before
    const next = normalizeWorkspacePreferences({
      ...before, ...patch, revision: before.revision + 1, updatedAt: new Date().toISOString()
    }, scope)
    if (storage) await storage.set({ [key]: next })
    else localMemory.set(scope, next)
    publish(next)
    return clone(next)
  }
  if (storage) {
    // Supported Chrome extension pages expose Web Locks. Without an origin-wide lock,
    // persist nothing so an unsynchronized tab cannot overwrite another user's update.
    if (!globalThis.navigator?.locks) throw new Error('当前环境无法安全保存工作台偏好')
    return navigator.locks.request(`patmail-preferences:${scope}`, commit)
  }
  const previous = queues.get(scope) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(commit)
  queues.set(scope, next)
  try {
    return await next
  } finally {
    if (queues.get(scope) === next) queues.delete(scope)
  }
}

export function recordWorkflowUse(scope: string, workflowId: string, at = new Date()): Promise<UserWorkspacePreferences> {
  if (!safeId(workflowId)) return Promise.reject(new Error('工作流标识无效'))
  return updateWorkspacePreferences(scope, current => {
    if (!current.showRecent && !current.showRecommendations) return {}
    const timestamp = at.toISOString()
    const prior = current.usageStatistics[workflowId]
    if (prior?.lastUsedAt === timestamp) return {}
    const earliest = at.getTime() - 30 * DAY_MS
    const events = (prior?.recentOpenEvents ?? []).filter(event => Date.parse(event) >= earliest)
    const usageStatistics = {
      ...current.usageStatistics,
      [workflowId]: { workflowId, openCount: (prior?.openCount ?? 0) + 1, lastUsedAt: timestamp,
        recentOpenEvents: [...events, timestamp].slice(-HISTORY_LIMIT) }
    }
    const recentWorkflowIds = current.showRecent
      ? [workflowId, ...current.recentWorkflowIds.filter(id => id !== workflowId)].slice(0, 10)
      : current.recentWorkflowIds
    return { usageStatistics, recentWorkflowIds }
  })
}

export function recommendWorkflows(value: UserWorkspacePreferences, now = Date.now(), limit = 6): string[] {
  if (!value.showRecommendations) return []
  const week = now - 7 * DAY_MS
  const month = now - 30 * DAY_MS
  return Object.values(value.usageStatistics).map(row => {
    const monthTimes = row.recentOpenEvents.map(Date.parse).filter(time => time >= month && time <= now)
    const weekCount = monthTimes.filter(time => time >= week).length
    const recent = Date.parse(row.lastUsedAt)
    const freshness = recent <= now && recent >= month ? 1 - (now - recent) / (30 * DAY_MS) : 0
    return { id: row.workflowId, score: weekCount * 3 + monthTimes.length + freshness }
  }).filter(row => row.score > 0).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, Math.max(0, limit)).map(row => row.id)
}
