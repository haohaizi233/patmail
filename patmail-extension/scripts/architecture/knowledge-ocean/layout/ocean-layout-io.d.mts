import type { OceanLayoutBundle } from './ocean-layout-core.mjs'
import type { ProjectionSnapshotInput } from './ocean-projection.mjs'
import type { ValidationResult } from '../ocean-validator.mjs'

export function isOverlappingDir(dirA: string, dirB: string): boolean
export function readSnapshotBundle(snapshotDir: string): ProjectionSnapshotInput
export function readLayoutBundle(layoutDir: string): OceanLayoutBundle
export function publishValidatedLayoutBundle(
  bundle: OceanLayoutBundle,
  outDir: string,
  options?: { snapshotDir?: string; snapshot?: ProjectionSnapshotInput },
): ValidationResult
