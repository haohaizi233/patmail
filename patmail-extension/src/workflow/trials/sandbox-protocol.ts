// Strict host <-> sandbox protocol validation & error sanitization for Phase 14.8.
// Rejects forged runId, wrong channelNonce, out-of-order/duplicate seq, oversized payloads,
// and unknown message types.

import { TRIAL_PROTOCOL_VERSION, type TrialArtifactPreview, type TrialStepStatus } from './contracts'
import { TRIAL_LIMITS, utf8ByteLength } from './limits'

export interface HostInitMessage {
  readonly protocolVersion: typeof TRIAL_PROTOCOL_VERSION
  readonly type: 'trial:init'
  readonly channelNonce: string
  readonly runId: string
}

export interface HostExecuteStepMessage {
  readonly protocolVersion: typeof TRIAL_PROTOCOL_VERSION
  readonly type: 'trial:exec-step'
  readonly channelNonce: string
  readonly runId: string
  readonly seq: number
  readonly stepId: string
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly mode: 'pure-local' | 'fixture' | 'artifact-preview' | 'manual-pause'
  readonly params: Record<string, unknown>
  readonly fixtureId?: string
  readonly timeoutMs?: number
  readonly testHookMode?: 'infinite-loop' | 'slow-step' | 'escape-probe'
}

export interface HostCancelMessage {
  readonly protocolVersion: typeof TRIAL_PROTOCOL_VERSION
  readonly type: 'trial:cancel'
  readonly channelNonce: string
  readonly runId: string
  readonly seq: number
}

export type HostToSandboxMessage = HostExecuteStepMessage | HostCancelMessage

export interface SandboxReadyMessage {
  readonly protocolVersion: typeof TRIAL_PROTOCOL_VERSION
  readonly type: 'sandbox:ready'
  readonly channelNonce: string
  readonly runId: string
  readonly seq: number
}

export interface SandboxStepResultMessage {
  readonly protocolVersion: typeof TRIAL_PROTOCOL_VERSION
  readonly type: 'sandbox:step-result'
  readonly channelNonce: string
  readonly runId: string
  readonly seq: number
  readonly stepId: string
  readonly status: Extract<TrialStepStatus, 'succeeded' | 'failed' | 'timed_out'>
  readonly durationMs: number
  readonly output?: unknown
  readonly artifactPreview?: TrialArtifactPreview
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly simulation?: boolean
  readonly probeReport?: Readonly<Record<string, boolean>>
}

export interface SandboxFatalMessage {
  readonly protocolVersion: typeof TRIAL_PROTOCOL_VERSION
  readonly type: 'sandbox:fatal'
  readonly channelNonce: string
  readonly runId: string
  readonly seq: number
  readonly errorCode: string
  readonly errorMessage: string
}

export type SandboxToHostMessage =
  | SandboxReadyMessage
  | SandboxStepResultMessage
  | SandboxFatalMessage

export function sanitizeTrialErrorMessage(raw: unknown, maxLength = 240): string {
  const text =
    typeof raw === 'string'
      ? raw
      : raw instanceof Error
        ? raw.message
        : typeof raw === 'number' || typeof raw === 'boolean'
          ? String(raw)
          : ''
  // Strip stack traces, URLs, query strings, and potential token-like fragments.
  const firstLine = text.split(/\r?\n/)[0] ?? ''
  const scrubbed = firstLine
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/cookie[=:]\s*[^\s;"']+/gi, 'cookie=[redacted]')
    .trim()
    .split('')
    .filter(ch => {
      const code = ch.charCodeAt(0)
      return code >= 0x20 && code !== 0x7f
    })
    .join('')
  const safe = scrubbed || '试运行步骤执行失败。'
  return safe.length > maxLength ? `${safe.slice(0, maxLength)}…` : safe
}

export interface ExpectedInboundContext {
  readonly channelNonce: string
  readonly runId: string
  readonly lastSeq: number
  readonly expectedStepId?: string
  readonly terminal?: boolean
}

export function validateSandboxToHostMessage(
  raw: unknown,
  expected: ExpectedInboundContext,
):
  | { ok: true; message: SandboxToHostMessage }
  | { ok: false; code: string; reason: string } {
  if (expected.terminal) {
    return { ok: false, code: 'TRIAL_PROTO_LATE_MESSAGE', reason: '会话已终态，忽略晚到沙箱消息。' }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, code: 'TRIAL_PROTO_INVALID_SHAPE', reason: '沙箱消息格式非法。' }
  }
  let serialized = ''
  try {
    serialized = JSON.stringify(raw)
  } catch {
    return { ok: false, code: 'TRIAL_PROTO_UNSERIALIZABLE', reason: '沙箱消息无法序列化。' }
  }
  if (utf8ByteLength(serialized) > TRIAL_LIMITS.maxProtocolMessageBytes) {
    return { ok: false, code: 'TRIAL_PROTO_OVERSIZED', reason: '沙箱消息超过协议体积上限。' }
  }

  const msg = raw as Record<string, unknown>
  if (msg.protocolVersion !== TRIAL_PROTOCOL_VERSION) {
    return { ok: false, code: 'TRIAL_PROTO_VERSION_MISMATCH', reason: '沙箱协议版本不匹配。' }
  }
  if (typeof msg.channelNonce !== 'string' || msg.channelNonce !== expected.channelNonce) {
    return { ok: false, code: 'TRIAL_PROTO_NONCE_MISMATCH', reason: '沙箱通道 nonce 校验失败。' }
  }
  if (typeof msg.runId !== 'string' || msg.runId !== expected.runId) {
    return { ok: false, code: 'TRIAL_PROTO_RUNID_MISMATCH', reason: '沙箱 runId 校验失败。' }
  }
  if (typeof msg.seq !== 'number' || !Number.isInteger(msg.seq) || msg.seq <= expected.lastSeq) {
    return { ok: false, code: 'TRIAL_PROTO_BAD_SEQ', reason: '沙箱消息序号重复或乱序。' }
  }

  const type = msg.type
  if (type === 'sandbox:ready') {
    return {
      ok: true,
      message: {
        protocolVersion: TRIAL_PROTOCOL_VERSION,
        type: 'sandbox:ready',
        channelNonce: msg.channelNonce,
        runId: msg.runId,
        seq: msg.seq,
      },
    }
  }
  if (type === 'sandbox:fatal') {
    return {
      ok: true,
      message: {
        protocolVersion: TRIAL_PROTOCOL_VERSION,
        type: 'sandbox:fatal',
        channelNonce: msg.channelNonce,
        runId: msg.runId,
        seq: msg.seq,
        errorCode: typeof msg.errorCode === 'string' ? msg.errorCode.slice(0, 64) : 'TRIAL_SANDBOX_FATAL',
        errorMessage: sanitizeTrialErrorMessage(msg.errorMessage),
      },
    }
  }
  if (type === 'sandbox:step-result') {
    if (typeof msg.stepId !== 'string' || !msg.stepId) {
      return { ok: false, code: 'TRIAL_PROTO_BAD_STEP', reason: '沙箱步骤结果缺少 stepId。' }
    }
    if (expected.expectedStepId && msg.stepId !== expected.expectedStepId) {
      return { ok: false, code: 'TRIAL_PROTO_STEP_MISMATCH', reason: '沙箱步骤结果 stepId 与当前步骤不匹配。' }
    }
    if (msg.status !== 'succeeded' && msg.status !== 'failed' && msg.status !== 'timed_out') {
      return { ok: false, code: 'TRIAL_PROTO_BAD_STATUS', reason: '沙箱步骤状态非法。' }
    }
    const durationMs =
      typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs) && msg.durationMs >= 0
        ? Math.min(msg.durationMs, TRIAL_LIMITS.sessionTimeoutMs)
        : 0
    return {
      ok: true,
      message: {
        protocolVersion: TRIAL_PROTOCOL_VERSION,
        type: 'sandbox:step-result',
        channelNonce: msg.channelNonce,
        runId: msg.runId,
        seq: msg.seq,
        stepId: msg.stepId,
        status: msg.status,
        durationMs,
        ...(msg.output !== undefined ? { output: msg.output } : {}),
        ...(msg.artifactPreview !== undefined
          ? { artifactPreview: msg.artifactPreview as TrialArtifactPreview }
          : {}),
        ...(typeof msg.errorCode === 'string' ? { errorCode: msg.errorCode.slice(0, 64) } : {}),
        ...(msg.errorMessage !== undefined ? { errorMessage: sanitizeTrialErrorMessage(msg.errorMessage) } : {}),
        ...(typeof msg.simulation === 'boolean' ? { simulation: msg.simulation } : {}),
        ...(msg.probeReport && typeof msg.probeReport === 'object'
          ? { probeReport: msg.probeReport as Record<string, boolean> }
          : {}),
      },
    }
  }
  return { ok: false, code: 'TRIAL_PROTO_UNKNOWN_TYPE', reason: '未知的沙箱消息类型。' }
}

export function validateHostToSandboxMessage(
  raw: unknown,
  expectedChannelNonce: string,
  expectedRunId: string,
): { ok: true; message: HostToSandboxMessage } | { ok: false; code: string; reason: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, code: 'TRIAL_PROTO_INVALID_SHAPE', reason: '宿主消息格式非法。' }
  }
  let serialized = ''
  try {
    serialized = JSON.stringify(raw)
  } catch {
    return { ok: false, code: 'TRIAL_PROTO_UNSERIALIZABLE', reason: '宿主消息无法序列化。' }
  }
  if (utf8ByteLength(serialized) > TRIAL_LIMITS.maxProtocolMessageBytes) {
    return { ok: false, code: 'TRIAL_PROTO_OVERSIZED', reason: '宿主消息超过协议体积上限。' }
  }
  const msg = raw as Record<string, unknown>
  if (msg.protocolVersion !== TRIAL_PROTOCOL_VERSION) {
    return { ok: false, code: 'TRIAL_PROTO_VERSION_MISMATCH', reason: '宿主协议版本不匹配。' }
  }
  if (msg.channelNonce !== expectedChannelNonce || msg.runId !== expectedRunId) {
    return { ok: false, code: 'TRIAL_PROTO_AUTH_MISMATCH', reason: '宿主会话凭证校验失败。' }
  }
  if (typeof msg.seq !== 'number' || !Number.isInteger(msg.seq) || msg.seq < 1) {
    return { ok: false, code: 'TRIAL_PROTO_BAD_SEQ', reason: '宿主消息序号非法。' }
  }
  if (msg.type === 'trial:cancel') {
    return {
      ok: true,
      message: {
        protocolVersion: TRIAL_PROTOCOL_VERSION,
        type: 'trial:cancel',
        channelNonce: expectedChannelNonce,
        runId: expectedRunId,
        seq: msg.seq,
      },
    }
  }
  if (msg.type === 'trial:exec-step') {
    if (
      typeof msg.stepId !== 'string' ||
      typeof msg.capabilityId !== 'string' ||
      typeof msg.capabilityVersion !== 'number' ||
      (msg.mode !== 'pure-local' &&
        msg.mode !== 'fixture' &&
        msg.mode !== 'artifact-preview' &&
        msg.mode !== 'manual-pause')
    ) {
      return { ok: false, code: 'TRIAL_PROTO_INVALID_STEP', reason: '步骤执行指令字段非法。' }
    }
    return {
      ok: true,
      message: {
        protocolVersion: TRIAL_PROTOCOL_VERSION,
        type: 'trial:exec-step',
        channelNonce: expectedChannelNonce,
        runId: expectedRunId,
        seq: msg.seq,
        stepId: msg.stepId,
        capabilityId: msg.capabilityId,
        capabilityVersion: msg.capabilityVersion,
        mode: msg.mode,
        params:
          msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
            ? (msg.params as Record<string, unknown>)
            : {},
        ...(typeof msg.fixtureId === 'string' ? { fixtureId: msg.fixtureId } : {}),
        ...(typeof msg.timeoutMs === 'number' &&
        Number.isFinite(msg.timeoutMs) &&
        msg.timeoutMs > 0
          ? { timeoutMs: Math.max(1, Math.min(Math.floor(msg.timeoutMs), TRIAL_LIMITS.stepTimeoutMs)) }
          : {}),
        ...(msg.testHookMode === 'infinite-loop' ||
        msg.testHookMode === 'slow-step' ||
        msg.testHookMode === 'escape-probe'
          ? { testHookMode: msg.testHookMode }
          : {}),
      },
    }
  }
  return { ok: false, code: 'TRIAL_PROTO_UNKNOWN_TYPE', reason: '未知的宿主消息类型。' }
}
