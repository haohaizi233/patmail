import { findBuiltinDownloadNameTemplate } from '../query/file-builtin-templates'
import type { RecoveryTransport } from '../recovery/client'
import type { EasyConnectionContext } from '../shared/connection'
import { isRecord } from '../shared/guards'
import {
  TCL_AUTOMATION_CHANNEL,
  type TclCheckIpmsSessionReply,
  type TclEasyTemplateOption,
  type TclExecutionStep,
  type TclIpmsBatchDocItem,
  type TclIpmsBatchVerification,
  type TclIpmsTabInfo,
  type TclListIpmsTabsReply,
  type TclListTemplatesReply,
  type TclOpenIpmsTabReply,
  type TclParseType,
  type TclSyncWalStatesReply,
  type TclTransferFileItem,
  type TclUploadReceipt,
  type TclUploadReply,
  type TclVerifyIpmsArchiveReply,
  type TclWalProgress,
} from '../shared/tcl-transfer-channel'
import { inspectTclZipContent, validateTclDownloadInputs } from '../workflow/tcl-status-resilience'
import { WorkflowWal } from '../workflow/wal'

const APP_PATH = '/app.html'
const IPMS_ORIGIN = 'https://ipms.tcl.com'
const IPMS_UPLOAD_URL = `${IPMS_ORIGIN}/innoe-web/archiving/patent_archive/upload`
const IPMS_LOOP_URL = `${IPMS_ORIGIN}/innoe-web/archiving/patent_archive/loop`
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VALID_PARSE_TYPES = new Set<string>(['cpc', 'ocr', 'case_number', 'apply_number'])

class TclTransferWal extends WorkflowWal<{ receipt: TclUploadReceipt }, TclWalProgress> {
  protected completed({ receipt }: { receipt: TclUploadReceipt }): boolean {
    return receipt.status === 'uploaded'
  }
  protected notSent({ receipt }: { receipt: TclUploadReceipt }): boolean {
    return receipt.status === 'failed' && receipt.writeStarted === false
  }
}

export interface TclAutomationHost {
  extensionId: string
  journal: RecoveryTransport
  getConnectionContext(): EasyConnectionContext
  isWriteSwitchOpen(): boolean
  allowsEasyOrigin(origin: string): boolean
  warmEasySession?(): Promise<void>
  queryTabs(queryInfo: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]>
  createTab(createProperties: chrome.tabs.CreateProperties): Promise<chrome.tabs.Tab>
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

function isIpmsUrl(url?: string): boolean {
  if (!url) return false
  try {
    return new URL(url).origin === IPMS_ORIGIN
  } catch {
    return false
  }
}

/**
 * Injected into the connected EASY tab MAIN world: fetches download filename templates.
 * Pure API, zero happy-path sleep. Must stay completely self-contained.
 */
export async function runTclEasyListTemplatesPageWorld(): Promise<TclListTemplatesReply> {
  const TIMEOUT_MS = 20_000
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const isBusy = (msg: string): boolean => /系统繁忙|稍后重试|请稍候|busy/i.test(msg)
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  let lastErr = '读取命名模板失败。'
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, TIMEOUT_MS)
    try {
      const resp = await fetch('/AjaxServers/BaseInfo.ashx', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams({ Call: 'GetFileTempNameList', log_pagename: 'FileSearch.aspx' }).toString(),
        signal: controller.signal,
      })
      const text = await resp.text()
      if (!resp.ok) {
        lastErr = `HTTP ${resp.status}`
        if ((resp.status === 408 || resp.status === 429 || resp.status >= 500) && attempt < 3) {
          await waitMs(250 * attempt)
          continue
        }
        return { ok: false, error: `读取 EASY 命名模板失败（${lastErr}）。` }
      }
      let json: Record<string, unknown>
      try {
        json = asRec(JSON.parse(text))
      } catch {
        return { ok: false, error: 'EASY 登录态已失效，请重新登录后重试。' }
      }
      const ci = asRec(json.ClientInfo)
      if (ci.IsLogin === false) return { ok: false, error: 'EASY 登录态已失效，请重新登录后重试。' }
      if (ci.Status === false) {
        lastErr = asText(ci.Message) || '读取 EASY 命名模板失败。'
        if (isBusy(lastErr) && attempt < 3) {
          await waitMs(250 * attempt)
          continue
        }
        return { ok: false, error: lastErr }
      }
      const rawList = Array.isArray(json.TempNameList) ? json.TempNameList : []
      const templates: TclEasyTemplateOption[] = []
      for (const entry of rawList) {
        const row = asRec(entry)
        const id = asText(row.id)
        const tempName = asText(row.temp_name)
        const newFilename = asText(row.new_filename)
        const fileNameType = asText(row.file_name_type)
        if (!id || !tempName || !newFilename || !fileNameType) continue
        templates.push({ id, tempName, newFilename, fileNameType })
      }
      return { ok: true, templates }
    } catch (err) {
      lastErr = timedOut ? '请求超时' : err instanceof Error ? err.message : String(err)
      if (attempt < 3) {
        await waitMs(250 * attempt)
        continue
      }
    } finally {
      clearTimeout(timer)
    }
  }
  return { ok: false, error: lastErr }
}

export interface TclEasyPackZipResult {
  ok: true
  fileGuid: string
  byteLength: number
  chunksBase64: string[]
  resolvedCount: number
  notice: string
  steps: TclExecutionStep[]
}

/**
 * Injected into the connected EASY tab MAIN world: resolves template names via GetFileName,
 * packs via BaseInfo.ashx?Call=DownLoad, and fetches ZIP bytes in memory via FileHandler.ashx.
 * Pure API, zero happy-path sleep. Must stay completely self-contained.
 */
export async function runTclEasyPackZipPageWorld(
  items: TclTransferFileItem[],
  tempId: string,
  overrideRecipe: { newFilename: string; fileNameType: string } | null = null,
  resumeFileGuid: string | null = null
): Promise<TclEasyPackZipResult | { ok: false; error: string; steps: TclExecutionStep[] }> {
  const DEFAULT_TIMEOUT_MS = 60_000
  const PACK_TIMEOUT_MS = 180_000
  const NAME_BATCH = 40
  const CHUNK_BYTES = 512 * 1024
  const RETRY_DELAYS = [500, 1000, 2000, 3500]
  const DL_RETRY_DELAYS = [500, 1000, 2000]
  const FALLBACK_RECIPE = {
    newFilename: 'case_volume_customer;-;case_volume;-;file_desc',
    fileNameType: 'colname;txt;colname;txt;colname',
  }
  const steps: TclExecutionStep[] = []
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const isBusy = (msg: string): boolean => /系统繁忙|稍后重试|请稍候|busy/i.test(msg)
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const postRead = async (
    ashx: string,
    params: Record<string, string>,
    opts?: { timeoutMs?: number; maxAttempts?: number }
  ): Promise<Record<string, unknown>> => {
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const maxAttempts = opts?.maxAttempts ?? 5
    let lastErr = `EASY 接口 ${ashx} (${params.Call ?? ''}) 失败`
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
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
          lastErr = `HTTP ${resp.status}`
          if ((resp.status === 408 || resp.status === 429 || resp.status >= 500) && attempt < maxAttempts) {
            await waitMs(RETRY_DELAYS[Math.min(attempt - 1, RETRY_DELAYS.length - 1)])
            continue
          }
          throw Object.assign(new Error(lastErr), { nonRetryable: true })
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
        if (ci.Status === false) {
          lastErr = asText(ci.Message) || lastErr
          if (isBusy(lastErr) && attempt < maxAttempts) {
            await waitMs(RETRY_DELAYS[Math.min(attempt - 1, RETRY_DELAYS.length - 1)])
            continue
          }
          throw Object.assign(new Error(lastErr), { nonRetryable: true })
        }
        return json
      } catch (err) {
        if (err && typeof err === 'object' && 'nonRetryable' in err) throw err
        lastErr = timedOut ? `EASY 接口 ${params.Call ?? ''} 请求超时` : err instanceof Error ? err.message : String(err)
        if (attempt < maxAttempts) {
          await waitMs(RETRY_DELAYS[Math.min(attempt - 1, RETRY_DELAYS.length - 1)])
          continue
        }
        throw new Error(lastErr)
      } finally {
        clearTimeout(timer)
      }
    }
    throw new Error(lastErr)
  }

  const toBase64 = (bytes: Uint8Array): string => {
    let binary = ''
    const stride = 0x8000
    for (let offset = 0; offset < bytes.length; offset += stride) {
      const slice = bytes.subarray(offset, Math.min(offset + stride, bytes.length))
      binary += String.fromCharCode(...slice)
    }
    return btoa(binary)
  }

  const fetchZipBytes = async (guid: string, maxAttempts: number): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }> => {
    let lastZipErr = '拉取 EASY 打包 ZIP 失败。'
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const dlController = new AbortController()
      let timedOut = false
      const dlTimer = setTimeout(() => {
        timedOut = true
        dlController.abort()
      }, PACK_TIMEOUT_MS)
      try {
        const zipResp = await fetch(`/AjaxServers/FileHandler.ashx?guid=${encodeURIComponent(guid)}`, {
          method: 'GET',
          credentials: 'include',
          signal: dlController.signal,
        })
        if (!zipResp.ok) {
          lastZipErr = `拉取 EASY 打包 ZIP 失败（HTTP ${zipResp.status}）。`
          if ((zipResp.status === 408 || zipResp.status === 429 || zipResp.status >= 500) && attempt < maxAttempts) {
            await waitMs(DL_RETRY_DELAYS[Math.min(attempt - 1, DL_RETRY_DELAYS.length - 1)])
            continue
          }
          return { ok: false, error: lastZipErr }
        }
        const buf = new Uint8Array(await zipResp.arrayBuffer())
        if (buf.byteLength === 0) {
          return { ok: false, error: 'EASY 返回的 ZIP 压缩包为空。' }
        }
        const isZipMagic = buf.byteLength >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)
        if (!isZipMagic) {
          return { ok: false, error: 'EASY 返回的不是有效 ZIP 文件（可能登录态已失效），已拦截上传。' }
        }
        return { ok: true, bytes: buf }
      } catch (err) {
        lastZipErr = timedOut ? '拉取 EASY 打包 ZIP 超时。' : err instanceof Error ? err.message : String(err)
        if (attempt < maxAttempts) {
          await waitMs(DL_RETRY_DELAYS[Math.min(attempt - 1, DL_RETRY_DELAYS.length - 1)])
          continue
        }
        return { ok: false, error: lastZipErr }
      } finally {
        clearTimeout(dlTimer)
      }
    }
    return { ok: false, error: lastZipErr }
  }

  try {
    const cleanResumeGuid = typeof resumeFileGuid === 'string' ? resumeFileGuid.trim() : ''
    if (cleanResumeGuid) {
      const resumed = await fetchZipBytes(cleanResumeGuid, 2)
      if (resumed.ok) {
        const chunksBase64: string[] = []
        for (let off = 0; off < resumed.bytes.byteLength; off += CHUNK_BYTES) {
          chunksBase64.push(toBase64(resumed.bytes.subarray(off, Math.min(off + CHUNK_BYTES, resumed.bytes.byteLength))))
        }
        steps.push({
          name: '断点续传：复用 EASY 打包缓存',
          ok: true,
          detail: `跳过命名与重新打包 · guid ${cleanResumeGuid.slice(0, 8)}...`,
        })
        steps.push({
          name: '拉取 ZIP 文件流(FileHandler)',
          ok: true,
          detail: `${Math.round(resumed.bytes.byteLength / 1024)} KB`,
        })
        return {
          ok: true,
          fileGuid: cleanResumeGuid,
          byteLength: resumed.bytes.byteLength,
          chunksBase64,
          resolvedCount: 0,
          notice: '',
          steps,
        }
      }
      steps.push({
        name: '断点续传：EASY 缓存已失效',
        ok: true,
        detail: '自动回退重新命名并打包',
      })
    }

    let names = items.map(it => it.fileName.replace(/;/g, ' ').trim())
    let resolvedCount = 0
    const cleanTempId = tempId.trim()
    let newFilename = ''
    let fileNameType = ''
    if (overrideRecipe && overrideRecipe.newFilename && overrideRecipe.fileNameType) {
      newFilename = overrideRecipe.newFilename
      fileNameType = overrideRecipe.fileNameType
    } else if (cleanTempId) {
      const listJson = await postRead('BaseInfo.ashx', {
        Call: 'GetFileTempNameList',
        log_pagename: 'FileSearch.aspx',
      })
      const rawList = Array.isArray(listJson.TempNameList) ? listJson.TempNameList : []
      const hit = rawList.map(asRec).find(r => asText(r.id).toLowerCase() === cleanTempId.toLowerCase())
      if (hit && asText(hit.new_filename) && asText(hit.file_name_type)) {
        newFilename = asText(hit.new_filename)
        fileNameType = asText(hit.file_name_type)
      } else {
        // Fallback to built-in TCL naming recipe when account lacks the template.
        newFilename = FALLBACK_RECIPE.newFilename
        fileNameType = FALLBACK_RECIPE.fileNameType
      }
    }

    if (newFilename && fileNameType) {
      const batches: Array<{ offset: number; slice: TclTransferFileItem[] }> = []
      for (let i = 0; i < items.length; i += NAME_BATCH) {
        batches.push({ offset: i, slice: items.slice(i, i + NAME_BATCH) })
      }
      const nextNames = new Array<string>(items.length)
      let nextIdx = 0
      let batchError = ''
      const workers = Array.from({ length: Math.min(2, batches.length) }, async () => {
        while (!batchError && nextIdx < batches.length) {
          const cur = batches[nextIdx]
          nextIdx += 1
          const nameJson = await postRead('CaseInfo.ashx', {
            Call: 'GetFileName',
            file_ids: cur.slice.map(s => s.fileId).join(';'),
            new_filename: newFilename,
            file_name_type: fileNameType,
            childpath: '',
            zip_name: '',
            zip_file_name_type: '',
            log_pagename: 'FileSearch.aspx',
          })
          // EASY GetFileName returns semicolon-delimited `file_names` (plural).
          const rawNames = typeof nameJson.file_names === 'string'
            ? nameJson.file_names
            : typeof nameJson.file_name === 'string'
              ? nameJson.file_name
              : ''
          const parts = rawNames
            ? rawNames.split(';').map(p => p.trim())
            : Array.isArray(nameJson.FileNames)
              ? nameJson.FileNames.map(asText)
              : []
          if (parts.length !== cur.slice.length || parts.some(p => !p || p.length > 180)) {
            batchError = '模板文件名解析数量不匹配，已拦截打包以防命名错误。'
            return
          }
          for (let k = 0; k < parts.length; k += 1) {
            nextNames[cur.offset + k] = parts[k].replace(/;/g, ' ')
          }
          resolvedCount += parts.length
        }
      })
      await Promise.all(workers)
      if (batchError) {
        steps.push({ name: '解析命名模板(GetFileName)', ok: false, detail: batchError })
        return { ok: false, error: batchError, steps }
      }
      names = nextNames
      steps.push({ name: '解析命名模板(GetFileName)', ok: true, detail: `已解析 ${resolvedCount} 份` })
    } else {
      steps.push({ name: '文件命名', ok: true, detail: '使用原文件名' })
    }

    const fileNos = items.map(it => it.fileNo.trim())
    if (!fileNos.length || fileNos.length !== names.length) {
      const err = '打包参数数量不匹配，已拦截打包。'
      steps.push({ name: 'EASY 打包官文(DownLoad)', ok: false, detail: err })
      return { ok: false, error: err, steps }
    }
    if (fileNos.some(no => !no || no.length > 40 || no.includes(';'))) {
      const err = '存在无效的 EASY 文件编号(file_no)，已拦截打包。'
      steps.push({ name: 'EASY 打包官文(DownLoad)', ok: false, detail: err })
      return { ok: false, error: err, steps }
    }
    if (names.some(name => !name || name.length > 180 || name.includes(';'))) {
      const err = '存在无效的文件名（为空、超长或含分号），已拦截打包。'
      steps.push({ name: 'EASY 打包官文(DownLoad)', ok: false, detail: err })
      return { ok: false, error: err, steps }
    }

    let packJson: Record<string, unknown>
    try {
      // EASY DownLoad lives at /AjaxServers/BaseInfo.ashx (not CaseInfo.ashx).
      packJson = await postRead(
        'BaseInfo.ashx',
        {
          Call: 'DownLoad',
          file_no: fileNos.join(';'),
          file_name: names.join(';'),
          zip_name: '',
          zip_pwd: '',
          down_type: '',
          model: 'FILE',
          childpath: '',
          log_pagename: 'FileSearch.aspx',
        },
        { timeoutMs: PACK_TIMEOUT_MS, maxAttempts: 4 }
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'EASY 打包接口调用失败。'
      steps.push({ name: 'EASY 打包官文(DownLoad)', ok: false, detail: msg })
      return { ok: false, error: msg, steps }
    }
    const fileGuid = asText(packJson.file_guid)
    if (!fileGuid) {
      const msg = asText(asRec(packJson.ClientInfo).Message) || 'EASY 打包接口未返回 file_guid。'
      steps.push({ name: 'EASY 打包官文(DownLoad)', ok: false, detail: msg })
      return { ok: false, error: msg, steps }
    }
    const rawNotice = asText(packJson.error_message)
    const noticeMatch = /共(\d+)个文件下载失败/.exec(rawNotice)
    const notice = noticeMatch ? (Number(noticeMatch[1]) > 0 ? rawNotice : '') : rawNotice
    steps.push({
      name: 'EASY 打包官文(DownLoad)',
      ok: true,
      detail: `${items.length} 份 · guid ${fileGuid.slice(0, 8)}...${notice ? ` · ${notice}` : ''}`,
    })

    const fetchedZip = await fetchZipBytes(fileGuid, 4)
    if (!fetchedZip.ok) {
      steps.push({ name: '拉取 ZIP 文件流(FileHandler)', ok: false, detail: fetchedZip.error })
      return { ok: false, error: fetchedZip.error, steps }
    }
    const zipBytes = fetchedZip.bytes
    steps.push({
      name: '拉取 ZIP 文件流(FileHandler)',
      ok: true,
      detail: `${Math.round(zipBytes.byteLength / 1024)} KB`,
    })
    const chunksBase64: string[] = []
    for (let off = 0; off < zipBytes.byteLength; off += CHUNK_BYTES) {
      chunksBase64.push(toBase64(zipBytes.subarray(off, Math.min(off + CHUNK_BYTES, zipBytes.byteLength))))
    }
    return {
      ok: true,
      fileGuid,
      byteLength: zipBytes.byteLength,
      chunksBase64,
      resolvedCount,
      notice,
      steps,
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '打包拉取 EASY 官文失败。'
    if (steps.length === 0 || steps[steps.length - 1].ok) {
      steps.push({ name: 'EASY 打包官文 ZIP', ok: false, detail: msg })
    }
    return { ok: false, error: msg, steps }
  }
}

/**
 * Injected into TCL IPMS tab MAIN world: read-only session check via user_info/do/my?flat=1.
 * Never logs or returns Authorization token. Must stay completely self-contained.
 */
export async function runTclIpmsCheckSessionPageWorld(tabId: number): Promise<TclCheckIpmsSessionReply> {
  try {
    const auth = localStorage.getItem('authorization') || ''
    const urlCompanySid = typeof location !== 'undefined' && location.search
      ? new URLSearchParams(location.search).get('X-Consumer-Sub-Company-Sid') || ''
      : ''
    const companySid = urlCompanySid || localStorage.getItem('company_id') || ''
    if (!auth) {
      return {
        ok: true,
        session: { authenticated: false, tabId, error: '未检测到 TCL IPMS 登录态，请先登录。' },
      }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    try {
      const resp = await fetch('/innoe-webapi/model/user_info/do/my?flat=1', {
        method: 'GET',
        credentials: 'include',
        headers: {
          Authorization: auth,
          ...(companySid ? { 'X-Consumer-Sub-Company-Sid': companySid } : {}),
        },
        signal: controller.signal,
      })
      if (resp.status === 401 || resp.status === 403) {
        return {
          ok: true,
          session: { authenticated: false, tabId, error: 'TCL IPMS 登录态已过期，请重新登录。' },
        }
      }
      if (!resp.ok) {
        return { ok: false, error: `TCL IPMS 会话校验 HTTP ${resp.status}` }
      }
      const json = (await resp.json()) as Record<string, unknown>
      const data = json && typeof json.data === 'object' && json.data ? (json.data as Record<string, unknown>) : {}
      const userName = typeof data.display_name === 'string' && data.display_name.trim()
        ? data.display_name.trim()
        : typeof data.user_name === 'string'
          ? data.user_name.trim()
          : ''
      const userSid = typeof data.sid === 'string' ? data.sid.trim() : ''
      return {
        ok: true,
        session: {
          authenticated: true,
          tabId,
          userName: userName || undefined,
          userSid: userSid || undefined,
          companySid: companySid || undefined,
        },
      }
    } finally {
      clearTimeout(timer)
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'TCL IPMS 会话校验失败。' }
  }
}

/**
 * Injected into TCL IPMS tab MAIN world: read-only archive parse & document status check.
 * Combines GET /innoe-webapi/archive/patent_archive/upload-result with
 * POST /innoe-webapi/archive/patent_archive/documents (global counts + optional file_name batch filter).
 * Must stay completely self-contained.
 */
export async function runTclIpmsVerifyArchivePageWorld(
  archiveName = '',
  waitForIdle = false
): Promise<TclVerifyIpmsArchiveReply> {
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
  try {
    const auth = localStorage.getItem('authorization') || ''
    const urlCompanySid = typeof location !== 'undefined' && location.search
      ? new URLSearchParams(location.search).get('X-Consumer-Sub-Company-Sid') || ''
      : ''
    const companySid = urlCompanySid || localStorage.getItem('company_id') || ''
    if (!auth) return { ok: false, error: '未检测到 TCL IPMS 登录态，请先登录。' }
    const baseHeaders: Record<string, string> = {
      Authorization: auth,
      ...(companySid ? { 'X-Consumer-Sub-Company-Sid': companySid } : {}),
    }

    const fetchDocuments = async (
      pageCode: 'UPLOAD' | 'APPROVE' | 'ARCHIVED',
      rows: number,
      filterFileName = ''
    ) => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 20_000)
      try {
        const body: Record<string, unknown> = {
          page_code: pageCode,
          iql: '',
          start: 0,
          rows,
        }
        if (filterFileName) body.file_name = filterFileName
        const resp = await fetch('/innoe-webapi/archive/patent_archive/documents', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json;charset=UTF-8',
            ...baseHeaders,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
        if (!resp.ok) return null
        const json = (await resp.json()) as Record<string, unknown>
        if (typeof json.error_code === 'number' && json.error_code !== 0) return null
        return json.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : null
      } catch {
        return null
      } finally {
        clearTimeout(timer)
      }
    }

    const readStatusOnce = async (): Promise<
      { ok: true; status: string; resultCount: number } | { ok: false; error: string; retryable: boolean }
    > => {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, 15_000)
      try {
        const resp = await fetch('/innoe-webapi/archive/patent_archive/upload-result', {
          method: 'GET',
          credentials: 'include',
          headers: baseHeaders,
          signal: controller.signal,
        })
        if (resp.status === 401 || resp.status === 403) {
          return { ok: false, error: 'TCL IPMS 登录态已过期或无权限，请重新登录。', retryable: false }
        }
        if (!resp.ok) {
          return {
            ok: false,
            error: `upload-result HTTP ${resp.status}`,
            retryable: resp.status === 408 || resp.status === 429 || resp.status >= 500,
          }
        }
        const json = (await resp.json()) as Record<string, unknown>
        const errCode = typeof json.error_code === 'number' ? json.error_code : 0
        if (errCode !== 0) {
          const msg = typeof json.error_message === 'string' && json.error_message ? json.error_message : `错误码 ${errCode}`
          return { ok: false, error: msg, retryable: false }
        }
        const data = json.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : {}
        const nextStatus = typeof data.status === 'string' && data.status.trim() ? data.status.trim().toUpperCase() : 'UNKNOWN'
        const nextCount = Array.isArray(data.result) ? data.result.length : 0
        return { ok: true, status: nextStatus, resultCount: nextCount }
      } catch (err) {
        return {
          ok: false,
          error: timedOut ? '查询 IPMS 归档进度超时。' : err instanceof Error ? err.message : String(err),
          retryable: true,
        }
      } finally {
        clearTimeout(timer)
      }
    }

    let status = 'UNKNOWN'
    let resultCount = 0
    let lastErr = '查询 IPMS 归档进度失败。'
    let statusOk = false
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const res = await readStatusOnce()
      if (res.ok) {
        status = res.status
        resultCount = res.resultCount
        statusOk = true
        break
      }
      lastErr = res.error
      if (!res.retryable || attempt >= 3) return { ok: false, error: lastErr }
      await waitMs(250 * attempt)
    }
    if (!statusOk) return { ok: false, error: lastErr }

    if (waitForIdle && (status === 'RUNNING' || status === 'INIT')) {
      for (let poll = 0; poll < 2; poll += 1) {
        await waitMs(1200)
        const next = await readStatusOnce()
        if (!next.ok) continue
        status = next.status
        resultCount = Math.max(resultCount, next.resultCount)
        if (status !== 'RUNNING' && status !== 'INIT') break
      }
    }

    const cleanArchive = typeof archiveName === 'string' ? archiveName.trim() : ''
    const [uploadData, approveData, archivedData, bUpload, bApprove, bArchived] = await Promise.all([
      fetchDocuments('UPLOAD', 1),
      fetchDocuments('APPROVE', 1),
      fetchDocuments('ARCHIVED', 1),
      cleanArchive ? fetchDocuments('UPLOAD', 100, cleanArchive) : Promise.resolve(null),
      cleanArchive ? fetchDocuments('APPROVE', 100, cleanArchive) : Promise.resolve(null),
      cleanArchive ? fetchDocuments('ARCHIVED', 100, cleanArchive) : Promise.resolve(null),
    ])

    const numOrUndef = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
    const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
    const mapDocs = (data: Record<string, unknown> | null, stage: 'UPLOAD' | 'APPROVE' | 'ARCHIVED'): TclIpmsBatchDocItem[] => {
      const recs: Array<Record<string, unknown>> = Array.isArray(data?.record)
        ? data.record.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && !Array.isArray(r))
        : []
      return recs.map(r => {
        const sidVal = typeof r?.sid === 'string' || typeof r?.sid === 'number' ? String(r.sid).trim() : ''
        return {
          sid: sidVal || undefined,
          fileName: str(r?.file_name),
          parseFileName: str(r?.parse_file_name),
          matchSn: str(r?.match_sn),
          matchStatus: str(r?.match_status),
          archiveStatus: str(r?.archive_status),
          approveStatus: str(r?.approve_status),
          errorMsg: str(r?.archive_error_msg) || undefined,
          isRepeated: r?.is_repeated === true,
          stage,
        }
      })
    }

    const checkedAt = new Date().toISOString()
    let batch: TclIpmsBatchVerification | undefined
    let matchedArchiveCount: number | undefined
    if (cleanArchive) {
      const upItems = mapDocs(bUpload, 'UPLOAD')
      const appItems = mapDocs(bApprove, 'APPROVE')
      const archItems = mapDocs(bArchived, 'ARCHIVED')
      const uploadedCount = numOrUndef(bUpload?.total) ?? upItems.length
      const unmatchedCount = numOrUndef(bUpload?.un_match_count) ?? 0
      const repeatedCount = numOrUndef(bUpload?.repeated_count) ?? 0
      const approveCount = numOrUndef(bApprove?.total) ?? appItems.length
      const archivedCount = numOrUndef(bArchived?.total) ?? archItems.length
      const totalCount = uploadedCount + approveCount + archivedCount
      batch = {
        archiveName: cleanArchive,
        parserStatus: status,
        uploadedCount,
        unmatchedCount,
        repeatedCount,
        approveCount,
        archivedCount,
        totalCount,
        items: [...upItems, ...appItems, ...archItems],
        checkedAt,
      }
      matchedArchiveCount = totalCount
    }

    const uploadedTotal = numOrUndef(uploadData?.total)
    const unmatchedCount = numOrUndef(uploadData?.un_match_count)
    const repeatedCount = numOrUndef(uploadData?.repeated_count)
    const approveTotal = numOrUndef(approveData?.total)
    const pendingApproveCount = numOrUndef(approveData?.pending_count)
    const backedApproveCount = numOrUndef(approveData?.backed_count)
    const archivedTotal = numOrUndef(archivedData?.total)

    return {
      ok: true,
      archive: {
        status,
        resultCount: Math.max(resultCount, uploadedTotal ?? 0),
        checkedAt,
        uploadedTotal,
        unmatchedCount,
        repeatedCount,
        approveTotal,
        pendingApproveCount,
        backedApproveCount,
        archivedTotal,
        matchedArchiveCount,
        batch,
      },
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '查询 IPMS 归档进度失败。' }
  }
}

/**
 * Injected into TCL IPMS tab MAIN world: stages one base64 chunk in window memory.
 * Must stay completely self-contained.
 */
export function runTclIpmsStageChunkPageWorld(
  stageId: string,
  index: number,
  chunkBase64: string,
  totalChunks: number
): { ok: true } {
  const win = window as unknown as Record<string, unknown>
  const store = (win.__patmailTclZipStage ??= {}) as Record<string, { total: number; chunks: string[] }>
  if (!store[stageId] || store[stageId].total !== totalChunks) {
    store[stageId] = { total: totalChunks, chunks: new Array<string>(totalChunks) }
  }
  store[stageId].chunks[index] = chunkBase64
  return { ok: true }
}

/**
 * Injected into TCL IPMS tab MAIN world: cleans up staged base64 chunks on failure.
 * Must stay completely self-contained.
 */
export function runTclIpmsClearStagePageWorld(stageId: string): { ok: true } {
  const win = window as unknown as Record<string, unknown>
  const store = win.__patmailTclZipStage as Record<string, unknown> | undefined
  if (store && typeof store === 'object') {
    delete store[stageId]
  }
  return { ok: true }
}

export type TclIpmsPrepareUploadResult =
  | {
      ok: true
      preUrl: string
      uri: string
      remoteFileName: string
      totalBytes: number
      steps: TclExecutionStep[]
    }
  | {
      ok: false
      error: string
      totalBytes: number
      steps: TclExecutionStep[]
    }

/**
 * Injected into TCL IPMS tab MAIN world: safe non-write staging phase.
 * 1) POST /innoe-webapi/upload/patent_archive/do/batchPreSign
 * 2) POST/PUT raw ArrayBuffer to pre_url (with 405 method fallback & 403 presign refresh)
 * Never triggers archive parsing; safe to retry. Must stay completely self-contained.
 */
export async function runTclIpmsPrepareUploadPageWorld(
  stageId: string,
  fileName: string
): Promise<TclIpmsPrepareUploadResult> {
  const steps: TclExecutionStep[] = []
  const win = window as unknown as Record<string, unknown>
  const store = (win.__patmailTclZipStage ?? {}) as Record<string, { total: number; chunks: string[] }>
  const staged = store[stageId]
  delete store[stageId]

  if (!staged || staged.chunks.length === 0 || staged.chunks.some(c => typeof c !== 'string')) {
    const err = 'TCL IPMS 页面中的 ZIP 分块缓存不完整，请重试。'
    steps.push({ name: '读取页面缓存分块', ok: false, detail: err })
    return { ok: false, error: err, totalBytes: 0, steps }
  }

  const decodeBase64 = (b64: string): Uint8Array => {
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
    return out
  }
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const decodedChunks = staged.chunks.map(decodeBase64)
  const totalBytes = decodedChunks.reduce((sum, arr) => sum + arr.byteLength, 0)
  const payload = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of decodedChunks) {
    payload.set(chunk, offset)
    offset += chunk.byteLength
  }

  const auth = localStorage.getItem('authorization') || ''
  const urlCompanySid = typeof location !== 'undefined' && location.search
    ? new URLSearchParams(location.search).get('X-Consumer-Sub-Company-Sid') || ''
    : ''
  const companySid = urlCompanySid || localStorage.getItem('company_id') || ''
  if (!auth) {
    const err = 'TCL IPMS 未登录或登录态已失效，请重新登录后重试。'
    steps.push({ name: '校验 IPMS 登录态', ok: false, detail: err })
    return { ok: false, error: err, totalBytes, steps }
  }
  const apiHeaders: Record<string, string> = {
    'Content-Type': 'application/json;charset=UTF-8',
    Authorization: auth,
    ...(companySid ? { 'X-Consumer-Sub-Company-Sid': companySid } : {}),
  }

  const fetchPreSign = async (): Promise<
    { ok: true; preUrl: string; uri: string; remoteFileName: string } | { ok: false; error: string }
  > => {
    const delays = [500, 1000, 2000]
    let preSignErr = '获取 TCL IPMS 上传签名失败。'
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, 30_000)
      try {
        const resp = await fetch('/innoe-webapi/upload/patent_archive/do/batchPreSign', {
          method: 'POST',
          credentials: 'include',
          headers: apiHeaders,
          body: JSON.stringify({ pre_sign_files: [{ file_name: fileName }] }),
          signal: controller.signal,
        })
        if (resp.status === 401 || resp.status === 403) {
          return { ok: false, error: 'TCL IPMS 登录态已过期，请刷新或重新登录 TCL IPMS 后重试。' }
        }
        if (!resp.ok) {
          preSignErr = `batchPreSign HTTP ${resp.status}`
          if ((resp.status === 408 || resp.status === 429 || resp.status >= 500) && attempt < 4) {
            await waitMs(delays[Math.min(attempt - 1, delays.length - 1)])
            continue
          }
          return { ok: false, error: preSignErr }
        }
        const json = (await resp.json()) as Record<string, unknown>
        const errCode = typeof json.error_code === 'number' ? json.error_code : 0
        if (errCode !== 0) {
          const msg = typeof json.error_message === 'string' && json.error_message
            ? json.error_message
            : `batchPreSign 错误码 ${errCode}`
          return { ok: false, error: msg }
        }
        const dataObj = json.data && typeof json.data === 'object' && !Array.isArray(json.data)
          ? (json.data as Record<string, unknown>)
          : null
        const dataRecordObj = dataObj?.record && typeof dataObj.record === 'object' && !Array.isArray(dataObj.record)
          ? (dataObj.record as Record<string, unknown>)
          : null
        const rootRecordObj = json.record && typeof json.record === 'object' && !Array.isArray(json.record)
          ? (json.record as Record<string, unknown>)
          : null
        // Live TCL IPMS returns `data.record.pre_sign_files`.
        const files = Array.isArray(dataRecordObj?.pre_sign_files)
          ? dataRecordObj.pre_sign_files
          : Array.isArray(rootRecordObj?.pre_sign_files)
            ? rootRecordObj.pre_sign_files
            : Array.isArray(dataObj?.pre_sign_files)
              ? dataObj.pre_sign_files
              : Array.isArray(json.pre_sign_files)
                ? json.pre_sign_files
                : []
        const first = (files[0] && typeof files[0] === 'object' ? files[0] : null) as Record<string, unknown> | null
        const nextPreUrl = typeof first?.pre_url === 'string' ? first.pre_url : ''
        const nextUri = typeof first?.uri === 'string' ? first.uri : ''
        const nextName = typeof first?.file_name === 'string' && first.file_name.trim() ? first.file_name.trim() : fileName
        if (!nextPreUrl) {
          const rawErr = typeof json.error_message === 'string' ? json.error_message.trim() : ''
          const cleanErr = rawErr && rawErr.toUpperCase() !== 'SUCCESS'
            ? rawErr
            : 'batchPreSign 响应缺少 pre_url 字段（请检查 IPMS 接口结构）'
          return { ok: false, error: cleanErr }
        }
        return { ok: true, preUrl: nextPreUrl, uri: nextUri, remoteFileName: nextName }
      } catch (err) {
        preSignErr = timedOut ? 'batchPreSign 请求超时' : err instanceof Error ? err.message : String(err)
        if (attempt < 4) {
          await waitMs(delays[Math.min(attempt - 1, delays.length - 1)])
          continue
        }
        return { ok: false, error: preSignErr }
      } finally {
        clearTimeout(timer)
      }
    }
    return { ok: false, error: preSignErr }
  }

  let signed = await fetchPreSign()
  if (!signed.ok) {
    steps.push({ name: '获取上传签名(batchPreSign)', ok: false, detail: signed.error })
    return { ok: false, error: signed.error, totalBytes, steps }
  }
  steps.push({ name: '获取上传签名(batchPreSign)', ok: true, detail: signed.remoteFileName })

  const sys = win.system && typeof win.system === 'object' ? (win.system as Record<string, unknown>) : {}
  let uploadMethod: 'PUT' | 'POST' = sys.isCloud === '1' || sys.isCloud === true ? 'PUT' : 'POST'
  let swappedMethod = false
  let refreshedSign = false
  let s3Err = '上传 ZIP 到对象存储失败。'
  let s3Ok = false

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, 180_000)
    try {
      const resp = await fetch(signed.preUrl, {
        method: uploadMethod,
        headers: { 'Content-Type': 'application/octet-stream' },
        body: payload.buffer,
        signal: controller.signal,
      })
      if (resp.ok) {
        s3Ok = true
        break
      }
      if (resp.status === 405 && !swappedMethod) {
        swappedMethod = true
        uploadMethod = uploadMethod === 'PUT' ? 'POST' : 'PUT'
        attempt -= 1
        continue
      }
      if (resp.status === 403 && !refreshedSign) {
        refreshedSign = true
        const nextSigned = await fetchPreSign()
        if (nextSigned.ok) {
          signed = nextSigned
          attempt -= 1
          continue
        }
        s3Err = `对象存储签名过期且刷新失败（${nextSigned.error}）`
        break
      }
      s3Err = `对象存储上传 HTTP ${resp.status}`
      if ((resp.status === 408 || resp.status === 429 || resp.status >= 500) && attempt < 3) {
        await waitMs(400 * attempt)
        continue
      }
      break
    } catch (err) {
      s3Err = timedOut ? '对象存储上传超时' : err instanceof Error ? err.message : String(err)
      if (attempt < 3) {
        await waitMs(400 * attempt)
        continue
      }
      break
    } finally {
      clearTimeout(timer)
    }
  }
  if (!s3Ok) {
    steps.push({ name: '上传 ZIP 文件流', ok: false, detail: s3Err })
    return { ok: false, error: s3Err, totalBytes, steps }
  }
  steps.push({ name: '上传 ZIP 文件流', ok: true, detail: `${Math.round(totalBytes / 1024)} KB (${uploadMethod})` })
  return {
    ok: true,
    preUrl: signed.preUrl,
    uri: signed.uri,
    remoteFileName: signed.remoteFileName,
    totalBytes,
    steps,
  }
}

/**
 * Injected into TCL IPMS tab MAIN world: strict single-attempt write phase.
 * Captures best-effort upload-result baseline, calls uploadPreSign once, and
 * recovers ambiguous 5xx/timeout/network failures via bounded upload-result readback.
 * Must stay completely self-contained.
 */
export async function runTclIpmsConfirmUploadPageWorld(
  batchKey: string,
  fileIds: string[],
  remoteFileName: string,
  preUrl: string,
  uri: string,
  totalBytes: number,
  parseType: TclParseType,
  fileGuid?: string,
  notice?: string,
  priorSteps: TclExecutionStep[] = []
): Promise<TclUploadReply> {
  const steps: TclExecutionStep[] = Array.isArray(priorSteps) ? priorSteps.slice() : []
  const nowIso = () => new Date().toISOString()
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const fail = (
    error: string,
    status: TclUploadReceipt['status'],
    writeStarted: boolean
  ): TclUploadReply => ({
    ok: false,
    error,
    receipt: {
      batchKey,
      fileIds,
      archiveName: remoteFileName,
      byteLength: totalBytes,
      fileGuid,
      parseType,
      status,
      steps,
      finishedAt: nowIso(),
      error,
      writeStarted,
      retryable: !writeStarted,
      notice: notice || undefined,
    },
  })

  const auth = localStorage.getItem('authorization') || ''
  const urlCompanySid = typeof location !== 'undefined' && location.search
    ? new URLSearchParams(location.search).get('X-Consumer-Sub-Company-Sid') || ''
    : ''
  const companySid = urlCompanySid || localStorage.getItem('company_id') || ''
  if (!auth) {
    return fail('TCL IPMS 未登录或登录态已失效，请重新登录后重试。', 'failed', false)
  }
  const apiHeaders: Record<string, string> = {
    'Content-Type': 'application/json;charset=UTF-8',
    Authorization: auth,
    ...(companySid ? { 'X-Consumer-Sub-Company-Sid': companySid } : {}),
  }

  const readUploadSnapshot = async (timeoutMs: number): Promise<{ status: string; resultCount: number; unmatchedCount?: number } | null> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const checkResp = await fetch('/innoe-webapi/archive/patent_archive/upload-result', {
        method: 'GET',
        credentials: 'include',
        headers: {
          Authorization: auth,
          ...(companySid ? { 'X-Consumer-Sub-Company-Sid': companySid } : {}),
        },
        signal: controller.signal,
      })
      if (!checkResp.ok) return null
      const json = (await checkResp.json()) as Record<string, unknown>
      if (json.error_code !== 0) return null
      const data = json.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : {}
      const status = typeof data.status === 'string' ? data.status.trim().toUpperCase() : ''
      const uploadResultLen = Array.isArray(data.result) ? data.result.length : 0

      let uploadTotal = 0
      let unmatchedCount: number | undefined
      try {
        const docsResp = await fetch('/innoe-webapi/archive/patent_archive/documents', {
          method: 'POST',
          credentials: 'include',
          headers: apiHeaders,
          body: JSON.stringify({
            page_code: 'UPLOAD',
            iql: '',
            fl: 'sid',
            start: 0,
            rows: 1,
          }),
          signal: controller.signal,
        })
        if (docsResp.ok) {
          const docsJson = (await docsResp.json()) as Record<string, unknown>
          const d = docsJson.data && typeof docsJson.data === 'object' ? (docsJson.data as Record<string, unknown>) : {}
          if (typeof d.total === 'number' && Number.isFinite(d.total)) uploadTotal = d.total
          if (typeof d.un_match_count === 'number' && Number.isFinite(d.un_match_count)) unmatchedCount = d.un_match_count
        }
      } catch {
        // best-effort docs readback
      }
      return { status, resultCount: Math.max(uploadResultLen, uploadTotal), unmatchedCount }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  const baseline = await readUploadSnapshot(5_000)

  const probeRecovery = async (): Promise<string | null> => {
    const delays = [500, 1200, 2000]
    for (let i = 0; i < delays.length; i += 1) {
      if (i > 0) await waitMs(delays[i])
      const cur = await readUploadSnapshot(8_000)
      if (!cur) continue
      if (cur.status === 'RUNNING' || cur.status === 'INIT') {
        return `回查确认 IPMS 已进入解析队列(${cur.status})`
      }
      if (baseline) {
        const baseRunning = baseline.status === 'RUNNING' || baseline.status === 'INIT'
        if (!baseRunning && cur.resultCount > baseline.resultCount) {
          return `回查确认 IPMS 解析结果已新增(${baseline.resultCount}→${cur.resultCount})`
        }
      }
    }
    return null
  }

  const confirmController = new AbortController()
  let confirmTimedOut = false
  const confirmTimer = setTimeout(() => {
    confirmTimedOut = true
    confirmController.abort()
  }, 60_000)
  try {
    // Verified in live IPMS JS (4054.c5f0bb21.js + 8057.ef5c13e2.js): archiveUploadPreSign
    // posts to /innoe-webapi/archive/patent_archive/do/uploadPreSign (not /upload/...).
    const confirmResp = await fetch('/innoe-webapi/archive/patent_archive/do/uploadPreSign', {
      method: 'POST',
      credentials: 'include',
      headers: apiHeaders,
      body: JSON.stringify({
        data: {
          naming_rule: parseType,
          archive_type: 'cpc',
          decompression: '1',
        },
        pre_sign_files: [
          {
            status: 1,
            file_name: remoteFileName,
            uri,
            pre_url: preUrl,
          },
        ],
      }),
      signal: confirmController.signal,
    })
    if (!confirmResp.ok) {
      if (confirmResp.status >= 500) {
        const recovered = await probeRecovery()
        if (recovered) {
          steps.push({ name: '提交归档解析(archive/uploadPreSign)', ok: true, detail: recovered })
          return {
            ok: true,
            receipt: {
              batchKey,
              fileIds,
              archiveName: remoteFileName,
              byteLength: totalBytes,
              fileGuid,
              parseType,
              status: 'uploaded',
              steps,
              finishedAt: nowIso(),
              writeStarted: true,
              retryable: false,
              notice: notice || undefined,
            },
          }
        }
      }
      const msg = `archive/do/uploadPreSign HTTP ${confirmResp.status}`
      steps.push({ name: '提交归档解析(archive/uploadPreSign)', ok: false, detail: msg })
      return fail(msg, 'pending_verification', true)
    }
    const confirmJson = (await confirmResp.json().catch(() => ({}))) as Record<string, unknown>
    const errCode = typeof confirmJson.error_code === 'number' ? confirmJson.error_code : 0
    if (errCode !== 0) {
      const rawErr = typeof confirmJson.error_message === 'string' ? confirmJson.error_message.trim() : ''
      const msg = rawErr && rawErr.toUpperCase() !== 'SUCCESS'
        ? rawErr
        : `archive/do/uploadPreSign 返回错误码 ${errCode}`
      steps.push({ name: '提交归档解析(archive/uploadPreSign)', ok: false, detail: msg })
      return fail(msg, 'pending_verification', true)
    }
    steps.push({ name: '提交归档解析(archive/uploadPreSign)', ok: true, detail: `解析方式：${parseType}` })
    const postCheck = await readUploadSnapshot(5_000)
    if (postCheck) {
      steps.push({
        name: '回传状态核验(IPMS)',
        ok: true,
        detail: `解析状态：${postCheck.status || 'UNKNOWN'} · 已上传 ${postCheck.resultCount}${typeof postCheck.unmatchedCount === 'number' ? ` · 未匹配 ${postCheck.unmatchedCount}` : ''}`,
      })
    }
    return {
      ok: true,
      receipt: {
        batchKey,
        fileIds,
        archiveName: remoteFileName,
        byteLength: totalBytes,
        fileGuid,
        parseType,
        status: 'uploaded',
        steps,
        finishedAt: nowIso(),
        writeStarted: true,
        retryable: false,
        notice: notice || undefined,
      },
    }
  } catch (err) {
    const recovered = await probeRecovery()
    if (recovered) {
      steps.push({ name: '提交归档解析(archive/uploadPreSign)', ok: true, detail: recovered })
      return {
        ok: true,
        receipt: {
          batchKey,
          fileIds,
          archiveName: remoteFileName,
          byteLength: totalBytes,
          fileGuid,
          parseType,
          status: 'uploaded',
          steps,
          finishedAt: nowIso(),
          writeStarted: true,
          retryable: false,
          notice: notice || undefined,
        },
      }
    }
    const msg = confirmTimedOut ? 'archive/do/uploadPreSign 请求超时，请前往 IPMS 归档进度确认。' : err instanceof Error ? err.message : String(err)
    steps.push({ name: '提交归档解析(archive/uploadPreSign)', ok: false, detail: msg })
    return fail(msg, 'pending_verification', true)
  } finally {
    clearTimeout(confirmTimer)
  }
}

/**
 * Compatibility wrapper combining prepare (batchPreSign + S3) and confirm (uploadPreSign).
 * Note: background handler injects Prepare and Confirm separately for strict WAL writeStarted boundaries.
 */
export async function runTclIpmsUploadStagedZipPageWorld(
  stageId: string,
  batchKey: string,
  fileIds: string[],
  fileName: string,
  parseType: TclParseType,
  fileGuid?: string,
  notice?: string
): Promise<TclUploadReply> {
  const prep = await runTclIpmsPrepareUploadPageWorld(stageId, fileName)
  if (!prep.ok) {
    return {
      ok: false,
      error: prep.error,
      receipt: {
        batchKey,
        fileIds,
        archiveName: fileName,
        byteLength: prep.totalBytes,
        fileGuid,
        parseType,
        status: 'failed',
        steps: prep.steps,
        finishedAt: new Date().toISOString(),
        error: prep.error,
        writeStarted: false,
        retryable: true,
        notice: notice || undefined,
      },
    }
  }
  return runTclIpmsConfirmUploadPageWorld(
    batchKey,
    fileIds,
    prep.remoteFileName,
    prep.preUrl,
    prep.uri,
    prep.totalBytes,
    parseType,
    fileGuid,
    notice,
    prep.steps
  )
}

export function createTclAutomationHandler(host: TclAutomationHost) {
  const wal = new TclTransferWal(host.journal)
  const S3_RESUME_TTL_MS = 10 * 60_000
  // In-memory only: never persist signed pre_url query tokens into WAL or receipts.
  const s3ResumeCache = new Map<string, {
    preUrl: string
    uri: string
    remoteFileName: string
    totalBytes: number
    parseType: TclParseType
    fileGuid?: string
    notice?: string
    steps: TclExecutionStep[]
    expiresAt: number
  }>()

  const autoCorrectParseType = (
    requested: TclParseType,
    chunksBase64: readonly string[]
  ): { parseType: TclParseType; step?: TclExecutionStep } => {
    if (requested !== 'cpc' || chunksBase64.length === 0) return { parseType: requested }
    try {
      const parts = chunksBase64.map(b64 => {
        const bin = atob(b64)
        const arr = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i)
        return arr
      })
      const total = parts.reduce((s, p) => s + p.byteLength, 0)
      const merged = new Uint8Array(total)
      let off = 0
      for (const p of parts) {
        merged.set(p, off)
        off += p.byteLength
      }
      const summary = inspectTclZipContent(merged)
      if (summary.isPurePdfZip) {
        return {
          parseType: 'ocr',
          step: {
            name: '解析方式自动纠正',
            ok: true,
            detail: `检测到压缩包内为 ${summary.pdfCount} 份纯 PDF（不含 CPC XML），已自动从 cpc 切换为 ocr，避免 IPMS 入库 0 条`,
          },
        }
      }
    } catch {
      // fall through with requested parseType
    }
    return { parseType: requested }
  }

  const readCachedS3 = (scope: string) => {
    const entry = s3ResumeCache.get(scope)
    if (!entry) return null
    if (Date.now() > entry.expiresAt) {
      s3ResumeCache.delete(scope)
      return null
    }
    return entry
  }

  const getFreshContext = async (): Promise<EasyConnectionContext> => {
    const cur = host.getConnectionContext()
    if (cur.sessionStatus !== 'authenticated' && host.warmEasySession) {
      try {
        await host.warmEasySession()
      } catch {
        // ignore warm-up failure
      }
      return host.getConnectionContext()
    }
    return cur
  }

  const resolveIpmsTabId = async (preferred?: number): Promise<number | null> => {
    const tabs = await host.queryTabs({ url: `${IPMS_ORIGIN}/*` })
    const valid = tabs.filter(t => typeof t.id === 'number' && isIpmsUrl(t.url))
    if (typeof preferred === 'number') {
      const hit = valid.find(t => t.id === preferred)
      if (hit && typeof hit.id === 'number') return hit.id
    }
    return typeof valid[0]?.id === 'number' ? valid[0].id : null
  }

  const stageChunksToIpms = async (
    ipmsTabId: number,
    chunksBase64: string[]
  ): Promise<{ ok: true; stageId: string } | { ok: false; error: string }> => {
    const stageId = `tcl_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
    try {
      for (let i = 0; i < chunksBase64.length; i += 1) {
        let lastErr: unknown = null
        let staged = false
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          try {
            await host.executeScript({
              target: { tabId: ipmsTabId, frameIds: [0] },
              world: 'MAIN',
              func: runTclIpmsStageChunkPageWorld,
              args: [stageId, i, chunksBase64[i], chunksBase64.length],
            })
            staged = true
            break
          } catch (err) {
            lastErr = err
          }
        }
        if (!staged) throw lastErr instanceof Error ? lastErr : new Error('写入 IPMS 页面分块缓存失败。')
      }
      return { ok: true, stageId }
    } catch (err) {
      try {
        await host.executeScript({
          target: { tabId: ipmsTabId, frameIds: [0] },
          world: 'MAIN',
          func: runTclIpmsClearStagePageWorld,
          args: [stageId],
        })
      } catch {
        // best-effort cleanup
      }
      return { ok: false, error: err instanceof Error ? err.message : '写入 IPMS 页面分块缓存失败。' }
    }
  }

  return async (message: unknown, sender: chrome.runtime.MessageSender): Promise<unknown> => {
    if (!isAppSender(sender, host.extensionId) || !isRecord(message) || message.channel !== TCL_AUTOMATION_CHANNEL) {
      return { ok: false, error: 'TCL 自动化调用方无效。' }
    }

    if (message.action === 'listTemplates') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号。' } satisfies TclListTemplatesReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies TclListTemplatesReply
      }
      const res = await host.executeScript({
        target: { tabId: ctx.easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runTclEasyListTemplatesPageWorld,
        args: [],
      })
      return res[0]?.result ?? { ok: false, error: '未返回模板列表。' }
    }

    if (message.action === 'listIpmsTabs') {
      const rawTabs = await host.queryTabs({ url: `${IPMS_ORIGIN}/*` })
      const tabs: TclIpmsTabInfo[] = rawTabs
        .filter(t => typeof t.id === 'number' && typeof t.url === 'string' && isIpmsUrl(t.url))
        .map(t => ({ tabId: t.id!, title: t.title || 'TCL IPMS', url: t.url! }))
      return { ok: true, tabs } satisfies TclListIpmsTabsReply
    }

    if (message.action === 'checkIpmsSession') {
      const tabId = await resolveIpmsTabId(typeof message.tabId === 'number' ? message.tabId : undefined)
      if (tabId == null) {
        return { ok: false, error: '未找到已打开的 TCL IPMS 标签页，请先点击「打开 TCL IPMS」并完成登录。' } satisfies TclCheckIpmsSessionReply
      }
      const res = await host.executeScript({
        target: { tabId, frameIds: [0] },
        world: 'MAIN',
        func: runTclIpmsCheckSessionPageWorld,
        args: [tabId],
      })
      return res[0]?.result ?? { ok: false, error: 'TCL IPMS 未返回会话信息。' }
    }

    if (message.action === 'verifyIpmsArchive') {
      const tabId = await resolveIpmsTabId(typeof message.tabId === 'number' ? message.tabId : undefined)
      if (tabId == null) {
        return { ok: false, error: '未找到已打开的 TCL IPMS 标签页。' } satisfies TclVerifyIpmsArchiveReply
      }
      const res = await host.executeScript({
        target: { tabId, frameIds: [0] },
        world: 'MAIN',
        func: runTclIpmsVerifyArchivePageWorld,
        args: [
          typeof message.archiveName === 'string' ? message.archiveName.trim() : '',
          Boolean(message.waitForIdle),
        ],
      })
      return res[0]?.result ?? { ok: false, error: 'TCL IPMS 未返回归档进度。' }
    }

    if (message.action === 'openIpmsTab') {
      const targetUrl = message.view === 'loop' ? IPMS_LOOP_URL : IPMS_UPLOAD_URL
      const existing = await resolveIpmsTabId()
      if (existing != null) {
        await host.focusTab?.(existing)
        return { ok: true, tabId: existing } satisfies TclOpenIpmsTabReply
      }
      const created = await host.createTab({ url: targetUrl, active: true })
      if (typeof created.id !== 'number') {
        return { ok: false, error: '无法打开 TCL IPMS 标签页。' } satisfies TclOpenIpmsTabReply
      }
      return { ok: true, tabId: created.id } satisfies TclOpenIpmsTabReply
    }

    if (message.action === 'transferFromEasy') {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截打包并上传 IPMS。' } satisfies TclUploadReply
      }
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号。' } satisfies TclUploadReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies TclUploadReply
      }
      const ipmsTabId = await resolveIpmsTabId(typeof message.ipmsTabId === 'number' ? message.ipmsTabId : undefined)
      if (ipmsTabId == null) {
        return { ok: false, error: '未找到已登录的 TCL IPMS 标签页，请先打开并登录。' } satisfies TclUploadReply
      }
      const items = Array.isArray(message.items)
        ? message.items.filter(
            (it): it is TclTransferFileItem =>
              isRecord(it) &&
              typeof it.fileId === 'string' &&
              GUID_RE.test(it.fileId.trim()) &&
              typeof it.fileNo === 'string' &&
              it.fileNo.trim().length > 0 &&
              typeof it.fileName === 'string' &&
              it.fileName.trim().length > 0
          )
        : []
      if (!items.length) {
        return { ok: false, error: '没有可打包上传的官文记录。' } satisfies TclUploadReply
      }
      const validationErr = validateTclDownloadInputs(
        items.map(it => it.fileNo.trim()),
        items.map(it => it.fileName.replace(/;/g, ' ').trim())
      )
      if (validationErr) {
        return { ok: false, error: validationErr } satisfies TclUploadReply
      }
      const fileIds = items.map(it => it.fileId.trim())
      const batchKey = typeof message.batchKey === 'string' && message.batchKey.trim()
        ? message.batchKey.trim()
        : fileIds.slice().sort().join(',').slice(0, 120)
      const tempId = typeof message.tempId === 'string' ? message.tempId.trim() : ''
      const archiveName = typeof message.archiveName === 'string' && message.archiveName.trim()
        ? message.archiveName.trim()
        : `TCL实业_CPC官文_${Date.now()}.zip`
      const parseType: TclParseType =
        typeof message.parseType === 'string' && VALID_PARSE_TYPES.has(message.parseType)
          ? (message.parseType as TclParseType)
          : 'cpc'

      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const easyTabId = ctx.easyTabId

      // Per-fileId cross-batch WAL protection
      try {
        const headsRes = await host.journal({ slot: 'workflow-write', op: 'heads' })
        const heads = Array.isArray(headsRes.payload) ? headsRes.payload : []
        const uploadedIds = new Set<string>()
        const pendingIds = new Set<string>()
        for (const h of heads) {
          if (!isRecord(h) || typeof h.scope !== 'string') continue
          let parsed: unknown
          try {
            parsed = JSON.parse(h.scope)
          } catch {
            continue
          }
          if (
            !Array.isArray(parsed) ||
            parsed.length !== 4 ||
            parsed[0] !== 'tcl-ipms-transfer' ||
            parsed[1] !== expectedOrigin ||
            String(parsed[2]).toLowerCase() !== expectedOperator
          ) {
            continue
          }
          const rec = isRecord(h.payload) ? h.payload : null
          const prog = rec && isRecord(rec.progress) ? rec.progress : null
          const fids = Array.isArray(prog?.fileIds) ? prog.fileIds.map(v => String(v).toLowerCase()) : []
          if (rec?.state === 'completed') fids.forEach(id => uploadedIds.add(id))
          else if (rec?.state === 'pending' && prog?.writeStarted !== false) fids.forEach(id => pendingIds.add(id))
        }
        if (fileIds.some(id => pendingIds.has(id.toLowerCase()))) {
          return { ok: false, error: '所选文件存在待核验的上传记录，请先在 TCL IPMS 确认归档进度。' } satisfies TclUploadReply
        }
        if (fileIds.every(id => uploadedIds.has(id.toLowerCase()))) {
          return {
            ok: true,
            receipt: {
              batchKey,
              fileIds,
              archiveName,
              byteLength: 0,
              parseType,
              status: 'uploaded',
              steps: [{ name: 'WAL 幂等拦截', ok: true, detail: '所选官文均已上传至 IPMS，跳过重复上传' }],
              finishedAt: new Date().toISOString(),
              easyOrigin: expectedOrigin,
              retryable: false,
            },
          } satisfies TclUploadReply
        }
      } catch {
        // continue with batch-level WAL guard
      }

      const scope = JSON.stringify(['tcl-ipms-transfer', expectedOrigin, expectedOperator, batchKey])
      const requestedResumeGuid = typeof message.resumeFileGuid === 'string' ? message.resumeFileGuid.trim() : ''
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
        const { receipt } = await wal.run(
          scope,
          true,
          'tcl-transfer-upload',
          canDispatch,
          async checkpoint => {
            const cachedS3 = readCachedS3(scope)
            if (cachedS3) {
              const cachedParseType = cachedS3.parseType || parseType
              const priorSteps: TclExecutionStep[] = [
                ...cachedS3.steps,
                {
                  name: '断点续传：复用已上传对象存储',
                  ok: true,
                  detail: `${Math.round(cachedS3.totalBytes / 1024)} KB · 跳过重复上传`,
                },
              ]
              await checkpoint({
                phase: 'uploading',
                writeStarted: true,
                fileIds,
                archiveName: cachedS3.remoteFileName,
                fileGuid: cachedS3.fileGuid,
                byteLength: cachedS3.totalBytes,
                parseType: cachedParseType,
                lastStep: '提交归档解析(archive/uploadPreSign)',
              })
              const confirmRes = await host.executeScript({
                target: { tabId: ipmsTabId, frameIds: [0] },
                world: 'MAIN',
                func: runTclIpmsConfirmUploadPageWorld,
                args: [
                  batchKey,
                  fileIds,
                  cachedS3.remoteFileName,
                  cachedS3.preUrl,
                  cachedS3.uri,
                  cachedS3.totalBytes,
                  cachedParseType,
                  cachedS3.fileGuid,
                  cachedS3.notice,
                  priorSteps,
                ],
              })
              const uploadReply = (confirmRes[0]?.result as TclUploadReply | undefined) ?? {
                ok: false,
                error: 'TCL IPMS 页面未返回上传回执。',
              }
              const finalReceipt: TclUploadReceipt = uploadReply.receipt ?? {
                batchKey,
                fileIds,
                archiveName: cachedS3.remoteFileName,
                byteLength: cachedS3.totalBytes,
                fileGuid: cachedS3.fileGuid,
                parseType: cachedParseType,
                status: uploadReply.ok ? 'uploaded' : 'pending_verification',
                steps: priorSteps,
                finishedAt: new Date().toISOString(),
                error: uploadReply.ok ? undefined : uploadReply.error,
                writeStarted: true,
              }
              if (finalReceipt.status === 'uploaded') {
                s3ResumeCache.delete(scope)
                finalReceipt.resumedFrom = 's3_uploaded'
              } else if (finalReceipt.status === 'failed' && finalReceipt.writeStarted === false) {
                finalReceipt.resumeStage = 's3_uploaded'
              }
              await checkpoint({
                phase: finalReceipt.status === 'uploaded' ? 'completed' : 'uploading',
                writeStarted: finalReceipt.writeStarted !== false,
                fileIds,
                archiveName: finalReceipt.archiveName,
                fileGuid: cachedS3.fileGuid,
                byteLength: cachedS3.totalBytes,
                parseType: cachedParseType,
                lastStep: finalReceipt.steps.at(-1)?.name,
              })
              return { receipt: finalReceipt }
            }

            let effectiveResumeGuid = requestedResumeGuid
            if (!effectiveResumeGuid) {
              try {
                const prev = await host.journal({ slot: 'workflow-write', op: 'get', scope })
                const rec = isRecord(prev.payload) ? prev.payload : null
                const prog = rec && isRecord(rec.progress) ? rec.progress : null
                if (typeof prog?.fileGuid === 'string' && prog.fileGuid.trim()) {
                  effectiveResumeGuid = prog.fileGuid.trim()
                }
              } catch {
                // ignore WAL read error
              }
            }

            await checkpoint({ phase: 'packing', writeStarted: false, fileIds, archiveName, fileGuid: effectiveResumeGuid || undefined, lastStep: 'EASY 打包官文 ZIP' })
            const builtin = findBuiltinDownloadNameTemplate(tempId)
            const overrideRecipe = builtin ? { newFilename: builtin.newFilename, fileNameType: builtin.fileNameType } : null
            const packRes = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runTclEasyPackZipPageWorld,
              args: [items, tempId, overrideRecipe, effectiveResumeGuid || null],
            })
            const packed = packRes[0]?.result as (TclEasyPackZipResult | { ok: false; error: string; steps?: TclExecutionStep[] }) | undefined
            if (!packed?.ok) {
              return {
                receipt: {
                  batchKey,
                  fileIds,
                  archiveName,
                  byteLength: 0,
                  parseType,
                  status: 'failed',
                  steps: Array.isArray(packed?.steps) && packed.steps.length > 0
                    ? packed.steps
                    : [{ name: 'EASY 打包官文 ZIP', ok: false, detail: packed?.error || '打包失败' }],
                  finishedAt: new Date().toISOString(),
                  error: packed?.error || 'EASY 打包失败。',
                  writeStarted: false,
                  retryable: true,
                },
              }
            }
            const usedPackedResume = Boolean(
              effectiveResumeGuid &&
              packed.fileGuid === effectiveResumeGuid &&
              Array.isArray(packed.steps) &&
              packed.steps.some(s => s.name.includes('复用 EASY 打包缓存'))
            )
            const correction = autoCorrectParseType(parseType, packed.chunksBase64)
            const effectiveParseType = correction.parseType
            const packSteps: TclExecutionStep[] = Array.isArray(packed.steps) && packed.steps.length > 0
              ? packed.steps
              : [{
                  name: 'EASY 打包官文 ZIP',
                  ok: true,
                  detail: `${items.length} 份 · ${Math.round(packed.byteLength / 1024)} KB${packed.resolvedCount ? ` · 模板重命名 ${packed.resolvedCount} 份` : ''}`,
                }]
            const packStepsWithCorrection: TclExecutionStep[] = correction.step
              ? [...packSteps, correction.step]
              : packSteps
            await checkpoint({
              phase: 'staging',
              writeStarted: false,
              fileIds,
              archiveName,
              fileGuid: packed.fileGuid,
              byteLength: packed.byteLength,
              parseType: effectiveParseType,
              lastStep: '上传 ZIP 文件流',
            })
            const staged = await stageChunksToIpms(ipmsTabId, packed.chunksBase64)
            if (!staged.ok) {
              return {
                receipt: {
                  batchKey,
                  fileIds,
                  archiveName,
                  byteLength: packed.byteLength,
                  fileGuid: packed.fileGuid,
                  parseType: effectiveParseType,
                  status: 'failed',
                  steps: [...packStepsWithCorrection, { name: '分块暂存至 IPMS 页面', ok: false, detail: staged.error }],
                  finishedAt: new Date().toISOString(),
                  error: staged.error,
                  writeStarted: false,
                  retryable: true,
                  resumeStage: 'packed',
                  notice: packed.notice || undefined,
                },
              }
            }
            const prepRes = await host.executeScript({
              target: { tabId: ipmsTabId, frameIds: [0] },
              world: 'MAIN',
              func: runTclIpmsPrepareUploadPageWorld,
              args: [staged.stageId, archiveName],
            })
            const prep = prepRes[0]?.result as TclIpmsPrepareUploadResult | undefined
            if (!prep?.ok) {
              const errMsg = prep?.error || 'IPMS 上传准备阶段失败。'
              const prepSteps = Array.isArray(prep?.steps) ? prep.steps : [{ name: '上传 ZIP 文件流', ok: false, detail: errMsg }]
              return {
                receipt: {
                  batchKey,
                  fileIds,
                  archiveName,
                  byteLength: packed.byteLength,
                  fileGuid: packed.fileGuid,
                  parseType: effectiveParseType,
                  status: 'failed',
                  steps: [...packStepsWithCorrection, ...prepSteps],
                  finishedAt: new Date().toISOString(),
                  error: errMsg,
                  writeStarted: false,
                  retryable: true,
                  resumeStage: 'packed',
                  notice: packed.notice || undefined,
                },
              }
            }
            const priorSteps: TclExecutionStep[] = [...packStepsWithCorrection, ...prep.steps]
            s3ResumeCache.set(scope, {
              preUrl: prep.preUrl,
              uri: prep.uri,
              remoteFileName: prep.remoteFileName,
              totalBytes: prep.totalBytes,
              parseType: effectiveParseType,
              fileGuid: packed.fileGuid,
              notice: packed.notice,
              steps: priorSteps,
              expiresAt: Date.now() + S3_RESUME_TTL_MS,
            })
            await checkpoint({
              phase: 'uploading',
              writeStarted: true,
              fileIds,
              archiveName: prep.remoteFileName,
              fileGuid: packed.fileGuid,
              byteLength: prep.totalBytes,
              parseType: effectiveParseType,
              lastStep: '提交归档解析(archive/uploadPreSign)',
            })
            const confirmRes = await host.executeScript({
              target: { tabId: ipmsTabId, frameIds: [0] },
              world: 'MAIN',
              func: runTclIpmsConfirmUploadPageWorld,
              args: [
                batchKey,
                fileIds,
                prep.remoteFileName,
                prep.preUrl,
                prep.uri,
                prep.totalBytes,
                effectiveParseType,
                packed.fileGuid,
                packed.notice,
                priorSteps,
              ],
            })
            const uploadReply = (confirmRes[0]?.result as TclUploadReply | undefined) ?? {
              ok: false,
              error: 'TCL IPMS 页面未返回上传回执。',
            }
            const finalReceipt: TclUploadReceipt = uploadReply.receipt ?? {
              batchKey,
              fileIds,
              archiveName: prep.remoteFileName,
              byteLength: prep.totalBytes,
              fileGuid: packed.fileGuid,
              parseType: effectiveParseType,
              status: uploadReply.ok ? 'uploaded' : 'pending_verification',
              steps: priorSteps,
              finishedAt: new Date().toISOString(),
              error: uploadReply.ok ? undefined : uploadReply.error,
              writeStarted: true,
            }
            if (finalReceipt.status === 'uploaded') {
              s3ResumeCache.delete(scope)
              if (usedPackedResume) finalReceipt.resumedFrom = 'packed'
            } else if (finalReceipt.status === 'failed' && finalReceipt.writeStarted === false) {
              finalReceipt.resumeStage = 's3_uploaded'
            }
            await checkpoint({
              phase: finalReceipt.status === 'uploaded' ? 'completed' : 'uploading',
              writeStarted: finalReceipt.writeStarted !== false,
              fileIds,
              archiveName: finalReceipt.archiveName,
              fileGuid: packed.fileGuid,
              byteLength: prep.totalBytes,
              parseType: effectiveParseType,
              lastStep: finalReceipt.steps.at(-1)?.name,
            })
            return { receipt: finalReceipt }
          },
          {
            initial: { phase: 'init', writeStarted: false, fileIds, archiveName },
            canResume: (v): v is TclWalProgress => isRecord(v) && v.writeStarted === false,
          }
        )
        if (receipt.status === 'uploaded') {
          return { ok: true, receipt: { ...receipt, easyOrigin: expectedOrigin } } satisfies TclUploadReply
        }
        return {
          ok: false,
          error: receipt.error || '上传 TCL IPMS 未完成。',
          receipt: { ...receipt, easyOrigin: expectedOrigin },
        } satisfies TclUploadReply
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '打包上传 TCL IPMS 异常。' } satisfies TclUploadReply
      }
    }

    if (message.action === 'uploadLocalZip') {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截本地 ZIP 上传 IPMS。' } satisfies TclUploadReply
      }
      const ipmsTabId = await resolveIpmsTabId(typeof message.ipmsTabId === 'number' ? message.ipmsTabId : undefined)
      if (ipmsTabId == null) {
        return { ok: false, error: '未找到已登录的 TCL IPMS 标签页，请先打开并登录。' } satisfies TclUploadReply
      }
      const chunksBase64 = Array.isArray(message.chunksBase64)
        ? message.chunksBase64.filter((c): c is string => typeof c === 'string' && c.length > 0)
        : []
      if (!chunksBase64.length) {
        return { ok: false, error: '本地 ZIP 内容为空。' } satisfies TclUploadReply
      }
      const archiveName = typeof message.archiveName === 'string' && message.archiveName.trim()
        ? message.archiveName.trim()
        : `local_${Date.now()}.zip`
      const batchKey = typeof message.batchKey === 'string' && message.batchKey.trim()
        ? message.batchKey.trim()
        : `local:${archiveName}:${Number(message.byteLength) || 0}`
      const parseType: TclParseType =
        typeof message.parseType === 'string' && VALID_PARSE_TYPES.has(message.parseType)
          ? (message.parseType as TclParseType)
          : 'cpc'
      const ctx = host.getConnectionContext()
      const scope = JSON.stringify(['tcl-ipms-transfer', ctx.easyOrigin || IPMS_ORIGIN, (ctx.operatorId || 'local').toLowerCase(), batchKey])
      try {
        const { receipt } = await wal.run(
          scope,
          true,
          'tcl-local-upload',
          () => host.isWriteSwitchOpen(),
          async checkpoint => {
            const cachedS3 = readCachedS3(scope)
            if (cachedS3) {
              const cachedParseType = cachedS3.parseType || parseType
              const priorSteps: TclExecutionStep[] = [
                ...cachedS3.steps,
                {
                  name: '断点续传：复用已上传对象存储',
                  ok: true,
                  detail: `${Math.round(cachedS3.totalBytes / 1024)} KB · 跳过重复上传`,
                },
              ]
              await checkpoint({
                phase: 'uploading',
                writeStarted: true,
                fileIds: [],
                archiveName: cachedS3.remoteFileName,
                byteLength: cachedS3.totalBytes,
                parseType: cachedParseType,
                lastStep: '提交归档解析(archive/uploadPreSign)',
              })
              const confirmRes = await host.executeScript({
                target: { tabId: ipmsTabId, frameIds: [0] },
                world: 'MAIN',
                func: runTclIpmsConfirmUploadPageWorld,
                args: [
                  batchKey,
                  [],
                  cachedS3.remoteFileName,
                  cachedS3.preUrl,
                  cachedS3.uri,
                  cachedS3.totalBytes,
                  cachedParseType,
                  undefined,
                  undefined,
                  priorSteps,
                ],
              })
              const reply = (confirmRes[0]?.result as TclUploadReply | undefined) ?? {
                ok: false,
                error: 'TCL IPMS 页面未返回上传回执。',
              }
              const r: TclUploadReceipt = reply.receipt ?? {
                batchKey,
                fileIds: [],
                archiveName: cachedS3.remoteFileName,
                byteLength: cachedS3.totalBytes,
                parseType: cachedParseType,
                status: reply.ok ? 'uploaded' : 'pending_verification',
                steps: priorSteps,
                finishedAt: new Date().toISOString(),
                error: reply.ok ? undefined : reply.error,
                writeStarted: true,
              }
              if (r.status === 'uploaded') {
                s3ResumeCache.delete(scope)
                r.resumedFrom = 's3_uploaded'
              } else if (r.status === 'failed' && r.writeStarted === false) {
                r.resumeStage = 's3_uploaded'
              }
              await checkpoint({
                phase: r.status === 'uploaded' ? 'completed' : 'uploading',
                writeStarted: r.writeStarted !== false,
                fileIds: [],
                archiveName: r.archiveName,
                byteLength: r.byteLength,
                parseType: cachedParseType,
                lastStep: r.steps.at(-1)?.name,
              })
              return { receipt: r }
            }

            const correction = autoCorrectParseType(parseType, chunksBase64)
            const effectiveParseType = correction.parseType
            const correctionSteps: TclExecutionStep[] = correction.step ? [correction.step] : []
            await checkpoint({ phase: 'staging', writeStarted: false, fileIds: [], archiveName, byteLength: Number(message.byteLength) || 0, parseType: effectiveParseType, lastStep: '上传本地 ZIP' })
            const staged = await stageChunksToIpms(ipmsTabId, chunksBase64)
            if (!staged.ok) {
              return {
                receipt: {
                  batchKey,
                  fileIds: [],
                  archiveName,
                  byteLength: Number(message.byteLength) || 0,
                  parseType: effectiveParseType,
                  status: 'failed',
                  steps: [...correctionSteps, { name: '分块暂存至 IPMS 页面', ok: false, detail: staged.error }],
                  finishedAt: new Date().toISOString(),
                  error: staged.error,
                  writeStarted: false,
                  retryable: true,
                },
              }
            }
            const prepRes = await host.executeScript({
              target: { tabId: ipmsTabId, frameIds: [0] },
              world: 'MAIN',
              func: runTclIpmsPrepareUploadPageWorld,
              args: [staged.stageId, archiveName],
            })
            const prep = prepRes[0]?.result as TclIpmsPrepareUploadResult | undefined
            if (!prep?.ok) {
              const errMsg = prep?.error || 'IPMS 上传准备阶段失败。'
              const prepSteps = Array.isArray(prep?.steps) ? prep.steps : [{ name: '上传 ZIP 文件流', ok: false, detail: errMsg }]
              return {
                receipt: {
                  batchKey,
                  fileIds: [],
                  archiveName,
                  byteLength: Number(message.byteLength) || 0,
                  parseType: effectiveParseType,
                  status: 'failed',
                  steps: [...correctionSteps, ...prepSteps],
                  finishedAt: new Date().toISOString(),
                  error: errMsg,
                  writeStarted: false,
                  retryable: true,
                },
              }
            }
            const priorSteps: TclExecutionStep[] = [...correctionSteps, ...prep.steps]
            s3ResumeCache.set(scope, {
              preUrl: prep.preUrl,
              uri: prep.uri,
              remoteFileName: prep.remoteFileName,
              totalBytes: prep.totalBytes,
              parseType: effectiveParseType,
              steps: priorSteps,
              expiresAt: Date.now() + S3_RESUME_TTL_MS,
            })
            await checkpoint({
              phase: 'uploading',
              writeStarted: true,
              fileIds: [],
              archiveName: prep.remoteFileName,
              byteLength: prep.totalBytes,
              parseType: effectiveParseType,
              lastStep: '提交归档解析(archive/uploadPreSign)',
            })
            const confirmRes = await host.executeScript({
              target: { tabId: ipmsTabId, frameIds: [0] },
              world: 'MAIN',
              func: runTclIpmsConfirmUploadPageWorld,
              args: [
                batchKey,
                [],
                prep.remoteFileName,
                prep.preUrl,
                prep.uri,
                prep.totalBytes,
                effectiveParseType,
                undefined,
                undefined,
                priorSteps,
              ],
            })
            const reply = (confirmRes[0]?.result as TclUploadReply | undefined) ?? {
              ok: false,
              error: 'TCL IPMS 页面未返回上传回执。',
            }
            const r: TclUploadReceipt = reply.receipt ?? {
              batchKey,
              fileIds: [],
              archiveName: prep.remoteFileName,
              byteLength: prep.totalBytes,
              parseType: effectiveParseType,
              status: reply.ok ? 'uploaded' : 'pending_verification',
              steps: priorSteps,
              finishedAt: new Date().toISOString(),
              error: reply.ok ? undefined : reply.error,
              writeStarted: true,
            }
            if (r.status === 'uploaded') {
              s3ResumeCache.delete(scope)
            } else if (r.status === 'failed' && r.writeStarted === false) {
              r.resumeStage = 's3_uploaded'
            }
            await checkpoint({
              phase: r.status === 'uploaded' ? 'completed' : 'uploading',
              writeStarted: r.writeStarted !== false,
              fileIds: [],
              archiveName: r.archiveName,
              byteLength: r.byteLength,
              parseType: effectiveParseType,
              lastStep: r.steps.at(-1)?.name,
            })
            return { receipt: r }
          },
          {
            initial: { phase: 'init', writeStarted: false, fileIds: [], archiveName },
            canResume: (v): v is TclWalProgress => isRecord(v) && v.writeStarted === false,
          }
        )
        if (receipt.status === 'uploaded') return { ok: true, receipt } satisfies TclUploadReply
        return { ok: false, error: receipt.error || '上传本地 ZIP 未完成。', receipt } satisfies TclUploadReply
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '上传本地 ZIP 异常。' } satisfies TclUploadReply
      }
    }

    if (message.action === 'syncWalStates') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || !ctx.operatorId || !ctx.easyOrigin) {
        return { ok: true, receipts: [], uploadedFileIds: [], pendingFileIds: [] } satisfies TclSyncWalStatesReply
      }
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const receipts: TclUploadReceipt[] = []
      const uploadedFileIds = new Set<string>()
      const pendingFileIds = new Set<string>()
      try {
        const headsRes = await host.journal({ slot: 'workflow-write', op: 'heads' })
        const heads = Array.isArray(headsRes.payload) ? headsRes.payload : []
        for (const h of heads) {
          if (!isRecord(h) || typeof h.scope !== 'string') continue
          let parsed: unknown
          try {
            parsed = JSON.parse(h.scope)
          } catch {
            continue
          }
          if (
            !Array.isArray(parsed) ||
            parsed.length !== 4 ||
            parsed[0] !== 'tcl-ipms-transfer' ||
            parsed[1] !== expectedOrigin ||
            String(parsed[2]).toLowerCase() !== expectedOperator
          ) {
            continue
          }
          const rec = isRecord(h.payload) ? h.payload : null
          const prog = rec && isRecord(rec.progress) ? rec.progress : null
          if (!rec || !prog) continue
          const fids = Array.isArray(prog.fileIds) ? prog.fileIds.filter((v): v is string => typeof v === 'string') : []
          const state = typeof rec.state === 'string' ? rec.state : ''
          const status: TclUploadReceipt['status'] | null =
            state === 'completed'
              ? 'uploaded'
              : state === 'pending' && prog.writeStarted !== false
                ? 'pending_verification'
                : null
          if (!status) continue
          if (status === 'uploaded') fids.forEach(id => uploadedFileIds.add(id))
          else fids.forEach(id => pendingFileIds.add(id))
          receipts.push({
            batchKey: String(parsed[3]),
            fileIds: fids,
            archiveName: typeof prog.archiveName === 'string' ? prog.archiveName : '',
            byteLength: typeof prog.byteLength === 'number' ? prog.byteLength : 0,
            fileGuid: typeof prog.fileGuid === 'string' ? prog.fileGuid : undefined,
            parseType: typeof prog.parseType === 'string' && VALID_PARSE_TYPES.has(prog.parseType)
              ? (prog.parseType as TclParseType)
              : 'cpc',
            status,
            steps: typeof prog.lastStep === 'string' ? [{ name: prog.lastStep, ok: status === 'uploaded' }] : [],
            finishedAt: new Date(typeof rec.at === 'number' ? rec.at : Date.now()).toISOString(),
            easyOrigin: expectedOrigin,
            writeStarted: true,
          })
        }
      } catch {
        // ignore read error
      }
      return {
        ok: true,
        easyOrigin: expectedOrigin,
        receipts,
        uploadedFileIds: [...uploadedFileIds],
        pendingFileIds: [...pendingFileIds],
      } satisfies TclSyncWalStatesReply
    }

    return { ok: false, error: '不支持的 TCL 自动化操作。' }
  }
}
