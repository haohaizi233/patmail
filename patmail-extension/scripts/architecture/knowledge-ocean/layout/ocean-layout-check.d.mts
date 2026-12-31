import type { OceanLayoutBundle } from './ocean-layout-core.mjs'
import type { ProjectionSnapshotInput } from './ocean-projection.mjs'
import type { ValidationResult } from '../ocean-validator.mjs'

export function validateLayoutBundle(
  bundle: OceanLayoutBundle,
  snapshot?: ProjectionSnapshotInput,
  options?: { maxNodes?: number; maxLinks?: number },
): ValidationResult
