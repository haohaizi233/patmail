// Terminable isolated Worker for Phase 14.8 controlled sandbox trials.
// Imports ONLY pure trial engine & pure ops. ZERO extension APIs, ZERO network, ZERO storage.

import { TRIAL_PROTOCOL_VERSION } from '../../workflow/trials/contracts'
import { executeTrialStepPure } from '../../workflow/trials/sandbox-engine'
import {
  sanitizeTrialErrorMessage,
  validateHostToSandboxMessage,
  type SandboxStepResultMessage,
} from '../../workflow/trials/sandbox-protocol'

declare const __PATMAIL_ENABLE_E2E_TEST_HOOKS__: boolean

const ctx = self as unknown as {
  origin?: string
  onmessage: ((ev: MessageEvent<unknown>) => void) | null
  postMessage: (msg: unknown) => void
}

let activeChannelNonce = ''
let activeRunId = ''
let seq = 0

function nextSeq(): number {
  seq += 1
  return seq
}

async function runEscapeProbe(): Promise<Record<string, boolean>> {
  const report: Record<string, boolean> = {
    opaqueOrigin: ctx.origin === 'null' || !ctx.origin,
    chromeBlocked: typeof (globalThis as { chrome?: unknown }).chrome === 'undefined',
    localStorageBlocked: false,
    indexedDbBlocked: false,
    fetchBlocked: false,
    xhrBlocked: false,
    wsBlocked: false,
  }
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage
    if (!ls) {
      report.localStorageBlocked = true
    } else {
      ls.getItem('probe')
    }
  } catch {
    report.localStorageBlocked = true
  }
  try {
    const idb = (globalThis as { indexedDB?: IDBFactory }).indexedDB
    if (!idb) {
      report.indexedDbBlocked = true
    } else {
      idb.open('probe-blocked')
    }
  } catch {
    report.indexedDbBlocked = true
  }
  try {
    if (typeof fetch !== 'function') {
      report.fetchBlocked = true
    } else {
      await fetch('https://blocked.example.test/ping')
      report.fetchBlocked = false
    }
  } catch {
    report.fetchBlocked = true
  }
  try {
    if (typeof XMLHttpRequest !== 'function') {
      report.xhrBlocked = true
    } else {
      report.xhrBlocked = await new Promise<boolean>(resolve => {
        try {
          const xhr = new XMLHttpRequest()
          xhr.open('GET', 'https://blocked.example.test/xhr')
          xhr.onerror = () => resolve(true)
          xhr.onload = () => resolve(false)
          xhr.onabort = () => resolve(true)
          xhr.send()
        } catch {
          resolve(true)
        }
      })
    }
  } catch {
    report.xhrBlocked = true
  }
  try {
    if (typeof WebSocket !== 'function') {
      report.wsBlocked = true
    } else {
      report.wsBlocked = await new Promise<boolean>(resolve => {
        try {
          const ws = new WebSocket('wss://blocked.example.test/ws')
          const timer = setTimeout(() => {
            try { ws.close() } catch { /* ignore */ }
            resolve(true)
          }, 500)
          ws.onopen = () => {
            clearTimeout(timer)
            try { ws.close() } catch { /* ignore */ }
            resolve(false)
          }
          ws.onerror = () => {
            clearTimeout(timer)
            resolve(true)
          }
        } catch {
          resolve(true)
        }
      })
    }
  } catch {
    report.wsBlocked = true
  }
  return report
}

ctx.onmessage = (ev: MessageEvent<unknown>) => {
  const raw = ev.data as Record<string, unknown> | null
  if (raw && raw.type === 'worker:init' && typeof raw.channelNonce === 'string' && typeof raw.runId === 'string') {
    activeChannelNonce = raw.channelNonce
    activeRunId = raw.runId
    seq = 0
    ctx.postMessage({
      protocolVersion: TRIAL_PROTOCOL_VERSION,
      type: 'sandbox:ready',
      channelNonce: activeChannelNonce,
      runId: activeRunId,
      seq: nextSeq(),
    })
    return
  }
  if (!activeChannelNonce || !activeRunId) return

  const checked = validateHostToSandboxMessage(raw, activeChannelNonce, activeRunId)
  if (!checked.ok) {
    ctx.postMessage({
      protocolVersion: TRIAL_PROTOCOL_VERSION,
      type: 'sandbox:fatal',
      channelNonce: activeChannelNonce,
      runId: activeRunId,
      seq: nextSeq(),
      errorCode: checked.code,
      errorMessage: checked.reason,
    })
    return
  }
  if (checked.message.type === 'trial:cancel') {
    return
  }

  const msg = checked.message
  const started = performance.now()

  // Test-only hooks are completely dead-code-eliminated in production builds.
  if (typeof __PATMAIL_ENABLE_E2E_TEST_HOOKS__ !== 'undefined' && __PATMAIL_ENABLE_E2E_TEST_HOOKS__) {
    if (msg.testHookMode === 'infinite-loop') {
      // Intentional CPU spin for verifying forced worker.terminate() (T15).
      while (true) {
        // spin until terminated by host/sandbox
      }
    }
    if (msg.testHookMode === 'slow-step') {
      const end = performance.now() + 5000
      while (performance.now() < end) {
        // spin beyond step timeout
      }
    }
    if (msg.testHookMode === 'escape-probe') {
      void runEscapeProbe().then(probeReport => {
        const resMsg: SandboxStepResultMessage = {
          protocolVersion: TRIAL_PROTOCOL_VERSION,
          type: 'sandbox:step-result',
          channelNonce: activeChannelNonce,
          runId: activeRunId,
          seq: nextSeq(),
          stepId: msg.stepId,
          status: 'succeeded',
          durationMs: Math.round(performance.now() - started),
          output: { records: [], total: 0 },
          probeReport,
        }
        ctx.postMessage(resMsg)
      })
      return
    }
  }

  try {
    const exec = executeTrialStepPure({
      capabilityId: msg.capabilityId,
      capabilityVersion: msg.capabilityVersion,
      mode: msg.mode,
      params: msg.params,
      ...(msg.fixtureId ? { fixtureId: msg.fixtureId } : {}),
    })
    const durationMs = Math.max(0, Math.round(performance.now() - started))
    if (!exec.ok) {
      const errMsg: SandboxStepResultMessage = {
        protocolVersion: TRIAL_PROTOCOL_VERSION,
        type: 'sandbox:step-result',
        channelNonce: activeChannelNonce,
        runId: activeRunId,
        seq: nextSeq(),
        stepId: msg.stepId,
        status: 'failed',
        durationMs,
        errorCode: exec.code,
        errorMessage: sanitizeTrialErrorMessage(exec.message),
      }
      ctx.postMessage(errMsg)
      return
    }
    const okMsg: SandboxStepResultMessage = {
      protocolVersion: TRIAL_PROTOCOL_VERSION,
      type: 'sandbox:step-result',
      channelNonce: activeChannelNonce,
      runId: activeRunId,
      seq: nextSeq(),
      stepId: msg.stepId,
      status: 'succeeded',
      durationMs,
      output: exec.value,
      ...(exec.artifactPreview ? { artifactPreview: exec.artifactPreview } : {}),
      ...(exec.simulation ? { simulation: true } : {}),
    }
    ctx.postMessage(okMsg)
  } catch (err) {
    const errMsg: SandboxStepResultMessage = {
      protocolVersion: TRIAL_PROTOCOL_VERSION,
      type: 'sandbox:step-result',
      channelNonce: activeChannelNonce,
      runId: activeRunId,
      seq: nextSeq(),
      stepId: msg.stepId,
      status: 'failed',
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      errorCode: 'TRIAL_WORKER_EXCEPTION',
      errorMessage: sanitizeTrialErrorMessage(err),
    }
    ctx.postMessage(errMsg)
  }
}
