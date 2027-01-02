// Architecture isolation test for Phase 14.7 Personal Workflow Designs.
// Enforces zero transitive runtime path from design modules to executors, legacy catalog-store,
// recovery, xlsx-table, telemetry writers, or background message registry.

import { describe, expect, it } from 'vitest'
import { scanProjectDependencies } from '../../../scripts/architecture/architecture-check.mjs'

const FORBIDDEN_TARGETS = new Set([
  'workflow/capabilities/runtime.ts',
  'workflow/capabilities/compiler.ts',
  'workflow/catalog-store.ts',
  'workflow/runtime/execution-runtime.ts',
  'customer/xlsx-table.ts',
  'telemetry/persistence/indexed-db.ts',
  'telemetry/sync/uploader.ts',
  'background/message-registry.ts',
  'recovery/client.ts',
])

const PURE_DESIGN_MODULES = [
  'workflow/designs/contracts.ts',
  'workflow/designs/scope.ts',
  'workflow/designs/codec.ts',
  'workflow/designs/validation.ts',
  'workflow/designs/diff.ts',
  'workflow/designs/repository.ts',
  'workflow/designs/indexed-db.ts',
  'workflow/designs/sync-channel.ts',
]

function collectReachable(graph: Map<string, Set<string>>, start: string): Set<string> {
  const visited = new Set<string>()
  const queue = [start]
  while (queue.length > 0) {
    const cur = queue.shift()!
    if (visited.has(cur)) continue
    visited.add(cur)
    for (const next of graph.get(cur) ?? []) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return visited
}

describe('Phase 14.7 personal design isolation', () => {
  it('enforces zero transitive runtime path to executors, catalog-store, recovery, or telemetry writers', { timeout: 60_000 }, () => {
    const inventory = scanProjectDependencies()
    const fileSet = new Set<string>((inventory.files ?? []).map((f: { file: string }) => f.file))
    const adjacency = new Map<string, Set<string>>()
    for (const edge of inventory.edges) {
      if (edge.isTypeOnly || !edge.to) continue
      let set = adjacency.get(edge.from)
      if (!set) {
        set = new Set<string>()
        adjacency.set(edge.from, set)
      }
      set.add(edge.to)
    }

    for (const mod of PURE_DESIGN_MODULES) {
      expect(fileSet.has(mod), `Expected ${mod} in scanned inventory`).toBe(true)
      const reachable = collectReachable(adjacency, mod)
      const hits = [...reachable].filter(t => FORBIDDEN_TARGETS.has(t)).sort()
      expect(hits, `${mod} has forbidden runtime paths: ${hits.join(', ')}`).toEqual([])
      const uiHits = [...reachable].filter(
        t => t.endsWith('.vue') || t.startsWith('app/') || t === 'vue' || t === 'three',
      )
      expect(uiHits, `${mod} must remain UI/Vue/Three-free: ${uiHits.join(', ')}`).toEqual([])
    }
  })
})
