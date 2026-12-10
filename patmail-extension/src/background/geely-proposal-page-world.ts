import type { RecoveryTransport } from '../recovery/client'
import type { EasyConnectionContext } from '../shared/connection'
import {
  GEELY_AUTOMATION_CHANNEL,
  type GeelyExmailCandidate,
  type GeelyExmailFetchItem,
  type GeelyExecuteProposalReply,
  type GeelyExecutionStep,
  type GeelyFetchExmailMailsReply,
  type GeelyListExmailBatchReply,
  type GeelyListExmailTabsReply,
  type GeelyProposalExecutionReceipt,
  type GeelyProposalSubmitPayload,
  type GeelyReadExmailBodiesReply,
  type GeelyScanExmailMailsReply,
  type GeelyUploadFilePayload,
} from '../shared/geely-proposal-channel'
import { isRecord } from '../shared/guards'
import { WorkflowWal } from '../workflow/wal'

const APP_PATH = '/app.html'
const EXMAIL_ORIGIN = 'https://exmail.qq.com'

class GeelyProposalWal extends WorkflowWal<{ receipt: GeelyProposalExecutionReceipt }> {
  protected completed({ receipt }: { receipt: GeelyProposalExecutionReceipt }): boolean {
    return receipt.status === 'created'
  }
}

export interface GeelyAutomationHost {
  extensionId: string
  journal: RecoveryTransport
  getConnectionContext(): EasyConnectionContext
  isWriteSwitchOpen(): boolean
  allowsEasyOrigin(origin: string): boolean
  queryTabs(): Promise<Array<{ id?: number; title?: string; url?: string }>>
  getTab(tabId: number): Promise<{ id?: number; title?: string; url?: string }>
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
    let lastError: unknown = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const resp = await fetch(url, { credentials: 'include' })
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
        lastError = err
        if (err instanceof Error && err.message.includes('登录态已过期')) {
          throw err
        }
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
          out.push({ mailid, fa, subject })
        }
        return out
      }

      const page0 = await fetchDecodedHtml(searchUrl(0))
      if (!page0.ok) {
        results.push({ caseNumber, ok: false, subject: '', bodyText: '', error: `企业邮搜索接口 HTTP ${page0.status}` })
        continue
      }
      let allRows = parseListRows(page0.html)
      const hasSubjectHit = (rows: CandidateRow[]) =>
        rows.some(r => r.subject.toUpperCase().includes(caseNumber))

      if (allRows.length > 0 && !hasSubjectHit(allRows)) {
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
      const candidates = [...tier1, ...tier2, ...tier3]

      if (!candidates.length) {
        results.push({
          caseNumber,
          ok: false,
          subject: '',
          bodyText: '',
          error: `未找到包含 ${caseNumber} 的委托邮件`,
        })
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
        fetchedItem = {
          caseNumber,
          ok: true,
          subject: displaySubject,
          bodyText: [`主题：${displaySubject}`, bodyText].filter(Boolean).join('\n'),
        }
        break
      }

      results.push(
        fetchedItem ?? {
          caseNumber,
          ok: false,
          subject: '',
          bodyText: '',
          error: `未找到包含 ${caseNumber} 的委托邮件`,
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
    let lastError: unknown = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const resp = await fetch(url, { credentials: 'include' })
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
        lastError = err
        if (err instanceof Error && err.message.includes('登录态已过期')) {
          throw err
        }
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
export async function runGeelyExmailListBatchPageWorld(
  keyword: string,
  senderFilter: string,
  startPage: number,
  pageCount: number,
  dateStart = '',
  dateEnd = ''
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
    let lastError: unknown = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const resp = await fetch(url, { credentials: 'include' })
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
        lastError = err
        if (err instanceof Error && err.message.includes('登录态已过期')) {
          throw err
        }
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
      `&subject=${encodeURIComponent(searchQuery)}` +
      `&sender=${encodeURIComponent(searchQuery)}` +
      `&receiver=${encodeURIComponent(searchQuery)}` +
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
          if (Number.isFinite(parsed) && parsed > 0) {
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
    let lastError: unknown = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const resp = await fetch(url, { credentials: 'include' })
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
        lastError = err
        if (err instanceof Error && err.message.includes('登录态已过期')) {
          throw err
        }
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
 * Injected into an authenticated EASY tab MAIN world to execute Geely proposal creation.
 * Must stay completely self-contained (zero module-scope closures).
 */
export async function runGeelyEasyProposalPageWorld(
  payload: GeelyProposalSubmitPayload,
  uploadFile: GeelyUploadFilePayload | null
): Promise<GeelyExecuteProposalReply> {
  const steps: GeelyExecutionStep[] = []
  const nowIso = () => new Date().toISOString()

  const failReceipt = (error: string): GeelyExecuteProposalReply => ({
    ok: false,
    error,
    receipt: {
      caseNumber: payload.caseNumber,
      status: 'failed',
      steps,
      finishedAt: nowIso(),
      error,
    },
  })

  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}

  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []

  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''

  const postForm = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    const resp = await fetch(`/AjaxServers/${ashx}`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: new URLSearchParams(params).toString(),
    })
    if (!resp.ok) {
      throw new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) HTTP ${resp.status}`)
    }
    const json = asRec(await resp.json())
    const ci = asRec(json.ClientInfo)
    if (ci.IsLogin === false) {
      throw new Error('EASY 登录态已失效，请重新登录后重试。')
    }
    return json
  }

  const assertResult = (data: Record<string, unknown>, label: string): void => {
    const ci = asRec(data.ClientInfo)
    if (ci.Result === false || ci.Status === false) {
      const msg = typeof ci.Message === 'string' && ci.Message.trim() ? ci.Message.trim() : '服务端返回失败'
      throw new Error(`${label}失败：${msg}`)
    }
  }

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

  try {
    // 1a. Fetch basic dictionary + GUID + user list dynamically from logged-in EASY
    const [guidRes, basicRes, userRes] = await Promise.all([
      postForm('PatentAction.ashx', { Call: 'GetGUID' }),
      postForm('CaseInfo.ashx', { Call: 'IPGetBasicData' }),
      postForm('Common.ashx', { Call: 'GetUserInfo' }),
    ])

    const applyId = asText(guidRes.NEWGUID).trim()
    if (!applyId) return failReceipt('获取提案 GUID 失败（GetGUID 未返回 NEWGUID）。')

    const caseTypes = asArr(basicRes.CaseType ?? basicRes.caseType)
    const patentCaseType =
      caseTypes.find(c => asText(c.code).trim() === 'P') ??
      caseTypes.find(c => asText(c.text_zh_cn ?? c.name).trim() === '专利')
    const patentCaseTypeId = asText(patentCaseType?.id ?? patentCaseType?.value).trim()
    if (!patentCaseTypeId) {
      return failReceipt('当前 EASY 系统基础字典中未找到案件类型「专利」。')
    }

    // 1b. Fetch case-type-scoped customer, init data, business type, and file types
    const [custRes, initRes, bussRes, fileTypeRes] = await Promise.all([
      postForm('PatentAction.ashx', {
        Call: 'LoadCustomer',
        Key: '浙江吉利控股集团',
        case_type_id: patentCaseTypeId,
      }),
      postForm('PatentAction.ashx', { Call: 'Initalization', case_type_id: patentCaseTypeId }),
      postForm('Common.ashx', { Call: 'LoadBusinessType', Key: '', Case_type: patentCaseTypeId }),
      uploadFile
        ? postForm('Common.ashx', {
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
    const customerId = asText(geelyCustomer?.id).trim()
    if (!customerId) return failReceipt('未在当前 EASY 系统查询到客户「浙江吉利控股集团」。')

    const bussList = asArr(bussRes.businesstype)
    const cpBuss = bussList.find(b => b.code === 'CP' || b.name === '普通新申请') ?? bussList[0]
    const businessTypeId = asText(cpBuss?.id ?? cpBuss?.value).trim()
    if (!businessTypeId) {
      return failReceipt('当前 EASY 系统未返回业务类型列表。')
    }

    const applyTypes = [...asArr(basicRes.ApplyType), ...asArr(initRes.ApplyType)].filter(
      a => !a.case_type_id || asText(a.case_type_id) === patentCaseTypeId
    )
    let resolvedApplyTypeId = payload.applyTypeId.trim()
    if (!resolvedApplyTypeId) {
      const targetPatentType = payload.patentType.trim() || '发明'
      const matchedApply =
        applyTypes.find(a => asText(a.text_zh_cn ?? a.name).trim() === targetPatentType) ??
        applyTypes.find(a => asText(a.text_zh_cn ?? a.name).trim() === '发明') ??
        applyTypes[0]
      resolvedApplyTypeId = asText(matchedApply?.id ?? matchedApply?.value).trim()
    }
    if (!resolvedApplyTypeId) {
      return failReceipt(`当前 EASY 系统未找到申请类型「${payload.patentType || '发明'}」。`)
    }

    const rawCtrlProcs = [...asArr(initRes.CtrlProc), ...asArr(basicRes.CtrlProc)]
    const ctrlProcs = rawCtrlProcs.filter(
      p => !p.case_type_id || asText(p.case_type_id) === patentCaseTypeId
    )
    const userList = asArr(userRes.UserList)

    let jdsFileTypeId = ''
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
        return failReceipt('当前 EASY 系统未找到文件类型「技术交底书」。')
      }
    }

    steps.push({ name: '初始化提案与基础字典', ok: true, detail: applyId })

    // 2. Create main proposal (SaveApplyInfo, isNew = 'true')
    const createMainRes = await postForm('PatentAction.ashx', {
      Call: 'SaveApplyInfo',
      KeyColumn: 'apply_id',
      case_type_id: patentCaseTypeId,
      isNew: 'true',
      Element: buildElementXml('a_apply_info', 'apply_id', applyId, {
        case_type_id: patentCaseTypeId,
        apply_name: payload.patentName,
        customer_id: customerId,
        exist_technical_submission: 'true',
      }),
    })
    assertResult(createMainRes, '创建提案主表')
    steps.push({ name: '创建提案主表', ok: true, detail: payload.patentName })

    // 3. Bind or create contacts (IPR经办人 & 技术联系人)
    let cachedContactTypes: Record<string, unknown>[] | null = null
    const resolveContactTypeId = async (label: 'IPR经办人' | '技术联系人'): Promise<string> => {
      if (!cachedContactTypes) {
        const initContactRes = await postForm('Customer.ashx', { Call: 'ContactInit' })
        cachedContactTypes = asArr(initContactRes.contacttype ?? initContactRes.ContactType)
      }
      const hit =
        cachedContactTypes.find(t => asText(t.text_zh_cn ?? t.name).trim() === label) ??
        cachedContactTypes.find(t => asText(t.text_zh_cn ?? t.name).includes(label))
      return asText(hit?.value ?? hit?.id).trim()
    }

    const findContactId = (rows: Record<string, unknown>[], name: string, phone: string): string => {
      const hasPhone = Boolean(phone && phone !== '/')
      const exactWithPhone = hasPhone
        ? rows.find(r => asText(r.contact_name).trim() === name && asText(r.mobile).includes(phone))
        : undefined
      const exactName = rows.find(r => asText(r.contact_name).trim() === name)
      const partialName = rows.find(r => asText(r.contact_name).includes(name))
      return asText((exactWithPhone ?? exactName ?? partialName)?.contact_id).trim()
    }

    const bindOrCreateContact = async (
      contact: { name: string; phone: string; email: string },
      label: 'IPR经办人' | '技术联系人'
    ): Promise<string> => {
      const name = contact.name.trim()
      if (!name) return '未提供'

      const searchRes = await postForm('PatentAction.ashx', {
        Call: 'SearchContact',
        cust_id: customerId,
        SearchKey: name,
        PageIndex: '1',
        PageSize: '50',
      })
      let contactId = findContactId(asArr(searchRes.TableRows), name, contact.phone.trim())

      if (!contactId) {
        const contactTypeId = await resolveContactTypeId(label)
        const saveRes = await postForm('Customer.ashx', {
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
        contactId = asText(saveRes.contact_id ?? saveRes.NEWGUID).trim()
        if (!contactId) {
          const retryRes = await postForm('PatentAction.ashx', {
            Call: 'SearchContact',
            cust_id: customerId,
            SearchKey: name,
            PageIndex: '1',
            PageSize: '50',
          })
          contactId = findContactId(asArr(retryRes.TableRows), name, contact.phone.trim())
        }
        if (!contactId) {
          throw new Error(`新建${label}「${name}」后未能获取 contact_id。`)
        }
      }

      const addRes = await postForm('PatentAction.ashx', {
        Call: 'AddContact',
        contactid: contactId,
        applyid: applyId,
      })
      assertResult(addRes, `绑定${label}(${name})`)
      return name
    }

    const engDetail = await bindOrCreateContact(payload.engineer, 'IPR经办人')
    steps.push({ name: '绑定 IPR 经办人', ok: true, detail: engDetail })

    const techDetail = await bindOrCreateContact(payload.technical, '技术联系人')
    steps.push({ name: '绑定技术联系人', ok: true, detail: techDetail })

    // 4. Bind or create inventors
    const cleanInventors = payload.inventorNames.map(n => n.trim()).filter(Boolean)
    if (cleanInventors.length > 0) {
      const searchInventorExact = async (invName: string): Promise<string> => {
        for (let page = 1; page <= 5; page += 1) {
          const res = await postForm('PatentAction.ashx', {
            Call: 'SearchInevntor',
            cust_id: customerId,
            SearchKey: invName,
            PageIndex: String(page),
            PageSize: '50',
          })
          const rows = asArr(res.TableRows)
          const hit = rows.find(r => asText(r.inventor_name_cn).trim() === invName)
          if (hit?.inventor_id) return asText(hit.inventor_id).trim()
          if (rows.length < 50) break
        }
        return ''
      }

      for (const invName of cleanInventors) {
        let inventorId = await searchInventorExact(invName)
        if (!inventorId) {
          const saveInvRes = await postForm('Customer.ashx', {
            Call: 'SaveInventorInfo',
            customer_id: customerId,
            inventor_id: '',
            inventor_name_cn: invName,
            country_id: 'CN',
          })
          assertResult(saveInvRes, `新建发明人(${invName})`)
          inventorId = asText(saveInvRes.inventor_id ?? saveInvRes.NEWGUID).trim()
          if (!inventorId) {
            inventorId = await searchInventorExact(invName)
          }
          if (!inventorId) {
            throw new Error(`新建发明人「${invName}」后未能获取 inventor_id。`)
          }
        }
        const addInvRes = await postForm('PatentAction.ashx', {
          Call: 'AddInventor',
          inventor_id: inventorId,
          apply_id: applyId,
        })
        assertResult(addInvRes, `绑定发明人(${invName})`)
      }
      steps.push({ name: '绑定发明人', ok: true, detail: cleanInventors.join('、') })
    }

    // 5. Bind applicant
    const appName = payload.applicantName.trim()
    if (appName) {
      const appRes = await postForm('PatentAction.ashx', {
        Call: 'Selectapplicant',
        cust_id: customerId,
        case_type_id: patentCaseTypeId,
        SearchKey: appName,
        PageIndex: '1',
        PageSize: '50',
      })
      const appRows = asArr(appRes.TableRows)
      const matchedApp =
        appRows.find(r => asText(r.applicant_name_cn).trim() === appName) ?? appRows[0]
      const applicantId = asText(matchedApp?.applicant_id).trim()
      if (!applicantId) {
        return failReceipt(`未在 EASY 查询到申请人「${appName}」。`)
      }
      const addAppRes = await postForm('PatentAction.ashx', {
        Call: 'AddApplicant',
        applicantid: applicantId,
        applyid: applyId,
      })
      assertResult(addAppRes, `绑定申请人(${appName})`)
      steps.push({ name: '绑定申请人', ok: true, detail: appName })
    }

    // 6. Create sub-case (InitNewApplyCase + SaveUndertaker + GetUserDeptInfo + SaveApplyCase)
    const initCaseRes = await postForm('PatentAction.ashx', {
      Call: 'InitNewApplyCase',
      apply_id: applyId,
    })
    const applyCaseId = asText(initCaseRes.NEWGUID).trim()
    const caseId = asText(initCaseRes.GUIDTWO).trim()
    let chargeDeptId = asText(initCaseRes.dept_id).trim()
    if (!applyCaseId) {
      return failReceipt('初始化子案失败（InitNewApplyCase 未返回 NEWGUID）。')
    }

    const agentQuery = payload.resolvedAgent.trim()
    if (agentQuery) {
      const agentUser =
        userList.find(u => asText(u.name).trim() === agentQuery) ??
        userList.find(u => asText(u.name).includes(agentQuery))
      if (agentUser?.id) {
        const agentId = asText(agentUser.id).trim()
        const underRes = await postForm('PatentAction.ashx', {
          Call: 'SaveUndertaker',
          objid: applyCaseId,
          Undertaker: agentId,
        })
        assertResult(underRes, `设置承办人(${agentQuery})`)

        const deptRes = await postForm('PatentAction.ashx', {
          Call: 'GetUserDeptInfo',
          user_id: agentId,
        })
        const deptInfo = asRec(deptRes.DeptInfo)
        const resolvedDeptId = asText(deptInfo.dept_id ?? agentUser.dept_id).trim()
        if (resolvedDeptId) chargeDeptId = resolvedDeptId
      }
    }

    const matchedProc = payload.procMode.allocate
      ? ctrlProcs.find(
          p => asText(p.text_zh_cn).trim() === payload.procMode.procName || asText(p.name).trim() === payload.procMode.procName
        )
      : ctrlProcs.find(p => asText(p.text_zh_cn ?? p.name).trim() === '新申请') ?? ctrlProcs[0]

    const ctrlProcId = asText(matchedProc?.id ?? matchedProc?.ctrl_proc_id ?? matchedProc?.value).trim()
    if (payload.procMode.allocate && !ctrlProcId) {
      return failReceipt(`当前 EASY 系统未找到处理事项「${payload.procMode.procName}」。`)
    }

    const saveCaseRes = await postForm('PatentAction.ashx', {
      Call: 'SaveApplyCase',
      KeyColumn: 'apply_case_id',
      agency_fee_rule: 'AX',
      third_fee_rule: '',
      Element: buildElementXml('a_apply_case_list', 'apply_case_id', applyCaseId, {
        apply_id: applyId,
        case_id: caseId,
        case_name: payload.patentName,
        customer_volume: payload.caseNumber,
        country_id: 'CN',
        business_type_id: businessTypeId,
        apply_type_id: resolvedApplyTypeId,
        charge_dept_id: chargeDeptId,
        ctrl_proc_id: ctrlProcId,
        is_allocate: payload.procMode.allocate ? 'true' : 'false',
        cus_due_date: payload.dueDate,
        int_due_date: payload.dueDate,
        remark: payload.remark,
        is_request_das: 'true',
        agency_fee_rule: 'AX',
      }),
    })
    assertResult(saveCaseRes, '保存子案信息')
    steps.push({ name: '新增并保存子案', ok: true, detail: `${payload.caseNumber} (${payload.procMode.procName})` })

    // 7. Optional disclosure file upload
    if (uploadFile) {
      const bin = atob(uploadFile.base64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
      const fileObj = new File([bytes], uploadFile.name, {
        type: uploadFile.mimeType || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      })
      const form = new FormData()
      form.append('Files[]', fileObj)
      form.append('Call', 'MUpload')
      form.append('objid', applyId)
      form.append(`file_type_${uploadFile.name.replaceAll('&amp;', '')}`, jdsFileTypeId)
      form.append('log_model', 'APPLY')
      form.append('apply_name', payload.patentName)
      form.append('val_type', '')
      form.append('flow_node_id', '')

      const upResp = await fetch('/AjaxServers/UploadFile.ashx?Call=MUpload', {
        method: 'POST',
        credentials: 'include',
        body: form,
      })
      if (!upResp.ok) {
        return failReceipt(`上传技术交底书失败：HTTP ${upResp.status}`)
      }
      const upText = await upResp.text()
      if (!upText.includes('True')) {
        const reason = upText.includes('あ') ? upText.split('あ')[1] : upText
        return failReceipt(`上传技术交底书失败：${reason}`)
      }
      steps.push({ name: '上传技术交底书', ok: true, detail: uploadFile.name })
    }

    // 8. Final main proposal save
    const finalSaveRes = await postForm('PatentAction.ashx', {
      Call: 'SaveApplyInfo',
      KeyColumn: 'apply_id',
      case_type_id: patentCaseTypeId,
      Element: buildElementXml('a_apply_info', 'apply_id', applyId, {
        apply_name: payload.patentName,
        customer_id: customerId,
        exist_technical_submission: 'true',
      }),
    })
    assertResult(finalSaveRes, '主提案最终保存')
    steps.push({ name: '主提案最终保存', ok: true, detail: applyId })

    return {
      ok: true,
      receipt: {
        caseNumber: payload.caseNumber,
        status: 'created',
        steps,
        finishedAt: nowIso(),
      },
    }
  } catch (error: unknown) {
    return failReceipt(error instanceof Error ? error.message : '吉利建案执行发生异常。')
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

  try {
    const resp = await fetch(`/cgi-bin/mail_list?sid=${encodeURIComponent(sid)}&folderid=1&page=0`, {
      credentials: 'include',
    })
    if (!resp.ok) return { authenticated: false }
    const html = await resp.text()
    const timedOut = /s=session_timeout|\/cgi-bin\/loginpage\b/i.test(html)
    return { authenticated: !timedOut }
  } catch {
    return { authenticated: false }
  }
}

export function createGeelyAutomationHandler(host: GeelyAutomationHost) {
  const wal = new GeelyProposalWal(host.journal)
  const EXMAIL_AUTH_TTL_MS = 15_000
  const exmailAuthCache = new Map<number, { url: string; authenticated: boolean; checkedAt: number }>()

  const invalidateExmailAuthIfExpired = (tabId: number, reply: unknown) => {
    if (isRecord(reply) && reply.ok === false && typeof reply.error === 'string' && reply.error.includes('登录态已过期')) {
      exmailAuthCache.delete(tabId)
    }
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

      try {
        const results = await host.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          func: runGeelyExmailListBatchPageWorld,
          args: [keyword, senderFilter, startPage, pageCount, dateStart, dateEnd],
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
      const ctx = host.getConnectionContext()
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

      try {
        const { receipt } = await wal.run(
          scope,
          true,
          'create-proposal',
          () => {
            const latest = host.getConnectionContext()
            return (
              host.isWriteSwitchOpen() &&
              latest.sessionStatus === 'authenticated' &&
              latest.easyOrigin === expectedOrigin &&
              latest.operatorId.toLowerCase() === expectedOperator &&
              latest.easyTabId === easyTabId
            )
          },
          async () => {
            const execResults = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runGeelyEasyProposalPageWorld,
              args: [item, uploadFile],
            })
            const rawReply = execResults[0]?.result as GeelyExecuteProposalReply | undefined
            if (rawReply?.receipt) {
              return { receipt: rawReply.receipt }
            }
            return {
              receipt: {
                caseNumber: item.caseNumber,
                status: 'failed',
                steps: [],
                finishedAt: new Date().toISOString(),
                error: rawReply && !rawReply.ok ? rawReply.error : 'EASY 页面未返回建案回执。',
              },
            }
          }
        )

        if (receipt.status === 'created') {
          return { ok: true, receipt } satisfies GeelyExecuteProposalReply
        }
        return { ok: false, error: receipt.error || '建案未完成', receipt } satisfies GeelyExecuteProposalReply
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : '吉利建案未能完成。'
        const status = /已完成/.test(msg) ? 'already_submitted' : 'failed'
        return {
          ok: false,
          error: msg,
          receipt: {
            caseNumber: item.caseNumber,
            status,
            steps: [],
            finishedAt: new Date().toISOString(),
            error: msg,
          },
        } satisfies GeelyExecuteProposalReply
      }
    }

    return { ok: false, error: '不支持的吉利自动化操作。' }
  }
}
