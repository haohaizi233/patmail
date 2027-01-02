// Phase 14.8 controlled trial runner & state machine.
// State machine: ready -> running -> waiting_confirmation -> running -> terminal.
// Enforces single active run, manual pause (default unconfirmed, single-use token),
// chain/session/step/confirm timeouts, idempotent cancel/revoke, and full memory cleanup.

import type {
  TrialArtifactPreview,
  TrialDiagnostic,
  TrialManualPrompt,
  TrialPlan,
  TrialRunStatus,
  TrialRunSummary,
  TrialStepTrace,
} from '../../workflow/trials/contracts'
import { checkValueBudget, TRIAL_LIMITS } from '../../workflow/trials/limits'
import { resolveTrialStepParams, validateTrialStepOutput } from '../../workflow/trials/resolver'
import { sanitizeTrialErrorMessage } from '../../workflow/trials/sandbox-protocol'
import { buildOutputPreview, buildTrialRunSummary, createInitialTraces } from '../../workflow/trials/trace'
import {
  createIframeSandboxTransport,
  createTrialNonce,
  createTrialRunId,
  type TrialSandboxTransport,
} from './sandbox-host'

const TERMINAL_STATUSES = new Set<TrialRunStatus>([
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'revoked',
  'rejected',
])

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
  readonly manualConfirmTimeoutMs?: number
  readonly chainTimeoutMs?: number
  readonly sessionTimeoutMs?: number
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
  const { plan, runtimeInputs, isScopeStillValid, callbacks } = options
  const runId = createTrialRunId()
  const channelNonce = createTrialNonce()
  const confirmTimeoutMs = options.manualConfirmTimeoutMs ?? TRIAL_LIMITS.manualConfirmTimeoutMs
  const chainTimeoutMs = options.chainTimeoutMs ?? TRIAL_LIMITS.chainTimeoutMs
  const sessionTimeoutMs = options.sessionTimeoutMs ?? TRIAL_LIMITS.sessionTimeoutMs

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
  let chainTimer: ReturnType<typeof setTimeout> | null = null
  let sessionTimer: ReturnType<typeof setTimeout> | null = null
  let scopeMonitorTimer: ReturnType<typeof setInterval> | null = null
  let transport: TrialSandboxTransport | null = null
  let finalSummary: TrialRunSummary | null = null
  const usedPromptTokens = new Set<string>()
  const stepOutputs = new Map<string, unknown>()
  const completedStepIds = new Set<string>()

  const isTerminal = () => TERMINAL_STATUSES.has(status)

  const clearTimers = () => {
    if (manualTimer !== null) {
      clearTimeout(manualTimer)
      manualTimer = null
    }
    if (chainTimer !== null) {
      clearTimeout(chainTimer)
      chainTimer = null
    }
    if (sessionTimer !== null) {
      clearTimeout(sessionTimer)
      sessionTimer = null
    }
    if (scopeMonitorTimer !== null) {
      clearInterval(scopeMonitorTimer)
      scopeMonitorTimer = null
    }
  }

  const emitSnapshot = () => {
    const durationMs = startedMs ? Math.max(0, Math.round(performance.now() - startedMs)) : null
    callbacks?.onUpdate?.({
      runId,
      status,
      startedAt,
      finishedAt,
      durationMs,
      completedSteps: traces.filter(t => t.status === 'succeeded').length,
      totalSteps: traces.length,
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
      if (traces[j].status === 'pending' || traces[j].status === 'running' || traces[j].status === 'waiting_confirmation') {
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

  const finalize = (nextStatus: TrialRunStatus, reason?: string): TrialRunSummary => {
    if (finalSummary) return finalSummary
    status = nextStatus
    terminationReason = reason
    finishedAt = new Date().toISOString()
    const durationMs = startedMs ? Math.max(0, Math.round(performance.now() - startedMs)) : 0
    clearTimers()
    destroyTransport()
    manualPrompt = null
    callbacks?.onManualPrompt?.(null)
    if (manualResolver) {
      const r = manualResolver
      manualResolver = null
      r({ approved: false, reason: reason ?? '试运行已终止' })
    }
    // Always release memory buffers on every terminal state.
    stepOutputs.clear()
    completedStepIds.clear()
    usedPromptTokens.clear()
    if (nextStatus === 'revoked' || nextStatus === 'cancelled' || nextStatus === 'timed_out') {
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
    })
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
    finalize('revoked', reason)
  }

  const resolveManualConfirm: ActiveTrialHandle['resolveManualConfirm'] = args => {
    if (isTerminal() || status !== 'waiting_confirmation' || !manualPrompt || !manualResolver) return false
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

    startedAt = new Date().toISOString()
    startedMs = performance.now()
    status = 'running'
    emitSnapshot()

    sessionTimer = setTimeout(() => {
      if (!isTerminal()) {
        const idx = traces.findIndex(t => t.status === 'running' || t.status === 'waiting_confirmation')
        if (idx >= 0) {
          traces[idx] = { ...traces[idx], status: 'timed_out', finishedAt: new Date().toISOString(), errorMessage: '试运行会话超过总时长上限。' }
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
        await transport.ready()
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
      if (chainElapsedMs > chainTimeoutMs) {
        traces[i] = {
          ...traces[i],
          status: 'timed_out',
          finishedAt: new Date().toISOString(),
          errorMessage: '纯计算链超过总耗时预算。',
        }
        skipRemainingFrom(i + 1, '纯计算链超时，后续步骤已跳过。')
        return finalize('timed_out', `纯计算链超过总耗时上限（${chainTimeoutMs}ms）。`)
      }

      const step = plan.steps[i]
      const stepStartIso = new Date().toISOString()
      const stepStartMs = performance.now()
      traces[i] = { ...traces[i], status: 'running', startedAt: stepStartIso }
      emitSnapshot()

      const resolved = resolveTrialStepParams(step, runtimeInputs, stepOutputs, completedStepIds)
      if (!resolved.ok) {
        traces[i] = {
          ...traces[i],
          status: 'failed',
          finishedAt: new Date().toISOString(),
          durationMs: Math.round(performance.now() - stepStartMs),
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
        const nowMs = Date.now()
        manualPrompt = {
          stepId: step.stepId,
          title: step.title,
          promptToken: token,
          note: typeof resolved.params.note === 'string' && resolved.params.note
            ? resolved.params.note
            : '请确认当前试运行步骤结果是否符合预期。',
          requestedAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + confirmTimeoutMs).toISOString(),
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
          }, confirmTimeoutMs)
          callbacks?.onManualPrompt?.({ ...manualPrompt! })
          emitSnapshot()
        })

        if (isTerminal()) return finalize(status, terminationReason)
        status = 'running'
        if (!decision.approved) {
          const isTimeout = Boolean(decision.reason?.includes('超时'))
          const msg = decision.reason ?? '用户拒绝人工核对，后续步骤未执行。'
          traces[i] = {
            ...traces[i],
            status: isTimeout ? 'timed_out' : 'failed',
            finishedAt: new Date().toISOString(),
            durationMs: Math.round(performance.now() - stepStartMs),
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
        stepOutputs.set(step.stepId, out)
        completedStepIds.add(step.stepId)
        traces[i] = {
          ...traces[i],
          status: 'succeeded',
          finishedAt: new Date().toISOString(),
          durationMs: Math.round(performance.now() - stepStartMs),
          outputSummary: preview.summary,
          outputSample: preview.sample,
          outputBytes: preview.bytes,
          truncated: preview.truncated,
        }
        emitSnapshot()
        continue
      }

      if (!transport) {
        skipRemainingFrom(i, '沙箱连接不可用。')
        return finalize('failed', '沙箱连接不可用。')
      }

      try {
        const res = await transport.executeStep({
          stepId: step.stepId,
          capabilityId: step.capabilityId,
          capabilityVersion: step.capabilityVersion,
          mode: step.mode,
          params: resolved.params,
          ...(step.fixtureId ? { fixtureId: step.fixtureId } : {}),
          ...(options.stepTestHookMode ? { testHookMode: options.stepTestHookMode } : {}),
        })
        if (isTerminal()) return finalize(status, terminationReason)
        const stepDur = Math.max(res.durationMs, Math.round(performance.now() - stepStartMs))
        chainElapsedMs += stepDur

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

        const requiredFields = collectDownstreamRequiredRecordFields(plan, step.stepId, runtimeInputs)
        const contractCheck = validateTrialStepOutput(step, res.output, requiredFields)
        const preview = buildOutputPreview(res.output)
        if (!contractCheck.ok) {
          const firstMsg = contractCheck.diagnostics[0]?.message ?? '步骤输出契约校验失败。'
          traces[i] = {
            ...traces[i],
            status: 'failed',
            finishedAt: new Date().toISOString(),
            durationMs: stepDur,
            outputSummary: `${preview.summary}（契约差异）`,
            outputSample: preview.sample,
            outputBytes: preview.bytes,
            truncated: preview.truncated,
            errorCode: contractCheck.diagnostics[0]?.code ?? 'TRIAL_OUTPUT_CONTRACT_ERROR',
            errorMessage: firstMsg,
          }
          diagnostics.push(...contractCheck.diagnostics)
          skipRemainingFrom(i + 1, `上游步骤「${step.title}」输出不满足契约，后续步骤已跳过。`)
          return finalize('failed', firstMsg)
        }

        stepOutputs.set(step.stepId, res.output)
        completedStepIds.add(step.stepId)
        if (res.artifactPreview) {
          artifactPreviews.push(res.artifactPreview)
        }
        traces[i] = {
          ...traces[i],
          status: 'succeeded',
          finishedAt: new Date().toISOString(),
          durationMs: stepDur,
          outputSummary: res.simulation ? `${preview.summary}（模拟数据）` : preview.summary,
          outputSample: preview.sample,
          outputBytes: preview.bytes,
          truncated: preview.truncated,
          ...(res.artifactPreview ? { artifactPreview: res.artifactPreview } : {}),
        }
        emitSnapshot()
      } catch (err) {
        if (isTerminal()) return finalize(status, terminationReason)
        const errMsg = sanitizeTrialErrorMessage(err)
        traces[i] = {
          ...traces[i],
          status: 'failed',
          finishedAt: new Date().toISOString(),
          durationMs: Math.round(performance.now() - stepStartMs),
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

    return finalize('succeeded')
  })()

  return {
    runId,
    done,
    cancel,
    revoke,
    resolveManualConfirm,
  }
}
