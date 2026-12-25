import type { DraftCheckpoint } from './draft-contract'

export interface HagueDraftMapperTarget {
  readonly folder: { readonly path: string }
  readonly draft?: DraftCheckpoint
}

export interface HagueDraftMappedItem {
  readonly status: 'saved' | 'preexisting_saved' | 'failed' | 'uncertain'
  readonly operationId: string
}

export interface MapHagueDraftResultsOptions {
  readonly preExistingSavedRefs: ReadonlyMap<string, string | undefined>
  readonly draftErrors: Readonly<Record<string, string>>
  readonly draftSkipped: Readonly<Record<string, boolean>>
  readonly runId: string
  readonly opaqueOpId: (seed: string) => string
  readonly resuming: boolean
}

/**
 * Pure business-layer mapper from Hague draft batch checkpoints to neutral draft outcomes.
 * ZERO imports from `src/telemetry/` or Chrome APIs.
 *
 * Preserves Hague WAL safety:
 * - Pre-existing saved drafts (skipped on resume or flagged by `draftSkipped`) map to `preexisting_saved` (`skipped`).
 * - Newly saved drafts map to `saved` (`verified`).
 * - Explicit non-dispatched / rejected failures (`sideEffectMayHaveOccurred === false` or `status === 'failed'`) map to `failed`.
 * - Ambiguous or `uncertain` outcomes always stay `uncertain` (`unknown`), never silently folded into `failed`.
 */
export function mapHagueDraftResults(
  targets: readonly HagueDraftMapperTarget[],
  options: MapHagueDraftResultsOptions,
): HagueDraftMappedItem[] {
  const { preExistingSavedRefs, draftErrors, draftSkipped, runId, opaqueOpId, resuming } = options
  return targets.map(target => {
    const path = target.folder.path
    const opId = opaqueOpId(`${runId}:${target.draft?.caseRunId ?? path}`)
    const status = target.draft?.status

    if (
      draftSkipped[path] ||
      (resuming &&
        status === 'saved' &&
        preExistingSavedRefs.has(path) &&
        target.draft?.reference === preExistingSavedRefs.get(path))
    ) {
      return { status: 'preexisting_saved', operationId: opId }
    }
    if (status === 'saved') {
      return { status: 'saved', operationId: opId }
    }
    if (
      status === 'failed' ||
      (Boolean(draftErrors[path]) &&
        !draftSkipped[path] &&
        status !== 'uncertain' &&
        target.draft?.diagnosticError?.sideEffectMayHaveOccurred === false)
    ) {
      return { status: 'failed', operationId: opId }
    }
    return { status: 'uncertain', operationId: opId }
  })
}
