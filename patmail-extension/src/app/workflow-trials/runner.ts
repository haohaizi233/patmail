// Phase 14.8-R controlled trial runner & state machine.
// State machine: ready -> running -> waiting_confirmation -> running -> terminal.
// Enforces independent aggregate input validation (R06), one-shot terminal gate,
// synchronous post-await authorization checks on EVERY step including final step (R05a),
// host monotonic deadlines (R05b), live memory budget ledger with DAG release (R08),
// manual pause single-use token, idempotent cancel/revoke, and full resource cleanup.

import type {
  TrialArtifactPreview,
  TrialDiagnostic,
  TrialManualPrompt,
  TrialPlan,
  TrialRunStatus,
  TrialRunSummary,
  TrialStepTrace,
} from '../../workflow/trials/contracts'
import {
  checkValueBudget,
  computeStepLastConsumerIndex,
  createTrialMemoryBudgetLedger,
  measureSerializedUtf8Bytes,
  TRIAL_LIMITS,
  validateTrialRuntimeInputs,
} from '../../workflow/trials/limits'
import { resolveTrialStepParams, validateTrialStepOutput } from '../../workflow/trials/resolver'
import { sanitizeTrialErrorMessage } from '../../workflow/trials/sandbox-protocol'
import { buildOutputPreview, buildTrialRunSummary, createInitialTraces } from '../../workflow/trials/trace'
import {
  createIframeSandboxTransport,
  createTrialNonce,
  createTrialRunId,
  getSandboxHostCounters,
  type TrialSandboxTransport,
} from './sandbox-host'
import {
  mintRunnerTrialEvidence,
  revokeRunnerTrialEvidenceToken,
  type RunnerTrialEvidenceOwner,
  type RunnerTrialEvidenceToken,
} from './evidence-registry'

const TERMINAL_STATUSES = new Set<TrialRunStatus>([
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'revoked',
  'rejected',
])

let activeRunsCount = 0

export function getTrialRuntimeResourceCounters(): {
  activeRuns: number
  activeTransports: number
  activeIframes: number
} {
  const host = getSandboxHostCounters()
  return {
    activeRuns: activeRunsCount,
    activeTransports: host.activeTransports,
    activeIframes: host.activeIframes,
  }
}

export interface TrialRunCallbacks {
  readonly onUpdate?: (snapshot: TrialRunSnapshot) => void
  readonly onManualPrompt?: (prompt: TrialManualPrompt | null) => void
}

export interface TrialRunSnapshot {
  readonly runId: string
  readonly status: TrialRunStatus
  readonly startedAt: string | null
  readonly finishedAt: string | null
  readonly durationMs: number | null
  readonly completedSteps: number
  readonly totalSteps: number
  readonly retainedBytes?: number
  readonly peakRetainedBytes?: number
  readonly steps: readonly TrialStepTrace[]
  readonly artifactPreviews: readonly TrialArtifactPreview[]
  readonly diagnostics: readonly TrialDiagnostic[]
  readonly manualPrompt: TrialManualPrompt | null
  readonly summary: TrialRunSummary | null
  readonly terminationReason?: string
}

export interface RunTrialOptions {
  readonly plan: TrialPlan
  readonly runtimeInputs: Readonly<Record<string, unknown>>
  readonly isScopeStillValid: () => boolean
  readonly createTransport?: (args: { runId: string; channelNonce: string }) => TrialSandboxTransport
  readonly callbacks?: TrialRunCallbacks
  readonly stepTestHookMode?: 'infinite-loop' | 'slow-step' | 'escape-probe'
  readonly stepTimeoutMs?: number
  readonly manualConfirmTimeoutMs?: number
  readonly chainTimeoutMs?: number
  readonly sessionTimeoutMs?: number
  readonly maxTotalRetainedBytes?: number
  readonly now?: () => number
  readonly evidenceOwner?: RunnerTrialEvidenceOwner
}

export interface ActiveTrialHandle {
  readonly runId: string
  readonly done: Promise<TrialRunSummary>
  readonly cancel: (reason?: string) => void
  readonly revoke: (reason?: string) => void
  readonly resolveManualConfirm: (args: {
    runId: string
    stepId: string
    promptToken: string
    approved: boolean
    note?: string
  }) => boolean
  readonly getVerifiedEvidenceToken: () => RunnerTrialEvidenceToken | null
  readonly disposeEvidenceToken: () => void
}

function collectDownstreamRequiredRecordFields(
  plan: TrialPlan,
  stepId: string,
  runtimeInputs: Readonly<Record<string, unknown>>,
): string[] {
  const fields = new Set<string>()
  const currentStep = plan.steps.find(s => s.stepId === stepId)
  const declared = currentStep?.declaredOutputItemFields?.records
  if (declared) {
    for (const f of declared) {
      if (f && f.trim()) fields.add(f.trim())
    }
  }
  for (const candidate of plan.steps) {
    if (candidate.capabilityId !== 'data.filter-records' && candidate.capabilityId !== 'data.deduplicate-records') {
      continue
    }
    const recBinding = candidate.bindings.records
    if (!recBinding || recBinding.source !== 'step' || recBinding.stepId !== stepId || recBinding.path !== 'records') {
      continue
    }
    const fieldBinding =
      candidate.capabilityId === 'data.filter-records' ? candidate.bindings.field : candidate.bindings.keyField
    if (fieldBinding?.source === 'const' && typeof fieldBinding.value === 'string' && fieldBinding.value.trim()) {
      fields.add(fieldBinding.value.trim())
    } else if (fieldBinding?.source === 'input') {
      const inputVal = runtimeInputs[fieldBinding.name]
      if (typeof inputVal === 'string' && inputVal.trim()) {
        fields.add(inputVal.trim())
      }
    }
  }
  return [...fields]
}

export function startControlledTrial(options: RunTrialOptions): ActiveTrialHandle {
  const { plan, isScopeStillValid, callbacks } = options
  const now = options.now ?? (() => performance.now())
  const runId = createTrialRunId()
  const channelNonce = createTrialNonce()
  const stepTimeoutMs = options.stepTimeoutMs ?? TRIAL_LIMITS.stepTimeoutMs
  const confirmTimeoutMs = options.manualConfirmTimeoutMs ?? TRIAL_LIMITS.manualConfirmTimeoutMs
  const chainTimeoutMs = options.chainTimeoutMs ?? TRIAL_LIMITS.chainTimeoutMs
  const sessionTimeoutMs = options.sessionTimeoutMs ?? TRIAL_LIMITS.sessionTimeoutMs
  const maxTotalRetainedBytes = options.maxTotalRetainedBytes ?? TRIAL_LIMITS.maxTotalRetainedBytes

  activeRunsCount += 1
  let trackedRun = true
  let status: TrialRunStatus = 'ready'
  let startedAt: string | null = null
  let finishedAt: string | null = null
  let startedMs = 0
  let terminationReason: string | undefined
  let traces: TrialStepTrace[] = createInitialTraces(plan)
  const artifactPreviews: TrialArtifactPreview[] = []
  const diagnostics: TrialDiagnostic[] = [...plan.diagnostics]
  let manualPrompt: TrialManualPrompt | null = null
  let manualResolver: ((decision: { approved: boolean; note?: string; reason?: string }) => void) | null = null
  let manualTimer: ReturnType<typeof setTimeout> | null = null
  let stepDeadlineTimer: ReturnType<typeof setTimeout> | null = null
  let sessionTimer: ReturnType<typeof setTimeout> | null = null
  let scopeMonitorTimer: ReturnType<typeof setInterval> | null = null
  let transport: TrialSandboxTransport | null = null
  let finalSummary: TrialRunSummary | null = null
  let verifiedEvidenceToken: RunnerTrialEvidenceToken | null = null
  const manualConfirmedStepIds = new Set<string>()
  const usedPromptTokens = new Set<string>()
  const stepOutputs = new Map<string, unknown>()
  const completedStepIds = new Set<string>()
  const ledger = createTrialMemoryBudgetLedger(maxTotalRetainedBytes)
  const lastConsumerIndex = computeStepLastConsumerIndex(plan)
  const optionalInputNames = new Set(plan.inputs.filter(inp => !inp.required).map(inp => inp.name))
  const terminalListeners = new Set<() => void>()

  const isTerminal = () => TERMINAL_STATUSES.has(status)

  const clearStepDeadlineTimer = () => {
    if (stepDeadlineTimer !== null) {
      clearTimeout(stepDeadlineTimer)
      stepDeadlineTimer = null
    }
  }

  const clearTimers = () => {
    if (manualTimer !== null) {
      clearTimeout(manualTimer)
      manualTimer = null
    }
    clearStepDeadlineTimer()
    if (sessionTimer !== null) {
      clearTimeout(sessionTimer)
      sessionTimer = null
    }
    if (scopeMonitorTimer !== null) {
      clearInterval(scopeMonitorTimer)
      scopeMonitorTimer = null
    }
  }

  const notifyTerminalListeners = () => {
    for (const listener of [...terminalListeners]) {
      terminalListeners.delete(listener)
      try {
        listener()
      } catch {
        // Ignore listener errors
      }
    }
  }

  const raceWithTerminal = <T>(promise: Promise<T>): Promise<{ aborted: true } | { aborted: false; value: T }> => {
    if (isTerminal()) return Promise.resolve({ aborted: true })
    return new Promise((resolve, reject) => {
      let settled = false
      const onTerminal = () => {
        if (settled) return
        settled = true
        resolve({ aborted: true })
      }
      terminalListeners.add(onTerminal)
      promise.then(
        value => {
          terminalListeners.delete(onTerminal)
          if (settled) return
          settled = true
          resolve({ aborted: false, value })
        },
        err => {
          terminalListeners.delete(onTerminal)
          if (settled) return
          settled = true
          reject(err instanceof Error ? err : new Error(sanitizeTrialErrorMessage(err)))
        },
      )
    })
  }

  const emitSnapshot = () => {
    if (!isTerminal() && !isScopeStillValid()) {
      return
    }
    const durationMs = startedMs ? Math.max(0, Math.round(now() - startedMs)) : null
    const snap = ledger.snapshot()
    callbacks?.onUpdate?.({
      runId,
      status,
      startedAt,
      finishedAt,
      durationMs,
      completedSteps: traces.filter(t => t.status === 'succeeded').length,
      totalSteps: traces.length,
      retainedBytes: finalSummary?.retainedBytes ?? snap.currentRetainedBytes,
      peakRetainedBytes: finalSummary?.peakRetainedBytes ?? snap.peakRetainedBytes,
      steps: traces.map(t => ({ ...t })),
      artifactPreviews: [...artifactPreviews],
      diagnostics: [...diagnostics],
      manualPrompt: manualPrompt ? { ...manualPrompt } : null,
      summary: finalSummary,
      ...(terminationReason ? { terminationReason } : {}),
    })
  }

  const destroyTransport = () => {
    if (transport) {
      try {
        transport.destroy()
      } catch {
        // Ignore teardown errors
      }
      transport = null
    }
  }

  const skipRemainingFrom = (fromIndex: number, reason: string) => {
    for (let j = fromIndex; j < traces.length; j += 1) {
      if (
        traces[j].status === 'pending' ||
        traces[j].status === 'running' ||
        traces[j].status === 'waiting_confirmation'
      ) {
        traces[j] = {
          ...traces[j],
          status: 'skipped',
          finishedAt: new Date().toISOString(),
          outputSummary: '已跳过',
          errorMessage: reason,
        }
      }
    }
  }

  const releaseConsumedOutputsUpTo = (stepIndex: number) => {
    for (const [depId] of stepOutputs) {
      const lastIdx = lastConsumerIndex.get(depId) ?? -1
      if (lastIdx <= stepIndex) {
        stepOutputs.delete(depId)
        ledger.releaseLiveOutput(depId)
      }
    }
  }

  const finalize = (nextStatus: TrialRunStatus, reason?: string): TrialRunSummary => {
    if (finalSummary) return finalSummary
    status = nextStatus
    terminationReason = reason
    finishedAt = new Date().toISOString()
    const durationMs = startedMs ? Math.max(0, Math.round(now() - startedMs)) : 0
    clearTimers()
    destroyTransport()
    manualPrompt = null
    callbacks?.onManualPrompt?.(null)
    if (manualResolver) {
      const r = manualResolver
      manualResolver = null
      r({ approved: false, reason: reason ?? '试运行已终止' })
    }
    const peakRetainedBytes = ledger.snapshot().peakRetainedBytes
    // Always release live memory buffers on every terminal state.
    stepOutputs.clear()
    completedStepIds.clear()
    usedPromptTokens.clear()
    ledger.releaseAllLiveOutputs()
    if (trackedRun) {
      trackedRun = false
      activeRunsCount = Math.max(0, activeRunsCount - 1)
    }
    if (nextStatus === 'revoked' || nextStatus === 'cancelled' || nextStatus === 'timed_out' || nextStatus === 'rejected') {
      artifactPreviews.length = 0
      traces = traces.map(t => ({
        ...t,
        outputSample: null,
        outputSummary: nextStatus === 'revoked' ? '会话已撤销，结果已清理' : t.outputSummary,
      }))
    }
    finalSummary = buildTrialRunSummary({
      runId,
      plan,
      status: nextStatus,
      startedAt,
      finishedAt,
      durationMs,
      steps: traces,
      artifactPreviews,
      diagnostics,
      terminationReason: reason,
      peakRetainedBytes,
    })
    if (
      nextStatus === 'succeeded' &&
      options.evidenceOwner &&
      traces.length === plan.steps.length &&
      traces.every(t => t.status === 'succeeded')
    ) {
      verifiedEvidenceToken = mintRunnerTrialEvidence({
        owner: options.evidenceOwner,
        runId,
        completedAt: finishedAt,
        trialPolicyVersion: plan.policyVersion,
        fixtureVersion: plan.fixtureVersion,
        designId: plan.designId,
        designVersion: plan.designVersion,
        designRevision: plan.designRevision,
        designContentDigest: plan.contentDigest,
        trialPlanDigest: plan.planDigest,
        graphContentId: plan.source.graphContentId,
        catalogSignature: plan.source.catalogSignature,
        rulesVersion: plan.source.rulesVersion,
        terminalStatus: 'succeeded',
        manualConfirmedStepIds: [...manualConfirmedStepIds],
        stepCapabilities: plan.steps.map(s => ({
          stepId: s.stepId,
          capabilityId: s.capabilityId,
          capabilityVersion: s.capabilityVersion,
          mode: s.mode,
          status: 'succeeded' as const,
        })),
      })
    } else if (verifiedEvidenceToken) {
      revokeRunnerTrialEvidenceToken(verifiedEvidenceToken)
      verifiedEvidenceToken = null
    } else {
      verifiedEvidenceToken = null
    }
    notifyTerminalListeners()
    emitSnapshot()
    return finalSummary
  }

  const cancel = (reason = '用户已取消试运行。') => {
    if (isTerminal()) return
    const idx = traces.findIndex(t => t.status === 'running' || t.status === 'waiting_confirmation')
    if (idx >= 0) {
      traces[idx] = { ...traces[idx], status: 'cancelled', finishedAt: new Date().toISOString(), errorMessage: reason }
      skipRemainingFrom(idx + 1, '因前序步骤取消而跳过。')
    } else {
      skipRemainingFrom(0, reason)
    }
    finalize('cancelled', reason)
  }

  const revoke = (reason = '账号或功能状态已变更，试运行已撤销并清理。') => {
    if (isTerminal()) return
    const idx = traces.findIndex(t => t.status === 'running' || t.status === 'waiting_confirmation')
    if (idx >= 0) {
      traces[idx] = {
        ...traces[idx],
        status: 'skipped',
        finishedAt: new Date().toISOString(),
        outputSample: null,
        outputSummary: '会话已撤销，结果已清理',
        errorMessage: reason,
      }
      skipRemainingFrom(idx + 1, reason)
    }
    finalize('revoked', reason)
  }

  const resolveManualConfirm: ActiveTrialHandle['resolveManualConfirm'] = args => {
    if (isTerminal() || status !== 'waiting_confirmation' || !manualPrompt || !manualResolver) return false
    if (!isScopeStillValid()) {
      revoke('人工确认前账号会话或功能开关已失效。')
      return false
    }
    if (args.runId !== runId || args.stepId !== manualPrompt.stepId) return false
    if (args.promptToken !== manualPrompt.promptToken || usedPromptTokens.has(args.promptToken)) return false
    usedPromptTokens.add(args.promptToken)
    if (manualTimer !== null) {
      clearTimeout(manualTimer)
      manualTimer = null
    }
    const r = manualResolver
    manualResolver = null
    manualPrompt = null
    callbacks?.onManualPrompt?.(null)
        if (args.approved) manualConfirmedStepIds.add(args.stepId)
        r({ approved: args.approved, note: args.note })
    return true
  }

  const done = (async (): Promise<TrialRunSummary> => {
    if (!plan.runnable || plan.steps.length === 0) {
      diagnostics.push({
        code: 'TRIAL_PLAN_NOT_RUNNABLE',
        severity: 'error',
        message: '试运行计划未通过准入或编译校验，已拒绝启动。',
      })
      return finalize('rejected', '计划不可运行。')
    }
    if (!isScopeStillValid()) {
      return finalize('revoked', '启动前账号会话或功能开关已失效。')
    }

    // Independent aggregate runtime input validation BEFORE creating transport (R06).
    const inputCheck = validateTrialRuntimeInputs(plan, options.runtimeInputs, { parseStrings: false })
    if (!inputCheck.ok) {
      const firstFieldErr = Object.values(inputCheck.fieldErrors)[0]
      const msg = inputCheck.globalError || firstFieldErr || '试运行输入校验未通过。'
      diagnostics.push({
        code: inputCheck.globalErrorCode ?? 'TRIAL_INPUT_INVALID',
        severity: 'error',
        message: msg,
      })
      return finalize('rejected', msg)
    }
    const frozenInputs = structuredClone(inputCheck.values)

    startedAt = new Date().toISOString()
    startedMs = now()
    status = 'running'
    emitSnapshot()

    sessionTimer = setTimeout(() => {
      if (!isTerminal()) {
        const idx = traces.findIndex(t => t.status === 'running' || t.status === 'waiting_confirmation')
        if (idx >= 0) {
          traces[idx] = {
            ...traces[idx],
            status: 'timed_out',
            finishedAt: new Date().toISOString(),
            errorMessage: '试运行会话超过总时长上限。',
          }
          skipRemainingFrom(idx + 1, '会话超时，后续步骤未执行。')
        }
        finalize('timed_out', `试运行会话超过上限（${sessionTimeoutMs}ms）。`)
      }
    }, sessionTimeoutMs)

    scopeMonitorTimer = setInterval(() => {
      if (!isTerminal() && !isScopeStillValid()) {
        revoke('运行中账号会话或开关变化，已强制终止试运行。')
      }
    }, 250)

    const createTransport =
      options.createTransport ??
      (({ runId: rId, channelNonce: nonce }) => createIframeSandboxTransport({ runId: rId, channelNonce: nonce }))

    let chainElapsedMs = 0
    const needsSandbox = plan.steps.some(s => s.mode !== 'manual-pause')
    if (needsSandbox) {
      try {
        transport = createTransport({ runId, channelNonce })
        const readyRace = await raceWithTerminal(transport.ready())
        if (readyRace.aborted || isTerminal()) return finalize(status, terminationReason)
        if (!isScopeStillValid()) {
          return finalize('revoked', '沙箱初始化完成后账号会话或开关已失效。')
        }
      } catch (err) {
        if (isTerminal()) return finalize(status, terminationReason)
        diagnostics.push({
          code: 'TRIAL_SANDBOX_INIT_FAILED',
          severity: 'error',
          message: sanitizeTrialErrorMessage(err),
        })
        skipRemainingFrom(0, '隔离沙箱初始化失败。')
        return finalize('failed', sanitizeTrialErrorMessage(err))
      }
    }

    for (let i = 0; i < plan.steps.length; i += 1) {
      if (isTerminal()) return finalize(status, terminationReason)
      if (!isScopeStillValid()) {
        return finalize('revoked', '步骤执行前账号会话或开关已失效。')
      }
      const remainingSessionMs = sessionTimeoutMs - (now() - startedMs)
      if (remainingSessionMs <= 0) {
        traces[i] = {
          ...traces[i],
          status: 'timed_out',
          finishedAt: new Date().toISOString(),
          errorMessage: '试运行会话超过总时长上限。',
        }
        skipRemainingFrom(i + 1, '会话超时，后续步骤未执行。')
        return finalize('timed_out', `试运行会话超过上限（${sessionTimeoutMs}ms）。`)
      }

      const step = plan.steps[i]
      if (step.mode !== 'manual-pause') {
        const remainingChainMs = chainTimeoutMs - chainElapsedMs
        if (remainingChainMs <= 0) {
          traces[i] = {
            ...traces[i],
            status: 'timed_out',
            finishedAt: new Date().toISOString(),
            errorMessage: '纯计算链超过总耗时预算。',
          }
          skipRemainingFrom(i + 1, '纯计算链超时，后续步骤已跳过。')
          return finalize('timed_out', `纯计算链超过总耗时上限（${chainTimeoutMs}ms）。`)
        }
      }

      const stepStartIso = new Date().toISOString()
      const stepStartMs = now()
      traces[i] = { ...traces[i], status: 'running', startedAt: stepStartIso }
      emitSnapshot()

      const resolved = resolveTrialStepParams(step, frozenInputs, stepOutputs, completedStepIds, optionalInputNames)
      if (!resolved.ok) {
        traces[i] = {
          ...traces[i],
          status: 'failed',
          finishedAt: new Date().toISOString(),
          durationMs: Math.round(now() - stepStartMs),
          errorCode: resolved.code,
          errorMessage: resolved.message,
          outputSummary: '参数校验失败',
        }
        diagnostics.push({
          code: resolved.code,
          severity: 'error',
          stepId: step.stepId,
          capabilityId: step.capabilityId,
          field: resolved.field,
          message: resolved.message,
        })
        skipRemainingFrom(i + 1, `前序步骤「${step.title}」参数校验失败，未执行。`)
        return finalize('failed', resolved.message)
      }

      if (step.mode === 'manual-pause') {
        status = 'waiting_confirmation'
        const token = createTrialNonce().slice(0, 16)
        const nowWallMs = Date.now()
        const effectiveConfirmMs = Math.max(1, Math.min(confirmTimeoutMs, remainingSessionMs))
        manualPrompt = {
          stepId: step.stepId,
          title: step.title,
          promptToken: token,
          note:
            typeof resolved.params.note === 'string' && resolved.params.note
              ? resolved.params.note
              : '请确认当前试运行步骤结果是否符合预期。',
          requestedAt: new Date(nowWallMs).toISOString(),
          expiresAt: new Date(nowWallMs + effectiveConfirmMs).toISOString(),
        }
        traces[i] = { ...traces[i], status: 'waiting_confirmation', outputSummary: '等待人工确认' }

        const decision = await new Promise<{ approved: boolean; note?: string; reason?: string }>(resolve => {
          manualResolver = resolve
          manualTimer = setTimeout(() => {
            if (manualResolver) {
              const r = manualResolver
              manualResolver = null
              manualPrompt = null
              callbacks?.onManualPrompt?.(null)
              r({ approved: false, reason: '人工确认等待超时。' })
            }
          }, effectiveConfirmMs)
          callbacks?.onManualPrompt?.({ ...manualPrompt! })
          emitSnapshot()
        })

        if (isTerminal()) return finalize(status, terminationReason)
        // Synchronous authorization & session deadline check after manual wait (R05a/R05b).
        if (!isScopeStillValid()) {
          return finalize('revoked', '人工确认完成后账号会话或开关已失效。')
        }
        if (now() - startedMs > sessionTimeoutMs) {
          traces[i] = {
            ...traces[i],
            status: 'timed_out',
            finishedAt: new Date().toISOString(),
            durationMs: Math.round(now() - stepStartMs),
            outputSummary: '会话总时长超时',
            errorCode: 'TRIAL_SESSION_TIMEOUT',
            errorMessage: '试运行会话超过总时长上限。',
          }
          skipRemainingFrom(i + 1, '会话超时，后续步骤未执行。')
          return finalize('timed_out', `试运行会话超过上限（${sessionTimeoutMs}ms）。`)
        }

        status = 'running'
        if (!decision.approved) {
          const isTimeout = Boolean(decision.reason?.includes('超时'))
          const msg = decision.reason ?? '用户拒绝人工核对，后续步骤未执行。'
          traces[i] = {
            ...traces[i],
            status: isTimeout ? 'timed_out' : 'failed',
            finishedAt: new Date().toISOString(),
            durationMs: Math.round(now() - stepStartMs),
            outputSummary: isTimeout ? '人工确认超时' : '人工核对已拒绝',
            outputSample: { confirmed: false },
            errorCode: isTimeout ? 'TRIAL_CONFIRM_TIMEOUT' : 'TRIAL_CONFIRM_REJECTED',
            errorMessage: msg,
          }
          diagnostics.push({
            code: isTimeout ? 'TRIAL_CONFIRM_TIMEOUT' : 'TRIAL_CONFIRM_REJECTED',
            severity: 'error',
            stepId: step.stepId,
            capabilityId: step.capabilityId,
            message: msg,
          })
          skipRemainingFrom(i + 1, msg)
          return finalize(isTimeout ? 'timed_out' : 'failed', msg)
        }
        const out = { confirmed: true, note: decision.note ?? '' }
        const preview = buildOutputPreview(out)
        if ((lastConsumerIndex.get(step.stepId) ?? -1) > i) {
          const outMeasured = measureSerializedUtf8Bytes(out)
          if (outMeasured.ok && ledger.reserveLiveOutput(step.stepId, outMeasured.bytes)) {
            stepOutputs.set(step.stepId, out)
          } else {
            traces[i] = {
              ...traces[i],
              status: 'failed',
              finishedAt: new Date().toISOString(),
              durationMs: Math.round(now() - stepStartMs),
              errorCode: 'TRIAL_MEMORY_BUDGET_EXCEEDED',
              errorMessage: '试运行累计保留内存超过上限。',
            }
            diagnostics.push({
              code: 'TRIAL_MEMORY_BUDGET_EXCEEDED',
              severity: 'error',
              stepId: step.stepId,
              capabilityId: step.capabilityId,
              message: '试运行累计保留内存超过上限。',
            })
            skipRemainingFrom(i + 1, '试运行累计保留内存超过上限，后续步骤已跳过。')
            return finalize('failed', '试运行累计保留内存超过上限。')
          }
        }
        completedStepIds.add(step.stepId)
        releaseConsumedOutputsUpTo(i)
        const previewFits = ledger.setTracePreviewBytes(step.stepId, preview.previewBytes)
        traces[i] = {
          ...traces[i],
          status: 'succeeded',
          finishedAt: new Date().toISOString(),
          durationMs: Math.round(now() - stepStartMs),
          outputSummary: preview.summary,
          outputSample: previewFits ? preview.sample : { truncated: true, reason: '累计保留预览已达上限。' },
          outputBytes: preview.bytes,
          truncated: preview.truncated || !previewFits,
        }
        emitSnapshot()
        continue
      }

      if (!transport) {
        skipRemainingFrom(i, '沙箱连接不可用。')
        return finalize('failed', '沙箱连接不可用。')
      }

      const effectiveStepBudgetMs = Math.max(
        1,
        Math.floor(Math.min(stepTimeoutMs, chainTimeoutMs - chainElapsedMs, sessionTimeoutMs - (now() - startedMs))),
      )

      try {
        clearStepDeadlineTimer()
        stepDeadlineTimer = setTimeout(() => {
          if (!isTerminal()) {
            traces[i] = {
              ...traces[i],
              status: 'timed_out',
              finishedAt: new Date().toISOString(),
              durationMs: Math.round(now() - stepStartMs),
              errorCode: 'TRIAL_STEP_TIMEOUT',
              errorMessage: `步骤执行超过预算（${effectiveStepBudgetMs}ms），宿主已强制销毁沙箱。`,
              outputSummary: '执行超时（已终止沙箱）',
              outputSample: null,
            }
            skipRemainingFrom(i + 1, '步骤超时，后续步骤已跳过。')
            finalize('timed_out', `步骤执行超过预算（${effectiveStepBudgetMs}ms）。`)
          }
        }, effectiveStepBudgetMs + 10)

        const execRace = await raceWithTerminal(
          transport.executeStep({
            stepId: step.stepId,
            capabilityId: step.capabilityId,
            capabilityVersion: step.capabilityVersion,
            mode: step.mode,
            params: resolved.params,
            timeoutMs: effectiveStepBudgetMs,
            ...(step.fixtureId ? { fixtureId: step.fixtureId } : {}),
            ...(options.stepTestHookMode ? { testHookMode: options.stepTestHookMode } : {}),
          }),
        )
        clearStepDeadlineTimer()
        if (execRace.aborted || isTerminal()) return finalize(status, terminationReason)

        // Synchronous post-await authorization check BEFORE storing any output (R05a).
        if (!isScopeStillValid()) {
          traces[i] = {
            ...traces[i],
            status: 'skipped',
            finishedAt: new Date().toISOString(),
            outputSample: null,
            outputSummary: '会话已撤销，结果已丢弃',
            errorMessage: '步骤返回前账号会话或功能开关已失效。',
          }
          skipRemainingFrom(i + 1, '会话已撤销，后续步骤未执行。')
          return finalize('revoked', '步骤返回前账号会话或功能开关已失效。')
        }

        const res = execRace.value
        // Use host monotonic clock exclusively for budget enforcement (R05b).
        const hostStepDur = Math.max(0, now() - stepStartMs)
        chainElapsedMs += hostStepDur
        const stepDur = Math.round(hostStepDur)

        if (chainElapsedMs > chainTimeoutMs) {
          traces[i] = {
            ...traces[i],
            status: 'timed_out',
            finishedAt: new Date().toISOString(),
            durationMs: stepDur,
            errorCode: 'TRIAL_CHAIN_TIMEOUT',
            errorMessage: `纯计算链超过总耗时预算（${chainTimeoutMs}ms）。`,
            outputSummary: '纯计算链超时（已终止）',
            outputSample: null,
          }
          diagnostics.push({
            code: 'TRIAL_CHAIN_TIMEOUT',
            severity: 'error',
            stepId: step.stepId,
            capabilityId: step.capabilityId,
            message: `纯计算链超过总耗时上限（${chainTimeoutMs}ms）。`,
          })
          skipRemainingFrom(i + 1, '纯计算链超时，后续步骤已跳过。')
          return finalize('timed_out', `纯计算链超过总耗时上限（${chainTimeoutMs}ms）。`)
        }

        if (now() - startedMs > sessionTimeoutMs) {
          traces[i] = {
            ...traces[i],
            status: 'timed_out',
            finishedAt: new Date().toISOString(),
            durationMs: stepDur,
            errorCode: 'TRIAL_SESSION_TIMEOUT',
            errorMessage: `试运行会话超过总时长上限（${sessionTimeoutMs}ms）。`,
            outputSummary: '会话超时（已终止）',
            outputSample: null,
          }
          skipRemainingFrom(i + 1, '会话超时，后续步骤已跳过。')
          return finalize('timed_out', `试运行会话超过上限（${sessionTimeoutMs}ms）。`)
        }

        if (res.status !== 'succeeded') {
          const isTimeout = res.status === 'timed_out'
          const errMsg = res.errorMessage ?? '沙箱步骤执行失败。'
          traces[i] = {
            ...traces[i],
            status: isTimeout ? 'timed_out' : 'failed',
            finishedAt: new Date().toISOString(),
            durationMs: stepDur,
            errorCode: res.errorCode ?? (isTimeout ? 'TRIAL_STEP_TIMEOUT' : 'TRIAL_STEP_FAILED'),
            errorMessage: errMsg,
            outputSummary: isTimeout ? '执行超时（已终止沙箱）' : '执行失败',
          }
          diagnostics.push({
            code: res.errorCode ?? 'TRIAL_STEP_FAILED',
            severity: 'error',
            stepId: step.stepId,
            capabilityId: step.capabilityId,
            message: errMsg,
          })
          skipRemainingFrom(i + 1, `前序步骤「${step.title}」未成功，后续步骤已跳过。`)
          return finalize(isTimeout ? 'timed_out' : 'failed', errMsg)
        }

        const outBudgetErr = checkValueBudget(res.output, TRIAL_LIMITS.maxStepOutputBytes)
        if (outBudgetErr) {
          traces[i] = {
            ...traces[i],
            status: 'failed',
            finishedAt: new Date().toISOString(),
            durationMs: stepDur,
            errorCode: 'TRIAL_OUTPUT_BUDGET_EXCEEDED',
            errorMessage: outBudgetErr.message,
            outputSummary: '输出超限（已拒收）',
            outputSample: null,
          }
          diagnostics.push({
            code: 'TRIAL_OUTPUT_BUDGET_EXCEEDED',
            severity: 'error',
            stepId: step.stepId,
            capabilityId: step.capabilityId,
            message: outBudgetErr.message,
          })
          skipRemainingFrom(i + 1, `前序步骤「${step.title}」输出超过大小预算，后续步骤已跳过。`)
          return finalize('failed', outBudgetErr.message)
        }

        const requiredFields = collectDownstreamRequiredRecordFields(plan, step.stepId, frozenInputs)
        const contractCheck = validateTrialStepOutput(step, res.output, requiredFields)
        const preview = buildOutputPreview(res.output)
        if (!contractCheck.ok) {
          const firstMsg = contractCheck.diagnostics[0]?.message ?? '步骤输出契约校验失败。'
          const previewFits = ledger.setTracePreviewBytes(step.stepId, preview.previewBytes)
          traces[i] = {
            ...traces[i],
            status: 'failed',
            finishedAt: new Date().toISOString(),
            durationMs: stepDur,
            outputSummary: `${preview.summary}（契约差异）`,
            outputSample: previewFits ? preview.sample : { truncated: true, reason: '累计保留预览已达上限。' },
            outputBytes: preview.bytes,
            truncated: preview.truncated || !previewFits,
            errorCode: contractCheck.diagnostics[0]?.code ?? 'TRIAL_OUTPUT_CONTRACT_ERROR',
            errorMessage: firstMsg,
          }
          diagnostics.push(...contractCheck.diagnostics)
          skipRemainingFrom(i + 1, `上游步骤「${step.title}」输出不满足契约，后续步骤已跳过。`)
          return finalize('failed', firstMsg)
        }

        // Release upstream outputs whose last consumer was this step BEFORE reserving new output bytes (R08).
        releaseConsumedOutputsUpTo(i)
        const needsLiveRetention = (lastConsumerIndex.get(step.stepId) ?? -1) > i
        if (needsLiveRetention) {
          const outMeasured = measureSerializedUtf8Bytes(res.output)
          if (!outMeasured.ok || !ledger.reserveLiveOutput(step.stepId, outMeasured.bytes)) {
            const msg = `试运行累计保留结果超过内存预算上限（最大 ${Math.floor(maxTotalRetainedBytes / 1024)} KiB），已停止执行。`
            traces[i] = {
              ...traces[i],
              status: 'failed',
              finishedAt: new Date().toISOString(),
              durationMs: stepDur,
              errorCode: 'TRIAL_MEMORY_BUDGET_EXCEEDED',
              errorMessage: msg,
              outputSummary: '累计内存超限（已拒收）',
              outputSample: null,
            }
            diagnostics.push({
              code: 'TRIAL_MEMORY_BUDGET_EXCEEDED',
              severity: 'error',
              stepId: step.stepId,
              capabilityId: step.capabilityId,
              message: msg,
            })
            skipRemainingFrom(i + 1, msg)
            return finalize('failed', msg)
          }
          stepOutputs.set(step.stepId, res.output)
        }

        completedStepIds.add(step.stepId)
        if (res.artifactPreview) {
          artifactPreviews.push(res.artifactPreview)
        }
        const previewFits = ledger.setTracePreviewBytes(step.stepId, preview.previewBytes)
        traces[i] = {
          ...traces[i],
          status: 'succeeded',
          finishedAt: new Date().toISOString(),
          durationMs: stepDur,
          outputSummary: res.simulation ? `${preview.summary}（模拟数据）` : preview.summary,
          outputSample: previewFits ? preview.sample : { truncated: true, reason: '累计保留预览已达上限。' },
          outputBytes: preview.bytes,
          truncated: preview.truncated || !previewFits,
          ...(res.artifactPreview ? { artifactPreview: res.artifactPreview } : {}),
        }
        emitSnapshot()
      } catch (err) {
        clearStepDeadlineTimer()
        if (isTerminal()) return finalize(status, terminationReason)
        const errMsg = sanitizeTrialErrorMessage(err)
        traces[i] = {
          ...traces[i],
          status: 'failed',
          finishedAt: new Date().toISOString(),
          durationMs: Math.round(now() - stepStartMs),
          errorCode: 'TRIAL_SANDBOX_ERROR',
          errorMessage: errMsg,
          outputSummary: '沙箱通信异常',
        }
        diagnostics.push({
          code: 'TRIAL_SANDBOX_ERROR',
          severity: 'error',
          stepId: step.stepId,
          capabilityId: step.capabilityId,
          message: errMsg,
        })
        skipRemainingFrom(i + 1, errMsg)
        return finalize('failed', errMsg)
      }
    }

    // Final synchronous authorization & deadline gate before publishing succeeded (R05a/R05b).
    if (isTerminal()) return finalize(status, terminationReason)
    if (!isScopeStillValid()) {
      return finalize('revoked', '终态提交前账号会话或功能开关已失效。')
    }
    if (chainElapsedMs > chainTimeoutMs) {
      return finalize('timed_out', `纯计算链超过总耗时上限（${chainTimeoutMs}ms）。`)
    }
    if (now() - startedMs > sessionTimeoutMs) {
      return finalize('timed_out', `试运行会话超过上限（${sessionTimeoutMs}ms）。`)
    }
    return finalize('succeeded')
  })()

  return {
    runId,
    done,
    cancel,
    revoke,
    resolveManualConfirm,
    getVerifiedEvidenceToken: () => (status === 'succeeded' ? verifiedEvidenceToken : null),
    disposeEvidenceToken: () => {
      if (verifiedEvidenceToken) {
        revokeRunnerTrialEvidenceToken(verifiedEvidenceToken)
        verifiedEvidenceToken = null
      }
    },
  }
}
