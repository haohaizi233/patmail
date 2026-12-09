import type { Qihu360ExecRequest, Qihu360ExecResult } from '../../api/qihu360-ipms-executor'
import {
  QIHU360_AUTOMATION_CHANNEL,
  type Qihu360ExecuteTaskReply,
  type Qihu360ExecuteTaskRequest,
} from '../../shared/qihu360-channel'

export async function execute360TaskViaWal(
  taskBusinessKey: string,
  request: Qihu360ExecRequest,
): Promise<Qihu360ExecResult> {
  const payload: Qihu360ExecuteTaskRequest = {
    channel: QIHU360_AUTOMATION_CHANNEL,
    action: 'executeTask',
    taskBusinessKey,
    request,
  }
  const reply = await chrome.runtime.sendMessage<
    Qihu360ExecuteTaskRequest,
    Qihu360ExecuteTaskReply | undefined
  >(payload)
  if (!reply) {
    return { status: 'error', message: '后台未返回 360 IPMS 执行回执。', steps: [] }
  }
  if (reply.result) {
    return reply.result
  }
  return { status: 'error', message: (reply.ok ? '' : reply.error) || '360 IPMS 执行失败。', steps: [] }
}
