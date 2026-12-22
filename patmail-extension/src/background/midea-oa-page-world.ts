import { BlobReader, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js'
import { trustedOrigin } from '../api/config'
import { buildDownloadParams, readDownloadHandle } from '../api/file-download'
import type { RecoveryTransport } from '../recovery/client'
import { isRecord } from '../shared/guards'
import {
  MIDEA_AUTOMATION_CHANNEL,
  MIDEA_IPMS_LOGIN_URL,
  MIDEA_IPMS_ORIGIN,
  isMideaUploadAttachment,
  type MideaAutoLoginCredentials,
  type MideaAutoLoginReply,
  type MideaCaseSubmitPayload,
  type MideaCaseSubmitReceipt,
  type MideaEasyFileRef,
  type MideaExecutionStep,
  type MideaFetchEasyFileReply,
  type MideaIpmsExportReply,
  type MideaIpmsTabInfo,
  type MideaIpmsTaskContext,
  type MideaListTabsReply,
  type MideaOpenLoginTabReply,
  type MideaSessionInfo,
  type MideaSessionReply,
  type MideaSubmitCaseReply,
  type MideaUploadAttachment,
  type MideaVerifyCodeReply,
} from '../shared/midea-oa-channel'
import {
  executeMideaSubmitCaseApi,
  fetchMideaDomesticPendingTasks,
  resolveMideaSubmitTask,
} from '../api/midea-ipms-executor'
import { resolveMideaFileTypeLabel } from '../workflow/midea-oa-feedback'
import { WorkflowWal } from '../workflow/wal'

const APP_PATH = '/app.html'
const EXMAIL_ORIGIN = 'https://exmail.qq.com'

class MideaOaFeedbackWal extends WorkflowWal<{ receipt: MideaCaseSubmitReceipt }, { writeStarted: boolean }> {
  protected completed({ receipt }: { receipt: MideaCaseSubmitReceipt }): boolean {
    return receipt.status === 'submitted'
  }
}

async function hasLegacyPendingMideaWrite(journal: RecoveryTransport, caseNumber: string): Promise<boolean> {
  const { payload } = await journal({ op: 'heads', slot: 'workflow-write' })
  if (!Array.isArray(payload)) throw new Error('无法核对旧版美的 IPMS 写入记录。')
  const legacyPrefix = `${JSON.stringify(['midea-oa-feedback', MIDEA_IPMS_ORIGIN]).slice(0, -1)},`
  return payload.some((head: unknown) => {
    if (!isRecord(head) || typeof head.scope !== 'string' || !head.scope.startsWith(legacyPrefix) ||
        !isRecord(head.payload) || head.payload.state !== 'pending') return false
    const key: unknown = JSON.parse(head.scope)
    return Array.isArray(key) && key.length === 4 && typeof key[3] === 'string' && key[3].trim().toUpperCase() === caseNumber
  })
}

export interface MideaAutomationHost {
  extensionId: string
  journal: RecoveryTransport
  isWriteSwitchOpen(): boolean
  checkSession?: () => Promise<MideaSessionInfo>
  submitCaseApi?: typeof executeMideaSubmitCaseApi
  resolveSubmitTask?: typeof resolveMideaSubmitTask
  fetchPendingTasks?: typeof fetchMideaDomesticPendingTasks
  getEasyOrigin?: () => string | null
  fetchEasyFile?: (url: string, init?: RequestInit) => Promise<Response>
  queryTabs(): Promise<Array<{ id?: number; title?: string; url?: string }>>
  getTab(tabId: number): Promise<{ id?: number; title?: string; url?: string }>
  createTab(url: string): Promise<{ id?: number; title?: string; url?: string }>
  focusTab?: (tabId: number) => Promise<void>
  executeScript(injection: {
    target: chrome.scripting.InjectionTarget
    world: 'MAIN'
    func: (...args: never[]) => unknown
    args: unknown[]
  }): Promise<Array<{ result?: unknown }>>
}

function extractMideaSessionUser(user: Record<string, unknown>): { userName?: string; userCode?: string } {
  const entries = Object.entries(user)
  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const exact = user[key]
      if (typeof exact === 'string' && exact.trim()) return exact.trim()
      const lower = key.toLowerCase()
      const match = entries.find(([k, v]) => k.toLowerCase() === lower && typeof v === 'string' && v.trim())
      if (match && typeof match[1] === 'string') return match[1].trim()
    }
    return undefined
  }
  return {
    userName: pick('RealName', 'NAME', 'UserName', 'USERNAME', 'FULLNAME', 'UserNo', 'USERCODE', 'UserId'),
    userCode: pick('USERCODE', 'UserNo', 'UserName', 'UserId', 'ID'),
  }
}

export function parseMideaInitUserData(data: unknown): MideaSessionInfo {
  if (!isRecord(data) || !isRecord(data.CurrentUser)) return { loggedIn: false }
  const { userName, userCode } = extractMideaSessionUser(data.CurrentUser)
  return { loggedIn: true, userName, userCode }
}

async function defaultCheckSession(): Promise<MideaSessionInfo> {
  try {
    const res = await fetch(`${MIDEA_IPMS_ORIGIN}/common/InitUserData`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
      },
    })
    if (!res.ok) return { loggedIn: false, message: `HTTP ${res.status}` }
    if (res.redirected) return { loggedIn: false, message: '请求被重定向至登录页' }
    const data = (await res.json()) as unknown
    return parseMideaInitUserData(data)
  } catch (err: unknown) {
    return {
      loggedIn: false,
      message: err instanceof Error ? err.message : '后台请求异常',
    }
  }
}

/**
 * Injected into an open `https://ipms.midea.com` tab MAIN world as a same-origin
 * session check fallback when Edge/browser blocks background SW cross-origin cookies.
 */
export async function runMideaTabSessionCheckPageWorld(): Promise<MideaSessionInfo> {
  try {
    const res = await fetch('/common/InitUserData', {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    })
    if (!res.ok || res.redirected) return { loggedIn: false }
    const data = (await res.json()) as Record<string, unknown> | null
    if (!data || typeof data !== 'object' || !data.CurrentUser || typeof data.CurrentUser !== 'object') {
      return { loggedIn: false }
    }
    const user = data.CurrentUser as Record<string, unknown>
    const entries = Object.entries(user)
    const pick = (...keys: string[]): string | undefined => {
      for (const key of keys) {
        const exact = user[key]
        if (typeof exact === 'string' && exact.trim()) return exact.trim()
        const lower = key.toLowerCase()
        const match = entries.find(([k, v]) => k.toLowerCase() === lower && typeof v === 'string' && v.trim())
        if (match && typeof match[1] === 'string') return match[1].trim()
      }
      return undefined
    }
    return {
      loggedIn: true,
      userName: pick('RealName', 'NAME', 'UserName', 'USERNAME', 'FULLNAME', 'UserNo', 'USERCODE', 'UserId'),
      userCode: pick('USERCODE', 'UserNo', 'UserName', 'UserId', 'ID'),
    }
  } catch {
    return { loggedIn: false }
  }
}

function isValidCredentials(value: unknown): value is MideaAutoLoginCredentials {
  if (!isRecord(value)) return false
  return (
    typeof value.account === 'string' &&
    value.account.trim().length > 0 &&
    typeof value.password === 'string' &&
    value.password.length > 0 &&
    typeof value.emailPrefix === 'string' &&
    value.emailPrefix.trim().length > 0
  )
}

function isAppSender(sender: chrome.runtime.MessageSender, extensionId: string): boolean {
  if (sender.id !== extensionId || typeof sender.url !== 'string') return false
  try {
    const url = new URL(sender.url)
    return (
      (url.protocol === 'chrome-extension:' || url.protocol === 'extension:') &&
      url.hostname === extensionId &&
      url.pathname === APP_PATH
    )
  } catch {
    return false
  }
}

function isIpmsTab(tab: { url?: string }): boolean {
  if (typeof tab.url !== 'string') return false
  try {
    const url = new URL(tab.url)
    return url.protocol === 'https:' && url.hostname === 'ipms.midea.com' && url.origin === MIDEA_IPMS_ORIGIN
  } catch {
    return false
  }
}

function pickBestIpmsTabs<T extends { id?: number; url?: string }>(tabs: readonly T[]): T[] {
  return tabs
    .filter(tab => Number.isSafeInteger(tab.id) && isIpmsTab(tab))
    .sort((a, b) => {
      const aLogin = (a.url ?? '').includes('/login') ? 1 : 0
      const bLogin = (b.url ?? '').includes('/login') ? 1 : 0
      return aLogin - bLogin
    })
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

function isValidSubmitPayload(value: unknown): value is MideaCaseSubmitPayload {
  if (!isRecord(value)) return false
  if (typeof value.caseNumber !== 'string' || !value.caseNumber.trim()) return false
  if (typeof value.officialPostDate !== 'string' || !value.officialPostDate.trim()) return false
  if (typeof value.appNo !== 'string' || typeof value.dateRange !== 'string') return false
  if (!Array.isArray(value.files) || value.files.length === 0) return false
  return value.files.every(isMideaUploadAttachment)
}

/**
 * Injected into `https://exmail.qq.com` MAIN world to extract the latest
 * "知识产权管理系统" login verification code. Self-contained, zero closures.
 */
export async function runMideaExmailCodePageWorld(): Promise<MideaVerifyCodeReply> {
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  try {
    const readmail = document.getElementById('readmailbtn_link')
    if (readmail) {
      readmail.click()
      await sleep(2500)
    }

    const getMainDoc = (): Document | null => {
      const iframe = document.getElementById('mainFrame') as HTMLIFrameElement | null
      try {
        return iframe?.contentDocument || iframe?.contentWindow?.document || document
      } catch {
        return document
      }
    }

    let targetLink: HTMLElement | null = null
    let subject = ''
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && !targetLink) {
      const doc = getMainDoc()
      if (doc) {
        const links = Array.from(doc.querySelectorAll<HTMLElement>('u[role="link"], td.gt u'))
        for (const el of links) {
          const text = (el.textContent ?? '').trim()
          if (text.includes('知识产权管理系统')) {
            targetLink = el
            subject = text
            break
          }
        }
      }
      if (!targetLink) await sleep(400)
    }

    if (!targetLink) {
      return { ok: false, error: '未在收件箱找到【知识产权管理系统】验证码邮件。' }
    }

    targetLink.click()
    await sleep(2200)

    const mailDoc = getMainDoc() ?? document
    const bodyText = mailDoc.body?.innerText ?? mailDoc.body?.textContent ?? ''
    const match = /验证码为\s*([0-9a-zA-Z]{5,6})/.exec(bodyText)
    if (!match) {
      return { ok: false, error: '已打开【知识产权管理系统】邮件，但未匹配到 5-6 位验证码。' }
    }
    return { ok: true, code: match[1], subject }
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : '读取企业邮验证码失败。' }
  }
}

/**
 * Injected into `https://ipms.midea.com` MAIN world to navigate:
 * 流程中心 -> 待我处理 (#0603) -> 专利答复 -> 国内答复 -> 搜「递交」-> 提取管理编号（及可选触发导出）。
 * Self-contained, zero closures.
 */
export async function runMideaIpmsExportPageWorld(triggerExcelExport: boolean): Promise<MideaIpmsExportReply> {
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const collectDocs = (root: Document = document): Document[] => {
    const list: Document[] = [root]
    for (const frame of Array.from(root.querySelectorAll('iframe, frame'))) {
      try {
        const sub = (frame as HTMLIFrameElement).contentDocument || (frame as HTMLIFrameElement).contentWindow?.document
        if (sub) list.push(...collectDocs(sub))
      } catch {
        /* ignore */
      }
    }
    return list
  }

  const findInDocs = <T extends Element>(pred: (doc: Document) => T | null): T | null => {
    for (const d of collectDocs(document)) {
      const hit = pred(d)
      if (hit) return hit
    }
    return null
  }

  const waitVisibleInDocs = async <T extends HTMLElement>(pred: (doc: Document) => T | null, timeoutMs = 15000): Promise<T | null> => {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      const hit = findInDocs(pred)
      if (hit && hit.offsetParent !== null && hit.offsetWidth > 0 && hit.offsetHeight > 0) return hit
      await sleep(300)
    }
    return null
  }

  const removeOverlays = (): void => {
    for (const d of collectDocs(document)) {
      const closeBtn = d.getElementById('jpwClose')
      if (closeBtn) closeBtn.click()
      d.querySelectorAll('#jpwOverlay, .modal-backdrop, .layui-layer, .layui-layer-loading, .jpw-loading, .smokebg, [id*="smoke-bg"], #jpwGuide, .jpw-guide, .guide-mask')
        .forEach(el => {
          ;(el as HTMLElement).style.display = 'none'
          el.remove()
        })
    }
  }

  try {
    removeOverlays()

    // Navigate if not already inside 国内答复
    let searchInput = findInDocs(d => d.querySelector<HTMLInputElement>('td.searchTd[index="02"] input'))
    if (!searchInput || searchInput.offsetParent === null) {
      const dropdown = await waitVisibleInDocs(
        d => Array.from(d.querySelectorAll<HTMLElement>('a.dropdown-toggle')).find(a => (a.textContent ?? '').trim() === '流程中心') ?? null,
        12000
      )
      if (!dropdown) return { ok: false, error: '未找到美的 IPMS【流程中心】菜单，请确认已直连并完成登录。' }
      dropdown.click()
      await sleep(500)

      const todo = await waitVisibleInDocs(
        d => Array.from(d.querySelectorAll<HTMLElement>('ul.dropdown-menu a')).find(a => (a.textContent ?? '').trim() === '待我处理') ?? null,
        8000
      )
      if (!todo) return { ok: false, error: '未找到【待我处理】子菜单。' }
      todo.click()

      const container0603 = await waitVisibleInDocs(d => d.getElementById('0603'), 15000)
      if (!container0603) return { ok: false, error: '待我处理页面 (#0603) 加载超时。' }
      await sleep(600)

      const patentMenu = await waitVisibleInDocs(
        d => Array.from(d.querySelectorAll<HTMLElement>('li a.first')).find(a => (a.textContent ?? '').trim() === '专利答复') ?? null,
        10000
      )
      if (patentMenu) {
        patentMenu.click()
        await sleep(600)
      }

      const domesticMenu = await waitVisibleInDocs(
        d => d.querySelector<HTMLElement>('div.leftSide-menu a[groupvalue="国内答复"]'),
        10000
      )
      if (!domesticMenu) return { ok: false, error: '未找到【国内答复】子菜单。' }
      domesticMenu.click()
      await sleep(900)

      searchInput = await waitVisibleInDocs(d => d.querySelector<HTMLInputElement>('td.searchTd[index="02"] input'), 15000)
    }

    if (!searchInput) return { ok: false, error: '未找到国内答复「递交」筛选输入框。' }
    searchInput.value = '递交'
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    searchInput.dispatchEvent(new Event('change', { bubbles: true }))
    await sleep(400)

    removeOverlays()
    const queryBtn = await waitVisibleInDocs(
      d => d.querySelector<HTMLInputElement>('input[type="submit"][value="查询"]'),
      10000
    )
    if (!queryBtn) return { ok: false, error: '未找到「查询」按钮。' }
    queryBtn.click()
    await sleep(2200)

    // Wait for loading to finish
    for (let i = 0; i < 40; i += 1) {
      const loading = findInDocs(d =>
        Array.from(d.querySelectorAll<HTMLElement>('.layui-layer-loading, .loading, .jpw-loading')).find(
          el => el.style.display !== 'none' && el.offsetParent !== null
        ) ?? null
      )
      if (!loading) break
      await sleep(200)
    }

    // Collect management IDs and task context via jqGrid API first, falling back to grid cell links
    const managementIds: string[] = []
    const tasks: MideaIpmsTaskContext[] = []
    const seen = new Set<string>()
    const cleanCell = (raw: unknown): string =>
      typeof raw === 'string' ? raw.replace(/<[^>]+>/g, '').trim() : ''
    const normDate = (raw: unknown): string => {
      const txt = cleanCell(raw)
      if (!txt) return ''
      const m = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(txt)
      return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : ''
    }
    const normalizeId = (raw: unknown): string => {
      const text = cleanCell(raw)
      if (!text) return ''
      const match = /[A-Z0-9]+(?:-[A-Z0-9]+)*/i.exec(text)
      return match ? match[0] : text
    }
    const pushTask = (rawId: unknown, record?: Record<string, unknown>) => {
      const id = normalizeId(rawId)
      if (!id || id.includes('-WO') || seen.has(id)) return
      seen.add(id)
      managementIds.push(id)
      const appNo = record ? cleanCell(record['DATAID.PATENTID.APPNO']) : ''
      const workClass = record ? cleanCell(record['DATAID.WORKCLASSNAME']) : ''
      const processStartDate = record ? normDate(record['FINSID.CDATE']) : ''
      const submitNodeStartDate = record ? normDate(record['SDATE']) : ''
      const deadline = record ? normDate(record['DEADLINE']) : ''
      tasks.push({
        caseNumber: id,
        ...(appNo ? { appNo } : {}),
        ...(workClass ? { workClass } : {}),
        ...(processStartDate ? { processStartDate } : {}),
        ...(submitNodeStartDate ? { submitNodeStartDate } : {}),
        ...(deadline ? { deadline } : {}),
      })
    }

    const jq = (window as unknown as { jQuery?: (el: HTMLElement) => { jqGrid?: (cmd: string) => unknown } }).jQuery
    if (jq) {
      for (const d of collectDocs(document)) {
        const gridEl = d.getElementById('gridtable')
        if (!gridEl) continue
        try {
          const rows = jq(gridEl).jqGrid?.('getRowData')
          if (Array.isArray(rows)) {
            for (const row of rows) {
              if (!row || typeof row !== 'object') continue
              const record = row as Record<string, unknown>
              const rawManagerNo = record['DATAID.PATENTID.MANAGERNO'] ?? record['FINSID.NAME']
              pushTask(rawManagerNo, record)
            }
          }
        } catch {
          /* ignore jqGrid fallback */
        }
      }
    }

    if (managementIds.length === 0) {
      for (const d of collectDocs(document)) {
        const links = Array.from(d.querySelectorAll<HTMLElement>('td[role="gridcell"][colname="FINSID.NAME"] a'))
        for (const link of links) {
          pushTask(link.textContent ?? '')
        }
      }
    }

    let exportTriggered = false
    if (triggerExcelExport) {
      const cbx = findInDocs(d => d.getElementById('cb_gridtable'))
      if (cbx) cbx.click()
      await sleep(300)
      const btnExport = findInDocs(d => d.getElementById('btnExportPatent'))
      if (btnExport) {
        btnExport.click()
        await sleep(600)
        const radioAll = await waitVisibleInDocs(d => d.getElementById('appKind3'), 6000)
        if (radioAll) radioAll.click()
        await sleep(300)
        const btnOk = await waitVisibleInDocs(d => d.getElementById('btnOk'), 6000)
        if (btnOk) {
          btnOk.click()
          exportTriggered = true
        }
      }
    }

    return {
      ok: true,
      managementIds,
      tasks,
      exportTriggered,
      message: `已导航至国内答复并提取 ${managementIds.length} 条管理编号${exportTriggered ? '，已触发导出 Excel' : ''}。`,
    }
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : '操作美的 IPMS 页面失败。' }
  }
}

/**
 * Injected into `https://ipms.midea.com` MAIN world to submit a single Midea OA case:
 * FINSID.NAME00 query -> open detail -> ACTIONDATE -> read APPNO -> DataTransfer qqfile ->
 * zTree file type select -> submit -> confirm dialog -> return to list.
 * Self-contained, zero closures.
 */
export async function runMideaIpmsSubmitCasePageWorld(payload: MideaCaseSubmitPayload): Promise<MideaSubmitCaseReply> {
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
  const steps: MideaExecutionStep[] = []
  const nowIso = () => new Date().toISOString()

  const fail = (error: string, appNo?: string): MideaSubmitCaseReply => ({
    ok: false,
    error,
    receipt: {
      caseNumber: payload.caseNumber,
      status: 'failed',
      ...(appNo ? { appNo } : {}),
      steps,
      finishedAt: nowIso(),
      error,
    },
  })

  const collectDocs = (root: Document = document): Document[] => {
    const list: Document[] = [root]
    for (const frame of Array.from(root.querySelectorAll('iframe, frame'))) {
      try {
        const sub = (frame as HTMLIFrameElement).contentDocument || (frame as HTMLIFrameElement).contentWindow?.document
        if (sub) list.push(...collectDocs(sub))
      } catch {
        /* ignore */
      }
    }
    return list
  }

  const findInDocs = <T extends Element>(pred: (doc: Document) => T | null): T | null => {
    for (const d of collectDocs(document)) {
      const hit = pred(d)
      if (hit) return hit
    }
    return null
  }

  const waitVisible = async <T extends HTMLElement>(pred: (doc: Document) => T | null, timeoutMs = 15000): Promise<T | null> => {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      const hit = findInDocs(pred)
      if (hit && hit.offsetParent !== null && hit.offsetWidth > 0 && hit.offsetHeight > 0) return hit
      await sleep(300)
    }
    return null
  }

  const cleanupFloaters = (): void => {
    for (const d of collectDocs(document)) {
      d.querySelectorAll('.ztree, div[class*="ztree"], div[style*="z-index:1000006"], div[class*="calendar"]').forEach(el => {
        el.remove()
      })
      d.querySelectorAll('#jpwOverlay, .modal-backdrop, .layui-layer-loading, .jpw-loading, .smokebg, [id*="smoke-bg"]').forEach(el => {
        ;(el as HTMLElement).style.display = 'none'
      })
    }
  }

  try {
    cleanupFloaters()

    // 1. Locate FINSID.NAME00 search box & query caseNumber
    const searchInput = await waitVisible(
      d =>
        d.querySelector<HTMLInputElement>('input[data-bind="FINSID.NAME00"]') ??
        d.querySelector<HTMLInputElement>('td.searchTd[index="00"] input'),
      15000
    )
    if (!searchInput) return fail('未找到列表页客户文号搜索框 (FINSID.NAME00)，请先停留在「国内答复」列表页。')

    const listDoc = searchInput.ownerDocument
    searchInput.focus()
    searchInput.value = ''
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(150)
    searchInput.value = payload.caseNumber
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    searchInput.dispatchEvent(new Event('change', { bubbles: true }))
    searchInput.dispatchEvent(new Event('blur', { bubbles: true }))
    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true }))
    await sleep(400)

    const queryBtn = await waitVisible(d => d.querySelector<HTMLInputElement>('input[type="submit"][value="查询"]'), 10000)
    if (!queryBtn) return fail('未找到「查询」按钮。')
    queryBtn.click()
    await sleep(1400)

    for (let i = 0; i < 30; i += 1) {
      const loading = findInDocs(d =>
        Array.from(d.querySelectorAll<HTMLElement>('.layui-layer-loading, .loading, .jpw-loading')).find(
          el => el.style.display !== 'none' && el.offsetParent !== null
        ) ?? null
      )
      if (!loading) break
      await sleep(300)
    }

    // 2. Find matching case link and open detail
    let targetLink: HTMLElement | null = null
    const linkDeadline = Date.now() + 15000
    while (Date.now() < linkDeadline && !targetLink) {
      for (const d of collectDocs(listDoc)) {
        const links = Array.from(d.querySelectorAll<HTMLElement>('td[role="gridcell"][colname="FINSID.NAME"] a'))
        for (const link of links) {
          if (link.offsetParent !== null && (link.textContent ?? '').includes(payload.caseNumber)) {
            targetLink = link
            break
          }
        }
        if (targetLink) break
      }
      if (!targetLink) await sleep(350)
    }
    if (!targetLink) return fail(`列表查询后未找到包含文号 ${payload.caseNumber} 的案件记录。`)

    if (typeof targetLink.onclick === 'function') targetLink.onclick(new PointerEvent('click'))
    else targetLink.click()
    steps.push({ name: '检索并打开案件详情', ok: true, detail: payload.caseNumber })
    await sleep(1500)

    // 3. Fill ACTIONDATE & read APPNO
    const dateInput = await waitVisible(d => d.querySelector<HTMLInputElement>('input[name="ACTIONDATE"]'), 15000)
    if (!dateInput) return fail('详情页加载超时（未找到 input[name="ACTIONDATE"]）。')
    const detailDoc = dateInput.ownerDocument
    dateInput.focus()
    dateInput.value = payload.officialPostDate
    dateInput.dispatchEvent(new Event('input', { bubbles: true }))
    dateInput.dispatchEvent(new Event('change', { bubbles: true }))
    dateInput.dispatchEvent(new Event('blur', { bubbles: true }))
    detailDoc.body?.click()
    await sleep(600)

    const appnoEl = findInDocs(d => d.querySelector<HTMLInputElement>('input[data-bind="APPNO"]'))
    const pageAppNo = (appnoEl?.value ?? '').trim() || payload.appNo
    steps.push({ name: '填写官方发文日并校验申请号', ok: true, detail: `${payload.officialPostDate} / ${pageAppNo}` })

    // 4. Upload each file via DataTransfer + select zTree file type
    for (let idx = 0; idx < payload.files.length; idx += 1) {
      const fileItem = payload.files[idx]
      const fileSeq = idx + 1
      const fileInput = await waitVisible(d => d.querySelector<HTMLInputElement>('input[type="file"][name="qqfile"]'), 10000)
      if (!fileInput) return fail(`未找到第 ${fileSeq} 个文件上传控件 (qqfile)。`, pageAppNo)

      const bin = atob(fileItem.base64)
      const bytes = new Uint8Array(bin.length)
      for (let b = 0; b < bin.length; b += 1) bytes[b] = bin.charCodeAt(b)
      const fileObj = new File([bytes], fileItem.name, { type: fileItem.mimeType || 'application/pdf' })
      const dt = new DataTransfer()
      dt.items.add(fileObj)
      fileInput.files = dt.files
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
      await sleep(1600)

      const triggerId = `fileType${fileSeq}_text`
      const triggerEl = await waitVisible(d => d.getElementById(triggerId), 8000)
      if (!triggerEl) return fail(`未找到文件类型选择器 #${triggerId}。`, pageAppNo)
      triggerEl.click()
      await sleep(800)

      const prefix = triggerId.slice(0, triggerId.lastIndexOf('_'))
      const win = triggerEl.ownerDocument.defaultView as (Window & { jQuery?: { fn?: { zTree?: { getZTreeObj?: (id: string) => { expandAll?: (b: boolean) => void } } } } }) | null
      try {
        win?.jQuery?.fn?.zTree?.getZTreeObj?.(prefix)?.expandAll?.(true)
      } catch {
        /* ignore */
      }
      await sleep(500)

      const searchEl = findInDocs(d => d.getElementById(`${prefix}_search`)) as HTMLInputElement | null
      if (searchEl) {
        searchEl.value = fileItem.targetTypeLabel
        searchEl.dispatchEvent(new Event('input', { bubbles: true }))
        searchEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }))
        await sleep(900)
      }

      const targetNorm = fileItem.targetTypeLabel.replace(/\s+/g, '')
      const nodeLink = findInDocs(d => {
        const anchors = Array.from(d.querySelectorAll<HTMLElement>('.ztree li a'))
        for (const a of anchors) {
          const span = a.querySelector<HTMLElement>('span[treenode_span]')
          const spanTxt = (span?.textContent ?? '').replace(/\s+/g, '')
          const titleTxt = (a.getAttribute('title') ?? '').replace(/\s+/g, '')
          if (spanTxt === targetNorm || titleTxt === targetNorm) return a
        }
        return null
      })
      if (!nodeLink) return fail(`zTree 未找到节点「${fileItem.targetTypeLabel}」。`, pageAppNo)
      nodeLink.click()
      await sleep(600)
      cleanupFloaters()
      await sleep(400)
    }
    steps.push({ name: '上传附件并设置文件类型', ok: true, detail: `${payload.files.length} 个文件` })

    // 5. Submit & confirm dialog
    const submitBtn = await waitVisible(
      d => Array.from(d.querySelectorAll<HTMLElement>('button.btn-info')).find(b => (b.textContent ?? '').trim() === '提交') ?? null,
      10000
    )
    if (!submitBtn) return fail('未找到详情页「提交」按钮。', pageAppNo)
    submitBtn.click()
    await sleep(1000)

    const okBtn = await waitVisible(
      d =>
        Array.from(d.querySelectorAll<HTMLElement>('button')).find(b => {
          const txt = (b.textContent ?? '').trim()
          return txt === '确定' || txt === 'OK' || txt.includes('完成')
        }) ?? null,
      5000
    )
    if (okBtn) {
      okBtn.click()
      await sleep(1200)
    }
    steps.push({ name: '提交并返回列表', ok: true })

    return {
      ok: true,
      receipt: {
        caseNumber: payload.caseNumber,
        status: 'submitted',
        appNo: pageAppNo,
        steps,
        finishedAt: nowIso(),
      },
    }
  } catch (error: unknown) {
    return fail(error instanceof Error ? error.message : '美的 IPMS 提交异常。')
  }
}

export async function runMideaIpmsSendCodePageWorld(
  account: string,
  password: string,
  emailPrefix: string
): Promise<{ ok: boolean; stage: 'already_logged_in' | 'code_sent' | 'error'; error?: string }> {
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
  const waitVisible = async <T extends HTMLElement>(selector: string, timeoutMs = 15000): Promise<T | null> => {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      const el = document.querySelector<T>(selector)
      if (el && el.offsetParent !== null && el.offsetWidth > 0 && el.offsetHeight > 0) return el
      await sleep(250)
    }
    return null
  }
  const setInputVal = (el: HTMLInputElement, val: string) => {
    el.focus()
    el.value = val
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }

  try {
    const portalMenu = Array.from(document.querySelectorAll<HTMLElement>('a.dropdown-toggle')).find(
      a => (a.textContent ?? '').trim() === '流程中心'
    )
    if (portalMenu) return { ok: true, stage: 'already_logged_in' }

    const uname = await waitVisible<HTMLInputElement>('#uname', 15000)
    const passwd = await waitVisible<HTMLInputElement>('#passwd', 5000)
    const agree = await waitVisible<HTMLInputElement>('#privatecheck', 5000)
    const btnLogin = await waitVisible<HTMLElement>('#btnLogin', 5000)
    if (!uname || !passwd || !btnLogin) {
      return { ok: false, stage: 'error', error: '未找到美的 IPMS 登录表单（#uname / #passwd / #btnLogin）。' }
    }

    setInputVal(uname, account)
    await sleep(150)
    setInputVal(passwd, password)
    await sleep(150)
    if (agree && !agree.checked) agree.click()
    await sleep(150)
    btnLogin.click()

    const emailInput = await waitVisible<HTMLInputElement>('#email', 20000)
    const sendBtn = await waitVisible<HTMLElement>('.btnSendEmail', 10000)
    if (!emailInput || !sendBtn) {
      return { ok: false, stage: 'error', error: '账号密码校验后未出现邮箱验证码输入框（#email / .btnSendEmail）。' }
    }
    setInputVal(emailInput, emailPrefix)
    await sleep(250)
    sendBtn.click()
    await sleep(600)
    return { ok: true, stage: 'code_sent' }
  } catch (error: unknown) {
    return {
      ok: false,
      stage: 'error',
      error: error instanceof Error ? error.message : '发送美的登录验证码失败。',
    }
  }
}

export async function runMideaIpmsFinishLoginPageWorld(code: string): Promise<{ ok: boolean; error?: string }> {
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
  try {
    const codeInput = document.querySelector<HTMLInputElement>('.emailcode')
    const submitBtn = document.querySelector<HTMLElement>('.emailBtnLogin')
    if (!codeInput || !submitBtn) {
      return { ok: false, error: '未找到邮箱验证码输入框（.emailcode）或登录按钮（.emailBtnLogin）。' }
    }
    codeInput.focus()
    codeInput.value = code
    codeInput.dispatchEvent(new Event('input', { bubbles: true }))
    codeInput.dispatchEvent(new Event('change', { bubbles: true }))
    await sleep(200)
    submitBtn.click()

    const end = Date.now() + 12000
    while (Date.now() < end) {
      const portalMenu = Array.from(document.querySelectorAll<HTMLElement>('a.dropdown-toggle')).find(
        a => (a.textContent ?? '').trim() === '流程中心'
      )
      if (portalMenu || !location.pathname.includes('login')) {
        return { ok: true }
      }
      await sleep(300)
    }
    return { ok: true }
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : '提交美的登录验证码失败。' }
  }
}

/**
 * Injected into an open `https://ipms.midea.com` tab MAIN world as a same-origin
 * fallback for `fetchMideaDomesticPendingTasks` when background SW cookies are blocked.
 * Self-contained, zero closures.
 */
export async function runMideaTabFetchPendingTasksPageWorld(): Promise<MideaIpmsExportReply> {
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v).trim() : ''
  const normDate = (raw: unknown): string => {
    const txt = asText(raw)
    if (!txt) return ''
    const m = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(txt)
    return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : ''
  }
  const normId = (raw: unknown): string => {
    const text = asText(raw)
    if (!text) return ''
    const m = /[A-Z0-9]+(?:-[A-Z0-9]+)*/i.exec(text)
    return m ? m[0] : text
  }
  const isSubmitNode = (value: unknown): boolean =>
    /^代理机构递交(?:\s*\(Filed by agency\))?$/i.test(asText(value))

  try {
    const pageSize = 100
    const allRows: Record<string, unknown>[] = []
    const seenIds = new Set<string>()
    let expectedCount: number | undefined
    for (let pageIndex = 1; pageIndex <= 20; pageIndex += 1) {
      const parms = [
        JSON.stringify({
          Mode: 3,
          TableName: 'WFOINS',
          PageIndex: pageIndex,
          PageSize: String(pageSize),
          UseProjectField: true,
          FuncCode: '0603',
          QueryType: '1',
          FixField: '',
          GroupField: null,
          RefFields: null,
          Sort: '',
          SqlMode: 1,
          TableFilter: {
            And: true,
            Not: false,
            OperateMode: '3',
            ChildFilters: [
              {
                And: true,
                Not: false,
                FilterName: 'FINSID.CTASKMEMO',
                FilterValue: '递交',
                OperateMode: 0,
                ChildFilters: null,
              },
            ],
          },
          ProjectParam: 'Approve03',
          parms: '["",""]',
          serverId: '000005J9WPJAP0000A63',
          queryType: '2',
        }),
        JSON.stringify({
          ModuleId: null,
          WorkClass: '03',
          WorkId: null,
          FlowId: null,
          ApproveState: null,
          SUFixFieldParam: 'Approve03_00001BJNU3PRK000AA01',
        }),
      ]
      const resp = await fetch('/Common/invoke', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams({
          funcCode: '0603:000005J9WPJAP0000A63',
          parms: JSON.stringify(parms),
        }).toString(),
      })
      if (!resp.ok) return { ok: false, error: `美的 IPMS 接口 /Common/invoke 失败 (HTTP ${resp.status})` }
      const block = asRec(await resp.json())
      const pageRows = asArr(block.Data)
      const countValue = Number(block.Total ?? block.Count ?? Number.NaN)
      if (Number.isInteger(countValue) && countValue >= 0) {
        if (expectedCount !== undefined && expectedCount !== countValue) {
          return { ok: false, error: '美的 IPMS 待办分页总数变化，请重试。' }
        }
        expectedCount = countValue
      }
      for (const row of pageRows) {
        const id = asText(row.ID)
        if (!id || seenIds.has(id)) continue
        seenIds.add(id)
        allRows.push(row)
      }
      if (expectedCount !== undefined) {
        if (allRows.length >= expectedCount || pageRows.length < pageSize) break
      } else if (pageRows.length < pageSize) {
        break
      }
    }

    const tasks: MideaIpmsTaskContext[] = []
    const managementIds: string[] = []
    const seenCase = new Set<string>()
    for (const row of allRows) {
      const id = asText(row.ID)
      if (!id || !isSubmitNode(row['FINSID.CTASKMEMO'] ?? row['TINSID.TASKNAME'])) continue
      const caseNumber = normId(row['DATAID.PATENTID.MANAGERNO'] ?? row['FINSID.NAME'])
      if (!caseNumber || caseNumber.toUpperCase().includes('-WO') || seenCase.has(caseNumber)) continue
      seenCase.add(caseNumber)
      managementIds.push(caseNumber)
      const appNo = asText(row['DATAID.PATENTID.APPNO'])
      const workClass = asText(row['DATAID.WORKCLASSNAME'])
      const processStartDate = normDate(row['FINSID.CDATE'])
      const submitNodeStartDate = normDate(row.SDATE)
      const deadline = normDate(row.DEADLINE)
      const workflowInstanceId = asText(row.FINSID)
      tasks.push({
        caseNumber,
        ...(appNo ? { appNo } : {}),
        ...(workClass ? { workClass } : {}),
        ...(processStartDate ? { processStartDate } : {}),
        ...(submitNodeStartDate ? { submitNodeStartDate } : {}),
        ...(deadline ? { deadline } : {}),
        pendingTaskId: id,
        ...(workflowInstanceId ? { workflowInstanceId } : {}),
      })
    }
    return {
      ok: true,
      managementIds,
      tasks,
      exportTriggered: false,
      message: `已通过纯接口直取国内答复待递交列表（共 ${managementIds.length} 条）。`,
    }
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : '读取美的 IPMS 待办列表失败。' }
  }
}

export function createMideaAutomationHandler(host: MideaAutomationHost) {
  const wal = new MideaOaFeedbackWal(host.journal)
  const checkSession = host.checkSession ?? defaultCheckSession
  const toTabInfo = (tab: { id?: number; title?: string; url?: string }): MideaIpmsTabInfo => ({
    id: tab.id!,
    title: typeof tab.title === 'string' && tab.title.trim() ? tab.title.trim() : '美的 IPMS',
    url: tab.url ?? MIDEA_IPMS_ORIGIN,
  })
  const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const verifySessionWithTabFallback = async (
    tabsHint?: Array<{ id?: number; title?: string; url?: string }>
  ): Promise<MideaSessionInfo> => {
    const direct = await checkSession()
    if (direct.loggedIn) return direct
    const allTabs = tabsHint ?? (await host.queryTabs())
    const bestTab = pickBestIpmsTabs(allTabs).find(t => !(t.url ?? '').includes('/login'))
    if (bestTab && Number.isSafeInteger(bestTab.id)) {
      try {
        const res = await host.executeScript({
          target: { tabId: bestTab.id!, frameIds: [0] },
          world: 'MAIN',
          func: runMideaTabSessionCheckPageWorld,
          args: [],
        })
        const tabSession = res[0]?.result as MideaSessionInfo | undefined
        if (tabSession?.loggedIn) return tabSession
      } catch {
        // Ignore script injection errors on restricted tabs and fall through with direct result
      }
    }
    return direct
  }

  return async (message: unknown, sender: chrome.runtime.MessageSender): Promise<unknown> => {
    if (!isAppSender(sender, host.extensionId) || !isRecord(message) || message.channel !== MIDEA_AUTOMATION_CHANNEL) {
      return { ok: false, error: '美的自动化调用方无效。' }
    }

    if (message.action === 'listIpmsTabs') {
      try {
        const tabs = await host.queryTabs()
        return {
          ok: true,
          tabs: pickBestIpmsTabs(tabs).map(toTabInfo),
        } satisfies MideaListTabsReply
      } catch {
        return { ok: false, error: '读取美的 IPMS 标签页失败。' } satisfies MideaListTabsReply
      }
    }

    if (message.action === 'checkIpmsSession') {
      try {
        const allTabs = await host.queryTabs()
        const session = await verifySessionWithTabFallback(allTabs)
        const tabs = pickBestIpmsTabs(allTabs).map(toTabInfo)
        return {
          ok: true,
          loggedIn: session.loggedIn,
          userName: session.userName,
          userCode: session.userCode,
          tabs,
          message: session.loggedIn
            ? `美的 IPMS 会话有效${session.userName ? `（${session.userName}）` : ''}，可直接复用。`
            : `当前未登录美的 IPMS${session.message ? `（${session.message}）` : ''}，可使用智能验证码登录或手动登录。`,
        } satisfies MideaSessionReply
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '检测美的 IPMS 登录状态失败。',
        } satisfies MideaSessionReply
      }
    }

    if (message.action === 'autoLoginIpms') {
      try {
        const initialTabs = await host.queryTabs()
        const initialSession = await verifySessionWithTabFallback(initialTabs)
        const existingTabs = pickBestIpmsTabs(initialTabs)
        if (initialSession.loggedIn) {
          let activeTab = existingTabs[0]
          if (!activeTab) {
            activeTab = await host.createTab(MIDEA_IPMS_ORIGIN)
          }
          const tabInfo = Number.isSafeInteger(activeTab?.id) ? toTabInfo(activeTab) : undefined
          return {
            ok: true,
            reused: true,
            loggedIn: true,
            userName: initialSession.userName,
            tab: tabInfo,
            message: `检测到美的 IPMS 已登录${initialSession.userName ? `（${initialSession.userName}）` : ''}，已直接复用当前会话。`,
          } satisfies MideaAutoLoginReply
        }

        let targetTab = existingTabs[0]
        if (!targetTab || !Number.isSafeInteger(targetTab.id)) {
          targetTab = await host.createTab(MIDEA_IPMS_LOGIN_URL)
          await wait(2200)
        }
        if (!Number.isSafeInteger(targetTab.id)) {
          return {
            ok: false,
            reused: false,
            loggedIn: false,
            error: '未能打开美的 IPMS 登录标签页。',
          } satisfies MideaAutoLoginReply
        }
        const tabInfo = toTabInfo(targetTab)

        if (!isValidCredentials(message.credentials)) {
          return {
            ok: false,
            reused: false,
            loggedIn: false,
            tab: tabInfo,
            error: '未检测到有效登录态；请先在“自动登录配置”填写账号、密码与邮箱前缀，或在已打开的登录页完成手动登录。',
          } satisfies MideaAutoLoginReply
        }

        const sendRes = await host.executeScript({
          target: { tabId: targetTab.id!, frameIds: [0] },
          world: 'MAIN',
          func: runMideaIpmsSendCodePageWorld,
          args: [
            message.credentials.account.trim(),
            message.credentials.password,
            message.credentials.emailPrefix.trim(),
          ],
        })
        const sendPayload = sendRes[0]?.result as
          | { ok: boolean; stage: 'already_logged_in' | 'code_sent' | 'error'; error?: string }
          | undefined

        if (!sendPayload?.ok) {
          return {
            ok: false,
            reused: false,
            loggedIn: false,
            tab: tabInfo,
            error: sendPayload?.error || '触发美的登录验证码发送失败。',
          } satisfies MideaAutoLoginReply
        }

        if (sendPayload.stage === 'already_logged_in') {
          const verified = await checkSession()
          return {
            ok: true,
            reused: true,
            loggedIn: true,
            userName: verified.userName,
            tab: tabInfo,
            message: '检测到美的 IPMS 页面已登录，已直接复用当前会话。',
          } satisfies MideaAutoLoginReply
        }

        // Poll https://exmail.qq.com for fresh verification code
        const allTabs = await host.queryTabs()
        const mailTab = allTabs.find(t => Number.isSafeInteger(t.id) && isExmailTab(t))
        if (!mailTab || !Number.isSafeInteger(mailTab.id)) {
          return {
            ok: false,
            reused: false,
            loggedIn: false,
            tab: tabInfo,
            error: '验证码已发送，但未检测到已登录的腾讯企业邮（https://exmail.qq.com）标签页，请打开企业邮或手动输入验证码。',
          } satisfies MideaAutoLoginReply
        }

        let code = ''
        for (let attempt = 0; attempt < 6; attempt += 1) {
          await wait(attempt === 0 ? 2500 : 2500)
          const codeRes = await host.executeScript({
            target: { tabId: mailTab.id!, frameIds: [0] },
            world: 'MAIN',
            func: runMideaExmailCodePageWorld,
            args: [],
          })
          const codeReply = codeRes[0]?.result as MideaVerifyCodeReply | undefined
          if (codeReply?.ok && codeReply.code) {
            code = codeReply.code
            break
          }
        }

        if (!code) {
          return {
            ok: false,
            reused: false,
            loggedIn: false,
            tab: tabInfo,
            error: '已触发发送验证码，但轮询企业邮超时未读取到最新验证码，请在页面手动输入验证码完成登录。',
          } satisfies MideaAutoLoginReply
        }

        const finishRes = await host.executeScript({
          target: { tabId: targetTab.id!, frameIds: [0] },
          world: 'MAIN',
          func: runMideaIpmsFinishLoginPageWorld,
          args: [code],
        })
        const finishPayload = finishRes[0]?.result as { ok: boolean; error?: string } | undefined
        if (!finishPayload?.ok) {
          return {
            ok: false,
            reused: false,
            loggedIn: false,
            tab: tabInfo,
            error: finishPayload?.error || '填写验证码登录失败。',
          } satisfies MideaAutoLoginReply
        }

        await wait(1200)
        const afterSession = await checkSession()
        if (!afterSession.loggedIn) {
          return {
            ok: false,
            reused: false,
            loggedIn: false,
            tab: tabInfo,
            error: '已提交验证码，但会话接口尚未确认登录成功，请在美的标签页确认是否进入系统首页。',
          } satisfies MideaAutoLoginReply
        }

        return {
          ok: true,
          reused: false,
          loggedIn: true,
          userName: afterSession.userName,
          tab: tabInfo,
          codeUsed: true,
          message: `已自动获取企业邮验证码并完成美的 IPMS 登录${afterSession.userName ? `（${afterSession.userName}）` : ''}。`,
        } satisfies MideaAutoLoginReply
      } catch (error: unknown) {
        return {
          ok: false,
          reused: false,
          loggedIn: false,
          error: error instanceof Error ? error.message : '智能登录美的 IPMS 失败。',
        } satisfies MideaAutoLoginReply
      }
    }

    if (message.action === 'fetchEasyAttachments') {
      const rawFiles = Array.isArray(message.files) ? message.files : []
      const refs = rawFiles.filter(
        (item): item is MideaEasyFileRef =>
          isRecord(item) &&
          typeof item.fileNo === 'string' &&
          item.fileNo.trim().length > 0 &&
          typeof item.fileName === 'string' &&
          item.fileName.trim().length > 0
      )
      if (refs.length === 0) {
        return { ok: false, error: '没有需要从 EASY 拉取的有效文件编号。' } satisfies MideaFetchEasyFileReply
      }
      const rawOrigin = host.getEasyOrigin?.() ?? null
      const easyOrigin = rawOrigin ? trustedOrigin(rawOrigin) : null
      if (!easyOrigin) {
        return { ok: false, error: '未检测到已连接的 EASY 账号，请先在浏览器连接 EASY。' } satisfies MideaFetchEasyFileReply
      }
      const fetcher = host.fetchEasyFile ?? globalThis.fetch.bind(globalThis)
      const bytesToBase64 = (bytes: Uint8Array): string => {
        let binary = ''
        const chunk = 0x8000
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
        }
        return btoa(binary)
      }
      const guessMime = (name: string): string => {
        const lower = name.toLowerCase()
        if (lower.endsWith('.pdf')) return 'application/pdf'
        if (lower.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        if (lower.endsWith('.doc')) return 'application/msword'
        return 'application/octet-stream'
      }
      const isZipBytes = (bytes: Uint8Array): boolean =>
        bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04

      try {
        const fetchOneRef = async (
          ref: MideaEasyFileRef
        ): Promise<{ ok: true; files: MideaUploadAttachment[] } | { ok: false; error: string }> => {
          const params = buildDownloadParams([ref.fileNo.trim()], [ref.fileName.trim()])
          if (!params) return { ok: true, files: [] }
          const prepRes = await fetcher(`${easyOrigin}/AjaxServers/BaseInfo.ashx`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
            body: params.toString(),
          })
          if (!prepRes.ok) {
            return { ok: false, error: `EASY 打包接口返回 HTTP ${prepRes.status}（${ref.fileName}）。` }
          }
          const prepJson = (await prepRes.json()) as unknown
          const handle = readDownloadHandle(prepJson)
          if (!handle.ok) {
            return { ok: false, error: handle.error.message }
          }
          const query = new URLSearchParams({ guid: handle.data.fileGuid })
          if (handle.data.fileSize !== null) query.set('file_size', String(handle.data.fileSize))
          const fileRes = await fetcher(`${easyOrigin}/AjaxServers/FileHandler.ashx?${query.toString()}`, {
            method: 'GET',
            credentials: 'include',
          })
          if (!fileRes.ok) {
            return { ok: false, error: `下载 EASY 附件失败（HTTP ${fileRes.status}：${ref.fileName}）。` }
          }
          const buf = new Uint8Array(await fileRes.arrayBuffer())
          if (buf.length === 0) {
            return { ok: false, error: `EASY 返回了空文件（${ref.fileName}）。` }
          }
          const contentType = fileRes.headers.get('content-type') ?? ''
          if (/text\/html/i.test(contentType)) {
            return { ok: false, error: 'EASY 登录态已失效，请重新连接 EASY 账号后再拉取附件。' }
          }

          const contentDisposition = fileRes.headers.get('content-disposition') ?? ''
          const isDocxTarget = /\.docx$/i.test(ref.fileName) && !/\.zip\b/i.test(contentDisposition)
          if (isZipBytes(buf) && !isDocxTarget) {
            const reader = new ZipReader(new BlobReader(new Blob([buf])))
            try {
              const entries = await reader.getEntries()
              const isOpenXmlDoc = entries.some(
                e => /^\[Content_Types\]\.xml$/i.test(e.filename) || /^word\//i.test(e.filename)
              )
              if (isOpenXmlDoc) {
                return {
                  ok: true,
                  files: [{
                    name: ref.fileName,
                    mimeType: guessMime(ref.fileName),
                    base64: bytesToBase64(buf),
                    targetTypeLabel: ref.targetTypeLabel,
                  }],
                }
              }
              const validEntries = entries.filter(e => !e.directory && /\.(pdf|doc|docx)$/i.test(e.filename))
              if (validEntries.length === 0) {
                return {
                  ok: false,
                  error: `EASY 压缩包中未找到可上传的 PDF/DOC/DOCX 文件（${ref.fileName}）。`,
                }
              }
              const extracted: MideaUploadAttachment[] = []
              for (const entry of validEntries) {
                if (entry.directory) continue
                const entryBytes = await entry.getData(new Uint8ArrayWriter())
                const baseName = entry.filename.split(/[/\\]/).pop() || ref.fileName
                extracted.push({
                  name: baseName,
                  mimeType: guessMime(baseName),
                  base64: bytesToBase64(entryBytes),
                  targetTypeLabel:
                    validEntries.length === 1 ? ref.targetTypeLabel : resolveMideaFileTypeLabel(baseName),
                })
              }
              return { ok: true, files: extracted }
            } finally {
              await reader.close()
            }
          }
          return {
            ok: true,
            files: [{
              name: ref.fileName,
              mimeType: guessMime(ref.fileName),
              base64: bytesToBase64(buf),
              targetTypeLabel: ref.targetTypeLabel,
            }],
          }
        }

        const results = await Promise.all(refs.map(fetchOneRef))
        const firstFail = results.find(r => !r.ok)
        if (firstFail && !firstFail.ok) {
          return { ok: false, error: firstFail.error } satisfies MideaFetchEasyFileReply
        }
        const attachments = results.flatMap(r => (r.ok ? r.files : []))
        return { ok: true, files: attachments } satisfies MideaFetchEasyFileReply
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '从 EASY 拉取附件失败。',
        } satisfies MideaFetchEasyFileReply
      }
    }

    if (message.action === 'openIpmsLoginTab') {
      try {
        const existing = pickBestIpmsTabs(await host.queryTabs())[0]
        if (existing && Number.isSafeInteger(existing.id)) {
          await host.focusTab?.(existing.id!)
          return {
            ok: true,
            tab: toTabInfo(existing),
          } satisfies MideaOpenLoginTabReply
        }
        const created = await host.createTab(MIDEA_IPMS_LOGIN_URL)
        if (!Number.isSafeInteger(created.id)) {
          return { ok: false, error: '未能打开美的 IPMS 直连标签页。' } satisfies MideaOpenLoginTabReply
        }
        return {
          ok: true,
          tab: {
            id: created.id!,
            title: created.title || '美的 IPMS 登录',
            url: created.url || MIDEA_IPMS_LOGIN_URL,
          },
        } satisfies MideaOpenLoginTabReply
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '无法打开美的 IPMS 直连页面。',
        } satisfies MideaOpenLoginTabReply
      }
    }

    if (message.action === 'fetchExmailVerifyCode') {
      try {
        const tabs = await host.queryTabs()
        const mailTab = tabs.find(tab => Number.isSafeInteger(tab.id) && isExmailTab(tab))
        if (!mailTab || !Number.isSafeInteger(mailTab.id)) {
          return { ok: false, error: '未检测到已打开的腾讯企业邮（https://exmail.qq.com）标签页。' } satisfies MideaVerifyCodeReply
        }
        const results = await host.executeScript({
          target: { tabId: mailTab.id!, frameIds: [0] },
          world: 'MAIN',
          func: runMideaExmailCodePageWorld,
          args: [],
        })
        const reply = results[0]?.result
        if (isRecord(reply) && typeof reply.ok === 'boolean') return reply
        return { ok: false, error: '企业邮页面未返回验证码结果。' } satisfies MideaVerifyCodeReply
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '读取企业邮验证码失败。',
        } satisfies MideaVerifyCodeReply
      }
    }

    if (message.action === 'submitIpmsCase') {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截美的 IPMS 提交写入。' } satisfies MideaSubmitCaseReply
      }
      if (!isValidSubmitPayload(message.item)) {
        return { ok: false, error: '美的提交参数不完整（缺少客户文号、官方发文日、有效附件或附件格式错误）。' } satisfies MideaSubmitCaseReply
      }
      const item = message.item

      try {
        const caseNumber = item.caseNumber.trim()
        const session = await checkSession()
        const operator = session.loggedIn ? session.userCode?.trim().toUpperCase() : undefined
        if (!operator) throw new Error('未能确认美的 IPMS 登录账号，请重新登录后再提交。')
        if (await hasLegacyPendingMideaWrite(host.journal, caseNumber.toUpperCase())) {
          throw new Error('该案件有旧版写入结果未确认，请先到美的 IPMS 核对。')
        }
        const task = await (host.resolveSubmitTask ?? resolveMideaSubmitTask)(caseNumber)
        if (!task) throw new Error(`美的 IPMS 待我处理未找到「${caseNumber}」的待递交（代理机构递交）流程。`)
        if (!task.id || !task.workflowInstanceId || !task.taskId) {
          throw new Error('美的 IPMS 待办节点缺少稳定的任务标识，请刷新后重新选择。')
        }
        const taskIdentity = { pendingTaskId: task.id, workflowInstanceId: task.workflowInstanceId, taskId: task.taskId }
        if (item.expectedTask && (
          item.expectedTask.pendingTaskId !== taskIdentity.pendingTaskId ||
          item.expectedTask.workflowInstanceId !== taskIdentity.workflowInstanceId ||
          (item.expectedTask.taskId && item.expectedTask.taskId !== taskIdentity.taskId)
        )) throw new Error('美的 IPMS 当前待办已进入新轮次，请刷新任务列表后重新选择。')
        const scope = JSON.stringify(['midea-oa-feedback-v2', MIDEA_IPMS_ORIGIN, operator, task.id])
        const submitCase = host.submitCaseApi ?? executeMideaSubmitCaseApi
        const { receipt } = await wal.run(
          scope,
          true,
          'submit-ipms-case',
          () => host.isWriteSwitchOpen(),
          async checkpoint => {
            let writeStarted = false
            const raw = await submitCase(item, undefined, {
              task,
              beforeWrite: async () => {
                const current = await checkSession()
                if (!host.isWriteSwitchOpen() || !current.loggedIn || current.userCode?.trim().toUpperCase() !== operator) {
                  throw new Error('美的 IPMS 登录账号或写开关已变化，已停止本次写入。')
                }
                if (!writeStarted) {
                  await checkpoint({ writeStarted: true })
                  writeStarted = true
                }
              },
            })
            if (raw.ok) return { receipt: { ...raw.receipt, taskIdentity } }
            const error = writeStarted ? `${raw.error}。请先到美的 IPMS 核对附件和审批状态。` : raw.error
            if (raw.receipt) return { receipt: { ...raw.receipt, taskIdentity, status: 'failed', error } }
            return {
              receipt: {
                caseNumber: item.caseNumber,
                status: 'failed',
                taskIdentity,
                steps: [],
                finishedAt: new Date().toISOString(),
                error,
              },
            }
          },
          {
            initial: { writeStarted: false },
            canResume: (value: unknown): value is { writeStarted: boolean } => isRecord(value) && value.writeStarted === false,
          }
        )

        if (receipt.status === 'submitted') {
          return { ok: true, receipt } satisfies MideaSubmitCaseReply
        }
        return { ok: false, error: receipt.error || '提交未完成', receipt } satisfies MideaSubmitCaseReply
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message.replace('请先到 EASY 核对。', '请先到美的 IPMS 核对。') : '美的 IPMS 提交未能完成。'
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
        } satisfies MideaSubmitCaseReply
      }
    }

    if (!Number.isSafeInteger(message.tabId)) {
      return { ok: false, error: '请先选择有效的美的 IPMS 标签页。' }
    }
    const tabId = message.tabId as number
    let tab: { id?: number; url?: string }
    try {
      tab = await host.getTab(tabId)
    } catch {
      return { ok: false, error: '美的 IPMS 标签页已关闭。' }
    }
    if (tab.id !== tabId || !isIpmsTab(tab)) {
      return { ok: false, error: '仅允许对已直连的 https://ipms.midea.com 标签页执行操作。' }
    }

    if (message.action === 'navigateAndExportIpms') {
      const triggerExcelExport = message.triggerExcelExport === true
      const fetchPending = host.fetchPendingTasks ?? fetchMideaDomesticPendingTasks
      const buildFastReply = (rawTasks: MideaIpmsTaskContext[]): Extract<MideaIpmsExportReply, { ok: true }> => {
        const seen = new Set<string>()
        const managementIds: string[] = []
        const tasks: MideaIpmsTaskContext[] = []
        for (const task of rawTasks) {
          const id = task.caseNumber.trim()
          if (!id || id.toUpperCase().includes('-WO') || seen.has(id)) continue
          seen.add(id)
          managementIds.push(id)
          tasks.push(task)
        }
        return {
          ok: true,
          managementIds,
          tasks,
          exportTriggered: false,
          message: `已通过纯接口直取国内答复待递交列表（共 ${managementIds.length} 条）。`,
        }
      }

      if (!triggerExcelExport) {
        try {
          const rawTasks = await fetchPending()
          return buildFastReply(rawTasks)
        } catch {
          try {
            const tabRes = await host.executeScript({
              target: { tabId, frameIds: [0] },
              world: 'MAIN',
              func: runMideaTabFetchPendingTasksPageWorld,
              args: [],
            })
            const fallback = tabRes[0]?.result
            if (isRecord(fallback) && typeof fallback.ok === 'boolean') return fallback
          } catch {
            /* fall through to error */
          }
          return { ok: false, error: '纯接口直取美的 IPMS 待办列表失败，请确认已登录并刷新 IPMS 页面。' } satisfies MideaIpmsExportReply
        }
      }

      try {
        const results = await host.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          func: runMideaIpmsExportPageWorld,
          args: [true],
        })
        const reply = results[0]?.result
        if (isRecord(reply) && reply.ok === true && Array.isArray(reply.tasks)) {
          const exportReply = reply as unknown as Extract<MideaIpmsExportReply, { ok: true }>
          let pendingByCase = new Map<string, MideaIpmsTaskContext>()
          try {
            const liveTasks = await fetchPending()
            pendingByCase = new Map(liveTasks.map(t => [t.caseNumber.trim().toUpperCase(), t]))
          } catch {
            /* keep DOM-extracted rows without enrichment if Approve03 fetch fails */
          }
          const tasks = (exportReply.tasks ?? []).map(rawTask => {
            if (!isRecord(rawTask) || typeof rawTask.caseNumber !== 'string') return rawTask
            const hit = pendingByCase.get(rawTask.caseNumber.trim().toUpperCase())
            if (!hit) return rawTask
            return {
              ...rawTask,
              ...(hit.pendingTaskId ? { pendingTaskId: hit.pendingTaskId } : {}),
              ...(hit.workflowInstanceId ? { workflowInstanceId: hit.workflowInstanceId } : {}),
            }
          })
          return { ...exportReply, tasks } satisfies MideaIpmsExportReply
        }
        if (isRecord(reply) && typeof reply.ok === 'boolean') return reply
        return { ok: false, error: '美的 IPMS 页面未返回列表数据。' } satisfies MideaIpmsExportReply
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '读取美的 IPMS 列表失败。',
        } satisfies MideaIpmsExportReply
      }
    }

    return { ok: false, error: '不支持的美的工作流操作。' }
  }
}
