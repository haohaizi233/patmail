import { QIHU360_IPMS_ORIGIN } from '../api/qihu360-ipms-client'
import { execute360TaskInTab, type Qihu360ExecRequest, type Qihu360ExecResult } from '../api/qihu360-ipms-executor'
import type { RecoveryTransport } from '../recovery/client'
import { isRecord } from '../shared/guards'
import { QIHU360_AUTOMATION_CHANNEL, type Qihu360ExecuteTaskReply } from '../shared/qihu360-channel'
import { WorkflowWal } from '../workflow/wal'

const APP_PATH = '/app.html'
const VALID_BRANCHES = new Set(['rejection', 'examination', 'acceptance', 'general'])

class Qihu360TransferWal extends WorkflowWal<{ result: Qihu360ExecResult }> {
  protected completed({ result }: { result: Qihu360ExecResult }): boolean {
    return result.status === 'success'
  }
}

export interface Qihu360AutomationHost {
  extensionId: string
  journal: RecoveryTransport
  getOperatorId(): string
  isWriteSwitchOpen(): boolean
  executeTask?: (req: Qihu360ExecRequest) => Promise<Qihu360ExecResult>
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
  const runTask = host.executeTask ?? ((req: Qihu360ExecRequest) => execute360TaskInTab(req))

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

    const operator = host.getOperatorId().trim().toLowerCase() || 'default'
    const scope = JSON.stringify(['qihu360-transfer', QIHU360_IPMS_ORIGIN, operator, taskBusinessKey])

    try {
      const { result } = await wal.run(
        scope,
        true,
        'qihu360-transfer',
        () => host.isWriteSwitchOpen(),
        async () => ({ result: await runTask(req) }),
      )
      if (result.status === 'success') {
        return { ok: true, result }
      }
      return { ok: false, error: result.message || '360 IPMS 执行未完成', result }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : '360 IPMS 写入未能完成。'
      return {
        ok: false,
        error: msg,
        result: {
          status: /已完成/.test(msg) ? 'skipped' : 'error',
          message: msg,
          steps: [],
        },
      }
    }
  }
}
