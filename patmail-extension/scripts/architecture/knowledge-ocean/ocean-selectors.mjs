import {
  BUSINESS_VISIBLE_KINDS,
  compareStable,
  isTraversableDependencyEdge,
} from './ocean-rules.mjs'

export function createOceanSelectors(graph, evidence = []) {
  const nodesById = new Map()
  const outEdges = new Map()
  const inEdges = new Map()
  const evidenceById = new Map()

  for (const ev of evidence) {
    evidenceById.set(ev.id, ev)
  }
  const sortedNodes = [...graph.nodes].sort((a, b) => compareStable(a.id, b.id))
  for (const node of sortedNodes) {
    nodesById.set(node.id, node)
    outEdges.set(node.id, [])
    inEdges.set(node.id, [])
  }
  const sortedEdges = [...graph.edges].sort((a, b) => compareStable(a.id, b.id))
  for (const edge of sortedEdges) {
    if (!outEdges.has(edge.from)) outEdges.set(edge.from, [])
    if (!inEdges.has(edge.to)) inEdges.set(edge.to, [])
    outEdges.get(edge.from).push(edge)
    inEdges.get(edge.to).push(edge)
  }

  function resolveAssetId(rawId) {
    if (nodesById.has(rawId)) return rawId
    const prefixed = [`external:${rawId}`, `workflow:${rawId}`, `capability:${rawId}`, `module:${rawId}`, `entry:${rawId}`]
    for (const candidate of prefixed) {
      if (nodesById.has(candidate)) return candidate
    }
    const bare = String(rawId ?? '').replace(/^workflow:/, '')
    for (const node of sortedNodes) {
      if (node.kind !== 'workflow' || !Array.isArray(node.legacyMigrations)) continue
      if (node.legacyMigrations.some(m => m && m.legacyWorkflowId === bare)) {
        return node.id
      }
    }
    return rawId
  }

  function getNode(id) {
    return nodesById.get(resolveAssetId(id)) ?? null
  }

  function getNeighbors(id, options = {}) {
    const rootId = resolveAssetId(id)
    const direction = options.direction ?? 'out'
    const depth = Math.max(1, options.depth ?? 1)
    const limit = Math.max(1, options.limit ?? 200)
    const allowedKinds = options.kinds ? new Set(options.kinds) : null
    const includeTypeOnly = options.includeTypeOnly === true

    const visited = new Set([rootId])
    const queue = [{ id: rootId, dist: 0 }]
    let head = 0
    const foundNodes = []
    const foundEdges = new Map()
    let truncated = false

    while (head < queue.length) {
      const current = queue[head++]
      if (current.dist >= depth) continue
      const adj =
        direction === 'in'
          ? inEdges.get(current.id) ?? []
          : direction === 'both'
            ? [...(outEdges.get(current.id) ?? []), ...(inEdges.get(current.id) ?? [])]
            : outEdges.get(current.id) ?? []

      for (const edge of adj) {
        if (allowedKinds && !allowedKinds.has(edge.kind)) continue
        if (!includeTypeOnly && edge.kind === 'importsType') continue
        const nextId = edge.from === current.id ? edge.to : edge.from
        if (visited.has(nextId)) {
          foundEdges.set(edge.id, edge)
          continue
        }
        if (foundNodes.length >= limit) {
          truncated = true
          continue
        }
        visited.add(nextId)
        foundNodes.push({ id: nextId, distance: current.dist + 1 })
        foundEdges.set(edge.id, edge)
        queue.push({ id: nextId, dist: current.dist + 1 })
      }
    }

    const closedEdges = [...foundEdges.values()].filter(e => visited.has(e.from) && visited.has(e.to))
    return {
      rootId,
      nodes: foundNodes,
      edges: closedEdges,
      truncated,
    }
  }

  function getWorkflowFocus(workflowId, options = {}) {
    const resolvedWf = resolveAssetId(workflowId)
    const rootId = resolvedWf.startsWith('workflow:') ? resolvedWf : `workflow:${workflowId}`
    const view = options.view ?? 'business'
    const depth = Math.max(1, options.depth ?? 5)
    const limit = Math.max(1, options.limit ?? 300)
    const includeTypeOnly = options.includeTypeOnly === true
    const credibleOnly = options.credibleOnly === true

    if (!nodesById.has(rootId)) {
      return {
        workflowId: rootId,
        view,
        nodeIds: [],
        edgeIds: [],
        distances: {},
        edgeResolutions: {},
        collapsedEdgePaths: {},
        collapsedCount: 0,
        truncated: false,
      }
    }

    const distances = { [rootId]: 0 }
    const visited = new Set([rootId])
    const queue = [{ id: rootId, dist: 0 }]
    let head = 0
    const parentEdge = new Map()
    const collectedEdges = new Map()
    let truncated = false

    while (head < queue.length) {
      const current = queue[head++]
      if (current.dist >= depth) continue
      const outgoing = outEdges.get(current.id) ?? []
      for (const edge of outgoing) {
        const isDirectMetric = edge.kind === 'measuredBy' && current.id === rootId
        if (!isDirectMetric && !isTraversableDependencyEdge(edge, includeTypeOnly)) continue
        if (credibleOnly && (edge.resolution === 'candidate' || edge.resolution === 'unresolved')) continue
        if (visited.has(edge.to)) {
          collectedEdges.set(edge.id, edge)
          continue
        }
        if (visited.size >= limit) {
          truncated = true
          continue
        }
        visited.add(edge.to)
        parentEdge.set(edge.to, edge)
        distances[edge.to] = current.dist + 1
        collectedEdges.set(edge.id, edge)
        if (!isDirectMetric) {
          queue.push({ id: edge.to, dist: current.dist + 1 })
        }
      }
    }

    let nodeIds = [...visited]
    // Closure invariant: never emit an edge unless both endpoints are in the admitted node set.
    let edgeIds = [...collectedEdges.keys()].filter(eid => {
      const e = collectedEdges.get(eid)
      return Boolean(e && visited.has(e.from) && visited.has(e.to))
    })
    const collapsedEdgePaths = {}
    let collapsedCount = 0
    let outDistances = distances

    if (view === 'business') {
      const allCount = nodeIds.length
      const visible = nodeIds.filter(id => {
        const kind = nodesById.get(id)?.kind
        return kind && BUSINESS_VISIBLE_KINDS.has(kind)
      })
      collapsedCount = Math.max(0, allCount - visible.length)
      const visibleSet = new Set(visible)
      edgeIds = edgeIds.filter(eid => {
        const e = collectedEdges.get(eid)
        return e && visibleSet.has(e.from) && visibleSet.has(e.to)
      })
      outDistances = {}
      for (const nid of visible) {
        outDistances[nid] = distances[nid]
        if (nid === rootId) continue
        const chain = []
        let cursor = nid
        const guard = new Set([cursor])
        while (cursor !== rootId && parentEdge.has(cursor)) {
          const pe = parentEdge.get(cursor)
          chain.push(pe.id)
          if (guard.has(pe.from)) break
          guard.add(pe.from)
          cursor = pe.from
        }
        chain.reverse()
        collapsedEdgePaths[nid] = chain
      }
      nodeIds = visible
    }

    const edgeResolutions = {}
    for (const eid of edgeIds) {
      const e = collectedEdges.get(eid)
      if (e) edgeResolutions[eid] = e.resolution
    }

    return {
      workflowId: rootId,
      view,
      nodeIds: nodeIds.sort(compareStable),
      edgeIds: edgeIds.sort(compareStable),
      distances: outDistances,
      edgeResolutions,
      collapsedEdgePaths,
      collapsedCount,
      truncated,
    }
  }

  function getImpact(assetId, options = {}) {
    const startId = resolveAssetId(assetId)
    const includeTypeOnly = options.includeTypeOnly === true
    const credibleOnly = options.credibleOnly === true
    const limit = Math.max(1, options.limit ?? 500)
    const maxDepth = Math.max(1, options.maxDepth ?? 12)

    if (!nodesById.has(startId)) {
      return {
        assetId: startId,
        workflows: [],
        directCount: 0,
        transitiveWorkflowCount: 0,
        visitedNodeCount: 0,
        truncated: false,
      }
    }

    const directIncoming = (inEdges.get(startId) ?? []).filter(
      e =>
        isTraversableDependencyEdge(e, includeTypeOnly) &&
        (!credibleOnly || (e.resolution !== 'candidate' && e.resolution !== 'unresolved')),
    )
    const directCount = new Set(directIncoming.map(e => e.from)).size

    const visited = new Set([startId])
    const queue = [{ id: startId, dist: 0 }]
    let head = 0
    const workflows = new Set()
    let truncated = false

    while (head < queue.length) {
      const current = queue[head++]
      const currNode = nodesById.get(current.id)
      if (currNode?.kind === 'workflow') {
        workflows.add(currNode.id)
      }
      if (current.dist >= maxDepth) continue

      const incoming = inEdges.get(current.id) ?? []
      for (const edge of incoming) {
        if (!isTraversableDependencyEdge(edge, includeTypeOnly)) continue
        if (credibleOnly && (edge.resolution === 'candidate' || edge.resolution === 'unresolved')) continue
        if (visited.has(edge.from)) continue
        if (visited.size >= limit) {
          truncated = true
          break
        }
        visited.add(edge.from)
        queue.push({ id: edge.from, dist: current.dist + 1 })
      }
      if (truncated) break
    }

    const sortedWorkflows = [...workflows].sort(compareStable)
    return {
      assetId: startId,
      workflows: sortedWorkflows,
      directCount,
      transitiveWorkflowCount: sortedWorkflows.length,
      visitedNodeCount: visited.size,
      truncated,
    }
  }

  function explainPath(fromId, toId, options = {}) {
    const startId = resolveAssetId(fromId)
    const targetId = resolveAssetId(toId)
    const maxDepth = Math.max(1, options.maxDepth ?? 8)
    const maxPaths = Math.max(1, options.maxPaths ?? 5)
    const includeTypeOnly = options.includeTypeOnly === true
    const credibleOnly = options.credibleOnly === true

    const paths = []
    let truncated = false
    let expansions = 0
    const MAX_EXPANSIONS = 5000

    function dfs(curr, pathNodes, pathEdges, seen) {
      if (paths.length >= maxPaths || expansions >= MAX_EXPANSIONS) {
        truncated = true
        return
      }
      if (curr === targetId) {
        paths.push({
          nodes: [...pathNodes],
          edges: [...pathEdges],
          evidence: pathEdges.flatMap(e => e.evidenceIds.map(id => evidenceById.get(id)).filter(Boolean)),
        })
        return
      }
      if (pathEdges.length >= maxDepth) return

      expansions += 1
      const outgoing = outEdges.get(curr) ?? []
      for (const edge of outgoing) {
        if (!isTraversableDependencyEdge(edge, includeTypeOnly)) continue
        if (credibleOnly && (edge.resolution === 'candidate' || edge.resolution === 'unresolved')) continue
        if (seen.has(edge.to)) continue
        seen.add(edge.to)
        pathNodes.push(edge.to)
        pathEdges.push(edge)
        dfs(edge.to, pathNodes, pathEdges, seen)
        pathEdges.pop()
        pathNodes.pop()
        seen.delete(edge.to)
        if (paths.length >= maxPaths || expansions >= MAX_EXPANSIONS) {
          truncated = true
          return
        }
      }
    }

    if (nodesById.has(startId) && nodesById.has(targetId)) {
      dfs(startId, [startId], [], new Set([startId]))
    }

    return { fromId: startId, toId: targetId, paths, truncated }
  }

  return { getNode, getNeighbors, getWorkflowFocus, getImpact, explainPath }
}

export function createFocusState(selectors) {
  let held = null
  let locked = null

  return {
    holdWorkflow(workflowId, options) {
      held = selectors.getWorkflowFocus(workflowId, options)
      return held
    },
    releaseWorkflow() {
      held = null
    },
    lockAsset(assetId) {
      locked = selectors.getNode(assetId)
      return locked
    },
    unlockAsset() {
      locked = null
    },
    getState() {
      return { held, locked }
    },
  }
}
