/**
 * Priority-based Department Resolver with 24h TTL cache, in-flight deduplication,
 * exponential backoff + jitter, cycle/orphan/multi-node protection.
 * NEVER uploads the full personnel tree.
 */

import type { DepartmentObservationMethod, DepartmentResolutionState } from './contracts'

export interface DeptTreeNode {
  id: string
  pid?: string | null
  name?: string
  TreeType?: string | number
  dept_level?: string
  is_branch?: boolean
  is_charge?: boolean
}

export interface DepartmentResolveInput {
  organizationId: string
  sourceSystemId: string
  userId: string
  directDeptId?: string
  deptName?: string
  deptFullName?: string
  directoryVersion?: string
}

export interface DepartmentResolveResult {
  sourceDepartmentKey?: string
  deptName?: string
  deptFullName?: string
  method: DepartmentObservationMethod
  state: DepartmentResolutionState
  reason: string
  resolvedAtMs: number
}

export interface DepartmentDirectoryFetcher {
  fetchTreeUserAndDeptTree?: () => Promise<{
    treeUsers: DeptTreeNode[]
    deptTree: DeptTreeNode[]
  }>
}

const VALID_DEPT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ZERO_GUID = '00000000-0000-0000-0000-000000000000'
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_NEG_CACHE_MS = 5 * 60 * 1000

function isValidGuid(v: string | undefined | null): v is string {
  if (typeof v !== 'string') return false
  const t = v.trim().toLowerCase()
  return Boolean(t && t !== ZERO_GUID && VALID_DEPT_ID_RE.test(t))
}

function isUserNodeType(node: DeptTreeNode): boolean {
  const t = String(node.TreeType ?? '').trim().toLowerCase()
  return t === 'user' || t === '1' || t === 'person' || t === 'employee'
}

function hasCycle(deptMap: Map<string, DeptTreeNode>, startId: string): boolean {
  const visited = new Set<string>()
  let cur: string | undefined | null = startId
  let hops = 0
  while (cur && hops < 64) {
    if (visited.has(cur)) return true
    visited.add(cur)
    const node = deptMap.get(cur)
    if (!node) return false
    cur = node.pid?.trim().toLowerCase() || null
    hops += 1
  }
  return hops >= 64
}

function buildDeptFullPath(deptMap: Map<string, DeptTreeNode>, startId: string): string {
  const parts: string[] = []
  const visited = new Set<string>()
  let cur: string | undefined | null = startId.trim().toLowerCase()
  let hops = 0
  while (cur && hops < 64) {
    if (visited.has(cur)) break
    visited.add(cur)
    const node = deptMap.get(cur)
    if (!node) break
    const name = node.name?.trim()
    if (name) parts.push(name)
    cur = node.pid?.trim().toLowerCase() || null
    hops += 1
  }
  return parts.reverse().join('/')
}

export class DepartmentResolver {
  private readonly cache = new Map<string, { result: DepartmentResolveResult; expiresAtMs: number }>()
  private readonly inflight = new Map<string, Promise<DepartmentResolveResult>>()
  private readonly failures = new Map<string, { count: number; retryAfterMs: number }>()
  private readonly fetcher?: DepartmentDirectoryFetcher
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly negCacheMs: number

  constructor(options?: {
    fetcher?: DepartmentDirectoryFetcher
    now?: () => number
    ttlMs?: number
    negCacheMs?: number
  }) {
    this.fetcher = options?.fetcher
    this.now = options?.now ?? (() => Date.now())
    this.ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS
    this.negCacheMs = options?.negCacheMs ?? DEFAULT_NEG_CACHE_MS
  }

  private cacheKey(input: DepartmentResolveInput): string {
    return `${input.organizationId}\u0000${input.sourceSystemId}\u0000${input.userId.toLowerCase()}\u0000${input.directoryVersion ?? 'v1'}`
  }

  invalidate(organizationId?: string, sourceSystemId?: string, userId?: string): void {
    if (!organizationId || !sourceSystemId || !userId) {
      this.cache.clear()
      return
    }
    const prefix = `${organizationId}\u0000${sourceSystemId}\u0000${userId.toLowerCase()}\u0000`
    for (const k of this.cache.keys()) {
      if (k.startsWith(prefix)) this.cache.delete(k)
    }
  }

  async resolve(input: DepartmentResolveInput): Promise<DepartmentResolveResult> {
    const nowMs = this.now()
    const key = this.cacheKey(input)

    // Priority 1: Direct verified deptId from session
    if (isValidGuid(input.directDeptId)) {
      const normalizedDeptId = input.directDeptId.trim().toLowerCase()
      const hasName = Boolean(input.deptName?.trim() || input.deptFullName?.trim())
      if (hasName || !this.fetcher?.fetchTreeUserAndDeptTree) {
        const res: DepartmentResolveResult = {
          sourceDepartmentKey: normalizedDeptId,
          ...(input.deptName?.trim() ? { deptName: input.deptName.trim() } : {}),
          ...(input.deptFullName?.trim() ? { deptFullName: input.deptFullName.trim() } : {}),
          method: 'direct_dept_id',
          state: 'resolved',
          reason: 'direct_session_dept_id',
          resolvedAtMs: nowMs,
        }
        this.cache.set(key, { result: res, expiresAtMs: nowMs + this.ttlMs })
        return res
      }

      const cached = this.cache.get(key)
      if (cached && nowMs < cached.expiresAtMs && cached.result.sourceDepartmentKey === normalizedDeptId) {
        return cached.result
      }

      const existing = this.inflight.get(key)
      if (existing) return existing

      const fail = this.failures.get(key)
      if (fail && nowMs < fail.retryAfterMs) {
        return {
          sourceDepartmentKey: normalizedDeptId,
          method: 'direct_dept_id',
          state: 'resolved',
          reason: 'direct_session_dept_id',
          resolvedAtMs: nowMs,
        }
      }

      const task = this.enrichDirectDeptId(input, normalizedDeptId, key).finally(() => {
        this.inflight.delete(key)
      })
      this.inflight.set(key, task)
      return task
    }

    const cached = this.cache.get(key)
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.result
    }

    const existing = this.inflight.get(key)
    if (existing) return existing

    const fail = this.failures.get(key)
    if (fail && nowMs < fail.retryAfterMs) {
      return this.fallbackFromPath(input, nowMs, 'directory_backoff')
    }

    const task = this.doResolve(input, key).finally(() => {
      this.inflight.delete(key)
    })
    this.inflight.set(key, task)
    return task
  }

  private async enrichDirectDeptId(
    input: DepartmentResolveInput,
    normalizedDeptId: string,
    key: string,
  ): Promise<DepartmentResolveResult> {
    const nowMs = this.now()
    const baseResult: DepartmentResolveResult = {
      sourceDepartmentKey: normalizedDeptId,
      method: 'direct_dept_id',
      state: 'resolved',
      reason: 'direct_session_dept_id',
      resolvedAtMs: nowMs,
    }
    if (!this.fetcher?.fetchTreeUserAndDeptTree) {
      return baseResult
    }
    try {
      const { deptTree } = await this.fetcher.fetchTreeUserAndDeptTree()
      this.failures.delete(key)
      const deptMap = new Map<string, DeptTreeNode>()
      for (const d of deptTree) {
        if (d && typeof d.id === 'string' && d.id.trim()) {
          deptMap.set(d.id.trim().toLowerCase(), d)
        }
      }
      const node = deptMap.get(normalizedDeptId)
      const deptName = node?.name?.trim() || ''
      const deptFullName = node ? buildDeptFullPath(deptMap, normalizedDeptId) : ''
      const res: DepartmentResolveResult = {
        ...baseResult,
        ...(deptName ? { deptName } : {}),
        ...(deptFullName ? { deptFullName } : {}),
      }
      this.cache.set(key, { result: res, expiresAtMs: nowMs + (deptName || deptFullName ? this.ttlMs : this.negCacheMs) })
      return res
    } catch {
      const prev = this.failures.get(key)
      const count = (prev?.count ?? 0) + 1
      const backoff = Math.min(this.negCacheMs * Math.pow(2, count - 1), 60 * 60 * 1000)
      this.failures.set(key, { count, retryAfterMs: nowMs + backoff })
      return baseResult
    }
  }

  private async doResolve(input: DepartmentResolveInput, key: string): Promise<DepartmentResolveResult> {
    const nowMs = this.now()
    if (this.fetcher?.fetchTreeUserAndDeptTree) {
      try {
        const { treeUsers, deptTree } = await this.fetcher.fetchTreeUserAndDeptTree()
        this.failures.delete(key)
        const res = this.matchFromDirectory(input, treeUsers, deptTree, nowMs)
        const ttl = res.state === 'resolved' ? this.ttlMs : this.negCacheMs
        this.cache.set(key, { result: res, expiresAtMs: nowMs + ttl })
        return res
      } catch {
        const prev = this.failures.get(key)
        const count = (prev?.count ?? 0) + 1
        const backoff = Math.min(this.negCacheMs * Math.pow(2, count - 1), 60 * 60 * 1000)
        this.failures.set(key, { count, retryAfterMs: nowMs + backoff })
        return this.fallbackFromPath(input, nowMs, 'directory_fetch_failed')
      }
    }
    const res = this.fallbackFromPath(input, nowMs, 'no_directory_fetcher')
    this.cache.set(key, { result: res, expiresAtMs: nowMs + this.negCacheMs })
    return res
  }

  private matchFromDirectory(
    input: DepartmentResolveInput,
    treeUsers: DeptTreeNode[],
    deptTree: DeptTreeNode[],
    nowMs: number,
  ): DepartmentResolveResult {
    const normUserId = input.userId.trim().toLowerCase()
    const deptMap = new Map<string, DeptTreeNode>()
    for (const d of deptTree) {
      if (d && typeof d.id === 'string' && d.id.trim()) {
        deptMap.set(d.id.trim().toLowerCase(), d)
      }
    }

    const userMatches = treeUsers.filter(
      u => u && typeof u.id === 'string' && u.id.trim().toLowerCase() === normUserId && isUserNodeType(u),
    )

    if (userMatches.length === 0) {
      // Check if node exists with wrong TreeType (T09 negative guard)
      const wrongType = treeUsers.some(
        u => u && typeof u.id === 'string' && u.id.trim().toLowerCase() === normUserId && !isUserNodeType(u),
      )
      if (wrongType) {
        return {
          method: 'unassigned',
          state: 'unassigned',
          reason: 'wrong_tree_node_type',
          resolvedAtMs: nowMs,
        }
      }
      return this.fallbackFromPath(input, nowMs, 'user_not_in_tree')
    }

    const parentDeptIds = [...new Set(userMatches.map(u => (u.pid ?? '').trim().toLowerCase()).filter(Boolean))]
    if (parentDeptIds.length > 1) {
      return {
        method: 'ambiguous',
        state: 'ambiguous',
        reason: 'multiple_parent_departments',
        resolvedAtMs: nowMs,
      }
    }
    if (parentDeptIds.length === 0) {
      return {
        method: 'unassigned',
        state: 'unassigned',
        reason: 'missing_parent_department_id',
        resolvedAtMs: nowMs,
      }
    }
    const deptId = parentDeptIds[0]
    const deptNode = deptMap.get(deptId)
    if (!deptNode) {
      return {
        method: 'unassigned',
        state: 'unassigned',
        reason: 'orphan_department_pid',
        resolvedAtMs: nowMs,
      }
    }
    if (hasCycle(deptMap, deptId)) {
      return {
        method: 'ambiguous',
        state: 'ambiguous',
        reason: 'department_tree_cycle',
        resolvedAtMs: nowMs,
      }
    }
    const fullPath = input.deptFullName?.trim() || buildDeptFullPath(deptMap, deptId)
    return {
      sourceDepartmentKey: deptId,
      ...(deptNode.name || input.deptName ? { deptName: deptNode.name || input.deptName } : {}),
      ...(fullPath ? { deptFullName: fullPath } : {}),
      method: 'tree_user_exact',
      state: 'resolved',
      reason: 'tree_user_pid_verified',
      resolvedAtMs: nowMs,
    }
  }

  private fallbackFromPath(
    input: DepartmentResolveInput,
    nowMs: number,
    fallbackReason: string,
  ): DepartmentResolveResult {
    const fullPath = (input.deptFullName ?? '').trim()
    if (fullPath && fullPath.includes('/')) {
      return {
        sourceDepartmentKey: `path:${fullPath}`,
        ...(input.deptName ? { deptName: input.deptName } : {}),
        deptFullName: fullPath,
        method: 'full_path_candidate',
        state: 'pending_review',
        reason: `${fallbackReason}:full_path_candidate`,
        resolvedAtMs: nowMs,
      }
    }
    if (input.deptName?.trim()) {
      return {
        deptName: input.deptName.trim(),
        method: 'ambiguous',
        state: 'ambiguous',
        reason: `${fallbackReason}:short_name_only`,
        resolvedAtMs: nowMs,
      }
    }
    return {
      method: 'unassigned',
      state: 'unassigned',
      reason: fallbackReason,
      resolvedAtMs: nowMs,
    }
  }
}
