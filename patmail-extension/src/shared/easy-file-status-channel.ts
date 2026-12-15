export const EASY_FILE_STATUS_CHANNEL = 'PATMAIL_EASY_FILE_STATUS'

export type EasyFileStatusCode = 'UN' | 'IN' | 'FN' | 'SN'

export const EASY_FILE_STATUS_LABELS: Readonly<Record<EasyFileStatusCode, string>> = {
  UN: '未处理',
  IN: '处理中',
  FN: '已登回执',
  SN: '已完成',
}

export interface EasyBatchUpdateFileStatusRequest {
  channel: typeof EASY_FILE_STATUS_CHANNEL
  action: 'batchUpdateStatus'
  workflowId: string
  fileIds: string[]
  statusCode: EasyFileStatusCode
  remark?: string
}

export type EasyBatchUpdateFileStatusReply =
  | {
      ok: true
      statusCode: EasyFileStatusCode
      statusLabel: string
      updatedCount: number
      skippedCount: number
      batchCount: number
    }
  | {
      ok: false
      error: string
      updatedCount: number
      failedFileIds?: string[]
    }
