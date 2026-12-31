import type { OceanProjection } from './ocean-projection.mjs'

export type Vec3 = readonly [number, number, number]

export interface LayoutRequest {
  view?: 'business' | 'engineering'
  seed?: string
  mode?: 'canonical' | 'incremental'
  previousLayoutDigest?: string | null
}

export interface Placement {
  nodeId: string
  clusterId: string
  position: [number, number, number]
  radius: number
  priority: number
}

export interface WorkflowAnchor {
  workflowId: string
  clusterId: string
  position: [number, number, number]
}

export interface LayoutCluster {
  id: string
  categoryId: string
  center: [number, number, number]
  nodeCount: number
}

export interface LayoutCameraPilot {
  fovDeg: number
  position: readonly [number, number, number]
  lookAt: readonly [number, number, number]
  near: number
  far: number
  oceanSurfaceY: number
  sceneTransform: {
    translate: readonly [number, number, number]
    scale: number
  }
}

export interface LayoutQualityMetrics {
  bounds: {
    min: [number, number, number]
    max: [number, number, number]
    diagonal: number
  }
  workflowAnchorOverlapCount: number
  minWorkflowDistance: number
  worldOverlapCount: number
  minNodeDistance: number
  clusterCounts: Record<string, number>
  cameraPilot: {
    anchorsTotal: number
    anchorsVisibleCount: number
    anchorsBelowOceanCount: number
    viewport1366x768: {
      width: number
      height: number
      visibleAnchorCount: number
      occludedAnchorCount: number
      occlusionRate: number
    }
    viewport1920x1080: {
      width: number
      height: number
      visibleAnchorCount: number
      occludedAnchorCount: number
      occlusionRate: number
    }
  }
  focusPathVisibleRatio: number
}

export interface LayoutManifest {
  schemaVersion: number
  algorithmVersion: string
  contentId: string
  sourceCommit: string
  sourceDigest: string
  projectionDigest: string
  configDigest: string
  geometryDigest: string
  layoutDigest: string
  view: 'business' | 'engineering'
  seed: string
  mode: 'canonical' | 'incremental'
  requestedMode: 'canonical' | 'incremental'
  fallbackApplied: boolean
  fallbackReason: string | null
  previousLayoutDigest: string | null
  coordinateFrame: {
    handedness: string
    upAxis: string
    forwardAxis: string
    precisionDecimals: number
    oceanSurfaceY: number
  }
  counts: {
    placements: number
    anchors: number
    clusters: number
    displayLinks: number
    unverifiedLinks: number
    membershipLinks: number
    proofStore: number
    evidenceRefs: number
    outOfBudgetPaths: number
    workflowSummaries: number
  }
  relaxationIterations: number
}

export interface OceanLayoutBundle {
  manifest: LayoutManifest
  projection: OceanProjection
  layout: {
    schemaVersion: number
    algorithmVersion: string
    cameraPilot: LayoutCameraPilot
    clusters: LayoutCluster[]
    anchors: WorkflowAnchor[]
    placements: Placement[]
    qualityMetrics: LayoutQualityMetrics
  }
}

export const LAYOUT_CAMERA_PILOT: LayoutCameraPilot

export function quantizeCoord(value: number): number

export function projectWorldToScreen(
  point: Vec3,
  width: number,
  height: number,
  camera?: LayoutCameraPilot,
): { x: number; y: number; depth: number; inFrustum: boolean }

export function computeLayout(
  projection: OceanProjection,
  request?: LayoutRequest,
  previousLayout?: OceanLayoutBundle,
): OceanLayoutBundle
