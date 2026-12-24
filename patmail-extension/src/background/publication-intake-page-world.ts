import { AGENT_FAILOVER_STATUS_KEY, getBuiltInVisionConfig, loadAgentConfig } from '../agent/config'
import { LlmError, chatCompletionMultimodal, chatCompletionMultimodalWithFallback, llmFailureKind, modelDialect, servedModel, type ChatWithFallbackOutcome } from '../agent/llm'
import {
  PUBLICATION_INTAKE_CHANNEL,
  type PublicationAnalyzeLlmReply,
  type PublicationExmailAttachmentRef,
  type PublicationExmailDetail,
  type PublicationExmailListRow,
  type PublicationFetchAttachmentReply,
  type PublicationListTabsReply,
  type PublicationReadMailReply,
  type PublicationScanListReply,
} from '../shared/publication-intake-channel'
import { buildPublicationLlmMessages, parsePublicationLlmJson } from '../workflow/publication-intake'

const APP_PATH = '/app.html'
const EXMAIL_ORIGIN = 'https://exmail.qq.com'

export interface PublicationIntakeHost {
  extensionId: string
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

/**
 * Self-contained MAIN world script for reading the currently opened email in exmail.qq.com mainFrame.
 * Zero module-scope closures allowed.
 */
export function runReadCurrentExmailPageWorld(): PublicationReadMailReply {
  try {
    const frame = document.getElementById('mainFrame') as HTMLIFrameElement | null
    const doc = frame?.contentDocument
    if (!doc) {
      return { ok: false, error: '未能读取企业邮主视图 iframe（mainFrame），请确认已登录腾讯企业邮。' }
    }
    const pathname = doc.location?.pathname || ''
    if (!pathname.includes('readmail')) {
      return { ok: false, error: '当前企业邮标签页未打开具体邮件，请先点开一封邮件后再试。' }
    }

    const cleanText = (el: Element | null): string => {
      if (!el) return ''
      const clone = el.cloneNode(true) as Element
      clone.querySelectorAll('script, style, noscript').forEach(node => node.remove())
      return (clone.textContent || '')
        .replace(/\u00a0/g, ' ')
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    }

    const subjectEl = doc.querySelector('#subject, .sub_title')
    const subject = (subjectEl?.textContent || doc.title || '').replace(/\s+/g, ' ').trim()

    let mailid = ''
    try {
      mailid = new URL(doc.location.href).searchParams.get('mailid') || ''
    } catch {
      /* ignore */
    }
    if (!mailid) mailid = `current-${Date.now()}`

    const extractSender = (root: Document): { sender: string; senderDomain: string } => {
      const toDomain = (raw: string): string => {
        const m = /@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(raw)
        return m ? m[1].toLowerCase() : ''
      }
      const fromTitle = Array.from(root.querySelectorAll('.addrtitle')).find(el =>
        /发件人|From/i.test(el.textContent || '')
      )
      const spanFromTitle = fromTitle?.parentElement?.querySelector<HTMLElement>('span[e]')
      const addrSpan = spanFromTitle ?? root.querySelector<HTMLElement>('span[t="1"][e]')
      if (addrSpan) {
        const email = (addrSpan.getAttribute('e') || '').trim()
        const name = (addrSpan.getAttribute('n') || '').replace(/[\s\u00a0]+/g, ' ').trim()
        if (email) {
          const sender = name && !name.includes(email) ? `${name} <${email}>` : email
          return { sender, senderDomain: toDomain(email) }
        }
      }
      const attrEl = root.querySelector<HTMLElement>('[mimefrom], [fromaddr]')
      const attrEmail = (attrEl?.getAttribute('mimefrom') || attrEl?.getAttribute('fromaddr') || '').trim()
      if (attrEmail) {
        return { sender: attrEmail, senderDomain: toDomain(attrEmail) }
      }
      const senderEl = root.querySelector('#from, .addr_basic, [t="addr"]')
      const senderRaw = (senderEl?.textContent || '').replace(/\s+/g, ' ').trim()
      if (senderRaw) {
        return { sender: senderRaw, senderDomain: toDomain(senderRaw) }
      }
      const headerText = (root.querySelector('#mailinfo, .readmailinfo')?.textContent || '')
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t]+/g, ' ')
      const headerMatch = /发件人\s*[:：]\s*([^\n]+?)(?=\s*(?:拒收|时\s*间|收件人|$))/.exec(headerText)
      const fallback = (headerMatch?.[1] || '').trim()
      return { sender: fallback, senderDomain: toDomain(fallback) }
    }
    const { sender: senderRaw, senderDomain } = extractSender(doc)

    const extractSentTimeText = (root: Document): string => {
      const direct = (root.querySelector('#time')?.textContent || '').replace(/\s+/g, ' ').trim()
      if (direct && !direct.includes('@')) return direct
      const rows = Array.from(root.querySelectorAll('.readmailinfo tr, #mailinfo tr'))
      for (const row of rows) {
        const cells = Array.from(row.querySelectorAll('td, th'))
        if (cells.length >= 2) {
          const label = (cells[0].textContent || '').replace(/[\s\u00a0]+/g, '').trim()
          if (/^(?:时间|Date)[:：]?$/i.test(label)) {
            const val = (cells[1].textContent || '').replace(/\s+/g, ' ').trim()
            if (val && !val.includes('@')) return val
          }
        }
      }
      return ''
    }
    const sentTimeText = extractSentTimeText(doc)

    const bodyEl = doc.querySelector('#contentDiv, #mailContentContainer')
    const bodyText = cleanText(bodyEl)

    const attLinks = Array.from(doc.querySelectorAll<HTMLAnchorElement>('a.js_download_link'))
    const attachments: PublicationExmailAttachmentRef[] = []
    for (const a of attLinks) {
      const parent = a.closest('.att_bt')
      const nameNode = parent?.querySelector('.name_big')
      const cleanNameSpan = nameNode?.querySelector('span:not(.graytext)')
      const sizeSpan = nameNode?.querySelector('span.graytext')
      let cleanName = (cleanNameSpan?.textContent || '').replace(/\u00a0/g, ' ').trim()
      let sizeText = (sizeSpan?.textContent || '')
        .replace(/\u00a0/g, ' ')
        .replace(/^\s*\(([^)]+)\)\s*$/, '$1')
        .trim()
      if (!cleanName) {
        const rawLine = (nameNode?.textContent || parent?.textContent || a.textContent || '')
          .replace(/\u00a0/g, ' ')
          .split(/\r?\n/)[0]
          .trim()
        const withoutActions = rawLine.replace(/\s*(?:下载|打开|预览).*$/, '').trim()
        const sizeMatch = /\s*\(([^)]+)\)\s*$/.exec(withoutActions)
        if (sizeMatch && !sizeText) sizeText = sizeMatch[1].trim()
        cleanName = withoutActions.replace(/\s*\(([^)]+)\)\s*$/, '').trim()
      }
      const rawHref = a.getAttribute('href') || ''
      const href = rawHref ? new URL(rawHref, doc.location.href).href : ''
      if (!href || !cleanName) continue
      attachments.push({
        name: cleanName,
        href,
        sizeText,
        isPdf: /\.pdf\b/i.test(cleanName),
      })
    }

    const detail: PublicationExmailDetail = {
      mailid,
      subject,
      sender: senderRaw,
      senderDomain,
      sentAt: Date.now(),
      sentTimeText,
      bodyText,
      attachments,
    }
    return { ok: true, mail: detail }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Self-contained MAIN world script to cancel an in-flight exmail scan immediately.
 */
export function runCancelExmailScanPageWorld(): { ok: true } {
  const host = globalThis as Record<string, unknown>
  const active = host.__patmailPubScanController
  if (active instanceof AbortController) {
    active.abort()
    host.__patmailPubScanController = undefined
  }
  return { ok: true }
}

/**
 * Self-contained MAIN world script for scanning exmail.qq.com mail list pages.
 * Zero module-scope closures allowed.
 */
export async function runScanExmailListPageWorld(
  folderId: string,
  daysBack: number,
  keyword: string,
  maxPages: number,
  excludeDomains: string[],
  senderDomains: string[] = [],
  startDate = '',
  endDate = ''
): Promise<PublicationScanListReply> {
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

  const scanHost = globalThis as Record<string, unknown>
  if (scanHost.__patmailPubScanController instanceof AbortController) {
    scanHost.__patmailPubScanController.abort()
  }
  const scanAbort = new AbortController()
  scanHost.__patmailPubScanController = scanAbort

  const fetchDecodedHtml = async (url: string): Promise<{ ok: boolean; status: number; html: string }> => {
    const controller = new AbortController()
    const onOuterAbort = () => controller.abort()
    if (scanAbort.signal.aborted) {
      controller.abort()
    } else {
      scanAbort.signal.addEventListener('abort', onOuterAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(), 25_000)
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
      return { ok: resp.ok, status: resp.status, html }
    } finally {
      clearTimeout(timer)
      scanAbort.signal.removeEventListener('abort', onOuterAbort)
    }
  }

  const sid = resolveSid()
  if (!sid) {
    return { ok: false, error: '未能在当前企业邮页面获取会话标识 (sid)，请确认已登录并停留在腾讯企业邮主界面。' }
  }

  const parseYmdBound = (raw: string, endOfDay: boolean): number => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim())
    if (!m) return 0
    const y = Number(m[1])
    const mo = Number(m[2])
    const d = Number(m[3])
    return endOfDay
      ? new Date(y, mo - 1, d, 23, 59, 59, 999).getTime()
      : new Date(y, mo - 1, d, 0, 0, 0, 0).getTime()
  }
  const parsedStartMs = parseYmdBound(startDate, false)
  const startMs = parsedStartMs > 0
    ? parsedStartMs
    : (daysBack > 0 ? Date.now() - daysBack * 86_400_000 : 0)
  const endMs = parseYmdBound(endDate, true)
  const excluded = excludeDomains.map(d => d.trim().toLowerCase()).filter(Boolean)
  const targetSenders = Array.from(
    new Set(senderDomains.map(d => d.trim().toLowerCase()).filter(Boolean))
  )
  const parser = new DOMParser()
  const safeFolder = folderId.trim() || '1'
  const safeKeyword = keyword.trim()
  const limitPages = targetSenders.length > 0
    ? Math.min(Math.max(1, maxPages || 15), 30)
    : Math.min(Math.max(1, maxPages || 10), 30)

  const seen = new Set<string>()
  const rows: PublicationExmailListRow[] = []
  let totalScanned = 0
  let truncated = false

  try {
    const scanLoop = async (senderQuery: string): Promise<void> => {
      for (let page = 0; page < limitPages; page += 1) {
        if (scanAbort.signal.aborted) break
        const url = senderQuery
          ? `/cgi-bin/mail_list?sid=${encodeURIComponent(sid)}&s=search&folderid=all&page=${page}&sender=${encodeURIComponent(senderQuery)}&subject=${encodeURIComponent(safeKeyword)}&receiver=&searchmode=&topmails=0&advancesearch=0`
          : safeKeyword
            ? `/cgi-bin/mail_list?sid=${encodeURIComponent(sid)}&folderid=${encodeURIComponent(safeFolder)}&page=${page}&s=search&subject=${encodeURIComponent(safeKeyword)}&sender=${encodeURIComponent(safeKeyword)}&receiver=${encodeURIComponent(safeKeyword)}&searchmode=&topmails=0&advancesearch=0`
            : `/cgi-bin/mail_list?sid=${encodeURIComponent(sid)}&folderid=${encodeURIComponent(safeFolder)}&page=${page}&s=inbox&topmails=0`

        const res = await fetchDecodedHtml(url)
        if (!res.ok) {
          if (page === 0 && !senderQuery) throw new Error(`企业邮列表接口 HTTP ${res.status}`)
          break
        }

        const doc = parser.parseFromString(res.html, 'text/html')
        const inputs = Array.from(doc.querySelectorAll<HTMLInputElement>("input[name='mailid']"))
        if (inputs.length === 0) break

        let pageValidRows = 0
        let pageOlderRows = 0
        let newCount = 0

        for (const inp of inputs) {
          const mailid = (inp.value || inp.getAttribute('value') || '').trim()
          if (!mailid || seen.has(mailid)) continue
          seen.add(mailid)
          newCount += 1
          totalScanned += 1

          const rawTime = Number(inp.getAttribute('totime') || '0')
          const sentAt = rawTime > 0 && rawTime < 1e12 ? rawTime * 1000 : rawTime
          pageValidRows += 1
          if (startMs > 0 && sentAt > 0 && sentAt < startMs) {
            pageOlderRows += 1
            continue
          }
          if (endMs > 0 && sentAt > 0 && sentAt > endMs) {
            continue
          }

          const fa = (inp.getAttribute('fa') || '').trim()
          const domainMatch = /@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(fa)
          const senderDomain = domainMatch ? domainMatch[1].toLowerCase() : (fa.includes('.') ? fa.toLowerCase() : '')
          if (senderDomain && excluded.some(d => senderDomain === d || senderDomain.endsWith(`.${d}`))) {
            continue
          }

          const tr = inp.closest('tr')
          // Prefer .tt over td.gt u because td.gt u truncates prefixes like [Report of Publication] / (RTC) Your Ref:
          // When falling back to td.gt, clone and strip b.no/.no preview snippets so body previews never pollute subject pre-filtering.
          const ttEl = tr?.querySelector<HTMLElement>('.tt')
          let subject = ''
          if (ttEl) {
            subject = (ttEl.textContent || '').replace(/\s+/g, ' ').trim()
          } else {
            const gtEl = tr?.querySelector<HTMLElement>('td.gt')
            if (gtEl) {
              const gtClone = gtEl.cloneNode(true) as HTMLElement
              gtClone.querySelectorAll('b.no, .no').forEach(node => node.remove())
              subject = (gtClone.textContent || '').replace(/\s+/g, ' ').trim()
            } else {
              subject = (tr?.textContent || '').replace(/\s+/g, ' ').trim()
            }
          }
          const hasAttachment = Boolean(tr?.querySelector('.cij.Ju, .ico_att, [title*="附件"]'))

          rows.push({
            mailid,
            sender: fa,
            senderDomain,
            subject,
            sentAt,
            hasAttachment,
          })
        }

        if (newCount === 0 || scanAbort.signal.aborted) break
        if (startMs > 0 && pageValidRows > 0 && pageOlderRows === pageValidRows && !safeKeyword) break
        if (page === limitPages - 1) truncated = true
      }
    }

    if (targetSenders.length > 0) {
      for (const dom of targetSenders) {
        if (scanAbort.signal.aborted) break
        await scanLoop(dom)
      }
    } else {
      await scanLoop('')
    }

    return { ok: true, rows, totalScanned, truncated }
  } catch (err) {
    if (scanAbort.signal.aborted) {
      return { ok: true, rows, totalScanned, truncated: true }
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    if (scanHost.__patmailPubScanController === scanAbort) {
      scanHost.__patmailPubScanController = undefined
    }
  }
}

/**
 * Self-contained MAIN world script for fetching one email's full detail and attachments.
 * Zero module-scope closures allowed.
 */
export async function runReadExmailDetailPageWorld(mailid: string): Promise<PublicationReadMailReply> {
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
    return ''
  }

  const sid = resolveSid()
  if (!sid) return { ok: false, error: '无法获取企业邮会话标识 (sid)。' }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 25_000)
  try {
    const url = `/cgi-bin/readmail?sid=${encodeURIComponent(sid)}&mailid=${encodeURIComponent(mailid)}&t=readmail`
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
      return { ok: false, error: '腾讯企业邮登录态已过期，请刷新企业邮页面后重新登录。' }
    }

    const doc = new DOMParser().parseFromString(html, 'text/html')
    const subjectEl = doc.querySelector('#subject, .sub_title')
    const subject = (subjectEl?.textContent || '').replace(/\s+/g, ' ').trim()

    const extractSender = (root: Document): { sender: string; senderDomain: string } => {
      const toDomain = (raw: string): string => {
        const m = /@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(raw)
        return m ? m[1].toLowerCase() : ''
      }
      const fromTitle = Array.from(root.querySelectorAll('.addrtitle')).find(el =>
        /发件人|From/i.test(el.textContent || '')
      )
      const spanFromTitle = fromTitle?.parentElement?.querySelector<HTMLElement>('span[e]')
      const addrSpan = spanFromTitle ?? root.querySelector<HTMLElement>('span[t="1"][e]')
      if (addrSpan) {
        const email = (addrSpan.getAttribute('e') || '').trim()
        const name = (addrSpan.getAttribute('n') || '').replace(/[\s\u00a0]+/g, ' ').trim()
        if (email) {
          const sender = name && !name.includes(email) ? `${name} <${email}>` : email
          return { sender, senderDomain: toDomain(email) }
        }
      }
      const attrEl = root.querySelector<HTMLElement>('[mimefrom], [fromaddr]')
      const attrEmail = (attrEl?.getAttribute('mimefrom') || attrEl?.getAttribute('fromaddr') || '').trim()
      if (attrEmail) {
        return { sender: attrEmail, senderDomain: toDomain(attrEmail) }
      }
      const senderEl = root.querySelector('#from, .addr_basic, [t="addr"]')
      const senderRaw = (senderEl?.textContent || '').replace(/\s+/g, ' ').trim()
      if (senderRaw) {
        return { sender: senderRaw, senderDomain: toDomain(senderRaw) }
      }
      const headerText = (root.querySelector('#mailinfo, .readmailinfo')?.textContent || '')
        .replace(/\u00a0/g, ' ')
        .replace(/[ \t]+/g, ' ')
      const headerMatch = /发件人\s*[:：]\s*([^\n]+?)(?=\s*(?:拒收|时\s*间|收件人|$))/.exec(headerText)
      const fallback = (headerMatch?.[1] || '').trim()
      return { sender: fallback, senderDomain: toDomain(fallback) }
    }
    const { sender: senderRaw, senderDomain } = extractSender(doc)

    const extractSentTimeText = (root: Document): string => {
      const direct = (root.querySelector('#time')?.textContent || '').replace(/\s+/g, ' ').trim()
      if (direct && !direct.includes('@')) return direct
      const rows = Array.from(root.querySelectorAll('.readmailinfo tr, #mailinfo tr'))
      for (const row of rows) {
        const cells = Array.from(row.querySelectorAll('td, th'))
        if (cells.length >= 2) {
          const label = (cells[0].textContent || '').replace(/[\s\u00a0]+/g, '').trim()
          if (/^(?:时间|Date)[:：]?$/i.test(label)) {
            const val = (cells[1].textContent || '').replace(/\s+/g, ' ').trim()
            if (val && !val.includes('@')) return val
          }
        }
      }
      return ''
    }
    const sentTimeText = extractSentTimeText(doc)

    const bodyEl = doc.querySelector('#contentDiv, #mailContentContainer')
    let bodyText = ''
    if (bodyEl) {
      const clone = bodyEl.cloneNode(true) as Element
      clone.querySelectorAll('script, style, noscript').forEach(node => node.remove())
      bodyText = (clone.textContent || '')
        .replace(/\u00a0/g, ' ')
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    }

    const attLinks = Array.from(doc.querySelectorAll<HTMLAnchorElement>('a.js_download_link'))
    const attachments: PublicationExmailAttachmentRef[] = []
    for (const a of attLinks) {
      const parent = a.closest('.att_bt')
      const nameNode = parent?.querySelector('.name_big')
      const cleanNameSpan = nameNode?.querySelector('span:not(.graytext)')
      const sizeSpan = nameNode?.querySelector('span.graytext')
      let cleanName = (cleanNameSpan?.textContent || '').replace(/\u00a0/g, ' ').trim()
      let sizeText = (sizeSpan?.textContent || '')
        .replace(/\u00a0/g, ' ')
        .replace(/^\s*\(([^)]+)\)\s*$/, '$1')
        .trim()
      if (!cleanName) {
        const rawLine = (nameNode?.textContent || parent?.textContent || a.textContent || '')
          .replace(/\u00a0/g, ' ')
          .split(/\r?\n/)[0]
          .trim()
        const withoutActions = rawLine.replace(/\s*(?:下载|打开|预览).*$/, '').trim()
        const sizeMatch = /\s*\(([^)]+)\)\s*$/.exec(withoutActions)
        if (sizeMatch && !sizeText) sizeText = sizeMatch[1].trim()
        cleanName = withoutActions.replace(/\s*\(([^)]+)\)\s*$/, '').trim()
      }
      const rawHref = a.getAttribute('href') || ''
      const href = rawHref ? new URL(rawHref, location.origin).href : ''
      if (!href || !cleanName) continue
      attachments.push({
        name: cleanName,
        href,
        sizeText,
        isPdf: /\.pdf\b/i.test(cleanName),
      })
    }

    return {
      ok: true,
      mail: {
        mailid,
        subject,
        sender: senderRaw,
        senderDomain,
        sentAt: 0,
        sentTimeText,
        bodyText,
        attachments,
      },
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Self-contained MAIN world script for reading an exmail attachment in memory (no browser download).
 * Zero module-scope closures allowed.
 */
export async function runFetchExmailAttachmentPageWorld(
  href: string,
  fileName: string
): Promise<PublicationFetchAttachmentReply> {
  const MAX_BYTES = 20 * 1024 * 1024
  const CHUNK_SIZE = 0x8000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 35_000)
  try {
    const absoluteUrl = new URL(href, location.origin).href
    const resp = await fetch(absoluteUrl, { credentials: 'include', signal: controller.signal })
    if (!resp.ok) {
      return { ok: false, error: `附件读取失败 HTTP ${resp.status}` }
    }
    const buf = await resp.arrayBuffer()
    if (buf.byteLength > MAX_BYTES) {
      return { ok: false, error: `附件体积超过 20 MB 上限（${Math.round(buf.byteLength / 1024 / 1024)} MB）` }
    }
    const bytes = new Uint8Array(buf)
    let binary = ''
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
      const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length))
      binary += String.fromCharCode(...slice)
    }
    return {
      ok: true,
      base64: btoa(binary),
      contentType: resp.headers.get('content-type') || 'application/pdf',
      sizeBytes: bytes.length,
      fileName,
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

export function createPublicationIntakeHandler(host: PublicationIntakeHost) {
  return async (
    message: Record<string, unknown>,
    sender: chrome.runtime.MessageSender
  ): Promise<unknown> => {
    if (message.channel !== PUBLICATION_INTAKE_CHANNEL) {
      return { ok: false, error: '无效的收文公布消息通道。' }
    }
    if (!isAppSender(sender, host.extensionId)) {
      return { ok: false, error: '仅允许 PatMail 扩展主页面调用收文公布服务。' }
    }

    const action = typeof message.action === 'string' ? message.action : ''

    if (action === 'list-exmail-tabs') {
      const tabs = await host.queryTabs()
      const exmailTabs = tabs
        .filter((t): t is { id: number; title?: string; url: string } => typeof t.id === 'number' && isExmailTab(t))
        .map(t => ({
          tabId: t.id,
          title: t.title || '腾讯企业邮',
          url: t.url,
        }))
      const reply: PublicationListTabsReply = { ok: true, tabs: exmailTabs }
      return reply
    }

    if (action === 'analyze-publication-with-llm') {
      const mode = message.mode === 'vision' ? 'vision' : 'text'
      const fileName = typeof message.fileName === 'string' ? message.fileName : ''
      const emailSubject = typeof message.emailSubject === 'string' ? message.emailSubject : ''
      const emailSender = typeof message.emailSender === 'string' ? message.emailSender : ''
      const topReplyText = typeof message.topReplyText === 'string' ? message.topReplyText : ''
      const pdfPageText = typeof message.pdfPageText === 'string' ? message.pdfPageText : undefined
      const imageDataUrl = typeof message.imageDataUrl === 'string' ? message.imageDataUrl : undefined

      if (mode === 'vision' && !imageDataUrl) {
        return { ok: false, error: '缺少 PDF 渲染图片，无法执行视觉识别。' } satisfies PublicationAnalyzeLlmReply
      }

      try {
        const config = mode === 'vision'
          ? getBuiltInVisionConfig()
          : await loadAgentConfig(chrome.storage.local)
        const messages = buildPublicationLlmMessages({
          mode,
          fileName,
          emailSubject,
          emailSender,
          topReplyText,
          pdfPageText,
          imageDataUrl,
        })
        let useResponseFormat = modelDialect(config) === 'mimo'
        const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

        const invokeOnce = async (maxTokensOverride?: number) => {
          const effectiveConfig =
            maxTokensOverride !== undefined ? { ...config, maxTokens: maxTokensOverride } : config
          if (mode === 'vision') {
            return chatCompletionMultimodal(effectiveConfig, {
              messages,
              temperature: 0,
              ...(useResponseFormat ? { responseFormat: { type: 'json_object' } } : {}),
              timeoutMs: 90_000,
            })
          }
          return chatCompletionMultimodalWithFallback(effectiveConfig, {
            messages,
            temperature: 0,
            ...(useResponseFormat ? { responseFormat: { type: 'json_object' } } : {}),
            timeoutMs: 90_000,
            onFallback: ({ from, to, error }) => {
              void chrome.storage.local.set({
                [AGENT_FAILOVER_STATUS_KEY]: {
                  at: new Date().toISOString(),
                  fromModel: from.model,
                  fromBaseUrl: from.baseUrl,
                  toModel: to.model,
                  toBaseUrl: to.baseUrl,
                  reason: error.message,
                },
              }).catch(() => {})
            },
          })
        }

        let outcome: ChatWithFallbackOutcome | Awaited<ReturnType<typeof chatCompletionMultimodal>>
        let lastError: unknown
        let retriedFormat = false
        let retriedTransient = false
        let retriedJson = false
        let boostedTokens: number | undefined

        while (true) {
          try {
            outcome = await invokeOnce(boostedTokens)
          } catch (err) {
            if (err instanceof LlmError && err.status === 400 && useResponseFormat && !retriedFormat) {
              retriedFormat = true
              useResponseFormat = false
              continue
            }
            if (
              err instanceof LlmError &&
              !retriedTransient &&
              ['rate_limit', 'upstream', 'transient', 'timeout'].includes(llmFailureKind(err))
            ) {
              retriedTransient = true
              await sleep(600)
              continue
            }
            throw err
          }

          const choice = outcome.choices[0]
          const rawText = choice?.content ?? ''
          try {
            if ((choice?.finishReason === 'length' || !rawText.trim()) && !retriedJson) {
              retriedJson = true
              boostedTokens = Math.max(config.maxTokens, 8192)
              await sleep(600)
              continue
            }
            const result = parsePublicationLlmJson(rawText)
            const activeModel =
              outcome && typeof outcome === 'object' && 'activeConfig' in outcome
                ? (outcome as ChatWithFallbackOutcome).activeConfig.model
                : config.model
            const reply: PublicationAnalyzeLlmReply = {
              ok: true,
              result,
              model: servedModel(outcome, activeModel),
            }
            return reply
          } catch (parseErr) {
            lastError = parseErr
            if (parseErr instanceof SyntaxError && !retriedJson) {
              retriedJson = true
              boostedTokens = Math.max(config.maxTokens, 8192)
              await sleep(600)
              continue
            }
            throw lastError
          }
        }
      } catch (err) {
        if (err instanceof LlmError && mode === 'vision' && (err.status === 400 || err.status === 401 || err.status === 403 || err.status === 422)) {
          return {
            ok: false,
            visionUnsupported: true,
            error: '内置视觉模型（mimo-v2.6-pro）未配置密钥或调用失败，请检查本地 .env 中的 VITE_VISION_DEFAULT_KEY。',
          } satisfies PublicationAnalyzeLlmReply
        }
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'AI 识别调用失败。',
        } satisfies PublicationAnalyzeLlmReply
      }
    }

    const tabId = typeof message.tabId === 'number' ? message.tabId : -1
    if (tabId < 0) return { ok: false, error: '请先选择已打开的腾讯企业邮标签页。' }
    const tab = await host.getTab(tabId)
    if (!isExmailTab(tab)) return { ok: false, error: '目标标签页不是已登录的腾讯企业邮页面。' }

    if (action === 'cancel-scan') {
      const injected = await host.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: runCancelExmailScanPageWorld,
        args: [],
      })
      return (injected[0]?.result) ?? { ok: true }
    }

    if (action === 'read-current-mail') {
      const injected = await host.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: runReadCurrentExmailPageWorld,
        args: [],
      })
      return (injected[0]?.result) ?? { ok: false, error: '读取当前邮件无返回。' }
    }

    if (action === 'scan-exmail-list') {
      const folderId = typeof message.folderId === 'string' ? message.folderId : '1'
      const daysBack = typeof message.daysBack === 'number' ? message.daysBack : 0
      const startDate = typeof message.startDate === 'string' ? message.startDate : ''
      const endDate = typeof message.endDate === 'string' ? message.endDate : ''
      const keyword = typeof message.keyword === 'string' ? message.keyword : ''
      const maxPages = typeof message.maxPages === 'number' ? message.maxPages : 5
      const excludeDomains = Array.isArray(message.excludeDomains)
        ? message.excludeDomains.filter((d): d is string => typeof d === 'string')
        : ['centips.com']
      const senderDomains = Array.isArray(message.senderDomains)
        ? message.senderDomains.filter((d): d is string => typeof d === 'string')
        : []

      const injected = await host.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: runScanExmailListPageWorld,
        args: [folderId, daysBack, keyword, maxPages, excludeDomains, senderDomains, startDate, endDate],
      })
      return (injected[0]?.result) ?? { ok: false, error: '扫描企业邮列表无返回。' }
    }

    if (action === 'read-exmail-detail') {
      const mailid = typeof message.mailid === 'string' ? message.mailid.trim() : ''
      if (!mailid) return { ok: false, error: '缺少 mailid。' }
      const injected = await host.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: runReadExmailDetailPageWorld,
        args: [mailid],
      })
      return (injected[0]?.result) ?? { ok: false, error: '读取邮件详情无返回。' }
    }

    if (action === 'fetch-exmail-attachment') {
      const href = typeof message.href === 'string' ? message.href.trim() : ''
      const fileName = typeof message.fileName === 'string' ? message.fileName.trim() : 'attachment.pdf'
      if (!href) return { ok: false, error: '缺少附件下载链接。' }
      const injected = await host.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: runFetchExmailAttachmentPageWorld,
        args: [href, fileName],
      })
      return (injected[0]?.result) ?? { ok: false, error: '读取附件无返回。' }
    }

    return { ok: false, error: `未知的收文公布操作: ${action}` }
  }
}
