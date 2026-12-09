import type { Qihu360ExecRequest, Qihu360ExecResult } from '../api/qihu360-ipms-executor'

export const QIHU360_AUTOMATION_CHANNEL = 'PATMAIL_QIHU360_AUTOMATION'

export interface Qihu360ExecuteTaskRequest {
  channel: typeof QIHU360_AUTOMATION_CHANNEL
  action: 'executeTask'
  taskBusinessKey: string
  request: Qihu360ExecRequest
}

export type Qihu360ExecuteTaskReply =
  | { ok: true; result: Qihu360ExecResult }
  | { ok: false; error: string; result?: Qihu360ExecResult }
