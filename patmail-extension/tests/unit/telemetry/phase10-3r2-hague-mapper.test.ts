import { describe, expect, it } from 'vitest'
import type { DraftCheckpoint } from '../../../src/hague/draft-contract'
import { safeDiagnosticError } from '../../../src/hague/diagnostics/errors'
import { mapHagueDraftResults } from '../../../src/hague/draft-telemetry-mapper'
import { executeWorkflowAction } from '../../../src/workflow/runtime/execution-runtime'
import { applyDraftResults } from '../../../src/workflow/runtime/result-adapters'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import type { WorkflowDomainEvent } from '../../../src/workflow/runtime/lifecycle-events'

function makeCheckpoint(overrides: Partial<DraftCheckpoint>): DraftCheckpoint {
  return {
    tabId: 1,
    next: 0,
    total: 3,
    status: 'stopped',
    stage: 'stage',
    ...overrides,
  }
}

describe('Phase 10.3-R2 R607: mapHagueDraftResults pure production mapper', () => {
  it('maps 10-case 5 saved / 3 preexisting_saved / 2 explicit rejected failures into exact outcomes', async () => {
    const events: WorkflowDomainEvent[] = []
    const unsub = workflowLifecycleBus.subscribe({
      onWorkflowEvent(ev) {
        events.push(ev)
      },
    })
    try {
      const targets = [
        // 5 newly saved
        ...Array.from({ length: 5 }, (_, i) => ({
          folder: { path: `/cases/case-0${i + 1}` },
          draft: makeCheckpoint({ status: 'saved', reference: `REF-NEW-${i + 1}`, caseRunId: `cr-${i + 1}` }),
        })),
        // 3 preexisting saved (resumed -> skipped)
        ...Array.from({ length: 3 }, (_, i) => ({
          folder: { path: `/cases/case-0${i + 6}` },
          draft: makeCheckpoint({ status: 'saved', reference: `REF-OLD-${i + 6}`, caseRunId: `cr-${i + 6}` }),
        })),
        // 2 explicit non-dispatched rejections
        ...Array.from({ length: 2 }, (_, i) => ({
          folder: { path: `/cases/case-${i + 9}` },
          draft: makeCheckpoint({
            status: 'stopped',
            caseRunId: `cr-${i + 9}`,
            diagnosticError: safeDiagnosticError({
              errorCode: 'BUSINESS_REJECTED',
              errorStage: 'business',
              httpStatus: 400,
              transportStatus: 'not_dispatched',
              sideEffectMayHaveOccurred: false,
            }),
          }),
        })),
      ]
      const preExistingSavedRefs = new Map<string, string | undefined>([
        ['/cases/case-06', 'REF-OLD-6'],
        ['/cases/case-07', 'REF-OLD-7'],
        ['/cases/case-08', 'REF-OLD-8'],
      ])
      const draftErrors = {
        '/cases/case-9': 'rejected by remote validation',
        '/cases/case-10': 'rejected by remote validation',
      }

      await executeWorkflowAction({
        workflowId: 'hague',
        completionMode: 'explicit',
        action: async handle => {
          const items = mapHagueDraftResults(targets, {
            preExistingSavedRefs,
            draftErrors,
            draftSkipped: {},
            runId: handle.context.runId,
            opaqueOpId: seed => `op_${seed.replace(/[^a-z0-9]/gi, '_')}`,
            resuming: true,
          })
          const terminal = applyDraftResults(handle, 'hague_draft_save', items)
          expect(terminal).toBe('partial_success')
        },
      })

      const results = events.filter(e => e.type === 'business.item.result')
      const counts = results.reduce<Record<string, number>>((acc, e) => {
        if (e.type === 'business.item.result') {
          const st = e.result.status ?? 'unknown'
          acc[st] = (acc[st] ?? 0) + e.result.count
        }
        return acc
      }, {})
      expect(counts).toEqual({ verified: 5, skipped: 3, failed: 2 })
      expect(counts.unknown ?? 0).toBe(0)
      expect(counts.pending ?? 0).toBe(0)
    } finally {
      unsub()
    }
  })

  it('keeps ambiguous saveDraft errors strictly as unknown rather than folding into failed', () => {
    const targets = [
      ...Array.from({ length: 3 }, (_, i) => ({
        folder: { path: `/ambig/c${i + 1}` },
        draft: makeCheckpoint({ status: 'saved', reference: `REF-A-${i + 1}` }),
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        folder: { path: `/ambig/u${i + 1}` },
        draft: makeCheckpoint({
          status: 'uncertain',
          diagnosticError: safeDiagnosticError({
            errorCode: 'BUSINESS_UNCONFIRMED',
            errorStage: 'business',
            httpStatus: null,
            transportStatus: 'timeout',
            sideEffectMayHaveOccurred: true,
          }),
        }),
      })),
    ]
    const items = mapHagueDraftResults(targets, {
      preExistingSavedRefs: new Map(),
      draftErrors: { '/ambig/u1': 'timeout', '/ambig/u2': 'timeout' },
      draftSkipped: {},
      runId: 'run-ambig',
      opaqueOpId: s => s,
      resuming: false,
    })
    expect(items.filter(x => x.status === 'saved')).toHaveLength(3)
    expect(items.filter(x => x.status === 'uncertain')).toHaveLength(2)
    expect(items.filter(x => x.status === 'failed')).toHaveLength(0)
  })

  it('maps preflight skipped rows to preexisting_saved and returns no_op when all skipped', async () => {
    const items = mapHagueDraftResults(
      [
        { folder: { path: '/skip/1' } },
        { folder: { path: '/skip/2' } },
      ],
      {
        preExistingSavedRefs: new Map(),
        draftErrors: { '/skip/1': 'duplicate ref', '/skip/2': 'duplicate ref' },
        draftSkipped: { '/skip/1': true, '/skip/2': true },
        runId: 'run-skip',
        opaqueOpId: s => s,
        resuming: false,
      },
    )
    expect(items.map(x => x.status)).toEqual(['preexisting_saved', 'preexisting_saved'])

    await executeWorkflowAction({
      workflowId: 'hague',
      completionMode: 'explicit',
      action: async handle => {
        expect(applyDraftResults(handle, 'hague_draft_save', items)).toBe('no_op')
      },
    })
  })
})
