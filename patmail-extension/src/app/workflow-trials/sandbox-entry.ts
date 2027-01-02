// Entry script for the MV3 sandboxed iframe (trial-sandbox.html).
// Runs as a self-contained classic IIFE in an opaque origin ("null") with ZERO extension APIs,
// ZERO storage, and ZERO network.
// Spawns a classic Blob Worker so CPU loops/timeouts can be forcibly terminated via worker.terminate().

import { TRIAL_PROTOCOL_VERSION } from '../../workflow/trials/contracts'
import { TRIAL_LIMITS } from '../../workflow/trials/limits'
import {
  sanitizeTrialErrorMessage,
  validateHostToSandboxMessage,
  type HostInitMessage,
} from '../../workflow/trials/sandbox-protocol'

declare const __PATMAIL_TRIAL_WORKER_CODE__: string

let port: MessagePort | null = null
let worker: Worker | null = null
let activeNonce = ''
let activeRunId = ''
let outSeq = 0
let activeStepTimer: ReturnType<typeof setTimeout> | null = null
let activeStepId = ''
let terminated = false

function clearStepTimer(): void {
  if (activeStepTimer !== null) {
    clearTimeout(activeStepTimer)
    activeStepTimer = null
  }
}

function sendToHost(payload: Record<string, unknown>): void {
  if (!port || terminated) return
  try {
    port.postMessage(payload)
  } catch {
    // Port already closed
  }
}

function teardownWorker(): void {
  clearStepTimer()
  if (worker) {
    try {
      worker.terminate()
    } catch {
      // Ignore terminate errors
    }
    worker = null
  }
}

function shutdown(): void {
  terminated = true
  teardownWorker()
  if (port) {
    try {
      port.close()
    } catch {
      // Ignore close errors
    }
    port = null
  }
}

function createClassicBlobWorker(): Worker {
  const blob = new Blob([__PATMAIL_TRIAL_WORKER_CODE__], { type: 'text/javascript;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  try {
    return new Worker(url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function startWorker(): void {
  teardownWorker()
  const w = createClassicBlobWorker()
  worker = w
  w.onmessage = (ev: MessageEvent<unknown>) => {
    const data = ev.data as Record<string, unknown> | null
    if (!data || typeof data !== 'object') return
    if (data.type === 'sandbox:step-result') {
      clearStepTimer()
      activeStepId = ''
    }
    outSeq += 1
    sendToHost({
      ...data,
      protocolVersion: TRIAL_PROTOCOL_VERSION,
      channelNonce: activeNonce,
      runId: activeRunId,
      seq: outSeq,
    })
  }
  w.onerror = ev => {
    clearStepTimer()
    const failedStep = activeStepId
    activeStepId = ''
    outSeq += 1
    if (failedStep) {
      sendToHost({
        protocolVersion: TRIAL_PROTOCOL_VERSION,
        type: 'sandbox:step-result',
        channelNonce: activeNonce,
        runId: activeRunId,
        seq: outSeq,
        stepId: failedStep,
        status: 'failed',
        durationMs: 0,
        errorCode: 'TRIAL_WORKER_CRASHED',
        errorMessage: sanitizeTrialErrorMessage(ev.message || '隔离 Worker 异常退出。'),
      })
    } else {
      sendToHost({
        protocolVersion: TRIAL_PROTOCOL_VERSION,
        type: 'sandbox:fatal',
        channelNonce: activeNonce,
        runId: activeRunId,
        seq: outSeq,
        errorCode: 'TRIAL_WORKER_CRASHED',
        errorMessage: sanitizeTrialErrorMessage(ev.message || '隔离 Worker 启动失败。'),
      })
    }
  }
  w.postMessage({
    type: 'worker:init',
    channelNonce: activeNonce,
    runId: activeRunId,
  })
}

window.addEventListener('message', (ev: MessageEvent<unknown>) => {
  // Accept handshake strictly once from the embedding parent window with a transferred MessagePort.
  if (port || ev.source !== window.parent) return
  const data = ev.data as Partial<HostInitMessage> | null
  const transferred = ev.ports?.[0]
  if (
    !data ||
    data.type !== 'trial:init' ||
    data.protocolVersion !== TRIAL_PROTOCOL_VERSION ||
    typeof data.channelNonce !== 'string' ||
    !data.channelNonce ||
    typeof data.runId !== 'string' ||
    !data.runId ||
    !transferred
  ) {
    return
  }

  activeNonce = data.channelNonce
  activeRunId = data.runId
  port = transferred
  outSeq = 0
  terminated = false

  port.onmessage = (portEv: MessageEvent<unknown>) => {
    const checked = validateHostToSandboxMessage(portEv.data, activeNonce, activeRunId)
    if (!checked.ok) {
      outSeq += 1
      sendToHost({
        protocolVersion: TRIAL_PROTOCOL_VERSION,
        type: 'sandbox:fatal',
        channelNonce: activeNonce,
        runId: activeRunId,
        seq: outSeq,
        errorCode: checked.code,
        errorMessage: checked.reason,
      })
      return
    }
    if (checked.message.type === 'trial:cancel') {
      shutdown()
      return
    }
    if (!worker) {
      startWorker()
    }
    activeStepId = checked.message.stepId
    const effectiveTimeoutMs = Math.max(
      1,
      Math.min(checked.message.timeoutMs ?? TRIAL_LIMITS.stepTimeoutMs, TRIAL_LIMITS.stepTimeoutMs),
    )
    clearStepTimer()
    activeStepTimer = setTimeout(() => {
      const timedStep = activeStepId
      activeStepId = ''
      teardownWorker()
      if (timedStep) {
        outSeq += 1
        sendToHost({
          protocolVersion: TRIAL_PROTOCOL_VERSION,
          type: 'sandbox:step-result',
          channelNonce: activeNonce,
          runId: activeRunId,
          seq: outSeq,
          stepId: timedStep,
          status: 'timed_out',
          durationMs: effectiveTimeoutMs,
          errorCode: 'TRIAL_STEP_TIMEOUT',
          errorMessage: `步骤执行超过单步预算（${effectiveTimeoutMs}ms），已强制终止隔离 Worker。`,
        })
      }
    }, effectiveTimeoutMs)
    worker?.postMessage(checked.message)
  }

  port.start()
  try {
    startWorker()
  } catch (err) {
    outSeq += 1
    sendToHost({
      protocolVersion: TRIAL_PROTOCOL_VERSION,
      type: 'sandbox:fatal',
      channelNonce: activeNonce,
      runId: activeRunId,
      seq: outSeq,
      errorCode: 'TRIAL_WORKER_UNAVAILABLE',
      errorMessage: sanitizeTrialErrorMessage(err),
    })
  }
})

window.addEventListener('beforeunload', () => {
  shutdown()
})
