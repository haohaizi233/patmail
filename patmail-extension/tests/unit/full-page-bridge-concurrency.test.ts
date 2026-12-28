import { describe, expect, it, vi, beforeEach } from 'vitest'
import { MessageType, type ForwardTelemetryContext } from '../../src/shared/message'

const emitted: Array<Record<string, unknown>> = []
const activeStack: Array<{ workflowId: string; runId: string; traceId: string }> = []
const forwarded: Array<Record<string, unknown>> = []

vi.mock('../../src/utils/runtime', () => ({
  sendToBackground: vi.fn(async (msg: { payload?: { telemetryContext?: Record<string, unknown> } }) => {
    forwarded.push(msg.payload?.telemetryContext ?? {})
    return { type: MessageType.WorkspaceResult, payload: { ok: true, response: { type: MessageType.SearchFilesResult, payload: { ok: true, data: { total: 0, items: [] } } } } }
  }),
}))

vi.mock('../../src/telemetry', () => ({
  emitTelemetryEvent: vi.fn((ev: Record<string, unknown>) => { emitted.push(ev) }),
  generateTelemetryId: (prefix: string) => `${prefix}_test_1`,
  getActiveRunContext: (wfId?: string) => {
    for (let i = activeStack.length - 1; i >= 0; i -= 1) {
      if (!wfId || activeStack[i].workflowId === wfId) return activeStack[i]
    }
    return undefined
  },
}))

vi.mock('../../src/workflow/registry/runtime-registry', () => ({
  getRuntimeWorkflowRegistry: () => ({
    getSnapshot: () => ({ workflows: [{ metadata: { id: 'cmbTransfer' } }] }),
  }),
}))

import { createScopedBridge, createWorkflowBridge } from '../../src/app/services/full-page-bridge'

describe('full-page-bridge scoped concurrency (Phase 12.0 W4)', () => {
  beforeEach(() => {
    emitted.length = 0
    activeStack.length = 0
    forwarded.length = 0
  })

  it('resolves canonical workflowId and emits no runId when unscoped with empty stack', async () => {
    const bridge = createWorkflowBridge('cmb-transfer')
    await bridge.request({ type: MessageType.LoadDictionary, payload: { kind: 'basic', force: false } } as never)
    const started = emitted.find(e => e.eventType === 'api.request.started') as { workflow: Record<string, unknown>; attributes: Record<string, unknown> }
    expect(started.workflow.workflowId).toBe('cmbTransfer')
    expect(started.workflow.runId).toBeUndefined()
    expect(started.attributes.contextSource).toBe('unscoped')
  })

  it('keeps concurrent runs A and B isolated and prevents explicit unscoped preload from bleeding into B', async () => {
    const bridge = createWorkflowBridge('cmb-transfer')
    const ctxA: ForwardTelemetryContext = { runId: 'run-A', traceId: 'trc-A', attemptId: 'att-A' }
    const ctxB: ForwardTelemetryContext = { runId: 'run-B', traceId: 'trc-B', attemptId: 'att-B' }
    activeStack.push({ workflowId: 'cmbTransfer', runId: 'run-A', traceId: 'trc-A' })
    activeStack.push({ workflowId: 'cmbTransfer', runId: 'run-B', traceId: 'trc-B' })

    const bridgeA = createScopedBridge(bridge, ctxA)
    const bridgeB = createScopedBridge(bridge, ctxB)
    const preloadBridge = createScopedBridge(bridge, 'unscoped')

    await Promise.all([
      bridgeA.request({ type: MessageType.SearchFiles, payload: { query: { resolvedFields: {}, pageIndex: 1, pageSize: 50 }, timeoutMs: 5000, batch: true } } as never),
      bridgeB.request({ type: MessageType.SearchFiles, payload: { query: { resolvedFields: {}, pageIndex: 1, pageSize: 50 }, timeoutMs: 5000, batch: true } } as never),
      preloadBridge.request({ type: MessageType.LoadDictionary, payload: { kind: 'basic', force: false } } as never),
    ])

    const started = emitted.filter(e => e.eventType === 'api.request.started') as Array<{ workflow: Record<string, unknown>; attributes: Record<string, unknown> }>
    expect(started[0].workflow.runId).toBe('run-A')
    expect(started[0].attributes.contextSource).toBe('explicit')
    expect(started[1].workflow.runId).toBe('run-B')
    expect(started[1].attributes.contextSource).toBe('explicit')
    expect(started[2].workflow.runId).toBeUndefined()
    expect(started[2].attributes.contextSource).toBe('unscoped')
    expect(forwarded[0].runId).toBe('run-A')
    expect(forwarded[1].runId).toBe('run-B')
    expect(forwarded[2].runId).toBeUndefined()
  })

  it('preserves runId on mid-flight aborted request without bleeding into sibling run', async () => {
    const bridge = createWorkflowBridge('cmb-transfer')
    activeStack.push({ workflowId: 'cmbTransfer', runId: 'run-B', traceId: 'trc-B' })
    const bridgeA = createScopedBridge(bridge, { runId: 'run-A', traceId: 'trc-A' })
    const ctrl = new AbortController()

    const { sendToBackground } = await import('../../src/utils/runtime')
    vi.mocked(sendToBackground).mockImplementationOnce(
      () => new Promise(resolve => {
        setTimeout(() => resolve({ type: MessageType.Error, payload: { message: 'late' } } as never), 200)
      }),
    )

    const p = bridgeA.request(
      { type: MessageType.SearchFiles, payload: { query: { resolvedFields: {}, pageIndex: 2, pageSize: 50 }, timeoutMs: 5000, batch: true } } as never,
      ctrl.signal,
    )
    ctrl.abort()
    const res = await p
    expect(res.type).toBe(MessageType.Error)
    const failed = emitted.find(e => e.eventType === 'api.request.failed') as { workflow: Record<string, unknown>; attributes: Record<string, unknown> }
    expect(failed.workflow.runId).toBe('run-A')
    expect(failed.attributes.contextSource).toBe('explicit')
  })
})
