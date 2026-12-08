import { isRecord } from '../../shared/guards'
import { migrateWorkspaceTemplate } from './migration'
import type { TemplateStoreState, WorkspaceTemplate } from './types'

export const WORKSPACE_TEMPLATES_PREFIX = 'patmail.workspaceTemplates.v1.'
const LOCAL_SCOPE = 'local:default'
const localMemory = new Map<string, TemplateStoreState>()
const listeners = new Map<string, Set<(value: TemplateStoreState) => void>>()
const queues = new Map<string, Promise<unknown>>()
let storageListenerReady = false

function clone<T>(value: T): T {
  return structuredClone(value)
}

function storageKey(scope: string): string {
  return WORKSPACE_TEMPLATES_PREFIX + encodeURIComponent(scope)
}

export function defaultTemplateStoreState(userScope = LOCAL_SCOPE): TemplateStoreState {
  return {
    schemaVersion: 1,
    userScope,
    revision: 0,
    updatedAt: new Date(0).toISOString(),
    templates: [],
  }
}

export function normalizeTemplateStoreState(value: unknown, scope = LOCAL_SCOPE): TemplateStoreState {
  const base = defaultTemplateStoreState(scope)
  if (!isRecord(value) || (value.userScope && value.userScope !== scope)) return base
  const templates: WorkspaceTemplate[] = []
  const seen = new Set<string>()
  if (Array.isArray(value.templates)) {
    for (const item of value.templates) {
      const migrated = migrateWorkspaceTemplate(item, 'custom')
      if (!migrated.ok || !migrated.template) continue
      if (migrated.template.source === 'system') continue
      if (seen.has(migrated.template.id)) continue
      seen.add(migrated.template.id)
      templates.push({ ...migrated.template, readonly: false })
    }
  }
  const revision = typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 0
    ? value.revision
    : 0
  return {
    schemaVersion: 1,
    userScope: scope,
    revision,
    updatedAt: typeof value.updatedAt === 'string' && value.updatedAt ? value.updatedAt : base.updatedAt,
    templates,
  }
}

function publish(value: TemplateStoreState): void {
  for (const listener of listeners.get(value.userScope) ?? []) listener(clone(value))
}

function ensureStorageListener(): void {
  if (storageListenerReady || typeof chrome === 'undefined' || !chrome.storage?.onChanged) return
  storageListenerReady = true
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return
    for (const [key, change] of Object.entries(changes)) {
      if (!key.startsWith(WORKSPACE_TEMPLATES_PREFIX)) continue
      const scope = decodeURIComponent(key.slice(WORKSPACE_TEMPLATES_PREFIX.length))
      const normalized = normalizeTemplateStoreState(change.newValue, scope)
      localMemory.set(scope, normalized)
      publish(normalized)
    }
  })
}

export function watchWorkspaceTemplates(scope: string, listener: (value: TemplateStoreState) => void): () => void {
  ensureStorageListener()
  const bucket = listeners.get(scope) ?? new Set()
  bucket.add(listener)
  listeners.set(scope, bucket)
  return () => {
    bucket.delete(listener)
    if (!bucket.size) listeners.delete(scope)
  }
}

export async function loadWorkspaceTemplates(scope: string): Promise<TemplateStoreState> {
  const key = storageKey(scope)
  const storage = typeof chrome === 'undefined' ? undefined : chrome.storage?.local
  if (storage) {
    const raw = await storage.get(key)
    const normalized = normalizeTemplateStoreState(raw[key], scope)
    localMemory.set(scope, normalized)
    return clone(normalized)
  }
  return clone(localMemory.get(scope) ?? defaultTemplateStoreState(scope))
}

export type TemplateStoreMutator = (current: WorkspaceTemplate[]) => WorkspaceTemplate[]

export async function updateWorkspaceTemplates(
  scope: string,
  mutator: TemplateStoreMutator
): Promise<TemplateStoreState> {
  const key = storageKey(scope)
  const storage = typeof chrome === 'undefined' ? undefined : chrome.storage?.local
  const commit = async (): Promise<TemplateStoreState> => {
    const before = await loadWorkspaceTemplates(scope)
    const nextList = mutator(clone(before.templates))
    const next = normalizeTemplateStoreState(
      {
        schemaVersion: 1,
        userScope: scope,
        revision: before.revision + 1,
        updatedAt: new Date().toISOString(),
        templates: nextList,
      },
      scope
    )
    if (storage) await storage.set({ [key]: next })
    else localMemory.set(scope, next)
    publish(next)
    return clone(next)
  }
  if (storage) {
    if (!globalThis.navigator?.locks) throw new Error('当前环境无法安全保存模板数据')
    return navigator.locks.request(`patmail-templates:${scope}`, commit)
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

export async function upsertWorkspaceTemplate(scope: string, template: WorkspaceTemplate): Promise<TemplateStoreState> {
  if (template.source === 'system') throw new Error('系统内置模板不允许直接修改')
  const now = new Date().toISOString()
  return updateWorkspaceTemplates(scope, list => {
    const idx = list.findIndex(item => item.id === template.id)
    const saved: WorkspaceTemplate = {
      ...template,
      readonly: false,
      updatedAt: now,
      version: idx >= 0 ? list[idx].version + 1 : Math.max(1, template.version),
    }
    if (idx >= 0) {
      const next = [...list]
      next[idx] = saved
      return next
    }
    return [...list, saved]
  })
}

export async function deleteWorkspaceTemplate(scope: string, templateId: string): Promise<TemplateStoreState> {
  return updateWorkspaceTemplates(scope, list => list.filter(item => item.id !== templateId))
}
