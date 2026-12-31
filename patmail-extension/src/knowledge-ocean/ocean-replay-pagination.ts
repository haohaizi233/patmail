/**
 * Browser-safe bounded sparse pagination helper for Knowledge Ocean runtime replay.
 * Zero Node built-ins, DOM, Vue, Three.js, or Chrome API dependencies.
 *
 * Guarantees:
 * - Separates scan-cap exhaustion (`done === false`) from empty run list (`runs.length === 0`).
 * - Auto-continues at most `MAX_AUTO_CONTINUE_EMPTY_PAGES` (2) extra empty pages per user action,
 *   yielding to the event loop between pages so the main thread stays responsive.
 * - Preserves `snapshotMaxSeq` from the first page across every continuation call.
 * - Validates reverse-cursor progress; stops cleanly on stalled or out-of-snapshot cursors.
 * - Deduplicates runs strictly by composite key `(runId, installationId)`.
 */

export const MAX_AUTO_CONTINUE_EMPTY_PAGES = 2

export interface SparseRunLike {
  runId: string
  installationId: string
}

export interface SparseRunPageOk<TRun extends SparseRunLike> {
  ok: true
  runs: readonly TRun[]
  nextCursorSeq: number
  snapshotMaxSeq?: number
  done: boolean
  truncated: boolean
  scannedCount: number
  partiallyExpired?: boolean
}

export interface SparseRunPageErr {
  ok: false
  accessState: string
  reason: string
  runs: []
  done: true
  truncated: false
}

export type SparseRunPageResult<TRun extends SparseRunLike> = SparseRunPageOk<TRun> | SparseRunPageErr

export function replayRunCompositeKey(run: SparseRunLike): string {
  return `${run.runId}\u0000${run.installationId}`
}

export function validateReverseCursorProgress(input: {
  done: boolean
  nextCursorSeq: number
  previousCursorSeq?: number
  snapshotMaxSeq?: number
}): { ok: true } | { ok: false; reason: 'invalid_cursor' | 'stalled_cursor' | 'cursor_out_of_snapshot' } {
  if (input.done) return { ok: true }
  if (!Number.isInteger(input.nextCursorSeq) || input.nextCursorSeq <= 0) {
    return { ok: false, reason: 'invalid_cursor' }
  }
  if (input.previousCursorSeq !== undefined && input.nextCursorSeq >= input.previousCursorSeq) {
    return { ok: false, reason: 'stalled_cursor' }
  }
  if (
    input.snapshotMaxSeq !== undefined &&
    input.snapshotMaxSeq > 0 &&
    input.nextCursorSeq > input.snapshotMaxSeq + 1
  ) {
    return { ok: false, reason: 'cursor_out_of_snapshot' }
  }
  return { ok: true }
}

export type SparseReplayBatchResult<TRun extends SparseRunLike> =
  | {
      status: 'ok'
      runs: TRun[]
      done: boolean
      truncated: boolean
      partiallyExpired: boolean
      nextCursorSeq?: number
      snapshotMaxSeq?: number
      pagesFetched: number
      totalScannedCount: number
    }
  | {
      status: 'aborted'
    }
  | {
      status: 'cursor_error'
      reason: 'invalid_cursor' | 'stalled_cursor' | 'cursor_out_of_snapshot'
      runs: TRun[]
      done: false
      truncated: boolean
      partiallyExpired: boolean
      nextCursorSeq?: number
      snapshotMaxSeq?: number
      pagesFetched: number
      totalScannedCount: number
    }
  | {
      status: 'error'
      error: SparseRunPageErr
      runs: TRun[]
      done: boolean
      truncated: boolean
      partiallyExpired: boolean
      nextCursorSeq?: number
      snapshotMaxSeq?: number
      pagesFetched: number
      totalScannedCount: number
    }

export interface FetchSparseReplayRunsBatchOptions<TRun extends SparseRunLike> {
  fetchPage: (params: { cursorSeq?: number; snapshotMaxSeq?: number }) => Promise<SparseRunPageResult<TRun>>
  initialCursorSeq?: number
  initialSnapshotMaxSeq?: number
  existingKeys?: ReadonlySet<string>
  maxAutoContinuePages?: number
  shouldAbort?: () => boolean
  yieldFrame?: () => Promise<void>
}

const defaultYieldFrame = () => new Promise<void>(resolve => setTimeout(resolve, 0))

export async function fetchSparseReplayRunsBatch<TRun extends SparseRunLike>(
  options: FetchSparseReplayRunsBatchOptions<TRun>,
): Promise<SparseReplayBatchResult<TRun>> {
  const maxExtra = Math.max(0, Math.min(options.maxAutoContinuePages ?? MAX_AUTO_CONTINUE_EMPTY_PAGES, MAX_AUTO_CONTINUE_EMPTY_PAGES))
  const maxPages = 1 + maxExtra
  const shouldAbort = options.shouldAbort ?? (() => false)
  const yieldFrame = options.yieldFrame ?? defaultYieldFrame

  const seenKeys = new Set<string>(options.existingKeys ?? [])
  const accumulated: TRun[] = []
  let cursorSeq = options.initialCursorSeq
  let snapshotMaxSeq = options.initialSnapshotMaxSeq
  let pagesFetched = 0
  let totalScannedCount = 0
  let anyTruncated = false
  let anyPartiallyExpired = false
  let done = true

  while (pagesFetched < maxPages) {
    if (shouldAbort()) return { status: 'aborted' }
    if (pagesFetched > 0) {
      await yieldFrame()
      if (shouldAbort()) return { status: 'aborted' }
    }

    const previousCursorSeq = cursorSeq
    const res = await options.fetchPage({ cursorSeq, snapshotMaxSeq })
    if (shouldAbort()) return { status: 'aborted' }

    if (!res.ok) {
      return {
        status: 'error',
        error: res,
        runs: accumulated,
        done: false,
        truncated: anyTruncated,
        partiallyExpired: anyPartiallyExpired,
        nextCursorSeq: cursorSeq,
        snapshotMaxSeq,
        pagesFetched,
        totalScannedCount,
      }
    }

    pagesFetched += 1
    totalScannedCount += Math.max(0, res.scannedCount ?? 0)
    if (res.truncated) anyTruncated = true
    if (res.partiallyExpired) anyPartiallyExpired = true
    if (snapshotMaxSeq === undefined && res.snapshotMaxSeq !== undefined && res.snapshotMaxSeq > 0) {
      snapshotMaxSeq = res.snapshotMaxSeq
    }

    for (const run of res.runs) {
      const key = replayRunCompositeKey(run)
      if (!seenKeys.has(key)) {
        seenKeys.add(key)
        accumulated.push(run)
      }
    }

    done = res.done
    const progress = validateReverseCursorProgress({
      done: res.done,
      nextCursorSeq: res.nextCursorSeq,
      previousCursorSeq,
      snapshotMaxSeq,
    })
    if (!progress.ok) {
      return {
        status: 'cursor_error',
        reason: progress.reason,
        runs: accumulated,
        done: false,
        truncated: anyTruncated,
        partiallyExpired: anyPartiallyExpired,
        nextCursorSeq: previousCursorSeq,
        snapshotMaxSeq,
        pagesFetched,
        totalScannedCount,
      }
    }

    cursorSeq = res.nextCursorSeq
    if (done) break
    if (accumulated.length > 0) break
  }

  return {
    status: 'ok',
    runs: accumulated,
    done,
    truncated: anyTruncated,
    partiallyExpired: anyPartiallyExpired,
    nextCursorSeq: cursorSeq,
    snapshotMaxSeq,
    pagesFetched,
    totalScannedCount,
  }
}
