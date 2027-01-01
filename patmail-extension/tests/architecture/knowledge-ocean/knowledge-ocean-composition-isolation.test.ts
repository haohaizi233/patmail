import { describe, expect, it } from 'vitest'
import { scanProjectDependencies } from '../../../scripts/architecture/architecture-check.mjs'

const FORBIDDEN_TRANSITIVE_TARGETS = new Set([
  'workflow/capabilities/runtime.ts',
  'workflow/runtime/execution-runtime.ts',
  'customer/xlsx-table.ts',
  'workflow/mismatch-check.ts',
  'workflow/geely-proposal.ts',
  'telemetry/persistence/indexed-db.ts',
  'telemetry/sync/uploader.ts',
  'background/message-registry.ts',
])

const COMPOSITION_ROOTS = [
  'knowledge-ocean/composition/types.ts',
  'knowledge-ocean/composition/catalog-adapter.ts',
  'knowledge-ocean/composition/validator.ts',
  'knowledge-ocean/composition/candidates.ts',
  'knowledge-ocean/composition/draft-store.ts',
  'knowledge-ocean/composition/overlay.ts',
  'app/components/knowledge-ocean/KnowledgeOceanCapabilityCatalog.vue',
  'app/components/knowledge-ocean/KnowledgeOceanCompositionInspector.vue',
  'app/components/knowledge-ocean/KnowledgeOceanCompositionBar.vue',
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

describe('Phase 14.5-D read-only composition isolation', () => {
  it('ensures zero transitive runtime path from composition modules or UI to executors, xlsx, storage, or telemetry writers', { timeout: 60_000 }, () => {
    const inventory = scanProjectDependencies()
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

    for (const root of COMPOSITION_ROOTS) {
      const reachable = collectReachable(adjacency, root)
      const hits = [...reachable].filter(target => FORBIDDEN_TRANSITIVE_TARGETS.has(target))
      expect(hits, `${root} must not reach forbidden runtime targets: ${hits.join(', ')}`).toEqual([])
    }

    // Pure composition modules must never import Vue, Three.js, or UI components
    for (const pureMod of COMPOSITION_ROOTS.filter(r => r.startsWith('knowledge-ocean/composition/'))) {
      const reachable = collectReachable(adjacency, pureMod)
      const uiHits = [...reachable].filter(
        t => t.endsWith('.vue') || t.startsWith('app/components/') || t === 'three' || t === 'vue',
      )
      expect(uiHits, `${pureMod} must remain pure (no Vue/Three/UI): ${uiHits.join(', ')}`).toEqual([])
    }
  })
})
