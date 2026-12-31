// Browser-safe canonical domain view & highlight derivation for Knowledge Ocean Phase 14.2.
// Single source of truth shared by CLI, offline preview, Three.js 3D Explorer, and Canvas 2D fallback.
// Zero Node built-ins, DOM, Vue, Three.js, or Chrome APIs.

import { compareStable, fnv1a32, weakestResolution } from './ocean-canonical.mjs'

export const LAYOUT_SCHEMA_VERSION = 2
export const LAYOUT_ALGORITHM_VERSION = '14.2.0-layered-ocean-v2'
export const DEFAULT_MAX_HIGHLIGHT_LINKS = 60

const CATEGORY_PALETTE = Object.freeze([
  { base: '#38bdf8', soft: 'rgba(56, 189, 248, 0.22)', rim: '#7dd3fc' },
  { base: '#818cf8', soft: 'rgba(129, 140, 248, 0.22)', rim: '#a5b4fc' },
  { base: '#2dd4bf', soft: 'rgba(45, 212, 191, 0.22)', rim: '#5eead4' },
  { base: '#a78bfa', soft: 'rgba(167, 139, 250, 0.22)', rim: '#c4b5fd' },
  { base: '#60a5fa', soft: 'rgba(96, 165, 250, 0.22)', rim: '#93c5fd' },
  { base: '#f59e0b', soft: 'rgba(245, 158, 11, 0.22)', rim: '#fcd34d' },
  { base: '#34d399', soft: 'rgba(52, 211, 153, 0.22)', rim: '#6ee7b7' },
  { base: '#c084fc', soft: 'rgba(192, 132, 252, 0.22)', rim: '#d8b4fe' },
  { base: '#f472b6', soft: 'rgba(244, 114, 182, 0.22)', rim: '#f9a8d4' },
])

export function buildCategoryPalette(categories) {
  const palette = {}
  const sorted = [...new Set(categories ?? [])].sort(compareStable)
  for (let i = 0; i < sorted.length; i += 1) {
    const catId = sorted[i]
    const idx = (fnv1a32(catId) + i) % CATEGORY_PALETTE.length
    palette[catId] = CATEGORY_PALETTE[idx]
  }
  return palette
}

export function getLinkOwnerProof(projection, linkId, workflowId) {
  const link =
    (projection?.displayLinks ?? []).find(l => l.id === linkId) ??
    (projection?.unverifiedLinks ?? []).find(l => l.id === linkId) ??
    (projection?.membershipLinks ?? []).find(l => l.id === linkId)
  if (!link) {
    return { status: 'missing-link', entry: null, proof: null, evidence: [] }
  }
  const ownerIndex = link.ownerIndex ?? {}
  if (!workflowId || !Object.hasOwn(ownerIndex, workflowId)) {
    return { status: 'not-owner', entry: null, proof: null, evidence: [] }
  }
  const entry = ownerIndex[workflowId]
  const proofStore = projection?.proofStore ?? {}
  const proof = entry?.proofRef && Object.hasOwn(proofStore, entry.proofRef) ? proofStore[entry.proofRef] : null
  if (!proof) {
    return { status: 'missing-proof', entry, proof: null, evidence: [] }
  }
  const evRefs = projection?.evidenceRefs ?? {}
  const evidence = (proof.evidenceIds ?? [])
    .map(eid => evRefs[eid])
    .filter(Boolean)
  return { status: 'verified', entry, proof, evidence }
}

export function createOceanDomainView(bundle) {
  const projection = bundle?.projection ?? { visibleNodes: [], displayLinks: [], unverifiedLinks: [], membershipLinks: [], assetIndex: {}, evidenceRefs: {}, proofStore: {}, categories: [], workflowSummaries: [], outOfBudgetPaths: {} }
  const layout = bundle?.layout ?? { placements: [], anchors: [], clusters: [], cameraPilot: null, qualityMetrics: null }

  const nodeById = new Map()
  for (const node of projection.visibleNodes ?? []) {
    nodeById.set(node.id, node)
  }
  const placementById = new Map()
  for (const p of layout.placements ?? []) {
    placementById.set(p.nodeId, p)
  }
  const clusterById = new Map()
  for (const c of layout.clusters ?? []) {
    clusterById.set(c.id, c)
  }
  const linkById = new Map()
  const linksByWorkflow = new Map()
  const linksByAsset = new Map()
  const pushMap = (map, key, val) => {
    let list = map.get(key)
    if (!list) {
      list = []
      map.set(key, list)
    }
    list.push(val)
  }

  for (const link of projection.displayLinks ?? []) {
    linkById.set(link.id, link)
    for (const wfId of link.workflowIds ?? []) {
      pushMap(linksByWorkflow, wfId, link)
    }
    if (link.relation === 'measurement' && link.source && !(link.workflowIds ?? []).includes(link.source)) {
      pushMap(linksByWorkflow, link.source, link)
    }
    pushMap(linksByAsset, link.source, link)
    pushMap(linksByAsset, link.target, link)
  }

  const labelCounts = new Map()
  for (const node of projection.visibleNodes ?? []) {
    const key = String(node.label ?? node.id)
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1)
  }

  const categories = [...(projection.categories ?? [])].sort(compareStable)
  const categoryPalette = buildCategoryPalette(categories)
  const workflowSummaryById = new Map((projection.workflowSummaries ?? []).map(w => [w.workflowId, w]))

  return {
    bundle,
    manifest: bundle?.manifest ?? null,
    projection,
    layout,
    nodeById,
    placementById,
    clusterById,
    linkById,
    linksByWorkflow,
    linksByAsset,
    workflowSummaryById,
    categories,
    categoryPalette,
    hasDuplicateLabel(label) {
      return (labelCounts.get(String(label ?? '')) ?? 0) > 1
    },
    getNodeDisplayLabel(node) {
      const base = String(node?.label ?? node?.id ?? '')
      if ((labelCounts.get(base) ?? 0) <= 1) return base
      const suffix = String(node?.id ?? '').split(':').slice(1).join(':') || String(node?.id ?? '')
      const shortSuffix = suffix.length > 18 ? `…${suffix.slice(-16)}` : suffix
      return `${base} (${shortSuffix})`
    },
    getOwnerProof(linkId, workflowId) {
      return getLinkOwnerProof(projection, linkId, workflowId)
    },
  }
}

export function deriveHighlight(projection, interaction = {}, options = {}) {
  const maxLinks = Math.max(
    1,
    Number(options.maxHighlightLinks ?? projection?.config?.maxHighlightLinks ?? DEFAULT_MAX_HIGHLIGHT_LINKS),
  )
  const includeUnverified = Boolean(options.includeUnverified ?? interaction.includeUnverified)
  const held = interaction.heldWorkflowId ? String(interaction.heldWorkflowId) : null
  const locked = interaction.lockedNodeId
    ? String(interaction.lockedNodeId)
    : interaction.lockedAssetId
      ? String(interaction.lockedAssetId)
      : null
  const hovered = interaction.hoveredId ? String(interaction.hoveredId) : null

  const mode = held ? 'held' : locked ? 'locked' : hovered ? 'hovered' : 'idle'
  const focusId = held ?? locked ?? hovered ?? null

  if (!focusId) {
    return {
      mode: 'idle',
      focusId: null,
      direction: 'none',
      activeNodeIds: [],
      activeLinkIds: [],
      conditionalLinkIds: [],
      highlightedLinks: [],
      reverseWorkflowIds: [],
      outOfBudgetWorkflowIds: [],
      displayedLinkCount: 0,
      knownLinkCount: 0,
      capped: false,
      truncatedReason: null,
      evidenceIds: [],
      unverifiedLinkIds: [],
    }
  }

  const nodeMap = new Map((projection?.visibleNodes ?? []).map(n => [n.id, n]))
  const heldNode = held ? nodeMap.get(held) : null
  const lockedNode = locked ? nodeMap.get(locked) : null
  const isPairedHoldOnAsset =
    Boolean(held && locked && heldNode?.kind === 'workflow' && lockedNode && lockedNode.kind !== 'workflow') &&
    Boolean(projection?.assetIndex?.[locked]?.reverseWorkflowIds?.includes(held))
  const pairedWorkflowId = isPairedHoldOnAsset ? held : null
  const effectiveFocusId = isPairedHoldOnAsset ? locked : focusId
  const focusNode = nodeMap.get(effectiveFocusId)
  if (!focusNode) {
    return {
      mode,
      focusId: effectiveFocusId,
      direction: 'none',
      pairedWorkflowId: null,
      activeNodeIds: [],
      activeLinkIds: [],
      conditionalLinkIds: [],
      highlightedLinks: [],
      reverseWorkflowIds: [],
      outOfBudgetWorkflowIds: [],
      displayedLinkCount: 0,
      knownLinkCount: 0,
      capped: false,
      truncatedReason: 'missing_target',
      evidenceIds: [],
      unverifiedLinkIds: [],
    }
  }

  const activeNodes = new Set([effectiveFocusId])
  const matchedLinkMap = new Map()
  let reverseWorkflowIds = []
  let outOfBudgetWorkflowIds = []
  let direction = 'forward'

  if (focusNode.kind === 'workflow') {
    direction = 'forward'
    for (const link of projection.displayLinks ?? []) {
      const wfList = link.workflowIds ?? []
      if (wfList.includes(effectiveFocusId) || (link.relation === 'measurement' && link.source === effectiveFocusId)) {
        matchedLinkMap.set(link.id, link)
      }
    }
  } else {
    direction = 'reverse'
    const entry = projection.assetIndex?.[effectiveFocusId]
    reverseWorkflowIds = entry ? [...entry.reverseWorkflowIds] : []
    outOfBudgetWorkflowIds = entry ? [...entry.outOfBudgetWorkflowIds] : []
    const revSet = pairedWorkflowId ? new Set([pairedWorkflowId]) : new Set(reverseWorkflowIds)

    const incomingDepLinks = new Map()
    for (const link of projection.displayLinks ?? []) {
      if (link.relation !== 'dependency') continue
      let list = incomingDepLinks.get(link.target)
      if (!list) {
        list = []
        incomingDepLinks.set(link.target, list)
      }
      list.push(link)
    }

    const visitedBack = new Set([effectiveFocusId])
    const queue = [effectiveFocusId]
    let head = 0
    while (head < queue.length) {
      const cur = queue[head++]
      for (const link of incomingDepLinks.get(cur) ?? []) {
        const wfList = link.workflowIds ?? []
        const matchesOwner = pairedWorkflowId
          ? wfList.includes(pairedWorkflowId)
          : wfList.length === 0 || wfList.some(wf => revSet.has(wf))
        if (matchesOwner) {
          matchedLinkMap.set(link.id, link)
          if (!visitedBack.has(link.source)) {
            visitedBack.add(link.source)
            queue.push(link.source)
          }
        }
      }
    }

    if (pairedWorkflowId) {
      if (nodeMap.has(pairedWorkflowId)) activeNodes.add(pairedWorkflowId)
    } else {
      for (const wfId of reverseWorkflowIds) {
        if (nodeMap.has(wfId)) activeNodes.add(wfId)
      }
    }
  }

  const matchedLinks = [...matchedLinkMap.values()].sort((a, b) => compareStable(a.id, b.id))
  const knownLinkCount = matchedLinks.length
  const capped = knownLinkCount > maxLinks
  const keptLinks = matchedLinks.slice(0, maxLinks)
  const conditionalLinkIds = []
  const highlightedLinks = []
  const evSet = new Set()
  const proofStore = projection.proofStore ?? {}

  for (const link of keptLinks) {
    activeNodes.add(link.source)
    activeNodes.add(link.target)

    if (direction === 'forward') {
      const ownerEntry = link.ownerIndex && Object.hasOwn(link.ownerIndex, focusId) ? link.ownerIndex[focusId] : null
      const proofRef = ownerEntry?.proofRef ?? null
      const ownerProof = proofRef && Object.hasOwn(proofStore, proofRef) ? proofStore[proofRef] : null
      const proofStatus = ownerProof ? 'verified' : ownerEntry ? 'missing-proof' : 'not-owner'
      const segmentGrade = ownerEntry?.segmentGrade ?? link.resolution
      const rootPathGrade = ownerEntry?.rootPathGrade ?? segmentGrade
      const ownerGrade = ownerEntry?.grade ?? weakestResolution([rootPathGrade, segmentGrade])
      if (ownerGrade === 'conditional' || rootPathGrade === 'conditional' || segmentGrade === 'conditional') {
        conditionalLinkIds.push(link.id)
      }
      if (ownerProof) {
        for (const eid of ownerProof.evidenceIds ?? []) evSet.add(eid)
      }
      highlightedLinks.push({
        id: link.id,
        source: link.source,
        target: link.target,
        relation: link.relation,
        ownerWorkflowId: focusId,
        ownerGrade,
        rootPathGrade,
        segmentGrade,
        proofRef,
        proofStatus,
        hiddenNodeCount: ownerProof?.hiddenNodeCount ?? 0,
        isConditional: ownerGrade === 'conditional' || rootPathGrade === 'conditional' || segmentGrade === 'conditional',
        isMeasurement: link.relation === 'measurement',
        isUnverified: false,
      })
    } else {
      const isCond = link.resolution === 'conditional'
      if (isCond) conditionalLinkIds.push(link.id)
      const relevantOwners = (link.workflowIds ?? []).filter(wf => reverseWorkflowIds.includes(wf))
      const firstOwner = relevantOwners[0] ?? (link.workflowIds ?? [])[0] ?? null
      const ownerEntry = firstOwner && link.ownerIndex ? link.ownerIndex[firstOwner] : null
      const proofRef = ownerEntry?.proofRef ?? null
      const ownerProof = proofRef && Object.hasOwn(proofStore, proofRef) ? proofStore[proofRef] : null
      if (ownerProof) {
        for (const eid of ownerProof.evidenceIds ?? []) evSet.add(eid)
      } else {
        for (const p of link.proofs ?? []) {
          for (const eid of p.evidenceIds ?? []) evSet.add(eid)
        }
      }
      highlightedLinks.push({
        id: link.id,
        source: link.source,
        target: link.target,
        relation: link.relation,
        ownerWorkflowId: firstOwner,
        ownerGrade: ownerEntry?.grade ?? link.resolution,
        rootPathGrade: ownerEntry?.rootPathGrade ?? link.resolution,
        segmentGrade: ownerEntry?.segmentGrade ?? link.resolution,
        proofRef,
        proofStatus: ownerProof ? 'verified' : ownerEntry ? 'missing-proof' : 'overview-only',
        hiddenNodeCount: ownerProof?.hiddenNodeCount ?? 0,
        isConditional: isCond,
        isMeasurement: link.relation === 'measurement',
        isUnverified: false,
      })
    }
  }

  const unverifiedLinkIds = []
  if (includeUnverified) {
    for (const u of projection.unverifiedLinks ?? []) {
      if (u.source === focusId || u.target === focusId || (direction === 'forward' && (u.workflowIds ?? []).includes(focusId))) {
        unverifiedLinkIds.push(u.id)
      }
    }
  }

  return {
    mode,
    focusId: effectiveFocusId,
    direction,
    pairedWorkflowId,
    activeNodeIds: [...activeNodes].sort(compareStable),
    activeLinkIds: keptLinks.map(l => l.id),
    conditionalLinkIds: conditionalLinkIds.sort(compareStable),
    highlightedLinks,
    reverseWorkflowIds,
    outOfBudgetWorkflowIds,
    displayedLinkCount: keptLinks.length,
    knownLinkCount,
    capped,
    truncatedReason: capped
      ? 'highlight_link_cap'
      : outOfBudgetWorkflowIds.length > 0
        ? 'forward_budget_excluded'
        : null,
    evidenceIds: [...evSet].sort(compareStable),
    unverifiedLinkIds: unverifiedLinkIds.sort(compareStable),
  }
}

export function searchOceanNodes(domainView, query = '', filters = {}) {
  const q = String(query ?? '').trim().toLowerCase()
  const categoryId = filters.categoryId ? String(filters.categoryId) : ''
  const kind = filters.kind ? String(filters.kind) : ''
  const results = []
  for (const node of domainView?.projection?.visibleNodes ?? []) {
    if (categoryId && node.categoryId !== categoryId) continue
    if (kind && node.kind !== kind) continue
    if (q) {
      const hay = `${node.label ?? ''} ${node.id ?? ''} ${node.categoryId ?? ''} ${node.kind ?? ''}`.toLowerCase()
      if (!hay.includes(q)) continue
    }
    results.push(node)
  }
  results.sort((a, b) => compareStable(a.id, b.id))
  return results
}
