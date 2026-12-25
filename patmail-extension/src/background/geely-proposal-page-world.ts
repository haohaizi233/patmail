import { buildGetSearchFilesFromFields } from '../api/file-search-params'
import { buildIcSearchParams } from '../api/ic-search'
import type { RecoveryTransport } from '../recovery/client'
import type { EasyConnectionContext } from '../shared/connection'
import {
  GEELY_AUTOMATION_CHANNEL,
  type GeelyActiveProposalHit,
  type GeelyActiveProposalStage,
  type GeelyExmailCandidate,
  type GeelyExmailFetchItem,
  type GeelyExecuteProposalReply,
  type GeelyExecutionStep,
  type GeelyFetchExmailMailsReply,
  type GeelyFilingSyncPayload,
  type GeelyListExmailBatchReply,
  type GeelyListExmailTabsReply,
  type GeelyListWalHistoryReply,
  type GeelyMultipleInventorNotice,
  type GeelyOpenEasyCaseReply,
  type GeelyOpenEasyProposalReply,
  type GeelyProbeActiveProposalsReply,
  type GeelyProposalExecutionReceipt,
  type GeelyProposalFlowSubmitOptions,
  type GeelyProposalFlowSubmitReply,
  type GeelyProposalServerState,
  type GeelyProposalSubmitPayload,
  type GeelyProposalWalProgress,
  type GeelyReadExmailBodiesReply,
  type GeelyScanExmailMailsReply,
  type GeelySyncWalStatesReply,
  type GeelyUploadFilePayload,
  type GeelyWalHistoryItem,
} from '../shared/geely-proposal-channel'
import { isRecord } from '../shared/guards'
import { WorkflowWal } from '../workflow/wal'
import { createGeelyBusinessActions } from './geely-business-page-world'

const APP_PATH = '/app.html'
const EXMAIL_ORIGIN = 'https://exmail.qq.com'

class GeelyProposalWal extends WorkflowWal<{ receipt: GeelyProposalExecutionReceipt }, GeelyProposalWalProgress> {
  protected completed({ receipt }: { receipt: GeelyProposalExecutionReceipt }): boolean {
    return receipt.status === 'created'
  }
  protected notSent({ receipt }: { receipt: GeelyProposalExecutionReceipt }): boolean {
    return receipt.writeStarted === false && receipt.status !== 'created'
  }
}

class GeelySubmitFlowWal extends WorkflowWal<
  { reply: GeelyProposalFlowSubmitReply },
  { phase: 'init' | 'submitting' | 'completed'; writeStarted: boolean; applyId: string; caseNumber: string }
> {
  protected completed({ reply }: { reply: GeelyProposalFlowSubmitReply }): boolean {
    return reply.ok === true && reply.submitted === true
  }
  protected notSent({ reply }: { reply: GeelyProposalFlowSubmitReply }): boolean {
    return reply.ok === false && reply.pendingVerification !== true
  }
}

export interface GeelyEasyPreflightContext {
  applyId: string
  patentCaseTypeId: string
  customerId: string
  businessTypeId: string
  resolvedApplyTypeId: string
  ctrlProcId: string
  jdsFileTypeId: string
  agentId: string
  agentDeptId: string
}

export type GeelyEasyPreflightResult =
  | { ok: true; alreadyExists: true; existingCount: number; activeHit?: GeelyActiveProposalHit }
  | { ok: true; alreadyExists: false; context: GeelyEasyPreflightContext }
  | { ok: false; error: string; failedStep?: string }

export interface GeelyAutomationHost {
  extensionId: string
  journal: RecoveryTransport
  getConnectionContext(): EasyConnectionContext
  isWriteSwitchOpen(): boolean
  allowsEasyOrigin(origin: string): boolean
  queryTabs(): Promise<Array<{ id?: number; title?: string; url?: string }>>
  getTab(tabId: number): Promise<{ id?: number; title?: string; url?: string }>
  warmEasySession?(): Promise<void>
  focusTab?(tabId: number): Promise<void>
  executeScript(injection: {
    target: chrome.scripting.InjectionTarget
    world: 'MAIN'
    func: (...args: never[]) => unknown
    args: unknown[]
  }): Promise<Array<{ result?: unknown }>>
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

function isExmailTab(tab: { url?: string }): boolean {
  if (typeof tab.url !== 'string') return false
  try {
    const url = new URL(tab.url)
    return url.protocol === 'https:' && url.hostname === 'exmail.qq.com' && url.origin === EXMAIL_ORIGIN
  } catch {
    return false
  }
}

function isValidPayload(value: unknown): value is GeelyProposalSubmitPayload {
  if (!isRecord(value)) return false
  return (
    typeof value.caseNumber === 'string' &&
    /^JL\d{6}$/i.test(value.caseNumber.trim()) &&
    typeof value.patentName === 'string' &&
    value.patentName.trim().length > 0 &&
    typeof value.patentType === 'string' &&
    typeof value.applyTypeId === 'string' &&
    isRecord(value.engineer) &&
    isRecord(value.technical) &&
    Array.isArray(value.inventorNames) &&
    isRecord(value.procMode)
  )
}

function isValidUploadFile(value: unknown): value is GeelyUploadFilePayload {
  if (!isRecord(value)) return false
  return (
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    typeof value.mimeType === 'string' &&
    typeof value.base64 === 'string' &&
    value.base64.length > 0
  )
}

/** Build outside the injected page world so every duplicate check shares the same registered fields. */
export function buildGeelyEasyDuplicateSearchParams(caseNumber: string): Record<string, string> {
  const built = buildGetSearchFilesFromFields(
    { case_volume_customer: caseNumber },
    { pageIndex: 1, pageSize: 10 }
  )
  if (!built.ok) throw new Error(built.error.message)
  return Object.fromEntries(built.data.entries())
}

function buildGeelyEasyCaseSearchParams(caseNumber: string): Record<string, string> {
  const built = buildIcSearchParams(caseNumber, Date.now, 'case_volume_customer', 10)
  if (!built.ok) throw new Error(built.error.message)
  return Object.fromEntries(built.data.entries())
}

/**
 * Injected into an authenticated `https://exmail.qq.com` tab MAIN world.
 * Must stay completely self-contained (zero module-scope closures).
 */
export async function runGeelyExmailPageWorld(
  caseNumbers: string[],
  keyword: string,
  senderFilter: string
): Promise<GeelyFetchExmailMailsReply> {
  const resolveSid = (): string => {
    try {
      const topSid = new URL(location.href).searchParams.get('sid')
      if (topSid) return topSid.trim()
    } catch {
      /* ignore */
    }
    try {
      const iframe = document.getElementById('mainFrame') as HTMLIFrameElement | null
      const frameHref = iframe?.contentWindow?.location?.href
      if (frameHref) {
        const frameSid = new URL(frameHref).searchParams.get('sid')
        if (frameSid) return frameSid.trim()
      }
    } catch {
      /* ignore */
    }
    const sidLink = document.querySelector<HTMLAnchorElement>("a[href*='sid=']")
    if (sidLink?.href) {
      try {
        const linkSid = new URL(sidLink.href, location.origin).searchParams.get('sid')
        if (linkSid) return linkSid.trim()
      } catch {
        /* ignore */
      }
    }
    return ''
  }

  const fetchDecodedHtml = async (url: string): Promise<{ ok: boolean; status: number; html: string }> => {
    const EXMAIL_TIMEOUT_MS = 25_000
    const RETRY_DELAYS = [500, 1200]
    let lastError: unknown = null
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt += 1) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, EXMAIL_TIMEOUT_MS)
      try {
        const resp = await fetch(url, { credentials: 'include', signal: controller.signal })
        const buf = await resp.arrayBuffer()
        const ct = resp.headers.get('content-type') ?? ''
        const charsetMatch = /charset=([^;\s]+)/i.exec(ct)
        const charset = charsetMatch?.[1]?.trim() || 'gb18030'
        let html = ''
        try {
          html = new TextDecoder(charset).decode(buf)
        } catch {
          html = new TextDecoder('utf-8').decode(buf)
        }
        if (/s=session_timeout|\/cgi-bin\/loginpage\b/i.test(html)) {
          throw new Error('腾讯企业邮登录态已过期，请切换至企业邮标签页重新登录或刷新后再试。')
        }
        if (resp.ok || resp.status < 500) {
          return { ok: resp.ok, status: resp.status, html }
        }
        lastError = new Error(`HTTP ${resp.status}`)
      } catch (err) {
        lastError = timedOut ? new Error('请求腾讯企业邮接口超时') : err
        if (err instanceof Error && err.message.includes('登录态已过期')) {
          throw err
        }
      } finally {
        clearTimeout(timer)
      }
      if (attempt < RETRY_DELAYS.length) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS[attempt]))
      }
    }
    throw lastError instanceof Error ? lastError : new Error('请求腾讯企业邮接口失败')
  }

  const htmlToCleanLines = (root: Element | null): string => {
    if (!root) return ''
    const clone = root.cloneNode(true) as Element
    clone.querySelectorAll('script, style, noscript').forEach(el => el.remove())

    const BLOCK_TAGS = new Set([
      'P',
      'DIV',
      'TR',
      'LI',
      'BLOCKQUOTE',
      'H1',
      'H2',
      'H3',
      'H4',
      'H5',
      'H6',
      'SECTION',
      'ARTICLE',
      'PRE',
    ])
    const parts: string[] = []
    const walk = (node: Node): void => {
      if (node.nodeType === 3) {
        parts.push((node.nodeValue ?? '').replace(/[\r\n\t\u00a0]+/g, ' '))
        return
      }
      if (node.nodeType !== 1) return
      const el = node as Element
      const tag = el.tagName.toUpperCase()
      if (tag === 'BR') {
        parts.push('\n')
        return
      }
      if (BLOCK_TAGS.has(tag)) parts.push('\n')
      for (const child of Array.from(el.childNodes)) {
        walk(child)
      }
      if (BLOCK_TAGS.has(tag)) parts.push('\n')
      else if (tag === 'TD' || tag === 'TH') parts.push(' ')
    }
    walk(clone)

    return parts
      .join('')
      .split('\n')
      .map(line => line.replace(/[ ]{2,}/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  const sid = resolveSid()
  if (!sid) {
    return {
      ok: false,
      error: '未能在当前企业邮页面获取会话标识 (sid)，请确认已登录并停留在腾讯企业邮主界面。',
    }
  }

  const results: GeelyExmailFetchItem[] = []
  const normalizedSender = senderFilter.trim().toLowerCase()
  const parser = new DOMParser()
  const latestFiling = keyword.trim() === '代理机构递交'

  try {
    for (const rawCaseNumber of caseNumbers) {
      const caseNumber = rawCaseNumber.trim().toUpperCase()
      const searchUrl = (page: number): string =>
        `/cgi-bin/mail_list?sid=${encodeURIComponent(sid)}&s=search&folderid=all&page=${page}` +
        `&subject=${encodeURIComponent(caseNumber)}` +
        `&sender=${encodeURIComponent(caseNumber)}` +
        `&receiver=${encodeURIComponent(caseNumber)}` +
        `&searchmode=&topmails=0&advancesearch=0`

      interface CandidateRow {
        mailid: string
        fa: string
        subject: string
        sentAt: number
      }

      const parseListRows = (html: string): CandidateRow[] => {
        const doc = parser.parseFromString(html, 'text/html')
        const inputs = Array.from(doc.querySelectorAll<HTMLInputElement>("input[name='mailid']"))
        const out: CandidateRow[] = []
        for (const inp of inputs) {
          const mailid = (inp.value || inp.getAttribute('value') || '').trim()
          if (!mailid) continue
          const fa = (inp.getAttribute('fa') ?? '').trim()
          const tr = inp.closest('tr')
          const subjectEl = tr?.querySelector<HTMLElement>('td.gt u, .tt')
          const subject = (subjectEl?.textContent ?? tr?.textContent ?? '').replace(/\s+/g, ' ').trim()
          out.push({ mailid, fa, subject, sentAt: Number(inp.getAttribute('totime')) })
        }
        return out
      }

      const page0 = await fetchDecodedHtml(searchUrl(0))
      if (!page0.ok) {
        results.push({ caseNumber, ok: false, subject: '', bodyText: '', error: `企业邮搜索接口 HTTP ${page0.status}` })
        continue
      }
      let allRows = parseListRows(page0.html)
      const exactSubject = (subject: string) =>
        subject.toUpperCase().startsWith(`${caseNumber}_`) && subject.includes(keyword)
      const hasSubjectHit = (rows: CandidateRow[]) =>
        rows.some(r => r.subject.toUpperCase().includes(caseNumber))

      if (latestFiling && allRows.length > 0) {
        const pageText = parser.parseFromString(page0.html, 'text/html').body?.textContent ?? ''
        const pageCount = Number(/\d+\s*\/\s*(\d+)\s*页/.exec(pageText)?.[1])
        if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > 200) {
          results.push({ caseNumber, ok: false, subject: '', bodyText: '', error: '无法确认企业邮分页和最新递交邮件。' })
          continue
        }
        for (let page = 1; page < pageCount; page += 1) {
          const next = await fetchDecodedHtml(searchUrl(page))
          const rows = next.ok ? parseListRows(next.html) : []
          if (!rows.some(row => !allRows.some(known => known.mailid === row.mailid))) {
            allRows = []
            break
          }
          allRows.push(...rows)
        }
      } else if (allRows.length > 0 && !hasSubjectHit(allRows)) {
        const page1 = await fetchDecodedHtml(searchUrl(1))
        if (page1.ok) {
          allRows = [...allRows, ...parseListRows(page1.html)]
        }
      }

      const senderMatched = normalizedSender
        ? allRows.filter(r => r.fa.toLowerCase().includes(normalizedSender))
        : allRows

      const tier1 = senderMatched.filter(
        r => r.subject.toUpperCase().includes(caseNumber) && (!keyword || r.subject.includes(keyword))
      )
      const tier2 = senderMatched.filter(
        r => r.subject.toUpperCase().includes(caseNumber) && !tier1.includes(r)
      )
      const tier3 = senderMatched.filter(r => !tier1.includes(r) && !tier2.includes(r)).slice(0, 3)
      const exactFilingRows = [...new Map(senderMatched.filter(row => exactSubject(row.subject)).map(row => [row.mailid, row])).values()]
      const candidates = latestFiling
        ? exactFilingRows.sort((a, b) => b.sentAt - a.sentAt).slice(0, 1)
        : [...tier1, ...tier2, ...tier3]

      if (!candidates.length) {
        results.push({
          caseNumber,
          ok: false,
          subject: '',
          bodyText: '',
          error: latestFiling ? `未找到或无法确认 ${caseNumber} 的最新递交邮件` : `未找到包含 ${caseNumber} 的委托邮件`,
        })
        continue
      }
      if (latestFiling && (exactFilingRows.some(row => !Number.isFinite(row.sentAt) || row.sentAt <= 0) ||
        exactFilingRows[0]?.sentAt === exactFilingRows[1]?.sentAt)) {
        results.push({ caseNumber, ok: false, subject: '', bodyText: '', error: '存在缺少时间或同时间的递交邮件，无法确认最新一封。' })
        continue
      }

      let fetchedItem: GeelyExmailFetchItem | null = null
      for (const cand of candidates) {
        const readUrl = `/cgi-bin/readmail?sid=${encodeURIComponent(sid)}&mailid=${encodeURIComponent(cand.mailid)}&t=readmail`
        const mailRes = await fetchDecodedHtml(readUrl)
        if (!mailRes.ok) continue

        const mailDoc = parser.parseFromString(mailRes.html, 'text/html')
        const subj = (
          mailDoc.getElementById('subject')?.textContent ??
          mailDoc.querySelector<HTMLElement>('.readmailinfo .sub_title, #mail_subject, .mail_title')?.textContent ??
          cand.subject
        )
          .replace(/\s+/g, ' ')
          .trim()

        const bodyRoot =
          mailDoc.getElementById('mailContentContainer') ??
          mailDoc.getElementById('contentDiv') ??
          mailDoc.querySelector<HTMLElement>('#contentDiv0, .qm_mail_content, .readmail_content') ??
          mailDoc.body
        const bodyText = htmlToCleanLines(bodyRoot)
        if (!bodyText) continue

        const isTier3 = !cand.subject.toUpperCase().includes(caseNumber)
        if (isTier3 && !bodyText.toUpperCase().includes(caseNumber) && !bodyText.includes('专利名称')) {
          continue
        }

        const displaySubject = subj || cand.subject || (keyword ? `${caseNumber}_${keyword}` : caseNumber)
        if (latestFiling && !exactSubject(displaySubject)) continue
        fetchedItem = {
          caseNumber,
          ok: true,
          subject: displaySubject,
          bodyText: [`主题：${displaySubject}`, bodyText].filter(Boolean).join('\n'),
          ...(latestFiling ? { mailId: cand.mailid, sentAt: cand.sentAt } : {}),
        }
        break
      }

      results.push(
        fetchedItem ?? {
          caseNumber,
          ok: false,
          subject: '',
          bodyText: '',
          error: latestFiling ? `无法读取 ${caseNumber} 的最新递交邮件正文` : `未找到包含 ${caseNumber} 的委托邮件`,
        }
      )
    }

    return { ok: true, results }
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : '读取企业邮页面失败。' }
  }
}

/**
 * Injected into an authenticated `https://exmail.qq.com` tab MAIN world to scan recent
 * domestic Geely entrustment mails (`JLxxxxxx_代理机构确认收到委托`) while filtering out
 * foreign / PCT / derivative case numbers. Must stay completely self-contained.
 */
export async function runGeelyExmailAutoScanPageWorld(
  keyword: string,
  senderFilter: string,
  maxPages = 8,
  dateStart = '',
  dateEnd = ''
): Promise<GeelyScanExmailMailsReply> {
  const resolveSid = (): string => {
    try {
      const topSid = new URL(location.href).searchParams.get('sid')
      if (topSid) return topSid.trim()
    } catch {
      /* ignore */
    }
    try {
      const iframe = document.getElementById('mainFrame') as HTMLIFrameElement | null
      const frameHref = iframe?.contentWindow?.location?.href
      if (frameHref) {
        const frameSid = new URL(frameHref).searchParams.get('sid')
        if (frameSid) return frameSid.trim()
      }
    } catch {
      /* ignore */
    }
    const sidLink = document.querySelector<HTMLAnchorElement>("a[href*='sid=']")
    if (sidLink?.href) {
      try {
        const linkSid = new URL(sidLink.href, location.origin).searchParams.get('sid')
        if (linkSid) return linkSid.trim()
      } catch {
        /* ignore */
      }
    }
    return ''
  }

  const fetchDecodedHtml = async (url: string): Promise<{ ok: boolean; status: number; html: string }> => {
    const EXMAIL_TIMEOUT_MS = 25_000
    const RETRY_DELAYS = [500, 1200]
    let lastError: unknown = null
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt += 1) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, EXMAIL_TIMEOUT_MS)
      try {
        const resp = await fetch(url, { credentials: 'include', signal: controller.signal })
        const buf = await resp.arrayBuffer()
        const ct = resp.headers.get('content-type') ?? ''
        const charsetMatch = /charset=([^;\s]+)/i.exec(ct)
        const charset = charsetMatch?.[1]?.trim() || 'gb18030'
        let html = ''
        try {
          html = new TextDecoder(charset).decode(buf)
        } catch {
          html = new TextDecoder('utf-8').decode(buf)
        }
        if (/s=session_timeout|\/cgi-bin\/loginpage\b/i.test(html)) {
          throw new Error('腾讯企业邮登录态已过期，请切换至企业邮标签页重新登录或刷新后再试。')
        }
        if (resp.ok || resp.status < 500) {
          return { ok: resp.ok, status: resp.status, html }
        }
        lastError = new Error(`HTTP ${resp.status}`)
      } catch (err) {
        lastError = timedOut ? new Error('请求腾讯企业邮接口超时') : err
        if (err instanceof Error && err.message.includes('登录态已过期')) {
          throw err
        }
      } finally {
        clearTimeout(timer)
      }
      if (attempt < RETRY_DELAYS.length) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS[attempt]))
      }
    }
    throw lastError instanceof Error ? lastError : new Error('请求腾讯企业邮接口失败')
  }

  const htmlToCleanLines = (root: Element | null): string => {
    if (!root) return ''
    const clone = root.cloneNode(true) as Element
    clone.querySelectorAll('script, style, noscript').forEach(el => el.remove())
    const BLOCK_TAGS = new Set([
      'P',
      'DIV',
      'TR',
      'LI',
      'BLOCKQUOTE',
      'H1',
      'H2',
      'H3',
      'H4',
      'H5',
      'H6',
      'SECTION',
      'ARTICLE',
      'PRE',
    ])
    const parts: string[] = []
    const walk = (node: Node): void => {
      if (node.nodeType === 3) {
        parts.push((node.nodeValue ?? '').replace(/[\r\n\t\u00a0]+/g, ' '))
        return
      }
      if (node.nodeType !== 1) return
      const el = node as Element
      const tag = el.tagName.toUpperCase()
      if (tag === 'BR') {
        parts.push('\n')
        return
      }
      if (BLOCK_TAGS.has(tag)) parts.push('\n')
      for (const child of Array.from(el.childNodes)) walk(child)
      if (BLOCK_TAGS.has(tag)) parts.push('\n')
      else if (tag === 'TD' || tag === 'TH') parts.push(' ')
    }
    walk(clone)
    return parts
      .join('')
      .split('\n')
      .map(line => line.replace(/[ ]{2,}/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  const sid = resolveSid()
  if (!sid) {
    return {
      ok: false,
      error: '未能在当前企业邮页面获取会话标识 (sid)，请确认已登录并停留在腾讯企业邮主界面。',
    }
  }

  const parser = new DOMParser()
  const normalizedSender = senderFilter.trim().toLowerCase()
  const searchQuery = senderFilter.trim() || 'geelyip@geely.com'
  const cleanKeyword = keyword.trim() || '代理机构确认收到委托'
  const totalPages = Math.max(1, Math.min(20, Math.floor(maxPages) || 8))
  const startMs = dateStart.trim() ? new Date(`${dateStart.trim()}T00:00:00`).getTime() : 0
  const endMs = dateEnd.trim() ? new Date(`${dateEnd.trim()}T23:59:59.999`).getTime() : Number.POSITIVE_INFINITY
  const hasStartBound = Number.isFinite(startMs) && startMs > 0
  const hasEndBound = Number.isFinite(endMs)

  interface ScanCandidate {
    caseNumber: string
    mailid: string
    subject: string
  }

  try {
    const searchUrl = (page: number): string =>
      `/cgi-bin/mail_list?sid=${encodeURIComponent(sid)}&s=search&folderid=all&page=${page}` +
      `&subject=${encodeURIComponent(searchQuery)}` +
      `&sender=${encodeURIComponent(searchQuery)}` +
      `&receiver=${encodeURIComponent(searchQuery)}` +
      `&searchmode=&topmails=0&advancesearch=0`

    const seenMailIds = new Set<string>()
    const allRows: Array<{ mailid: string; fa: string; subject: string; totime: number }> = []

    for (let start = 0; start < totalPages; start += 4) {
      const batch = []
      for (let p = start; p < Math.min(totalPages, start + 4); p += 1) batch.push(p)
      const pages = await Promise.all(batch.map(p => fetchDecodedHtml(searchUrl(p))))
      let addedInBatch = 0
      let emptyPage = false
      let hitOlderThanStart = false
      for (const pg of pages) {
        if (!pg.ok) throw new Error(`企业邮搜索接口 HTTP ${pg.status}`)
        const doc = parser.parseFromString(pg.html, 'text/html')
        const inputs = Array.from(doc.querySelectorAll<HTMLInputElement>("input[name='mailid']"))
        let pageRows = 0
        let minValidTotime = Number.POSITIVE_INFINITY
        for (const inp of inputs) {
          const mailid = (inp.value || inp.getAttribute('value') || '').trim()
          if (!mailid) continue
          pageRows += 1
          const totime = Number(inp.getAttribute('totime') ?? '')
          if (Number.isFinite(totime) && totime > 0 && totime < minValidTotime) {
            minValidTotime = totime
          }
          if (seenMailIds.has(mailid)) continue
          seenMailIds.add(mailid)
          const fa = (inp.getAttribute('fa') ?? '').trim()
          const tr = inp.closest('tr')
          const subjectEl = tr?.querySelector<HTMLElement>('td.gt u, .tt')
          const subject = (subjectEl?.textContent ?? tr?.textContent ?? '').replace(/\s+/g, ' ').trim()
          allRows.push({ mailid, fa, subject, totime: Number.isFinite(totime) ? totime : 0 })
          addedInBatch += 1
        }
        if (pageRows === 0) emptyPage = true
        if (hasStartBound && pageRows > 0 && Number.isFinite(minValidTotime) && minValidTotime < startMs) {
          hitOlderThanStart = true
        }
      }
      if (addedInBatch === 0 || emptyPage || hitOlderThanStart) break
    }

    let skippedForeign = 0
    const byCaseNumber = new Map<string, ScanCandidate>()

    for (const row of allRows) {
      if (row.totime > 0) {
        if (hasStartBound && row.totime < startMs) continue
        if (hasEndBound && row.totime > endMs) continue
      }
      if (normalizedSender && row.fa && !row.fa.toLowerCase().includes(normalizedSender)) continue
      const subj = row.subject.trim()
      if (!subj || /^(?:fw|fwd|re|转发|回复)\s*[:：]/i.test(subj)) continue
      if (cleanKeyword && !subj.includes(cleanKeyword)) continue

      const domesticMatch = /^(JL\d{6})_/i.exec(subj)
      if (domesticMatch) {
        const caseNumber = domesticMatch[1].toUpperCase()
        if (!byCaseNumber.has(caseNumber)) {
          byCaseNumber.set(caseNumber, { caseNumber, mailid: row.mailid, subject: subj })
        }
      } else if (/JL\d{6}[A-Za-z0-9-]+/i.test(subj)) {
        skippedForeign += 1
      }
    }

    const candidates = Array.from(byCaseNumber.values())
    const results: GeelyExmailFetchItem[] = []

    for (let i = 0; i < candidates.length; i += 6) {
      const slice = candidates.slice(i, i + 6)
      const fetched = await Promise.all(
        slice.map(async cand => {
          const readUrl = `/cgi-bin/readmail?sid=${encodeURIComponent(sid)}&mailid=${encodeURIComponent(cand.mailid)}&t=readmail`
          const mailRes = await fetchDecodedHtml(readUrl)
          if (!mailRes.ok) return null
          const mailDoc = parser.parseFromString(mailRes.html, 'text/html')
          const subj = (
            mailDoc.getElementById('subject')?.textContent ??
            mailDoc.querySelector<HTMLElement>('.readmailinfo .sub_title, #mail_subject, .mail_title')?.textContent ??
            cand.subject
          )
            .replace(/\s+/g, ' ')
            .trim()
          const bodyRoot =
            mailDoc.getElementById('mailContentContainer') ??
            mailDoc.getElementById('contentDiv') ??
            mailDoc.querySelector<HTMLElement>('#contentDiv0, .qm_mail_content, .readmail_content') ??
            mailDoc.body
          const bodyText = htmlToCleanLines(bodyRoot)
          if (!bodyText) return null

          // Layer 3 body guard: reject foreign/PCT/suffixed cases even if subject looked plain
          const bodyCaseMatch = /案卷编号[：:]\s*(JL\d{6}[A-Za-z0-9-]*)/i.exec(bodyText)
          if (bodyCaseMatch && !/^JL\d{6}$/i.test(bodyCaseMatch[1])) {
            skippedForeign += 1
            return null
          }
          if (/^(?:申请国家|国别|目标国家)[：:]\s*(?!中国)\S+/m.test(bodyText)) {
            skippedForeign += 1
            return null
          }

          return {
            caseNumber: cand.caseNumber,
            ok: true,
            subject: subj || cand.subject,
            bodyText: [`主题：${subj || cand.subject}`, bodyText].join('\n'),
          } satisfies GeelyExmailFetchItem
        })
      )
      for (const item of fetched) {
        if (item) results.push(item)
      }
    }

    return {
      ok: true,
      results,
      scannedEmails: allRows.length,
      skippedForeign,
    }
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : '自动扫描企业邮失败。' }
  }
}

/**
 * Injected into `https://exmail.qq.com` MAIN world to scan a slice of mail_list pages.
 * Must stay completely self-contained.
 */
let cachedGbkEncodeMap: Map<string, string> | null = null

function getGbkEncodeMap(): Map<string, string> {
  if (cachedGbkEncodeMap) return cachedGbkEncodeMap
  const map = new Map<string, string>()
  try {
    const pairs: number[] = []
    for (let b1 = 0x81; b1 <= 0xfe; b1 += 1) {
      for (let b2 = 0x40; b2 <= 0xfe; b2 += 1) {
        if (b2 === 0x7f) continue
        pairs.push(b1, b2)
      }
    }
    const bytes = new Uint8Array(pairs)
    const decoded = new TextDecoder('gbk').decode(bytes)
    for (let i = 0; i < decoded.length; i += 1) {
      const ch = decoded[i]
      if (ch && ch !== '\uFFFD' && !map.has(ch)) {
        const b1 = bytes[i * 2].toString(16).toUpperCase().padStart(2, '0')
        const b2 = bytes[i * 2 + 1].toString(16).toUpperCase().padStart(2, '0')
        map.set(ch, `%${b1}%${b2}`)
      }
    }
  } catch {
    // Fallback cleanly if runtime lacks GBK TextDecoder
  }
  cachedGbkEncodeMap = map
  return map
}

export function encodeExmailGbkParam(input: string): string {
  if (!input) return ''
  const map = getGbkEncodeMap()
  let out = ''
  for (const ch of input) {
    if (ch.charCodeAt(0) < 0x80) {
      out += encodeURIComponent(ch)
    } else {
      out += map.get(ch) ?? encodeURIComponent(ch)
    }
  }
  return out
}

export async function runGeelyExmailListBatchPageWorld(
  keyword: string,
  senderFilter: string,
  startPage: number,
  pageCount: number,
  dateStart = '',
  dateEnd = '',
  encodedSearchQuery = ''
): Promise<GeelyListExmailBatchReply> {
  const resolveSid = (): string => {
    try {
      const topSid = new URL(location.href).searchParams.get('sid')
      if (topSid) return topSid.trim()
    } catch {
      /* ignore */
    }
    try {
      const iframe = document.getElementById('mainFrame') as HTMLIFrameElement | null
      const frameHref = iframe?.contentWindow?.location?.href
      if (frameHref) {
        const frameSid = new URL(frameHref).searchParams.get('sid')
        if (frameSid) return frameSid.trim()
      }
    } catch {
      /* ignore */
    }
    const sidLink = document.querySelector<HTMLAnchorElement>("a[href*='sid=']")
    if (sidLink?.href) {
      try {
        const linkSid = new URL(sidLink.href, location.origin).searchParams.get('sid')
        if (linkSid) return linkSid.trim()
      } catch {
        /* ignore */
      }
    }
    return ''
  }

  const fetchDecodedHtml = async (url: string): Promise<{ ok: boolean; status: number; html: string }> => {
    const EXMAIL_TIMEOUT_MS = 25_000
    const RETRY_DELAYS = [500, 1200]
    let lastError: unknown = null
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt += 1) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, EXMAIL_TIMEOUT_MS)
      try {
        const resp = await fetch(url, { credentials: 'include', signal: controller.signal })
        const buf = await resp.arrayBuffer()
        const ct = resp.headers.get('content-type') ?? ''
        const charsetMatch = /charset=([^;\s]+)/i.exec(ct)
        const charset = charsetMatch?.[1]?.trim() || 'gb18030'
        let html = ''
        try {
          html = new TextDecoder(charset).decode(buf)
        } catch {
          html = new TextDecoder('utf-8').decode(buf)
        }
        if (/s=session_timeout|\/cgi-bin\/loginpage\b/i.test(html)) {
          throw new Error('腾讯企业邮登录态已过期，请切换至企业邮标签页重新登录或刷新后再试。')
        }
        if (resp.ok || resp.status < 500) {
          return { ok: resp.ok, status: resp.status, html }
        }
        lastError = new Error(`HTTP ${resp.status}`)
      } catch (err) {
        lastError = timedOut ? new Error('请求腾讯企业邮接口超时') : err
        if (err instanceof Error && err.message.includes('登录态已过期')) {
          throw err
        }
      } finally {
        clearTimeout(timer)
      }
      if (attempt < RETRY_DELAYS.length) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS[attempt]))
      }
    }
    throw lastError instanceof Error ? lastError : new Error('请求腾讯企业邮接口失败')
  }

  const sid = resolveSid()
  if (!sid) {
    return {
      ok: false,
      error: '未能在当前企业邮页面获取会话标识 (sid)，请确认已登录并停留在腾讯企业邮主界面。',
    }
  }

  const parser = new DOMParser()
  const normalizedSender = senderFilter.trim().toLowerCase()
  const searchQuery = senderFilter.trim() || 'geelyip@geely.com'
  const rawQuery = encodedSearchQuery || encodeURIComponent(searchQuery)
  const cleanKeyword = keyword.trim() || '代理机构确认收到委托'
  const startMs = dateStart.trim() ? new Date(`${dateStart.trim()}T00:00:00`).getTime() : 0
  const endMs = dateEnd.trim() ? new Date(`${dateEnd.trim()}T23:59:59.999`).getTime() : Number.POSITIVE_INFINITY
  const hasStartBound = Number.isFinite(startMs) && startMs > 0
  const hasEndBound = Number.isFinite(endMs)
  const count = Math.max(1, Math.min(6, Math.floor(pageCount) || 2))

  let dateRangeParam = ''
  if (hasStartBound) {
    const daysAgo = Math.ceil((Date.now() - startMs) / 86_400_000) + 1
    if (daysAgo <= 1) dateRangeParam = '1'
    else if (daysAgo <= 3) dateRangeParam = '2'
    else if (daysAgo <= 7) dateRangeParam = '3'
    else if (daysAgo <= 14) dateRangeParam = '4'
    else if (daysAgo <= 31) dateRangeParam = '5'
    else if (daysAgo <= 62) dateRangeParam = '6'
    else if (daysAgo <= 186) dateRangeParam = '7'
  }

  try {
    const searchUrl = (page: number): string =>
      `/cgi-bin/mail_list?sid=${encodeURIComponent(sid)}&s=search&folderid=all&page=${page}` +
      `&subject=${rawQuery}` +
      `&sender=${rawQuery}` +
      `&receiver=${rawQuery}` +
      `&searchmode=&topmails=0&advancesearch=0` +
      (dateRangeParam ? `&daterange=${dateRangeParam}` : '')

    const pageIndexes: number[] = []
    for (let i = 0; i < count; i += 1) pageIndexes.push(Math.max(0, startPage) + i)
    const pages = await Promise.all(pageIndexes.map(p => fetchDecodedHtml(searchUrl(p))))

    let scannedEmails = 0
    let skippedForeign = 0
    let emptyPage = false
    let emptyPageIndex = -1
    let hitOlderThanStart = false
    let totalPages = startPage + count
    let parsedTotal = false
    const candidates: GeelyExmailCandidate[] = []

    for (const pg of pages) {
      if (!pg.ok) throw new Error(`企业邮搜索接口 HTTP ${pg.status}`)
      const doc = parser.parseFromString(pg.html, 'text/html')
      if (!parsedTotal) {
        const pageMatch = /(\d+)\s*\/\s*(\d+)\s*页/.exec(doc.body?.textContent ?? '')
        if (pageMatch) {
          const parsed = Number(pageMatch[2])
          if (Number.isFinite(parsed) && parsed >= 0) {
            totalPages = parsed
            parsedTotal = true
          }
        }
      }
      const inputs = Array.from(doc.querySelectorAll<HTMLInputElement>("input[name='mailid']"))
      let pageRows = 0
      let minValidTotime = Number.POSITIVE_INFINITY

      for (const inp of inputs) {
        const mailid = (inp.value || inp.getAttribute('value') || '').trim()
        if (!mailid) continue
        pageRows += 1
        scannedEmails += 1

        const totime = Number(inp.getAttribute('totime') ?? '')
        if (Number.isFinite(totime) && totime > 0 && totime < minValidTotime) {
          minValidTotime = totime
        }
        if (totime > 0) {
          if (hasStartBound && totime < startMs) continue
          if (hasEndBound && totime > endMs) continue
        }

        const fa = (inp.getAttribute('fa') ?? '').trim()
        if (normalizedSender && fa && !fa.toLowerCase().includes(normalizedSender)) continue

        const tr = inp.closest('tr')
        const subjectEl = tr?.querySelector<HTMLElement>('td.gt u, .tt')
        const subj = (subjectEl?.textContent ?? tr?.textContent ?? '').replace(/\s+/g, ' ').trim()
        if (!subj || /^(?:fw|fwd|re|转发|回复)\s*[:：]/i.test(subj)) continue
        if (cleanKeyword && !subj.includes(cleanKeyword)) continue

        const domesticMatch = /^(JL\d{6})_/i.exec(subj)
        if (domesticMatch) {
          candidates.push({
            caseNumber: domesticMatch[1].toUpperCase(),
            mailid,
            subject: subj,
            ...(Number.isFinite(totime) && totime > 0 ? { sentAt: totime } : {}),
          })
        } else if (/JL\d{6}[A-Za-z0-9-]+/i.test(subj)) {
          skippedForeign += 1
        }
      }

      if (pageRows === 0) {
        emptyPage = true
        if (emptyPageIndex < 0) emptyPageIndex = startPage + pages.indexOf(pg)
      }
      if (hasStartBound && pageRows > 0 && Number.isFinite(minValidTotime) && minValidTotime < startMs) {
        hitOlderThanStart = true
      }
    }

    if (!parsedTotal && !emptyPage) {
      throw new Error('企业邮响应未提供总页数，且未观察到空页，无法确认扫描是否完整。')
    }
    if (!parsedTotal && emptyPage) totalPages = emptyPageIndex + 1

    return {
      ok: true,
      candidates,
      scannedEmails,
      skippedForeign,
      totalPages,
      hasMore: !emptyPage && !hitOlderThanStart && startPage + count < totalPages,
    }
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : '扫描企业邮列表失败。' }
  }
}

/**
 * Injected into `https://exmail.qq.com` MAIN world to read a batch of candidate email bodies.
 * Must stay completely self-contained.
 */
export async function runGeelyExmailReadBodiesPageWorld(
  candidates: GeelyExmailCandidate[]
): Promise<GeelyReadExmailBodiesReply> {
  const resolveSid = (): string => {
    try {
      const topSid = new URL(location.href).searchParams.get('sid')
      if (topSid) return topSid.trim()
    } catch {
      /* ignore */
    }
    try {
      const iframe = document.getElementById('mainFrame') as HTMLIFrameElement | null
      const frameHref = iframe?.contentWindow?.location?.href
      if (frameHref) {
        const frameSid = new URL(frameHref).searchParams.get('sid')
        if (frameSid) return frameSid.trim()
      }
    } catch {
      /* ignore */
    }
    const sidLink = document.querySelector<HTMLAnchorElement>("a[href*='sid=']")
    if (sidLink?.href) {
      try {
        const linkSid = new URL(sidLink.href, location.origin).searchParams.get('sid')
        if (linkSid) return linkSid.trim()
      } catch {
        /* ignore */
      }
    }
    return ''
  }

  const fetchDecodedHtml = async (url: string): Promise<{ ok: boolean; status: number; html: string }> => {
    const EXMAIL_TIMEOUT_MS = 25_000
    const RETRY_DELAYS = [500, 1200]
    let lastError: unknown = null
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt += 1) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, EXMAIL_TIMEOUT_MS)
      try {
        const resp = await fetch(url, { credentials: 'include', signal: controller.signal })
        const buf = await resp.arrayBuffer()
        const ct = resp.headers.get('content-type') ?? ''
        const charsetMatch = /charset=([^;\s]+)/i.exec(ct)
        const charset = charsetMatch?.[1]?.trim() || 'gb18030'
        let html = ''
        try {
          html = new TextDecoder(charset).decode(buf)
        } catch {
          html = new TextDecoder('utf-8').decode(buf)
        }
        if (/s=session_timeout|\/cgi-bin\/loginpage\b/i.test(html)) {
          throw new Error('腾讯企业邮登录态已过期，请切换至企业邮标签页重新登录或刷新后再试。')
        }
        if (resp.ok || resp.status < 500) {
          return { ok: resp.ok, status: resp.status, html }
        }
        lastError = new Error(`HTTP ${resp.status}`)
      } catch (err) {
        lastError = timedOut ? new Error('请求腾讯企业邮接口超时') : err
        if (err instanceof Error && err.message.includes('登录态已过期')) {
          throw err
        }
      } finally {
        clearTimeout(timer)
      }
      if (attempt < RETRY_DELAYS.length) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS[attempt]))
      }
    }
    throw lastError instanceof Error ? lastError : new Error('请求腾讯企业邮接口失败')
  }

  const htmlToCleanLines = (root: Element | null): string => {
    if (!root) return ''
    const clone = root.cloneNode(true) as Element
    clone.querySelectorAll('script, style, noscript').forEach(el => el.remove())
    const BLOCK_TAGS = new Set([
      'P',
      'DIV',
      'TR',
      'LI',
      'BLOCKQUOTE',
      'H1',
      'H2',
      'H3',
      'H4',
      'H5',
      'H6',
      'SECTION',
      'ARTICLE',
      'PRE',
    ])
    const parts: string[] = []
    const walk = (node: Node): void => {
      if (node.nodeType === 3) {
        parts.push((node.nodeValue ?? '').replace(/[\r\n\t\u00a0]+/g, ' '))
        return
      }
      if (node.nodeType !== 1) return
      const el = node as Element
      const tag = el.tagName.toUpperCase()
      if (tag === 'BR') {
        parts.push('\n')
        return
      }
      if (BLOCK_TAGS.has(tag)) parts.push('\n')
      for (const child of Array.from(el.childNodes)) walk(child)
      if (BLOCK_TAGS.has(tag)) parts.push('\n')
      else if (tag === 'TD' || tag === 'TH') parts.push(' ')
    }
    walk(clone)
    return parts
      .join('')
      .split('\n')
      .map(line => line.replace(/[ ]{2,}/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  const sid = resolveSid()
  if (!sid) {
    return {
      ok: false,
      error: '未能在当前企业邮页面获取会话标识 (sid)，请确认已登录并停留在腾讯企业邮主界面。',
    }
  }

  const parser = new DOMParser()
  let skippedForeign = 0
  const results: GeelyExmailFetchItem[] = []

  try {
    const fetched = await Promise.all(
      candidates.map(async cand => {
        const readUrl = `/cgi-bin/readmail?sid=${encodeURIComponent(sid)}&mailid=${encodeURIComponent(cand.mailid)}&t=readmail`
        const mailRes = await fetchDecodedHtml(readUrl)
        if (!mailRes.ok) throw new Error(`读取企业邮正文失败（HTTP ${mailRes.status}）。`)
        const mailDoc = parser.parseFromString(mailRes.html, 'text/html')
        const subj = (
          mailDoc.getElementById('subject')?.textContent ??
          mailDoc.querySelector<HTMLElement>('.readmailinfo .sub_title, #mail_subject, .mail_title')?.textContent ??
          cand.subject
        )
          .replace(/\s+/g, ' ')
          .trim()
        const bodyRoot =
          mailDoc.getElementById('mailContentContainer') ??
          mailDoc.getElementById('contentDiv') ??
          mailDoc.querySelector<HTMLElement>('#contentDiv0, .qm_mail_content, .readmail_content') ??
          mailDoc.body
        const bodyText = htmlToCleanLines(bodyRoot)
        if (!bodyText) throw new Error(`企业邮未返回「${cand.caseNumber}」的正文。`)

        const bodyCaseMatch = /案卷编号[：:]\s*(JL\d{6}[A-Za-z0-9-]*)/i.exec(bodyText)
        if (bodyCaseMatch && !/^JL\d{6}$/i.test(bodyCaseMatch[1])) {
          skippedForeign += 1
          return null
        }
        if (/^(?:申请国家|国别|目标国家)[：:]\s*(?!中国)\S+/m.test(bodyText)) {
          skippedForeign += 1
          return null
        }

        return {
          caseNumber: cand.caseNumber,
          ok: true,
          subject: subj || cand.subject,
          bodyText: [`主题：${subj || cand.subject}`, bodyText].join('\n'),
          mailId: cand.mailid,
          sentAt: cand.sentAt,
        } satisfies GeelyExmailFetchItem
      })
    )
    for (const item of fetched) {
      if (item) results.push(item)
    }
    return { ok: true, results, skippedForeign }
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : '读取企业邮正文失败。' }
  }
}

/**
 * Injected into an authenticated EASY tab MAIN world to batch-scan draft & in-review proposals
 * (`ApplyDraftList`, `GetProcessByTypeAP`, `GetProcessByType_AP`) and confirm customer_volume via `GetCaseList`.
 * Read-only; must stay completely self-contained.
 */
export async function runGeelyEasyProbeActiveProposalsPageWorld(
  targets: Array<{ caseNumber: string; patentName: string }>
): Promise<GeelyProbeActiveProposalsReply> {
  const REQUEST_TIMEOUT_MS = 25_000
  const RETRY_DELAYS_MS = [600, 1500]
  const PAGE_SIZE = 100
  const MAX_PAGES = 5
  const SUBCASE_CONCURRENCY = 4
  const AP_COLSEL = ';undefined;undefined;apply_name;tapp_no;tcase_volume;ctrl_proc;case_type_zh_cn;apply_type;business_type;customer_name;cn_name;create_time;node_name_zh_cn;update_time;now_remark;urgency_name;'

  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''
  const normTitle = (s: string): string => s.trim().replace(/\s+/g, '').toLowerCase()

  const validTargets = targets
    .map(t => ({
      caseNumber: asText(t?.caseNumber).trim().toUpperCase(),
      patentName: asText(t?.patentName).trim(),
      norm: normTitle(asText(t?.patentName)),
    }))
    .filter(t => t.caseNumber && t.norm)

  if (validTargets.length === 0) {
    return { ok: true, hits: {} }
  }

  const targetByCase = new Map<string, { caseNumber: string; patentName: string; norm: string }>()
  const targetsByTitle = new Map<string, Array<{ caseNumber: string; patentName: string; norm: string }>>()
  for (const t of validTargets) {
    targetByCase.set(t.caseNumber, t)
    const bucket = targetsByTitle.get(t.norm)
    if (bucket) bucket.push(t)
    else targetsByTitle.set(t.norm, [t])
  }

  const sendOnce = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, REQUEST_TIMEOUT_MS)
    try {
      const resp = await fetch(`/AjaxServers/${ashx}`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams(params).toString(),
        signal: controller.signal,
      })
      const text = await resp.text()
      if (!resp.ok) {
        const httpErr = new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) HTTP ${resp.status}`)
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
          throw Object.assign(httpErr, { nonRetryable: true })
        }
        throw httpErr
      }
      let json: Record<string, unknown>
      try {
        json = asRec(JSON.parse(text))
      } catch {
        throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
      }
      const ci = asRec(json.ClientInfo)
      if (ci.IsLogin === false) {
        throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
      }
      const ciMessage = asText(ci.Message).trim()
      if (ci.Status === false && /系统繁忙|稍后重试|请稍候|busy/i.test(ciMessage)) {
        throw Object.assign(new Error(`EASY 接口 ${params.Call ?? ''}：${ciMessage}`), { transient: true, busy: true })
      }
      return json
    } catch (err) {
      if (timedOut) throw new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) 请求超时`)
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  const postRead = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await sendOnce(ashx, params)
      } catch (err) {
        lastErr = err
        const nonRetryable = Boolean(err && typeof err === 'object' && 'nonRetryable' in err)
        if (nonRetryable || attempt >= RETRY_DELAYS_MS.length) throw err
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('EASY 在途提案查重失败')
  }

  interface CandidateEntry {
    applyId: string
    stage: GeelyActiveProposalStage
    stageLabel: string
    caseVolume: string
    patentName: string
    normName: string
  }

  const sources: Array<{
    ashx: string
    call: string
    extra: Record<string, string>
    stage: GeelyActiveProposalStage
    optionalPermission?: boolean
  }> = [
    {
      ashx: 'PatentAction.ashx',
      call: 'ApplyDraftList',
      extra: { colsel: '', log_pagename: 'ApplyDraft.aspx' },
      stage: 'draft',
    },
    {
      ashx: 'Common.ashx',
      call: 'GetProcessByTypeAP',
      extra: { colsel: AP_COLSEL, log_pagename: 'ProcessNew.aspx' },
      stage: 'in_review',
    },
    {
      ashx: 'Common.ashx',
      call: 'GetProcessByType_AP',
      extra: { flow_type: 'AP', search: '1', colsel: '', log_pagename: 'CaseFlow.aspx' },
      stage: 'in_review',
      optionalPermission: true,
    },
  ]

  try {
    const sourceResults = await Promise.all(
      sources.map(async src => {
        const firstRes = await postRead(src.ashx, {
          Call: src.call,
          pageIndex: '1',
          pageSize: String(PAGE_SIZE),
          searchKey: '吉利',
          _t: String(Date.now()),
          ...src.extra,
        })
        const firstCi = asRec(firstRes.ClientInfo)
        const firstMsg = asText(firstCi.Message).trim()
        if (firstCi.Status === false) {
          if (src.optionalPermission && /无权|权限/.test(firstMsg)) {
            return { ok: true as const, src, rows: [] as Record<string, unknown>[] }
          }
          return { ok: false as const, error: `EASY 在途提案查询（${src.call}）失败：${firstMsg || '服务端返回异常'}` }
        }
        const firstRows = asArr(firstRes.TableRows)
        const rawTotal = asText(firstRes.TableRowsCount).trim()
        const total = /^\d+$/.test(rawTotal) ? Number(rawTotal) : firstRows.length
        const allRows = [...firstRows]
        if (firstRows.length >= PAGE_SIZE && total > PAGE_SIZE) {
          const lastPage = Math.min(MAX_PAGES, Math.ceil(total / PAGE_SIZE))
          const pageNumbers: number[] = []
          for (let page = 2; page <= lastPage; page += 1) pageNumbers.push(page)
          const extraResults = await Promise.all(
            pageNumbers.map(page =>
              postRead(src.ashx, {
                Call: src.call,
                pageIndex: String(page),
                pageSize: String(PAGE_SIZE),
                searchKey: '吉利',
                _t: String(Date.now()),
                ...src.extra,
              })
            )
          )
          for (const extraRes of extraResults) {
            const ci = asRec(extraRes.ClientInfo)
            const msg = asText(ci.Message).trim()
            if (ci.Status === false) {
              if (src.optionalPermission && /无权|权限/.test(msg)) continue
              return { ok: false as const, error: `EASY 在途提案查询（${src.call}）失败：${msg || '服务端返回异常'}` }
            }
            allRows.push(...asArr(extraRes.TableRows))
          }
        }
        return { ok: true as const, src, rows: allRows }
      })
    )

    const failedSource = sourceResults.find(r => !r.ok)
    if (failedSource && !failedSource.ok) {
      return { ok: false, error: failedSource.error }
    }

    const candidateMap = new Map<string, CandidateEntry>()
    for (const res of sourceResults) {
      if (!res.ok) continue
      const { src, rows } = res
      for (const row of rows) {
        const applyId = asText(row.apply_id || row.obj_id || row.objid).trim()
        if (!applyId) continue
        const applyName = asText(row.apply_name || row.case_name).trim()
        const normName = normTitle(applyName)
        if (!normName || !targetsByTitle.has(normName)) continue
        const customerName = asText(row.customer_name).trim()
        if (customerName && !customerName.includes('吉利')) continue
        const nodeName = asText(row.node_name_zh_cn).trim()
        const stageLabel = src.stage === 'draft' ? '草稿箱' : `提案流程·${nodeName || '审核中'}`
        const caseVolume = asText(row.tcase_volume || row.case_volume).trim()
        const key = applyId.toLowerCase()
        const prev = candidateMap.get(key)
        if (!prev || (prev.stage === 'draft' && src.stage === 'in_review')) {
          candidateMap.set(key, {
            applyId,
            stage: src.stage,
            stageLabel,
            caseVolume: caseVolume || prev?.caseVolume || '',
            patentName: applyName,
            normName,
          })
        }
      }
    }

    const hits: Record<string, GeelyActiveProposalHit> = {}
    const candidates = Array.from(candidateMap.values())
    let cursor = 0
    const inspectCandidate = async (cand: CandidateEntry): Promise<void> => {
      const caseRes = await postRead('PatentAction.ashx', {
        Call: 'GetCaseList',
        id: cand.applyId,
        apply_id: cand.applyId,
      })
      const ci = asRec(caseRes.ClientInfo)
      if (ci.Status === false) {
        throw new Error(`EASY 子案回查（${cand.applyId}）失败：${asText(ci.Message).trim() || '服务端返回异常'}`)
      }
      const subRows = asArr(caseRes.TableRows)
      const hasAnyCustomerVolume = subRows.some(r => asText(r.customer_volume).trim().length > 0)
      if (hasAnyCustomerVolume) {
        for (const sub of subRows) {
          const cv = asText(sub.customer_volume).trim().toUpperCase()
          if (!cv || !targetByCase.has(cv)) continue
          const hitVolume = asText(sub.case_volume).trim() || cand.caseVolume || undefined
          const prevHit = hits[cv]
          if (!prevHit || prevHit.matchedBy !== 'customer_volume' || (prevHit.stage === 'draft' && cand.stage === 'in_review')) {
            hits[cv] = {
              caseNumber: cv,
              applyId: cand.applyId,
              stage: cand.stage,
              stageLabel: cand.stageLabel,
              ...(hitVolume ? { caseVolume: hitVolume } : {}),
              patentName: cand.patentName,
              matchedBy: 'customer_volume',
            }
          }
        }
      } else if (subRows.length === 0) {
        const matchedTargets = targetsByTitle.get(cand.normName) ?? []
        for (const t of matchedTargets) {
          if (hits[t.caseNumber]) continue
          hits[t.caseNumber] = {
            caseNumber: t.caseNumber,
            applyId: cand.applyId,
            stage: cand.stage,
            stageLabel: cand.stageLabel,
            ...(cand.caseVolume ? { caseVolume: cand.caseVolume } : {}),
            patentName: cand.patentName,
            matchedBy: 'title_without_subcase',
          }
        }
      }
    }

    const workers = new Array(Math.min(SUBCASE_CONCURRENCY, candidates.length)).fill(0).map(async () => {
      while (cursor < candidates.length) {
        const cand = candidates[cursor++]
        await inspectCandidate(cand)
      }
    })
    await Promise.all(workers)
    return { ok: true, hits }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'EASY 在途提案查重失败' }
  }
}

/**
 * Injected into an authenticated EASY tab MAIN world to probe whether a customer case number already exists.
 * Read-only; must stay completely self-contained.
 */
export async function runGeelyEasyDuplicateProbePageWorld(
  caseNumber: string,
  duplicateSearchParams: Record<string, string>,
  patentName?: string
): Promise<{ ok: true; total: number; activeHit?: GeelyActiveProposalHit } | { ok: false; error: string }> {
  const REQUEST_TIMEOUT_MS = 25_000
  const RETRY_DELAYS_MS = [600, 1500, 3000]
  const AP_COLSEL = ';undefined;undefined;apply_name;tapp_no;tcase_volume;ctrl_proc;case_type_zh_cn;apply_type;business_type;customer_name;cn_name;create_time;node_name_zh_cn;update_time;now_remark;urgency_name;'
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''
  const normTitle = (s: string): string => s.trim().replace(/\s+/g, '').toLowerCase()

  const sendOnce = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, REQUEST_TIMEOUT_MS)
    try {
      const resp = await fetch(`/AjaxServers/${ashx}`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams(params).toString(),
        signal: controller.signal,
      })
      const text = await resp.text()
      if (!resp.ok) {
        const httpErr = new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) HTTP ${resp.status}`)
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
          throw Object.assign(httpErr, { nonRetryable: true })
        }
        throw httpErr
      }
      let json: Record<string, unknown>
      try {
        json = asRec(JSON.parse(text))
      } catch {
        throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
      }
      const ci = asRec(json.ClientInfo)
      if (ci.IsLogin === false) {
        throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
      }
      const ciMessage = asText(ci.Message).trim()
      if (ci.Status === false && /系统繁忙|稍后重试|请稍候|busy/i.test(ciMessage)) {
        throw Object.assign(new Error(`EASY 接口 ${params.Call ?? ''}：${ciMessage}`), { transient: true, busy: true })
      }
      return json
    } catch (err) {
      if (timedOut) throw new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) 请求超时`)
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  const postRead = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await sendOnce(ashx, params)
      } catch (err) {
        lastErr = err
        const nonRetryable = Boolean(err && typeof err === 'object' && 'nonRetryable' in err)
        if (nonRetryable || attempt >= RETRY_DELAYS_MS.length) throw err
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('EASY 核验查询失败')
  }

  const queryActiveHit = async (targetCase: string, targetTitle: string): Promise<{ ok: true; hit?: GeelyActiveProposalHit } | { ok: false; error: string }> => {
    const cleanCase = targetCase.trim().toUpperCase()
    const cleanTitle = targetTitle.trim()
    const targetNorm = normTitle(cleanTitle)
    if (!cleanCase || !targetNorm) return { ok: true }

    const sources: Array<{
      ashx: string
      call: string
      extra: Record<string, string>
      stage: GeelyActiveProposalStage
      optionalPermission?: boolean
    }> = [
      { ashx: 'PatentAction.ashx', call: 'ApplyDraftList', extra: { colsel: '', log_pagename: 'ApplyDraft.aspx' }, stage: 'draft' },
      { ashx: 'Common.ashx', call: 'GetProcessByTypeAP', extra: { colsel: AP_COLSEL, log_pagename: 'ProcessNew.aspx' }, stage: 'in_review' },
      { ashx: 'Common.ashx', call: 'GetProcessByType_AP', extra: { flow_type: 'AP', search: '1', colsel: '', log_pagename: 'CaseFlow.aspx' }, stage: 'in_review', optionalPermission: true },
    ]
    const sourceResults = await Promise.all(
      sources.map(async src => {
        const res = await postRead(src.ashx, {
          Call: src.call,
          pageIndex: '1',
          pageSize: '50',
          searchKey: cleanTitle,
          _t: String(Date.now()),
          ...src.extra,
        })
        const ci = asRec(res.ClientInfo)
        const ciMessage = asText(ci.Message).trim()
        if (ci.Status === false) {
          if (src.optionalPermission && /无权|权限/.test(ciMessage)) {
            return { ok: true as const, src, rows: [] as Record<string, unknown>[] }
          }
          return { ok: false as const, error: `EASY 在途提案查询（${src.call}）失败：${ciMessage || '服务端返回异常'}` }
        }
        return { ok: true as const, src, rows: asArr(res.TableRows) }
      })
    )
    const failedSrc = sourceResults.find(r => !r.ok)
    if (failedSrc && !failedSrc.ok) return { ok: false, error: failedSrc.error }

    const candidates = new Map<string, { applyId: string; stage: GeelyActiveProposalStage; stageLabel: string; caseVolume: string; patentName: string }>()
    for (const res of sourceResults) {
      if (!res.ok) continue
      const { src, rows } = res
      for (const row of rows) {
        const applyId = asText(row.apply_id || row.obj_id || row.objid).trim()
        if (!applyId) continue
        const applyName = asText(row.apply_name || row.case_name).trim()
        if (normTitle(applyName) !== targetNorm) continue
        const customerName = asText(row.customer_name).trim()
        if (customerName && !customerName.includes('吉利')) continue
        const nodeName = asText(row.node_name_zh_cn).trim()
        const stageLabel = src.stage === 'draft' ? '草稿箱' : `提案流程·${nodeName || '审核中'}`
        const caseVolume = asText(row.tcase_volume || row.case_volume).trim()
        const key = applyId.toLowerCase()
        const prev = candidates.get(key)
        if (!prev || (prev.stage === 'draft' && src.stage === 'in_review')) {
          candidates.set(key, { applyId, stage: src.stage, stageLabel, caseVolume: caseVolume || prev?.caseVolume || '', patentName: applyName })
        }
      }
    }

    const candList = Array.from(candidates.values())
    const inspectResults = await Promise.all(
      candList.map(async cand => {
        const caseRes = await postRead('PatentAction.ashx', { Call: 'GetCaseList', id: cand.applyId, apply_id: cand.applyId })
        const ci = asRec(caseRes.ClientInfo)
        if (ci.Status === false) {
          return { ok: false as const, error: `EASY 子案回查（${cand.applyId}）失败：${asText(ci.Message).trim() || '服务端返回异常'}` }
        }
        const subRows = asArr(caseRes.TableRows)
        const exactSub = subRows.find(r => asText(r.customer_volume).trim().toUpperCase() === cleanCase)
        if (exactSub) {
          const hitVolume = asText(exactSub.case_volume).trim() || cand.caseVolume || undefined
          return {
            ok: true as const,
            hit: {
              caseNumber: cleanCase,
              applyId: cand.applyId,
              stage: cand.stage,
              stageLabel: cand.stageLabel,
              ...(hitVolume ? { caseVolume: hitVolume } : {}),
              patentName: cand.patentName,
              matchedBy: 'customer_volume' as const,
            },
          }
        }
        const hasAnyCustomerVolume = subRows.some(r => asText(r.customer_volume).trim().length > 0)
        if (!hasAnyCustomerVolume && subRows.length === 0) {
          return {
            ok: true as const,
            hit: {
              caseNumber: cleanCase,
              applyId: cand.applyId,
              stage: cand.stage,
              stageLabel: cand.stageLabel,
              ...(cand.caseVolume ? { caseVolume: cand.caseVolume } : {}),
              patentName: cand.patentName,
              matchedBy: 'title_without_subcase' as const,
            },
          }
        }
        return { ok: true as const, hit: undefined }
      })
    )
    const failedInspect = inspectResults.find(r => !r.ok)
    if (failedInspect && !failedInspect.ok) return { ok: false, error: failedInspect.error }
    const exactHit = inspectResults.find(r => r.ok && r.hit?.matchedBy === 'customer_volume')
    if (exactHit && exactHit.ok && exactHit.hit) return { ok: true, hit: exactHit.hit }
    const fallbackHit = inspectResults.find(r => r.ok && r.hit?.matchedBy === 'title_without_subcase')
    return { ok: true, hit: fallbackHit && fallbackHit.ok ? fallbackHit.hit : undefined }
  }

  try {
    const activePromise = typeof patentName === 'string' && patentName.trim()
      ? queryActiveHit(caseNumber, patentName).catch((err): { ok: false; error: string } => ({
          ok: false,
          error: err instanceof Error ? err.message : 'EASY 在途提案查询失败',
        }))
      : null
    const basicRes = await postRead('CaseInfo.ashx', { Call: 'IPGetBasicData' })
    const caseTypes = asArr(basicRes.CaseType ?? basicRes.caseType)
    const patentCaseType =
      caseTypes.find(c => asText(c.case_type_code ?? c.code).trim() === 'P') ??
      caseTypes.find(c => asText(c.case_type ?? c.text_zh_cn ?? c.name).trim() === '专利')
    const patentCaseTypeId = asText(patentCaseType?.case_type_id ?? patentCaseType?.id ?? patentCaseType?.value).trim()
    if (!patentCaseTypeId) return { ok: false, error: '无法确认 EASY 的专利案件类型。' }
    const dupRes = await postRead('CaseInfo.ashx', {
      ...duplicateSearchParams,
      case_type: patentCaseTypeId,
      case_volume_customer: caseNumber,
    })
    const rawTotal = asText(dupRes.TableRowsCount ?? dupRes.total ?? dupRes.Total ?? dupRes.TotalCount ?? dupRes.totalCount).trim()
    const ci = asRec(dupRes.ClientInfo)
    const emptyLookup = Number(rawTotal) === 0 && ci.IsLogin === true && ci.Status === true && !asText(ci.Message).trim()
    if (!/^\d+$/.test(rawTotal) || !Number.isSafeInteger(Number(rawTotal)) ||
      ci.Status === false || (ci.Result === false && !emptyLookup)) {
      return { ok: false, error: 'EASY 查重未返回有效总数，无法确认原站是否还有该文号。' }
    }
    const total = Math.max(Number(rawTotal), asArr(dupRes.rows ?? dupRes.TableRows).length)
    if (total > 0) return { ok: true, total }
    if (activePromise) {
      const active = await activePromise
      if (!active.ok) return { ok: false, error: active.error }
      if (active.hit) return { ok: true, total: 1, activeHit: active.hit }
    }
    return { ok: true, total: 0 }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'EASY 核验查询失败' }
  }
}

/**
 * Injected into an authenticated EASY tab MAIN world to inspect the authoritative server state
 * for an existing `apply_id` (proposal, contacts, inventors, applicants, sub-case, and files).
 * Read-only; must stay completely self-contained.
 */
export async function runGeelyEasyInspectProposalPageWorld(
  applyId: string,
  caseNumber: string
): Promise<{ ok: true; state: GeelyProposalServerState } | { ok: false; error: string }> {
  const REQUEST_TIMEOUT_MS = 25_000
  const RETRY_DELAYS_MS = [600, 1500, 3000]
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''

  const postReadForm = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, REQUEST_TIMEOUT_MS)
      try {
        const resp = await fetch(`/AjaxServers/${ashx}`, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: new URLSearchParams(params).toString(),
          signal: controller.signal,
        })
        const text = await resp.text()
        if (!resp.ok) {
          const httpErr = new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) HTTP ${resp.status}`)
          if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
            throw Object.assign(httpErr, { nonRetryable: true })
          }
          throw httpErr
        }
        let json: Record<string, unknown>
        try {
          json = asRec(JSON.parse(text))
        } catch {
          throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
        }
        const ci = asRec(json.ClientInfo)
        if (ci.IsLogin === false) {
          throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
        }
        const ciMessage = asText(ci.Message).trim()
        if (ci.Status === false && /系统繁忙|稍后重试|请稍候|busy/i.test(ciMessage)) {
          throw Object.assign(new Error(`EASY 接口 ${params.Call ?? ''}：${ciMessage}`), { transient: true, busy: true })
        }
        return json
      } catch (err) {
        lastErr = timedOut ? new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) 请求超时`) : err
        const nonRetryable = Boolean(err && typeof err === 'object' && 'nonRetryable' in err)
        if (nonRetryable || attempt >= RETRY_DELAYS_MS.length) throw lastErr
      } finally {
        clearTimeout(timer)
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
    }
    throw lastErr instanceof Error ? lastErr : new Error('EASY 状态核验失败')
  }

  try {
    const cleanApplyId = asText(applyId).trim()
    if (!cleanApplyId) {
      return { ok: false, error: '缺少 apply_id，无法核验服务端提案状态。' }
    }
    const element = `&lt;a_apply_info&gt;&lt;apply_id&gt;${cleanApplyId}&lt;/apply_id&gt;&lt;apply_name&gt;&lt;/apply_name&gt;&lt;customer_id&gt;&lt;/customer_id&gt;&lt;/a_apply_info&gt;`
    const [patentRes, caseRes] = await Promise.all([
      postReadForm('PatentAction.ashx', {
        Call: 'GetPatentData',
        TableList: 'a_apply_info;',
        KeyColumn: 'apply_id',
        Element: element,
      }),
      postReadForm('PatentAction.ashx', { Call: 'GetCaseList', id: cleanApplyId, apply_id: cleanApplyId }),
    ])

    const isEmptyResult = (info: Record<string, unknown>) =>
      info.IsLogin === true && info.Status === true && !asText(info.Message).trim()
    const rawProposal = patentRes.a_apply_info
    const proposalInfo = asRec(patentRes.ClientInfo)
    const emptyProposal = rawProposal === null && isEmptyResult(proposalInfo)
    if ((!Array.isArray(rawProposal) && !emptyProposal) || proposalInfo.Status === false ||
      (proposalInfo.Result === false && !isEmptyResult(proposalInfo))) {
      return { ok: false, error: 'EASY 未返回可核验的提案查询结果。' }
    }
    const applyRows = asArr(rawProposal)
    const mainRow = applyRows.find(row => asText(row.apply_id).trim() === cleanApplyId)
    const rawCases = 'TableRows' in caseRes ? caseRes.TableRows : caseRes.rows
    const caseInfo = asRec(caseRes.ClientInfo)
    const childCount = asText(caseRes.CaseListCount ?? caseRes.TableRowsCount).trim()
    const emptyCases = rawCases === null && childCount === '0' && isEmptyResult(caseInfo)
    if ((!Array.isArray(rawCases) && !emptyCases) || caseInfo.Status === false ||
      (caseInfo.Result === false && !isEmptyResult(caseInfo))) {
      return { ok: false, error: 'EASY 未返回可核验的子案查询结果。' }
    }
    const caseRows = asArr(rawCases)
    const normalizedCase = asText(caseNumber).trim().toUpperCase()
    const matchingCases = caseRows.filter(r => asText(r.customer_volume).trim().toUpperCase() === normalizedCase)
    if (matchingCases.length > 1 || matchingCases.some(row => !asText(row.apply_case_id).trim())) {
      return { ok: false, error: 'EASY 子案未返回唯一可核验的 ID，请先核对。' }
    }
    const matchedCase = matchingCases[0]
    const subcase = matchedCase
      ? {
          applyCaseId: asText(matchedCase.apply_case_id).trim(),
          caseVolume: asText(matchedCase.case_volume).trim(),
          customerVolume: asText(matchedCase.customer_volume).trim(),
        }
      : null

    if (!mainRow) {
      if (applyRows.length > 0 || (caseRows.length > 0 && !subcase)) {
        return { ok: false, error: 'EASY 返回的提案或子案不匹配，无法确认原记录已删除。' }
      }
      return {
        ok: true,
        state: {
          applyId: cleanApplyId,
          proposalExists: false,
          patentName: '',
          contactNames: [],
          inventorNames: [],
          applicantNames: [],
          subcase,
          fileNames: [],
        },
      }
    }

    const [contactRes, inventorRes, applicantRes, fileRes] = await Promise.all([
      postReadForm('PatentAction.ashx', { Call: 'GetCaseContact', id: cleanApplyId, apply_id: cleanApplyId }),
      postReadForm('PatentAction.ashx', { Call: 'GetCaseInventor', apply_id: cleanApplyId, id: cleanApplyId }),
      postReadForm('PatentAction.ashx', { Call: 'GetCaseApplicant', id: cleanApplyId, apply_id: cleanApplyId }),
      postReadForm('PatentAction.ashx', { Call: 'GetFileList', id: cleanApplyId, apply_id: cleanApplyId, objid: cleanApplyId }),
    ])
    const subChecks: Array<[string, Record<string, unknown>]> = [
      ['GetCaseContact', contactRes],
      ['GetCaseInventor', inventorRes],
      ['GetCaseApplicant', applicantRes],
      ['GetFileList', fileRes],
    ]
    for (const [label, res] of subChecks) {
      const ci = asRec(res.ClientInfo)
      if (ci.Status === false) {
        const msg = asText(ci.Message).trim() || '服务端返回失败'
        return { ok: false, error: `EASY 核验接口 ${label} 失败：${msg}` }
      }
    }
    const patentName = asText(mainRow.apply_name).trim()
    const contactNames = asArr(contactRes.TableRows ?? contactRes.rows)
      .map(r => asText(r.contact_name ?? r.name).trim())
      .filter(Boolean)
    const inventorNameSet = new Set<string>()
    for (const r of asArr(inventorRes.TableRows ?? inventorRes.rows)) {
      const cn = asText(r.inventor_name_cn ?? r.inventor_name ?? r.name).trim()
      const en = asText(r.inventor_name_en ?? r.name_en).trim()
      if (cn) inventorNameSet.add(cn)
      if (en) inventorNameSet.add(en)
    }
    const inventorNames = [...inventorNameSet]
    const applicantNames = asArr(applicantRes.TableRows ?? applicantRes.rows)
      .map(r => asText(r.applicant_name_cn ?? r.applicant_name ?? r.name).trim())
      .filter(Boolean)

    const fileNames = asArr(fileRes.TableRows ?? fileRes.rows)
      .map(r => asText(r.file_name ?? r.name ?? r.doc_name).trim())
      .filter(Boolean)

    return {
      ok: true,
      state: {
        applyId: cleanApplyId,
        proposalExists: true,
        patentName,
        contactNames,
        inventorNames,
        applicantNames,
        subcase,
        fileNames,
      },
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'EASY 状态核验失败' }
  }
}

/**
 * Injected into EASY tab MAIN world: submits a created patent proposal (`flow_type='AP'`, `case_type_code='P'`)
 * via `PatentAction.ashx?Call=ApplySubmit` using user-selected reviewer/urgency/remark.
 * Single-attempt write with `GetFlowInfo` readback verification on ambiguous failure. Must stay self-contained.
 */
export async function runGeelyEasySubmitProposalFlowPageWorld(
  applyId: string,
  options: GeelyProposalFlowSubmitOptions
): Promise<GeelyProposalFlowSubmitReply> {
  const TIMEOUT_MS = 25_000
  const steps: GeelyExecutionStep[] = []
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''

  const postForm = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, TIMEOUT_MS)
    try {
      const resp = await fetch(`/AjaxServers/${ashx}`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams(params).toString(),
        signal: controller.signal,
      })
      if (!resp.ok) throw new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) HTTP ${resp.status}`)
      const text = await resp.text()
      let json: Record<string, unknown>
      try {
        json = asRec(JSON.parse(text))
      } catch {
        throw new Error('EASY 登录态已失效，请重新登录后重试。')
      }
      const ci = asRec(json.ClientInfo)
      if (ci.IsLogin === false) throw new Error('EASY 登录态已失效，请重新登录后重试。')
      return json
    } catch (err) {
      if (timedOut) throw new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) 请求超时`)
      throw err instanceof Error ? err : new Error(String(err))
    } finally {
      clearTimeout(timer)
    }
  }

  try {
    const flowRes = await postForm('Common.ashx', {
      Call: 'GetFlowInfo',
      obj_id: applyId,
      flow_type: 'AP',
      flow_sub_type: 'P',
      log_pagename: 'IhgFlow.aspx',
    })
    const f = asRec(flowRes.Result)
    if (f.is_enabled === false || f.is_enabled === 'false' || f.is_enabled === 0) {
      steps.push({ name: '提案提审', ok: true, detail: '无审核流程（免审）' })
      return { ok: true, applyId, submitted: true, nodeLabel: '无审核流程（免审）', steps }
    }
    const curStatusNum = Number(f.status)
    const curCode = asText(f.node_code).trim().toUpperCase()
    const curNodeName = asText(f.node_name_zh_cn).trim()
    if (curStatusNum === 5000 || curCode === 'END' || (Number.isFinite(curStatusNum) && curStatusNum > 0) || (curCode !== '' && curCode !== 'FIRST')) {
      const nodeLabel = curCode === 'END' || curStatusNum === 5000
        ? '已办结(END)'
        : `已提审(${curNodeName || curCode || '审核中'})`
      steps.push({ name: '提案提审', ok: true, detail: nodeLabel })
      return { ok: true, applyId, submitted: true, nodeLabel, steps }
    }

    const flowType = asText(f.flow_type).trim() || 'AP'
    const flowSubType = asText(f.flow_sub_type).trim() || 'P'
    const [submitNodesRes, urgencyRes, lastRes] = await Promise.all([
      postForm('Common.ashx', {
        Call: 'GetFlowSubmit',
        obj_id: applyId,
        flow_id: asText(f.flow_id),
        flow_type: flowType,
        flow_sub_type: flowSubType,
        dept_id: asText(f.dept_id),
        dept_full_name: asText(f.dept_full_name),
        status: asText(f.status),
        cur_node_id: asText(f.cur_node_id),
        cur_user_id: asText(f.cur_user_id),
        node_code: asText(f.node_code),
        cn_name: asText(f.cn_name),
        is_skip: asText(f.is_skip),
        is_enabled: asText(f.is_enabled),
        urgency_id: asText(f.urgency_id),
        update_time: asText(f.update_time),
        update_time_dd: asText(f.update_time_dd),
        update_time_mm: asText(f.update_time_mm),
        update_time_ss: asText(f.update_time_ss),
        log_pagename: 'IhgFlow.aspx',
      }),
      postForm('Common.ashx', { Call: 'GetUrgencyList', log_pagename: 'IhgFlow.aspx' }),
      postForm('Common.ashx', {
        Call: 'GetFlowLastStatus',
        obj_id: applyId,
        flow_type: flowType,
        log_pagename: 'IhgFlow.aspx',
      }),
    ])

    const nodes = asArr(submitNodesRes.Result)
    const current = nodes.find(n => asText(n.node_code).trim().toUpperCase() === 'FIRST')
    const next = current ? nodes.find(n => asText(n.seq).trim() === asText(current.next).trim()) : undefined
    const nextNodeCode = asText(next?.node_code).trim().toUpperCase()
    const isDirectEnd = nextNodeCode === 'END'
    const reviewerId = (options.reviewerId || '').trim()
    const reviewerName = (options.reviewerName || '').trim()

    if (!current || !next) {
      const error = '未解析到提案审批流程下一节点，请到 EASY 提案页确认流程配置。'
      steps.push({ name: '提案提审', ok: false, detail: error })
      return { ok: false, applyId, error, pendingVerification: false, steps }
    }
    if (!isDirectEnd && (!reviewerId || !reviewerName)) {
      const error = `下一节点「${asText(next.node_name_zh_cn).trim() || nextNodeCode}」非免审(END)，请先选择提审审核人。`
      steps.push({ name: '提案提审', ok: false, detail: error })
      return { ok: false, applyId, error, pendingVerification: false, steps }
    }
    if (!isDirectEnd) {
      const GUID_RE_LOCAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      const candidateIds = new Set<string>()
      if (Array.isArray(next.user_list)) {
        for (const item of next.user_list) {
          const id = asText(asRec(item).user_id || asRec(item).id).trim().toLowerCase()
          if (GUID_RE_LOCAL.test(id)) candidateIds.add(id)
        }
      } else {
        const rawList = asText(next.user_list_id || next.user_list)
        if (rawList) {
          for (const part of rawList.split(/[;,]/)) {
            const id = part.trim().toLowerCase()
            if (GUID_RE_LOCAL.test(id)) candidateIds.add(id)
          }
        }
      }
      if (candidateIds.size > 0) {
        if (!candidateIds.has(reviewerId.toLowerCase())) {
          const error = `审核人「${reviewerName || reviewerId}」不在当前站点下一节点候选列表中（可能来自其他 EASY 站点），请重新选择当前站点审核人。`
          steps.push({ name: '提案提审', ok: false, detail: error })
          return { ok: false, applyId, submitted: false, error, pendingVerification: false, steps }
        }
      } else {
        const userRes = await postForm('Common.ashx', { Call: 'GetUserInfo', log_pagename: 'IhgFlow.aspx' }).catch(() => ({} as Record<string, unknown>))
        const siteUsers = asArr(userRes.UserList || userRes.UserInfo || userRes.Result || userRes.users)
        if (siteUsers.length > 0) {
          const siteUserIds = new Set(
            siteUsers.map(u => asText(u.id || u.user_id || u.value).trim().toLowerCase()).filter(Boolean)
          )
          if (!siteUserIds.has(reviewerId.toLowerCase())) {
            const error = `审核人「${reviewerName || reviewerId}」不在当前站点用户列表中（可能来自其他 EASY 站点），请重新选择当前站点审核人。`
            steps.push({ name: '提案提审', ok: false, detail: error })
            return { ok: false, applyId, submitted: false, error, pendingVerification: false, steps }
          }
        }
      }
    }

    const lastStatus = asRec(lastRes.last_status)
    if (asText(lastStatus.status).trim() && asText(f.status).trim() && asText(lastStatus.status).trim() !== asText(f.status).trim()) {
      const error = '提案流程状态已变化，请刷新后再提审。'
      steps.push({ name: '提案提审', ok: false, detail: error })
      return { ok: false, applyId, error, pendingVerification: false, steps }
    }

    const urgencies = asArr(urgencyRes.UrgencyList).sort((a, b) => (Number(a.seq) || 99) - (Number(b.seq) || 99))
    const wantedUrgency = (options.urgencyId || '').trim()
    const urgencyId = wantedUrgency || asText(urgencies[0]?.urgency_id).trim()

    const nodeLabel = isDirectEnd
      ? '免审提审(END)'
      : `已提审至「${reviewerName}」`

    const verifyFlowAdvanced = async (): Promise<boolean> => {
      try {
        const check = await postForm('Common.ashx', {
          Call: 'GetFlowInfo',
          obj_id: applyId,
          flow_type: flowType,
          flow_sub_type: flowSubType,
          log_pagename: 'IhgFlow.aspx',
        })
        const resNode = asRec(check.Result)
        const statusNum = Number(resNode.status)
        const code = asText(resNode.node_code).trim().toUpperCase()
        if (isDirectEnd) return code === 'END' || statusNum === 5000
        return (Number.isFinite(statusNum) && statusNum > 0) || (code !== '' && code !== 'FIRST')
      } catch {
        return false
      }
    }

    let submitOk = false
    let submitErr = ''
    try {
      const submitRes = await postForm('PatentAction.ashx', {
        handler: 'PatentAction.ashx',
        Call: 'ApplySubmit',
        case_type_code: 'P',
        f_audit_type_id: 'submit',
        f_next_user_id: isDirectEnd ? '' : reviewerId,
        f_next_user_name: isDirectEnd ? '' : reviewerName,
        f_remark: (options.remark || '').trim() || '同意',
        f_ep_proc: '',
        f_obj_id: applyId,
        f_cur_status: asText(f.status) !== '' ? asText(f.status) : '0',
        f_status: isDirectEnd ? '5000' : (asText(next.status).trim() || '1000'),
        f_allow_edit: next.allow_edit === false || next.allow_edit === 0 || next.allow_edit === '0' ? '0' : '1',
        f_flow_id: asText(f.flow_id),
        f_flow_type: flowType,
        f_flow_sub_type: flowSubType,
        f_cur_node_id: asText(current.node_id),
        f_cur_node_code: 'FIRST',
        f_next_node_id: asText(next.node_id),
        f_next_node_code: isDirectEnd ? 'END' : nextNodeCode,
        f_list_id: asText(next.list_id),
        f_cur_node: asText(current.node_name_zh_cn),
        pic_user: '',
        int_due_date: '',
        cus_due_date: '',
        leg_due_date: '',
        f_score: '',
        f_is_parallel: asText(next.is_parallel).trim() || '0',
        f_urgency_id: urgencyId,
        finishdate: 'false',
        f_cur_proc_status_fd: '',
        f_cur_remark_fd: '',
        f_cur_proc_note_fd: '',
        log_pagename: 'IhgFlow.aspx',
      })
      const subCi = asRec(submitRes.ClientInfo)
      if (subCi.Status === true && subCi.Result === true) {
        submitOk = true
      } else {
        submitErr = asText(subCi.Message).trim() || 'ApplySubmit 未返回明确成功回执'
      }
    } catch (err) {
      submitErr = err instanceof Error ? err.message : 'ApplySubmit 异常'
    }

    if (!submitOk && (await verifyFlowAdvanced())) {
      steps.push({ name: '提案提审', ok: true, detail: `回查确认${nodeLabel}` })
      return { ok: true, applyId, submitted: true, nodeLabel, steps }
    }
    if (submitOk) {
      steps.push({ name: '提案提审', ok: true, detail: nodeLabel })
      return { ok: true, applyId, submitted: true, nodeLabel, steps }
    }
    steps.push({ name: '提案提审', ok: false, detail: submitErr })
    return { ok: false, applyId, submitted: false, error: submitErr, pendingVerification: true, steps }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '提案提审失败。'
    steps.push({ name: '提案提审', ok: false, detail: msg })
    return { ok: false, applyId, submitted: false, error: msg, pendingVerification: false, steps }
  }
}

/**
 * Injected into EASY tab MAIN world: read-only batch check of proposal flow state (`GetFlowInfo`,
 * `flow_type='AP'`, `flow_sub_type='P'`) to distinguish 已提审 vs 已建案未提审.
 * Must stay completely self-contained.
 */
export async function runGeelyEasyCheckFlowStatesPageWorld(
  applyIds: string[]
): Promise<Record<string, { submitted: boolean; nodeLabel: string }>> {
  const TIMEOUT_MS = 15_000
  const CONCURRENCY = 6
  const GUID_RE_LOCAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''

  const uniqueIds = Array.from(new Set(applyIds.map(id => id.trim()).filter(id => GUID_RE_LOCAL.test(id))))
  const out: Record<string, { submitted: boolean; nodeLabel: string }> = {}
  let idx = 0
  const checkOne = async (applyId: string): Promise<void> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const resp = await fetch('/AjaxServers/Common.ashx', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams({
          Call: 'GetFlowInfo',
          obj_id: applyId,
          flow_type: 'AP',
          flow_sub_type: 'P',
          log_pagename: 'IhgFlow.aspx',
        }).toString(),
        signal: controller.signal,
      })
      if (!resp.ok) return
      const json = asRec(JSON.parse(await resp.text()))
      const ci = asRec(json.ClientInfo)
      if (ci.IsLogin === false || ci.Status === false) return
      const f = asRec(json.Result)
      if (f.is_enabled === false || f.is_enabled === 'false' || f.is_enabled === 0) {
        out[applyId] = { submitted: true, nodeLabel: '无审核流程（免审）' }
        return
      }
      const curStatusNum = Number(f.status)
      const curCode = asText(f.node_code).trim().toUpperCase()
      const curNodeName = asText(f.node_name_zh_cn).trim()
      if (curStatusNum === 5000 || curCode === 'END' || (Number.isFinite(curStatusNum) && curStatusNum > 0) || (curCode !== '' && curCode !== 'FIRST')) {
        out[applyId] = {
          submitted: true,
          nodeLabel: curCode === 'END' || curStatusNum === 5000
            ? '已办结(END)'
            : `已提审(${curNodeName || curCode || '审核中'})`,
        }
        return
      }
      out[applyId] = { submitted: false, nodeLabel: '待提审' }
    } catch {
      // fail safe: omit entry on network/timeout/parse errors
    } finally {
      clearTimeout(timer)
    }
  }
  const workers = new Array(Math.min(CONCURRENCY, uniqueIds.length)).fill(0).map(async () => {
    while (idx < uniqueIds.length) {
      const id = uniqueIds[idx++]
      await checkOne(id)
    }
  })
  await Promise.all(workers)
  return out
}

/**
 * Injected into the connected EASY shell tab MAIN world to open a proposal
 * inside EASY's internal TabPanel (`AddBusinessTab`), preserving `top.window._UserModel`
 * and passing `type_id` so `ApplyPatent.aspx` loads populated data instead of a blank form.
 * Must stay completely self-contained (zero module-scope closures).
 */
export async function runGeelyEasyOpenProposalTabPageWorld(
  applyId: string,
  title: string,
  caseTypeId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const cleanApplyId = (typeof applyId === 'string' ? applyId : '').trim()
    if (!cleanApplyId) {
      return { ok: false, error: '缺少 apply_id，无法打开 EASY 提案页。' }
    }
    const topRec = (window.top ?? window) as unknown as Record<string, unknown>
    const curRec = window as unknown as Record<string, unknown>
    const win = typeof topRec.AddBusinessTab === 'function' ? topRec : curRec
    if (typeof win.AddBusinessTab !== 'function') {
      return { ok: false, error: '当前 EASY 页面不是主工作台框架，无法打开内部提案标签页。' }
    }

    let resolvedTypeId = caseTypeId.trim()
    if (!resolvedTypeId) {
      try {
        const resp = await fetch('/AjaxServers/CaseInfo.ashx', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: new URLSearchParams({ Call: 'IPGetBasicData' }).toString(),
        })
        if (resp.ok) {
          const json = (await resp.json()) as Record<string, unknown>
          const rawTypes = Array.isArray(json.CaseType)
            ? json.CaseType
            : Array.isArray(json.caseType)
              ? json.caseType
              : []
          const hit = rawTypes.find((item): item is Record<string, unknown> => {
            if (!item || typeof item !== 'object') return false
            const rec = item as Record<string, unknown>
            return rec.case_type_code === 'P' || rec.code === 'P' || rec.case_type === '专利' || rec.name === '专利'
          })
          const idVal = hit?.case_type_id ?? hit?.id ?? hit?.value
          if (typeof idVal === 'string' && idVal.trim()) {
            resolvedTypeId = idVal.trim()
          }
        }
      } catch {
        // Fallback to standard Patent case_type_id below
      }
    }
    if (!resolvedTypeId) {
      resolvedTypeId = '31D1A147-2931-43B5-94AE-B72B1525BA8A'
    }

    const url = `Forms/Patent/ApplyPatent.aspx?objid=${encodeURIComponent(cleanApplyId)}&type_id=${encodeURIComponent(resolvedTypeId)}`
    const tabTitle = title.trim() ? `提案详情 · ${title.trim()}` : '专利提案详情'
    ;(win.AddBusinessTab as (id: string, tabTitle: string, targetUrl: string) => void)(
      `apply_${cleanApplyId}`,
      tabTitle,
      url
    )
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '打开 EASY 提案页失败。' }
  }
}

/**
 * Injected into EASY tab MAIN world to open an existing patent case inside `AddBusinessTab`.
 * Must stay completely self-contained.
 */
export async function runGeelyEasyOpenCaseTabPageWorld(params: {
  caseId: string
  caseVolume?: string
  caseNumber?: string
  patentTitle?: string
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v).trim() : ''

  try {
    const topRec = (window.top ?? window) as unknown as Record<string, unknown>
    const curRec = window as unknown as Record<string, unknown>
    const win = typeof topRec.AddBusinessTab === 'function' ? topRec : curRec
    if (typeof win.AddBusinessTab !== 'function') {
      return { ok: false, error: '当前 EASY 页面不是主工作台框架，无法打开内部案件标签页。' }
    }

    const caseId = asText(params.caseId)
    if (!caseId) {
      return { ok: false, error: '缺少 case_id，无法打开 EASY 案件页。' }
    }

    let caseTypeId = ''
    try {
      const basicResp = await fetch('/AjaxServers/CaseInfo.ashx', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams({ Call: 'IPGetBasicData' }).toString(),
      })
      if (basicResp.ok) {
        const basic = asRec(await basicResp.json())
        const types = asArr(basic.CaseType || basic.caseType || basic.case_type)
        const patent = types.find(t => asText(t.text || t.name || t.case_type_name).includes('专利'))
        caseTypeId = asText(patent?.id || patent?.value || patent?.case_type_id)
      }
    } catch {
      // fallback below
    }
    if (!caseTypeId) caseTypeId = '31D1A147-2931-43B5-94AE-B72B1525BA8A'

    const userModel = asRec(topRec._UserModel || curRec._UserModel)
    const roleCode = asText(userModel.RoleCode).toUpperCase()
    const isIcOrAdmin = roleCode.includes('IC') || roleCode.includes('ADMIN')
    const caseTypeUrlMap = asRec(topRec.CaseTypeURL || curRec.CaseTypeURL)
    const typeEntry = asRec(caseTypeUrlMap[caseTypeId])

    const displayLabel = asText(params.caseVolume) || asText(params.caseNumber) || asText(params.patentTitle).slice(0, 20) || caseId
    let tabId = ''
    let tabTitle = ''
    let url = ''
    if (isIcOrAdmin) {
      const icPage = asText(typeEntry.ICURL) || 'CaseInfo.aspx'
      tabId = `IC${caseId}`
      tabTitle = `案件-${displayLabel}`
      url = `Forms/Patent/${icPage}?Type=IC&objid=${encodeURIComponent(caseId)}&caseType_id=${encodeURIComponent(caseTypeId)}`
    } else {
      const ipPage = asText(typeEntry.IPURL) || 'IPPatent.aspx'
      tabId = `IP${caseId}`
      tabTitle = `${asText(typeEntry.Default) || '专利'}-${displayLabel}`
      url = `Forms/Patent/${ipPage}?Type=IP&objid=${encodeURIComponent(caseId)}&proc_id=&caseType_id=${encodeURIComponent(caseTypeId)}`
    }

    ;(win.AddBusinessTab as (id: string, tabTitle: string, targetUrl: string) => void)(tabId, tabTitle, url)
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '打开 EASY 案件页失败。' }
  }
}

/**
 * Stage A (read-only): preflight dictionaries, GUID, customer, agent, and live TOCTOU duplicate check.
 * Must stay completely self-contained (zero module-scope closures).
 */
export async function runGeelyEasyPreflightPageWorld(
  payload: GeelyProposalSubmitPayload,
  needUploadFile: boolean,
  duplicateSearchParams: Record<string, string>,
  overrideApplyId?: string,
  caseSearchParams?: Record<string, string>,
): Promise<GeelyEasyPreflightResult> {
  const REQUEST_TIMEOUT_MS = 25_000
  const RETRY_DELAYS_MS = [600, 1500]
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''

  const postReadForm = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, REQUEST_TIMEOUT_MS)
      try {
        const resp = await fetch(`/AjaxServers/${ashx}`, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: new URLSearchParams(params).toString(),
          signal: controller.signal,
        })
        const text = await resp.text()
        if (!resp.ok) {
          const httpErr = new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) HTTP ${resp.status}`)
          if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
            throw Object.assign(httpErr, { nonRetryable: true })
          }
          throw httpErr
        }
        let json: Record<string, unknown>
        try {
          json = asRec(JSON.parse(text))
        } catch {
          throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
        }
        const client = asRec(json.ClientInfo)
        if (client.IsLogin === false) {
          throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
        }
        const message = asText(client.Message).trim()
        if (client.Status === false && /系统繁忙|稍后重试|请稍候|busy/i.test(message)) {
          throw new Error(`EASY 接口 ${params.Call ?? ''}：${message}`)
        }
        return json
      } catch (err) {
        lastErr = timedOut ? new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) 请求超时`) : err
        const nonRetryable = Boolean(err && typeof err === 'object' && 'nonRetryable' in err)
        if (nonRetryable || attempt >= RETRY_DELAYS_MS.length) {
          throw lastErr
        }
      } finally {
        clearTimeout(timer)
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
    }
    throw lastErr instanceof Error ? lastErr : new Error('EASY 预检请求失败')
  }

  const duplicateCount = (reply: Record<string, unknown>, fromCaseSearch: boolean): number | undefined => {
    const rawTotal = asText(reply.TableRowsCount ?? reply.total ?? reply.Total ?? reply.TotalCount ?? reply.totalCount).trim()
    const total = Number(rawTotal)
    const client = asRec(reply.ClientInfo)
    const rawRows = Object.hasOwn(reply, 'rows') ? reply.rows : reply.TableRows
    const rows = asArr(rawRows)
    if (!/^\d+$/.test(rawTotal) || !Number.isSafeInteger(total) || client.Status === false) return undefined
    if (fromCaseSearch && (client.IsLogin !== true || client.Status !== true ||
      !(reply.TableRows === null || Array.isArray(reply.TableRows)))) return undefined
    const observedCount = Math.max(total, rows.length)
    if (observedCount === 0) {
      const emptyRows = rawRows === null || (Array.isArray(rawRows) && rawRows.length === 0)
      const successEnvelope = client.IsLogin === true && client.Status === true && typeof client.Result === 'boolean'
      return emptyRows && successEnvelope && !asText(client.Message).trim() ? 0 : undefined
    }
    return client.Result === false || (fromCaseSearch && client.Result !== true) ? undefined : observedCount
  }

  const queryActiveProposal = async (): Promise<{ ok: true; hit?: GeelyActiveProposalHit } | { ok: false; error: string }> => {
    const normTitle = (s: string): string => s.trim().replace(/\s+/g, '').toLowerCase()
    const AP_COLSEL = ';undefined;undefined;apply_name;tapp_no;tcase_volume;ctrl_proc;case_type_zh_cn;apply_type;business_type;customer_name;cn_name;create_time;node_name_zh_cn;update_time;now_remark;urgency_name;'
    const cleanCase = payload.caseNumber.trim().toUpperCase()
    const cleanTitle = payload.patentName.trim()
    const targetNorm = normTitle(cleanTitle)
    if (!cleanCase || !targetNorm) return { ok: true }

    const sources: Array<{
      ashx: string
      call: string
      extra: Record<string, string>
      stage: GeelyActiveProposalStage
      optionalPermission?: boolean
    }> = [
      { ashx: 'PatentAction.ashx', call: 'ApplyDraftList', extra: { colsel: '', log_pagename: 'ApplyDraft.aspx' }, stage: 'draft' },
      { ashx: 'Common.ashx', call: 'GetProcessByTypeAP', extra: { colsel: AP_COLSEL, log_pagename: 'ProcessNew.aspx' }, stage: 'in_review' },
      { ashx: 'Common.ashx', call: 'GetProcessByType_AP', extra: { flow_type: 'AP', search: '1', colsel: '', log_pagename: 'CaseFlow.aspx' }, stage: 'in_review', optionalPermission: true },
    ]
    const sourceResults = await Promise.all(
      sources.map(async src => {
        const res = await postReadForm(src.ashx, {
          Call: src.call,
          pageIndex: '1',
          pageSize: '50',
          searchKey: cleanTitle,
          _t: String(Date.now()),
          ...src.extra,
        })
        const ci = asRec(res.ClientInfo)
        const ciMessage = asText(ci.Message).trim()
        if (ci.Status === false) {
          if (src.optionalPermission && /无权|权限/.test(ciMessage)) {
            return { ok: true as const, src, rows: [] as Record<string, unknown>[] }
          }
          return { ok: false as const, error: `EASY 在途提案查重失败（${src.call}）：${ciMessage || '服务端返回异常'}` }
        }
        return { ok: true as const, src, rows: asArr(res.TableRows) }
      })
    )
    const failedSrc = sourceResults.find(r => !r.ok)
    if (failedSrc && !failedSrc.ok) return { ok: false, error: failedSrc.error }

    const candidates = new Map<string, { applyId: string; stage: GeelyActiveProposalStage; stageLabel: string; caseVolume: string; patentName: string }>()
    for (const res of sourceResults) {
      if (!res.ok) continue
      const { src, rows } = res
      for (const row of rows) {
        const applyId = asText(row.apply_id || row.obj_id || row.objid).trim()
        if (!applyId) continue
        const applyName = asText(row.apply_name || row.case_name).trim()
        if (normTitle(applyName) !== targetNorm) continue
        const customerName = asText(row.customer_name).trim()
        if (customerName && !customerName.includes('吉利')) continue
        const nodeName = asText(row.node_name_zh_cn).trim()
        const stageLabel = src.stage === 'draft' ? '草稿箱' : `提案流程·${nodeName || '审核中'}`
        const caseVolume = asText(row.tcase_volume || row.case_volume).trim()
        const key = applyId.toLowerCase()
        const prev = candidates.get(key)
        if (!prev || (prev.stage === 'draft' && src.stage === 'in_review')) {
          candidates.set(key, { applyId, stage: src.stage, stageLabel, caseVolume: caseVolume || prev?.caseVolume || '', patentName: applyName })
        }
      }
    }

    const candList = Array.from(candidates.values())
    const inspectResults = await Promise.all(
      candList.map(async cand => {
        const caseRes = await postReadForm('PatentAction.ashx', { Call: 'GetCaseList', id: cand.applyId, apply_id: cand.applyId })
        const ci = asRec(caseRes.ClientInfo)
        if (ci.Status === false) {
          return { ok: false as const, error: `EASY 在途提案查重失败（GetCaseList ${cand.applyId}）：${asText(ci.Message).trim() || '服务端返回异常'}` }
        }
        const subRows = asArr(caseRes.TableRows)
        const exactSub = subRows.find(r => asText(r.customer_volume).trim().toUpperCase() === cleanCase)
        if (exactSub) {
          const hitVolume = asText(exactSub.case_volume).trim() || cand.caseVolume || undefined
          return {
            ok: true as const,
            hit: {
              caseNumber: cleanCase,
              applyId: cand.applyId,
              stage: cand.stage,
              stageLabel: cand.stageLabel,
              ...(hitVolume ? { caseVolume: hitVolume } : {}),
              patentName: cand.patentName,
              matchedBy: 'customer_volume' as const,
            },
          }
        }
        const hasAnyCustomerVolume = subRows.some(r => asText(r.customer_volume).trim().length > 0)
        if (!hasAnyCustomerVolume && subRows.length === 0) {
          return {
            ok: true as const,
            hit: {
              caseNumber: cleanCase,
              applyId: cand.applyId,
              stage: cand.stage,
              stageLabel: cand.stageLabel,
              ...(cand.caseVolume ? { caseVolume: cand.caseVolume } : {}),
              patentName: cand.patentName,
              matchedBy: 'title_without_subcase' as const,
            },
          }
        }
        return { ok: true as const, hit: undefined }
      })
    )
    const failedInspect = inspectResults.find(r => !r.ok)
    if (failedInspect && !failedInspect.ok) return { ok: false, error: failedInspect.error }
    const exactHit = inspectResults.find(r => r.ok && r.hit?.matchedBy === 'customer_volume')
    if (exactHit && exactHit.ok && exactHit.hit) return { ok: true, hit: exactHit.hit }
    const fallbackHit = inspectResults.find(r => r.ok && r.hit?.matchedBy === 'title_without_subcase')
    return { ok: true, hit: fallbackHit && fallbackHit.ok ? fallbackHit.hit : undefined }
  }

  const queryDuplicate = async (caseTypeId: string): Promise<{ ok: true; count: number; activeHit?: GeelyActiveProposalHit } | { ok: false; error: string }> => {
    const activePromise = queryActiveProposal().catch((err): { ok: false; error: string } => ({
      ok: false,
      error: `EASY 在途提案查重失败：${err instanceof Error ? err.message : '查询异常'}`,
    }))
    let primaryError = '文件查询未返回有效查重结果'
    let formalCount: number | undefined
    try {
      const result = await postReadForm('CaseInfo.ashx', {
        ...duplicateSearchParams,
        case_type: caseTypeId,
        case_volume_customer: payload.caseNumber,
      })
      const count = duplicateCount(result, false)
      if (count !== undefined) formalCount = count
      else {
        const client = asRec(result.ClientInfo)
        const message = asText(client.Message).trim()
        if (message && (client.Status === false || client.Result === false)) return { ok: false, error: `EASY 文件查重失败：${message}` }
      }
    } catch (error) {
      primaryError = error instanceof Error ? error.message : primaryError
      if (error && typeof error === 'object' && 'nonRetryable' in error) return { ok: false, error: primaryError }
    }

    if (formalCount === undefined) {
      if (!caseSearchParams?.Element) return { ok: false, error: `EASY 建案查重失败：${primaryError}。` }
      try {
        const result = await postReadForm('CaseInfo.ashx', {
          ...caseSearchParams,
          Element: caseSearchParams.Element.replace(/(&lt;case_type&gt;)[^&]*(&lt;\/case_type&gt;)/,
            (_match, start: string, end: string) => `${start}${caseTypeId}${end}`),
        })
        const count = duplicateCount(result, true)
        if (count !== undefined) formalCount = count
        else {
          const reason = asText(asRec(result.ClientInfo).Message).trim() || '回执不完整'
          return { ok: false, error: `EASY 建案查重失败：${primaryError}；案件查询：${reason}。` }
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : '查询异常'
        return { ok: false, error: `EASY 建案查重失败：${primaryError}；案件查询：${reason}。` }
      }
    }

    if (formalCount > 0) return { ok: true, count: formalCount }
    const active = await activePromise
    if (!active.ok) return { ok: false, error: active.error }
    if (active.hit) return { ok: true, count: 1, activeHit: active.hit }
    return { ok: true, count: 0 }
  }

  try {
    const cleanOverride = typeof overrideApplyId === 'string' ? overrideApplyId.trim() : ''
    const [guidRes, basicRes, userRes] = await Promise.all([
      cleanOverride ? Promise.resolve<Record<string, unknown>>({ NEWGUID: cleanOverride }) : postReadForm('PatentAction.ashx', { Call: 'GetGUID' }),
      postReadForm('CaseInfo.ashx', { Call: 'IPGetBasicData' }),
      postReadForm('Common.ashx', { Call: 'GetUserInfo' }),
    ])

    const applyId = cleanOverride || asText(guidRes.NEWGUID).trim()
    if (!applyId) return { ok: false, error: '获取提案 GUID 失败（GetGUID 未返回 NEWGUID）。' }

    const caseTypes = asArr(basicRes.CaseType ?? basicRes.caseType)
    const patentCaseType =
      caseTypes.find(c => asText(c.case_type_code ?? c.code).trim() === 'P') ??
      caseTypes.find(c => asText(c.case_type ?? c.text_zh_cn ?? c.name).trim() === '专利')
    const patentCaseTypeId = asText(patentCaseType?.case_type_id ?? patentCaseType?.id ?? patentCaseType?.value).trim()
    if (!patentCaseTypeId) {
      return { ok: false, error: '当前 EASY 系统基础字典中未找到案件类型「专利」。' }
    }

    const [custRes, initRes, bussRes, fileTypeRes, duplicate] = await Promise.all([
      postReadForm('PatentAction.ashx', {
        Call: 'LoadCustomer',
        Key: '浙江吉利控股集团',
        case_type_id: patentCaseTypeId,
      }),
      postReadForm('PatentAction.ashx', { Call: 'Initalization', case_type_id: patentCaseTypeId }),
      postReadForm('Common.ashx', { Call: 'LoadBusinessType', Key: '', Case_type: patentCaseTypeId }),
      needUploadFile
        ? postReadForm('Common.ashx', {
            Call: 'LoadFileTypeByCaseType',
            official: '1',
            case_type: patentCaseTypeId,
            file_type: '',
          })
        : Promise.resolve<Record<string, unknown>>({}),
      cleanOverride ? null : queryDuplicate(patentCaseTypeId),
    ])

    if (duplicate && !duplicate.ok) return { ...duplicate, failedStep: '建案前客户文号查重' }
    if (duplicate && duplicate.count > 0) {
      return {
        ok: true,
        alreadyExists: true,
        existingCount: duplicate.count,
        ...(duplicate.activeHit ? { activeHit: duplicate.activeHit } : {}),
      }
    }

    const customers = asArr(custRes.customer)
    const geelyCustomer =
      customers.find(c => asText(c.name ?? c.cn_name).includes('浙江吉利控股集团')) ?? customers[0]
    const customerId = asText(geelyCustomer?.id).trim()
    if (!customerId) return { ok: false, error: '未在当前 EASY 系统查询到客户「浙江吉利控股集团」。' }

    const bussList = asArr(bussRes.businesstype)
    const cpBuss = bussList.find(b => b.code === 'CP' || b.name === '普通新申请') ?? bussList[0]
    const businessTypeId = asText(cpBuss?.id ?? cpBuss?.value).trim()
    if (!businessTypeId) return { ok: false, error: '当前 EASY 系统未返回业务类型列表。' }

    const applyTypes = [...asArr(basicRes.ApplyType), ...asArr(initRes.ApplyType)].filter(
      a => !a.case_type_id || asText(a.case_type_id) === patentCaseTypeId
    )
    let resolvedApplyTypeId = payload.applyTypeId.trim()
    if (!resolvedApplyTypeId) {
      const targetPatentType = payload.patentType.trim() || '发明'
      const matchedApply =
        applyTypes.find(a => asText(a.apply_type ?? a.text_zh_cn ?? a.name).trim() === targetPatentType) ??
        applyTypes.find(a => asText(a.apply_type ?? a.text_zh_cn ?? a.name).trim() === '发明') ??
        applyTypes[0]
      resolvedApplyTypeId = asText(matchedApply?.apply_type_id ?? matchedApply?.id ?? matchedApply?.value).trim()
    }
    if (!resolvedApplyTypeId) {
      return { ok: false, error: `当前 EASY 系统未找到申请类型「${payload.patentType || '发明'}」。` }
    }

    const rawCtrlProcs = [...asArr(initRes.CtrlProc), ...asArr(basicRes.CtrlProc)]
    const ctrlProcs = rawCtrlProcs.filter(
      p => !p.case_type_id || asText(p.case_type_id) === patentCaseTypeId
    )
    const matchedProc = payload.procMode.allocate
      ? ctrlProcs.find(
          p => asText(p.ctrl_proc ?? p.text_zh_cn ?? p.name).trim() === payload.procMode.procName
        )
      : ctrlProcs.find(p => asText(p.ctrl_proc ?? p.text_zh_cn ?? p.name).trim() === '新申请') ?? ctrlProcs[0]

    const ctrlProcId = asText(matchedProc?.ctrl_proc_id ?? matchedProc?.id ?? matchedProc?.value).trim()
    if (payload.procMode.allocate && !ctrlProcId) {
      return { ok: false, error: `当前 EASY 系统未找到处理事项「${payload.procMode.procName}」。` }
    }

    let jdsFileTypeId = ''
    if (needUploadFile) {
      const types = asArr(fileTypeRes.FileType ?? fileTypeRes.Types ?? fileTypeRes.TableRows)
      const jds =
        types.find(
          t =>
            t.name === '技术交底书' ||
            t.default_name === '技术交底书' ||
            t.text_zh_cn === '技术交底书'
        ) ??
        types.find(t =>
          asText(t.name ?? t.default_name ?? t.text_zh_cn).includes('技术交底书')
        )
      jdsFileTypeId = asText(jds?.id ?? jds?.value).trim()
      if (!jdsFileTypeId) {
        return { ok: false, error: '当前 EASY 系统未找到文件类型「技术交底书」。' }
      }
    }

    const userList = asArr(userRes.UserList)
    const agentQuery = payload.resolvedAgent.trim()
    let agentId = ''
    let agentDeptId = ''
    if (agentQuery) {
      const agentUser =
        userList.find(u => asText(u.name).trim() === agentQuery) ??
        userList.find(u => asText(u.name).includes(agentQuery))
      if (agentUser?.id) {
        agentId = asText(agentUser.id).trim()
        agentDeptId = asText(agentUser.dept_id).trim()
      }
    }

    return {
      ok: true,
      alreadyExists: false,
      context: {
        applyId,
        patentCaseTypeId,
        customerId,
        businessTypeId,
        resolvedApplyTypeId,
        ctrlProcId,
        jdsFileTypeId,
        agentId,
        agentDeptId,
      },
    }
  } catch (error: unknown) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : '吉利建案预检发生异常。',
    }
  }
}

/**
 * Injected into an authenticated EASY tab MAIN world to execute Geely proposal creation.
 * Must stay completely self-contained (zero module-scope closures).
 */
export async function runGeelyEasyProposalPageWorld(
  payload: GeelyProposalSubmitPayload,
  uploadFile: GeelyUploadFilePayload | null,
  preflight?: GeelyEasyPreflightContext,
  existingState?: GeelyProposalServerState
): Promise<GeelyExecuteProposalReply> {
  const REQUEST_TIMEOUT_MS = 25_000
  const UPLOAD_TIMEOUT_MS = 60_000
  const RETRY_DELAYS_MS = [600, 1500, 3000]
  const BUSY_RETRY_DELAYS_MS = [800, 1800]
  const BUSY_MSG_RE = /系统繁忙|稍后重试|请稍候|busy/i
  const isBusyError = (err: unknown): boolean => Boolean(err && typeof err === 'object' && 'busy' in err)
  const steps: GeelyExecutionStep[] = []
  const multipleInventorNotices: GeelyMultipleInventorNotice[] = []
  const nowIso = () => new Date().toISOString()
  let writeStarted = Boolean(existingState?.proposalExists)
  let applyId = existingState?.applyId || preflight?.applyId || ''
  let applyCaseId = existingState?.subcase?.applyCaseId || ''
  let caseVolume = existingState?.subcase?.caseVolume || ''
  let currentStep = '初始化提案与基础字典'

  const failReceipt = (error: string): GeelyExecuteProposalReply => ({
    ok: false,
    error,
    receipt: {
      caseNumber: payload.caseNumber,
      status: writeStarted ? 'pending_verification' : 'failed',
      steps,
      finishedAt: nowIso(),
      error,
      applyId: applyId || undefined,
      applyCaseId: applyCaseId || undefined,
      caseVolume: caseVolume || undefined,
      writeStarted,
      retryable: !writeStarted,
      failedStep: currentStep,
      multipleInventorNotices: multipleInventorNotices.length ? multipleInventorNotices : undefined,
    },
  })

  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}

  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []

  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''

  const sendFormOnce = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, REQUEST_TIMEOUT_MS)
    try {
      const resp = await fetch(`/AjaxServers/${ashx}`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams(params).toString(),
        signal: controller.signal,
      })
      const text = await resp.text()
      if (!resp.ok) {
        const httpErr = new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) HTTP ${resp.status}`)
        throw resp.status >= 500 || resp.status === 408 || resp.status === 429
          ? Object.assign(httpErr, { transient: true })
          : Object.assign(httpErr, { nonRetryable: true })
      }
      let json: Record<string, unknown>
      try {
        json = asRec(JSON.parse(text))
      } catch {
        throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
      }
      const ci = asRec(json.ClientInfo)
      if (ci.IsLogin === false) {
        throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
      }
      const ciMessage = asText(ci.Message).trim()
      if (ci.Status === false && BUSY_MSG_RE.test(ciMessage)) {
        throw Object.assign(new Error(`EASY 接口 ${params.Call ?? ''}：${ciMessage}`), { transient: true, busy: true })
      }
      return json
    } catch (err) {
      if (timedOut) {
        throw Object.assign(new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) 请求超时`), { transient: true })
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  const postReadForm = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await sendFormOnce(ashx, params)
      } catch (err) {
        lastErr = err
        const nonRetryable = Boolean(err && typeof err === 'object' && 'nonRetryable' in err)
        if (nonRetryable || attempt >= RETRY_DELAYS_MS.length) throw err
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('EASY 只读接口请求失败')
  }

  const postWriteForm = (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> =>
    sendFormOnce(ashx, params)

  const assertResult = (data: Record<string, unknown>, label: string): void => {
    const ci = asRec(data.ClientInfo)
    if (ci.Result === false || ci.Status === false) {
      const msg = typeof ci.Message === 'string' && ci.Message.trim() ? ci.Message.trim() : '服务端返回失败'
      const err = new Error(`${label}失败：${msg}`)
      if (ci.Status === false && BUSY_MSG_RE.test(msg)) {
        throw Object.assign(err, { transient: true, busy: true })
      }
      throw err
    }
  }

  const assertWrite = (data: Record<string, unknown>, label: string): void => {
    assertResult(data, label)
    const ci = asRec(data.ClientInfo)
    if (ci.Result !== true && ci.Status !== true) {
      throw new Error(`${label}未返回明确成功回执`)
    }
  }

  const assertReadable = (data: Record<string, unknown>, label: string): void => {
    if (asRec(data.ClientInfo).Status === false) assertResult(data, label)
  }

  const recoverWrite = async <T>(
    label: string,
    write: () => Promise<T | undefined>,
    verify: () => Promise<T | undefined>
  ): Promise<T> => {
    let failure: unknown = new Error(`${label}未返回明确成功回执`)
    for (let attempt = 0; attempt <= BUSY_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        const result = await write()
        if (result !== undefined) return result
        break
      } catch (error) {
        if (error && typeof error === 'object' && 'nonRetryable' in error) throw error
        failure = error
        if (!isBusyError(error)) break
        const verifiedBeforeRetry = await verify()
        if (verifiedBeforeRetry !== undefined) {
          steps.push({ name: `${label}回查`, ok: true, detail: '已确认原写入，自动继续' })
          return verifiedBeforeRetry
        }
        if (attempt >= BUSY_RETRY_DELAYS_MS.length) break
        await new Promise(resolve => setTimeout(resolve, BUSY_RETRY_DELAYS_MS[attempt]))
      }
    }
    for (const waitMs of [0, ...RETRY_DELAYS_MS]) {
      if (waitMs) await new Promise(resolve => setTimeout(resolve, waitMs))
      const verified = await verify()
      if (verified !== undefined) {
        steps.push({ name: `${label}回查`, ok: true, detail: '已确认原写入，自动继续' })
        return verified
      }
    }
    throw failure
  }

  const runWithBusyRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
    let lastErr: unknown
    for (let attempt = 0; attempt <= BUSY_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await fn()
      } catch (error) {
        lastErr = error
        if (!isBusyError(error) || attempt >= BUSY_RETRY_DELAYS_MS.length) throw error
        await new Promise(resolve => setTimeout(resolve, BUSY_RETRY_DELAYS_MS[attempt]))
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('EASY 请求失败')
  }

  const saveWithReadback = (
    ashx: string,
    params: Record<string, string>,
    label: string,
    verify: () => Promise<boolean>
  ): Promise<true> => recoverWrite(
    label,
    async (): Promise<true> => {
      assertWrite(await postWriteForm(ashx, params), label)
      return true
    },
    async () => (await verify()) ? true : undefined
  )

  const readProposalRows = async (
    call: string,
    params: Record<string, string> = {}
  ): Promise<Record<string, unknown>[]> => {
    const result = await postReadForm('PatentAction.ashx', { Call: call, id: applyId, apply_id: applyId, ...params })
    assertReadable(result, '提案状态回查')
    return asArr(result.TableRows ?? result.rows)
  }

  const verifyBinding = async (call: string, idField: string, id: string): Promise<boolean> =>
    (await readProposalRows(call)).some(row => asText(row[idField]).trim() === id)

  const escXml = (val: string): string =>
    val
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')

  const buildElementXml = (
    table: string,
    keyCol: string,
    keyVal: string,
    fields: Record<string, string>
  ): string => {
    let inner = `&lt;${keyCol}&gt;${escXml(keyVal)}&lt;/${keyCol}&gt;`
    for (const [k, v] of Object.entries(fields)) {
      inner += `&lt;${k}&gt;${escXml(v)}&lt;/${k}&gt;`
    }
    return `&lt;${table}&gt;${inner}&lt;/${table}&gt;`
  }

  const verifyMainProposal = async (): Promise<boolean> => {
    const current = await postReadForm('PatentAction.ashx', {
      Call: 'GetPatentData',
      TableList: 'a_apply_info;',
      KeyColumn: 'apply_id',
      Element: buildElementXml('a_apply_info', 'apply_id', applyId, { apply_name: '', customer_id: '' }),
    })
    assertReadable(current, '主提案回查')
    return asArr(current.a_apply_info).some(row =>
      asText(row.apply_id).trim() === applyId && asText(row.apply_name).trim() === payload.patentName.trim()
    )
  }

  try {
    let patentCaseTypeId = preflight?.patentCaseTypeId ?? ''
    let customerId = preflight?.customerId ?? ''
    let businessTypeId = preflight?.businessTypeId ?? ''
    let resolvedApplyTypeId = preflight?.resolvedApplyTypeId ?? ''
    let ctrlProcId = preflight?.ctrlProcId ?? ''
    let jdsFileTypeId = preflight?.jdsFileTypeId ?? ''
    let resolvedAgentId = preflight?.agentId ?? ''
    let resolvedAgentDeptId = preflight?.agentDeptId ?? ''

    if (!preflight) {
      // 1a. Fetch basic dictionary + GUID + user list dynamically from logged-in EASY
      const [guidRes, basicRes, userRes] = await Promise.all([
        postReadForm('PatentAction.ashx', { Call: 'GetGUID' }),
        postReadForm('CaseInfo.ashx', { Call: 'IPGetBasicData' }),
        postReadForm('Common.ashx', { Call: 'GetUserInfo' }),
      ])

      applyId = asText(guidRes.NEWGUID).trim()
      if (!applyId) {
        steps.push({ name: currentStep, ok: false, detail: 'GetGUID 未返回 NEWGUID' })
        return failReceipt('获取提案 GUID 失败（GetGUID 未返回 NEWGUID）。')
      }

      const caseTypes = asArr(basicRes.CaseType ?? basicRes.caseType)
      const patentCaseType =
        caseTypes.find(c => asText(c.case_type_code ?? c.code).trim() === 'P') ??
        caseTypes.find(c => asText(c.case_type ?? c.text_zh_cn ?? c.name).trim() === '专利')
      patentCaseTypeId = asText(patentCaseType?.case_type_id ?? patentCaseType?.id ?? patentCaseType?.value).trim()
      if (!patentCaseTypeId) {
        steps.push({ name: currentStep, ok: false, detail: '未找到案件类型「专利」' })
        return failReceipt('当前 EASY 系统基础字典中未找到案件类型「专利」。')
      }

      // 1b. Fetch case-type-scoped customer, init data, business type, and file types
      const [custRes, initRes, bussRes, fileTypeRes] = await Promise.all([
        postReadForm('PatentAction.ashx', {
          Call: 'LoadCustomer',
          Key: '浙江吉利控股集团',
          case_type_id: patentCaseTypeId,
        }),
        postReadForm('PatentAction.ashx', { Call: 'Initalization', case_type_id: patentCaseTypeId }),
        postReadForm('Common.ashx', { Call: 'LoadBusinessType', Key: '', Case_type: patentCaseTypeId }),
        uploadFile
          ? postReadForm('Common.ashx', {
              Call: 'LoadFileTypeByCaseType',
              official: '1',
              case_type: patentCaseTypeId,
              file_type: '',
            })
          : Promise.resolve<Record<string, unknown>>({}),
      ])

      const customers = asArr(custRes.customer)
      const geelyCustomer =
        customers.find(c => asText(c.name ?? c.cn_name).includes('浙江吉利控股集团')) ?? customers[0]
      customerId = asText(geelyCustomer?.id).trim()
      if (!customerId) {
        steps.push({ name: currentStep, ok: false, detail: '未查询到客户「浙江吉利控股集团」' })
        return failReceipt('未在当前 EASY 系统查询到客户「浙江吉利控股集团」。')
      }

      const bussList = asArr(bussRes.businesstype)
      const cpBuss = bussList.find(b => b.code === 'CP' || b.name === '普通新申请') ?? bussList[0]
      businessTypeId = asText(cpBuss?.id ?? cpBuss?.value).trim()
      if (!businessTypeId) {
        steps.push({ name: currentStep, ok: false, detail: '未返回业务类型列表' })
        return failReceipt('当前 EASY 系统未返回业务类型列表。')
      }

      const applyTypes = [...asArr(basicRes.ApplyType), ...asArr(initRes.ApplyType)].filter(
        a => !a.case_type_id || asText(a.case_type_id) === patentCaseTypeId
      )
      resolvedApplyTypeId = payload.applyTypeId.trim()
      if (!resolvedApplyTypeId) {
        const targetPatentType = payload.patentType.trim() || '发明'
        const matchedApply =
          applyTypes.find(a => asText(a.apply_type ?? a.text_zh_cn ?? a.name).trim() === targetPatentType) ??
          applyTypes.find(a => asText(a.apply_type ?? a.text_zh_cn ?? a.name).trim() === '发明') ??
          applyTypes[0]
        resolvedApplyTypeId = asText(matchedApply?.apply_type_id ?? matchedApply?.id ?? matchedApply?.value).trim()
      }
      if (!resolvedApplyTypeId) {
        steps.push({ name: currentStep, ok: false, detail: `未找到申请类型「${payload.patentType || '发明'}」` })
        return failReceipt(`当前 EASY 系统未找到申请类型「${payload.patentType || '发明'}」。`)
      }

      const rawCtrlProcs = [...asArr(initRes.CtrlProc), ...asArr(basicRes.CtrlProc)]
      const ctrlProcs = rawCtrlProcs.filter(
        p => !p.case_type_id || asText(p.case_type_id) === patentCaseTypeId
      )
      const matchedProc = payload.procMode.allocate
        ? ctrlProcs.find(
            p => asText(p.ctrl_proc ?? p.text_zh_cn ?? p.name).trim() === payload.procMode.procName
          )
        : ctrlProcs.find(p => asText(p.ctrl_proc ?? p.text_zh_cn ?? p.name).trim() === '新申请') ?? ctrlProcs[0]

      ctrlProcId = asText(matchedProc?.ctrl_proc_id ?? matchedProc?.id ?? matchedProc?.value).trim()
      if (payload.procMode.allocate && !ctrlProcId) {
        steps.push({ name: currentStep, ok: false, detail: `未找到处理事项「${payload.procMode.procName}」` })
        return failReceipt(`当前 EASY 系统未找到处理事项「${payload.procMode.procName}」。`)
      }

      if (uploadFile) {
        const types = asArr(fileTypeRes.FileType ?? fileTypeRes.Types ?? fileTypeRes.TableRows)
        const jds =
          types.find(
            t =>
              t.name === '技术交底书' ||
              t.default_name === '技术交底书' ||
              t.text_zh_cn === '技术交底书'
          ) ??
          types.find(t =>
            asText(t.name ?? t.default_name ?? t.text_zh_cn).includes('技术交底书')
          )
        jdsFileTypeId = asText(jds?.id ?? jds?.value).trim()
        if (!jdsFileTypeId) {
          steps.push({ name: currentStep, ok: false, detail: '未找到文件类型「技术交底书」' })
          return failReceipt('当前 EASY 系统未找到文件类型「技术交底书」。')
        }
      }

      const userList = asArr(userRes.UserList)
      const agentQuery = payload.resolvedAgent.trim()
      if (agentQuery) {
        const agentUser =
          userList.find(u => asText(u.name).trim() === agentQuery) ??
          userList.find(u => asText(u.name).includes(agentQuery))
        if (agentUser?.id) {
          resolvedAgentId = asText(agentUser.id).trim()
          resolvedAgentDeptId = asText(agentUser.dept_id).trim()
        }
      }
    }

    steps.push({ name: '初始化提案与基础字典', ok: true, detail: applyId })

    // 2. Create main proposal (SaveApplyInfo, isNew = 'true')
    currentStep = '创建提案主表'
    writeStarted = true
    if (existingState?.proposalExists) {
      steps.push({ name: '创建提案主表', ok: true, detail: `${payload.patentName} (已存在，跳过重复创建)` })
    } else {
      const element = buildElementXml('a_apply_info', 'apply_id', applyId, {
        case_type_id: patentCaseTypeId,
        apply_name: payload.patentName,
        customer_id: customerId,
        exist_technical_submission: 'true',
      })
      await saveWithReadback('PatentAction.ashx', {
        Call: 'SaveApplyInfo',
        KeyColumn: 'apply_id',
        case_type_id: patentCaseTypeId,
        isNew: 'true',
        Element: element,
      }, '创建提案主表', verifyMainProposal)
      steps.push({ name: '创建提案主表', ok: true, detail: payload.patentName })
    }

    // 3. Bind or create contacts (IPR经办人 & 技术联系人)
    let cachedContactTypes: Record<string, unknown>[] | null = null
    const resolveContactTypeId = async (label: 'IPR经办人' | '技术联系人'): Promise<string> => {
      if (!cachedContactTypes) {
        const initContactRes = await postReadForm('Customer.ashx', { Call: 'ContactInit' })
        cachedContactTypes = asArr(initContactRes.contacttype ?? initContactRes.ContactType)
      }
      const hit =
        cachedContactTypes.find(t => asText(t.text_zh_cn ?? t.name).trim() === label) ??
        cachedContactTypes.find(t => asText(t.text_zh_cn ?? t.name).includes(label))
      return asText(hit?.value ?? hit?.id).trim()
    }

    const isVerifiedEmptyTable = (data: Record<string, unknown>): boolean => {
      const ci = asRec(data.ClientInfo)
      const countText = asText(data.TableRowsCount ?? data.total ?? data.Total).trim()
      const zeroOrAbsent = !countText || countText === '0'
      return (
        data.TableRows === null &&
        zeroOrAbsent &&
        ci.IsLogin === true &&
        ci.Status === true &&
        !asText(ci.Message).trim()
      )
    }

    const normEntityVal = (v: unknown): string => {
      const s = asText(v).trim()
      if (!s || s === '/' || s === '-' || s === '—' || s === '无' || /^n\/a$/i.test(s)) return ''
      return s
    }
    const normPhone = (v: unknown): string => normEntityVal(v).replace(/[\s-]/g, '')
    const normEmail = (v: unknown): string => normEntityVal(v).toLowerCase()
    const normOrderNum = (v: unknown): number => {
      const s = asText(v).trim()
      if (!s) return Number.MAX_SAFE_INTEGER
      const n = Number(s)
      return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER
    }

    const resolveContactMatch = (
      rows: Record<string, unknown>[],
      contact: { name: string; phone: string; email: string },
      label: 'IPR经办人' | '技术联系人'
    ): { id: string; deduplicated: boolean; duplicateCount: number } => {
      const name = contact.name.trim()
      const exactRows = rows.filter(row => asText(row.contact_name).trim() === name)
      if (exactRows.length === 0) return { id: '', deduplicated: false, duplicateCount: 0 }

      const byId = new Map<string, Record<string, unknown>>()
      for (const row of exactRows) {
        const id = asText(row.contact_id).trim()
        if (!id) continue
        if (!byId.has(id)) byId.set(id, row)
      }
      if (byId.size === 0) {
        throw new Error(`联系人「${name}」缺少 ID，请先核对 EASY。`)
      }

      const matches = [...byId.entries()].map(([id, row]) => ({ id, row }))
      if (matches.length === 1) return { id: matches[0].id, deduplicated: false, duplicateCount: 1 }

      let pool = matches
      const targetPhone = normPhone(contact.phone)
      if (targetPhone) {
        const phoneHits = pool.filter(
          item => normPhone(item.row.mobile) === targetPhone || normPhone(item.row.tel) === targetPhone
        )
        if (phoneHits.length > 0) pool = phoneHits
      }

      const targetEmail = normEmail(contact.email)
      if (pool.length > 1 && targetEmail) {
        const emailHits = pool.filter(
          item => normEmail(item.row.email) === targetEmail || normEmail(item.row.personal_email) === targetEmail
        )
        if (emailHits.length > 0) pool = emailHits
      }

      if (pool.length > 1) {
        const typeHits = pool.filter(item => normEntityVal(item.row.contact_type) === label)
        if (typeHits.length > 0) pool = typeHits
      }

      if (pool.length > 1) {
        const isPopulated = (row: Record<string, unknown>): boolean =>
          Boolean(
            normPhone(row.mobile) ||
              normPhone(row.tel) ||
              normEmail(row.email) ||
              normEmail(row.personal_email) ||
              normEntityVal(row.contact_type)
          )
        const populated = pool.filter(item => isPopulated(item.row))
        if (populated.length > 0 && populated.length < pool.length) pool = populated
      }

      if (pool.length === 1) {
        return { id: pool[0].id, deduplicated: true, duplicateCount: matches.length }
      }

      const phones = new Set(pool.map(item => normPhone(item.row.mobile) || normPhone(item.row.tel)).filter(Boolean))
      const emails = new Set(
        pool.map(item => normEmail(item.row.email) || normEmail(item.row.personal_email)).filter(Boolean)
      )
      const types = new Set(pool.map(item => normEntityVal(item.row.contact_type)).filter(Boolean))

      const isClone = phones.size <= 1 && emails.size <= 1 && types.size <= 1 && (phones.size === 1 || emails.size === 1)
      const isSameEmailPhoneChange = emails.size === 1 && types.size <= 1
      if (!isClone && !isSameEmailPhoneChange) {
        throw new Error(`联系人「${name}」在 EASY 存在多条不完全一致的同名记录（${pool.length} 条），请先核对 EASY。`)
      }

      const completeness = (row: Record<string, unknown>): number => {
        let score = 0
        if (normEmail(row.email) || normEmail(row.personal_email)) score += 2
        if (normPhone(row.mobile) || normPhone(row.tel)) score += 2
        const cType = normEntityVal(row.contact_type)
        if (cType === label) score += 1
        else if (cType) score += 1
        return score
      }

      const sorted = [...pool].sort((a, b) => {
        const scoreDiff = completeness(b.row) - completeness(a.row)
        if (scoreDiff !== 0) return scoreDiff
        const seqDiff = normOrderNum(a.row.seq) - normOrderNum(b.row.seq)
        if (seqDiff !== 0) return seqDiff
        const snDiff = normOrderNum(a.row.sn) - normOrderNum(b.row.sn)
        if (snDiff !== 0) return snDiff
        return a.id.localeCompare(b.id)
      })
      return { id: sorted[0].id, deduplicated: true, duplicateCount: matches.length }
    }

    const bindOrCreateContact = async (
      contact: { name: string; phone: string; email: string },
      label: 'IPR经办人' | '技术联系人'
    ): Promise<string> => {
      const name = contact.name.trim()
      if (!name) return '未提供'

      let dedupInfo: { deduplicated: boolean; duplicateCount: number } = { deduplicated: false, duplicateCount: 0 }
      const searchContact = async (): Promise<string | undefined> => {
        const searchRes = await postReadForm('PatentAction.ashx', {
          Call: 'SearchContact',
          cust_id: customerId,
          SearchKey: name,
          PageIndex: '1',
          PageSize: '50',
        })
        assertReadable(searchRes, '查询联系人')
        if (!Array.isArray(searchRes.TableRows) && !isVerifiedEmptyTable(searchRes)) {
          throw new Error('查询联系人未返回可核验的列表。')
        }
        const rows = asArr(searchRes.TableRows)
        if (rows.length >= 50) throw new Error(`联系人「${name}」候选列表过长，无法确认唯一匹配。`)
        const match = resolveContactMatch(rows, contact, label)
        dedupInfo = { deduplicated: match.deduplicated, duplicateCount: match.duplicateCount }
        return match.id || undefined
      }
      let contactId = await searchContact()

      if (!contactId) {
        const contactTypeId = await resolveContactTypeId(label)
        contactId = await recoverWrite(`新建${label}`, async () => {
          const saveRes = await postWriteForm('Customer.ashx', {
            Call: 'SaveContactInfo',
            customer_id: customerId,
            contact_id: '',
            contact_name: name,
            mobile: contact.phone && contact.phone !== '/' ? contact.phone : '/',
            email: contact.email || '/',
            contact_type: contactTypeId,
            contact_address_cn: '/',
            is_enabled: '1',
            is_filecontact: '0',
            is_feecontact: '0',
          })
          assertResult(saveRes, `新建${label}(${name})`)
          return asText(saveRes.contact_id ?? saveRes.NEWGUID).trim() || undefined
        }, searchContact)
      }

      const idToBind = contactId
      await saveWithReadback('PatentAction.ashx', {
        Call: 'AddContact',
        contactid: idToBind,
        applyid: applyId,
      }, `绑定${label}(${name})`, () => verifyBinding('GetCaseContact', 'contact_id', idToBind))
      return dedupInfo.deduplicated
        ? `${name} (原站 ${dedupInfo.duplicateCount} 条同人记录已自动去重)`
        : name
    }

    currentStep = '绑定 IPR 经办人'
    const existingContacts = new Set((existingState?.contactNames ?? []).map(n => n.trim()).filter(Boolean))
    const engName = payload.engineer.name.trim()
    const engDetail =
      engName && existingContacts.has(engName)
        ? `${engName} (已绑定)`
        : await bindOrCreateContact(payload.engineer, 'IPR经办人')
    if (engName) existingContacts.add(engName)
    steps.push({ name: '绑定 IPR 经办人', ok: true, detail: engDetail })

    currentStep = '绑定技术联系人'
    const techName = payload.technical.name.trim()
    const techDetail =
      techName && existingContacts.has(techName)
        ? `${techName} (已绑定)`
        : await bindOrCreateContact(payload.technical, '技术联系人')
    steps.push({ name: '绑定技术联系人', ok: true, detail: techDetail })

    // 4. Bind or create inventors
    const cleanInventors = [...new Set(payload.inventorNames.map(n => n.trim()).filter(Boolean))]
    if (cleanInventors.length > 0) {
      currentStep = '绑定发明人'
      const normInvName = (v: unknown): string => asText(v).trim().replace(/\s+/g, ' ').toUpperCase()
      const hasChinese = (v: string): boolean => /[\u4e00-\u9fff]/.test(v)
      const isEnglishName = (v: string): boolean => /[A-Za-z]/.test(v) && !hasChinese(v)
      const bilingualTier = (row: Record<string, unknown>): number => {
        const cn = asText(row.inventor_name_cn).trim()
        const en = asText(row.inventor_name_en ?? row.name_en).trim()
        if (hasChinese(cn) && Boolean(en)) return 2
        if (hasChinese(cn)) return 1
        return 0
      }
      const existingInventors = new Set((existingState?.inventorNames ?? []).map(n => normInvName(n)).filter(Boolean))
      const missingInventors = cleanInventors.filter(invName => !existingInventors.has(normInvName(invName)))
      if (missingInventors.length === 0) {
        steps.push({ name: '绑定发明人', ok: true, detail: `${cleanInventors.join('、')} (已绑定)` })
      } else {
        const summarizeInventorRow = (row: Record<string, unknown>): string | undefined => {
          const parts: string[] = []
          const idNumber = asText(row.id_number).trim()
          const email = asText(row.email).trim()
          const mobile = asText(row.mobile).trim()
          const code = asText(row.code).trim()
          if (idNumber) parts.push(`证件:${idNumber}`)
          if (email) parts.push(`邮箱:${email}`)
          if (mobile) parts.push(`手机:${mobile}`)
          if (!parts.length && code) parts.push(`编号:${code}`)
          return parts.length ? parts.join(' / ') : undefined
        }

        const searchInventorExact = async (
          invName: string
        ): Promise<{
          id: string
          deduplicated: boolean
          ambiguous: boolean
          duplicateCount: number
          selectedNameCn?: string
          selectedSummary?: string
        } | undefined> => {
          const targetKey = normInvName(invName)
          const invIsEnglish = isEnglishName(invName)
          const byId = new Map<string, Record<string, unknown>>()
          for (let page = 1; page <= 5; page += 1) {
            const res = await postReadForm('PatentAction.ashx', {
              Call: 'SearchInevntor',
              cust_id: customerId,
              SearchKey: invName,
              PageIndex: String(page),
              PageSize: '50',
            })
            assertReadable(res, '查询发明人')
            if (!Array.isArray(res.TableRows) && !isVerifiedEmptyTable(res)) {
              throw new Error('查询发明人未返回可核验的列表。')
            }
            const rows = asArr(res.TableRows)
            for (const row of rows.filter(row =>
              normInvName(row.inventor_name_cn) === targetKey ||
              normInvName(row.inventor_name_en ?? row.name_en) === targetKey
            )) {
              const id = asText(row.inventor_id).trim()
              if (!id) throw new Error(`发明人「${invName}」缺少 ID，请先核对 EASY。`)
              if (!byId.has(id)) byId.set(id, row)
            }
            if (rows.length < 50) {
              const dedupRows = [...byId.entries()].map(([id, row], index) => ({ id, row, index }))
              if (dedupRows.length === 0) return undefined
              if (dedupRows.length === 1) {
                return {
                  id: dedupRows[0].id,
                  deduplicated: false,
                  ambiguous: false,
                  duplicateCount: 1,
                  selectedNameCn: asText(dedupRows[0].row.inventor_name_cn).trim() || undefined,
                }
              }
              const invCompleteness = (row: Record<string, unknown>): number => {
                let score = 0
                if (normEntityVal(row.id_number)) score += 8
                if (normEntityVal(row.code)) score += 4
                if (normEmail(row.email)) score += 2
                if (normPhone(row.mobile)) score += 1
                return score
              }
              const sorted = [...dedupRows].sort((a, b) => {
                const tierDiff = bilingualTier(b.row) - bilingualTier(a.row)
                if (tierDiff !== 0) return tierDiff
                const scoreDiff = invCompleteness(b.row) - invCompleteness(a.row)
                if (scoreDiff !== 0) return scoreDiff
                const snDiff = normOrderNum(a.row.sn) - normOrderNum(b.row.sn)
                if (snDiff !== 0) return snDiff
                return a.index - b.index
              })
              const idNumbers = new Set(dedupRows.map(item => normEntityVal(item.row.id_number)).filter(Boolean))
              const codes = new Set(dedupRows.map(item => normEntityVal(item.row.code)).filter(Boolean))
              const emails = new Set(dedupRows.map(item => normEmail(item.row.email)).filter(Boolean))
              const mobiles = new Set(dedupRows.map(item => normPhone(item.row.mobile)).filter(Boolean))
              const noConflict =
                idNumbers.size <= 1 && codes.size <= 1 && emails.size <= 1 && mobiles.size <= 1
              const hasAnchor =
                idNumbers.size === 1 || codes.size === 1 || emails.size === 1 || mobiles.size === 1
              if (!noConflict || !hasAnchor) {
                const picked = invIsEnglish && bilingualTier(sorted[0].row) > 0 ? sorted[0] : dedupRows[0]
                return {
                  id: picked.id,
                  deduplicated: false,
                  ambiguous: true,
                  duplicateCount: dedupRows.length,
                  selectedNameCn: asText(picked.row.inventor_name_cn).trim() || undefined,
                  selectedSummary: summarizeInventorRow(picked.row),
                }
              }
              return {
                id: sorted[0].id,
                deduplicated: true,
                ambiguous: false,
                duplicateCount: dedupRows.length,
                selectedNameCn: asText(sorted[0].row.inventor_name_cn).trim() || undefined,
                selectedSummary: summarizeInventorRow(sorted[0].row),
              }
            }
          }
          if (byId.size > 0) {
            const entries = [...byId.entries()].map(([id, row], index) => ({ id, row, index }))
            const picked = invIsEnglish
              ? [...entries].sort((a, b) => bilingualTier(b.row) - bilingualTier(a.row) || a.index - b.index)[0]
              : entries[0]
            return {
              id: picked.id,
              deduplicated: false,
              ambiguous: true,
              duplicateCount: byId.size,
              selectedNameCn: asText(picked.row.inventor_name_cn).trim() || undefined,
              selectedSummary: summarizeInventorRow(picked.row),
            }
          }
          throw new Error(`发明人「${invName}」查询超过分页上限，无法确认唯一匹配。`)
        }

        const dedupNotes: string[] = []
        for (const invName of missingInventors) {
          const match = await searchInventorExact(invName)
          const invIsEnglish = isEnglishName(invName)
          if (!match) {
            const targetKey = normInvName(invName)
            // EASY's own "新增发明人" dialog calls PatentAction.InsertInventor: it creates the inventor
            // under the customer AND binds it to this proposal in one server call (all keys required).
            await recoverWrite(`新建并绑定发明人(${invName})`, async () => {
              const insRes = await postWriteForm('PatentAction.ashx', {
                Call: 'InsertInventor',
                customer_id: customerId,
                apply_id: applyId,
                inventor_name: invName,
                inventor_name_en: invIsEnglish ? invName : '',
                country_id: 'CN',
                first_country_id: 'CN',
                id_number: '',
                id_type: '身份证',
                split_str: '',
              })
              assertResult(insRes, `新建发明人(${invName})`)
              return asRec(insRes.ClientInfo).Result === true ? true as const : undefined
            }, async () => {
              const rows = await readProposalRows('GetCaseInventor')
              return rows.some(row =>
                (normInvName(row.inventor_name_cn) === targetKey || normInvName(row.inventor_name_en ?? row.name_en) === targetKey) &&
                asText(row.inventor_id).trim()
              )
                ? true as const : undefined
            })
            if (invIsEnglish) {
              multipleInventorNotices.push({
                inventorName: invName,
                matchCount: 0,
                selectedId: '',
                isEnglish: true,
                reason: 'created_new',
              })
              dedupNotes.push(`${invName} 库中无记录，已按英文名新建（需核对）`)
            }
            continue
          }
          if (match.duplicateCount > 1) {
            multipleInventorNotices.push({
              inventorName: invName,
              matchCount: match.duplicateCount,
              selectedId: match.id,
              selectedNameCn: match.selectedNameCn,
              selectedSummary: match.selectedSummary,
              isEnglish: invIsEnglish,
              reason: match.ambiguous ? 'ambiguous' : 'deduplicated',
            })
            if (match.ambiguous) {
              const pickedLabel =
                invIsEnglish && match.selectedNameCn && hasChinese(match.selectedNameCn)
                  ? `已优先选中英文档案「${match.selectedNameCn}」`
                  : '已默认选第 1 条'
              dedupNotes.push(`${invName} 共 ${match.duplicateCount} 条，${pickedLabel}（需核对）`)
            } else if (match.deduplicated) {
              dedupNotes.push(`${invName} ${match.duplicateCount} 条已去重`)
            }
          }
          const idToBind = match.id
          await saveWithReadback('PatentAction.ashx', {
            Call: 'AddInventor',
            inventor_id: idToBind,
            apply_id: applyId,
          }, `绑定发明人(${invName})`, () => verifyBinding('GetCaseInventor', 'inventor_id', idToBind))
        }
        const invDetail =
          dedupNotes.length > 0
            ? `${cleanInventors.join('、')} (原站重复记录：${dedupNotes.join('；')})`
            : cleanInventors.join('、')
        steps.push({ name: '绑定发明人', ok: true, detail: invDetail })
      }
    }

    // 5. Bind applicant
    const appName = payload.applicantName.trim()
    if (appName) {
      currentStep = '绑定申请人'
      const existingApplicants = new Set((existingState?.applicantNames ?? []).map(n => n.trim()).filter(Boolean))
      if (existingApplicants.has(appName)) {
        steps.push({ name: '绑定申请人', ok: true, detail: `${appName} (已绑定)` })
      } else {
        const appRes = await postReadForm('PatentAction.ashx', {
          Call: 'Selectapplicant',
          cust_id: customerId,
          case_type_id: patentCaseTypeId,
          SearchKey: appName,
          PageIndex: '1',
          PageSize: '50',
        })
        assertReadable(appRes, '查询申请人')
        const appRows = asArr(appRes.TableRows)
        const appById = new Map<string, Record<string, unknown>>()
        for (const row of appRows.filter(row => asText(row.applicant_name_cn).trim() === appName)) {
          const id = asText(row.applicant_id).trim()
          if (!id) continue
          if (!appById.has(id)) appById.set(id, row)
        }
        const dedupApplicants = [...appById.entries()].map(([id, row]) => ({ id, row }))
        let applicantId = ''
        let applicantDeduped = false
        if (dedupApplicants.length === 0) {
          steps.push({ name: currentStep, ok: false, detail: `未查询到申请人「${appName}」` })
          return failReceipt(`未在 EASY 查询到申请人「${appName}」。`)
        } else if (dedupApplicants.length === 1) {
          applicantId = dedupApplicants[0].id
        } else {
          const codes = new Set(dedupApplicants.map(item => normEntityVal(item.row.applicant_code)).filter(Boolean))
          const countries = new Set(dedupApplicants.map(item => normEntityVal(item.row.country_zh_cn)).filter(Boolean))
          const addresses = new Set(
            dedupApplicants.map(item => normEntityVal(item.row.contact_address_cn)).filter(Boolean)
          )
          const remarks = new Set(dedupApplicants.map(item => normEntityVal(item.row.remark)).filter(Boolean))
          const isExactClone =
            codes.size <= 1 && countries.size <= 1 && addresses.size <= 1 && remarks.size <= 1
          if (!isExactClone) {
            const codeSummary = [...codes].join(' / ') || `${dedupApplicants.length} 条记录`
            const msg = `申请人「${appName}」在 EASY 存在多个不同档案（${codeSummary}），请先核对 EASY。`
            steps.push({ name: currentStep, ok: false, detail: msg })
            return failReceipt(msg)
          }
          const appCompleteness = (row: Record<string, unknown>): number => {
            let score = 0
            if (normEntityVal(row.applicant_code)) score += 4
            if (normEntityVal(row.contact_address_cn)) score += 2
            if (normEntityVal(row.country_zh_cn)) score += 1
            if (normEntityVal(row.remark)) score += 1
            return score
          }
          const sorted = [...dedupApplicants].sort((a, b) => {
            const scoreDiff = appCompleteness(b.row) - appCompleteness(a.row)
            if (scoreDiff !== 0) return scoreDiff
            const snDiff = normOrderNum(a.row.sn) - normOrderNum(b.row.sn)
            if (snDiff !== 0) return snDiff
            return a.id.localeCompare(b.id)
          })
          applicantId = sorted[0].id
          applicantDeduped = true
        }
        await saveWithReadback('PatentAction.ashx', {
          Call: 'AddApplicant',
          applicantid: applicantId,
          applyid: applyId,
        }, `绑定申请人(${appName})`, () => verifyBinding('GetCaseApplicant', 'applicant_id', applicantId))
        const appDetail = applicantDeduped
          ? `${appName} (原站 ${dedupApplicants.length} 条重复记录已自动去重)`
          : appName
        steps.push({ name: '绑定申请人', ok: true, detail: appDetail })
      }
    }

    // 6. Create sub-case (InitNewApplyCase + SaveUndertaker + GetUserDeptInfo + SaveApplyCase)
    currentStep = '新增并保存子案'
    if (existingState?.subcase?.applyCaseId) {
      applyCaseId = existingState.subcase.applyCaseId
      caseVolume = existingState.subcase.caseVolume
      steps.push({
        name: '新增并保存子案',
        ok: true,
        detail: `${payload.caseNumber} (${caseVolume || '已存在，跳过重复创建'})`,
      })
    } else {
      const initCaseRes = await postReadForm('PatentAction.ashx', {
        Call: 'InitNewApplyCase',
        apply_id: applyId,
      })
      assertReadable(initCaseRes, '初始化子案')
      applyCaseId = asText(initCaseRes.NEWGUID).trim()
      const caseId = asText(initCaseRes.GUIDTWO).trim()
      let chargeDeptId = asText(initCaseRes.dept_id).trim()
      if (!applyCaseId) {
        steps.push({ name: currentStep, ok: false, detail: 'InitNewApplyCase 未返回 NEWGUID' })
        return failReceipt('初始化子案失败（InitNewApplyCase 未返回 NEWGUID）。')
      }

      if (resolvedAgentId) {
        await runWithBusyRetry(async () => {
          const underRes = await postWriteForm('PatentAction.ashx', {
            Call: 'SaveUndertaker',
            objid: applyCaseId,
            Undertaker: resolvedAgentId,
          })
          assertWrite(underRes, `设置承办人(${payload.resolvedAgent.trim()})`)
          return true
        })

        const deptRes = await postReadForm('PatentAction.ashx', {
          Call: 'GetUserDeptInfo',
          user_id: resolvedAgentId,
        })
        assertReadable(deptRes, '查询代理人部门')
        const deptInfo = asRec(deptRes.DeptInfo)
        const resolvedDeptId = asText(deptInfo.dept_id ?? resolvedAgentDeptId).trim()
        if (resolvedDeptId) chargeDeptId = resolvedDeptId
      }

      const todayLocal = (() => {
        const d = new Date()
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      })()

      await saveWithReadback('PatentAction.ashx', {
        Call: 'SaveApplyCase',
        KeyColumn: 'apply_case_id',
        case_id: caseId,
        is_new: '1',
        is_copy_demand: '0',
        is_multiples_type: 'false',
        agency_fee_rule: 'AX',
        third_fee_rule: '',
        agency_fee_sum: '',
        agency_currency_id: '',
        technical_field_name: '',
        Hague_country: '',
        flow_user: '',
        mentor: '',
        fa_user_id: '',
        quality_user_id: '',
        annual_user_id: '',
        agency_dept_head_id: '',
        ids_admin_id: '',
        ep_admin_id: '',
        Element: buildElementXml('a_apply_case_list', 'apply_case_id', applyCaseId, {
          apply_id: applyId,
          case_id: caseId,
          case_volume: '',
          case_name: payload.patentName,
          customer_volume: payload.caseNumber,
          country_id: 'CN',
          from_country_id: 'CN',
          business_type_id: businessTypeId,
          apply_type_id: resolvedApplyTypeId,
          charge_dept_id: chargeDeptId,
          charge_date: todayLocal,
          ctrl_proc_id: ctrlProcId,
          is_allocate: payload.procMode.allocate ? 'true' : 'false',
          cus_due_date: payload.dueDate,
          int_due_date: payload.dueDate,
          remark: payload.remark,
          is_request_das: 'true',
        }),
      }, '保存子案信息', async () => {
        const rows = await readProposalRows('GetCaseList')
        const saved = rows.find(row =>
          asText(row.apply_case_id).trim() === applyCaseId &&
          asText(row.customer_volume).trim().toUpperCase() === payload.caseNumber.trim().toUpperCase()
        )
        if (!saved) return false
        caseVolume = asText(saved.case_volume).trim()
        return true
      })
      if (!caseVolume) {
        try {
          const rows = await readProposalRows('GetCaseList')
          const saved = rows.find(row =>
            asText(row.apply_case_id).trim() === applyCaseId &&
            asText(row.customer_volume).trim().toUpperCase() === payload.caseNumber.trim().toUpperCase()
          )
          if (saved) caseVolume = asText(saved.case_volume).trim()
        } catch {
          // best-effort caseVolume readback; never fail an already-saved subcase
        }
      }
      steps.push({ name: '新增并保存子案', ok: true, detail: `${payload.caseNumber} (${caseVolume || payload.procMode.procName})` })
    }

    // 7. Optional disclosure file upload
    if (uploadFile) {
      currentStep = '上传技术交底书'
      if ((existingState?.fileNames ?? []).some(name => name.trim() === uploadFile.name.trim())) {
        steps.push({ name: '上传技术交底书', ok: true, detail: `${uploadFile.name} (已上传)` })
      } else {
        const cleanFileName = uploadFile.name.replaceAll('&amp;', '')
        const bin = atob(uploadFile.base64)
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
        const fileObj = new File([bytes], uploadFile.name, {
          type: uploadFile.mimeType || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        })
        const buildUploadForm = (): FormData => {
          const form = new FormData()
          form.append('Files[]', fileObj)
          form.append('Call', 'MUpload')
          form.append('objid', applyId)
          form.append(`file_type_${cleanFileName}`, jdsFileTypeId)
          form.append(`post_date_${cleanFileName}`, '')
          form.append(`receipt_date_${cleanFileName}`, '')
          form.append(`priority_${cleanFileName}`, '')
          form.append(`remark_${cleanFileName}`, '')
          form.append(`secret_level_${cleanFileName}`, '')
          form.append('case_type_id', patentCaseTypeId)
          form.append('log_model', 'APPLY')
          form.append('log_pagename', 'ApplyPatent.aspx')
          form.append('apply_name', payload.patentName)
          form.append('case_name', payload.patentName)
          form.append('case_volume', caseVolume)
          form.append('case_volume_customer', payload.caseNumber)
          form.append('val_type', '')
          form.append('flow_node_id', '')
          return form
        }

        await recoverWrite('上传技术交底书', async () => {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS)
          try {
            const response = await fetch('/AjaxServers/UploadFile.ashx?Call=MUpload', {
              method: 'POST',
              credentials: 'include',
              body: buildUploadForm(),
              signal: controller.signal,
            })
            if (!response.ok) throw new Error(`上传技术交底书失败：HTTP ${response.status}`)
            const result = await response.text()
            if (!/^\s*True(?:[|あ]|\s*$)/i.test(result)) {
              const msgMatch = /<Message>([^<]+)<\/Message>/i.exec(result)
              const serverMsg = msgMatch?.[1]?.trim() ?? ''
              if (serverMsg) {
                const err = new Error(`上传技术交底书失败：${serverMsg}`)
                if (BUSY_MSG_RE.test(serverMsg)) {
                  throw Object.assign(err, { transient: true, busy: true })
                }
                throw err
              }
              throw new Error('上传技术交底书未返回明确成功回执。')
            }
            return true
          } catch (error) {
            if (controller.signal.aborted) throw new Error('上传技术交底书超时')
            throw error
          } finally {
            clearTimeout(timer)
          }
        }, async () => {
          const files = await readProposalRows('GetFileList', { objid: applyId })
          return files.some(file => asText(file.file_name ?? file.name ?? file.doc_name).trim() === uploadFile.name.trim())
            ? true : undefined
        })
        steps.push({ name: '上传技术交底书', ok: true, detail: uploadFile.name })
      }
    }

    // 8. Final main proposal save
    currentStep = '主提案最终保存'
    const finalSave = {
      Call: 'SaveApplyInfo',
      KeyColumn: 'apply_id',
      case_type_id: patentCaseTypeId,
      Element: buildElementXml('a_apply_info', 'apply_id', applyId, {
        apply_name: payload.patentName,
        customer_id: customerId,
        exist_technical_submission: 'true',
      }),
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        assertWrite(await postWriteForm('PatentAction.ashx', finalSave), '主提案最终保存')
        break
      } catch (error) {
        const transient = error instanceof TypeError ||
          (error && typeof error === 'object' && 'transient' in error)
        if (!transient || attempt >= RETRY_DELAYS_MS.length) throw error
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
        // The final save only updates fields on the same verified apply_id, with no isNew flag.
        if (!await verifyMainProposal()) throw error
      }
    }
    steps.push({ name: '主提案最终保存', ok: true, detail: applyId })

    return {
      ok: true,
      receipt: {
        caseNumber: payload.caseNumber,
        status: 'created',
        originState: 'present',
        steps,
        finishedAt: nowIso(),
        applyId,
        applyCaseId,
        caseVolume: caseVolume || undefined,
        writeStarted: true,
        retryable: false,
        multipleInventorNotices: multipleInventorNotices.length ? multipleInventorNotices : undefined,
      },
    }
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : '吉利建案执行发生异常。'
    steps.push({ name: currentStep, ok: false, detail: errMsg })
    return failReceipt(errMsg)
  }
}

/**
 * Injected into `https://exmail.qq.com` MAIN world to verify live session auth status.
 * Must stay completely self-contained.
 */
export async function runGeelyExmailAuthProbePageWorld(): Promise<{ authenticated: boolean }> {
  const resolveSid = (): string => {
    try {
      const topSid = new URL(location.href).searchParams.get('sid')
      if (topSid) return topSid.trim()
    } catch {
      /* ignore */
    }
    try {
      const iframe = document.getElementById('mainFrame') as HTMLIFrameElement | null
      const frameHref = iframe?.contentWindow?.location?.href
      if (frameHref) {
        const frameSid = new URL(frameHref).searchParams.get('sid')
        if (frameSid) return frameSid.trim()
      }
    } catch {
      /* ignore */
    }
    const sidLink = document.querySelector<HTMLAnchorElement>("a[href*='sid=']")
    if (sidLink?.href) {
      try {
        const linkSid = new URL(sidLink.href, location.origin).searchParams.get('sid')
        if (linkSid) return linkSid.trim()
      } catch {
        /* ignore */
      }
    }
    return ''
  }

  const sid = resolveSid()
  if (!sid) return { authenticated: false }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  try {
    const resp = await fetch(`/cgi-bin/mail_list?sid=${encodeURIComponent(sid)}&folderid=1&page=0`, {
      credentials: 'include',
      signal: controller.signal,
    })
    if (!resp.ok) return { authenticated: false }
    const html = await resp.text()
    const timedOut = /s=session_timeout|\/cgi-bin\/loginpage\b/i.test(html)
    return { authenticated: !timedOut }
  } catch {
    return { authenticated: false }
  } finally {
    clearTimeout(timer)
  }
}

export function createGeelyAutomationHandler(host: GeelyAutomationHost) {
  const wal = new GeelyProposalWal(host.journal)
  const submitFlowWal = new GeelySubmitFlowWal(host.journal)
  const business = createGeelyBusinessActions({
    journal: host.journal,
    getConnectionContext: () => getFreshConnectionContext(),
    isWriteSwitchOpen: () => host.isWriteSwitchOpen(),
    allowsEasyOrigin: origin => host.allowsEasyOrigin(origin),
    executeScript: injection => host.executeScript(injection),
  })
  const EXMAIL_AUTH_TTL_MS = 15_000
  const exmailAuthCache = new Map<number, { url: string; authenticated: boolean; checkedAt: number }>()

  const invalidateExmailAuthIfExpired = (tabId: number, reply: unknown) => {
    if (isRecord(reply) && reply.ok === false && typeof reply.error === 'string' && reply.error.includes('登录态已过期')) {
      exmailAuthCache.delete(tabId)
    }
  }

  const getFreshConnectionContext = async (): Promise<EasyConnectionContext> => {
    const current = host.getConnectionContext()
    if (current.sessionStatus !== 'authenticated' && host.warmEasySession) {
      try {
        await host.warmEasySession()
      } catch {
        /* ignore warm-up errors and return latest context */
      }
      return host.getConnectionContext()
    }
    return current
  }

  return async (message: unknown, sender: chrome.runtime.MessageSender): Promise<unknown> => {
    if (!isAppSender(sender, host.extensionId) || !isRecord(message) || message.channel !== GEELY_AUTOMATION_CHANNEL) {
      return { ok: false, error: '吉利自动化调用方无效。' }
    }

    if (message.action === 'listExmailTabs') {
      try {
        const tabs = await host.queryTabs()
        const rawMatched = tabs
          .filter(tab => Number.isSafeInteger(tab.id) && isExmailTab(tab))
          .map(tab => ({
            id: tab.id!,
            title: typeof tab.title === 'string' && tab.title.trim() ? tab.title.trim() : '腾讯企业邮箱',
            url: tab.url ?? EXMAIL_ORIGIN,
          }))

        const now = Date.now()
        const matched = await Promise.all(
          rawMatched.map(async tab => {
            const cached = exmailAuthCache.get(tab.id)
            if (cached && cached.url === tab.url && now - cached.checkedAt < EXMAIL_AUTH_TTL_MS) {
              return { ...tab, authenticated: cached.authenticated }
            }
            let authenticated = false
            try {
              const res = await host.executeScript({
                target: { tabId: tab.id, frameIds: [0] },
                world: 'MAIN',
                func: runGeelyExmailAuthProbePageWorld,
                args: [],
              })
              const probe = res[0]?.result
              if (isRecord(probe) && typeof probe.authenticated === 'boolean') {
                authenticated = probe.authenticated
              }
            } catch {
              authenticated = false
            }
            exmailAuthCache.set(tab.id, { url: tab.url, authenticated, checkedAt: now })
            return { ...tab, authenticated }
          })
        )
        return { ok: true, tabs: matched } satisfies GeelyListExmailTabsReply
      } catch {
        return { ok: false, error: '读取腾讯企业邮标签页失败。' } satisfies GeelyListExmailTabsReply
      }
    }

    if (message.action === 'fetchExmailMails') {
      if (!Number.isSafeInteger(message.tabId)) {
        return { ok: false, error: '请先选择有效的腾讯企业邮标签页。' } satisfies GeelyFetchExmailMailsReply
      }
      const tabId = message.tabId as number
      let tab: { id?: number; url?: string }
      try {
        tab = await host.getTab(tabId)
      } catch {
        return { ok: false, error: '目标腾讯企业邮标签页已关闭。' } satisfies GeelyFetchExmailMailsReply
      }
      if (tab.id !== tabId || !isExmailTab(tab)) {
        return { ok: false, error: '目标标签页不是 https://exmail.qq.com，无法读取邮件。' } satisfies GeelyFetchExmailMailsReply
      }
      const caseNumbers = Array.isArray(message.caseNumbers)
        ? message.caseNumbers.filter((v): v is string => typeof v === 'string' && /^JL\d{6}$/i.test(v.trim())).map(v => v.trim().toUpperCase())
        : []
      if (!caseNumbers.length) {
        return { ok: false, error: '请至少提供一个标准文号（JLxxxxxx）。' } satisfies GeelyFetchExmailMailsReply
      }
      const keyword = typeof message.keyword === 'string' ? message.keyword.trim() : '代理机构确认收到委托'
      const senderFilter = typeof message.senderFilter === 'string' ? message.senderFilter.trim() : ''

      try {
        const results = await host.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          func: runGeelyExmailPageWorld,
          args: [caseNumbers, keyword, senderFilter],
        })
        const reply = results[0]?.result
        invalidateExmailAuthIfExpired(tabId, reply)
        if (isRecord(reply) && typeof reply.ok === 'boolean') return reply
        return { ok: false, error: '腾讯企业邮页面没有返回邮件抓取结果。' } satisfies GeelyFetchExmailMailsReply
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '读取企业邮页面失败，请确认已登录并停留在企业邮页面。',
        } satisfies GeelyFetchExmailMailsReply
      }
    }

    if (message.action === 'scanExmailDomesticMails') {
      if (!Number.isSafeInteger(message.tabId)) {
        return { ok: false, error: '请先选择有效的腾讯企业邮标签页。' } satisfies GeelyScanExmailMailsReply
      }
      const tabId = message.tabId as number
      let tab: { id?: number; url?: string }
      try {
        tab = await host.getTab(tabId)
      } catch {
        return { ok: false, error: '目标腾讯企业邮标签页已关闭。' } satisfies GeelyScanExmailMailsReply
      }
      if (tab.id !== tabId || !isExmailTab(tab)) {
        return { ok: false, error: '目标标签页不是 https://exmail.qq.com，无法扫描邮件。' } satisfies GeelyScanExmailMailsReply
      }
      const keyword = typeof message.keyword === 'string' ? message.keyword.trim() : '代理机构确认收到委托'
      const senderFilter = typeof message.senderFilter === 'string' ? message.senderFilter.trim() : ''
      const maxPages = typeof message.maxPages === 'number' && Number.isFinite(message.maxPages) ? message.maxPages : 8
      const dateStart = typeof message.dateStart === 'string' ? message.dateStart.trim() : ''
      const dateEnd = typeof message.dateEnd === 'string' ? message.dateEnd.trim() : ''

      try {
        const results = await host.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          func: runGeelyExmailAutoScanPageWorld,
          args: [keyword, senderFilter, maxPages, dateStart, dateEnd],
        })
        const reply = results[0]?.result
        invalidateExmailAuthIfExpired(tabId, reply)
        if (isRecord(reply) && typeof reply.ok === 'boolean') return reply
        return { ok: false, error: '腾讯企业邮页面没有返回扫描结果。' } satisfies GeelyScanExmailMailsReply
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '扫描企业邮页面失败，请确认已登录并停留在企业邮页面。',
        } satisfies GeelyScanExmailMailsReply
      }
    }

    if (message.action === 'listExmailDomesticBatch') {
      if (!Number.isSafeInteger(message.tabId)) {
        return { ok: false, error: '请先选择有效的腾讯企业邮标签页。' } satisfies GeelyListExmailBatchReply
      }
      const tabId = message.tabId as number
      let tab: { id?: number; url?: string }
      try {
        tab = await host.getTab(tabId)
      } catch {
        return { ok: false, error: '目标腾讯企业邮标签页已关闭。' } satisfies GeelyListExmailBatchReply
      }
      if (tab.id !== tabId || !isExmailTab(tab)) {
        return { ok: false, error: '目标标签页不是 https://exmail.qq.com，无法扫描邮件。' } satisfies GeelyListExmailBatchReply
      }
      const keyword = typeof message.keyword === 'string' ? message.keyword.trim() : '代理机构确认收到委托'
      const senderFilter = typeof message.senderFilter === 'string' ? message.senderFilter.trim() : ''
      const startPage = typeof message.startPage === 'number' && Number.isFinite(message.startPage) ? message.startPage : 0
      const pageCount = typeof message.pageCount === 'number' && Number.isFinite(message.pageCount) ? message.pageCount : 2
      const dateStart = typeof message.dateStart === 'string' ? message.dateStart.trim() : ''
      const dateEnd = typeof message.dateEnd === 'string' ? message.dateEnd.trim() : ''
      const encodedSearchQuery = encodeExmailGbkParam(keyword || senderFilter || 'geelyip@geely.com')

      try {
        const results = await host.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          func: runGeelyExmailListBatchPageWorld,
          args: [keyword, senderFilter, startPage, pageCount, dateStart, dateEnd, encodedSearchQuery],
        })
        const reply = results[0]?.result
        invalidateExmailAuthIfExpired(tabId, reply)
        if (isRecord(reply) && typeof reply.ok === 'boolean') return reply
        return { ok: false, error: '腾讯企业邮页面没有返回列表扫描结果。' } satisfies GeelyListExmailBatchReply
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '扫描企业邮列表失败，请确认已登录。',
        } satisfies GeelyListExmailBatchReply
      }
    }

    if (message.action === 'readExmailBodies') {
      if (!Number.isSafeInteger(message.tabId)) {
        return { ok: false, error: '请先选择有效的腾讯企业邮标签页。' } satisfies GeelyReadExmailBodiesReply
      }
      const tabId = message.tabId as number
      let tab: { id?: number; url?: string }
      try {
        tab = await host.getTab(tabId)
      } catch {
        return { ok: false, error: '目标腾讯企业邮标签页已关闭。' } satisfies GeelyReadExmailBodiesReply
      }
      if (tab.id !== tabId || !isExmailTab(tab)) {
        return { ok: false, error: '目标标签页不是 https://exmail.qq.com，无法读取邮件。' } satisfies GeelyReadExmailBodiesReply
      }
      const candidates = Array.isArray(message.candidates)
        ? message.candidates.filter(
            (c): c is GeelyExmailCandidate =>
              isRecord(c) && typeof c.caseNumber === 'string' && typeof c.mailid === 'string' && typeof c.subject === 'string'
          )
        : []
      if (!candidates.length) {
        return { ok: true, results: [], skippedForeign: 0 } satisfies GeelyReadExmailBodiesReply
      }

      try {
        const results = await host.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          func: runGeelyExmailReadBodiesPageWorld,
          args: [candidates],
        })
        const reply = results[0]?.result
        invalidateExmailAuthIfExpired(tabId, reply)
        if (isRecord(reply) && typeof reply.ok === 'boolean') return reply
        return { ok: false, error: '腾讯企业邮页面没有返回正文结果。' } satisfies GeelyReadExmailBodiesReply
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '读取企业邮正文失败。',
        } satisfies GeelyReadExmailBodiesReply
      }
    }

    if (message.action === 'executeProposal') {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截吉利提案写入。' } satisfies GeelyExecuteProposalReply
      }
      const ctx = await getFreshConnectionContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法执行建案。' } satisfies GeelyExecuteProposalReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在当前客户模式允许范围内。' } satisfies GeelyExecuteProposalReply
      }
      if (!isValidPayload(message.item)) {
        return { ok: false, error: '提案建案参数不完整或文号格式无效。' } satisfies GeelyExecuteProposalReply
      }
      const uploadFile = message.uploadFile === null || message.uploadFile === undefined ? null : isValidUploadFile(message.uploadFile) ? message.uploadFile : 'invalid'
      if (uploadFile === 'invalid') {
        return { ok: false, error: '上传的交底书附件参数无效。' } satisfies GeelyExecuteProposalReply
      }

      const item = message.item
      const easyTabId = ctx.easyTabId
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const scope = JSON.stringify(['geely-proposal', expectedOrigin, expectedOperator, item.caseNumber.toUpperCase()])

      const canDispatch = (): boolean => {
        const latest = host.getConnectionContext()
        return (
          host.isWriteSwitchOpen() &&
          latest.sessionStatus === 'authenticated' &&
          latest.easyOrigin === expectedOrigin &&
          latest.operatorId.toLowerCase() === expectedOperator &&
          latest.easyTabId === easyTabId
        )
      }

      let dispatchedApplyId = ''
      try {
        const { receipt } = await wal.run(
          scope,
          true,
          'create-proposal',
          canDispatch,
          async checkpoint => {
            // Stage A: read-only preflight + live TOCTOU duplicate check
            const preResults = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runGeelyEasyPreflightPageWorld,
              args: [
                item, Boolean(uploadFile), buildGeelyEasyDuplicateSearchParams(item.caseNumber), null,
                buildGeelyEasyCaseSearchParams(item.caseNumber),
              ],
            })
            const preflight = preResults[0]?.result as GeelyEasyPreflightResult | undefined
            if (!preflight) {
              return {
                receipt: {
                  caseNumber: item.caseNumber,
                  status: 'failed',
                  steps: [{ name: '初始化提案与基础字典', ok: false, detail: 'EASY 页面未返回预检结果' }],
                  finishedAt: new Date().toISOString(),
                  error: 'EASY 页面未返回预检结果。',
                  writeStarted: false,
                  retryable: true,
                  failedStep: '初始化提案与基础字典',
                },
              }
            }
            if (!preflight.ok) {
              const failedStep = preflight.failedStep ?? '初始化提案与基础字典'
              return {
                receipt: {
                  caseNumber: item.caseNumber,
                  status: 'failed',
                  steps: [{ name: failedStep, ok: false, detail: preflight.error }],
                  finishedAt: new Date().toISOString(),
                  error: preflight.error,
                  writeStarted: false,
                  retryable: true,
                  failedStep,
                },
              }
            }
            if (preflight.alreadyExists) {
              const hit = preflight.activeHit
              const stageDesc = hit
                ? `${hit.stageLabel}${hit.caseVolume ? ` · ${hit.caseVolume}` : ''}`
                : ''
              return {
                receipt: {
                  caseNumber: item.caseNumber,
                  status: 'already_submitted',
                  steps: [
                    {
                      name: '实时查重拦截',
                      ok: false,
                      detail: hit
                        ? `EASY 已存在在途提案（${stageDesc}，apply_id=${hit.applyId}）`
                        : `EASY 中已存在 ${preflight.existingCount} 条记录`,
                    },
                  ],
                  finishedAt: new Date().toISOString(),
                  error: hit
                    ? `客户文号 ${item.caseNumber} 在 EASY 中已存在（${stageDesc}），已拦截重复建案。`
                    : `客户文号 ${item.caseNumber} 在 EASY 中已存在（${preflight.existingCount} 条），已拦截重复建案。`,
                  ...(hit
                    ? {
                        applyId: hit.applyId,
                        ...(hit.caseVolume ? { caseVolume: hit.caseVolume } : {}),
                        activeStage: hit.stage,
                        activeStageLabel: hit.stageLabel,
                        flowSubmitted: hit.stage === 'in_review',
                        ...(hit.stage === 'in_review' ? { flowSubmitLabel: hit.stageLabel } : {}),
                      }
                    : {}),
                  writeStarted: false,
                  retryable: false,
                },
              }
            }

            if (!canDispatch()) {
              return {
                receipt: {
                  caseNumber: item.caseNumber,
                  status: 'failed',
                  steps: [{ name: '发送前门禁校验', ok: false, detail: '会话或写开关已变化' }],
                  finishedAt: new Date().toISOString(),
                  error: '发送前会话或写开关已变化，工作流没有发送。',
                  writeStarted: false,
                  retryable: true,
                  failedStep: '发送前门禁校验',
                },
              }
            }

            // Stage B: durable checkpoint before first EASY write
            await checkpoint({
              phase: 'writing',
              writeStarted: true,
              applyId: preflight.context.applyId,
              disclosureFileName: uploadFile?.name,
              lastStep: '初始化提案与基础字典',
            })

            dispatchedApplyId = preflight.context.applyId
            const execResults = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runGeelyEasyProposalPageWorld,
              args: [item, uploadFile, preflight.context],
            })
            const rawReply = execResults[0]?.result as GeelyExecuteProposalReply | undefined
            if (rawReply?.receipt) {
              await checkpoint({
                phase: rawReply.receipt.status === 'created' ? 'completed' : 'writing',
                writeStarted: true,
                applyId: dispatchedApplyId,
                applyCaseId: rawReply.receipt.applyCaseId,
                caseVolume: rawReply.receipt.caseVolume,
                disclosureFileName: uploadFile?.name,
                lastStep: rawReply.receipt.failedStep ?? rawReply.receipt.steps.at(-1)?.name,
              })
              return { receipt: rawReply.receipt }
            }
            return {
              receipt: {
                caseNumber: item.caseNumber,
                status: 'pending_verification',
                steps: [],
                finishedAt: new Date().toISOString(),
                error: rawReply && !rawReply.ok ? rawReply.error : 'EASY 页面未返回建案回执，请先到 EASY 核对。',
                applyId: preflight.context.applyId,
                writeStarted: true,
                retryable: false,
              },
            }
          },
          {
            initial: { phase: 'init', writeStarted: false },
            canResume: (value): value is GeelyProposalWalProgress =>
              isRecord(value) && value.writeStarted === false,
            verifyPending: async value => {
              const prev = isRecord(value) ? value : {}
              const prevApplyId = typeof prev.applyId === 'string' && prev.applyId ? prev.applyId : ''
              let probeText = ''
              try {
                if (prevApplyId) {
                  const inspectRes = await host.executeScript({
                    target: { tabId: easyTabId, frameIds: [0] },
                    world: 'MAIN',
                    func: runGeelyEasyInspectProposalPageWorld,
                    args: [prevApplyId, item.caseNumber],
                  })
                  const inspected = inspectRes[0]?.result as
                    | { ok: true; state: GeelyProposalServerState }
                    | { ok: false; error: string }
                    | undefined
                  if (inspected?.ok) {
                    const st = inspected.state
                    if (st.proposalExists && st.subcase) {
                      probeText = `EASY 已建主提案与子案（${st.subcase.caseVolume || st.subcase.applyCaseId}），附件 ${st.fileNames.length} 个`
                    } else if (st.proposalExists) {
                      probeText = 'EASY 已建主提案，但尚未查到子案'
                    } else {
                      probeText = 'EASY 暂未查到该提案记录'
                    }
                  } else if (inspected?.error) {
                    probeText = `EASY 状态核验失败：${inspected.error}`
                  }
                } else {
                  const probeRes = await host.executeScript({
                    target: { tabId: easyTabId, frameIds: [0] },
                    world: 'MAIN',
                    func: runGeelyEasyDuplicateProbePageWorld,
                    args: [item.caseNumber, buildGeelyEasyDuplicateSearchParams(item.caseNumber), item.patentName],
                  })
                  const probe = probeRes[0]?.result as { ok: boolean; total?: number; error?: string } | undefined
                  if (probe?.ok) {
                    probeText =
                      probe.total && probe.total > 0
                        ? `EASY 已存在 ${probe.total} 条「${item.caseNumber}」记录`
                        : `EASY 暂未查到「${item.caseNumber}」文件记录`
                  } else if (probe?.error) {
                    probeText = `EASY 核验查询失败：${probe.error}`
                  }
                }
              } catch {
                probeText = '无法访问 EASY 标签页进行核验'
              }
              const idHint = prevApplyId ? `（apply_id=${prevApplyId}）` : ''
              throw new Error(
                `上次建案写入结果未确认${idHint}，已拦截重复执行。${probeText ? `${probeText}，` : ''}请点击「核验回执」或「断点续传」。`
              )
            },
          }
        )

        if (receipt.status === 'created') {
          return { ok: true, receipt: { ...receipt, easyOrigin: expectedOrigin } } satisfies GeelyExecuteProposalReply
        }
        return {
          ok: false,
          error: receipt.error || '建案未完成',
          receipt: { ...receipt, easyOrigin: expectedOrigin },
        } satisfies GeelyExecuteProposalReply
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : '吉利建案未能完成。'
        const status = dispatchedApplyId
          ? 'pending_verification'
          : /已完成/.test(msg)
          ? 'already_submitted'
          : /未确认|待核验|已在 EASY/.test(msg)
            ? 'pending_verification'
            : 'failed'
        return {
          ok: false,
          error: msg,
          receipt: {
            caseNumber: item.caseNumber,
            status,
            steps: [],
            finishedAt: new Date().toISOString(),
            error: msg,
            easyOrigin: expectedOrigin,
            applyId: dispatchedApplyId || undefined,
            writeStarted: Boolean(dispatchedApplyId),
            retryable: status === 'failed',
          },
        } satisfies GeelyExecuteProposalReply
      }
    }

    if (message.action === 'verifyProposal' || message.action === 'resumeProposal') {
      const isResume = message.action === 'resumeProposal'
      if (isResume && !host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截吉利提案续传写入。' } satisfies GeelyExecuteProposalReply
      }
      const ctx = await getFreshConnectionContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法核验或续传。' } satisfies GeelyExecuteProposalReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在当前客户模式允许范围内。' } satisfies GeelyExecuteProposalReply
      }
      if (!isValidPayload(message.item)) {
        return { ok: false, error: '提案参数不完整或文号格式无效。' } satisfies GeelyExecuteProposalReply
      }
      const uploadFile =
        !isResume || message.uploadFile === null || message.uploadFile === undefined
          ? null
          : isValidUploadFile(message.uploadFile)
            ? message.uploadFile
            : 'invalid'
      if (uploadFile === 'invalid') {
        return { ok: false, error: '上传的交底书附件参数无效。' } satisfies GeelyExecuteProposalReply
      }

      const item = message.item
      const easyTabId = ctx.easyTabId
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const scope = JSON.stringify(['geely-proposal', expectedOrigin, expectedOperator, item.caseNumber.toUpperCase()])
      const head = await host.journal({ slot: 'workflow-write', scope, op: 'get' })
      const prevRecord = isRecord(head.payload) ? head.payload : null
      const prevProgress = prevRecord && isRecord(prevRecord.progress) ? prevRecord.progress : null
      const walApplyId = typeof prevProgress?.applyId === 'string' ? prevProgress.applyId.trim() : ''
      const requestedApplyId = typeof message.applyId === 'string' ? message.applyId.trim() : ''
      if (requestedApplyId && walApplyId && requestedApplyId !== walApplyId) {
        return { ok: false, error: '提案 ID 与建案账本不一致，请刷新后核对。' } satisfies GeelyExecuteProposalReply
      }
      const applyId = walApplyId || requestedApplyId
      const originalFileName =
        typeof prevProgress?.disclosureFileName === 'string' ? prevProgress.disclosureFileName.trim() : ''
      const disclosureFileName = originalFileName || uploadFile?.name.trim() || ''
      const expectUpload = Boolean(disclosureFileName) || (!isResume && message.expectUpload !== false)

      const containsNames = (actual: string[], expected: string[]) =>
        expected.map(name => name.trim()).filter(Boolean).every(name => actual.some(value => value.trim() === name))
      const hasContacts = (st: GeelyProposalServerState) =>
        containsNames(st.contactNames, [item.engineer.name, item.technical.name])
      const hasInventors = (st: GeelyProposalServerState) => containsNames(st.inventorNames, item.inventorNames)
      const hasApplicant = (st: GeelyProposalServerState) => containsNames(st.applicantNames, [item.applicantName])
      const hasDisclosure = (st: GeelyProposalServerState) => !expectUpload || (disclosureFileName
        ? st.fileNames.some(name => name.trim() === disclosureFileName)
        : st.fileNames.some(name => /^吉利交底书_.+\.xlsx$/i.test(name.trim())))

      const buildServerSteps = (st: GeelyProposalServerState): GeelyExecutionStep[] => [
        { name: '创建提案主表', ok: st.proposalExists, detail: st.patentName || st.applyId },
        {
          name: '绑定联系人',
          ok: hasContacts(st),
          detail: st.contactNames.join('、') || '未绑定',
        },
        {
          name: '绑定发明人',
          ok: hasInventors(st),
          detail: st.inventorNames.join('、') || '未绑定',
        },
        {
          name: '绑定申请人',
          ok: hasApplicant(st),
          detail: st.applicantNames.join('、') || '未绑定',
        },
        {
          name: '新增并保存子案',
          ok: Boolean(st.subcase),
          detail: st.subcase ? `${st.subcase.customerVolume || item.caseNumber} (${st.subcase.caseVolume || st.subcase.applyCaseId})` : '未创建',
        },
        {
          name: '上传技术交底书',
          ok: hasDisclosure(st),
          detail: st.fileNames.join('、') || (expectUpload ? '未上传' : '未要求上传'),
        },
      ]

      const markWalCompleted = async (st: GeelyProposalServerState) => {
        if (head.revision === undefined) return
        await host.journal({
          slot: 'workflow-write',
          scope,
          op: 'put',
          expectedRevision: head.revision,
          payload: {
            step: 'create-proposal',
            at: Date.now(),
            state: 'completed',
            progress: {
              phase: 'completed',
              writeStarted: true,
              applyId: st.applyId,
              applyCaseId: st.subcase?.applyCaseId,
              caseVolume: st.subcase?.caseVolume,
              disclosureFileName: disclosureFileName || undefined,
              lastStep: '核验/续传完成',
            } satisfies GeelyProposalWalProgress,
          },
        })
      }

      if (!applyId) {
        if (prevRecord?.state === 'completed' || prevProgress?.writeStarted === true) {
          return { ok: false, error: '旧 WAL 缺少提案 ID，无法核对原站删除结果。' } satisfies GeelyExecuteProposalReply
        }
        const probeRes = await host.executeScript({
          target: { tabId: easyTabId, frameIds: [0] },
          world: 'MAIN',
          func: runGeelyEasyDuplicateProbePageWorld,
          args: [item.caseNumber, buildGeelyEasyDuplicateSearchParams(item.caseNumber), item.patentName],
        })
        const probe = probeRes[0]?.result as { ok: boolean; total?: number; error?: string } | undefined
        if (!probe?.ok) {
          return { ok: false, error: probe?.error || 'EASY 核验查询失败' } satisfies GeelyExecuteProposalReply
        }
        if (probe.total && probe.total > 0) {
          return {
            ok: false,
            error: `EASY 已存在 ${probe.total} 条「${item.caseNumber}」记录，但缺少 apply_id，请直接到 EASY 确认。`,
            receipt: {
              caseNumber: item.caseNumber,
              status: 'already_submitted',
              steps: [],
              finishedAt: new Date().toISOString(),
              retryable: false,
            },
          } satisfies GeelyExecuteProposalReply
        }
        if (probe.total !== 0) {
          return { ok: false, error: 'EASY 查重未返回有效总数。' } satisfies GeelyExecuteProposalReply
        }
        if (head.revision !== undefined && prevRecord) {
          const updated = await host.journal({
            slot: 'workflow-write',
            scope,
            op: 'put',
            expectedRevision: head.revision,
            payload: {
              step: 'create-proposal',
              at: Date.now(),
              state: 'not-sent',
              progress: { phase: 'init', writeStarted: false } satisfies GeelyProposalWalProgress,
            },
          })
          if (updated.revision === undefined) {
            return { ok: false, error: '建案账本已变化，请刷新后重新核验。' } satisfies GeelyExecuteProposalReply
          }
        }
        return {
          ok: false,
          error: '未记录 apply_id 且 EASY 无该文号记录，已解除待核验锁定，可重新建案。',
          receipt: {
            caseNumber: item.caseNumber,
            status: 'failed',
            steps: [],
            finishedAt: new Date().toISOString(),
            error: '未记录 apply_id 且 EASY 无该文号记录，已解除待核验锁定，可重新建案。',
            retryable: true,
          },
        } satisfies GeelyExecuteProposalReply
      }

      const inspectResults = await host.executeScript({
        target: { tabId: easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runGeelyEasyInspectProposalPageWorld,
        args: [applyId, item.caseNumber],
      })
      const inspected = inspectResults[0]?.result as
        | { ok: true; state: GeelyProposalServerState }
        | { ok: false; error: string }
        | undefined
      if (!inspected?.ok) {
        return { ok: false, error: inspected?.error || 'EASY 提案状态核验失败。' } satisfies GeelyExecuteProposalReply
      }
      const st = inspected.state
      const missingSteps: string[] = []
      if (!st.proposalExists) missingSteps.push('创建提案主表')
      if (!hasContacts(st)) missingSteps.push('绑定联系人')
      if (!hasInventors(st)) missingSteps.push('绑定发明人')
      if (!hasApplicant(st)) missingSteps.push('绑定申请人')
      if (!st.subcase) missingSteps.push('新增并保存子案')
      if (!hasDisclosure(st)) missingSteps.push('上传技术交底书')
      if (prevRecord?.state === 'pending' && prevProgress?.lastStep === '主提案最终保存') {
        missingSteps.push('主提案最终保存')
      }

      if (!st.proposalExists) {
        const probeRes = await host.executeScript({
          target: { tabId: easyTabId, frameIds: [0] },
          world: 'MAIN',
          func: runGeelyEasyDuplicateProbePageWorld,
          args: [item.caseNumber, buildGeelyEasyDuplicateSearchParams(item.caseNumber), item.patentName],
        })
        const probe = probeRes[0]?.result as { ok: boolean; total?: number } | undefined
        if (!probe?.ok || probe.total === undefined) {
          return { ok: false, error: 'EASY 未能确认同文号记录是否仍存在。' } satisfies GeelyExecuteProposalReply
        }
        if (probe.total > 0 || st.subcase) {
          const error = '原提案已无主表，但 EASY 仍有子案或同文号记录，建案继续锁定。'
          return {
            ok: false,
            error,
            receipt: {
              caseNumber: item.caseNumber,
              status: 'pending_verification',
              originState: 'conflict',
              applyId: st.applyId,
              steps: buildServerSteps(st),
              finishedAt: new Date().toISOString(),
              error,
              easyOrigin: expectedOrigin,
              writeStarted: true,
              retryable: false,
              canResume: false,
              serverState: st,
            },
          } satisfies GeelyExecuteProposalReply
        }
        if (probe.total === 0 && head.revision !== undefined && prevRecord) {
          const current = host.getConnectionContext()
          if (current.sessionStatus !== 'authenticated' || current.easyOrigin !== expectedOrigin ||
            current.easyTabId !== easyTabId || current.operatorId.toLowerCase() !== expectedOperator) {
            return { ok: false, error: 'EASY 登录环境已变化，请重新核验。' } satisfies GeelyExecuteProposalReply
          }
          const updated = await host.journal({
            slot: 'workflow-write',
            scope,
            op: 'put',
            expectedRevision: head.revision,
            payload: {
              step: 'create-proposal',
              at: Date.now(),
              state: 'not-sent',
              progress: { phase: 'init', writeStarted: false, originState: 'removed' } satisfies GeelyProposalWalProgress,
            },
          })
          if (updated.revision === undefined) {
            return { ok: false, error: '建案账本已变化，请刷新后重新核验。' } satisfies GeelyExecuteProposalReply
          }
          return {
            ok: false,
            error: 'EASY 查无原提案、子案及同文号记录，可重新建案。',
            receipt: {
              caseNumber: item.caseNumber,
              status: 'failed',
              steps: buildServerSteps(st),
              finishedAt: new Date().toISOString(),
              error: 'EASY 查无原提案、子案及同文号记录，可重新建案。',
              easyOrigin: expectedOrigin,
              writeStarted: false,
              retryable: true,
              confirmedAbsent: true,
              originState: 'removed',
              serverState: st,
            },
          } satisfies GeelyExecuteProposalReply
        }
      }

      if (missingSteps.length === 0) {
        await markWalCompleted(st)
        return {
          ok: true,
          receipt: {
            caseNumber: item.caseNumber,
            status: 'created',
            originState: 'present',
            steps: buildServerSteps(st),
            finishedAt: new Date().toISOString(),
            applyId: st.applyId,
            applyCaseId: st.subcase?.applyCaseId,
            caseVolume: st.subcase?.caseVolume,
            easyOrigin: expectedOrigin,
            writeStarted: true,
            retryable: false,
            serverState: st,
          },
        } satisfies GeelyExecuteProposalReply
      }

      if (!isResume || (expectUpload && !uploadFile && !hasDisclosure(st))) {
        const err = `已核验 EASY 状态（apply_id=${st.applyId}）：缺少 ${missingSteps.join('、')}，可点击「断点续传」补全。`
        return {
          ok: false,
          error: err,
          receipt: {
            caseNumber: item.caseNumber,
            status: 'pending_verification',
            originState: st.proposalExists ? 'partial' : 'unavailable',
            steps: buildServerSteps(st),
            finishedAt: new Date().toISOString(),
            error: err,
            applyId: st.applyId,
            applyCaseId: st.subcase?.applyCaseId,
            caseVolume: st.subcase?.caseVolume,
            easyOrigin: expectedOrigin,
            writeStarted: true,
            retryable: false,
            canResume: st.proposalExists,
            missingSteps,
            serverState: st,
          },
        } satisfies GeelyExecuteProposalReply
      }

      if (!st.proposalExists) {
        return { ok: false, error: '尚未确认原提案，已保留待核验记录。' } satisfies GeelyExecuteProposalReply
      }

      // Resume mode: fetch dictionaries for existing applyId, then execute ONLY missing steps
      const preResults = await host.executeScript({
        target: { tabId: easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runGeelyEasyPreflightPageWorld,
        args: [item, Boolean(uploadFile), buildGeelyEasyDuplicateSearchParams(item.caseNumber), st.applyId],
      })
      const preflight = preResults[0]?.result as GeelyEasyPreflightResult | undefined
      if (!preflight || !preflight.ok || preflight.alreadyExists) {
        const err = preflight && !preflight.ok ? preflight.error : '续传预检字典加载失败。'
        return {
          ok: false,
          error: err,
          receipt: {
            caseNumber: item.caseNumber,
            status: 'pending_verification',
            steps: buildServerSteps(st),
            finishedAt: new Date().toISOString(),
            error: err,
            applyId: st.applyId,
            applyCaseId: st.subcase?.applyCaseId,
            caseVolume: st.subcase?.caseVolume,
            writeStarted: true,
            canResume: true,
            missingSteps,
            serverState: st,
          },
        } satisfies GeelyExecuteProposalReply
      }

      const current = host.getConnectionContext()
      if (!host.isWriteSwitchOpen() || current.sessionStatus !== 'authenticated' ||
        current.easyOrigin !== expectedOrigin || current.easyTabId !== easyTabId ||
        current.operatorId.toLowerCase() !== expectedOperator) {
        return { ok: false, error: '续传前会话或写开关已变化，已保留待核验记录。' } satisfies GeelyExecuteProposalReply
      }
      const execResults = await host.executeScript({
        target: { tabId: easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runGeelyEasyProposalPageWorld,
        args: [item, uploadFile && { ...uploadFile, name: disclosureFileName }, preflight.context, st],
      })
      const rawReply = execResults[0]?.result as GeelyExecuteProposalReply | undefined
      const receipt: GeelyProposalExecutionReceipt = rawReply?.receipt ?? {
        caseNumber: item.caseNumber,
        status: 'pending_verification',
        steps: buildServerSteps(st),
        finishedAt: new Date().toISOString(),
        error: 'EASY 页面未返回续传回执。',
        applyId: st.applyId,
        applyCaseId: st.subcase?.applyCaseId,
        writeStarted: true,
        canResume: true,
      }

      if (receipt.status === 'created') {
        await markWalCompleted({
          ...st,
          subcase: st.subcase ?? (receipt.applyCaseId ? { applyCaseId: receipt.applyCaseId, caseVolume: receipt.caseVolume ?? '', customerVolume: item.caseNumber } : null),
        })
        return { ok: true, receipt: { ...receipt, easyOrigin: expectedOrigin } } satisfies GeelyExecuteProposalReply
      }

      if (head.revision !== undefined && (receipt.applyCaseId || receipt.caseVolume || receipt.failedStep)) {
        try {
          await host.journal({
            slot: 'workflow-write',
            scope,
            op: 'put',
            expectedRevision: head.revision,
            payload: {
              step: 'create-proposal',
              at: Date.now(),
              state: 'pending',
              progress: {
                phase: 'writing',
                writeStarted: true,
                applyId: st.applyId,
                applyCaseId: receipt.applyCaseId ?? st.subcase?.applyCaseId,
                caseVolume: receipt.caseVolume ?? st.subcase?.caseVolume,
                disclosureFileName: disclosureFileName || undefined,
                lastStep: receipt.failedStep ?? receipt.steps.at(-1)?.name,
              } satisfies GeelyProposalWalProgress,
            },
          })
        } catch {
          // ignore revision conflict while preserving pending WAL state
        }
      }

      return {
        ok: false,
        error: receipt.error || '断点续传未完成',
        receipt: { ...receipt, easyOrigin: expectedOrigin, canResume: true },
      } satisfies GeelyExecuteProposalReply
    }

    if (message.action === 'syncWalStates') {
      const ctx = await getFreshConnectionContext()
      if (ctx.sessionStatus !== 'authenticated' || !ctx.operatorId || !ctx.easyOrigin) {
        return { ok: true, receipts: {} } satisfies GeelySyncWalStatesReply
      }
      const rawCases = Array.isArray(message.caseNumbers) ? message.caseNumbers : []
      const caseNumbers = Array.from(
        new Set(
          rawCases
            .filter((v): v is string => typeof v === 'string' && /^JL\d{6}$/i.test(v.trim()))
            .map(v => v.trim().toUpperCase())
        )
      )
      if (!caseNumbers.length) {
        return { ok: true, receipts: {} } satisfies GeelySyncWalStatesReply
      }
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const receipts: Record<string, GeelyProposalExecutionReceipt> = {}
      await Promise.all(
        caseNumbers.map(async caseNumber => {
          const scope = JSON.stringify(['geely-proposal', expectedOrigin, expectedOperator, caseNumber])
          try {
            const head = await host.journal({ slot: 'workflow-write', scope, op: 'get' })
            const rec = isRecord(head.payload) ? head.payload : null
            if (!rec) return
            const state = typeof rec.state === 'string' ? rec.state : ''
            const progress = isRecord(rec.progress) ? rec.progress : null
            const applyId = typeof progress?.applyId === 'string' ? progress.applyId : undefined
            const applyCaseId = typeof progress?.applyCaseId === 'string' ? progress.applyCaseId : undefined
            const caseVolume = typeof progress?.caseVolume === 'string' ? progress.caseVolume : undefined
            const atMs = typeof rec.at === 'number' ? rec.at : Date.now()
            const finishedAt = new Date(atMs).toISOString()

            if (state === 'completed') {
              receipts[caseNumber] = {
                caseNumber,
                status: 'created',
                originState: 'unverified',
                steps: [{ name: 'WAL 状态同步', ok: true, detail: caseVolume || applyId || '已完成' }],
                finishedAt,
                applyId,
                applyCaseId,
                caseVolume,
                easyOrigin: expectedOrigin,
                writeStarted: true,
                retryable: false,
              }

            } else if (state === 'not-sent' && progress?.originState === 'removed') {
              receipts[caseNumber] = {
                caseNumber,
                status: 'failed',
                originState: 'removed',
                confirmedAbsent: true,
                steps: [],
                finishedAt,
                easyOrigin: expectedOrigin,
                writeStarted: false,
                retryable: true,
              }
            } else if (state === 'pending' && progress?.writeStarted !== false) {
              receipts[caseNumber] = {
                caseNumber,
                status: 'pending_verification',
                originState: 'unverified',
                steps: [],
                finishedAt,
                error: '上次建案写入结果未确认，请点击「核验回执」或「断点续传」。',
                applyId,
                applyCaseId,
                caseVolume,
                easyOrigin: expectedOrigin,
                writeStarted: true,
                retryable: false,
                canResume: true,
              }
            }
          } catch {
            // ignore individual WAL read error during passive sync
          }
        })
      )
      const createdWithApplyId: Array<{
        caseNumber: string
        applyId: string
        wasCompletedInWal: boolean
        hadSubmitWal: boolean
        submitWalRevision: number
      }> = []
      await Promise.all(
        Object.entries(receipts).map(async ([cn, receipt]) => {
          if (receipt.status !== 'created' || !receipt.applyId) return
          const applyId = receipt.applyId.trim()
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(applyId)) return
          let wasCompletedInWal = false
          let hadSubmitWal = false
          let submitWalRevision = 0
          try {
            const subScope = JSON.stringify(['geely-proposal-submit', expectedOrigin, expectedOperator, applyId.toLowerCase()])
            const subHead = await host.journal({ slot: 'workflow-write', scope: subScope, op: 'get' })
            const subRec = isRecord(subHead.payload) ? subHead.payload : null
            submitWalRevision = subHead.revision ?? 0
            if (subRec) {
              hadSubmitWal = true
              if (subRec.state === 'completed') {
                wasCompletedInWal = true
              }
            }
          } catch {
            // ignore individual submit-WAL read error
          }
          createdWithApplyId.push({ caseNumber: cn, applyId, wasCompletedInWal, hadSubmitWal, submitWalRevision })
        })
      )
      const flowMap: Record<string, { submitted: boolean; nodeLabel: string }> = {}
      if (createdWithApplyId.length > 0 && ctx.easyTabId != null && host.allowsEasyOrigin(expectedOrigin)) {
        try {
          const checkRes = await host.executeScript({
            target: { tabId: ctx.easyTabId, frameIds: [0] },
            world: 'MAIN',
            func: runGeelyEasyCheckFlowStatesPageWorld,
            args: [createdWithApplyId.map(x => x.applyId)],
          })
          if (isRecord(checkRes[0]?.result)) {
            Object.assign(flowMap, checkRes[0].result as Record<string, { submitted: boolean; nodeLabel: string }>)
          }
        } catch {
          // fail safe: fall back to local submit WAL state below
        }
      }
      for (const entry of createdWithApplyId) {
        const receipt = receipts[entry.caseNumber]
        if (!receipt) continue
        const hit = flowMap[entry.applyId]
        if (hit) {
          receipt.flowSubmitted = hit.submitted
          receipt.flowSubmitLabel = hit.nodeLabel
          const subScope = JSON.stringify(['geely-proposal-submit', expectedOrigin, expectedOperator, entry.applyId.toLowerCase()])
          if (hit.submitted && !entry.wasCompletedInWal) {
            try {
              await host.journal({
                slot: 'workflow-write',
                scope: subScope,
                op: 'put',
                expectedRevision: entry.submitWalRevision,
                payload: {
                  step: 'submit-flow',
                  at: Date.now(),
                  state: 'completed',
                  progress: { phase: 'completed', writeStarted: true, applyId: entry.applyId, caseNumber: entry.caseNumber },
                },
              })
            } catch {
              // ignore backfill error
            }
          } else if (!hit.submitted && entry.hadSubmitWal) {
            try {
              await host.journal({
                slot: 'workflow-write',
                scope: subScope,
                op: 'put',
                expectedRevision: entry.submitWalRevision,
                payload: {
                  step: 'submit-flow',
                  at: Date.now(),
                  state: 'not-sent',
                  progress: { phase: 'init', writeStarted: false, applyId: entry.applyId, caseNumber: entry.caseNumber },
                },
              })
            } catch {
              // ignore reset error
            }
          }
        } else if (entry.wasCompletedInWal) {
          receipt.flowSubmitted = true
          receipt.flowSubmitLabel = receipt.flowSubmitLabel || '已提审'
        }
      }
      return { ok: true, easyOrigin: expectedOrigin, receipts } satisfies GeelySyncWalStatesReply
    }

    if (message.action === 'listWalHistory') {
      const ctx = await getFreshConnectionContext()
      if (ctx.sessionStatus !== 'authenticated' || !ctx.operatorId || !ctx.easyOrigin) {
        return { ok: true, easyOrigin: '', items: [] } satisfies GeelyListWalHistoryReply
      }
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const res = await host.journal({ slot: 'workflow-write', op: 'heads' })
      const heads = Array.isArray(res.payload) ? res.payload : []
      const items: GeelyWalHistoryItem[] = []
      for (const rawHead of heads) {
        if (!isRecord(rawHead) || typeof rawHead.scope !== 'string') continue
        let parsedScope: unknown
        try {
          parsedScope = JSON.parse(rawHead.scope)
        } catch {
          continue
        }
        if (
          !Array.isArray(parsedScope) ||
          parsedScope.length !== 4 ||
          parsedScope[0] !== 'geely-proposal' ||
          parsedScope[1] !== expectedOrigin ||
          typeof parsedScope[2] !== 'string' ||
          parsedScope[2].toLowerCase() !== expectedOperator ||
          typeof parsedScope[3] !== 'string' ||
          !/^JL\d{6}$/i.test(parsedScope[3])
        ) {
          continue
        }
        const rec = isRecord(rawHead.payload) ? rawHead.payload : null
        if (!rec) continue
        const state = typeof rec.state === 'string' ? rec.state : ''
        const progress = isRecord(rec.progress) ? rec.progress : null
        let status: GeelyWalHistoryItem['status'] | null = null
        if (state === 'completed') {
          status = 'created'
        } else if (state === 'pending' && progress?.writeStarted !== false) {
          status = 'pending_verification'
        }
        if (!status) continue
        const applyId = typeof progress?.applyId === 'string' && progress.applyId ? progress.applyId : undefined
        const applyCaseId =
          typeof progress?.applyCaseId === 'string' && progress.applyCaseId ? progress.applyCaseId : undefined
        const caseVolume =
          typeof progress?.caseVolume === 'string' && progress.caseVolume ? progress.caseVolume : undefined
        const lastStep = typeof progress?.lastStep === 'string' && progress.lastStep ? progress.lastStep : undefined
        const updatedAt =
          typeof rec.at === 'number'
            ? new Date(rec.at).toISOString()
            : typeof rawHead.at === 'string'
              ? rawHead.at
              : ''
        items.push({
          caseNumber: parsedScope[3].toUpperCase(),
          status,
          applyId,
          applyCaseId,
          caseVolume,
          easyOrigin: expectedOrigin,
          updatedAt,
          lastStep,
        })
      }
      items.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      return { ok: true, easyOrigin: expectedOrigin, items } satisfies GeelyListWalHistoryReply
    }

    if (message.action === 'openEasyProposal') {
      const ctx = await getFreshConnectionContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法打开 EASY 提案页。' } satisfies GeelyOpenEasyProposalReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在当前客户模式允许范围内。' } satisfies GeelyOpenEasyProposalReply
      }
      const applyId = typeof message.applyId === 'string' ? message.applyId.trim() : ''
      if (!applyId) {
        return { ok: false, error: '缺少 apply_id，无法打开 EASY 提案页。' } satisfies GeelyOpenEasyProposalReply
      }
      const title = typeof message.title === 'string' ? message.title.trim() : ''
      if (/^JL\d{6}$/i.test(title)) {
        const results = await host.executeScript({
          target: { tabId: ctx.easyTabId, frameIds: [0] },
          world: 'MAIN',
          func: runGeelyEasyInspectProposalPageWorld,
          args: [applyId, title],
        })
        const report = results[0]?.result as Awaited<ReturnType<typeof runGeelyEasyInspectProposalPageWorld>> | undefined
        if (!report?.ok) {
          return { ok: false, error: report?.error || '打开前未能核验 EASY 提案。' } satisfies GeelyOpenEasyProposalReply
        }
        if (!report.state.proposalExists) {
          return { ok: false, error: '原提案已不存在，请重新核验建案状态。', needsVerification: true } satisfies GeelyOpenEasyProposalReply
        }
      }
      const caseTypeId = typeof message.caseTypeId === 'string' ? message.caseTypeId.trim() : ''
      const execResults = await host.executeScript({
        target: { tabId: ctx.easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runGeelyEasyOpenProposalTabPageWorld,
        args: [applyId, title, caseTypeId],
      })
      const reply = execResults[0]?.result as { ok: true } | { ok: false; error: string } | undefined
      if (!reply?.ok) {
        return { ok: false, error: reply?.error || '打开 EASY 提案页失败。' } satisfies GeelyOpenEasyProposalReply
      }
      await host.focusTab?.(ctx.easyTabId)
      return { ok: true } satisfies GeelyOpenEasyProposalReply
    }

    if (message.action === 'openEasyCase') {
      const ctx = await getFreshConnectionContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法打开 EASY 案件页。' } satisfies GeelyOpenEasyCaseReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在当前客户模式允许范围内。' } satisfies GeelyOpenEasyCaseReply
      }
      const caseId = typeof message.caseId === 'string' ? message.caseId.trim() : ''
      if (!caseId) {
        return { ok: false, error: '缺少 case_id，无法打开 EASY 案件页。' } satisfies GeelyOpenEasyCaseReply
      }
      const caseVolume = typeof message.caseVolume === 'string' ? message.caseVolume.trim() : ''
      const caseNumber = typeof message.caseNumber === 'string' ? message.caseNumber.trim() : ''
      const patentTitle = typeof message.patentTitle === 'string' ? message.patentTitle.trim() : ''
      const execResults = await host.executeScript({
        target: { tabId: ctx.easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runGeelyEasyOpenCaseTabPageWorld,
        args: [{ caseId, caseVolume, caseNumber, patentTitle }],
      })
      const reply = execResults[0]?.result as { ok: true } | { ok: false; error: string } | undefined
      if (!reply?.ok) {
        return { ok: false, error: reply?.error || '打开 EASY 案件页失败。' } satisfies GeelyOpenEasyCaseReply
      }
      await host.focusTab?.(ctx.easyTabId)
      return { ok: true } satisfies GeelyOpenEasyCaseReply
    }

    if (message.action === 'inspectGeelyFilingCase') {
      const caseNumber = typeof message.caseNumber === 'string' ? message.caseNumber : ''
      return business.inspectFilingCase(caseNumber)
    }

    if (message.action === 'executeGeelyFilingSync') {
      const p = isRecord(message.payload) ? message.payload : null
      if (!p || typeof p.caseNumber !== 'string' || typeof p.caseId !== 'string') {
        return { ok: false, error: '回填参数不完整。' }
      }
      return business.executeFilingSync(p as unknown as GeelyFilingSyncPayload)
    }

    if (message.action === 'inspectGeelyGrantCase') {
      const caseNumber = typeof message.caseNumber === 'string' ? message.caseNumber : ''
      return business.inspectGrantCase(caseNumber)
    }

    if (message.action === 'syncGeelyFilingWalStates') {
      const list = Array.isArray(message.caseNumbers)
        ? message.caseNumbers.filter((x): x is string => typeof x === 'string')
        : []
      return business.syncFilingWalStates(list)
    }

    if (message.action === 'probeActiveProposals') {
      const ctx = await getFreshConnectionContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法查询在途提案。' } satisfies GeelyProbeActiveProposalsReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在当前客户模式允许范围内。' } satisfies GeelyProbeActiveProposalsReply
      }
      const rawItems = Array.isArray(message.items) ? message.items : []
      const cleanItems = rawItems
        .filter((x): x is { caseNumber: string; patentName: string } =>
          isRecord(x) && typeof x.caseNumber === 'string' && typeof x.patentName === 'string'
        )
        .map(x => ({ caseNumber: x.caseNumber.trim(), patentName: x.patentName.trim() }))
        .filter(x => x.caseNumber && x.patentName)
      if (cleanItems.length === 0) {
        return { ok: true, hits: {} } satisfies GeelyProbeActiveProposalsReply
      }
      try {
        const scriptResults = await host.executeScript({
          target: { tabId: ctx.easyTabId, frameIds: [0] },
          world: 'MAIN',
          func: runGeelyEasyProbeActiveProposalsPageWorld,
          args: [cleanItems],
        })
        const reply = scriptResults[0]?.result as GeelyProbeActiveProposalsReply | undefined
        if (!reply) {
          return { ok: false, error: 'EASY 页面未返回在途提案查重结果。' } satisfies GeelyProbeActiveProposalsReply
        }
        return reply
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '查询在途提案失败。',
        } satisfies GeelyProbeActiveProposalsReply
      }
    }

    if (message.action === 'submitProposalFlow') {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截吉利提案提审。', pendingVerification: false } satisfies GeelyProposalFlowSubmitReply
      }
      const ctx = await getFreshConnectionContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法提审。', pendingVerification: false } satisfies GeelyProposalFlowSubmitReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。', pendingVerification: false } satisfies GeelyProposalFlowSubmitReply
      }
      const applyId = typeof message.applyId === 'string' ? message.applyId.trim() : ''
      const caseNumber = typeof message.caseNumber === 'string' ? message.caseNumber.trim() : ''
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(applyId)) {
        return { ok: false, error: 'apply_id 无效，无法提审。', pendingVerification: false } satisfies GeelyProposalFlowSubmitReply
      }
      const rawOpts = isRecord(message.options) ? message.options : {}
      const options: GeelyProposalFlowSubmitOptions = {
        reviewerId: typeof rawOpts.reviewerId === 'string' ? rawOpts.reviewerId.trim() : '',
        reviewerName: typeof rawOpts.reviewerName === 'string' ? rawOpts.reviewerName.trim() : '',
        urgencyId: typeof rawOpts.urgencyId === 'string' ? rawOpts.urgencyId.trim() : '',
        remark: typeof rawOpts.remark === 'string' ? rawOpts.remark.trim() : '',
      }
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const easyTabId = ctx.easyTabId
      const scope = JSON.stringify(['geely-proposal-submit', expectedOrigin, expectedOperator, applyId.toLowerCase()])
      const canDispatch = () => {
        const latest = host.getConnectionContext()
        return (
          host.isWriteSwitchOpen() &&
          latest.sessionStatus === 'authenticated' &&
          latest.easyOrigin === expectedOrigin &&
          latest.operatorId.toLowerCase() === expectedOperator &&
          latest.easyTabId === easyTabId
        )
      }
      try {
        const { reply } = await submitFlowWal.run(
          scope,
          true,
          'submit-flow',
          canDispatch,
          async checkpoint => {
            await checkpoint({ phase: 'submitting', writeStarted: true, applyId, caseNumber })
            const results = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runGeelyEasySubmitProposalFlowPageWorld,
              args: [applyId, options],
            })
            const raw = results[0]?.result as GeelyProposalFlowSubmitReply | undefined
            if (raw) {
              if (raw.ok && raw.submitted) {
                await checkpoint({ phase: 'completed', writeStarted: true, applyId, caseNumber })
              }
              return { reply: raw }
            }
            return {
              reply: {
                ok: false,
                applyId,
                submitted: false,
                pendingVerification: true,
                error: 'EASY 页面未返回提审结果，请到 EASY 核对流程状态。',
              },
            }
          },
          {
            initial: { phase: 'init', writeStarted: false, applyId, caseNumber },
            canResume: (v): v is { phase: 'init' | 'submitting' | 'completed'; writeStarted: boolean; applyId: string; caseNumber: string } =>
              isRecord(v) && v.writeStarted === false,
          }
        )
        return reply
      } catch (err) {
        return {
          ok: false,
          applyId,
          submitted: false,
          pendingVerification: true,
          error: err instanceof Error ? err.message : '提审异常。',
        } satisfies GeelyProposalFlowSubmitReply
      }
    }

    return { ok: false, error: '不支持的吉利自动化操作。' }
  }
}
