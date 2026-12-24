import { peekRecovery, recallRecovery, rememberRecovery } from '../recovery/wal-ledger'

const SLOT = 'query-meta' as const
const memory = new Map<string, unknown>()

export function queryMetaScope(kind: string, userId: string, qualifier = ''): string {
  const user = userId.trim() || '__default__'
  const cleanKind = kind.trim() || 'meta'
  const cleanQualifier = qualifier.trim()
  const scope = cleanQualifier ? `${cleanKind}|${user}|${cleanQualifier}` : `${cleanKind}|${user}`
  return scope.length > 200 ? scope.slice(0, 200) : scope
}

function stableClone<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') return value
  try {
    return JSON.parse(JSON.stringify(value)) as T
  } catch {
    return value
  }
}

export function sameQueryMeta(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false
  }
  try {
    return JSON.stringify(left) === JSON.stringify(right)
  } catch {
    return false
  }
}

export function peekQueryMeta<T>(scope: string): T | null {
  if (!scope) return null
  if (memory.has(scope)) {
    return stableClone(memory.get(scope) as T)
  }
  const walHit = peekRecovery(SLOT, scope)
  if (walHit !== undefined && walHit !== null) {
    memory.set(scope, stableClone(walHit))
    return stableClone(walHit as T)
  }
  return null
}

export async function readQueryMeta<T>(scope: string): Promise<T | null> {
  if (!scope) return null
  const hit = peekQueryMeta<T>(scope)
  if (hit !== null) return hit
  try {
    const saved = await recallRecovery(SLOT, scope)
    if (saved === null || saved === undefined) return null
    memory.set(scope, stableClone(saved))
    return stableClone(saved as T)
  } catch {
    return null
  }
}

export interface ReconcileQueryMetaOptions<T> {
  isMeaningful: (value: T) => boolean
  merge?: (previous: T | null, incoming: T) => T
  allowEmpty?: boolean
}

export interface ReconcileQueryMetaResult<T> {
  value: T | null
  changed: boolean
  applied: boolean
}

/**
 * 与本机内存和 WAL 账本比对后再写入：
 * - 非空保护：拉取失败或空结果默认不覆盖已有缓存；
 * - 差异覆盖：内容无变化时跳过 WAL 写入与前端重复刷新。
 */
export async function reconcileQueryMeta<T>(
  scope: string,
  incoming: T,
  options: ReconcileQueryMetaOptions<T>
): Promise<ReconcileQueryMetaResult<T>> {
  const current = peekQueryMeta<T>(scope) ?? await readQueryMeta<T>(scope)
  if (!options.allowEmpty && !options.isMeaningful(incoming)) {
    return { value: current, changed: false, applied: false }
  }
  const candidate = options.merge ? options.merge(current, incoming) : incoming
  if (current !== null && sameQueryMeta(current, candidate)) {
    return { value: current, changed: false, applied: false }
  }
  const cloned = stableClone(candidate)
  memory.set(scope, cloned)
  void rememberRecovery(SLOT, scope, cloned).catch(() => undefined)
  return { value: stableClone(cloned), changed: true, applied: true }
}

export function resetQueryMetaCacheForTests(): void {
  memory.clear()
}
