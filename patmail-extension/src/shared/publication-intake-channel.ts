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

export type PublicationIntakeRequest =
  | { action: 'list-exmail-tabs' }
  | { action: 'read-current-mail'; tabId: number }
  | {
      action: 'scan-exmail-list'
      tabId: number
      folderId: string
      daysBack: number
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

export function sendPublicationIntakeMessage<T>(payload: PublicationIntakeRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(
        { channel: PUBLICATION_INTAKE_CHANNEL, ...payload },
        (response: unknown) => {
          const err = chrome.runtime.lastError?.message
          if (err) {
            reject(new Error(err))
            return
          }
          resolve(response as T)
        }
      )
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}
