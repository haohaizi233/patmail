import type { ProjectionSnapshotInput } from './ocean-projection.mjs'

export function generateReachableScaleGraph(options?: {
  nodeCount?: number
  edgeCount?: number
  hubDegree?: number
  workflowCount?: number
}): ProjectionSnapshotInput

export function runLayoutBenchmarks(options?: {
  snapshotDir: string
  outDir?: string
  rounds?: number
}): Record<string, unknown>
