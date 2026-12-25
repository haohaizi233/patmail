import { isRecord } from '../../shared/guards'
import type { WorkflowRegistry } from '../registry/types'
import type { WorkflowMatchReason } from '../templates/types'
import { defaultTemplateBinding, type WorkspaceTemplateBaseline, type WorkspaceTemplateBinding, type WorkspaceUpdateRollbackSnapshot, type WorkspaceUserOverrides } from '../workspace/types'
import { isV1PreferencesRecord, migrateWorkspacePreferencesV1ToV2, preferenceBackupKey } from './migration'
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

const LEGACY_WORKFLOW_ID_MAP: Readonly<Record<string, string>> = {
  qihu360Proposal: 'qihu360Workspace',
  qihu360Transfer: 'qihu360Workspace',
}

function remapWorkflowId(id: string): string {
  return Object.prototype.hasOwnProperty.call(LEGACY_WORKFLOW_ID_MAP, id)
    ? LEGACY_WORKFLOW_ID_MAP[id]
    : id
}

function unique(value: unknown, limit = REFERENCE_LIMIT): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(safeId))].slice(0, limit)
}

function uniqueWorkflowIds(value: unknown, limit = REFERENCE_LIMIT): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(safeId).map(remapWorkflowId))].slice(0, limit)
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

function normalizeBinding(raw: unknown): WorkspaceTemplateBinding | undefined {
  if (!isRecord(raw)) return undefined
  const base = defaultTemplateBinding()
  const mode = raw.updateMode === 'manual' || raw.updateMode === 'frozen' || raw.updateMode === 'follow' ? raw.updateMode : 'follow'
  return {
    templateId: typeof raw.templateId === 'string' && raw.templateId ? raw.templateId.slice(0, 140) : null,
    updateMode: mode,
    appliedTemplateVersion: typeof raw.appliedTemplateVersion === 'number' && Number.isSafeInteger(raw.appliedTemplateVersion) ? raw.appliedTemplateVersion : null,
    appliedTemplateFingerprint: typeof raw.appliedTemplateFingerprint === 'string' ? raw.appliedTemplateFingerprint.slice(0, 80) : null,
    lastSeenRegistryFingerprint: typeof raw.lastSeenRegistryFingerprint === 'string' ? raw.lastSeenRegistryFingerprint.slice(0, 80) : null,
    boundAt: typeof raw.boundAt === 'string' ? raw.boundAt : base.boundAt,
  }
}

function normalizeOverrides(raw: unknown): WorkspaceUserOverrides | undefined {
  if (!isRecord(raw)) return undefined
  const orderByCat: Record<string, string[]> = {}
  if (isRecord(raw.workflowOrderByCategory)) {
    for (const [id, items] of Object.entries(raw.workflowOrderByCategory).slice(0, REFERENCE_LIMIT)) {
      if (safeId(id)) orderByCat[id] = uniqueWorkflowIds(items)
    }
  }
  const disp = isRecord(raw.displayOverrides) ? raw.displayOverrides : {}
  const landing = disp.preferredLandingView
  return {
    pinnedAdditions: uniqueWorkflowIds(raw.pinnedAdditions),
    pinnedRemovals: uniqueWorkflowIds(raw.pinnedRemovals),
    pinnedOrder: uniqueWorkflowIds(raw.pinnedOrder),
    hiddenWorkflowIds: uniqueWorkflowIds(raw.hiddenWorkflowIds),
    explicitlyVisibleWorkflowIds: uniqueWorkflowIds(raw.explicitlyVisibleWorkflowIds),
    hiddenCategoryIds: unique(raw.hiddenCategoryIds),
    explicitlyVisibleCategoryIds: unique(raw.explicitlyVisibleCategoryIds),
    categoryOrder: unique(raw.categoryOrder),
    workflowOrderByCategory: orderByCat,
    flatWorkflowOrder: uniqueWorkflowIds(raw.flatWorkflowOrder),
    favoriteWorkflowIds: uniqueWorkflowIds(raw.favoriteWorkflowIds),
    favoriteOrder: uniqueWorkflowIds(raw.favoriteOrder),
    seenNewWorkflowIds: uniqueWorkflowIds(raw.seenNewWorkflowIds),
    displayOverrides: {
      ...(landing === 'workspace' || landing === 'classic' || landing === 'all' || landing === 'favorites' ? { preferredLandingView: landing } : {}),
      ...(typeof disp.showRecent === 'boolean' ? { showRecent: disp.showRecent } : {}),
      ...(typeof disp.showRecommendations === 'boolean' ? { showRecommendations: disp.showRecommendations } : {}),
    },
  }
}

function normalizeMatchReasons(raw: unknown): Record<string, WorkflowMatchReason> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, WorkflowMatchReason> = {}
  for (const [id, entry] of Object.entries(raw).slice(0, REFERENCE_LIMIT)) {
    if (!safeId(id) || !isRecord(entry)) continue
    out[id] = {
      workflowId: typeof entry.workflowId === 'string' && safeId(entry.workflowId) ? entry.workflowId : id,
      matched: entry.matched === true,
      reasons: Array.isArray(entry.reasons)
        ? entry.reasons.filter((r): r is string => typeof r === 'string').slice(0, 16)
        : [],
      matchedDimensions: Array.isArray(entry.matchedDimensions)
        ? entry.matchedDimensions.filter((d): d is string => typeof d === 'string').slice(0, 16)
        : [],
      ...(typeof entry.excludedBy === 'string' && entry.excludedBy ? { excludedBy: entry.excludedBy.slice(0, 80) } : {}),
      recommendationScore: typeof entry.recommendationScore === 'number' && Number.isFinite(entry.recommendationScore)
        ? entry.recommendationScore
        : 0,
    }
  }
  return out
}

function normalizeBaseline(raw: unknown): WorkspaceTemplateBaseline | null | undefined {
  if (raw === null) return null
  if (!isRecord(raw) || typeof raw.templateId !== 'string') return undefined
  const orderByCat: Record<string, string[]> = {}
  if (isRecord(raw.workflowOrderByCategory)) {
    for (const [id, items] of Object.entries(raw.workflowOrderByCategory).slice(0, REFERENCE_LIMIT)) {
      if (safeId(id)) orderByCat[id] = uniqueWorkflowIds(items)
    }
  }
  const landing = raw.preferredLandingView
  const recommendedWorkflowIds = Array.isArray(raw.recommendedWorkflowIds) ? uniqueWorkflowIds(raw.recommendedWorkflowIds) : undefined
  const matchReasons = normalizeMatchReasons(raw.matchReasons)
  const effectiveDefaultPinnedWorkflowIds = Array.isArray(raw.effectiveDefaultPinnedWorkflowIds)
    ? uniqueWorkflowIds(raw.effectiveDefaultPinnedWorkflowIds)
    : undefined
  const effectiveRulesFingerprint = typeof raw.effectiveRulesFingerprint === 'string'
    ? raw.effectiveRulesFingerprint.slice(0, 80)
    : undefined
  const effectiveRegistryFingerprint = typeof raw.effectiveRegistryFingerprint === 'string'
    ? raw.effectiveRegistryFingerprint.slice(0, 80)
    : undefined
  return {
    templateId: raw.templateId.slice(0, 140),
    templateVersion: count(raw.templateVersion) || 1,
    rulesFingerprint: typeof raw.rulesFingerprint === 'string' ? raw.rulesFingerprint.slice(0, 80) : '',
    registryFingerprint: typeof raw.registryFingerprint === 'string' ? raw.registryFingerprint.slice(0, 80) : '',
    matchedWorkflowIds: uniqueWorkflowIds(raw.matchedWorkflowIds),
    ...(recommendedWorkflowIds !== undefined ? { recommendedWorkflowIds } : {}),
    ...(matchReasons !== undefined ? { matchReasons } : {}),
    acceptedDefaultPinnedWorkflowIds: uniqueWorkflowIds(raw.acceptedDefaultPinnedWorkflowIds ?? raw.pinnedWorkflowIds),
    ...(effectiveDefaultPinnedWorkflowIds !== undefined ? { effectiveDefaultPinnedWorkflowIds } : {}),
    ...(effectiveRulesFingerprint !== undefined ? { effectiveRulesFingerprint } : {}),
    ...(effectiveRegistryFingerprint !== undefined ? { effectiveRegistryFingerprint } : {}),
    categoryOrder: unique(raw.categoryOrder),
    pinnedWorkflowIds: uniqueWorkflowIds(raw.pinnedWorkflowIds),
    hiddenCategoryIds: unique(raw.hiddenCategoryIds),
    hiddenWorkflowIds: uniqueWorkflowIds(raw.hiddenWorkflowIds),
    workflowOrderByCategory: orderByCat,
    flatWorkflowOrder: uniqueWorkflowIds(raw.flatWorkflowOrder),
    favoriteWorkflowIds: uniqueWorkflowIds(raw.favoriteWorkflowIds),
    favoriteOrder: uniqueWorkflowIds(raw.favoriteOrder),
    preferredLandingView: landing === 'classic' || landing === 'all' || landing === 'favorites' ? landing : 'workspace',
    showRecent: raw.showRecent === true,
    showRecommendations: raw.showRecommendations === true,
    capturedAt: typeof raw.capturedAt === 'string' ? raw.capturedAt : '',
  }
}

export function normalizeWorkspacePreferences(value: unknown, scope = LOCAL_SCOPE): UserWorkspacePreferences {
  const base = defaultWorkspacePreferences(scope)
  if (!isRecord(value) || value.userScope && value.userScope !== scope) return base
  const stats: UserWorkspacePreferences['usageStatistics'] = {}
  if (isRecord(value.usageStatistics)) {
    for (const [rawId, row] of Object.entries(value.usageStatistics).slice(0, REFERENCE_LIMIT)) {
      if (!safeId(rawId) || !isRecord(row)) continue
      const id = remapWorkflowId(rawId)
      const incomingCount = count(row.openCount)
      const incomingLastUsedAt = typeof row.lastUsedAt === 'string' ? row.lastUsedAt : ''
      const incomingEvents = unique(row.recentOpenEvents).slice(-HISTORY_LIMIT)
      const existing = stats[id]
      if (existing) {
        stats[id] = {
          workflowId: id,
          openCount: existing.openCount + incomingCount,
          lastUsedAt: incomingLastUsedAt > existing.lastUsedAt ? incomingLastUsedAt : existing.lastUsedAt,
          recentOpenEvents: [...new Set([...existing.recentOpenEvents, ...incomingEvents])].sort().slice(-HISTORY_LIMIT),
        }
      } else {
        stats[id] = {
          workflowId: id,
          openCount: incomingCount,
          lastUsedAt: incomingLastUsedAt,
          recentOpenEvents: incomingEvents,
        }
      }
    }
  }
  const order: Record<string, string[]> = {}
  if (isRecord(value.workflowOrderByCategory)) {
    for (const [id, items] of Object.entries(value.workflowOrderByCategory).slice(0, REFERENCE_LIMIT)) {
      if (safeId(id)) order[id] = uniqueWorkflowIds(items)
    }
  }
  const landing = value.preferredLandingView
  const schemaVersion: 1 | 2 = value.schemaVersion === 2 ? 2 : 1
  const templateBinding = normalizeBinding(value.templateBinding)
  const userOverrides = normalizeOverrides(value.userOverrides)
  const templateBaseline = normalizeBaseline(value.templateBaseline)
  const lastRollbackSnapshot = isRecord(value.lastRollbackSnapshot)
    ? (structuredClone(value.lastRollbackSnapshot) as unknown as WorkspaceUpdateRollbackSnapshot)
    : value.lastRollbackSnapshot === null ? null : undefined
  const migrationMeta = isRecord(value.migrationMeta) && typeof value.migrationMeta.migratedAt === 'string'
    ? {
        migratedFromVersion: count(value.migrationMeta.migratedFromVersion) || 1,
        migratedAt: value.migrationMeta.migratedAt,
        ...(typeof value.migrationMeta.backupKey === 'string' ? { backupKey: value.migrationMeta.backupKey } : {}),
      }
    : undefined

  return {
    ...base,
    schemaVersion,
    revision: count(value.revision), updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : base.updatedAt,
    categoryOrder: unique(value.categoryOrder), hiddenCategoryIds: unique(value.hiddenCategoryIds), workflowOrderByCategory: order,
    flatWorkflowOrder: uniqueWorkflowIds(value.flatWorkflowOrder),
    hiddenWorkflowIds: uniqueWorkflowIds(value.hiddenWorkflowIds), pinnedWorkflowIds: uniqueWorkflowIds(value.pinnedWorkflowIds),
    favoriteWorkflowIds: uniqueWorkflowIds(value.favoriteWorkflowIds), favoriteOrder: uniqueWorkflowIds(value.favoriteOrder),
    recentWorkflowIds: uniqueWorkflowIds(value.recentWorkflowIds, 10), usageStatistics: stats,
    preferredLandingView: landing === 'classic' || landing === 'all' || landing === 'favorites' ? landing : 'workspace',
    showRecent: value.showRecent === true, showRecommendations: value.showRecommendations === true,
    selectedRoleTemplate: typeof value.selectedRoleTemplate === 'string' ? value.selectedRoleTemplate.slice(0, 140) : null,
    ...(templateBinding ? { templateBinding } : {}),
    ...(userOverrides ? { userOverrides } : {}),
    ...(templateBaseline !== undefined ? { templateBaseline } : {}),
    ...(lastRollbackSnapshot !== undefined ? { lastRollbackSnapshot } : {}),
    ...(migrationMeta ? { migrationMeta } : {}),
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
      ...before, ...patch,
      ...(patch.templateBinding || before.schemaVersion === 2 ? { schemaVersion: 2 as const } : {}),
      revision: before.revision + 1, updatedAt: new Date().toISOString()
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

export async function ensurePreferencesMigrated(
  scope: string,
  registry?: WorkflowRegistry
): Promise<UserWorkspacePreferences> {
  const key = storageKey(scope)
  const bKey = preferenceBackupKey(scope)
  const storage = typeof chrome === 'undefined' ? undefined : chrome.storage?.local

  const run = async (): Promise<UserWorkspacePreferences> => {
    const rawMap = storage ? await storage.get([key, bKey]) : { [key]: localMemory.get(scope), [bKey]: localMemory.get(bKey) }
    const rawCurrent = rawMap[key]
    const current = normalizeWorkspacePreferences(rawCurrent, scope)
    if (!isV1PreferencesRecord(rawCurrent ?? current) || (current.schemaVersion === 2 && current.templateBinding)) {
      return clone(current)
    }
    const backupExists = rawMap[bKey] !== undefined
    const result = migrateWorkspacePreferencesV1ToV2(current, registry, new Date().toISOString(), bKey)
    if (!result.migrated) return clone(current)

    const next: UserWorkspacePreferences = {
      ...result.preferences,
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
    }
    if (storage) {
      const payload: Record<string, unknown> = { [key]: next }
      if (!backupExists && rawCurrent !== undefined) {
        payload[bKey] = structuredClone(rawCurrent)
      }
      await storage.set(payload)
    } else {
      if (!backupExists && rawCurrent !== undefined) {
        localMemory.set(bKey, structuredClone(rawCurrent as UserWorkspacePreferences))
      }
      localMemory.set(scope, next)
    }
    publish(next)
    return clone(next)
  }

  if (storage) {
    if (!globalThis.navigator?.locks) throw new Error('当前环境无法安全迁移工作台偏好')
    return navigator.locks.request(`patmail-preferences:${scope}`, run)
  }
  const previous = queues.get(scope) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(run)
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
