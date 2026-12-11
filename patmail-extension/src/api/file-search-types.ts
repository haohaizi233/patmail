import type { FileSearchQuery } from './file-search-params'

export type { FileSearchQuery }

export interface PatentFile {
  fileId: string
  fileNo?: string
  fileName: string
  fileDescription?: string
  fileDescriptionCode?: string
  fileStatus?: string
  fileType?: string
  caseId?: string
  caseName?: string
  caseVolume?: string
  /** 查询列 case_volume_customer，页面称作客户文号。 */
  customerVolume?: string
  applicationNo?: string
  /** 查询列 pub_no；公开/公布通知书可作为公布号来源。 */
  publicationNo?: string
  applicationType?: string
  customerName?: string
  caseStatus?: string
  /** 查询列 ctrl_proc_name，页面称作处理事项。 */
  ctrlProc?: string
  uploadTime?: string
  officialPostDate?: string
}

export interface FileSearchResult {
  items: PatentFile[]
  total: number
  pageIndex: number
  pageSize: number
  totalPages: number
  /** Background 在记录查询运行后写回。不是 EASY 响应字段。 */
  querySessionId?: string
  sourcePersistence?: 'PERSISTED' | 'MEMORY_ONLY' | 'FAILED' | 'UNKNOWN'
  sourceCode?: string
  sourceMessage?: string
}
