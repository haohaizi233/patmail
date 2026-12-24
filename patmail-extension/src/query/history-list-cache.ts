import type { HistoryQueryOption } from '../api/query-history'
import type { HistorySurface } from '../api/query-history/surfaces'
import { peekQueryMeta, queryMetaScope, readQueryMeta, reconcileQueryMeta } from './query-meta-cache'

const STORAGE_KEY = 'patmail.historyQueryOptions'
const memory = new Map<string, HistoryQueryOption[]>()

function cacheKey(userId: string, surface: HistorySurface): string {
  return `${userId}:${surface}`
}

function isOption(value: unknown): value is HistoryQueryOption {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return typeof row.id === 'string' && row.id.length > 0 && row.id.length <= 80 &&
    typeof row.name === 'string' && row.name.trim().length > 0 && row.name.length <= 200 &&
    row.source === 'easy'
}

function copy(options: readonly HistoryQueryOption[]): HistoryQueryOption[] {
  return options.map(item => ({ id: item.id, name: item.name, source: 'easy' }))
}

export function sameHistoryList(left: readonly HistoryQueryOption[], right: readonly HistoryQueryOption[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (!a || !b || a.id !== b.id || a.name !== b.name || a.source !== b.source) return false
  }
  return true
}

export function peekHistoryList(userId: string, surface: HistorySurface): HistoryQueryOption[] {
  if (!userId) return []
  const key = cacheKey(userId, surface)
  const hit = memory.get(key)
  if (hit) return copy(hit)
  const walHit = peekQueryMeta<unknown>(queryMetaScope('history-list', userId, surface))
  if (Array.isArray(walHit)) {
    const options = walHit.filter(isOption).slice(0, 200)
    memory.set(key, options)
    return copy(options)
  }
  return []
}

export async function readHistoryList(userId: string, surface: HistorySurface): Promise<HistoryQueryOption[]> {
  if (!userId) return []
  const key = cacheKey(userId, surface)
  const hit = memory.get(key)
  if (hit) return copy(hit)
  const walHit = await readQueryMeta<unknown>(queryMetaScope('history-list', userId, surface))
  if (Array.isArray(walHit)) {
    const options = walHit.filter(isOption).slice(0, 200)
    if (options.length > 0) {
      memory.set(key, options)
      return copy(options)
    }
  }
  const area = globalThis.chrome?.storage?.local
  if (!area) return []
  try {
    const stored = await area.get(STORAGE_KEY)
    const bag = stored[STORAGE_KEY]
    if (!bag || typeof bag !== 'object') return []
    const row = (bag as Record<string, unknown>)[key]
    if (!Array.isArray(row)) return []
    const options = row.filter(isOption).slice(0, 200)
    memory.set(key, options)
    return copy(options)
  } catch {
    return []
  }
}

export function saveHistoryList(userId: string, surface: HistorySurface, options: HistoryQueryOption[]): void {
  if (!userId) return
  const key = cacheKey(userId, surface)
  const next = copy(options).slice(0, 200)
  memory.set(key, next)
  void reconcileQueryMeta(queryMetaScope('history-list', userId, surface), next, {
    isMeaningful: list => list.length > 0,
    allowEmpty: true
  }).catch(() => undefined)
  const area = globalThis.chrome?.storage?.local
  if (!area) return
  void area.get(STORAGE_KEY).then(stored => {
    const previous = stored[STORAGE_KEY]
    const bag = previous && typeof previous === 'object' ? { ...(previous as Record<string, HistoryQueryOption[]>) } : {}
    bag[key] = next
    return area.set({ [STORAGE_KEY]: bag })
  }).catch(() => undefined)
}

/**
 * 与本地缓存/WAL 比对历史模板列表：
 * - 非空保护：拉取到空结果且 allowEmpty 未开启时保留原缓存；
 * - 差异覆盖：列表完全一致时不写存储、不触发前端重复渲染。
 */
export async function reconcileHistoryList(
  userId: string,
  surface: HistorySurface,
  incoming: HistoryQueryOption[],
  options: { allowEmpty?: boolean } = {}
): Promise<{ list: HistoryQueryOption[]; changed: boolean }> {
  const next = copy(incoming.filter(isOption)).slice(0, 200)
  if (!userId) {
    return { list: next, changed: true }
  }
  const previous = await readHistoryList(userId, surface)
  if (!options.allowEmpty && next.length === 0 && previous.length > 0) {
    return { list: previous, changed: false }
  }
  if (sameHistoryList(previous, next)) {
    return { list: previous, changed: false }
  }
  saveHistoryList(userId, surface, next)
  return { list: next, changed: true }
}

export function resetHistoryListCacheForTests(): void {
  memory.clear()
}
