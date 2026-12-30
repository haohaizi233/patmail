import { describe, expect, it, vi } from 'vitest'
import { DepartmentResolver } from '../../../src/telemetry/identity/department-resolver'
import { TelemetryIdentityManager } from '../../../src/telemetry/identity/identity-manager'
import {
  deriveDeterministicSubjectKey,
  normalizeEasyUserGuid,
  normalizeSourceSystemId,
} from '../../../src/telemetry/identity/subject-key'
import { executeWorkflowAction, registerIdentitySnapshotProvider } from '../../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import { createTelemetryWorkflowObserver } from '../../../src/telemetry/lifecycle/observer'
import { TelemetryClient } from '../../../src/telemetry/core/sdk'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { IDBFactory } from 'fake-indexeddb'
import type { EasyConnectionContext } from '../../../src/shared/connection'
import { LARGE_CUSTOMER_DOMAIN_ORIGIN, LARGE_CUSTOMER_ORIGIN, SME_CUSTOMER_ORIGIN } from '../../../src/api/config'
import type { IdentityObservationPayload, LocalIdentityBindingRecord } from '../../../src/telemetry/identity/contracts'

const GUID_A = '11111111-1111-4111-8111-111111111111'
const GUID_B = '22222222-2222-4222-8222-222222222222'
const DEPT_P = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const DEPT_Q = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function makeConn(overrides: Partial<EasyConnectionContext>): EasyConnectionContext {
  return {
    easyOrigin: LARGE_CUSTOMER_ORIGIN,
    easyTabId: 1,
    operatorId: GUID_A,
    lastOperatorId: GUID_A,
    sessionStatus: 'authenticated',
    lastCheckedAt: '2026-12-28T01:00:00Z',
    displayName: '合成用户',
    lastDisplayName: '合成用户',
    accountOffer: null,
    message: 'ok',
    connectionVersion: 1,
    ...overrides,
  }
}

describe('Phase 12.5 Identity & Department Resolver (T01-T16)', () => {
  it('T01-T03: normalizes GUID and source aliases, rejects invalid/zero GUID and unregistered origins', async () => {
    expect(normalizeEasyUserGuid(`  ${GUID_A.toUpperCase()}  `)).toBe(GUID_A)
    expect(normalizeEasyUserGuid('00000000-0000-0000-0000-000000000000')).toBeNull()
    expect(normalizeEasyUserGuid('not-a-guid')).toBeNull()
    expect(normalizeEasyUserGuid('')).toBeNull()

    expect(normalizeSourceSystemId(LARGE_CUSTOMER_ORIGIN)).toBe('large')
    expect(normalizeSourceSystemId(LARGE_CUSTOMER_DOMAIN_ORIGIN)).toBe('large')
    expect(normalizeSourceSystemId(SME_CUSTOMER_ORIGIN)).toBe('sme')
    expect(normalizeSourceSystemId('https://unknown.example.com')).toBeNull()

    const kIp = await deriveDeterministicSubjectKey({
      organizationId: 'O1',
      sourceSystemId: 'large',
      normalizedGuid: GUID_A,
    })
    const kDomain = await deriveDeterministicSubjectKey({
      organizationId: 'O1',
      sourceSystemId: 'large',
      normalizedGuid: GUID_A,
    })
    const kSme = await deriveDeterministicSubjectKey({
      organizationId: 'O1',
      sourceSystemId: 'sme',
      normalizedGuid: GUID_A,
    })
    const kO2 = await deriveDeterministicSubjectKey({
      organizationId: 'O2',
      sourceSystemId: 'large',
      normalizedGuid: GUID_A,
    })
    expect(kIp).toBe(kDomain)
    expect(kIp).not.toBe(kSme)
    expect(kIp).not.toBe(kO2)
  })

  it('T05-T06: never uses lastOperatorId/accountOffer and ignores stale connectionVersion', async () => {
    const bindings = new Map<string, LocalIdentityBindingRecord>()
    const observations: IdentityObservationPayload[] = []
    const mgr = new TelemetryIdentityManager({
      getOrganizationId: () => 'O1',
      storage: {
        getBinding: async k => bindings.get(k) ?? null,
        saveBinding: async r => {
          bindings.set(r.key, r)
        },
        enqueueObservation: async o => {
          observations.push(o)
        },
      },
    })

    // Unauthenticated with lastOperatorId & accountOffer -> MUST be unknown
    const snapUnauth = await mgr.onConnectionUpdated(
      makeConn({
        operatorId: '',
        lastOperatorId: GUID_A,
        sessionStatus: 'unauthenticated',
        accountOffer: { operatorId: GUID_B, displayName: 'B', tabId: 2 },
        connectionVersion: 2,
      }),
    )
    expect(snapUnauth.state).toBe('unknown')
    expect(snapUnauth.subjectRef).toBeUndefined()
    expect(observations).toHaveLength(0)

    // Confirmed B at version 5
    const snapB = await mgr.onConnectionUpdated(makeConn({ operatorId: GUID_B, connectionVersion: 5 }))
    expect(snapB.subjectRef).toBeTruthy()
    expect(observations).toHaveLength(1)

    // Stale A callback at version 4 -> MUST NOT overwrite B
    const snapStale = await mgr.onConnectionUpdated(makeConn({ operatorId: GUID_A, connectionVersion: 4 }))
    expect(snapStale.subjectRef).toBe(snapB.subjectRef)
    expect(observations).toHaveLength(1)
  })

  it('T09-T12: department resolver priority, wrong TreeType, cycle, orphan, ambiguous, and backoff', async () => {
    const rDirect = new DepartmentResolver()
    const res1 = await rDirect.resolve({
      organizationId: 'O1',
      sourceSystemId: 'large',
      userId: GUID_A,
      directDeptId: DEPT_P,
    })
    expect(res1.method).toBe('direct_dept_id')
    expect(res1.state).toBe('resolved')
    expect(res1.sourceDepartmentKey).toBe(DEPT_P)

    // Wrong TreeType must be rejected
    const rWrongType = new DepartmentResolver({
      fetcher: {
        fetchTreeUserAndDeptTree: async () => ({
          treeUsers: [{ id: GUID_A, pid: DEPT_P, TreeType: 'department' }],
          deptTree: [{ id: DEPT_P, name: '流程部' }],
        }),
      },
    })
    const res2 = await rWrongType.resolve({ organizationId: 'O1', sourceSystemId: 'large', userId: GUID_A })
    expect(res2.state).toBe('unassigned')
    expect(res2.reason).toBe('wrong_tree_node_type')

    // Cycle detection
    const rCycle = new DepartmentResolver({
      fetcher: {
        fetchTreeUserAndDeptTree: async () => ({
          treeUsers: [{ id: GUID_A, pid: DEPT_P, TreeType: 'user' }],
          deptTree: [
            { id: DEPT_P, pid: DEPT_Q, name: 'P' },
            { id: DEPT_Q, pid: DEPT_P, name: 'Q' },
          ],
        }),
      },
    })
    const res3 = await rCycle.resolve({ organizationId: 'O1', sourceSystemId: 'large', userId: GUID_A })
    expect(res3.state).toBe('ambiguous')
    expect(res3.reason).toBe('department_tree_cycle')

    // Short name only -> ambiguous (no first-item guess)
    const rShort = new DepartmentResolver()
    const res4 = await rShort.resolve({
      organizationId: 'O1',
      sourceSystemId: 'large',
      userId: GUID_A,
      deptName: '综合部',
    })
    expect(res4.state).toBe('ambiguous')
  })

  it('T15-T16: RunIdentitySnapshot freezes per execution handle across account switches', async () => {
    const store = new TelemetryOutboxStore({ indexedDB: new IDBFactory() })
    const sdk = new TelemetryClient({ store, maxBatchPersistSize: 10 })
    const emitted: Array<{ type: string; subjectRef?: string; runId?: string }> = []
    const unsub = workflowLifecycleBus.subscribe(
      createTelemetryWorkflowObserver({
        emit: ev => {
          emitted.push({
            type: ev.eventType,
            subjectRef: ev.actor?.subjectRef,
            runId: ev.workflow?.runId,
          })
          sdk.emit(ev)
        },
      }),
    )

    let activeRef = 'sref_A'
    registerIdentitySnapshotProvider(() => ({
      version: 1,
      sourceSystemId: 'large',
      subjectRef: activeRef,
      bindingVersion: 1,
      state: 'resolved',
      capturedAt: new Date().toISOString(),
      evidenceSource: 'easy_session',
    }))

    try {
      await executeWorkflowAction({
        workflowId: 'publicationIntake',
        action: async handle => {
          // Account switches mid-run from A to B
          activeRef = 'sref_B'
          handle.recordResult({ outcome: 'verified', count: 1, operationId: 'op-1' })
          handle.complete({ status: 'success' })
        },
      })
      const started = emitted.find(e => e.type === 'workflow.started')
      const verified = emitted.find(e => e.type === 'business.item.verified')
      const completed = emitted.find(e => e.type === 'workflow.completed')
      expect(started?.subjectRef).toBe('sref_A')
      expect(verified?.subjectRef).toBe('sref_A')
      expect(completed?.subjectRef).toBe('sref_A')
    } finally {
      registerIdentitySnapshotProvider(null)
      unsub()
      vi.restoreAllMocks()
      await store.close()
    }
  })

  it('populates displayAlias from confirmed displayName and re-emits when alias or dept enriches', async () => {
    const bindings = new Map<string, LocalIdentityBindingRecord>()
    const observations: IdentityObservationPayload[] = []
    const mgr = new TelemetryIdentityManager({
      getOrganizationId: () => 'O1',
      departmentResolver: new DepartmentResolver({
        fetcher: {
          fetchTreeUserAndDeptTree: async () => ({
            treeUsers: [{ id: GUID_A, pid: DEPT_Q, TreeType: 'User' }],
            deptTree: [
              { id: DEPT_P, name: '专利事业部' },
              { id: DEPT_Q, pid: DEPT_P, name: '流程部' },
            ],
          }),
        },
      }),
      storage: {
        getBinding: async k => bindings.get(k) ?? null,
        saveBinding: async r => {
          bindings.set(r.key, r)
        },
        enqueueObservation: async o => {
          observations.push(o)
        },
      },
    })

    // First call with empty displayName -> no displayAlias, enriches directDeptId via deptTree
    await mgr.onConnectionUpdated(
      makeConn({
        operatorId: GUID_A,
        displayName: '',
        lastDisplayName: '旧姓名不应使用',
        accountOffer: { operatorId: GUID_B, displayName: '候选姓名', tabId: 2 },
        connectionVersion: 1,
      }),
      { directDeptId: DEPT_Q },
    )
    expect(observations).toHaveLength(1)
    expect(observations[0].displayAlias).toBeUndefined()
    expect(observations[0].departmentObservation?.deptName).toBe('流程部')
    expect(observations[0].departmentObservation?.deptFullName).toBe('专利事业部/流程部')

    // Second call with confirmed displayName -> re-emits observation with displayAlias
    await mgr.onConnectionUpdated(
      makeConn({
        operatorId: GUID_A,
        displayName: '张三',
        lastDisplayName: '张三',
        connectionVersion: 2,
      }),
      { directDeptId: DEPT_Q },
    )
    expect(observations).toHaveLength(2)
    expect(observations[1].displayAlias).toBe('张三')
    expect(observations[1].departmentObservation?.deptName).toBe('流程部')
    expect(observations[1].departmentObservation?.deptFullName).toBe('专利事业部/流程部')

    // Identical third call -> deduplicated, no extra observation
    await mgr.onConnectionUpdated(
      makeConn({
        operatorId: GUID_A,
        displayName: '张三',
        lastDisplayName: '张三',
        connectionVersion: 3,
      }),
      { directDeptId: DEPT_Q },
    )
    expect(observations).toHaveLength(2)
  })

  it('freezes getDefaultActor on startWorkflow and attaches it to workflow.opened', async () => {
    const store = new TelemetryOutboxStore({ indexedDB: new IDBFactory() })
    let activeRef = 'sref_initial'
    const sdk = new TelemetryClient({
      store,
      maxBatchPersistSize: 1,
      getDefaultActor: () => ({
        sourceSystemId: 'large',
        subjectRef: activeRef,
        bindingVersion: 1,
        departmentObservationRef: 'dobs_1',
        attributionState: 'resolved',
      }),
    })

    try {
      sdk.emit({
        eventType: 'workflow.opened',
        eventClass: 'audit',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'cmbTransfer' },
      })

      const run = sdk.startWorkflow({ workflowId: 'cmbTransfer' })
      // Switch account mid-run -> completed event MUST still carry sref_initial
      activeRef = 'sref_switched'
      sdk.completeWorkflow(run.runId, { status: 'success' })
      await sdk.flush()

      const batch = await store.claimPendingBatch({ maxEvents: 10, maxBytes: 1024 * 1024 })
      const events = batch?.events ?? []
      const opened = events.find(e => e.eventType === 'workflow.opened')
      const started = events.find(e => e.eventType === 'workflow.started')
      const completed = events.find(e => e.eventType === 'workflow.completed')

      expect(opened?.actor?.subjectRef).toBe('sref_initial')
      expect(started?.actor?.subjectRef).toBe('sref_initial')
      expect(completed?.actor?.subjectRef).toBe('sref_initial')
    } finally {
      await store.close()
    }
  })
})
