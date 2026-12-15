import { QIHU360_IPMS_ORIGIN } from '../api/qihu360-ipms-client'
import { execute360TaskInTab, type Qihu360Execution, type Qihu360ExecRequest, type Qihu360ExecResult, type Qihu360WriteTarget } from '../api/qihu360-ipms-executor'
import type { RecoveryTransport } from '../recovery/client'
import { isRecord } from '../shared/guards'
import { QIHU360_AUTOMATION_CHANNEL, type Qihu360ExecuteTaskReply } from '../shared/qihu360-channel'
import { WorkflowWal } from '../workflow/wal'

const APP_PATH = '/app.html'
const VALID_BRANCHES = new Set(['rejection', 'examination', 'acceptance', 'general'])

type RecoveryPhase = 'preflight' | 'write' | NonNullable<Qihu360Execution['resume']>
type TransferProgress = { phase: RecoveryPhase; subject: string; target?: Qihu360WriteTarget }
const LEGACY_SETTLE_MS = 120_000

function readRecoveryTarget(value: unknown): Qihu360WriteTarget | undefined {
  if (!isRecord(value)) return undefined
  const { caseId, fileTypeId } = value
  if (typeof caseId !== 'string' || !caseId.trim() || typeof fileTypeId !== 'string' || !fileTypeId.trim()) return undefined
  if (value.kind === 'action') {
    const { actionId, workClassId } = value
    if (typeof actionId === 'string' && actionId.trim() && typeof workClassId === 'string' && workClassId.trim()) {
      return { kind: 'action', caseId, fileTypeId, actionId, workClassId }
    }
  }
  if (value.kind === 'acceptance') {
    const { workflowRowId, taskId, workflowId, commandId } = value
    if (typeof workflowRowId === 'string' && workflowRowId.trim() && typeof taskId === 'string' && taskId.trim() &&
      typeof workflowId === 'string' && workflowId.trim() && typeof commandId === 'string' && commandId.trim()) {
      return { kind: 'acceptance', caseId, fileTypeId, workflowRowId, taskId, workflowId, commandId }
    }
  }
}

class Qihu360TransferWal extends WorkflowWal<{ result: Qihu360ExecResult }, TransferProgress> {
  protected completed({ result }: { result: Qihu360ExecResult }): boolean {
    return result.status === 'success'
  }
}

export interface Qihu360AutomationHost {
  extensionId: string
  journal: RecoveryTransport
  getOperatorId(): string
  isWriteSwitchOpen(): boolean
  executeTask?: (req: Qihu360ExecRequest, execution?: Qihu360Execution) => Promise<Qihu360ExecResult>
}

function isAppSender(sender: chrome.runtime.MessageSender, extensionId: string): boolean {
  if (sender.id !== extensionId || typeof sender.url !== 'string') return false
  try {
    const url = new URL(sender.url)
    return url.protocol === 'chrome-extension:' && url.hostname === extensionId && url.pathname === APP_PATH
  } catch {
    return false
  }
}

/** 返回未通过校验的字段及其实测形态，便于定位前端与后台之间的参数丢失。 */
function describeExecRequest(value: unknown): string {
  if (!isRecord(value)) return '请求体不是对象'
  const problems: string[] = []
  const check = (name: string, ok: boolean): void => {
    if (ok) return
    const raw = value[name]
    problems.push(`${name}=${typeof raw === 'string' ? `string(${raw.length})` : typeof raw}`)
  }
  check('branch', typeof value.branch === 'string' && VALID_BRANCHES.has(value.branch))
  check('managerNo', typeof value.managerNo === 'string' && value.managerNo.trim().length > 0)
  check('workClass', typeof value.workClass === 'string')
  check('targetNoticeType', typeof value.targetNoticeType === 'string')
  check('pdfBase64', typeof value.pdfBase64 === 'string' && value.pdfBase64.trim().length > 0)
  check('pdfFileName', typeof value.pdfFileName === 'string' && value.pdfFileName.trim().length > 0)
  return problems.join('、')
}

function isValidExecRequest(value: unknown): value is Qihu360ExecRequest {
  return describeExecRequest(value) === ''
}

export function createQihu360AutomationHandler(host: Qihu360AutomationHost) {
  const wal = new Qihu360TransferWal(host.journal)
  const runTask = host.executeTask ?? ((req, execution) => execute360TaskInTab(req, undefined, execution))

  return async function handleQihu360Automation(
    message: Record<string, unknown>,
    sender: chrome.runtime.MessageSender,
  ): Promise<Qihu360ExecuteTaskReply> {
    if (!isAppSender(sender, host.extensionId)) {
      return { ok: false, error: '未授权的扩展页面请求。' }
    }
    if (message.channel !== QIHU360_AUTOMATION_CHANNEL || message.action !== 'executeTask') {
      return { ok: false, error: '不支持的 360 自动化操作。' }
    }
    const taskBusinessKey = typeof message.taskBusinessKey === 'string' ? message.taskBusinessKey.trim() : ''
    if (!taskBusinessKey) {
      return { ok: false, error: '缺少稳定的 360 业务唯一标识，已拦截写入。' }
    }
    if (!isValidExecRequest(message.request)) {
      return { ok: false, error: `360 IPMS 执行参数不完整：${describeExecRequest(message.request)}。` }
    }

    const req = message.request
    // 干跑试填不落业务写入，也不占用 workflow-write WAL
    if (req.dryRun === true) {
      const result = await runTask(req)
      return result.status === 'error'
        ? { ok: false, error: result.message || '干跑试填失败', result }
        : { ok: true, result }
    }

    if (!host.isWriteSwitchOpen()) {
      return { ok: false, error: '写开关已关闭，已拦截 360 IPMS 写入。' }
    }

    const currentOperator = () => host.getOperatorId().trim().toLowerCase() || 'default'
    const operator = currentOperator()
    const scope = JSON.stringify(['qihu360-transfer', QIHU360_IPMS_ORIGIN, operator, taskBusinessKey])
    const subject = JSON.stringify([req.branch, req.managerNo, req.targetNoticeType, req.pdfFileName])
    const mayWrite = () => host.isWriteSwitchOpen() && currentOperator() === operator
    const attempt: { phase: RecoveryPhase; checkpointedWrite: boolean; settled: boolean } = {
      phase: 'preflight',
      checkpointedWrite: false,
      settled: false,
    }

    const run = () => wal.run(
      scope, true, 'qihu360-transfer', mayWrite,
      async (checkpoint, progress) => {
        const phase = progress?.phase ?? 'preflight'
        attempt.phase = phase
        const resume = phase === 'preflight' || phase === 'write' ? undefined : phase
        return { result: await runTask(req, {
          resume,
          resumeTarget: progress?.target,
          settled: attempt.settled,
          async beforeWrite(next, target) {
            if (!mayWrite()) throw new Error('360 操作人或写开关已变化，已暂停后续写入。')
            await checkpoint({ phase: next, subject, ...(target ? { target } : {}) })
            attempt.phase = next
            attempt.checkpointedWrite = true
            attempt.settled = false
            if (!mayWrite()) throw new Error('360 操作人或写开关已变化，已暂停后续写入。')
          },
        }) }
      },
      {
        initial: { phase: 'preflight', subject },
        canResume: (value): value is TransferProgress => isRecord(value) && value.phase === 'preflight' && value.subject === subject,
        verifyPending: (value, recordedAt) => {
          const isSettled = recordedAt !== undefined && Date.now() - recordedAt >= LEGACY_SETTLE_MS
          if (req.branch === 'general') {
            if (value === undefined && isSettled) {
              attempt.phase = 'legacy'
              attempt.settled = true
              return { phase: 'legacy', subject }
            }
            if (isRecord(value) && value.subject === subject &&
                (value.phase === 'legacy' || value.phase === 'fields' || value.phase === 'upload' || value.phase === 'uploaded')) {
              attempt.phase = value.phase
              attempt.settled = isSettled
              return { phase: value.phase, subject }
            }
          }
          if (isRecord(value) && value.subject === subject) {
            const target = readRecoveryTarget(value.target)
            const phase = value.phase
            if (target?.kind === 'action' && (req.branch === 'rejection' || req.branch === 'examination') &&
                (phase === 'action-upload' || phase === 'action-trigger' || phase === 'action-save')) {
              attempt.phase = phase
              attempt.settled = isSettled
              return { phase, subject, target }
            }
            if (target?.kind === 'acceptance' && req.branch === 'acceptance' &&
                (phase === 'acceptance-upload' || phase === 'acceptance-approve')) {
              attempt.phase = phase
              attempt.settled = isSettled
              return { phase, subject, target }
            }
          }
          attempt.phase = 'write'
          attempt.settled = false
          throw new Error('上次 360 IPMS 写入结果未确认，账本缺少可核验的步骤或原站标识，请核对原站。')
        },
      },
    )

    try {
      let { result } = await run()
      if (result.status === 'error' && attempt.checkpointedWrite && attempt.phase !== 'write' && mayWrite()) {
        const original = result
        attempt.settled = false
        const recovered = await run()
        result = recovered.result.status === 'error'
          ? { ...recovered.result, steps: [...original.steps, ...recovered.result.steps], message: `${original.message}；IPMS 核验：${recovered.result.message}` }
          : recovered.result
      }
      if (result.status === 'success') {
        return { ok: true, result }
      }
      if ((result.status === 'error' || result.status === 'skipped') && attempt.phase !== 'preflight') {
        const pendingMessage = !attempt.settled && result.message && !result.message.includes('2 分钟后重试')
          ? `${result.message}（原站确认未入库时，约 2 分钟后重试将自动安全续传）`
          : result.message
        result = { ...result, status: 'pending', message: pendingMessage }
      }
      return { ok: false, error: result.message || '360 IPMS 执行未完成', result }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : '360 IPMS 写入未能完成。'
      return {
        ok: false,
        error: msg,
        result: {
          status: /已完成/.test(msg) ? 'skipped' : attempt.phase === 'preflight' ? 'error' : 'pending',
          message: msg,
          steps: [],
        },
      }
    }
  }
}
