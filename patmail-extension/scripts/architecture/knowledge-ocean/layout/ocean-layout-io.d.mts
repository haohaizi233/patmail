import type { OceanLayoutBundle } from './ocean-layout-core.mjs'
import type { ProjectionSnapshotInput } from './ocean-projection.mjs'
import type { ValidationResult } from '../ocean-validator.mjs'

export function isOverlappingDir(dirA: string, dirB: string): boolean
export function readSnapshotBundle(snapshotDir: string): ProjectionSnapshotInput
export function readLayoutBundle(
  layoutDir: string,
  options?: { expectedView?: 'business' | 'engineering' | null },
): OceanLayoutBundle
export function publishValidatedLayoutBundle(
  bundle: OceanLayoutBundle,
  outDir: string,
  options?: {
    snapshotDir?: string
    snapshot?: ProjectionSnapshotInput
    retainGenerations?: number
    pinnedContentIds?: readonly string[]
    lockTimeoutMs?: number
    _faultHooks?: {
      onWriteFile?: (rel: string) => void
      onRenameGeneration?: (src: string, dest: string) => void
      onSwapPointer?: (src: string, dest: string) => void
    }
  },
): ValidationResult & {
  contentId?: string
  generationDir?: string
  pointer?: Record<string, unknown>
  warnings?: string[]
}
