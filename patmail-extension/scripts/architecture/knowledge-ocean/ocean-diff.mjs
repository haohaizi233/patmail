export function diffKnowledgeOceanSnapshots(baseSnapshot, headSnapshot) {
  const baseNodes = new Map(baseSnapshot.graph.nodes.map(n => [n.id, n]))
  const headNodes = new Map(headSnapshot.graph.nodes.map(n => [n.id, n]))
  const baseEdges = new Map(baseSnapshot.graph.edges.map(e => [e.id, e]))
  const headEdges = new Map(headSnapshot.graph.edges.map(e => [e.id, e]))
  const baseEv = new Map(baseSnapshot.evidence.map(e => [e.id, e]))
  const headEv = new Map(headSnapshot.evidence.map(e => [e.id, e]))

  const addedNodes = [...headNodes.keys()].filter(id => !baseNodes.has(id)).sort()
  const removedNodes = [...baseNodes.keys()].filter(id => !headNodes.has(id)).sort()
  const addedEdges = [...headEdges.keys()].filter(id => !baseEdges.has(id)).sort()
  const removedEdges = [...baseEdges.keys()].filter(id => !headEdges.has(id)).sort()

  const displayChanges = []
  for (const [id, headNode] of headNodes.entries()) {
    const baseNode = baseNodes.get(id)
    if (baseNode && baseNode.label !== headNode.label) {
      displayChanges.push({ nodeId: id, fromLabel: baseNode.label, toLabel: headNode.label })
    }
  }
  displayChanges.sort((a, b) => a.nodeId.localeCompare(b.nodeId))

  // Location changes: same (sourceKind, repoRelativePath, symbol) but different lineStart set
  const locKey = ev => `${ev.sourceKind}|${ev.repoRelativePath}|${ev.symbol}`
  const collectLocLines = (evMap) => {
    const map = new Map()
    for (const ev of evMap.values()) {
      const k = locKey(ev)
      const list = map.get(k)
      if (list) list.push(ev.lineStart)
      else map.set(k, [ev.lineStart])
    }
    for (const list of map.values()) {
      list.sort((a, b) => a - b)
    }
    return map
  }
  const baseLoc = collectLocLines(baseEv)
  const headLoc = collectLocLines(headEv)
  const locationChanges = []
  for (const [k, headLines] of headLoc.entries()) {
    const baseLines = baseLoc.get(k)
    if (!baseLines) continue
    if (baseLines.length !== headLines.length || baseLines.some((line, idx) => line !== headLines[idx])) {
      locationChanges.push({ key: k, fromLines: baseLines, toLines: headLines })
    }
  }
  locationChanges.sort((a, b) => a.key.localeCompare(b.key))

  return {
    baseDigest: baseSnapshot.manifest.contentDigest,
    headDigest: headSnapshot.manifest.contentDigest,
    semanticChanges: {
      addedNodes,
      removedNodes,
      addedEdges,
      removedEdges,
    },
    displayChanges,
    locationChanges,
  }
}
