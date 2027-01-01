import { describe, expect, it } from 'vitest'
import { scanProjectDependencies } from '../../../scripts/architecture/architecture-check.mjs'

const FORBIDDEN_TRANSITIVE_TARGETS = new Set([
  'workflow/capabilities/runtime.ts',
  'workflow/capabilities/compiler.ts',
  'workflow/catalog-store.ts',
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
  'knowledge-ocean/composition/field-evidence.ts',
  'knowledge-ocean/composition/validator.ts',
  'knowledge-ocean/composition/candidates.ts',
  'knowledge-ocean/composition/draft-store.ts',
  'knowledge-ocean/composition/overlay.ts',
  'knowledge-ocean/composition/handoff-proposal.ts',
  'app/components/knowledge-ocean/KnowledgeOceanCapabilityCatalog.vue',
  'app/components/knowledge-ocean/KnowledgeOceanCompositionInspector.vue',
  'app/components/knowledge-ocean/KnowledgeOceanCompositionBar.vue',
  'app/components/knowledge-ocean/KnowledgeOceanHandoffReview.vue',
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

function findForbiddenViolations(
  adjacency: Map<string, Set<string>>,
  roots: readonly string[],
  forbiddenTargets: ReadonlySet<string>,
): Array<{ root: string; hits: string[] }> {
  const violations: Array<{ root: string; hits: string[] }> = []
  for (const root of roots) {
    const reachable = collectReachable(adjacency, root)
    const hits = [...reachable].filter(target => forbiddenTargets.has(target)).sort()
    if (hits.length > 0) violations.push({ root, hits })
  }
  return violations
}

describe('Phase 14.5-D/R read-only composition isolation', () => {
  it('verifies scanned roots are non-empty and enforces zero transitive runtime path to executors, xlsx, storage, or telemetry writers', { timeout: 60_000 }, () => {
    const inventory = scanProjectDependencies()
    const fileSet = new Set<string>(
      (inventory.files ?? []).map((f: { file: string }) => f.file),
    )
    expect(fileSet.size).toBeGreaterThan(0)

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

    // Positive non-vacuous scan assertion: every composition root MUST exist in scanned inventory
    for (const root of COMPOSITION_ROOTS) {
      expect(fileSet.has(root), `Expected composition root ${root} to be discovered in architecture scan`).toBe(true)
    }
    // Non-type-only roots must actually contribute edges so empty graph cannot vacuously pass
    expect(adjacency.get('knowledge-ocean/composition/validator.ts')?.size ?? 0).toBeGreaterThan(0)
    expect(adjacency.get('knowledge-ocean/composition/field-evidence.ts')?.size ?? 0).toBeGreaterThan(0)

    const violations = findForbiddenViolations(adjacency, COMPOSITION_ROOTS, FORBIDDEN_TRANSITIVE_TARGETS)
    expect(violations, `Forbidden runtime paths found: ${JSON.stringify(violations)}`).toEqual([])

    // Pure composition modules must never import Vue, Three.js, or UI components
    for (const pureMod of COMPOSITION_ROOTS.filter(r => r.startsWith('knowledge-ocean/composition/'))) {
      const reachable = collectReachable(adjacency, pureMod)
      const uiHits = [...reachable].filter(
        t => t.endsWith('.vue') || t.startsWith('app/components/') || t === 'three' || t === 'vue',
      )
      expect(uiHits, `${pureMod} must remain pure (no Vue/Three/UI): ${uiHits.join(', ')}`).toEqual([])
    }
  })

  it('negative self-check: catches both direct and 2-hop transitive synthetic forbidden dependencies', () => {
    const syntheticGraph = new Map<string, Set<string>>([
      ['knowledge-ocean/composition/validator.ts', new Set(['workflow/capabilities/runtime.ts'])],
      ['knowledge-ocean/composition/field-evidence.ts', new Set(['synthetic/bridge.ts'])],
      ['synthetic/bridge.ts', new Set(['telemetry/persistence/indexed-db.ts'])],
    ])
    const caught = findForbiddenViolations(syntheticGraph, COMPOSITION_ROOTS, FORBIDDEN_TRANSITIVE_TARGETS)
    expect(caught).toEqual([
      {
        root: 'knowledge-ocean/composition/field-evidence.ts',
        hits: ['telemetry/persistence/indexed-db.ts'],
      },
      {
        root: 'knowledge-ocean/composition/validator.ts',
        hits: ['workflow/capabilities/runtime.ts'],
      },
    ])
  })
})
