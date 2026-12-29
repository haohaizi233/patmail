import { beforeEach, describe, expect, it } from 'vitest'
import {
  ACTIVITY_BRIDGE_CHANNEL,
  ACTIVITY_PROTOCOL_VERSION,
  MemoryActivityStorageAdapter,
  PluginActivityCoordinator,
  installActivityPageBridge,
  uninstallActivityPageBridge,
  withActivityLease,
} from '../../../src/activity'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import { executeWorkflowAction, recordWorkflowVisit } from '../../../src/workflow/runtime/execution-runtime'

describe('W1 PluginActivityCoordinator (T04, T05, T06)', () => {
  beforeEach(() => {
    uninstallActivityPageBridge()
    workflowLifecycleBus.clearForTests()
  })

  it('T04: concurrent same-workflow runs across two pages, nested runs, duplicate & out-of-order terminals', async () => {
    let nowMs = 1_000_000
    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      now: () => nowMs,
      isOnline: () => true,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()

    // Initial idle grace not yet elapsed
    expect(coord.getSnapshot().businessState).toBe('IDLE')
    expect(coord.getSnapshot().canPoll).toBe(false)

    // Page A starts workflow hague run-1
    coord.handleBridgeMessage(
      {
        channel: ACTIVITY_BRIDGE_CHANNEL,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'run_started',
        contextInstanceId: 'page-A',
        runId: 'run-1',
        workflowId: 'hague',
        generation: 1,
        atMs: nowMs,
      },
      { id: 'ext-1', tab: { id: 10 } },
      'ext-1',
    )
    // Page B starts same workflow hague run-2
    coord.handleBridgeMessage(
      {
        channel: ACTIVITY_BRIDGE_CHANNEL,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'run_started',
        contextInstanceId: 'page-B',
        runId: 'run-2',
        workflowId: 'hague',
        generation: 1,
        atMs: nowMs,
      },
      { id: 'ext-1', tab: { id: 20 } },
      'ext-1',
    )
    // Page A starts nested child run-1-child
    coord.handleBridgeMessage(
      {
        channel: ACTIVITY_BRIDGE_CHANNEL,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'run_started',
        contextInstanceId: 'page-A',
        runId: 'run-1-child',
        workflowId: 'hague',
        generation: 2,
        atMs: nowMs,
      },
      { id: 'ext-1', tab: { id: 10 } },
      'ext-1',
    )
    expect(coord.getSnapshot().activeRunCount).toBe(3)
    expect(coord.getSnapshot().businessState).toBe('RUNNING')

    // Page A finishes run-1 and duplicate terminal arrives -> Page B and child still busy
    for (let i = 0; i < 2; i += 1) {
      coord.handleBridgeMessage(
        {
          channel: ACTIVITY_BRIDGE_CHANNEL,
          protocolVersion: ACTIVITY_PROTOCOL_VERSION,
          type: 'run_finished',
          contextInstanceId: 'page-A',
          runId: 'run-1',
          generation: 1,
          atMs: nowMs,
        },
        { id: 'ext-1', tab: { id: 10 } },
        'ext-1',
      )
    }
    expect(coord.getSnapshot().activeRunCount).toBe(2)
    expect(coord.getSnapshot().businessState).toBe('RUNNING')

    // Out-of-order terminal for run-3 before its delayed start -> start must NOT resurrect run-3
    coord.handleBridgeMessage(
      {
        channel: ACTIVITY_BRIDGE_CHANNEL,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'run_finished',
        contextInstanceId: 'page-A',
        runId: 'run-3',
        generation: 1,
        atMs: nowMs,
      },
      { id: 'ext-1', tab: { id: 10 } },
      'ext-1',
    )
    coord.handleBridgeMessage(
      {
        channel: ACTIVITY_BRIDGE_CHANNEL,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'run_started',
        contextInstanceId: 'page-A',
        runId: 'run-3',
        workflowId: 'hague',
        generation: 1,
        atMs: nowMs,
      },
      { id: 'ext-1', tab: { id: 10 } },
      'ext-1',
    )
    expect(coord.getSnapshot().activeRunCount).toBe(2)

    // Finish nested child, Page B still busy
    coord.handleBridgeMessage(
      {
        channel: ACTIVITY_BRIDGE_CHANNEL,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'run_finished',
        contextInstanceId: 'page-A',
        runId: 'run-1-child',
        generation: 2,
        atMs: nowMs,
      },
      { id: 'ext-1', tab: { id: 10 } },
      'ext-1',
    )
    expect(coord.getSnapshot().activeRunCount).toBe(1)
    expect(coord.getSnapshot().businessState).toBe('RUNNING')

    // Finish Page B -> transitions to IDLE (grace starts at nowMs)
    coord.handleBridgeMessage(
      {
        channel: ACTIVITY_BRIDGE_CHANNEL,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'run_finished',
        contextInstanceId: 'page-B',
        runId: 'run-2',
        generation: 1,
        atMs: nowMs,
      },
      { id: 'ext-1', tab: { id: 20 } },
      'ext-1',
    )
    expect(coord.getSnapshot().activeRunCount).toBe(0)
    expect(coord.getSnapshot().businessState).toBe('IDLE')
    expect(coord.getSnapshot().canPoll).toBe(false)

    // 119s later still blocked; 120s later allowed
    nowMs += 119_000
    expect(coord.getSnapshot().canPoll).toBe(false)
    nowMs += 1_000
    expect(coord.getSnapshot().canPoll).toBe(true)
    expect(coord.getSnapshot().canStartBatch).toBe(true)

    // Own SYNCING state must NOT self-deadlock the holder, while blocking a second poller
    coord.setSyncState('SYNCING', 'holder-cmd-1')
    expect(coord.getSnapshot().canPoll).toBe(false)
    expect(coord.getSnapshot({ holderId: 'holder-cmd-1' }).canStartBatch).toBe(true)
    expect(coord.getSnapshot({ holderId: 'other-holder' }).canStartBatch).toBe(false)

    // Foreign sender rejected
    const forbidden = coord.handleBridgeMessage(
      {
        channel: ACTIVITY_BRIDGE_CHANNEL,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'run_started',
        contextInstanceId: 'evil',
        runId: 'evil-1',
        workflowId: 'x',
        atMs: nowMs,
      },
      { id: 'evil-ext' },
      'ext-1',
    )
    expect(forbidden.ok).toBe(false)
  })

  it('T05: workflow.opened does not block; waiting_user and wal_recovery block even when telemetry disabled', async () => {
    let nowMs = 2_000_000
    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      now: () => nowMs,
      isOnline: () => true,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()

    // Bridge works purely from workflowLifecycleBus without any telemetry observer attached
    installActivityPageBridge({
      contextInstanceId: 'tab-1',
      enableHeartbeat: false,
      send: msg => {
        coord.handleBridgeMessage(msg, { id: 'ext-1', tab: { id: 1 } }, 'ext-1')
      },
    })

    // Visit only -> still IDLE
    recordWorkflowVisit('billing', { visitId: 'v-1', nowMs })
    nowMs += 125_000
    expect(coord.getSnapshot().businessState).toBe('IDLE')
    expect(coord.getSnapshot().canPoll).toBe(true)

    // Waiting user blocks
    await withActivityLease('waiting_user', 'confirm-1', async () => {
      expect(coord.getSnapshot().businessState).toBe('WAITING_USER')
      expect(coord.getSnapshot().canPoll).toBe(false)
      expect(coord.getSnapshot().canStartBatch).toBe(false)
    })
    expect(coord.getSnapshot().businessState).toBe('IDLE')

    // WAL recovery blocks with RECOVERING
    await withActivityLease('wal_recovery', 'wal-1', async () => {
      expect(coord.getSnapshot().businessState).toBe('RECOVERING')
      expect(coord.getSnapshot().recoveryInProgress).toBe(true)
      expect(coord.getSnapshot().canStartBatch).toBe(false)
    })

    // Full workflow run via executeWorkflowAction registers and releases automatically
    await executeWorkflowAction({
      workflowId: 'billing',
      action: async handle => {
        expect(coord.getSnapshot().businessState).toBe('RUNNING')
        handle.complete({ status: 'success' })
      },
    })
    expect(coord.getSnapshot().activeRunCount).toBe(0)
    expect(coord.getSnapshot().businessState).toBe('IDLE')
  })

  it('T06: SW restart rebuilds unknown probing state, delayed heartbeat probes before clearing, no zombie lock', async () => {
    let nowMs = 3_000_000
    const storage = new MemoryActivityStorageAdapter()
    const coord1 = new PluginActivityCoordinator({
      storage,
      now: () => nowMs,
      params: { leaseTtlMs: 30_000, probeTimeoutMs: 10_000, maxStaleRecoveryMs: 60_000 },
    })
    await coord1.hydrateAndRecover()
    coord1.handleBridgeMessage(
      {
        channel: ACTIVITY_BRIDGE_CHANNEL,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'run_started',
        contextInstanceId: 'crashed-tab',
        runId: 'run-stuck',
        workflowId: 'hague',
        atMs: nowMs,
      },
      { id: 'ext-1' },
      'ext-1',
    )
    await coord1.flushPersistence()

    // Simulate SW restart: new coordinator hydrates from storage -> UNKNOWN probing (does NOT immediately claim IDLE!)
    nowMs += 5_000
    const coord2 = new PluginActivityCoordinator({
      storage,
      now: () => nowMs,
      params: { leaseTtlMs: 30_000, probeTimeoutMs: 10_000, maxStaleRecoveryMs: 60_000 },
    })
    await coord2.hydrateAndRecover()
    expect(coord2.getSnapshot().businessState).toBe('UNKNOWN')
    expect(coord2.getSnapshot().canPoll).toBe(false)

    // Within probe timeout after SW restart -> still UNKNOWN probing, NOT idle
    nowMs += 5_000
    coord2.sweepLeases(nowMs)
    expect(coord2.getSnapshot().businessState).toBe('UNKNOWN')

    // After probe timeout with disconnected context -> cleared cleanly, no permanent zombie lock
    nowMs += 10_000
    coord2.sweepLeases(nowMs)
    expect(coord2.getSnapshot().businessState).toBe('IDLE')
    expect(coord2.getDiagnostics().activeRecords).toHaveLength(0)
  })
})
