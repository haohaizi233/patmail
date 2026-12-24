import type { RecoveryTransport } from '../recovery/client'
import { isRecord } from '../shared/guards'
import { emitTelemetryEvent, generateTelemetryId, getActiveRunContext, type RunContext } from '../telemetry'

type WorkflowRecovery<Progress> = {
  initial: Progress
  canResume(value: unknown): value is Progress
  verifyPending?(value: unknown, recordedAt: number | undefined): Progress | undefined | Promise<Progress | undefined>
}

/** New workflow writes use this entry point so dispatch always follows a durable intent. */
export abstract class WorkflowWal<Result, Progress = never> {
  private readonly active = new Set<string>()

  constructor(
    private readonly journal: RecoveryTransport,
    private readonly workflowId?: string,
  ) {}

  private resolveTelemetryEnvelope(runContext?: RunContext) {
    const active = runContext ?? getActiveRunContext(this.workflowId)
    const contextSource = runContext ? 'explicit' : active ? 'fallback' : 'none'
    if (!active) return { contextSource }
    return {
      contextSource,
      workflow: {
        workflowId: active.workflowId,
        runId: active.runId,
        attemptId: active.attemptId,
        ...(active.parentRunId ? { parentRunId: active.parentRunId } : {}),
      },
      trace: {
        traceId: active.traceId,
        spanId: generateTelemetryId('spn'),
      },
    }
  }

  protected abstract completed(result: Result): boolean
  protected notSent(_result: Result): boolean { return false }

  async run(
    scope: string,
    once: boolean,
    step: string,
    canDispatch: () => boolean | Promise<boolean>,
    dispatch: (checkpoint: (progress: Progress) => Promise<void>, progress: Progress | undefined) => Promise<Result>,
    recovery?: WorkflowRecovery<Progress>,
    runContext?: RunContext,
    operationId?: string,
  ): Promise<Result> {
    if (this.active.has(scope)) throw new Error('该工作流正在执行，请等待当前结果。')
    this.active.add(scope)
    try {
      return await this.runLocked(scope, once, step, canDispatch, dispatch, recovery, runContext, operationId)
    } finally {
      this.active.delete(scope)
    }
  }

  private async runLocked(
    scope: string,
    once: boolean,
    step: string,
    canDispatch: () => boolean | Promise<boolean>,
    dispatch: (checkpoint: (progress: Progress) => Promise<void>, progress: Progress | undefined) => Promise<Result>,
    recovery?: WorkflowRecovery<Progress>,
    runContext?: RunContext,
    operationId?: string,
  ): Promise<Result> {
    const key = { slot: 'workflow-write' as const, scope }
    const head = await this.journal({ ...key, op: 'get' })
    const previous = head.payload ?? null
    let progress = recovery?.initial
    if (previous !== null) {
      if (!isRecord(previous) || !['pending', 'completed', 'not-sent'].includes(String(previous.state))) {
        throw new Error('工作流 WAL 记录无效，已停止发送。')
      }
      const resumed = recovery?.canResume(previous.progress) === true
      if (resumed) progress = previous.progress as Progress
      if (previous.state === 'pending' && !resumed) {
        const verified = await recovery?.verifyPending?.(previous.progress, typeof previous.at === 'number' ? previous.at : undefined)
        if (verified === undefined) throw new Error('上次工作流写入结果未确认，已拦截重复执行。请先到 EASY 核对。')
        progress = verified
      }
      if (once && previous.state === 'completed') throw new Error('该工作流写入已完成，请刷新状态。')
    }

    let revision = head.revision ?? 0
    const save = async (state: 'pending' | 'not-sent' | 'completed', next = progress) => {
      const reply = await this.journal({
        ...key, op: 'put', expectedRevision: revision,
        payload: { step, at: Date.now(), state, ...(next === undefined ? {} : { progress: next }) }
      })
      if (reply.revision === undefined) throw new Error('工作流 WAL 没有返回提交版本，已停止发送。')
      revision = reply.revision
      progress = next
    }
    await save('pending')
    const { contextSource, ...telemetryEnv } = this.resolveTelemetryEnvelope(runContext)
    const walAttrs: Record<string, string | number | boolean> = {
      walSlot: 'workflow-write',
      walState: 'pending',
      walStep: step,
      walOnce: once,
      contextSource,
    }
    if (operationId) walAttrs.operationId = operationId.slice(0, 96)
    emitTelemetryEvent({
      eventType: 'wal.intent.persisted',
      eventClass: 'audit',
      severity: 'info',
      source: 'background',
      ...telemetryEnv,
      attributes: walAttrs,
      outcome: { status: 'waiting_for_confirmation', certainty: 'unconfirmed', sideEffectState: 'not_sent' },
    })
    if (!(await canDispatch())) {
      if (!isRecord(previous) || previous.state !== 'pending') {
        await save('not-sent')
        emitTelemetryEvent({
          eventType: 'wal.not_sent',
          eventClass: 'audit',
          severity: 'warning',
          source: 'background',
          ...telemetryEnv,
          attributes: { walSlot: 'workflow-write', walState: 'not-sent', walStep: step, walOnce: once },
          outcome: { status: 'blocked', certainty: 'confirmed', sideEffectState: 'not_sent', errorCategory: 'SAFETY_GATE' },
        })
      }
      throw new Error('发送前会话或写开关已变化，工作流没有发送。')
    }
    emitTelemetryEvent({
      eventType: 'wal.request.dispatched',
      eventClass: 'audit',
      severity: 'info',
      source: 'background',
      ...telemetryEnv,
      attributes: { walSlot: 'workflow-write', walState: 'dispatched', walStep: step, walOnce: once },
      outcome: { status: 'running', certainty: 'unconfirmed', sideEffectState: 'sent' },
    })
    const result = await dispatch(next => save('pending', next), progress)
    if (this.completed(result)) {
      await save('completed')
      emitTelemetryEvent({
        eventType: 'wal.receipt.verified',
        eventClass: 'audit',
        severity: 'info',
        source: 'background',
        ...telemetryEnv,
        attributes: { walSlot: 'workflow-write', walState: 'completed', walStep: step, walOnce: once },
        outcome: { status: 'success', certainty: 'confirmed', sideEffectState: 'verified' },
      })
    } else if (this.notSent(result)) {
      await save('not-sent', recovery?.initial)
      emitTelemetryEvent({
        eventType: 'wal.not_sent',
        eventClass: 'audit',
        severity: 'info',
        source: 'background',
        ...telemetryEnv,
        attributes: { walSlot: 'workflow-write', walState: 'not-sent', walStep: step, walOnce: once },
        outcome: { status: 'skipped', certainty: 'confirmed', sideEffectState: 'not_sent' },
      })
    } else {
      emitTelemetryEvent({
        eventType: 'wal.pending_verification',
        eventClass: 'audit',
        severity: 'warning',
        source: 'background',
        ...telemetryEnv,
        attributes: { walSlot: 'workflow-write', walState: 'pending', walStep: step, walOnce: once },
        outcome: { status: 'waiting_for_confirmation', certainty: 'unconfirmed', sideEffectState: 'unknown', errorCategory: 'RECEIPT_UNKNOWN' },
      })
    }
    return result
  }
}
