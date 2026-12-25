export const PUBLICATION_INTAKE_CHANNEL = 'patmail-publication-intake'

export interface PublicationExmailTab {
  tabId: number
  title: string
  url: string
}

export interface PublicationExmailAttachmentRef {
  name: string
  href: string
  sizeText: string
  isPdf: boolean
}

export interface PublicationExmailListRow {
  mailid: string
  sender: string
  senderDomain: string
  subject: string
  sentAt: number
  hasAttachment: boolean
}

export interface PublicationExmailDetail {
  mailid: string
  subject: string
  sender: string
  senderDomain: string
  sentAt: number
  sentTimeText: string
  bodyText: string
  attachments: PublicationExmailAttachmentRef[]
}

export type PublicationDocKind =
  | 'publication_notice'
  | 'patent_publication'
  | 'other_publication'
  | 'not_publication'
  | 'unknown'

export interface PublicationLlmResult {
  isPublication: boolean
  country: string
  docKind: PublicationDocKind
  publicationNo: string
  publicationDate: string
  applicationNo: string
  docketNo: string
  title: string
  confidence: number
  reason: string
}

export type PublicationCaseFieldKey =
  | 'case_status_id'
  | 'pub_no'
  | 'pub_date'
  | 'issue_no'
  | 'issue_date'
  | 'certificate_no'
  | 'expire_date'

export interface PublicationEasyCaseFields {
  caseStatusId: string
  caseStatus: string
  pubNo: string
  pubDate: string
  issueNo: string
  issueDate: string
  certificateNo: string
  expireDate: string
}

export interface PublicationEasyProcRow {
  procId: string
  ctrlProcId: string
  ctrlProc: string
  procStatus: string
  finishDate: string
  legalDueDate: string
  intDueDate: string
  cusDueDate: string
}

export interface PublicationEasyCaseSnapshot {
  caseId: string
  caseVolume: string
  caseVolumeCustomer: string
  caseName: string
  customerId: string
  customerName: string
  appNo: string
  caseTypeId: string
  applyTypeId: string
  countryId: string
  flowDirection: string
  fields: PublicationEasyCaseFields
  procs: PublicationEasyProcRow[]
}

export interface PublicationEasyCaseStatusOption {
  id: string
  label: string
  caseTypeId: string
  statusClass: string
}

export interface PublicationEasyFileDescOption {
  id: string
  typeId: string
  countryId: string
  code: string
  label: string
  enLabel: string
}

export interface PublicationEasyMailTypeOption {
  id: string
  pid: string
  name: string
}

export interface PublicationEasyDictionaries {
  caseStatuses: PublicationEasyCaseStatusOption[]
  fileDescs: PublicationEasyFileDescOption[]
  mailTypes: PublicationEasyMailTypeOption[]
}

export type PublicationSystemMode = 'sme' | 'large'

export type PublicationLookupEasyReply =
  | {
      ok: true
      systemMode: PublicationSystemMode
      easyOrigin: string
      operatorId: string
      tabId: number
      cases: PublicationEasyCaseSnapshot[]
      dictionaries: PublicationEasyDictionaries
    }
  | { ok: false; error: string; systemMode: PublicationSystemMode }

export type PublicationUploadEasyFileReply =
  | {
      ok: true
      fileId: string
      fileName: string
      verifiedByReadback: boolean
      skipped?: boolean
      message: string
    }
  | { ok: false; error: string; writeStarted?: boolean }

export type PublicationUpdateEasyCaseReply =
  | {
      ok: true
      verifiedByReadback: boolean
      skipped?: boolean
      updatedFields: PublicationCaseFieldKey[]
      currentFields: PublicationEasyCaseFields
      message: string
    }
  | { ok: false; error: string; writeStarted?: boolean }

export type PublicationCreateEasyDispatchReply =
  | {
      ok: true
      mailId: string
      finishCtrlProcId: string
      procIds: string[]
      verifiedByReadback: boolean
      skipped?: boolean
      message: string
    }
  | { ok: false; error: string; writeStarted?: boolean }

export type PublicationIntakeRequest =
  | { action: 'list-exmail-tabs' }
  | { action: 'cancel-scan'; tabId: number }
  | { action: 'read-current-mail'; tabId: number }
  | {
      action: 'scan-exmail-list'
      tabId: number
      folderId: string
      daysBack?: number
      startDate?: string
      endDate?: string
      keyword?: string
      maxPages?: number
      excludeDomains?: string[]
      senderDomains?: string[]
    }
  | { action: 'read-exmail-detail'; tabId: number; mailid: string }
  | { action: 'fetch-exmail-attachment'; tabId: number; href: string; fileName: string }
  | {
      action: 'analyze-publication-with-llm'
      mode: 'vision' | 'text'
      fileName: string
      emailSubject: string
      emailSender: string
      topReplyText: string
      pdfPageText?: string
      imageDataUrl?: string
    }
  | {
      action: 'lookup-easy-case'
      systemMode: PublicationSystemMode
      docketNo: string
      applicationNo?: string
    }
  | {
      action: 'upload-easy-case-file'
      systemMode: PublicationSystemMode
      expectedOrigin: string
      operatorId: string
      caseId: string
      customerId?: string
      caseVolume?: string
      procId: string
      fileName: string
      fileBase64: string
      contentType: string
      fileDescId: string
      postDate: string
      receiptDate: string
      remark: string
      mailid: string
    }
  | {
      action: 'update-easy-case-fields'
      systemMode: PublicationSystemMode
      expectedOrigin: string
      operatorId: string
      caseId: string
      patch: Partial<Record<PublicationCaseFieldKey, string>>
    }
  | {
      action: 'create-easy-dispatch-draft'
      systemMode: PublicationSystemMode
      expectedOrigin: string
      operatorId: string
      caseId: string
      fileId: string
      fileName: string
      mailTypeId: string
      mailStyle?: '1' | '2'
      finishCtrlProcId: string
      procId: string
    }

export type PublicationListTabsReply =
  | { ok: true; tabs: PublicationExmailTab[] }
  | { ok: false; error: string }

export type PublicationReadMailReply =
  | { ok: true; mail: PublicationExmailDetail }
  | { ok: false; error: string }

export type PublicationScanListReply =
  | { ok: true; rows: PublicationExmailListRow[]; totalScanned: number; truncated: boolean }
  | { ok: false; error: string }

export type PublicationFetchAttachmentReply =
  | { ok: true; base64: string; contentType: string; sizeBytes: number; fileName: string }
  | { ok: false; error: string }

export type PublicationAnalyzeLlmReply =
  | { ok: true; result: PublicationLlmResult; model: string }
  | { ok: false; error: string; visionUnsupported?: boolean }

export function sendPublicationIntakeMessage<T>(
  payload: PublicationIntakeRequest,
  signal?: AbortSignal
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    try {
      chrome.runtime.sendMessage(
        { channel: PUBLICATION_INTAKE_CHANNEL, ...payload },
        (response: unknown) => {
          cleanup()
          if (settled) return
          settled = true
          const err = chrome.runtime.lastError?.message
          if (err) {
            reject(new Error(err))
            return
          }
          resolve(response as T)
        }
      )
    } catch (error) {
      cleanup()
      if (settled) return
      settled = true
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}
