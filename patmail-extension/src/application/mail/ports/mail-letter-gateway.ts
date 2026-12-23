import type {
  FileManageSubmitItem,
  FileManageSubmitResult,
  FileManageVerifyRequest,
  FileManageVerifyResult,
} from '../../../customer/file-manage-submit'
import type { LimitMailSubmitItem, LimitMailSubmitResult } from '../../../customer/limit-mail-submit'

export type DeadlineGates = Record<string, 'open' | 'pending' | 'done'>

export interface MailLetterGateway {
  submitFile(operatorId: string, item: FileManageSubmitItem): Promise<{ text: string; results: FileManageSubmitResult[] }>
  resumeFile(operatorId: string, item: FileManageSubmitItem): Promise<{ text: string; results: FileManageSubmitResult[] }>
  verifyFile(request: FileManageVerifyRequest): Promise<FileManageVerifyResult>
  submitDeadline(
    operatorId: string,
    item: LimitMailSubmitItem,
    gates: DeadlineGates,
  ): Promise<{ text: string; results: LimitMailSubmitResult[] }>
}
