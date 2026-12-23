import { fileMailAddresses, type FileMailConfig } from './file-mail-config'
import { retryCreatedDraft, transientEasyFailure, type EasyOperation, type EasyTransport } from '../api/transport'
import { isRecord } from '../api/response-guards'
import { buildMailCustomerParams, listParams, readTableRows, readMailCustomer, readMailInfo, readSaveMailInfo, SAVE_KEYS, saveParams, signatureParams } from '../mail/easy/contracts'
import { mailBccToSave } from '../mail/easy/bcc'
import { loadMailContactText } from '../mail/easy/mail-contacts'
import { operatorSignatureHtml, readSignatureHtml } from '../mail/easy/signature-read'
import type { MailDraftPreview } from '../mail/types'
import { isQueryGuid } from '../query/query-validator'
import { isWriteSwitchOpen } from '../settings/write-switch'
import type { MessageBridge } from '../shared/message'
import { MessageType } from '../shared/message'
import {
  flowInfoParams,
  flowSubmitQuery,
  lastStatusParams,
  readFlowInfo,
  readFlowSubmit,
  readLastStatus,
  readUrgency,
  urgencyParams,
  versionAgrees
} from '../workflow/contracts'
import type { WorkflowNode } from '../workflow/types'
import { bodyWithSignature } from './file-manage-plan'
import { bodyWithRndInventors } from './mail-inventor-column'
import { buildMailSubmit, defaultUrgencyId, pickMailSubmitNodes, readMailSubmit } from './limit-mail-submit'

const LEDGER_KEY = 'patmail.fileManageSubmit.v1'
const BAD_ADDRESS = /[();；]/

export interface FileManageSubmitItem {
  fileId: string
  fileIds: string[]
  fileNames: string[]
  mailTypeId: string
  mailStyle: '1' | '2'
  mailId?: string
  /** 本地记过已提交。先读这封邮件现在的流程，再决定沿用还是另建。 */
  recall?: boolean
  subject: string
  senderId: string
  senderName: string
  senderEmail: string
  reviewerId: string
  reviewerName: string
  /** 原站签名是下拉项编号。操作员签名是要写成 HTML 的正文。 */
  signature: string
  addresses?: Pick<FileMailConfig, 'to' | 'cc'>
}

export interface FileManageExecutionStep {
  name: string
  ok: boolean
  detail?: string
}

export interface FileManageSubmitResult {
  fileId: string
  mailId: string
  state: 'submitted' | 'created' | 'unknown' | 'failed'
  message: string
  steps?: FileManageExecutionStep[]
}

export interface FileManageVerifyRequest {
  fileIds: string[]
  mailId?: string
  subject?: string
}

export interface FileManageVerifyResult {
  ok: boolean
  resolution: 'submitted' | 'created' | 'absent' | 'unresolved'
  mailId: string
  message: string
  steps: FileManageExecutionStep[]
  unlocked?: boolean
}

export interface FileManageLetterReceipt {
  state: 'submitted' | 'created' | 'unknown' | 'failed'
  mailId: string
  message: string
  steps: FileManageExecutionStep[]
  updatedAt: string
}

export interface FileManageRecoveryOptions {
  maxAutoResume?: number
  resumeDelaysMs?: readonly number[]
  autoVerifyUnknown?: boolean
}

export interface FileManageMark {
  fileId: string
  mailId: string
  state: 'created' | 'submitted' | 'unknown'
}

const PRE_EXISTING_UNKNOWN_MSG = '有一封发文的创建或提交结果还没确认，没有再次创建，也没有再次提交。'
const READ_RETRY_DELAYS_MS = [500, 1200] as const
const DEFAULT_SUBMIT_READBACK_DELAY_MS = 800
const VERIFY_FILE_CONCURRENCY = 4
const VERIFY_PAGE_SIZE = 50
const VERIFY_RECENT_LIMIT = 15

const MAIL_PROCESS_COLSEL = ';undefined;undefined;mail_subject;mailtoname;mail_type_zh_cn;customer_name;cn_name;node_name_zh_cn;update_time;now_remark;urgency_name;'

export function fileIdsOf(item: { fileId: string; fileIds?: string[] }): string[] {
  const ids = item.fileIds?.length ? item.fileIds : [item.fileId]
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    const key = id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(id)
  }
  return out
}

function sessionLedgerArea(): chrome.storage.StorageArea | null {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) return null
  return chrome.storage.session
}

function parseMarks(value: unknown): FileManageMark[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    if (!isRecord(item) || !isQueryGuid(String(item.fileId))) return []
    const state = item.state === 'created' || item.state === 'submitted' || item.state === 'unknown' ? item.state : ''
    if (!state) return []
    const mailId = typeof item.mailId === 'string' && (item.mailId === '' || isQueryGuid(item.mailId)) ? item.mailId : ''
    return [{ fileId: String(item.fileId), mailId, state }]
  })
}

function readSessionLedger(): FileManageMark[] {
  try {
    const raw = sessionStorage.getItem(LEDGER_KEY)
    return raw ? parseMarks(JSON.parse(raw)) : []
  } catch {
    return []
  }
}

let memoryMarks: FileManageMark[] | null = null
const droppedMarks = new Set<string>()
let ledgerQueue: Promise<void> = Promise.resolve()

type MarkRecovery = {
  load(): Promise<unknown>
  save(marks: unknown): void
}
let markRecovery: MarkRecovery | null = null

/** 页面启动时接上 SQLite 恢复账本。内容脚本不接，避免把账本写进原站。 */
export function bindFileManageRecovery(next: MarkRecovery): void {
  markRecovery = next
}

function markRank(state: string): number {
  if (state === 'submitted') return 3
  if (state === 'unknown') return 2
  if (state === 'created') return 1
  return 0
}

function mergeFileMarks(local: FileManageMark[], extra: FileManageMark[]): FileManageMark[] {
  const merged = new Map<string, FileManageMark>()
  for (const item of [...local, ...extra]) {
    const key = item.fileId.toLowerCase()
    const previous = merged.get(key)
    if (!previous || markRank(item.state) >= markRank(previous.state)) merged.set(key, item)
  }
  return [...merged.values()].slice(-500)
}

async function absorbFileRecovery(marks: FileManageMark[]): Promise<FileManageMark[]> {
  if (!markRecovery) return marks
  try {
    return mergeFileMarks(marks, parseMarks(await markRecovery.load()))
  } catch {
    return marks
  }
}

export function readFileManageLedger(): FileManageMark[] {
  return memoryMarks ?? readSessionLedger()
}

export async function loadFileManageLedger(): Promise<FileManageMark[]> {
  const area = sessionLedgerArea()
  if (!area) {
    memoryMarks = await absorbFileRecovery(memoryMarks ?? readSessionLedger())
    return memoryMarks
  }
  try {
    const stored = await area.get(LEDGER_KEY)
    memoryMarks = parseMarks(stored[LEDGER_KEY])
  } catch {
    memoryMarks = readSessionLedger()
  }
  memoryMarks = await absorbFileRecovery(memoryMarks)
  return memoryMarks
}

function flushLedger(): Promise<void> {
  const job = ledgerQueue.then(async () => {
    const local = memoryMarks ? memoryMarks.slice() : readSessionLedger()
    const tombstones = [...droppedMarks]
    const area = sessionLedgerArea()
    if (!area) {
      const next = local.slice(-500)
      sessionStorage.setItem(LEDGER_KEY, JSON.stringify(next))
      markRecovery?.save(next)
      return
    }
    const stored = parseMarks((await area.get(LEDGER_KEY))[LEDGER_KEY])
    const merged = new Map<string, FileManageMark>()
    for (const item of stored) {
      if (tombstones.includes(item.fileId.toLowerCase())) continue
      merged.set(item.fileId.toLowerCase(), item)
    }
    for (const item of local) {
      if (tombstones.includes(item.fileId.toLowerCase())) continue
      merged.set(item.fileId.toLowerCase(), item)
    }
    const next = [...merged.values()].slice(-500)
    memoryMarks = next
    for (const id of tombstones) droppedMarks.delete(id)
    await area.set({ [LEDGER_KEY]: next })
    markRecovery?.save(next)
  }).catch(() => {})
  ledgerQueue = job
  return job
}

export function writeFileManageMark(mark: FileManageMark): void {
  const id = mark.fileId.toLowerCase()
  droppedMarks.delete(id)
  const marks = readFileManageLedger().filter(item => item.fileId.toLowerCase() !== id)
  marks.push(mark)
  memoryMarks = marks.slice(-500)
  void flushLedger()
}

export async function clearFileManageMarks(fileIds: string[]): Promise<void> {
  const normalized = new Set(fileIds.map(id => id.trim().toLowerCase()).filter(Boolean))
  if (normalized.size === 0) return
  for (const id of normalized) droppedMarks.add(id)
  memoryMarks = readFileManageLedger().filter(item => !normalized.has(item.fileId.toLowerCase()))
  await flushLedger()
}

/** 本地记过已提交时，带上那封邮件去读现在的流程。结果没确认的停住。创建过但没提交的沿用那封。 */
export function nextFileManageAttempt(
  item: FileManageSubmitItem,
  mark: FileManageMark | undefined
): { action: 'send'; item: FileManageSubmitItem } | { action: 'skip' } | { action: 'stop'; message: string } {
  if (mark?.state === 'submitted' && mark.mailId) return { action: 'send', item: { ...item, mailId: mark.mailId, recall: true } }
  if (mark?.state === 'unknown') {
    return { action: 'stop', message: PRE_EXISTING_UNKNOWN_MSG }
  }
  if (mark?.state === 'created' && mark.mailId) return { action: 'send', item: { ...item, mailId: mark.mailId } }
  return { action: 'send', item }
}

/** 当前节点是结束才算办完。没有节点就当作这封流程已经不在。 */
export function classifyMailFlow(nodeCode: string | null, curNodeId: string | null): 'pending' | 'done' | 'open' {
  const code = (nodeCode ?? '').trim().toUpperCase()
  if (code === 'END') return 'done'
  if (!code && !(curNodeId ?? '').trim()) return 'open'
  return 'pending'
}

/** 写得成的人留下。姓名或邮箱写不成「名称(邮箱);」的跳过，不因此停住整封。 */
export function formatPeople(rows: Array<{ name: string; email: string }>): { value: string; skipped: string[] } {
  const parts: string[] = []
  const skipped: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const name = row.name.trim()
    const email = row.email.trim()
    if (!email) continue
    if (!name || !email.includes('@') || BAD_ADDRESS.test(name) || BAD_ADDRESS.test(email)) {
      skipped.push((name || email).slice(0, 40))
      continue
    }
    const key = email.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    parts.push(`${name}(${email});`)
  }
  return { value: parts.join(''), skipped }
}

export function matchConfiguredReviewer(reviewerId: string, node: WorkflowNode): { ok: true; id: string; name: string } | { ok: false; message: string } {
  if (!isQueryGuid(reviewerId)) return { ok: false, message: '还没有默认审核人。' }
  if (node.reviewerFormat === 'unknown' || node.reviewers.length === 0) {
    return { ok: false, message: '下一节点没有已确认的审核人，没有提交。' }
  }
  const match = node.reviewers.find(item => item.id.toLowerCase() === reviewerId.toLowerCase())
  if (!match || !match.name.trim()) return { ok: false, message: '默认审核人不在下一节点的候选人里，没有提交。' }
  return { ok: true, id: match.id, name: match.name.trim() }
}

function cellText(row: Record<string, unknown>, key: string, required: boolean): string | null {
  if (!Object.prototype.hasOwnProperty.call(row, key)) return required ? null : ''
  const value = row[key]
  if (typeof value === 'string') return value
  if (value === null) return ''
  return null
}

function zipText(row: Record<string, unknown>): string | null {
  if (!Object.prototype.hasOwnProperty.call(row, 'is_zip')) return null
  const value = row.is_zip
  if (value === false || value === 0 || value === '0' || value === '' || value === null) return '0'
  if (value === true || value === 1 || value === '1') return '1'
  return null
}

function saveFields(row: Record<string, unknown>, item: FileManageSubmitItem, mailId: string, to: string, cc: string, signatureHtml: string, bcc: string): Record<(typeof SAVE_KEYS)[number], string> | null {
  const mailType = cellText(row, 'mail_type_id', true)
  const customerId = cellText(row, 'customer_id', true)
  const mailsetId = cellText(row, 'mailset_id', true)
  const subject = cellText(row, 'mail_subject', true)
  const body = cellText(row, 'mail_body', true)
  const isZip = zipText(row)
  if (mailType === null || customerId === null || mailsetId === null || subject === null || body === null || isZip === null) return null
  if (!isQueryGuid(mailType) || !isQueryGuid(customerId) || !isQueryGuid(item.senderId)) return null
  const optional = {
    zip_pwd: cellText(row, 'zip_pwd', false),
    renamezip: cellText(row, 'rename_zip', false),
    reply_date: cellText(row, 'reply_date', false),
    proc_ids: cellText(row, 'proc_ids', false),
    express_id: cellText(row, 'express_id', false),
    message_id: cellText(row, 'message_id', false),
    subject_desc: cellText(row, 'subject_desc', false),
    mail_tags: cellText(row, 'mail_tags', false),
    finish_ctrl_proc: cellText(row, 'finish_ctrl_proc', false)
  }
  if (Object.values(optional).some(value => value === null)) return null
  return {
    mail_id: mailId,
    mail_type: mailType,
    customer_id: customerId,
    mailset_id: item.senderId,
    mail_to: to,
    mail_cc: cc,
    mail_bcc: bcc,
    mail_subject: item.subject,
    mail_body: bodyWithSignature(body, signatureHtml),
    is_zip: isZip,
    zip_pwd: optional.zip_pwd ?? '',
    renamezip: optional.renamezip ?? '',
    reply_date: optional.reply_date ?? '',
    proc_ids: optional.proc_ids ?? '',
    express_id: optional.express_id ?? '',
    message_id: optional.message_id ?? '',
    subject_desc: optional.subject_desc ?? '',
    mail_tags: optional.mail_tags ?? '',
    finish_ctrl_proc: optional.finish_ctrl_proc ?? ''
  }
}

function previewOf(item: FileManageSubmitItem): MailDraftPreview {
  return {
    id: item.fileId,
    customerProfileId: '',
    fileIds: fileIdsOf(item),
    files: fileIdsOf(item).map((fileId, index) => ({
      fileId,
      fileName: item.fileNames[index] ?? '',
      fileDescription: '',
      customerName: ''
    })),
    mailTypeId: item.mailTypeId,
    mailTypeName: '',
    to: [],
    cc: [],
    subject: item.subject,
    body: '',
    signature: '',
    // 2026-11-11 HAR 确认：单个来文 mailstyle=2。
    sendMode: item.mailStyle === '2' ? 'single_file' : 'merge_by_customer_description',
    status: 'ready',
    issues: [],
    ruleVersions: {},
    fingerprint: ''
  }
}

function sleepMs(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise(resolve => setTimeout(resolve, ms))
}

async function postReadWithRetry(
  transport: EasyTransport,
  op: EasyOperation,
  params: URLSearchParams
): ReturnType<EasyTransport['post']> {
  let result = await transport.post(op, params)
  for (let i = 0; i < READ_RETRY_DELAYS_MS.length; i += 1) {
    if (result.ok || !transientEasyFailure(result.error.message)) return result
    await sleepMs(READ_RETRY_DELAYS_MS[i])
    result = await transport.post(op, params)
  }
  return result
}

function pushStep(steps: FileManageExecutionStep[], name: string, ok: boolean, detail?: string): void {
  const cleanDetail = detail?.replace(/\s+/g, ' ').trim().slice(0, 900)
  steps.push({
    name,
    ok,
    ...(cleanDetail ? { detail: cleanDetail } : {}),
  })
}

function spread(item: FileManageSubmitItem, result: FileManageSubmitResult): FileManageSubmitResult[] {
  return fileIdsOf(item).map(fileId => ({ ...result, fileId }))
}

function failed(item: FileManageSubmitItem, message: string, mailId = '', steps?: FileManageExecutionStep[]): FileManageSubmitResult[] {
  return spread(item, { fileId: item.fileId, mailId, state: 'failed', message, ...(steps ? { steps } : {}) })
}

async function signatureHtmlOf(transport: EasyTransport, item: FileManageSubmitItem): Promise<{ ok: true; html: string } | { ok: false; message: string }> {
  const raw = item.signature.trim()
  if (!raw) return { ok: false, message: '还没有默认签名，没有提交。' }
  if (!isQueryGuid(raw)) {
    const html = operatorSignatureHtml(raw)
    return html ? { ok: true, html } : { ok: false, message: '还没有默认签名，没有提交。' }
  }
  const params = signatureParams(item.senderId)
  if (!params) return { ok: false, message: '发件邮箱编号无效，邮件签名没有读到，没有提交。' }
  const loaded = await postReadWithRetry(transport, 'getSignature', params)
  if (!loaded.ok) return { ok: false, message: '邮件签名没有读到，没有提交。' }
  const html = readSignatureHtml(loaded.data, raw)
  if (!html) return { ok: false, message: '发文页的邮件签名下拉里没有这条默认签名，没有提交。' }
  return { ok: true, html }
}

async function mailFlowGate(transport: EasyTransport, mailId: string): Promise<'pending' | 'done' | 'open' | 'unread'> {
  const params = flowInfoParams(mailId, 'CO')
  if (!params) return 'unread'
  const result = await postReadWithRetry(transport, 'getFlowInfo', params)
  if (!result.ok) return 'unread'
  const info = readFlowInfo(result.data, mailId)
  if (!info.ok) return 'unread'
  return classifyMailFlow(info.info.nodeCode, info.info.curNodeId)
}

async function writeLetter(
  transport: EasyTransport,
  mailId: string,
  item: FileManageSubmitItem,
  steps: FileManageExecutionStep[]
): Promise<{ ok: true; note: string } | { ok: false; message: string }> {
  const loaded = await postReadWithRetry(transport, 'getMailInfo', mailInfoParams(mailId))
  if (!loaded.ok) {
    pushStep(steps, '读取草稿与联系人', false, '发文草稿没有读到')
    return { ok: false, message: '发文草稿没有读到，没有写入收件人，也没有提交。' }
  }
  const info = readMailInfo(loaded.data, mailId)
  if (!info.ok) {
    pushStep(steps, '读取草稿与联系人', false, info.message)
    return { ok: false, message: info.message }
  }
  const customerId = cellText(info.row, 'customer_id', true)
  if (!customerId || !isQueryGuid(customerId)) {
    pushStep(steps, '读取草稿与联系人', false, '这封发文没有客户编号')
    return { ok: false, message: '这封发文没有客户编号，没有写入收件人。' }
  }
  const contacts = await loadMailContactText({ mailId, customerId }, (operation, params) => postReadWithRetry(transport, operation, params))
  if (!contacts.ok) {
    pushStep(steps, '读取草稿与联系人', false, '发文联系人没有读到')
    return { ok: false, message: '发文联系人没有读到，没有写入收件人，也没有提交。' }
  }
  if (!contacts.data.complete) {
    const msg = retryCreatedDraft(contacts.data.message || '发文联系人没有读全，没有写入收件人，也没有提交。')
    pushStep(steps, '读取草稿与联系人', false, msg)
    return { ok: false, message: msg }
  }
  const cases = contacts.data.rows.filter(row => row.group === 'case')
  const sales = contacts.data.rows.filter(row => row.group === 'sales')
  const to = formatPeople(cases)
  if (!to.value) {
    const who = to.skipped[0]
    const msg = who ? `案件联系人「${who}」的姓名或邮箱不能写成「名称(邮箱);」，没有可以写入的收件人，没有提交。` : '发文页没有案件联系人邮箱，没有提交。'
    pushStep(steps, '读取草稿与联系人', false, msg)
    return { ok: false, message: msg }
  }
  const business = formatPeople(sales)
  const sender = formatPeople([{ name: item.senderName, email: item.senderEmail }])
  const addresses = fileMailAddresses(item.addresses, to.value, business.value, { name: item.senderName, email: item.senderEmail })
  const cc = addresses.cc
  pushStep(steps, '读取草稿与联系人', true, `案件联系人 ${cases.length} 位，商务 ${sales.length} 位`)

  const signature = await signatureHtmlOf(transport, item)
  if (!signature.ok) {
    pushStep(steps, '读取签名与正文', false, signature.message)
    return signature
  }
  const rawBody = typeof info.row.mail_body === 'string' ? info.row.mail_body : ''
  const withInventors = await bodyWithRndInventors(transport, mailId, rawBody)
  if (!withInventors.ok) {
    pushStep(steps, '读取签名与正文', false, withInventors.message)
    return withInventors
  }
  const row = withInventors.html === rawBody ? info.row : { ...info.row, mail_body: withInventors.html }
  const bcc = await mailBccToSave(info.row, mailId, customerId, (operation, params) => postReadWithRetry(transport, operation, params))
  if (bcc === null) {
    pushStep(steps, '读取签名与正文', false, '发文草稿的密送读不全')
    return { ok: false, message: '发文草稿的密送读不全，没有改地址。' }
  }
  const fields = saveFields(row, item, mailId, addresses.to, cc, signature.html, bcc)
  if (!fields) {
    pushStep(steps, '读取签名与正文', false, '主题、正文或发件邮箱读不全')
    return { ok: false, message: '发文草稿的主题、正文或发件邮箱读不全，没有改地址。' }
  }
  pushStep(steps, '读取签名与正文', true, '已就绪')

  const saved = await transport.post('saveMailInfo', saveParams(fields))
  if (!saved.ok) {
    pushStep(steps, '保存收件人、抄送与正文', false, '保存响应无法确认')
    return { ok: false, message: '保存收件人的响应无法确认，没有提交。再点一次会沿用这封发文，不会重新创建。' }
  }
  const status = readSaveMailInfo(saved.data)
  if (status.status !== 'ok') {
    const msg = status.status === 'failed' ? 'EASY 拒绝了这次保存。发文已创建，没有提交。' : '保存收件人的响应无法确认，没有提交。再点一次会沿用这封发文，不会重新创建。'
    pushStep(steps, '保存收件人、抄送与正文', false, msg)
    return { ok: false, message: msg }
  }
  const skipped = [...to.skipped, ...business.skipped, ...sender.skipped]
  const left = skipped.length ? `写不成的没有写入：${skipped.join('、')}。` : ''
  const inventors = withInventors.note ? `${withInventors.note}` : ''
  pushStep(steps, '保存收件人、抄送与正文', true, left || '保存成功')
  return { ok: true, note: `收件人保留案件联系人并按客户配置追加，抄送按客户配置（未设置时为发件人和商务），正文写入所选签名格式。${inventors}${left}` }
}

function mailInfoParams(mailId: string): URLSearchParams {
  const params = new URLSearchParams()
  params.set('Call', 'GetMailInfo')
  params.set('mail_id', mailId)
  params.set('log_pagename', 'mail.aspx')
  return params
}

/** 恢复草稿前核对原站完整附件集合，防止改单封后沿用旧合并草稿。只读，不修改附件。 */
async function reusedFilesMatch(transport: EasyTransport, mailId: string, expected: string[]): Promise<boolean> {
  const actual: string[] = []
  for (let page = 1; page <= 21; page += 1) {
    const loaded = await postReadWithRetry(transport, 'getMailFile', listParams('GetMailFile', mailId, page))
    if (!loaded.ok) return false
    const parsed = readTableRows(loaded.data, 'file_id', 'file_name')
    if (parsed.state !== 'known') return false
    actual.push(...parsed.rows.map(row => row.id.toLowerCase()))
    if (actual.length > expected.length || (parsed.total !== null && parsed.total > expected.length)) return false
    const complete = parsed.total !== null ? actual.length === parsed.total : parsed.rows.length < 5
    if (complete) {
      const wanted = [...expected].map(id => id.toLowerCase()).sort()
      return actual.length === wanted.length && actual.sort().every((id, i) => id === wanted[i])
    }
    if (!parsed.rows.length) return false
  }
  return false
}

async function submitOne(
  transport: EasyTransport,
  item: FileManageSubmitItem,
  readbackDelayMs = DEFAULT_SUBMIT_READBACK_DELAY_MS
): Promise<FileManageSubmitResult[]> {
  const steps: FileManageExecutionStep[] = []
  let mailId = item.mailId ?? ''
  if (item.recall && mailId) {
    const gate = await mailFlowGate(transport, mailId)
    if (gate === 'unread') {
      pushStep(steps, '核对旧发文流程', false, `未能读取 ${mailId} 当前流程状态`)
      return spread(item, { fileId: item.fileId, mailId, state: 'unknown', message: '发文状态没有读到，没有再创建。', steps })
    }
    if (gate === 'pending') {
      pushStep(steps, '核对旧发文流程', true, `原发文 ${mailId} 仍在审核中，跳过重复创建`)
      return spread(item, { fileId: item.fileId, mailId, state: 'failed', message: '这封还在审核里，没有再创建。', steps })
    }
    pushStep(steps, '核对旧发文流程', true, gate === 'done' ? '旧发文已办结，重新创建' : '旧流程已不在，重新创建')
    mailId = ''
  }
  if (mailId) {
    const matched = await reusedFilesMatch(transport, mailId, fileIdsOf(item))
    if (!matched) {
      pushStep(steps, '核对已有草稿附件', false, `草稿 ${mailId} 附件与本次选择不一致或未能完整核对`)
      return spread(item, { fileId: item.fileId, mailId, state: 'created', message: '已有草稿的附件与本次选择不一致或未能完整核对，没有写入或提交。请先到 EASY 核对原草稿。', steps })
    }
    pushStep(steps, '核对已有草稿附件', true, `复用草稿 ${mailId}`)
  }
  if (!mailId) {
    const params = buildMailCustomerParams(previewOf(item))
    if (!params.ok) {
      pushStep(steps, '创建发文草稿', false, params.message)
      return failed(item, params.message, '', steps)
    }
    const created = await transport.post('mailCustomer', params.params)
    if (!created.ok) {
      pushStep(steps, '创建发文草稿', false, created.error.message || '创建发文的响应无法确认')
      return spread(item, { fileId: item.fileId, mailId: '', state: 'unknown', message: '创建发文的响应无法确认，没有再次创建。', steps })
    }
    const read = readMailCustomer(created.data)
    if (read.status !== 'ok') {
      pushStep(steps, '创建发文草稿', false, read.message)
      return spread(item, { fileId: item.fileId, mailId: '', state: 'unknown', message: read.message, steps })
    }
    mailId = read.data.mailId
    pushStep(steps, '创建发文草稿', true, `mail_id=${mailId}`)
  }
  const addressed = await writeLetter(transport, mailId, item, steps)
  if (!addressed.ok) return spread(item, { fileId: item.fileId, mailId, state: 'created', message: addressed.message, steps })
  const held = (message: string, state: FileManageSubmitResult['state'] = 'created'): FileManageSubmitResult[] => spread(item, {
    fileId: item.fileId,
    mailId,
    state,
    message: state === 'created' ? retryCreatedDraft(message) : message,
    steps,
  })
  const infoParams = flowInfoParams(mailId, 'CO')
  if (!infoParams) {
    pushStep(steps, '读取审批流程与审核人', false, '流程查询参数无效')
    return held('流程查询参数无效。')
  }
  const infoResult = await postReadWithRetry(transport, 'getFlowInfo', infoParams)
  if (!infoResult.ok) {
    pushStep(steps, '读取审批流程与审核人', false, infoResult.error.message)
    return held(infoResult.error.message)
  }
  const info = readFlowInfo(infoResult.data, mailId)
  if (!info.ok) {
    pushStep(steps, '读取审批流程与审核人', false, info.message)
    return held(info.message)
  }
  const nodeParams = flowSubmitQuery(info.info)
  if (!nodeParams) {
    pushStep(steps, '读取审批流程与审核人', false, '当前流程字段不足以读取下一节点')
    return held('当前流程字段不足以读取下一节点。')
  }
  const nodeResult = await postReadWithRetry(transport, 'getFlowSubmit', nodeParams)
  if (!nodeResult.ok) {
    pushStep(steps, '读取审批流程与审核人', false, nodeResult.error.message)
    return held(nodeResult.error.message)
  }
  const nodes = readFlowSubmit(nodeResult.data)
  if (!nodes.ok) {
    pushStep(steps, '读取审批流程与审核人', false, nodes.message)
    return held(nodes.message)
  }
  const picked = pickMailSubmitNodes(nodes.nodes)
  if (!picked.ok) {
    pushStep(steps, '读取审批流程与审核人', false, picked.message)
    return held(picked.message)
  }
  const reviewer = matchConfiguredReviewer(item.reviewerId, picked.next)
  if (!reviewer.ok) {
    pushStep(steps, '读取审批流程与审核人', false, reviewer.message)
    return held(`发文已创建。${reviewer.message}`)
  }
  pushStep(steps, '读取审批流程与审核人', true, `下一审核人：${reviewer.name}`)

  const urgencyResult = await postReadWithRetry(transport, 'getUrgencyList', urgencyParams())
  if (!urgencyResult.ok) {
    pushStep(steps, '校验缓急与流程版本', false, urgencyResult.error.message)
    return held(urgencyResult.error.message)
  }
  const urgency = readUrgency(urgencyResult.data)
  if (!urgency.ok) {
    pushStep(steps, '校验缓急与流程版本', false, urgency.message)
    return held(urgency.message)
  }
  const urgencyId = defaultUrgencyId(urgency.items)
  if (!urgencyId) {
    pushStep(steps, '校验缓急与流程版本', false, '缓急没有唯一的默认项')
    return held('缓急没有唯一的默认项，没有提交。')
  }
  const lastParams = lastStatusParams(mailId, info.info.flowType)
  if (!lastParams) {
    pushStep(steps, '校验缓急与流程版本', false, '流程版本查询参数无效')
    return held('流程版本查询参数无效。')
  }
  const lastResult = await postReadWithRetry(transport, 'getFlowLastStatus', lastParams)
  if (!lastResult.ok) {
    pushStep(steps, '校验缓急与流程版本', false, lastResult.error.message)
    return held(lastResult.error.message)
  }
  const last = readLastStatus(lastResult.data)
  if (!last.ok) {
    pushStep(steps, '校验缓急与流程版本', false, last.message)
    return held(last.message)
  }
  const version = versionAgrees(info.info.status, info.info.updateTimeSs, last.present, last.token)
  if (version !== 'match') {
    pushStep(steps, '校验缓急与流程版本', false, '流程版本对不上')
    return held('流程版本对不上，没有提交。')
  }
  const built = buildMailSubmit({
    info: info.info,
    current: picked.current,
    next: picked.next,
    reviewer: { id: reviewer.id, name: reviewer.name },
    urgencyId
  })
  if (!built.params) {
    const msg = built.blockers[0] || '提交参数不完整。'
    pushStep(steps, '校验缓急与流程版本', false, msg)
    return held(msg)
  }
  pushStep(steps, '校验缓急与流程版本', true, '校验通过')

  const submitted = await transport.post('mailSubmit', built.params)
  const outcome = submitted.ok ? readMailSubmit(submitted.data) : null
  const isAmbiguous = !submitted.ok || (outcome !== null && !outcome.ok && outcome.kind === 'unknown')
  if (isAmbiguous) {
    await sleepMs(readbackDelayMs)
    const gate = await mailFlowGate(transport, mailId)
    if (gate === 'pending' || gate === 'done') {
      pushStep(steps, '提交审核', true, '提交响应异常，回查原站确认已提交审核')
      const count = fileIdsOf(item).length
      const head = count > 1 ? `已把 ${count} 个文件合成一封，提交给默认审核人（经回查确认）。` : '已提交给默认审核人（经回查确认）。'
      return held(`${head}${addressed.note}`, 'submitted')
    }
    if (gate === 'open') {
      pushStep(steps, '提交审核', false, '提交响应异常，回查原站确认仍在草稿状态，可直接续传')
      return held('提交响应异常，但回查原站确认仍在草稿状态，没有重复提交，再点一次可直接续传。', 'created')
    }
    pushStep(steps, '提交审核', false, '提交响应异常且原站回查失败，已锁定待核验')
    return held('提交响应无法确认，没有再次提交。', 'unknown')
  }
  if (outcome && !outcome.ok) {
    pushStep(steps, '提交审核', false, outcome.message)
    return held(outcome.message, 'created')
  }
  pushStep(steps, '提交审核', true, `已提交给 ${reviewer.name}`)
  const count = fileIdsOf(item).length
  const head = count > 1 ? `已把 ${count} 个文件合成一封，提交给默认审核人。` : '已提交给默认审核人。'
  return held(`${head}${addressed.note}`, 'submitted')
}

function mailListParams(call: 'Getmaildraft' | 'GetProcessByTypeCO', pageSize = VERIFY_PAGE_SIZE): URLSearchParams {
  const params = new URLSearchParams()
  params.set('Call', call)
  params.set('pageIndex', '1')
  params.set('pageSize', String(pageSize))
  params.set('searchKey', '')
  params.set('colsel', call === 'GetProcessByTypeCO' ? MAIL_PROCESS_COLSEL : '')
  params.set('_t', String(Date.now()))
  params.set('log_pagename', call === 'Getmaildraft' ? 'maildraft.aspx' : 'ProcessNew.aspx')
  return params
}

function parseEasyListResponse(
  data: unknown
): { ok: true; rows: Array<Record<string, unknown>>; total: number } | { ok: false; error: string } {
  if (!isRecord(data)) return { ok: false, error: 'EASY 列表响应格式无效。' }
  const ci = isRecord(data.ClientInfo) ? data.ClientInfo : {}
  if (ci.IsLogin === false) return { ok: false, error: 'EASY 登录已失效，请重新登录后再核验。' }
  if (ci.Status === false) {
    const msg = typeof ci.Message === 'string' && ci.Message.trim() ? ci.Message.trim() : '服务端返回异常'
    return { ok: false, error: msg }
  }
  const rows = Array.isArray(data.TableRows)
    ? data.TableRows.filter((row): row is Record<string, unknown> => isRecord(row))
    : data.TableRows === null || data.TableRows === undefined
      ? []
      : null
  if (rows === null) return { ok: false, error: 'EASY 列表未返回有效的 TableRows。' }
  const rawTotal = data.TableRowsCount
  const total = typeof rawTotal === 'string' && /^\d+$/.test(rawTotal.trim())
    ? Number(rawTotal.trim())
    : typeof rawTotal === 'number' && Number.isSafeInteger(rawTotal) && rawTotal >= 0
      ? rawTotal
      : rows.length
  return { ok: true, rows, total: Math.max(total, rows.length) }
}

/** 纯只读核验原站发文状态：有 mailId 直查流程与草稿；无 mailId 并发扫描草稿箱与发文流程并按附件 file_id 匹配。 */
export async function verifyFileManageMail(
  transport: EasyTransport,
  req: FileManageVerifyRequest
): Promise<FileManageVerifyResult> {
  const steps: FileManageExecutionStep[] = []
  const cleanFileIds = Array.from(new Set(req.fileIds.map(id => id.trim().toLowerCase()).filter(Boolean)))
  const expectedFileSet = new Set(cleanFileIds)
  const mailId = (req.mailId ?? '').trim()

  if (mailId && isQueryGuid(mailId)) {
    const infoParams = flowInfoParams(mailId, 'CO')
    if (!infoParams) {
      pushStep(steps, '核验参数校验', false, '流程查询参数无效')
      return { ok: false, resolution: 'unresolved', mailId, message: '流程查询参数无效。', steps }
    }
    const [flowRes, mailRes] = await Promise.all([
      postReadWithRetry(transport, 'getFlowInfo', infoParams),
      postReadWithRetry(transport, 'getMailInfo', mailInfoParams(mailId)),
    ])
    const flowInfo = flowRes.ok ? readFlowInfo(flowRes.data, mailId) : null
    const flowState = flowInfo?.ok ? classifyMailFlow(flowInfo.info.nodeCode, flowInfo.info.curNodeId) : 'unread'

    if (flowState === 'pending' || flowState === 'done') {
      pushStep(steps, '核验发文流程', true, flowState === 'done' ? `原站流程已办结（${mailId}）` : `原站已在审核中（${mailId}）`)
      return {
        ok: true,
        resolution: 'submitted',
        mailId,
        message: flowState === 'done' ? '已核验：原站发文流程已办结。' : '已核验：原站发文已在审核流程中。',
        steps,
      }
    }

    const mailInfo = mailRes.ok ? readMailInfo(mailRes.data, mailId) : null
    if (mailInfo?.ok) {
      pushStep(steps, '核验发文草稿', true, `原站存在草稿（${mailId}），可继续完善并提交`)
      return {
        ok: true,
        resolution: 'created',
        mailId,
        message: '已核验：原站存在未提交草稿，可直接续传提交。',
        steps,
      }
    }

    const mailRec = mailRes.ok && isRecord(mailRes.data) ? mailRes.data : null
    const mailCi = mailRec && isRecord(mailRec.ClientInfo) ? mailRec.ClientInfo : null
    const rawMailRow = mailRec ? mailRec.mail_info ?? mailRec.MailInfo ?? mailRec.TableRows ?? null : undefined
    const isMailEmpty = rawMailRow === null || (Array.isArray(rawMailRow) && rawMailRow.length === 0)
    const confirmedAbsent =
      mailRes.ok &&
      mailCi?.IsLogin === true &&
      mailCi?.Status === true &&
      isMailEmpty &&
      flowState === 'open'

    if (confirmedAbsent) {
      pushStep(steps, '核验原站存在性', true, '原站未查到该草稿，已确认不存在，可解除锁定')
      return {
        ok: true,
        resolution: 'absent',
        mailId: '',
        message: '已核验：原站未查到该草稿，已解除锁定，可重新创建并提交。',
        steps,
      }
    }

    const reason = !flowRes.ok
      ? flowRes.error.message
      : !mailRes.ok
        ? mailRes.error.message
        : '原站回执不足以确认该发文是否存在'
    pushStep(steps, '核验原站存在性', false, reason)
    return {
      ok: false,
      resolution: 'unresolved',
      mailId,
      message: `暂无法确认原站状态：${reason}。已保留防重锁定。`,
      steps,
    }
  }

  const [draftRes, processRes] = await Promise.all([
    postReadWithRetry(transport, 'getMailDraft', mailListParams('Getmaildraft')),
    postReadWithRetry(transport, 'mailProcess', mailListParams('GetProcessByTypeCO')),
  ])
  if (!draftRes.ok) {
    pushStep(steps, '扫描发文草稿箱', false, draftRes.error.message)
    return { ok: false, resolution: 'unresolved', mailId: '', message: `扫描草稿箱失败：${draftRes.error.message}`, steps }
  }
  if (!processRes.ok) {
    pushStep(steps, '扫描发文待办流程', false, processRes.error.message)
    return { ok: false, resolution: 'unresolved', mailId: '', message: `扫描待办流程失败：${processRes.error.message}`, steps }
  }

  const draftParsed = parseEasyListResponse(draftRes.data)
  if (!draftParsed.ok) {
    pushStep(steps, '扫描发文草稿箱', false, draftParsed.error)
    return { ok: false, resolution: 'unresolved', mailId: '', message: `扫描草稿箱失败：${draftParsed.error}`, steps }
  }
  const procParsed = parseEasyListResponse(processRes.data)
  if (!procParsed.ok) {
    pushStep(steps, '扫描发文待办流程', false, procParsed.error)
    return { ok: false, resolution: 'unresolved', mailId: '', message: `扫描待办流程失败：${procParsed.error}`, steps }
  }
  pushStep(steps, '扫描发文草稿箱', true, `共 ${draftParsed.total} 条（本页 ${draftParsed.rows.length} 条）`)
  pushStep(steps, '扫描发文待办流程', true, `共 ${procParsed.total} 条（本页 ${procParsed.rows.length} 条）`)

  const normSubj = (req.subject ?? '').trim().replace(/\s+/g, '').toLowerCase()
  type Candidate = { mailId: string; kind: 'submitted' | 'created'; priority: number; subject: string }
  const seen = new Set<string>()
  const subjectHits: Candidate[] = []
  const recentRows: Candidate[] = []

  const addCandidate = (row: Record<string, unknown>, kind: 'submitted' | 'created'): void => {
    const id = typeof row.mail_id === 'string' ? row.mail_id.trim() : ''
    if (!id || !isQueryGuid(id)) return
    const key = id.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    const subject = typeof row.mail_subject === 'string' ? row.mail_subject.trim() : ''
    const isMatch = normSubj.length > 0 && subject.replace(/\s+/g, '').toLowerCase().includes(normSubj)
    const entry: Candidate = { mailId: id, kind, priority: isMatch ? 0 : 1, subject }
    if (isMatch) subjectHits.push(entry)
    else if (recentRows.length < VERIFY_RECENT_LIMIT) recentRows.push(entry)
  }

  for (const row of procParsed.rows) addCandidate(row, 'submitted')
  for (const row of draftParsed.rows) addCandidate(row, 'created')
  const candidates = [...subjectHits, ...recentRows]

  let cursor = 0
  let inspectError = ''
  const matched: Candidate[] = []
  const inspectOne = async (cand: Candidate): Promise<void> => {
    const loaded = await postReadWithRetry(transport, 'getMailFile', listParams('GetMailFile', cand.mailId, 1))
    if (!loaded.ok) {
      inspectError = inspectError || loaded.error.message
      return
    }
    const parsed = readTableRows(loaded.data, 'file_id', 'file_name')
    if (parsed.state !== 'known') {
      inspectError = inspectError || `无法解析候选发文 ${cand.mailId} 的附件列表`
      return
    }
    if (parsed.rows.some(row => expectedFileSet.has(row.id.toLowerCase()))) {
      matched.push(cand)
    }
  }

  await Promise.all(
    new Array(Math.min(VERIFY_FILE_CONCURRENCY, candidates.length)).fill(0).map(async () => {
      while (cursor < candidates.length) {
        const cand = candidates[cursor++]
        if (!cand) return
        await inspectOne(cand)
      }
    })
  )

  if (inspectError) {
    pushStep(steps, '核对候选发文附件', false, inspectError)
    return {
      ok: false,
      resolution: 'unresolved',
      mailId: '',
      message: `核对候选发文附件失败：${inspectError}。已保留防重锁定。`,
      steps,
    }
  }

  const submittedMatch = matched.find(c => c.kind === 'submitted')
  const draftMatch = matched.find(c => c.kind === 'created')
  const hit = submittedMatch ?? draftMatch
  if (hit) {
    pushStep(
      steps,
      '核对候选发文附件',
      true,
      hit.kind === 'submitted' ? `命中已提审发文 ${hit.mailId}` : `命中草稿 ${hit.mailId}`
    )
    return {
      ok: true,
      resolution: hit.kind,
      mailId: hit.mailId,
      message: hit.kind === 'submitted'
        ? `已核验：原站已存在该文件的待办发文（${hit.mailId}）。`
        : `已核验：原站草稿箱已存在该文件草稿（${hit.mailId}），可直接续传提交。`,
      steps,
    }
  }

  const truncated = draftParsed.total > VERIFY_PAGE_SIZE || procParsed.total > VERIFY_PAGE_SIZE
  if (truncated) {
    pushStep(steps, '核对候选发文附件', false, `已检查 ${candidates.length} 封候选，但原站列表超过 ${VERIFY_PAGE_SIZE} 条，无法排除未扫描页`)
    return {
      ok: false,
      resolution: 'unresolved',
      mailId: '',
      message: `原站草稿或待办超过 ${VERIFY_PAGE_SIZE} 条且前 ${VERIFY_PAGE_SIZE} 条未匹配到该文件，已保留锁定，请到 EASY 人工核对。`,
      steps,
    }
  }

  pushStep(steps, '核对候选发文附件', true, `已检查 ${candidates.length} 封候选，未发现包含该文件的草稿或待办`)
  return {
    ok: true,
    resolution: 'absent',
    mailId: '',
    message: '已核验：原站草稿箱和待办流程中均未查到该文件，已解除锁定，可重新创建并提交。',
    steps,
  }
}

export async function submitFileManageBatch(
  transport: EasyTransport,
  items: FileManageSubmitItem[],
  options?: { readbackDelayMs?: number }
): Promise<{ stopped: boolean; results: FileManageSubmitResult[] }> {
  if (!isWriteSwitchOpen()) {
    return {
      stopped: true,
      results: [{
        fileId: '',
        mailId: '',
        state: 'failed',
        message: '写开关已关闭，没有提交到 EASY。',
        steps: [{ name: '写开关校验', ok: false, detail: '写开关已关闭，已拦截发送' }],
      }],
    }
  }
  const results: FileManageSubmitResult[] = []
  const finish = async (stopped: boolean): Promise<{ stopped: boolean; results: FileManageSubmitResult[] }> => {
    for (const result of results) {
      if (!isQueryGuid(result.fileId)) continue
      if (result.state === 'submitted' || result.state === 'unknown' || (result.state === 'created' && result.mailId)) {
        writeFileManageMark({ fileId: result.fileId, mailId: result.mailId, state: result.state })
      }
    }
    await ledgerQueue
    return { stopped, results }
  }
  const readbackDelayMs = options?.readbackDelayMs ?? DEFAULT_SUBMIT_READBACK_DELAY_MS
  for (const item of items) {
    const letter = await submitOne(transport, item, readbackDelayMs)
    results.push(...letter.map(result => result.message.length > 8000 ? { ...result, message: result.message.slice(0, 8000) } : result))
    const reviewing = letter.length > 0 && letter.every(result => result.message.includes('还在审核里'))
    if (!reviewing && letter.some(result => result.state !== 'submitted')) return finish(true)
  }
  return finish(false)
}

export function summarizeFileManageSubmit(results: FileManageSubmitResult[], stopped: boolean): string {
  const submitted = results.filter(item => item.state === 'submitted')
  const letters = new Set(submitted.map(item => item.mailId).filter(Boolean)).size
  const last = results[results.length - 1]
  const head = !submitted.length
    ? '没有提交到审核人。'
    : `已提交 ${letters} 封给默认审核人。`
  if (!last) return head
  return stopped ? `${head}${last.message}` : head
}

export function fileManageSubmitShouldHalt(text: string): boolean {
  if (text.startsWith('已提交')) return false
  if (text === PRE_EXISTING_UNKNOWN_MSG) return false
  if (text.includes('不能写成') || text.includes('还在审核里')) return false
  if (/无法确认|没有再次|写开关|登录已失效/.test(text)) return true
  if (transientEasyFailure(text)) return false
  return /没有提交到审核人/.test(text)
}

function remember(results: FileManageSubmitResult[]): void {
  for (const result of results) {
    if (!isQueryGuid(result.fileId)) continue
    if (result.state === 'submitted' || result.state === 'unknown' || (result.state === 'created' && result.mailId)) {
      writeFileManageMark({ fileId: result.fileId, mailId: result.mailId, state: result.state })
    }
  }
}

/** 按文件编号沿用上次没完成的发文，并返回每一步回执明细。 */
export async function runFileManageSubmitDetailed(
  bridge: MessageBridge,
  userId: string,
  items: FileManageSubmitItem[]
): Promise<{ text: string; results: FileManageSubmitResult[] }> {
  await loadFileManageLedger()
  const ledger = readFileManageLedger()
  const pending: FileManageSubmitItem[] = []
  let skipped = false
  for (const item of items) {
    const fresh: string[] = []
    const freshNames: string[] = []
    const reused = new Map<string, { ids: string[]; names: string[]; recall: boolean }>()
    let blocked = false
    const ids = fileIdsOf(item)
    for (const fileId of ids) {
      const index = ids.indexOf(fileId)
      const single: FileManageSubmitItem = { ...item, fileId, fileIds: [fileId], fileNames: [item.fileNames[index] ?? ''] }
      delete single.mailId
      delete single.recall
      const mark = ledger.find(entry => entry.fileId.toLowerCase() === fileId.toLowerCase())
      const next = nextFileManageAttempt(single, mark)
      if (next.action === 'stop') {
        const stopStep: FileManageExecutionStep = {
          name: '核对本地账本',
          ok: false,
          detail: '上次写入或提审结果未确认，已拦截重复操作，请点击「核验回执」核对原站。',
        }
        return {
          text: next.message,
          results: [{
            fileId,
            mailId: mark?.mailId ?? '',
            state: 'unknown',
            message: next.message,
            steps: [stopStep],
          }],
        }
      }
      if (next.action === 'skip') {
        skipped = true
        blocked = true
        continue
      }
      if (next.item.mailId) {
        const list = reused.get(next.item.mailId) ?? { ids: [], names: [], recall: false }
        list.ids.push(fileId)
        list.names.push(item.fileNames[index] ?? '')
        if (next.item.recall) list.recall = true
        reused.set(next.item.mailId, list)
      } else {
        fresh.push(fileId)
        freshNames.push(item.fileNames[index] ?? '')
      }
    }
    if (fresh.length) {
      const nextItem: FileManageSubmitItem = { ...item, fileId: fresh[0], fileIds: fresh, fileNames: freshNames }
      delete nextItem.mailId
      delete nextItem.recall
      pending.push(nextItem)
    }
    for (const [mailId, group] of reused) {
      const nextItem: FileManageSubmitItem = { ...item, fileId: group.ids[0], fileIds: group.ids, fileNames: group.names, mailId }
      delete nextItem.recall
      if (group.recall) nextItem.recall = true
      pending.push(nextItem)
    }
    if (!fresh.length && reused.size === 0 && !blocked && !ids.length) skipped = true
  }
  if (!pending.length) {
    return { text: skipped ? '这些文件已经提交过，没有再创建。' : '没有要提交的文件。', results: [] }
  }
  const response = await bridge.request({ type: MessageType.SubmitFileManage, payload: { userId, items: pending } })
  if (response.type === MessageType.Error) {
    return {
      text: response.payload.message,
      results: [{
        fileId: pending[0]?.fileId ?? '',
        mailId: pending[0]?.mailId ?? '',
        state: 'failed',
        message: response.payload.message,
        steps: [{ name: '调用后台发文通道', ok: false, detail: response.payload.message }],
      }],
    }
  }
  if (response.type !== MessageType.SubmitFileManageResult) {
    return {
      text: '提交返回了意外结果，没有继续。',
      results: [{
        fileId: pending[0]?.fileId ?? '',
        mailId: pending[0]?.mailId ?? '',
        state: 'failed',
        message: '提交返回了意外结果，没有继续。',
        steps: [{ name: '调用后台发文通道', ok: false, detail: '返回了意外消息类型' }],
      }],
    }
  }
  remember(response.payload.results)
  await ledgerQueue
  return {
    text: summarizeFileManageSubmit(response.payload.results, response.payload.stopped),
    results: response.payload.results,
  }
}

export async function runFileManageSubmit(bridge: MessageBridge, userId: string, items: FileManageSubmitItem[]): Promise<string> {
  return (await runFileManageSubmitDetailed(bridge, userId, items)).text
}

/** 核验原站发文状态并同步本地防重账本；原站确认不存在时自动解锁。 */
export async function runFileManageVerify(
  bridge: MessageBridge,
  req: FileManageVerifyRequest
): Promise<FileManageVerifyResult> {
  const response = await bridge.request({ type: MessageType.VerifyFileManage, payload: req })
  if (response.type === MessageType.Error) {
    return {
      ok: false,
      resolution: 'unresolved',
      mailId: req.mailId ?? '',
      message: response.payload.message,
      steps: [{ name: '调用核验通道', ok: false, detail: response.payload.message }],
    }
  }
  if (response.type !== MessageType.VerifyFileManageResult) {
    return {
      ok: false,
      resolution: 'unresolved',
      mailId: req.mailId ?? '',
      message: '核验返回了意外结果。',
      steps: [{ name: '调用核验通道', ok: false, detail: '返回了意外消息类型' }],
    }
  }
  const result = response.payload
  if (result.resolution === 'submitted' && result.mailId) {
    for (const fileId of req.fileIds) {
      if (isQueryGuid(fileId)) writeFileManageMark({ fileId, mailId: result.mailId, state: 'submitted' })
    }
    await ledgerQueue
  } else if (result.resolution === 'created' && result.mailId) {
    for (const fileId of req.fileIds) {
      if (isQueryGuid(fileId)) writeFileManageMark({ fileId, mailId: result.mailId, state: 'created' })
    }
    await ledgerQueue
  } else if (result.resolution === 'absent') {
    await clearFileManageMarks(req.fileIds)
    return { ...result, unlocked: true }
  }
  return result
}

const MAX_AUDIT_STEPS = 30
const DEFAULT_RESUME_DELAYS_MS = [1200, 2500] as const

export function isTransientFileManageFailure(message: string): boolean {
  if (/写开关|登录已失效|拒绝了这次保存|不在下一节点|没有默认审核人|不能写成|附件与本次选择不一致|还在审核里|没有案件联系人/.test(message)) {
    return false
  }
  if (transientEasyFailure(message)) return true
  return /系统繁忙|稍后重试|请稍候|timeout|HTTP 5\d\d|HTTP 408|HTTP 429|message port closed|Receiving end does not exist|网络|连接中断|保存收件人的响应无法确认|仍在草稿状态/i.test(message)
}

function mergeSteps(base: FileManageExecutionStep[], extra: readonly FileManageExecutionStep[] | undefined): FileManageExecutionStep[] {
  if (!extra?.length) return base
  const next = [...base, ...extra]
  return next.length > MAX_AUDIT_STEPS ? next.slice(-MAX_AUDIT_STEPS) : next
}

async function safeVerify(
  bridge: MessageBridge,
  req: FileManageVerifyRequest
): Promise<FileManageVerifyResult> {
  try {
    return await runFileManageVerify(bridge, req)
  } catch (error) {
    const msg = error instanceof Error ? error.message : '核验通道异常'
    return {
      ok: false,
      resolution: 'unresolved',
      mailId: req.mailId ?? '',
      message: msg,
      steps: [{ name: '调用核验通道', ok: false, detail: msg }],
    }
  }
}

async function safeSubmitOne(
  bridge: MessageBridge,
  userId: string,
  item: FileManageSubmitItem
): Promise<{ text: string; results: FileManageSubmitResult[] }> {
  try {
    return await runFileManageSubmitDetailed(bridge, userId, [item])
  } catch (error) {
    const msg = error instanceof Error ? error.message : '发文通道异常'
    return {
      text: msg,
      results: [{
        fileId: item.fileId,
        mailId: item.mailId ?? '',
        state: 'failed',
        message: msg,
        steps: [{ name: '调用后台发文通道', ok: false, detail: msg }],
      }],
    }
  }
}

/** 批量或单封发送时自动执行「待核验先自愈 → 瞬时异常有界退避续传」，并完整保留逐步审计日志。 */
export async function runFileManageSubmitWithRecovery(
  bridge: MessageBridge,
  userId: string,
  item: FileManageSubmitItem,
  options: FileManageRecoveryOptions = {}
): Promise<{ text: string; results: FileManageSubmitResult[] }> {
  const maxAutoResume = Math.max(0, options.maxAutoResume ?? 2)
  const resumeDelaysMs = options.resumeDelaysMs?.length ? options.resumeDelaysMs : DEFAULT_RESUME_DELAYS_MS
  const autoVerifyUnknown = options.autoVerifyUnknown !== false
  const fileIds = fileIdsOf(item)
  let auditSteps: FileManageExecutionStep[] = []

  const attachAudit = (out: { text: string; results: FileManageSubmitResult[] }): { text: string; results: FileManageSubmitResult[] } => {
    if (!out.results.length) return out
    return {
      text: out.text,
      results: out.results.map((result, idx) => (idx === 0 ? { ...result, steps: auditSteps } : result)),
    }
  }

  // 1. Pre-flight self-heal for pre-existing unknown ledger marks
  if (autoVerifyUnknown && fileIds.length > 0) {
    await loadFileManageLedger()
    const ledger = readFileManageLedger()
    const idSet = new Set(fileIds.map(id => id.toLowerCase()))
    const unknownMark = ledger.find(entry => idSet.has(entry.fileId.toLowerCase()) && entry.state === 'unknown')
    if (unknownMark) {
      pushStep(auditSteps, '启动自动核验', true, unknownMark.mailId ? `检测到未确认记录（mail_id=${unknownMark.mailId}），先核验原站` : '检测到未确认记录，先扫描原站草稿箱与待办')
      const verified = await safeVerify(bridge, {
        fileIds,
        ...(unknownMark.mailId ? { mailId: unknownMark.mailId } : {}),
        subject: item.subject,
      })
      auditSteps = mergeSteps(auditSteps, verified.steps)
      if (verified.resolution === 'submitted') {
        pushStep(auditSteps, '自动自愈结果', true, '原站已提审，直接标记完成，未重复写入')
        return attachAudit({
          text: `已提交 1 封给默认审核人。（经自动核验确认：${verified.message}）`,
          results: fileIds.map(fileId => ({
            fileId,
            mailId: verified.mailId,
            state: 'submitted' as const,
            message: verified.message,
          })),
        })
      }
      if (verified.resolution === 'unresolved') {
        pushStep(auditSteps, '自动自愈结果', false, '原站状态仍无法确认，保留防重锁定')
        return attachAudit({
          text: PRE_EXISTING_UNKNOWN_MSG,
          results: [{
            fileId: unknownMark.fileId,
            mailId: unknownMark.mailId,
            state: 'unknown',
            message: `${PRE_EXISTING_UNKNOWN_MSG} ${verified.message}`,
          }],
        })
      }
      pushStep(
        auditSteps,
        '自动自愈结果',
        true,
        verified.resolution === 'created'
          ? `已恢复草稿 ${verified.mailId}，准备自动续传`
          : '已确认原站无记录并解锁，准备重新创建'
      )
    }
  }

  // 2. Primary submission attempt
  let current = await safeSubmitOne(bridge, userId, item)
  auditSteps = mergeSteps(auditSteps, current.results[0]?.steps)

  // 3. Bounded auto-resume loop
  for (let attempt = 0; attempt < maxAutoResume; attempt += 1) {
    const first = current.results[0]
    if (!first || first.state === 'submitted') break
    const msg = first.message || current.text
    if (/写开关|登录已失效/.test(msg)) break
    const delayMs = resumeDelaysMs[Math.min(attempt, resumeDelaysMs.length - 1)] ?? 0

    if (first.state === 'unknown' || (first.state === 'failed' && !first.mailId && isTransientFileManageFailure(msg))) {
      await sleepMs(delayMs)
      pushStep(auditSteps, `自动核验第 ${attempt + 1} 次`, true, first.mailId ? `回查 mail_id=${first.mailId}` : '扫描原站草稿箱与待办')
      const verified = await safeVerify(bridge, {
        fileIds,
        ...(first.mailId ? { mailId: first.mailId } : {}),
        subject: item.subject,
      })
      auditSteps = mergeSteps(auditSteps, verified.steps)
      if (verified.resolution === 'submitted') {
        pushStep(auditSteps, '自动自愈结果', true, '回查确认已提交审核，结束续传')
        return attachAudit({
          text: `已提交 1 封给默认审核人。（经自动核验确认：${verified.message}）`,
          results: fileIds.map(fileId => ({
            fileId,
            mailId: verified.mailId,
            state: 'submitted' as const,
            message: verified.message,
          })),
        })
      }
      if (verified.resolution === 'unresolved') {
        pushStep(auditSteps, '自动自愈结果', false, '回查未能确认原站状态，停止续传并保留锁定')
        return attachAudit({
          text: current.text,
          results: current.results.map(r => ({ ...r, state: 'unknown' as const, message: `${r.message} ${verified.message}` })),
        })
      }
      pushStep(auditSteps, `自动续传第 ${attempt + 1} 次`, true, verified.resolution === 'created' ? `沿用草稿 ${verified.mailId} 续传` : '原站无记录，重新创建')
      current = await safeSubmitOne(bridge, userId, item)
      auditSteps = mergeSteps(auditSteps, current.results[0]?.steps)
      continue
    }

    if (first.state === 'created' && first.mailId && isTransientFileManageFailure(msg)) {
      await sleepMs(delayMs)
      pushStep(auditSteps, `自动续传第 ${attempt + 1} 次`, true, `沿用草稿 ${first.mailId} 重试未完成步骤`)
      current = await safeSubmitOne(bridge, userId, item)
      auditSteps = mergeSteps(auditSteps, current.results[0]?.steps)
      continue
    }

    break
  }

  return attachAudit(current)
}

/** 一键手动断点续传：自动先核验原站（若存在未确认锁），再沿用草稿或解锁后重新提交。 */
export function runFileManageResume(
  bridge: MessageBridge,
  userId: string,
  item: FileManageSubmitItem,
  options: FileManageRecoveryOptions = {}
): Promise<{ text: string; results: FileManageSubmitResult[] }> {
  return runFileManageSubmitWithRecovery(bridge, userId, item, {
    maxAutoResume: 1,
    resumeDelaysMs: [1000],
    autoVerifyUnknown: true,
    ...options,
  })
}
