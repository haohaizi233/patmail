// Host-side transport for the isolated MV3 sandbox iframe (trial-sandbox.html).
// Uses MessageChannel + random channelNonce + monotonic seq + strict source/runId validation.
// Supports injecting deterministic transports in unit tests while using the real iframe+Worker in Chromium.

import { TRIAL_PROTOCOL_VERSION } from '../../workflow/trials/contracts'
import { measureSerializedUtf8Bytes, TRIAL_LIMITS } from '../../workflow/trials/limits'
import {
  validateSandboxToHostMessage,
  type HostExecuteStepMessage,
  type SandboxStepResultMessage,
} from '../../workflow/trials/sandbox-protocol'

export interface TrialSandboxStepRequest {
  readonly stepId: string
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly mode: 'pure-local' | 'fixture' | 'artifact-preview' | 'manual-pause'
  readonly params: Record<string, unknown>
  readonly fixtureId?: string
  readonly timeoutMs?: number
  readonly testHookMode?: 'infinite-loop' | 'slow-step' | 'escape-probe'
}

let activeTransportsCount = 0
let activeIframesCount = 0

export function getSandboxHostCounters(): { activeTransports: number; activeIframes: number } {
  return {
    activeTransports: activeTransportsCount,
    activeIframes: activeIframesCount,
  }
}

export interface TrialSandboxTransport {
  readonly ready: () => Promise<void>
  readonly executeStep: (req: TrialSandboxStepRequest) => Promise<SandboxStepResultMessage>
  readonly cancel: () => void
  readonly destroy: () => void
  readonly isDestroyed: () => boolean
}

export interface CreateIframeSandboxTransportOptions {
  readonly runId: string
  readonly channelNonce: string
  readonly sandboxUrl?: string
  readonly readyTimeoutMs?: number
  readonly onProtocolRejected?: (code: string, reason: string) => void
}

function generateNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  }
  return `n_${Date.now()}_${Math.random().toString(36).slice(2)}`
}

export function createTrialRunId(): string {
  return `tr_${Date.now().toString(36)}_${generateNonce().slice(0, 12)}`
}

export function createTrialNonce(): string {
  return generateNonce()
}

export function createIframeSandboxTransport(
  options: CreateIframeSandboxTransportOptions,
): TrialSandboxTransport {
  const { runId, channelNonce } = options
  const sandboxUrl = options.sandboxUrl ?? './trial-sandbox.html'
  const readyTimeoutMs = options.readyTimeoutMs ?? 5_000

  let iframe: HTMLIFrameElement | null = null
  let port: MessagePort | null = null
  let destroyed = false
  let trackedTransport = false
  let trackedIframe = false
  let outSeq = 0
  let lastInSeq = 0
  let expectedStepId: string | undefined
  let readyTimer: ReturnType<typeof setTimeout> | null = null
  let stepTimer: ReturnType<typeof setTimeout> | null = null
  let readyResolve: (() => void) | null = null
  let readyReject: ((err: Error) => void) | null = null
  let stepResolve: ((res: SandboxStepResultMessage) => void) | null = null
  let stepReject: ((err: Error) => void) | null = null
  let readyDone = false

  const clearTimers = () => {
    if (readyTimer !== null) {
      clearTimeout(readyTimer)
      readyTimer = null
    }
    if (stepTimer !== null) {
      clearTimeout(stepTimer)
      stepTimer = null
    }
  }

  const settlePendingStep = (res: SandboxStepResultMessage) => {
    if (!stepResolve) return
    const resolve = stepResolve
    stepResolve = null
    stepReject = null
    expectedStepId = undefined
    if (stepTimer !== null) {
      clearTimeout(stepTimer)
      stepTimer = null
    }
    resolve(res)
  }

  const rejectPending = (message: string) => {
    if (readyReject && !readyDone) {
      readyDone = true
      const rj = readyReject
      readyResolve = null
      readyReject = null
      rj(new Error(message))
    }
    if (stepReject) {
      const rj = stepReject
      stepResolve = null
      stepReject = null
      expectedStepId = undefined
      rj(new Error(message))
    }
  }

  const destroy = () => {
    if (destroyed) return
    destroyed = true
    if (trackedTransport) {
      trackedTransport = false
      activeTransportsCount = Math.max(0, activeTransportsCount - 1)
    }
    clearTimers()
    if (port) {
      try {
        outSeq += 1
        port.postMessage({
          protocolVersion: TRIAL_PROTOCOL_VERSION,
          type: 'trial:cancel',
          channelNonce,
          runId,
          seq: outSeq,
        })
      } catch {
        // Ignore post errors
      }
      try {
        port.onmessage = null
        port.close()
      } catch {
        // Ignore close errors
      }
      port = null
    }
    if (iframe) {
      try {
        iframe.onload = null
        iframe.remove()
      } catch {
        // Ignore remove errors
      }
      iframe = null
    }
    if (trackedIframe) {
      trackedIframe = false
      activeIframesCount = Math.max(0, activeIframesCount - 1)
    }
    rejectPending('沙箱已销毁。')
  }

  const readyPromise = new Promise<void>((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })

  if (typeof document === 'undefined' || typeof MessageChannel === 'undefined') {
    rejectPending('当前环境不支持隔离沙箱 iframe/MessageChannel。')
  } else {
    const el = document.createElement('iframe')
    el.setAttribute('sandbox', 'allow-scripts')
    el.setAttribute('aria-hidden', 'true')
    el.setAttribute('tabindex', '-1')
    el.setAttribute('data-testid', 'trial-sandbox-iframe')
    el.style.position = 'fixed'
    el.style.width = '0'
    el.style.height = '0'
    el.style.border = '0'
    el.style.visibility = 'hidden'
    el.style.pointerEvents = 'none'
    el.src = sandboxUrl
    iframe = el

    const channel = new MessageChannel()
    port = channel.port1
    port.onmessage = (ev: MessageEvent<unknown>) => {
      const validated = validateSandboxToHostMessage(ev.data, {
        channelNonce,
        runId,
        lastSeq: lastInSeq,
        expectedStepId,
        terminal: destroyed,
      })
      if (!validated.ok) {
        options.onProtocolRejected?.(validated.code, validated.reason)
        return
      }
      lastInSeq = validated.message.seq
      if (validated.message.type === 'sandbox:ready') {
        if (!readyDone) {
          readyDone = true
          if (readyTimer !== null) {
            clearTimeout(readyTimer)
            readyTimer = null
          }
          readyResolve?.()
          readyResolve = null
          readyReject = null
        }
        return
      }
      if (validated.message.type === 'sandbox:fatal') {
        rejectPending(validated.message.errorMessage)
        destroy()
        return
      }
      if (validated.message.type === 'sandbox:step-result') {
        settlePendingStep(validated.message)
      }
    }
    port.start()

    el.onload = () => {
      if (destroyed || !el.contentWindow) return
      try {
        el.contentWindow.postMessage(
          {
            protocolVersion: TRIAL_PROTOCOL_VERSION,
            type: 'trial:init',
            channelNonce,
            runId,
          },
          '*',
          [channel.port2],
        )
      } catch {
        rejectPending('沙箱初始化握手失败。')
        destroy()
      }
    }

    readyTimer = setTimeout(() => {
      if (!readyDone) {
        rejectPending('沙箱初始化超时。')
        destroy()
      }
    }, readyTimeoutMs)

    document.body.appendChild(el)
    trackedTransport = true
    trackedIframe = true
    activeTransportsCount += 1
    activeIframesCount += 1
  }

  return {
    ready: () => readyPromise,
    executeStep(req) {
      if (destroyed || !port) {
        return Promise.reject(new Error('沙箱已关闭，无法执行步骤。'))
      }
      const effectiveStepMs = Math.max(
        1,
        Math.min(Math.floor(req.timeoutMs ?? TRIAL_LIMITS.stepTimeoutMs), TRIAL_LIMITS.stepTimeoutMs),
      )
      return new Promise<SandboxStepResultMessage>((resolve, reject) => {
        expectedStepId = req.stepId
        stepResolve = resolve
        stepReject = reject
        outSeq += 1
        const msg: HostExecuteStepMessage = {
          protocolVersion: TRIAL_PROTOCOL_VERSION,
          type: 'trial:exec-step',
          channelNonce,
          runId,
          seq: outSeq,
          stepId: req.stepId,
          capabilityId: req.capabilityId,
          capabilityVersion: req.capabilityVersion,
          mode: req.mode,
          params: req.params,
          timeoutMs: effectiveStepMs,
          ...(req.fixtureId ? { fixtureId: req.fixtureId } : {}),
          ...(req.testHookMode ? { testHookMode: req.testHookMode } : {}),
        }
        const msgSize = measureSerializedUtf8Bytes(msg)
        if (!msgSize.ok || msgSize.bytes > TRIAL_LIMITS.maxProtocolMessageBytes) {
          stepResolve = null
          stepReject = null
          expectedStepId = undefined
          reject(new Error(`向沙箱发送的消息超过协议体积上限（最大 ${Math.floor(TRIAL_LIMITS.maxProtocolMessageBytes / 1024)} KiB）。`))
          return
        }
        stepTimer = setTimeout(() => {
          const timeoutMsg: SandboxStepResultMessage = {
            protocolVersion: TRIAL_PROTOCOL_VERSION,
            type: 'sandbox:step-result',
            channelNonce,
            runId,
            seq: lastInSeq + 1,
            stepId: req.stepId,
            status: 'timed_out',
            durationMs: effectiveStepMs + 250,
            errorCode: 'TRIAL_STEP_TIMEOUT',
            errorMessage: `步骤执行超时（>${effectiveStepMs}ms），宿主已强制销毁沙箱。`,
          }
          settlePendingStep(timeoutMsg)
          destroy()
        }, effectiveStepMs + 250)
        try {
          port?.postMessage(msg)
        } catch {
          rejectPending('向沙箱发送步骤指令失败。')
          destroy()
        }
      })
    },
    cancel: () => destroy(),
    destroy,
    isDestroyed: () => destroyed,
  }
}
