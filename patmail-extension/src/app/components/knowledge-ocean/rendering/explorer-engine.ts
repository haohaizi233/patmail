// Three.js 3D Knowledge Ocean Explorer Engine (Phase 14.2 B2).
// Maximizes reuse of existing src/app/components/workflow-ocean/rendering/* assets:
// OceanResourceManager, OceanRenderScheduler, OceanAdaptiveQuality, OceanRendererStateMachine,
// createOceanSurface, createKnowledgePlanet, createOceanParticles, createOceanLighting,
// buildOceanCrystalModel.

import {
  BoxGeometry,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  DynamicDrawUsage,
  Float32BufferAttribute,
  FogExp2,
  Group,
  IcosahedronGeometry,
  InstancedMesh,
  Line,
  LineBasicMaterial,
  LineDashedMaterial,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Object3D,
  OctahedronGeometry,
  PerspectiveCamera,
  Points,
  PointsMaterial,
  QuadraticBezierCurve3,
  Raycaster,
  RingGeometry,
  Scene,
  SphereGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three'
import { OceanCameraRig } from '../../workflow-ocean/rendering/camera'
import { createOceanSurface } from '../../workflow-ocean/rendering/ocean-surface'
import { createKnowledgePlanet } from '../../workflow-ocean/rendering/knowledge-planet'
import { createOceanParticles } from '../../workflow-ocean/rendering/particles'
import { createOceanLighting } from '../../workflow-ocean/rendering/lighting'
import { buildOceanCrystalModel } from '../../workflow-ocean/rendering/model-registry'
import { OceanResourceManager } from '../../workflow-ocean/rendering/resource-manager'
import type { WorkflowOceanIconId } from '../../workflow-ocean/workflow-ocean.types'
import { defaultWorkflowCatalog } from '../../../../workflow/catalog'
import { WORKFLOW_CATEGORIES } from '../../../../workflow/registry/metadata'
import { buildWorkflowRegistry } from '../../../../workflow/registry/registry'
import {
  OceanRenderScheduler,
  QUALITY_PROFILES,
  type OceanQuality,
} from '../../workflow-ocean/rendering/render-scheduler'
import { OceanAdaptiveQuality } from '../../workflow-ocean/rendering/adaptive-quality'
import { OceanRendererStateMachine } from '../../workflow-ocean/rendering/renderer-state'
import type {
  OceanDomainView,
  OceanHighlightState,
  OceanVisibleNode,
} from '../../../../knowledge-ocean/ocean-domain-view.mjs'
import type { OceanCameraState } from '../../../../knowledge-ocean/ocean-interaction-controller.mjs'
import type { CompositionVisualOverlay } from '../../../../knowledge-ocean/composition/types'
import {
  placeCompositionStepMarkers,
  placeScreenLabels,
  type CompositionMarkerCandidate,
  type LabelCandidate,
  type LabelPlacementResult,
  type PlacedCompositionMarker,
} from './label-placer'

export interface CompositionScreenLink {
  id: string
  fromStepId: string
  toStepId: string
  x1: number
  y1: number
  cx: number
  cy: number
  x2: number
  y2: number
  color: string
  dashed: boolean
  isPreview: boolean
  isHighlighted: boolean
  label: string
}

export interface CompositionScreenBrokenLink {
  id: string
  toStepId: string
  x: number
  y: number
  label: string
}

export interface CompositionScreenProjection {
  markers: PlacedCompositionMarker[]
  links: CompositionScreenLink[]
  brokenLinks: CompositionScreenBrokenLink[]
}

export interface ExplorerEngineCallbacks {
  onStateChange?(state: string, reason: string | null): void
  onLabelsUpdated?(result: LabelPlacementResult): void
  onCompositionProjectionUpdated?(proj: CompositionScreenProjection): void
}

export interface PickResult {
  primaryNodeId: string | null
  candidates: Array<{ nodeId: string; distance: number }>
}

export interface ExplorerEngineMetrics {
  rendererState: string
  quality: OceanQuality
  drawCalls: number
  triangles: number
  fps: number
  p95FrameMs: number
  trackedResources: number
  renderedFrames: number
  rafCallbacks: number
}

export interface ReplayVisualOverlay {
  active: boolean
  currentNodeId: string | null
  observedNodeIds: readonly string[]
  observedLinkIds: readonly string[]
  failedNodeIds: readonly string[]
  recoveredNodeIds: readonly string[]
  unknownNodeIds: readonly string[]
}

const ASSET_KIND_COLOR: Record<string, number> = {
  parser: 0x2dd4bf,
  rule: 0xf59e0b,
  externalPackage: 0xf472b6,
  httpOperation: 0x38bdf8,
  capability: 0x34d399,
  metric: 0xfbbf24,
  system: 0x94a3b8,
  module: 0x64748b,
}

function createAssetGeometry(kind: string): BufferGeometry {
  switch (kind) {
    case 'parser':
      return new OctahedronGeometry(1, 0)
    case 'rule':
      return new BoxGeometry(1.35, 1.35, 1.35)
    case 'externalPackage':
      return new IcosahedronGeometry(1, 0)
    case 'httpOperation':
      return new ConeGeometry(0.95, 1.8, 6)
    case 'capability':
      return new CylinderGeometry(0.8, 0.95, 1.2, 6)
    case 'metric':
      return new SphereGeometry(0.85, 10, 8)
    default:
      return new SphereGeometry(0.75, 8, 6)
  }
}

export class KnowledgeOceanExplorerEngine {
  private readonly resources = new OceanResourceManager()
  private readonly beamResources = new OceanResourceManager()
  private readonly compositionResources = new OceanResourceManager()
  private readonly stateMachine = new OceanRendererStateMachine(2)
  private readonly adaptive = new OceanAdaptiveQuality('balanced')
  private readonly raycaster = new Raycaster()
  private readonly pointerNdc = new Vector2()

  private renderer: WebGLRenderer | null = null
  private scene: Scene | null = null
  private cameraRig: OceanCameraRig | null = null
  private camera: PerspectiveCamera | null = null
  private scheduler: OceanRenderScheduler | null = null
  private readonly workflowIconById = new Map<string, WorkflowOceanIconId>()
  private readonly categoryNameById = new Map<string, string>()
  private domainView: OceanDomainView | null = null
  private highlight: OceanHighlightState | null = null
  private reducedMotion = false
  private includeUnverified = false
  private searchMatchIds = new Set<string>()
  private runtimeOverlay: ReplayVisualOverlay | null = null
  private compositionOverlay: CompositionVisualOverlay | null = null
  private cameraState: OceanCameraState = { yaw: 0, pitch: 0, zoom: 1, panX: 0, panY: 0 }

  private worldGroup: Group | null = null
  private sectorGroup: Group | null = null
  private workflowGroup: Group | null = null
  private assetGroup: Group | null = null
  private beamGroup: Group | null = null
  private compositionGroup: Group | null = null
  private pulsePoints: Points | null = null
  private pulsePositions: Float32Array | null = null
  private pulseCurves: Array<{ curve: QuadraticBezierCurve3; speed: number; phase: number }> = []

  private workflowMeshes = new Map<string, Group>()
  private assetInstancedMeshes: Array<{ mesh: InstancedMesh; nodeIds: string[]; kind: string }> = []
  private nodeToPickTarget = new Map<string, { position: Vector3; kind: string }>()
  private pickableObjects: Object3D[] = []

  // Reusable persistent beam materials (avoid recreating/disposing materials per scrub frame).
  private reusableBeamMats: {
    confirmFocused: LineBasicMaterial
    confirmIdle: LineBasicMaterial
    observed: LineBasicMaterial
    failed: LineBasicMaterial
    unknown: LineDashedMaterial
    condFocused: LineDashedMaterial
    condIdle: LineDashedMaterial
    metricFocused: LineDashedMaterial
    metricIdle: LineDashedMaterial
    membershipFocused: LineBasicMaterial
    membershipIdle: LineBasicMaterial
    unverified: LineDashedMaterial
    pulse: PointsMaterial
  } | null = null

  private oceanSurfaceHandle: ReturnType<typeof createOceanSurface> | null = null
  private planetHandle: ReturnType<typeof createKnowledgePlanet> | null = null
  private particlesHandle: ReturnType<typeof createOceanParticles> | null = null

  private width = 1280
  private height = 720
  private lastLabelUpdateAt = 0
  private paused = false
  private disposed = false
  private boundContextLost: ((ev: Event) => void) | null = null
  private boundContextRestored: (() => void) | null = null

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly callbacks: ExplorerEngineCallbacks = {},
  ) {
    try {
      const reg = buildWorkflowRegistry(defaultWorkflowCatalog().workflows)
      for (const wf of reg.workflows) {
        this.workflowIconById.set(`workflow:${wf.metadata.id}`, wf.metadata.icon)
      }
    } catch {
      // Dynamic fallback: unknown workflows use 'custom-crystal'
    }
    for (const cat of WORKFLOW_CATEGORIES) {
      this.categoryNameById.set(cat.id, cat.name)
    }
  }

  init(domainView: OceanDomainView, preferredQuality: OceanQuality = 'balanced'): boolean {
    this.domainView = domainView
    this.adaptive.setPreferred(preferredQuality)
    this.stateMachine.transition('initializing')
    this.callbacks.onStateChange?.(this.stateMachine.state, null)

    try {
      this.renderer = new WebGLRenderer({
        canvas: this.canvas,
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
      })
    } catch (err) {
      this.stateMachine.transition('fallback', err instanceof Error ? err.message : 'webgl-init-failed')
      this.callbacks.onStateChange?.('fallback', this.stateMachine.fallbackReason)
      return false
    }

    this.boundContextLost = (ev: Event) => {
      ev.preventDefault()
      this.scheduler?.stop()
      this.stateMachine.transition('context-lost', 'webgl-context-lost')
      this.callbacks.onStateChange?.('context-lost', 'webgl-context-lost')
    }
    this.boundContextRestored = () => {
      if (this.disposed) return
      if (this.stateMachine.canAttemptRecovery()) {
        this.stateMachine.transition('recovering')
        this.callbacks.onStateChange?.('recovering', null)
        this.rebuildScene()
        this.stateMachine.transition('ready')
        this.callbacks.onStateChange?.('ready', null)
        if (!this.paused) this.scheduler?.start()
      }
    }
    this.canvas.addEventListener('webglcontextlost', this.boundContextLost)
    this.canvas.addEventListener('webglcontextrestored', this.boundContextRestored)

    this.scene = new Scene()
    this.scene.background = new Color(0x0a1428)
    this.scene.fog = new FogExp2(0x0b1630, 0.017)

    const pilot = domainView.layout.cameraPilot
    this.cameraRig = new OceanCameraRig(this.width / Math.max(1, this.height))
    this.camera = this.cameraRig.camera
    this.camera.fov = pilot.fovDeg
    this.camera.near = pilot.near
    this.camera.far = pilot.far
    this.camera.updateProjectionMatrix()
    this.scene.add(createOceanLighting())

    const effective = this.getEffectiveNonStaticQuality()
    const profile = QUALITY_PROFILES[effective]
    this.oceanSurfaceHandle = createOceanSurface(this.resources, profile.oceanSegments, profile.detailLevel)
    this.oceanSurfaceHandle.mesh.position.y = pilot.oceanSurfaceY
    this.scene.add(this.oceanSurfaceHandle.mesh)

    this.planetHandle = createKnowledgePlanet(this.resources)
    this.planetHandle.group.position.set(15.5, 6.2, -26)
    this.planetHandle.group.scale.setScalar(0.95)
    this.scene.add(this.planetHandle.group)

    this.particlesHandle = createOceanParticles(this.resources, profile.particleCount)
    this.scene.add(this.particlesHandle.points)

    this.worldGroup = new Group()
    this.sectorGroup = new Group()
    this.workflowGroup = new Group()
    this.assetGroup = new Group()
    this.beamGroup = new Group()
    this.compositionGroup = new Group()
    this.worldGroup.add(this.sectorGroup, this.workflowGroup, this.assetGroup, this.beamGroup, this.compositionGroup)
    this.scene.add(this.worldGroup)

    this.reusableBeamMats = {
      confirmFocused: this.resources.track(new LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.88 })),
      confirmIdle: this.resources.track(new LineBasicMaterial({ color: 0x3b82f6, transparent: true, opacity: 0.14 })),
      observed: this.resources.track(new LineBasicMaterial({ color: 0x34d399, transparent: true, opacity: 0.92 })),
      failed: this.resources.track(new LineBasicMaterial({ color: 0xf87171, transparent: true, opacity: 0.95 })),
      unknown: this.resources.track(new LineDashedMaterial({ color: 0xfbbf24, dashSize: 0.2, gapSize: 0.18, transparent: true, opacity: 0.85 })),
      condFocused: this.resources.track(new LineDashedMaterial({ color: 0xf59e0b, dashSize: 0.32, gapSize: 0.18, transparent: true, opacity: 0.95 })),
      condIdle: this.resources.track(new LineDashedMaterial({ color: 0xf59e0b, dashSize: 0.32, gapSize: 0.18, transparent: true, opacity: 0.22 })),
      metricFocused: this.resources.track(new LineDashedMaterial({ color: 0xfbbf24, dashSize: 0.14, gapSize: 0.16, transparent: true, opacity: 0.82 })),
      metricIdle: this.resources.track(new LineDashedMaterial({ color: 0xfbbf24, dashSize: 0.14, gapSize: 0.16, transparent: true, opacity: 0.12 })),
      membershipFocused: this.resources.track(new LineBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.24 })),
      membershipIdle: this.resources.track(new LineBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.1 })),
      unverified: this.resources.track(new LineDashedMaterial({ color: 0xe879f9, dashSize: 0.22, gapSize: 0.22, transparent: true, opacity: 0.55 })),
      pulse: this.resources.track(new PointsMaterial({ color: 0xe0f2fe, size: 0.26, transparent: true, opacity: 0.95, depthWrite: false })),
    }

    this.rebuildDomainLayers()
    this.applyCameraState()
    this.applyQuality(effective)

    this.scheduler = new OceanRenderScheduler(
      (dt, elapsed) => this.renderFrame(dt, elapsed),
      () => true,
      (cpuMs, nowMs) => {
        const next = this.adaptive.recordCpuCost(cpuMs, nowMs)
        if (next.changed && next.effective !== 'static') {
          this.applyQuality(next.effective)
        }
      },
    )
    this.scheduler.setQuality(effective)
    this.resize(this.width, this.height)
    this.stateMachine.transition('first-frame-pending')
    this.scheduler.renderSingleFrame()
    this.stateMachine.transition('ready')
    this.callbacks.onStateChange?.('ready', null)
    if (!this.paused) this.scheduler.start()
    return true
  }

  private getEffectiveNonStaticQuality(): Exclude<OceanQuality, 'static'> {
    const q = this.adaptive.getEffective()
    return q === 'static' ? 'eco' : q
  }

  setDomainView(domainView: OceanDomainView): void {
    this.domainView = domainView
    this.rebuildDomainLayers()
    this.applyCameraState()
    this.scheduler?.invalidate('scene')
    this.updateLabels(true)
  }

  setHighlight(highlight: OceanHighlightState, searchMatchIds: readonly string[] = [], includeUnverified = false): void {
    this.highlight = highlight
    this.searchMatchIds = new Set(searchMatchIds)
    this.includeUnverified = includeUnverified
    this.rebuildBeams()
    this.applyNodeEmphasis()
    this.scheduler?.invalidate('scene')
    this.updateLabels(true)
  }

  setRuntimeOverlay(overlay: ReplayVisualOverlay | null): void {
    this.runtimeOverlay = overlay && overlay.active ? overlay : null
    this.rebuildBeams()
    this.applyNodeEmphasis()
    this.scheduler?.invalidate('scene')
    this.updateLabels(true)
  }

  setCompositionOverlay(overlay: CompositionVisualOverlay | null): void {
    this.compositionOverlay = overlay && overlay.active ? overlay : null
    this.rebuildCompositionOverlay()
    this.applyNodeEmphasis()
    this.scheduler?.invalidate('scene')
    this.updateLabels(true)
  }

  private rebuildCompositionOverlay(): void {
    if (!this.compositionGroup) return
    this.clearGroup(this.compositionGroup)
    this.compositionResources.disposeAll()
    const ov = this.compositionOverlay
    if (!ov || !ov.active) return

    const ringGeo = this.compositionResources.track(new RingGeometry(0.45, 0.62, 24))
    ringGeo.rotateX(-Math.PI / 2)
    for (const s of ov.steps) {
      if (!s.worldPosition) continue
      const colorHex =
        s.status === 'error' || s.status === 'blocked'
          ? 0xf87171
          : s.status === 'review'
            ? 0xfbbf24
            : s.isHeld || s.isSelected
              ? 0x38bdf8
              : 0x34d399
      const mat = this.compositionResources.track(
        new MeshBasicMaterial({
          color: colorHex,
          transparent: true,
          opacity: s.isHighlighted ? 0.92 : 0.25,
          side: DoubleSide,
          depthWrite: false,
        }),
      )
      const mesh = new Mesh(ringGeo, mat)
      mesh.position.set(s.worldPosition[0], s.worldPosition[1] + 0.12, s.worldPosition[2])
      this.compositionGroup.add(mesh)
    }

    const drawLink = (
      from: [number, number, number] | null,
      to: [number, number, number] | null,
      colorHex: number,
      dashed: boolean,
      opacity: number,
    ): void => {
      if (!from || !to) return
      const src = new Vector3(from[0], from[1], from[2])
      const dst = new Vector3(to[0], to[1], to[2])
      const mid = new Vector3().addVectors(src, dst).multiplyScalar(0.5)
      mid.y += Math.max(0.8, src.distanceTo(dst) * 0.18)
      const curve = new QuadraticBezierCurve3(src, mid, dst)
      const geo = this.compositionResources.track(new BufferGeometry().setFromPoints(curve.getPoints(20)))
      const mat = dashed
        ? this.compositionResources.track(
            new LineDashedMaterial({ color: colorHex, dashSize: 0.26, gapSize: 0.2, transparent: true, opacity }),
          )
        : this.compositionResources.track(new LineBasicMaterial({ color: colorHex, transparent: true, opacity }))
      const line = new Line(geo, mat)
      if (dashed) line.computeLineDistances()
      this.compositionGroup?.add(line)
    }

    for (const l of ov.links) {
      const col = l.compatibility === 'mismatch' ? 0xf87171 : l.review === 'needs_review' ? 0xfbbf24 : 0x34d399
      const dashed = l.compatibility !== 'match' || l.review === 'needs_review'
      drawLink(l.fromPosition, l.toPosition, col, dashed, l.isHighlighted ? 0.92 : 0.2)
    }
    if (ov.previewLink) {
      const pl = ov.previewLink
      const col = pl.compatibility === 'mismatch' ? 0xf87171 : 0x7dd3fc
      drawLink(pl.fromPosition, pl.toPosition, col, true, 0.85)
    }
  }

  setCameraState(camState: OceanCameraState): void {
    this.cameraState = { ...camState }
    this.applyCameraState()
    this.scheduler?.notifyPointerActivity()
    this.updateLabels(false)
  }

  setQuality(quality: OceanQuality): void {
    this.adaptive.setPreferred(quality)
    this.applyQuality(this.getEffectiveNonStaticQuality())
    this.scheduler?.invalidate('quality')
  }

  setReducedMotion(flag: boolean): void {
    this.reducedMotion = flag
    if (this.pulsePoints) {
      this.pulsePoints.visible = !flag && this.getEffectiveNonStaticQuality() !== 'eco' && this.pulseCurves.length > 0
    }
    this.scheduler?.invalidate('scene')
  }

  resize(width: number, height: number): void {
    this.width = Math.max(120, Math.floor(width))
    this.height = Math.max(120, Math.floor(height))
    if (!this.renderer || !this.camera) return
    const profile = QUALITY_PROFILES[this.getEffectiveNonStaticQuality()]
    const dpr = Math.min(profile.dprCap, globalThis.devicePixelRatio || 1)
    this.renderer.setPixelRatio(dpr)
    this.renderer.setSize(this.width, this.height, false)
    if (this.cameraRig) {
      this.cameraRig.resize(this.width, this.height)
    } else {
      this.camera.aspect = this.width / Math.max(1, this.height)
      this.camera.updateProjectionMatrix()
    }
    if (this.stateMachine.state === 'ready' && !this.paused && this.scheduler) {
      this.scheduler.renderSingleFrame()
    } else {
      this.scheduler?.invalidate('resize')
    }
    this.updateLabels(true)
  }

  computeFocusCameraPatch(nodeId: string): Partial<OceanCameraState> | null {
    if (!this.domainView) return null
    const p = this.domainView.placementById.get(nodeId)
    if (!p) return null
    const look = this.domainView.layout.cameraPilot.lookAt
    return {
      panX: Math.max(-30, Math.min(30, p.position[0] - look[0])),
      panY: Math.max(-20, Math.min(20, p.position[1] - look[1])),
      zoom: 1.55,
    }
  }

  computeClusterCameraPatch(categoryId: string): Partial<OceanCameraState> | null {
    if (!this.domainView) return null
    const cluster = this.domainView.layout.clusters.find(c => c.categoryId === categoryId)
    if (!cluster) return null
    const look = this.domainView.layout.cameraPilot.lookAt
    return {
      panX: Math.max(-30, Math.min(30, cluster.center[0] - look[0])),
      panY: Math.max(-20, Math.min(20, cluster.center[1] - look[1])),
      zoom: 1.28,
    }
  }

  pause(): void {
    this.paused = true
    this.scheduler?.stop()
    if (this.stateMachine.state === 'ready') {
      this.stateMachine.transition('paused')
    }
  }

  resume(): void {
    if (this.disposed) return
    this.paused = false
    if (this.stateMachine.state === 'paused') {
      this.stateMachine.transition('ready')
    }
    this.scheduler?.start()
    this.scheduler?.invalidate('scene')
  }

  simulateContextLoss(): void {
    this.scheduler?.stop()
    this.stateMachine.transition('context-lost', 'simulated-webgl-context-lost')
    this.callbacks.onStateChange?.('context-lost', 'simulated-webgl-context-lost')
  }

  pickAtClientPoint(clientX: number, clientY: number): PickResult {
    if (!this.camera || this.pickableObjects.length === 0) {
      return { primaryNodeId: null, candidates: [] }
    }
    const rect = this.canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      return { primaryNodeId: null, candidates: [] }
    }
    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1
    this.raycaster.setFromCamera(this.pointerNdc, this.camera)
    const hits = this.raycaster.intersectObjects(this.pickableObjects, true)
    const seen = new Set<string>()
    const candidates: Array<{ nodeId: string; distance: number }> = []
    for (const hit of hits) {
      let nodeId: string | null = null
      if (hit.object instanceof InstancedMesh && typeof hit.instanceId === 'number') {
        const entry = this.assetInstancedMeshes.find(m => m.mesh === hit.object)
        nodeId = entry?.nodeIds[hit.instanceId] ?? null
      } else {
        let obj: Object3D | null = hit.object
        while (obj) {
          if (typeof obj.userData?.nodeId === 'string') {
            nodeId = obj.userData.nodeId
            break
          }
          obj = obj.parent
        }
      }
      if (nodeId && !seen.has(nodeId)) {
        seen.add(nodeId)
        candidates.push({ nodeId, distance: hit.distance })
        if (candidates.length >= 6) break
      }
    }
    return {
      primaryNodeId: candidates[0]?.nodeId ?? null,
      candidates,
    }
  }

  getMetrics(): ExplorerEngineMetrics {
    const sch = this.scheduler?.getMetrics() ?? {
      fps: 0,
      p95FrameMs: 0,
      cpuRenderCostMs: 0,
      rafCallbacks: 0,
      renderedFrames: 0,
    }
    const info = this.renderer?.info.render
    return {
      rendererState: this.stateMachine.state,
      quality: this.adaptive.getEffective(),
      drawCalls: info?.calls ?? 0,
      triangles: info?.triangles ?? 0,
      fps: sch.fps,
      p95FrameMs: sch.p95FrameMs,
      trackedResources: this.resources.count + this.beamResources.count + this.compositionResources.count,
      renderedFrames: sch.renderedFrames,
      rafCallbacks: sch.rafCallbacks,
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.scheduler?.stop()
    if (this.boundContextLost) {
      this.canvas.removeEventListener('webglcontextlost', this.boundContextLost)
      this.boundContextLost = null
    }
    if (this.boundContextRestored) {
      this.canvas.removeEventListener('webglcontextrestored', this.boundContextRestored)
      this.boundContextRestored = null
    }
    this.clearDynamicGroups()
    if (this.compositionGroup) this.clearGroup(this.compositionGroup)
    this.compositionResources.disposeAll()
    this.beamResources.disposeAll()
    this.resources.disposeAll()
    if (this.renderer) {
      this.renderer.dispose()
      this.renderer = null
    }
    this.scene = null
    this.cameraRig = null
    this.camera = null
    this.stateMachine.transition('disposed')
  }

  private applyQuality(quality: Exclude<OceanQuality, 'static'>): void {
    const profile = QUALITY_PROFILES[quality]
    this.oceanSurfaceHandle?.rebuild(profile.oceanSegments, profile.detailLevel)
    this.particlesHandle?.rebuild(profile.particleCount)
    this.scheduler?.setQuality(quality)
    if (this.pulsePoints) {
      this.pulsePoints.visible = !this.reducedMotion && quality !== 'eco' && this.pulseCurves.length > 0
    }
    this.resize(this.width, this.height)
  }

  private clearGroup(group: Group | null): void {
    if (!group) return
    while (group.children.length > 0) {
      const child = group.children[0]
      group.remove(child)
    }
  }

  private clearDynamicGroups(): void {
    this.clearGroup(this.sectorGroup)
    this.clearGroup(this.workflowGroup)
    this.clearGroup(this.assetGroup)
    this.clearGroup(this.beamGroup)
    this.workflowMeshes.clear()
    this.assetInstancedMeshes = []
    this.nodeToPickTarget.clear()
    this.pickableObjects = []
    this.pulsePoints = null
    this.pulsePositions = null
    this.pulseCurves = []
  }

  private rebuildScene(): void {
    this.rebuildDomainLayers()
    this.applyCameraState()
  }

  private rebuildDomainLayers(): void {
    if (!this.domainView || !this.sectorGroup || !this.workflowGroup || !this.assetGroup) return
    this.clearDynamicGroups()

    const { layout, projection, categoryPalette } = this.domainView
    const seaY = layout.cameraPilot.oceanSurfaceY

    // 1. Dynamic category sector rings on ocean plane
    for (const cluster of layout.clusters) {
      const swatch = categoryPalette[cluster.categoryId] ?? { base: '#38bdf8', soft: 'rgba(56,189,248,0.2)', rim: '#7dd3fc' }
      const ringGeo = this.resources.track(new RingGeometry(1.15, 1.48, 36))
      ringGeo.rotateX(-Math.PI / 2)
      const ringMat = this.resources.track(
        new MeshBasicMaterial({
          color: new Color(swatch.base),
          transparent: true,
          opacity: 0.28,
          side: DoubleSide,
          depthWrite: false,
        }),
      )
      const ring = new Mesh(ringGeo, ringMat)
      ring.position.set(cluster.center[0], seaY + 0.08, cluster.center[2])
      this.sectorGroup.add(ring)
    }

    // 2. Group nodes into workflows vs instanced asset primitives
    const byAssetKind = new Map<string, Array<{ node: OceanVisibleNode; pos: [number, number, number]; radius: number }>>()

    for (const p of layout.placements) {
      const node = this.domainView.nodeById.get(p.nodeId)
      if (!node) continue
      const posVec = new Vector3(p.position[0], p.position[1], p.position[2])
      this.nodeToPickTarget.set(node.id, { position: posVec, kind: node.kind })

      if (node.kind === 'workflow') {
        const iconId: WorkflowOceanIconId = this.workflowIconById.get(node.id) ?? 'custom-crystal'
        const crystal = buildOceanCrystalModel(iconId, this.resources)
        crystal.position.copy(posVec)
        const scale = Math.max(0.55, p.radius * 1.15)
        crystal.scale.setScalar(scale)
        crystal.userData = { nodeId: node.id, kind: 'workflow' }
        crystal.traverse(obj => {
          obj.userData = { ...obj.userData, nodeId: node.id, kind: 'workflow' }
        })
        this.workflowGroup.add(crystal)
        this.workflowMeshes.set(node.id, crystal)
        this.pickableObjects.push(crystal)
      } else {
        const list = byAssetKind.get(node.kind) ?? []
        list.push({ node, pos: p.position, radius: p.radius })
        byAssetKind.set(node.kind, list)
      }
    }

    // 3. InstancedMesh per asset kind (shared geometry + material)
    const dummy = new Object3D()
    for (const [kind, items] of byAssetKind.entries()) {
      if (items.length === 0) continue
      const geo = this.resources.track(createAssetGeometry(kind))
      const baseColor = ASSET_KIND_COLOR[kind] ?? 0x7dd3fc
      const mat = this.resources.track(
        new MeshStandardMaterial({
          color: baseColor,
          emissive: baseColor,
          emissiveIntensity: 0.25,
          roughness: 0.35,
          metalness: 0.2,
          transparent: true,
          opacity: kind === 'module' ? 0.55 : 0.9,
        }),
      )
      const mesh = this.resources.track(new InstancedMesh(geo, mat, items.length))
      const nodeIds: string[] = []
      const col = new Color(baseColor)
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i]
        dummy.position.set(it.pos[0], it.pos[1], it.pos[2])
        const s = Math.max(0.12, Math.min(0.45, it.radius * 0.62))
        dummy.scale.setScalar(s)
        dummy.updateMatrix()
        mesh.setMatrixAt(i, dummy.matrix)
        mesh.setColorAt(i, col)
        nodeIds.push(it.node.id)
      }
      mesh.instanceMatrix.needsUpdate = true
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
      mesh.userData = { kind, isAssetLayer: true }
      this.assetGroup.add(mesh)
      this.assetInstancedMeshes.push({ mesh, nodeIds, kind })
      this.pickableObjects.push(mesh)
    }

    // Note: unbound capabilities naturally appear at their layout placements with zero fabricated edges
    void projection
    this.rebuildBeams()
    this.applyNodeEmphasis()
  }

  private rebuildBeams(): void {
    if (!this.domainView || !this.beamGroup || !this.reusableBeamMats) return
    this.clearGroup(this.beamGroup)
    this.beamResources.disposeAll()
    this.pulsePoints = null
    this.pulsePositions = null
    this.pulseCurves = []

    const mats = this.reusableBeamMats
    const active = this.highlight?.highlightedLinks ?? []
    const isFocused = Boolean(this.highlight && this.highlight.mode !== 'idle')
    const replay = this.runtimeOverlay
    const observedLinkSet = replay ? new Set(replay.observedLinkIds) : null
    const failedNodeSet = replay ? new Set(replay.failedNodeIds) : null
    const unknownNodeSet = replay ? new Set(replay.unknownNodeIds) : null
    const displayLinks = isFocused ? active : this.domainView.projection.displayLinks.slice(0, 40)

    const confirmMat = replay ? mats.confirmIdle : isFocused ? mats.confirmFocused : mats.confirmIdle
    const observedMat = mats.observed
    const failedMat = mats.failed
    const unknownMat = mats.unknown
    const condMat = replay ? mats.condIdle : isFocused ? mats.condFocused : mats.condIdle
    const metricMat = replay ? mats.metricIdle : isFocused ? mats.metricFocused : mats.metricIdle

    for (const item of displayLinks) {
      const src = this.nodeToPickTarget.get(item.source)?.position
      const dst = this.nodeToPickTarget.get(item.target)?.position
      if (!src || !dst) continue
      const mid = new Vector3().addVectors(src, dst).multiplyScalar(0.5)
      const dist = src.distanceTo(dst)
      mid.y += Math.min(2.6, Math.max(0.45, dist * 0.16))
      const curve = new QuadraticBezierCurve3(src, mid, dst)
      const pts = curve.getPoints(20)
      const geo = this.beamResources.track(new BufferGeometry().setFromPoints(pts))

      const isCond = 'isConditional' in item ? item.isConditional : item.resolution === 'conditional'
      const isMeas = 'isMeasurement' in item ? item.isMeasurement : item.relation === 'measurement'
      const isObserved = Boolean(observedLinkSet?.has(item.id))
      const touchesFailed = Boolean(isObserved && (failedNodeSet?.has(item.source) || failedNodeSet?.has(item.target)))
      const touchesUnknown = Boolean(isObserved && (unknownNodeSet?.has(item.source) || unknownNodeSet?.has(item.target)))
      const mat = touchesFailed
        ? failedMat
        : touchesUnknown
          ? unknownMat
          : isObserved
            ? observedMat
            : isMeas
              ? metricMat
              : isCond
                ? condMat
                : confirmMat
      const line = new Line(geo, mat)
      if (touchesUnknown || (!isObserved && (isMeas || isCond))) line.computeLineDistances()
      this.beamGroup.add(line)

      if (replay && !this.reducedMotion && isObserved && (item.source === replay.currentNodeId || item.target === replay.currentNodeId)) {
        this.pulseCurves.push({
          curve,
          speed: 0.85,
          phase: 0,
        })
      } else if (!replay && isFocused && !isMeas && !this.reducedMotion) {
        this.pulseCurves.push({
          curve,
          speed: isCond ? 0.24 : 0.38,
          phase: (this.pulseCurves.length * 0.17) % 1,
        })
      }
    }

    // Subdued engineering membership layer (distinct slate-indigo, zero pulse particles)
    if (this.domainView.manifest?.view === 'engineering') {
      const allMembership = this.domainView.projection.membershipLinks ?? []
      const activeSet = new Set(this.highlight?.activeNodeIds ?? [])
      const memToDraw = isFocused
        ? allMembership.filter(m => activeSet.has(m.source) || activeSet.has(m.target)).slice(0, 120)
        : allMembership.slice(0, 80)
      if (memToDraw.length > 0) {
        const memMat = isFocused ? mats.membershipFocused : mats.membershipIdle
        for (const m of memToDraw) {
          const src = this.nodeToPickTarget.get(m.source)?.position
          const dst = this.nodeToPickTarget.get(m.target)?.position
          if (!src || !dst) continue
          const geo = this.beamResources.track(new BufferGeometry().setFromPoints([src, dst]))
          this.beamGroup.add(new Line(geo, memMat))
        }
      }
    }

    // Optional unverified links (only when user explicitly enables layer, zero pulse particles)
    if (this.includeUnverified) {
      for (const u of (this.domainView.projection.unverifiedLinks ?? []).slice(0, 60)) {
        const src = this.nodeToPickTarget.get(u.source)?.position
        const dst = this.nodeToPickTarget.get(u.target)?.position
        if (!src || !dst) continue
        const geo = this.beamResources.track(new BufferGeometry().setFromPoints([src, dst]))
        const line = new Line(geo, mats.unverified)
        line.computeLineDistances()
        this.beamGroup.add(line)
      }
    }

    if (this.pulseCurves.length > 0 && !this.reducedMotion && this.getEffectiveNonStaticQuality() !== 'eco') {
      this.pulsePositions = new Float32Array(this.pulseCurves.length * 3)
      const pGeo = this.beamResources.track(new BufferGeometry())
      const attr = new Float32BufferAttribute(this.pulsePositions, 3)
      attr.setUsage(DynamicDrawUsage)
      pGeo.setAttribute('position', attr)
      this.pulsePoints = new Points(pGeo, mats.pulse)
      this.beamGroup.add(this.pulsePoints)
    }
  }

  private applyNodeEmphasis(): void {
    const activeSet = new Set(this.highlight?.activeNodeIds ?? [])
    const isFocused = Boolean(this.highlight && this.highlight.mode !== 'idle')
    const focusId = this.highlight?.focusId ?? null
    const replay = this.runtimeOverlay
    const comp = this.compositionOverlay
    const compActiveNodes = comp ? new Set(comp.steps.filter(s => s.isHighlighted).map(s => s.graphNodeId)) : null
    const obsSet = replay ? new Set(replay.observedNodeIds) : null
    const failSet = replay ? new Set(replay.failedNodeIds) : null
    const unkSet = replay ? new Set(replay.unknownNodeIds) : null

    for (const [wfId, group] of this.workflowMeshes.entries()) {
      const p = this.domainView?.placementById.get(wfId)
      const baseScale = Math.max(0.55, (p?.radius ?? 0.52) * 1.15)
      if (replay?.currentNodeId === wfId || wfId === focusId) {
        group.scale.setScalar(baseScale * 1.32)
      } else if (comp) {
        group.scale.setScalar(baseScale * 0.72)
      } else if (obsSet?.has(wfId) || !isFocused || activeSet.has(wfId) || this.searchMatchIds.has(wfId)) {
        group.scale.setScalar(baseScale * 1.05)
      } else {
        group.scale.setScalar(baseScale * 0.78)
      }
    }

    const col = new Color()
    for (const entry of this.assetInstancedMeshes) {
      const baseHex = ASSET_KIND_COLOR[entry.kind] ?? 0x7dd3fc
      const dimCol = new Color(baseHex).multiplyScalar(comp ? 0.24 : 0.28)
      const litCol = new Color(baseHex).offsetHSL(0, 0.08, 0.14)
      for (let i = 0; i < entry.nodeIds.length; i += 1) {
        const nid = entry.nodeIds[i]
        if (failSet?.has(nid)) {
          col.setHex(0xf87171)
        } else if (unkSet?.has(nid)) {
          col.setHex(0xfbbf24)
        } else if (replay?.currentNodeId === nid || nid === focusId) {
          col.setHex(0xffffff)
        } else if (obsSet?.has(nid)) {
          col.setHex(0x34d399)
        } else if (comp) {
          if (compActiveNodes?.has(nid)) col.copy(litCol)
          else col.copy(dimCol)
        } else if (!isFocused || activeSet.has(nid) || this.searchMatchIds.has(nid)) {
          col.copy(litCol)
        } else {
          col.copy(dimCol)
        }
        entry.mesh.setColorAt(i, col)
      }
      if (entry.mesh.instanceColor) entry.mesh.instanceColor.needsUpdate = true
    }
  }

  private applyCameraState(): void {
    if (!this.camera || !this.domainView) return
    const pilot = this.domainView.layout.cameraPilot
    const look = new Vector3(pilot.lookAt[0] + this.cameraState.panX, pilot.lookAt[1] + this.cameraState.panY, pilot.lookAt[2])
    const baseDx = pilot.position[0] - pilot.lookAt[0]
    const baseDy = pilot.position[1] - pilot.lookAt[1]
    const baseDz = pilot.position[2] - pilot.lookAt[2]
    const baseDist = Math.hypot(baseDx, baseDy, baseDz)
    const dist = baseDist / Math.max(0.35, Math.min(3.0, this.cameraState.zoom))
    const baseYaw = Math.atan2(baseDx, baseDz) + this.cameraState.yaw
    const basePitch = Math.max(-0.55, Math.min(0.95, Math.asin(baseDy / Math.max(0.001, baseDist)) + this.cameraState.pitch))

    this.camera.position.set(
      look.x + Math.sin(baseYaw) * Math.cos(basePitch) * dist,
      Math.max(pilot.oceanSurfaceY + 0.6, look.y + Math.sin(basePitch) * dist),
      look.z + Math.cos(baseYaw) * Math.cos(basePitch) * dist,
    )
    this.camera.lookAt(look)
  }

  private updateLabels(force: boolean): void {
    if (!this.camera || !this.domainView || !this.callbacks.onLabelsUpdated) return
    const now = performance.now()
    if (!force && now - this.lastLabelUpdateAt < 45) return
    this.lastLabelUpdateAt = now

    const activeSet = new Set(this.highlight?.activeNodeIds ?? [])
    const focusId = this.highlight?.focusId ?? null
    const isFocused = Boolean(this.highlight && this.highlight.mode !== 'idle')
    const projVec = new Vector3()
    const candidates: LabelCandidate[] = []

    // Project category sector headers from layout.clusters using Chinese catalog names
    if (!isFocused) {
      const seaY = this.domainView.layout.cameraPilot.oceanSurfaceY
      for (const cluster of this.domainView.layout.clusters) {
        const catLabel = this.categoryNameById.get(cluster.categoryId) ?? cluster.categoryId
        projVec.set(cluster.center[0], seaY + 0.55, cluster.center[2])
        projVec.project(this.camera)
        if (projVec.z < -1 || projVec.z > 1) continue
        const x = (projVec.x * 0.5 + 0.5) * this.width
        const y = (-projVec.y * 0.5 + 0.5) * this.height
        candidates.push({
          nodeId: cluster.id,
          text: catLabel,
          disambiguatedText: catLabel,
          x,
          y,
          depth: projVec.z,
          priority: 520,
          kind: 'category',
          categoryId: cluster.categoryId,
        })
      }
    }

    for (const p of this.domainView.layout.placements) {
      const node = this.domainView.nodeById.get(p.nodeId)
      if (!node) continue
      const isFocus = node.id === focusId
      const isPathEndpoint = activeSet.has(node.id)
      const isSearchMatch = this.searchMatchIds.has(node.id)
      if (node.kind !== 'workflow' && !isFocus && !isPathEndpoint && !isSearchMatch) {
        continue
      }
      projVec.set(p.position[0], p.position[1] + p.radius * 0.85, p.position[2])
      projVec.project(this.camera)
      if (projVec.z < -1 || projVec.z > 1) continue
      const x = (projVec.x * 0.5 + 0.5) * this.width
      const y = (-projVec.y * 0.5 + 0.5) * this.height
      const replay = this.runtimeOverlay
      const isFailed = Boolean(replay?.failedNodeIds.includes(node.id))
      const isUnknown = Boolean(replay?.unknownNodeIds.includes(node.id))
      const isRecovered = Boolean(!isFailed && !isUnknown && replay?.recoveredNodeIds.includes(node.id))
      const statusSuffix = isFailed ? ' ✕失败' : isUnknown ? ' ?待核验' : isRecovered ? ' ✓重试恢复' : ''
      candidates.push({
        nodeId: node.id,
        text: `${node.label}${statusSuffix}`,
        disambiguatedText: `${this.domainView.getNodeDisplayLabel(node)}${statusSuffix}`,
        x,
        y,
        depth: projVec.z,
        priority: isFailed ? 1000 : p.priority,
        kind: node.kind,
        isFocus: isFocus || replay?.currentNodeId === node.id,
        isLocked: this.highlight?.mode === 'locked' && isFocus,
        isPathEndpoint: isPathEndpoint || Boolean(replay?.observedNodeIds.includes(node.id)),
        isSearchMatch,
        categoryId: node.categoryId,
      })
    }

    // Project composition step markers FIRST so they reserve screen space against ordinary labels
    const comp = this.compositionOverlay
    let reservedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = []
    if (comp?.active) {
      const markerCandidates: CompositionMarkerCandidate[] = []
      const screenByStepId = new Map<string, { x: number; y: number }>()
      for (const s of comp.steps) {
        if (!s.worldPosition) continue
        projVec.set(s.worldPosition[0], s.worldPosition[1] + 0.18, s.worldPosition[2])
        projVec.project(this.camera)
        if (projVec.z < -1 || projVec.z > 1) continue
        const x = (projVec.x * 0.5 + 0.5) * this.width
        const y = (-projVec.y * 0.5 + 0.5) * this.height
        screenByStepId.set(s.stepId, { x, y })
        markerCandidates.push({
          stepId: s.stepId,
          order: s.order,
          title: s.title,
          status: s.status,
          anchorX: x,
          anchorY: y,
          depth: projVec.z,
          isSelected: s.isSelected,
          isHeld: s.isHeld,
          isHighlighted: s.isHighlighted,
        })
      }
      const placedMarkers = placeCompositionStepMarkers(markerCandidates, {
        width: this.width,
        height: this.height,
        padding: 14,
        safeTop: 14,
        safeBottom: 118,
      })
      reservedBoxes = placedMarkers.map(m => m.box)
      const screenLinks: CompositionScreenLink[] = []
      for (const l of comp.links) {
        const a = screenByStepId.get(l.fromStepId)
        const b = screenByStepId.get(l.toStepId)
        if (!a || !b) continue
        const color = l.compatibility === 'mismatch' ? '#f87171' : l.review === 'needs_review' ? '#fbbf24' : '#34d399'
        screenLinks.push({
          id: l.id,
          fromStepId: l.fromStepId,
          toStepId: l.toStepId,
          x1: Math.round(a.x),
          y1: Math.round(a.y),
          cx: Math.round((a.x + b.x) / 2),
          cy: Math.round((a.y + b.y) / 2 - Math.max(24, Math.min(68, Math.hypot(b.x - a.x, b.y - a.y) * 0.22))),
          x2: Math.round(b.x),
          y2: Math.round(b.y),
          color,
          dashed: l.compatibility !== 'match' || l.review === 'needs_review',
          isPreview: false,
          isHighlighted: l.isHighlighted,
          label: l.label,
        })
      }
      if (comp.previewLink && comp.previewLink.fromPosition && comp.previewLink.toPosition) {
        const pl = comp.previewLink
        projVec.set(pl.fromPosition![0], pl.fromPosition![1] + 0.18, pl.fromPosition![2])
        projVec.project(this.camera)
        const ax = (projVec.x * 0.5 + 0.5) * this.width
        const ay = (-projVec.y * 0.5 + 0.5) * this.height
        projVec.set(pl.toPosition![0], pl.toPosition![1] + 0.18, pl.toPosition![2])
        projVec.project(this.camera)
        const bx = (projVec.x * 0.5 + 0.5) * this.width
        const by = (-projVec.y * 0.5 + 0.5) * this.height
        screenLinks.push({
          id: pl.id,
          fromStepId: pl.fromStepId,
          toStepId: pl.toStepId,
          x1: Math.round(ax),
          y1: Math.round(ay),
          cx: Math.round((ax + bx) / 2),
          cy: Math.round((ay + by) / 2 - 28),
          x2: Math.round(bx),
          y2: Math.round(by),
          color: pl.compatibility === 'mismatch' ? '#f87171' : '#7dd3fc',
          dashed: true,
          isPreview: true,
          isHighlighted: true,
          label: pl.label,
        })
      }
      const screenBroken: CompositionScreenBrokenLink[] = []
      for (const bl of comp.brokenLinks ?? []) {
        const pt = screenByStepId.get(bl.toStepId)
        if (!pt) continue
        screenBroken.push({
          id: bl.id,
          toStepId: bl.toStepId,
          x: Math.round(pt.x),
          y: Math.round(pt.y),
          label: bl.label,
        })
      }
      this.callbacks.onCompositionProjectionUpdated?.({
        markers: placedMarkers,
        links: screenLinks,
        brokenLinks: screenBroken,
      })
    } else {
      this.callbacks.onCompositionProjectionUpdated?.({ markers: [], links: [], brokenLinks: [] })
    }

    const result = placeScreenLabels(candidates, {
      width: this.width,
      height: this.height,
      padding: 12,
      safeTop: 12,
      safeBottom: comp?.active ? 118 : 12,
      maxLabels: this.width >= 1600 ? 44 : 28,
      reservedBoxes,
    })
    this.callbacks.onLabelsUpdated(result)
  }

  private renderFrame(dtSeconds: number, elapsedSeconds: number): void {
    if (!this.renderer || !this.scene || !this.camera || this.disposed) return

    if (!this.reducedMotion) {
      this.oceanSurfaceHandle?.update(elapsedSeconds, 0.75)
      this.planetHandle?.update(dtSeconds, elapsedSeconds)
      this.particlesHandle?.update(elapsedSeconds)
      if (this.pulsePoints && this.pulsePositions && this.pulseCurves.length > 0) {
        const tmp = new Vector3()
        for (let i = 0; i < this.pulseCurves.length; i += 1) {
          const pc = this.pulseCurves[i]
          const t = (elapsedSeconds * pc.speed + pc.phase) % 1
          pc.curve.getPoint(t, tmp)
          this.pulsePositions[i * 3] = tmp.x
          this.pulsePositions[i * 3 + 1] = tmp.y
          this.pulsePositions[i * 3 + 2] = tmp.z
        }
        const attr = this.pulsePoints.geometry.getAttribute('position') as Float32BufferAttribute
        attr.needsUpdate = true
      }
    }

    this.renderer.render(this.scene, this.camera)
  }
}
