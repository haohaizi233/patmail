/**
 * Read-only EASY directory tree adapter for DepartmentResolver.
 * Fetches LoadDeptTree + GetTreeUser strictly within the authenticated EASY origin.
 * NEVER uploads the full personnel tree to the telemetry server.
 */

import type { DepartmentDirectoryFetcher, DeptTreeNode } from './department-resolver'

function toNonEmptyString(val: unknown): string {
  if (typeof val === 'string') return val.trim()
  if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  return ''
}

function extractArray(data: unknown, key: string): DeptTreeNode[] {
  if (!data || typeof data !== 'object') return []
  const raw = (data as Record<string, unknown>)[key]
  if (!Array.isArray(raw)) return []
  const nodes: DeptTreeNode[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const id = toNonEmptyString(row.id ?? row.dept_id ?? row.user_id)
    if (!id) continue
    const pidRaw = toNonEmptyString(row.pid ?? row.pId ?? row.parent_id)
    const nameRaw = toNonEmptyString(row.name ?? row.dept_name ?? row.text_zh_cn)
    const treeTypeRaw = row.TreeType ?? row.tree_type
    const node: DeptTreeNode = {
      id,
      ...(pidRaw && pidRaw !== '0' && pidRaw !== '-1' ? { pid: pidRaw } : {}),
      ...(nameRaw ? { name: nameRaw } : {}),
      ...(typeof treeTypeRaw === 'string' || typeof treeTypeRaw === 'number' ? { TreeType: treeTypeRaw } : {}),
    }
    nodes.push(node)
  }
  return nodes
}

async function postCommonCall(
  origin: string,
  callName: 'LoadDeptTree' | 'GetTreeUser',
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const body = new URLSearchParams({ Call: callName, log_pagename: 'ICSearch.aspx' })
    const resp = await fetchImpl(`${origin.replace(/\/+$/, '')}/AjaxServers/Common.ashx`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: body.toString(),
      signal: controller.signal,
    })
    if (!resp.ok) {
      throw new Error(`directory_http_${resp.status}`)
    }
    return await resp.json()
  } finally {
    clearTimeout(timer)
  }
}

export function createEasyDirectoryFetcher(
  getEasyOrigin: () => string | null,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): DepartmentDirectoryFetcher {
  const fetchImpl = options?.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
  const timeoutMs = options?.timeoutMs ?? 5000
  return {
    async fetchTreeUserAndDeptTree() {
      const origin = getEasyOrigin()
      if (!origin) {
        throw new Error('directory_origin_unavailable')
      }
      const [deptRaw, userRaw] = await Promise.all([
        postCommonCall(origin, 'LoadDeptTree', fetchImpl, timeoutMs),
        postCommonCall(origin, 'GetTreeUser', fetchImpl, timeoutMs),
      ])
      return {
        deptTree: extractArray(deptRaw, 'DeptTree'),
        treeUsers: extractArray(userRaw, 'TreeUser'),
      }
    },
  }
}
