import {
  EASY_FILE_STATUS_CHANNEL,
  type EasyBatchUpdateFileStatusReply,
  type EasyBatchUpdateFileStatusRequest,
  type EasyFileStatusCode,
} from '../../shared/easy-file-status-channel'

export async function batchUpdateEasyFileStatus(params: {
  workflowId: string
  fileIds: string[]
  statusCode: EasyFileStatusCode
  remark?: string
}): Promise<EasyBatchUpdateFileStatusReply> {
  const request: EasyBatchUpdateFileStatusRequest = {
    channel: EASY_FILE_STATUS_CHANNEL,
    action: 'batchUpdateStatus',
    workflowId: params.workflowId,
    fileIds: params.fileIds,
    statusCode: params.statusCode,
    remark: params.remark ?? '',
  }
  const reply = await chrome.runtime.sendMessage<
    EasyBatchUpdateFileStatusRequest,
    EasyBatchUpdateFileStatusReply | undefined
  >(request)
  if (!reply || typeof reply.ok !== 'boolean') {
    return { ok: false, error: '后台未返回 EASY 批量修改状态回执。', updatedCount: 0 }
  }
  return reply
}

export async function batchMarkEasyFilesReceiptRegistered(
  workflowId: string,
  fileIds: string[],
  remark = ''
): Promise<EasyBatchUpdateFileStatusReply> {
  return batchUpdateEasyFileStatus({
    workflowId,
    fileIds,
    statusCode: 'FN',
    remark,
  })
}

export async function batchMarkEasyFilesCompleted(
  workflowId: string,
  fileIds: string[],
  remark = ''
): Promise<EasyBatchUpdateFileStatusReply> {
  return batchUpdateEasyFileStatus({
    workflowId,
    fileIds,
    statusCode: 'SN',
    remark,
  })
}
