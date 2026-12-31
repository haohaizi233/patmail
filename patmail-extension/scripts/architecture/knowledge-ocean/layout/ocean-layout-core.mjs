// Pure, deterministic, browser-safe 3D layout engine for Knowledge Ocean Phase 14.1.
// Zero Node built-ins, DOM globals, timers, or random state.
// World coordinates are aligned with OceanCameraRig (fov=42, pos=[0,4.4,14.5], lookAt=[0,1.35,-8], near=0.2, far=160).

import {
  LAYOUT_ALGORITHM_VERSION,
  LAYOUT_SCHEMA_VERSION,
  canonicalJson,
  compareStable,
  fnv1a32,
  hashUnitInterval,
  sha256HexPure,
} from '../ocean-rules.mjs'
import {
  computeConfigDigestPayload,
  computeGeometryDigestPayload,
  computeLayoutDigestPayload,
  validateBundleStructure,
} from '../../../../src/knowledge-ocean/ocean-bundle-validator.mjs'

export const LAYOUT_CAMERA_PILOT = Object.freeze({
  fovDeg: 42,
  position: Object.freeze([0, 4.4, 14.5]),
  lookAt: Object.freeze([0, 1.35, -8.0]),
  near: 0.2,
  far: 160,
  oceanSurfaceY: -1.35,
  // Identity-scale transform into OceanCameraRig world space (layout coords are directly compatible).
  sceneTransform: Object.freeze({
    translate: Object.freeze([0, 0, 0]),
    scale: 1,
  }),
})

const COORD_PRECISION = 1000
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))

// 16 pre-spaced, non-overlapping 3D category sector centers guaranteed inside OceanCameraRig 16:9 / 16:10 frustum
// and strictly above oceanSurfaceY (-1.35).
const SECTOR_SLOTS = Object.freeze([
  [-8.6, 1.3, -5.2],
  [-4.2, 2.9, -4.8],
  [0.2, 1.5, -5.0],
  [4.5, 3.0, -4.8],
  [8.8, 1.3, -5.4],
  [-9.6, 3.2, -9.8],
  [-5.0, 1.1, -9.2],
  [-0.2, 3.6, -9.6],
  [4.8, 1.1, -9.2],
  [9.6, 3.2, -9.8],
  [-7.8, 4.2, -12.6],
  [-2.8, 2.2, -12.0],
  [2.4, 4.2, -12.2],
  [7.6, 2.2, -12.6],
  [-5.4, 0.8, -6.5],
  [5.4, 0.8, -6.5],
])

export function quantizeCoord(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  const rounded = Math.round(value * COORD_PRECISION) / COORD_PRECISION
  return Object.is(rounded, -0) ? 0 : rounded
}

function quantizeVec3(vec) {
  return [quantizeCoord(vec[0]), quantizeCoord(vec[1]), quantizeCoord(vec[2])]
}

function sub3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
function cross3(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
function norm3(a) {
  const len = Math.hypot(a[0], a[1], a[2])
  return len > 1e-9 ? [a[0] / len, a[1] / len, a[2] / len] : [0, 0, -1]
}

function makeCameraBasis(camera = LAYOUT_CAMERA_PILOT) {
  const pos = camera.position
  const forward = norm3(sub3(camera.lookAt, pos))
  const right = norm3(cross3(forward, [0, 1, 0]))
  const up = cross3(right, forward)
  const tanHalfFov = Math.tan(((camera.fovDeg * Math.PI) / 180) * 0.5)
  return { pos, forward, right, up, tanHalfFov, near: camera.near, far: camera.far }
}

export function projectWorldToScreen(point, width, height, camera = LAYOUT_CAMERA_PILOT) {
  const basis = makeCameraBasis(camera)
  const rel = sub3(point, basis.pos)
  const camZ = dot3(rel, basis.forward)
  const camX = dot3(rel, basis.right)
  const camY = dot3(rel, basis.up)
  const aspect = height > 0 ? width / height : 16 / 9
  if (camZ <= basis.near || camZ >= basis.far) {
    return { x: 0, y: 0, depth: camZ, inFrustum: false }
  }
  const ndcX = camX / (camZ * basis.tanHalfFov * aspect)
  const ndcY = camY / (camZ * basis.tanHalfFov)
  const inFrustum = ndcX >= -1 && ndcX <= 1 && ndcY >= -1 && ndcY <= 1
  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (-ndcY * 0.5 + 0.5) * height,
    depth: camZ,
    inFrustum,
  }
}

function nodeRadiusAndPriority(node) {
  switch (node.kind) {
    case 'workflow':
      return { radius: 0.52, priority: 100 }
    case 'externalPackage':
      return { radius: 0.42, priority: 80 }
    case 'httpOperation':
      return { radius: 0.38, priority: 75 }
    case 'parser':
      return { radius: 0.34, priority: 70 }
    case 'rule':
      return { radius: 0.32, priority: 65 }
    case 'capability':
      return { radius: 0.34, priority: 60 }
    case 'system':
      return { radius: 0.36, priority: 55 }
    case 'metric':
      return { radius: 0.2, priority: 40 }
    case 'module':
      return { radius: 0.24, priority: 35 }
    default:
      return { radius: 0.22, priority: 30 }
  }
}

function assignCategorySectors(categories, seed) {
  const sectors = new Map()
  const usedSlots = new Set()
  const sortedCats = [...categories].sort(compareStable)

  for (const catId of sortedCats) {
    const startIdx = fnv1a32(`${seed}|cat|${catId}`) % SECTOR_SLOTS.length
    let chosen = -1
    let ring = 0
    for (let attempt = 0; attempt < SECTOR_SLOTS.length; attempt += 1) {
      const idx = (startIdx + attempt) % SECTOR_SLOTS.length
      if (!usedSlots.has(idx)) {
        chosen = idx
        usedSlots.add(idx)
        break
      }
    }
    if (chosen < 0) {
      chosen = startIdx
      ring = Math.floor(sortedCats.indexOf(catId) / SECTOR_SLOTS.length) + 1
    }
    const base = SECTOR_SLOTS[chosen]
    const ringShiftZ = -ring * 3.8
    const ringShiftY = ring * 1.15
    sectors.set(catId, {
      id: `cluster:${catId}`,
      categoryId: catId,
      center: quantizeVec3([base[0], Math.max(0.4, base[1] + ringShiftY), base[2] + ringShiftZ]),
    })
  }
  return sectors
}

function anchorSlotPosition(sectorCenter, workflowId, seed, usedPositions, minGap = 1.65) {
  const baseAngle = hashUnitInterval(`${seed}|wf-a|${workflowId}`) * Math.PI * 2
  for (let step = 0; step < 64; step += 1) {
    const r = step === 0 ? 0 : 1.05 + Math.sqrt(step) * 0.92
    const theta = baseAngle + step * GOLDEN_ANGLE
    const x = sectorCenter[0] + Math.cos(theta) * r * 1.18
    const y = Math.max(0.1, sectorCenter[1] + Math.sin(theta * 1.3) * Math.min(0.65, r * 0.22))
    const z = sectorCenter[2] + Math.sin(theta) * r * 0.72
    const cand = [x, y, z]
    if (!usedPositions.some(p => Math.hypot(p[0] - cand[0], p[1] - cand[1], p[2] - cand[2]) < minGap)) {
      return cand
    }
  }
  const fallbackIdx = usedPositions.length
  return [sectorCenter[0] + (fallbackIdx % 6) * minGap, sectorCenter[1] + 0.5, sectorCenter[2] - Math.floor(fallbackIdx / 6) * minGap]
}

function validatePreviousLayoutForIncremental(previousLayout, request) {
  if (!previousLayout || typeof previousLayout !== 'object') {
    return { valid: false, reason: 'previous_layout_missing' }
  }
  const prevManifest = previousLayout.manifest
  const prevPlacements = previousLayout.layout?.placements
  const prevAnchors = previousLayout.layout?.anchors
  if (!prevManifest || !Array.isArray(prevPlacements) || !Array.isArray(prevAnchors)) {
    return { valid: false, reason: 'previous_layout_malformed' }
  }
  if (prevManifest.schemaVersion !== LAYOUT_SCHEMA_VERSION) {
    return { valid: false, reason: `previous_schemaVersion_incompatible:${String(prevManifest.schemaVersion)}` }
  }
  if (prevManifest.algorithmVersion !== LAYOUT_ALGORITHM_VERSION) {
    return { valid: false, reason: `previous_algorithmVersion_incompatible:${String(prevManifest.algorithmVersion)}` }
  }
  if (prevManifest.view !== request.view) {
    return { valid: false, reason: `previous_view_mismatch:${String(prevManifest.view)}` }
  }
  const structCheck = validateBundleStructure(previousLayout)
  if (!structCheck.ok) {
    const firstCode = structCheck.errors[0]?.code ?? 'INVALID_PREVIOUS'
    return { valid: false, reason: `invalid_previous_bundle:${firstCode}` }
  }
  if (prevManifest.seed !== request.seed) {
    return { valid: false, reason: `previous_seed_mismatch:${String(prevManifest.seed)}` }
  }
  if (request.previousLayoutDigest && prevManifest.layoutDigest !== request.previousLayoutDigest) {
    return { valid: false, reason: 'previous_layoutDigest_mismatch' }
  }
  const seen = new Set()
  const placementPosById = new Map()
  for (const p of prevPlacements) {
    if (!p || typeof p.nodeId !== 'string' || !Array.isArray(p.position) || p.position.length !== 3) {
      return { valid: false, reason: 'previous_placement_invalid' }
    }
    if (!p.position.every(v => typeof v === 'number' && Number.isFinite(v) && !Object.is(v, -0))) {
      return { valid: false, reason: 'previous_placement_non_finite' }
    }
    if (seen.has(p.nodeId)) {
      return { valid: false, reason: `previous_duplicate_node:${p.nodeId}` }
    }
    seen.add(p.nodeId)
    placementPosById.set(p.nodeId, p.position)
  }
  for (const a of prevAnchors) {
    if (!a || typeof a.workflowId !== 'string' || !Array.isArray(a.position) || a.position.length !== 3) {
      return { valid: false, reason: 'previous_anchor_invalid' }
    }
    const pPos = placementPosById.get(a.workflowId)
    if (!pPos || pPos[0] !== a.position[0] || pPos[1] !== a.position[1] || pPos[2] !== a.position[2]) {
      return { valid: false, reason: `previous_anchor_placement_mismatch:${a.workflowId}` }
    }
  }
  const expectedGeomDigest = sha256HexPure(
    canonicalJson({
      schemaVersion: prevManifest.schemaVersion,
      algorithmVersion: prevManifest.algorithmVersion,
      view: prevManifest.view,
      seed: prevManifest.seed,
      placements: prevPlacements,
      anchors: prevAnchors,
    }),
  )
  if (prevManifest.geometryDigest !== expectedGeomDigest) {
    return { valid: false, reason: 'previous_geometryDigest_mismatch' }
  }
  const { layoutDigest: prevLayoutDigest, ...prevManifestCore } = prevManifest
  const expectedLayoutDigest = sha256HexPure(
    canonicalJson({ manifestCore: prevManifestCore, placements: prevPlacements, anchors: prevAnchors }),
  )
  if (prevLayoutDigest !== expectedLayoutDigest) {
    return { valid: false, reason: 'previous_layoutDigest_integrity_mismatch' }
  }
  return { valid: true, reason: null }
}

// Bounded spatial-hash-grid relaxation (O(N * localNeighbors * iterations), never O(N^2)).
function relaxPositionsWithSpatialGrid(placements, pinnedIds, { maxIterations = 18, cellSize = 2.0, minPadding = 0.22 } = {}) {
  if (placements.length <= 1) return 0
  const maxNeighborsPerNode = 24
  let iterationsRun = 0

  const cellKey = (cx, cy, cz) => `${cx}|${cy}|${cz}`

  for (let iter = 0; iter < maxIterations; iter += 1) {
    iterationsRun += 1
    const grid = new Map()
    for (let i = 0; i < placements.length; i += 1) {
      const p = placements[i].position
      const cx = Math.floor(p[0] / cellSize)
      const cy = Math.floor(p[1] / cellSize)
      const cz = Math.floor(p[2] / cellSize)
      const k = cellKey(cx, cy, cz)
      let list = grid.get(k)
      if (!list) {
        list = []
        grid.set(k, list)
      }
      list.push(i)
    }

    const deltas = new Float64Array(placements.length * 3)
    let maxMove = 0

    for (let i = 0; i < placements.length; i += 1) {
      if (pinnedIds.has(placements[i].nodeId)) continue
      const pi = placements[i]
      const px = pi.position[0]
      const py = pi.position[1]
      const pz = pi.position[2]
      const cx = Math.floor(px / cellSize)
      const cy = Math.floor(py / cellSize)
      const cz = Math.floor(pz / cellSize)
      let checked = 0

      for (let dx = -1; dx <= 1 && checked < maxNeighborsPerNode; dx += 1) {
        for (let dy = -1; dy <= 1 && checked < maxNeighborsPerNode; dy += 1) {
          for (let dz = -1; dz <= 1 && checked < maxNeighborsPerNode; dz += 1) {
            const bucket = grid.get(cellKey(cx + dx, cy + dy, cz + dz))
            if (!bucket) continue
            for (let b = 0; b < bucket.length && checked < maxNeighborsPerNode; b += 1) {
              const j = bucket[b]
              if (j === i) continue
              checked += 1
              const pj = placements[j]
              let vx = px - pj.position[0]
              let vy = py - pj.position[1]
              let vz = pz - pj.position[2]
              let dist = Math.hypot(vx, vy, vz)
              const minDist = pi.radius + pj.radius + minPadding
              if (dist >= minDist) continue
              if (dist < 1e-6) {
                // Deterministic separation direction derived from stable IDs
                const ang = hashUnitInterval(`${pi.nodeId}|sep|${pj.nodeId}`) * Math.PI * 2
                vx = Math.cos(ang)
                vy = 0.25
                vz = Math.sin(ang)
                dist = Math.hypot(vx, vy, vz)
              }
              const push = (minDist - dist) * (pinnedIds.has(pj.nodeId) ? 0.85 : 0.45)
              deltas[i * 3] += (vx / dist) * push
              deltas[i * 3 + 1] += (vy / dist) * push * 0.45
              deltas[i * 3 + 2] += (vz / dist) * push
            }
          }
        }
      }
    }

    for (let i = 0; i < placements.length; i += 1) {
      if (pinnedIds.has(placements[i].nodeId)) continue
      const mx = Math.max(-0.9, Math.min(0.9, deltas[i * 3]))
      const my = Math.max(-0.45, Math.min(0.45, deltas[i * 3 + 1]))
      const mz = Math.max(-0.9, Math.min(0.9, deltas[i * 3 + 2]))
      const moveLen = Math.hypot(mx, my, mz)
      if (moveLen > 1e-4) {
        placements[i].position[0] += mx
        placements[i].position[1] = Math.max(-0.6, placements[i].position[1] + my)
        placements[i].position[2] += mz
        if (moveLen > maxMove) maxMove = moveLen
      }
    }

    if (maxMove < 0.015) break
  }

  return iterationsRun
}

function computeQualityMetrics(placements, nodeKindMap, projection) {
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  const workflows = []
  for (const p of placements) {
    const [x, y, z] = p.position
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
    if (nodeKindMap.get(p.nodeId) === 'workflow') workflows.push(p)
  }

  if (placements.length === 0) {
    minX = minY = minZ = maxX = maxY = maxZ = 0
  }

  let workflowAnchorOverlapCount = 0
  let minWorkflowDistance = Infinity
  for (let i = 0; i < workflows.length; i += 1) {
    for (let j = i + 1; j < workflows.length; j += 1) {
      const a = workflows[i]
      const b = workflows[j]
      const d = Math.hypot(a.position[0] - b.position[0], a.position[1] - b.position[1], a.position[2] - b.position[2])
      if (d < minWorkflowDistance) minWorkflowDistance = d
      if (d < a.radius + b.radius) workflowAnchorOverlapCount += 1
    }
  }

  // Approximate min distance using spatial grid (fast even for 10,000 nodes)
  let minNodeDistance = Infinity
  let worldOverlapCount = 0
  const cellSize = 2.0
  const grid = new Map()
  for (let i = 0; i < placements.length; i += 1) {
    const p = placements[i].position
    const k = `${Math.floor(p[0] / cellSize)}|${Math.floor(p[1] / cellSize)}|${Math.floor(p[2] / cellSize)}`
    let list = grid.get(k)
    if (!list) {
      list = []
      grid.set(k, list)
    }
    list.push(i)
  }
  for (let i = 0; i < placements.length; i += 1) {
    const a = placements[i]
    const cx = Math.floor(a.position[0] / cellSize)
    const cy = Math.floor(a.position[1] / cellSize)
    const cz = Math.floor(a.position[2] / cellSize)
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const bucket = grid.get(`${cx + dx}|${cy + dy}|${cz + dz}`)
          if (!bucket) continue
          for (const j of bucket) {
            if (j <= i) continue
            const b = placements[j]
            const d = Math.hypot(
              a.position[0] - b.position[0],
              a.position[1] - b.position[1],
              a.position[2] - b.position[2],
            )
            if (d < minNodeDistance) minNodeDistance = d
            if (d < a.radius + b.radius) worldOverlapCount += 1
          }
        }
      }
    }
  }

  const anchorsVisibleCount = workflows.filter(w => projectWorldToScreen(w.position, 1920, 1080).inFrustum).length
  const anchorsBelowOceanCount = workflows.filter(w => w.position[1] <= LAYOUT_CAMERA_PILOT.oceanSurfaceY).length

  const estimateLabelOcclusion = (width, height) => {
    const boxes = []
    let occluded = 0
    let visible = 0
    const sorted = [...workflows].sort((a, b) => compareStable(a.nodeId, b.nodeId))
    for (const w of sorted) {
      const sp = projectWorldToScreen(w.position, width, height)
      if (!sp.inFrustum) continue
      visible += 1
      const box = { x1: sp.x - 56, y1: sp.y - 12, x2: sp.x + 56, y2: sp.y + 12 }
      const overlaps = boxes.some(b => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2))
      if (overlaps) occluded += 1
      boxes.push(box)
    }
    return {
      width,
      height,
      visibleAnchorCount: visible,
      occludedAnchorCount: occluded,
      occlusionRate: visible > 0 ? quantizeCoord(occluded / visible) : 0,
    }
  }

  const clusterCounts = {}
  for (const p of placements) {
    clusterCounts[p.clusterId] = (clusterCounts[p.clusterId] ?? 0) + 1
  }

  const diagonal = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ)
  return {
    bounds: {
      min: quantizeVec3([minX, minY, minZ]),
      max: quantizeVec3([maxX, maxY, maxZ]),
      diagonal: quantizeCoord(diagonal),
    },
    workflowAnchorOverlapCount,
    minWorkflowDistance: Number.isFinite(minWorkflowDistance) ? quantizeCoord(minWorkflowDistance) : 0,
    worldOverlapCount,
    minNodeDistance: Number.isFinite(minNodeDistance) ? quantizeCoord(minNodeDistance) : 0,
    clusterCounts,
    cameraPilot: {
      anchorsTotal: workflows.length,
      anchorsVisibleCount,
      anchorsBelowOceanCount,
      viewport1366x768: estimateLabelOcclusion(1366, 768),
      viewport1920x1080: estimateLabelOcclusion(1920, 1080),
    },
    focusPathVisibleRatio:
      projection.stats.focusPairs > 0
        ? quantizeCoord(
            projection.workflowSummaries.reduce((s, w) => s + w.validPathTargets, 0) / projection.stats.focusPairs,
          )
        : 1,
  }
}

export function computeLayout(projection, request = {}, previousLayout = undefined) {
  const view = request.view === 'engineering' ? 'engineering' : projection.config?.view ?? 'business'
  const seed = typeof request.seed === 'string' && request.seed.trim() ? request.seed.trim() : 'patmail-v1'
  const requestedMode = request.mode === 'incremental' ? 'incremental' : 'canonical'

  let mode = requestedMode
  let fallbackApplied = false
  let fallbackReason = null
  const prevMap = new Map()

  if (requestedMode === 'incremental') {
    const prevCheck = validatePreviousLayoutForIncremental(previousLayout, {
      view,
      seed,
      previousLayoutDigest: request.previousLayoutDigest,
    })
    if (!prevCheck.valid) {
      fallbackApplied = true
      fallbackReason = prevCheck.reason
      mode = 'canonical'
    } else {
      for (const p of previousLayout.layout.placements) {
        prevMap.set(p.nodeId, p)
      }
    }
  }

  const nodes = [...projection.visibleNodes].sort((a, b) => compareStable(a.id, b.id))
  const nodeKindMap = new Map(nodes.map(n => [n.id, n.kind]))
  const categories = [...projection.categories].sort(compareStable)
  const sectors = assignCategorySectors(categories, seed)

  const anchorPositions = new Map()
  const usedBySector = new Map()
  const placementById = new Map()
  const pinnedIds = new Set()

  // 1) Workflow anchors (2-pass: first inherit all existing anchors so newly added workflows NEVER collide with them)
  const workflows = nodes.filter(n => n.kind === 'workflow')
  const allUsedAnchors = []
  const unplacedWorkflows = []
  for (const wf of workflows) {
    const catId = wf.categoryId || 'uncategorized'
    const sector = sectors.get(catId) ?? { id: `cluster:${catId}`, categoryId: catId, center: [0, 2.2, -6] }
    const meta = nodeRadiusAndPriority(wf)
    const prev = prevMap.get(wf.id)
    if (mode === 'incremental' && prev && prev.clusterId === sector.id) {
      const pos = [...prev.position]
      allUsedAnchors.push(pos)
      let used = usedBySector.get(sector.id)
      if (!used) {
        used = []
        usedBySector.set(sector.id, used)
      }
      used.push(pos)
      anchorPositions.set(wf.id, pos)
      pinnedIds.add(wf.id)
      placementById.set(wf.id, {
        nodeId: wf.id,
        clusterId: sector.id,
        position: pos,
        radius: meta.radius,
        priority: meta.priority,
        pinned: true,
      })
    } else {
      unplacedWorkflows.push({ wf, sector, meta })
    }
  }
  for (const { wf, sector, meta } of unplacedWorkflows) {
    let used = usedBySector.get(sector.id)
    if (!used) {
      used = []
      usedBySector.set(sector.id, used)
    }
    const pos = anchorSlotPosition(sector.center, wf.id, seed, allUsedAnchors)
    allUsedAnchors.push(pos)
    used.push(pos)
    anchorPositions.set(wf.id, pos)
    pinnedIds.add(wf.id)
    placementById.set(wf.id, {
      nodeId: wf.id,
      clusterId: sector.id,
      position: pos,
      radius: meta.radius,
      priority: meta.priority,
      pinned: true,
    })
  }

  // 2) Metrics orbiting their owning workflow
  const metricIndexByWf = new Map()
  for (const node of nodes) {
    if (node.kind !== 'metric') continue
    const meta = nodeRadiusAndPriority(node)
    const ownerId = node.workflowId ? `workflow:${node.workflowId}` : ''
    const prev = prevMap.get(node.id)
    const idx = metricIndexByWf.get(ownerId) ?? 0
    metricIndexByWf.set(ownerId, idx + 1)

    let pos
    let clusterId = 'cluster:metrics'
    if (mode === 'incremental' && prev) {
      pos = [...prev.position]
      clusterId = prev.clusterId
      pinnedIds.add(node.id)
    } else if (anchorPositions.has(ownerId)) {
      const a = anchorPositions.get(ownerId)
      const angle = hashUnitInterval(`${seed}|metric|${node.id}`) * Math.PI * 2 + idx * 1.15
      pos = [a[0] + Math.cos(angle) * 0.85, a[1] + 0.72 + idx * 0.14, a[2] + Math.sin(angle) * 0.55]
      clusterId = placementById.get(ownerId)?.clusterId ?? 'cluster:metrics'
    } else {
      pos = [-12.5, 0.8 + idx * 0.45, -13.0]
    }
    placementById.set(node.id, {
      nodeId: node.id,
      clusterId,
      position: pos,
      radius: meta.radius,
      priority: meta.priority,
      pinned: pinnedIds.has(node.id),
    })
  }

  // 3) Business assets, infrastructure hubs, unbound capabilities, and islands
  let hubIdx = 0
  let harborIdx = 0
  let islandIdx = 0
  for (const node of nodes) {
    if (placementById.has(node.id)) continue
    const meta = nodeRadiusAndPriority(node)
    const asset = projection.assetIndex[node.id]
    const prev = prevMap.get(node.id)

    if (mode === 'incremental' && prev) {
      placementById.set(node.id, {
        nodeId: node.id,
        clusterId: prev.clusterId,
        position: [...prev.position],
        radius: meta.radius,
        priority: meta.priority,
        pinned: true,
      })
      pinnedIds.add(node.id)
      continue
    }

    let pos
    let clusterId
    const revWfs = asset?.reverseWorkflowIds ?? []
    const anchoredWfs = revWfs.filter(id => anchorPositions.has(id))

    if (asset?.isInfrastructureHub) {
      // Dedicated lower-rear shelf so Vue/sql.js never pull the ocean into one ball
      clusterId = 'cluster:infra-hub'
      const hAngle = hashUnitInterval(`${seed}|hub|${node.id}`) * Math.PI * 2
      const col = hubIdx % 6
      const row = Math.floor(hubIdx / 6)
      hubIdx += 1
      pos = [-5.0 + col * 2.1 + Math.cos(hAngle) * 0.15, 0.35 + row * 0.7, -14.2 - row * 1.4]
    } else if (asset?.unbound || node.kind === 'capability') {
      clusterId = 'cluster:unbound-capabilities'
      const col = harborIdx % 4
      const row = Math.floor(harborIdx / 4)
      harborIdx += 1
      pos = [-12.2 + col * 1.35, 3.8 + row * 0.85, -14.8]
    } else if (anchoredWfs.length === 1) {
      const a = anchorPositions.get(anchoredWfs[0])
      const wfCluster = placementById.get(anchoredWfs[0])?.clusterId ?? 'cluster:dedicated'
      clusterId = wfCluster
      const ang = hashUnitInterval(`${seed}|asset|${node.id}`) * Math.PI * 2
      const r = 1.15 + hashUnitInterval(`${seed}|rad|${node.id}`) * 0.85
      pos = [
        a[0] + Math.cos(ang) * r,
        Math.max(-0.2, a[1] - 0.55 + (hashUnitInterval(`${seed}|y|${node.id}`) - 0.5) * 0.9),
        a[2] - 1.35 + Math.sin(ang) * r * 0.65,
      ]
    } else if (anchoredWfs.length >= 2) {
      clusterId = 'cluster:shared-assets'
      let sx = 0
      let sy = 0
      let sz = 0
      for (const wfId of anchoredWfs) {
        const a = anchorPositions.get(wfId)
        sx += a[0]
        sy += a[1]
        sz += a[2]
      }
      const n = anchoredWfs.length
      const jx = (hashUnitInterval(`${seed}|jx|${node.id}`) - 0.5) * 1.1
      const jy = (hashUnitInterval(`${seed}|jy|${node.id}`) - 0.5) * 0.6
      const jz = (hashUnitInterval(`${seed}|jz|${node.id}`) - 0.5) * 0.8
      pos = [sx / n + jx, Math.max(0.2, sy / n + 0.35 + jy), sz / n - 1.8 + jz]
    } else {
      clusterId = 'cluster:isolated'
      const col = islandIdx % 5
      const row = Math.floor(islandIdx / 5)
      islandIdx += 1
      pos = [8.5 + col * 1.4, 0.6 + row * 0.75, -14.8 - Math.floor(row / 3) * 1.4]
    }

    placementById.set(node.id, {
      nodeId: node.id,
      clusterId,
      position: pos,
      radius: meta.radius,
      priority: meta.priority,
      pinned: false,
    })
  }

  const placements = [...placementById.values()].sort((a, b) => compareStable(a.nodeId, b.nodeId))
  const relaxationIterations = relaxPositionsWithSpatialGrid(placements, pinnedIds, {
    maxIterations: placements.length > 2000 ? 6 : 18,
    cellSize: 2.0,
    minPadding: 0.22,
  })

  const finalPlacements = placements.map(p => ({
    nodeId: p.nodeId,
    clusterId: p.clusterId,
    position: quantizeVec3(p.position),
    radius: quantizeCoord(p.radius),
    priority: p.priority,
  }))

  const anchors = workflows
    .map(wf => ({
      workflowId: wf.id,
      clusterId: placementById.get(wf.id)?.clusterId ?? 'cluster:uncategorized',
      position: quantizeVec3(placementById.get(wf.id)?.position ?? [0, 0, 0]),
    }))
    .sort((a, b) => compareStable(a.workflowId, b.workflowId))

  const qualityMetrics = computeQualityMetrics(finalPlacements, nodeKindMap, projection)

  const clusters = [...sectors.values()]
    .map(s => ({
      id: s.id,
      categoryId: s.categoryId,
      center: s.center,
      nodeCount: qualityMetrics.clusterCounts[s.id] ?? 0,
    }))
    .sort((a, b) => compareStable(a.id, b.id))

  const coordinateFrame = {
    handedness: 'right-handed',
    upAxis: '+Y',
    forwardAxis: '-Z',
    precisionDecimals: 3,
    oceanSurfaceY: LAYOUT_CAMERA_PILOT.oceanSurfaceY,
  }

  const layoutObj = {
    schemaVersion: LAYOUT_SCHEMA_VERSION,
    algorithmVersion: LAYOUT_ALGORITHM_VERSION,
    cameraPilot: LAYOUT_CAMERA_PILOT,
    clusters,
    anchors,
    placements: finalPlacements,
    qualityMetrics,
  }

  const manifestBase = {
    schemaVersion: LAYOUT_SCHEMA_VERSION,
    algorithmVersion: LAYOUT_ALGORITHM_VERSION,
    view,
    seed,
    coordinateFrame,
  }

  const geometryDigest = sha256HexPure(canonicalJson(computeGeometryDigestPayload(manifestBase, layoutObj)))
  const configDigest = sha256HexPure(canonicalJson(computeConfigDigestPayload(view, seed, projection.config)))

  const manifestCore = {
    schemaVersion: LAYOUT_SCHEMA_VERSION,
    algorithmVersion: LAYOUT_ALGORITHM_VERSION,
    sourceCommit: projection.sourceCommit,
    sourceDigest: projection.sourceDigest,
    projectionDigest: projection.projectionDigest,
    configDigest,
    geometryDigest,
    view,
    seed,
    mode,
    requestedMode,
    fallbackApplied,
    fallbackReason,
    previousLayoutDigest: request.previousLayoutDigest ?? null,
    coordinateFrame,
    counts: {
      placements: finalPlacements.length,
      anchors: anchors.length,
      clusters: clusters.length,
      displayLinks: projection.stats.displayLinkCount,
      unverifiedLinks: projection.stats.unverifiedLinkCount,
      membershipLinks: Array.isArray(projection.membershipLinks) ? projection.membershipLinks.length : 0,
      proofStore: Object.keys(projection.proofStore ?? {}).length,
      evidenceRefs: Object.keys(projection.evidenceRefs ?? {}).length,
      outOfBudgetPaths: Object.keys(projection.outOfBudgetPaths ?? {}).length,
      workflowSummaries: Array.isArray(projection.workflowSummaries) ? projection.workflowSummaries.length : 0,
    },
    relaxationIterations,
  }
  const layoutDigest = sha256HexPure(canonicalJson(computeLayoutDigestPayload(manifestCore, layoutObj)))
  const contentId = `v2-${layoutDigest.slice(0, 24)}`

  return {
    manifest: {
      ...manifestCore,
      contentId,
      layoutDigest,
    },
    projection,
    layout: layoutObj,
  }
}
