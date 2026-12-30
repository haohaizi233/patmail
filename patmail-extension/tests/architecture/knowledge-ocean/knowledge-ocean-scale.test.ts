import { describe, expect, it } from 'vitest'
import { createOceanSelectors } from '../../../scripts/architecture/knowledge-ocean/ocean-selectors.mjs'
import type { OceanEdge, OceanEvidence, OceanGraph, OceanNode } from '../../../scripts/architecture/knowledge-ocean/ocean-schema.mjs'

describe('Phase 14.0 Knowledge Ocean — Scale & High-Fanout Safety (A18)', () => {
  it('handles a synthetic 10,000-node / 30,000-edge graph including a 1,000-degree hub without stack overflow', () => {
    const nodes: OceanNode[] = []
    const edges: OceanEdge[] = []
    const evidence: OceanEvidence[] = [
      {
        id: 'ev:scale',
        sourceKind: 'ast-import',
        repoRelativePath: 'patmail-extension/src/scale.ts',
        symbol: 'hub',
        lineStart: 1,
        lineEnd: 1,
        extractor: 'synthetic-scale',
      },
    ]

    for (let i = 0; i < 10_000; i += 1) {
      nodes.push({
        id: i < 50 ? `workflow:wf-${i}` : `module:src/m-${i}.ts`,
        kind: i < 50 ? 'workflow' : 'module',
        label: `node-${i}`,
        provenance: 'static-ast',
        evidenceIds: ['ev:scale'],
        ...(i < 50 ? { workflowId: `wf-${i}` } : {}),
      })
    }

    // 1,000-degree hub at module:src/m-50.ts + remaining edges to reach 30,000 total
    for (let i = 0; i < 1_000; i += 1) {
      edges.push({
        id: `edge:hub:${i}`,
        from: `module:src/m-${100 + i}.ts`,
        to: 'module:src/m-50.ts',
        kind: 'imports',
        basis: 'static-ast',
        resolution: 'confirmed',
        evidenceIds: ['ev:scale'],
      })
    }
    let idx = 0
    while (edges.length < 30_000) {
      const fromIdx = idx < 50 ? idx : 50 + (idx % 9_950)
      const toIdx = 50 + ((idx * 7 + 13) % 9_950)
      if (fromIdx !== toIdx) {
        edges.push({
          id: `edge:s:${edges.length}`,
          from: nodes[fromIdx].id,
          to: nodes[toIdx].id,
          kind: 'imports',
          basis: 'static-ast',
          resolution: 'confirmed',
          evidenceIds: ['ev:scale'],
        })
      }
      idx += 1
    }

    const graph: OceanGraph = { nodes, edges }
    const start = performance.now()
    const selectors = createOceanSelectors(graph, evidence)
    const impact = selectors.getImpact('module:src/m-50.ts', { limit: 150 })
    const focus = selectors.getWorkflowFocus('wf-0', { view: 'engineering', depth: 4, limit: 200 })
    const paths = selectors.explainPath('workflow:wf-0', 'module:src/m-50.ts', { maxDepth: 4, maxPaths: 5 })
    const elapsedMs = performance.now() - start

    expect(impact.truncated).toBe(true)
    expect(focus.nodeIds.length).toBeLessThanOrEqual(200)
    expect(paths.paths.length).toBeLessThanOrEqual(5)
    expect(elapsedMs).toBeLessThan(5_000)
  })
})
