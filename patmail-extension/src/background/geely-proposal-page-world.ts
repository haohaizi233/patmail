import type { RecoveryTransport } from '../recovery/client'
import type { EasyConnectionContext } from '../shared/connection'
import {
  GEELY_AUTOMATION_CHANNEL,
  type GeelyExmailFetchItem,
  type GeelyExecuteProposalReply,
  type GeelyExecutionStep,
  type GeelyFetchExmailMailsReply,
  type GeelyListExmailTabsReply,
  type GeelyProposalExecutionReceipt,
  type GeelyProposalSubmitPayload,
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
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const waitForMainFrame = async (timeoutMs = 8000): Promise<Document | null> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const iframe = document.getElementById('mainFrame') as HTMLIFrameElement | null
      try {
        const doc = iframe?.contentDocument || iframe?.contentWindow?.document
        if (doc && doc.readyState !== 'loading') return doc
      } catch {
        /* ignore */
      }
      await sleep(250)
    }
    return null
  }

  const triggerSearch = async (query: string): Promise<void> => {
    const searchBox = document.getElementById('subject') as HTMLInputElement | null
    if (!searchBox) throw new Error('未在当前企业邮页面找到搜索框 #subject，请先进入企业邮收件箱主界面。')
    searchBox.focus()
    searchBox.value = ''
    searchBox.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(120)
    searchBox.value = query
    searchBox.dispatchEvent(new Event('input', { bubbles: true }))
    searchBox.dispatchEvent(new KeyboardEvent('keyup', { key: 'a', bubbles: true }))
    await sleep(900)

    const icon = document.querySelector<HTMLElement>('span.ss_icon_mail')
    const iconBtn = icon?.parentElement
    if (iconBtn) {
      iconBtn.click()
    } else {
      const dropWrap = document.querySelector<HTMLElement>('div.ss_drop_item_wrap')
      const mailLink = Array.from(document.querySelectorAll<HTMLElement>('a')).find(a =>
        (a.textContent ?? '').includes('的邮件')
      )
      if (mailLink) mailLink.click()
      else if (dropWrap) dropWrap.click()
      else {
        searchBox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }))
        searchBox.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', bubbles: true }))
        searchBox.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }))
      }
    }
    await sleep(2200)
  }

  const extractCurrentMailBody = (doc: Document): { subject: string; bodyText: string } => {
    const subjectEl =
      doc.getElementById('subject') ??
      doc.querySelector<HTMLElement>('.readmailinfo .sub_title, #mail_subject, .mail_title, h2')
    const subject = (subjectEl?.textContent ?? '').replace(/\s+/g, ' ').trim()
    const bodyEl =
      doc.getElementById('mailContentContainer') ??
      doc.getElementById('contentDiv') ??
      doc.querySelector<HTMLElement>('#contentDiv0, .qm_mail_content, .readmail_content, body')
    const bodyText = (bodyEl?.innerText ?? bodyEl?.textContent ?? '').trim()
    return { subject, bodyText }
  }

  const results: GeelyExmailFetchItem[] = []
  const normalizedSender = senderFilter.trim().toLowerCase()

  try {
    for (const caseNumber of caseNumbers) {
      const query = keyword ? `${caseNumber}_${keyword}` : caseNumber
      await triggerSearch(query)

      const listDoc = await waitForMainFrame(8000)
      if (!listDoc) {
        results.push({ caseNumber, ok: false, subject: '', bodyText: '', error: '企业邮搜索结果 iframe (#mainFrame) 未就绪。' })
        continue
      }

      let targetRow: HTMLTableRowElement | null = null
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && !targetRow) {
        const inputs = Array.from(listDoc.querySelectorAll<HTMLInputElement>("input[name='mailid']"))
        for (const input of inputs) {
          const tr = input.closest('tr')
          if (!tr) continue
          const fa = (input.getAttribute('fa') ?? '').toLowerCase()
          if (normalizedSender && fa && !fa.includes(normalizedSender)) continue
          const subjectEl = tr.querySelector<HTMLElement>('td.gt u')
          const subjectText = (subjectEl?.textContent ?? '').trim()
          if (subjectText.includes(caseNumber)) {
            targetRow = tr
            break
          }
        }
        if (!targetRow) await sleep(350)
      }

      if (!targetRow) {
        results.push({ caseNumber, ok: false, subject: '', bodyText: '', error: `未找到包含 ${caseNumber} 的委托邮件` })
        continue
      }

      const clickTarget = targetRow.querySelector<HTMLElement>('td.l') ?? targetRow.querySelector<HTMLElement>('td.gt u')
      clickTarget?.click()
      await sleep(2200)

      const mailDoc = await waitForMainFrame(7000)
      if (!mailDoc) {
        results.push({ caseNumber, ok: false, subject: '', bodyText: '', error: '打开邮件正文超时' })
        continue
      }

      const extracted = extractCurrentMailBody(mailDoc)
      const combined = [
        `主题：${extracted.subject || query}`,
        extracted.bodyText,
      ]
        .filter(Boolean)
        .join('\n')

      results.push({
        caseNumber,
        ok: Boolean(extracted.bodyText),
        subject: extracted.subject || query,
        bodyText: combined,
        ...(extracted.bodyText ? {} : { error: '邮件正文为空' }),
      })

      try {
        mailDoc.defaultView?.history.back()
      } catch {
        /* ignore */
      }
      await sleep(1200)
    }

    return { ok: true, results }
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : '读取企业邮页面失败。' }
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
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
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

  const collectDocs = (rootDoc: Document = document): Document[] => {
    const docs: Document[] = [rootDoc]
    const frames = Array.from(rootDoc.querySelectorAll('iframe, frame'))
    for (const frame of frames) {
      try {
        const sub = (frame as HTMLIFrameElement).contentDocument || (frame as HTMLIFrameElement).contentWindow?.document
        if (sub) docs.push(...collectDocs(sub))
      } catch {
        /* cross-origin frame */
      }
    }
    return docs
  }

  const findInDocs = <T extends Element>(predicate: (doc: Document) => T | null): T | null => {
    for (const doc of collectDocs(document)) {
      const hit = predicate(doc)
      if (hit) return hit
    }
    return null
  }

  const waitInDocs = async <T extends Element>(
    predicate: (doc: Document) => T | null,
    timeoutMs = 12000
  ): Promise<T | null> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const hit = findInDocs(predicate)
      if (hit) return hit
      await sleep(250)
    }
    return null
  }

  const findById = (id: string, doc?: Document): HTMLElement | null => {
    if (doc) return doc.getElementById(id)
    return findInDocs(d => d.getElementById(id))
  }

  const setInputVal = (el: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
    el.focus()
    el.value = value
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }

  const clickEl = (el: HTMLElement | null): boolean => {
    if (!el) return false
    el.click()
    return true
  }

  const clickOkInDocs = async (): Promise<boolean> => {
    const okBtn = await waitInDocs(d => d.getElementById('btn_ok'), 5000)
    if (!okBtn) return false
    okBtn.click()
    await sleep(1200)
    return true
  }

  const closeLayerDialogs = async (): Promise<void> => {
    for (const doc of collectDocs(document)) {
      const btns = Array.from(doc.querySelectorAll<HTMLElement>('a.ui_close'))
      for (const btn of btns) {
        if (btn.offsetParent !== null && btn.style.display !== 'none') {
          btn.click()
        }
      }
    }
    await sleep(600)
  }

  try {
    // 1. Navigate to ApplyPatent form if not already open
    let applyNameEl = findById('a_apply_info__apply_name') as HTMLInputElement | null
    if (!applyNameEl) {
      const proposalMenu =
        (await waitInDocs(
          d =>
            Array.from(d.querySelectorAll<HTMLElement>('a, span')).find(n =>
              (n.textContent ?? '').includes('提案管理')
            ) ?? null,
          8000
        )) ?? findInDocs(d => d.querySelector<HTMLElement>("a[name='32E21326-E0D3-40D1-B015-E02AEB25FCB8']"))
      if (!clickEl(proposalMenu)) return failReceipt('未找到「提案管理」菜单，请确认当前在 EASY 首页。')
      await sleep(900)

      const newProposalMenu =
        (await waitInDocs(
          d =>
            Array.from(d.querySelectorAll<HTMLElement>('a, span')).find(n =>
              (n.textContent ?? '').includes('新建提案')
            ) ?? null,
          6000
        )) ?? findInDocs(d => d.querySelector<HTMLElement>("a[name='311533F5-3CAE-43C2-965E-7ABD3EC8DB1A']"))
      if (!clickEl(newProposalMenu)) return failReceipt('未找到「新建提案」菜单。')
      await sleep(1200)

      const enterBtn = await waitInDocs(d => {
        const byLid = d.querySelector<HTMLElement>("span[lid='S160115161850623']")
        if (byLid && byLid.offsetParent !== null) return byLid
        return (
          Array.from(d.querySelectorAll<HTMLElement>('span, a, button')).find(
            n => (n.textContent ?? '').trim() === '进入' && n.offsetParent !== null
          ) ?? null
        )
      }, 10000)
      if (!clickEl(enterBtn)) return failReceipt('未找到 SelectType 中的「进入」按钮。')
      await sleep(1800)

      applyNameEl = (await waitInDocs(d => d.getElementById('a_apply_info__apply_name'), 12000)) as HTMLInputElement | null
      if (!applyNameEl) return failReceipt('新建提案表单加载超时（未找到 #a_apply_info__apply_name）。')
    }
    steps.push({ name: '导航至新建提案页', ok: true })

    // 2. Fill patent name, customer (浙江吉利控股集团), and technical submission radio
    setInputVal(applyNameEl, payload.patentName)
    await sleep(300)

    const custEl = findById('a_apply_info__customer_id') as HTMLInputElement | null
    if (custEl) {
      custEl.click()
      setInputVal(custEl, '浙江')
      await sleep(1200)
      const custOpt = await waitInDocs(
        d =>
          Array.from(d.querySelectorAll<HTMLElement>('li')).find(li =>
            (li.textContent ?? '').includes('浙江吉利控股集团')
          ) ?? null,
        5000
      )
      if (custOpt) custOpt.click()
      await sleep(600)
    }
    const existTech = findById('a_apply_info__exist_technical_submission')
    if (existTech) existTech.click()
    await sleep(300)
    steps.push({ name: '填写提案主表与客户', ok: true, detail: payload.patentName })

    // 3. Select or create Contact (IPR经办人 + 技术联系人)
    const contactTypeMap: Record<'IPR经办人' | '技术联系人', string> = {
      IPR经办人: 'd66e3d07-ffec-4bb2-8126-b7220aafd765',
      技术联系人: '841ff984-5f5d-49eb-aa53-deccdfb3a25a',
    }
    const handleContact = async (
      contact: { name: string; phone: string; email: string },
      label: 'IPR经办人' | '技术联系人'
    ): Promise<boolean> => {
      if (!contact.name) return true
      const moreBtn = findInDocs(
        d =>
          d.querySelector<HTMLElement>("span[lid='S160607103048832']") ??
          Array.from(d.querySelectorAll<HTMLElement>('span')).find(s => (s.textContent ?? '').includes('更多')) ??
          null
      )
      if (!clickEl(moreBtn)) return false
      await sleep(1400)

      const searchInput = (await waitInDocs(
        d =>
          d.getElementById('ContactList_TxtSheetSearchKey') ??
          d.querySelector<HTMLInputElement>("input[placeholder*='输入联系人姓名查询']"),
        7000
      )) as HTMLInputElement | null
      if (!searchInput) return false
      const modalDoc = searchInput.ownerDocument
      setInputVal(searchInput, contact.name)
      await sleep(250)
      const searchBtn = modalDoc.querySelector<HTMLElement>('a.btn-search')
      clickEl(searchBtn)
      await sleep(1400)

      const boxes = Array.from(modalDoc.querySelectorAll<HTMLInputElement>("input[type='checkbox'][id^='box']"))
      const allBoxes = boxes.length ? boxes : Array.from(modalDoc.querySelectorAll<HTMLInputElement>("input[type='checkbox']"))
      if (!allBoxes.length) {
        await closeLayerDialogs()
        const addContactBtn = findInDocs(d => d.querySelector<HTMLElement>("span[lid='S150110094826053']"))
        if (!clickEl(addContactBtn)) return false
        await sleep(1400)

        const cnName = (await waitInDocs(d => d.getElementById('cn_name'), 6000)) as HTMLInputElement | null
        if (!cnName) return false
        const addDoc = cnName.ownerDocument
        setInputVal(cnName, contact.name)
        const mobileEl = addDoc.getElementById('mobile') as HTMLInputElement | null
        const emailEl = addDoc.getElementById('email') as HTMLInputElement | null
        const typeEl = addDoc.getElementById('contact_type') as HTMLSelectElement | null
        const addrEl = addDoc.getElementById('contact_address_cn') as HTMLInputElement | null
        if (mobileEl) setInputVal(mobileEl, contact.phone && contact.phone !== '/' ? contact.phone : '/')
        if (emailEl) setInputVal(emailEl, contact.email || '/')
        if (typeEl) {
          typeEl.value = contactTypeMap[label]
          typeEl.dispatchEvent(new Event('change', { bubbles: true }))
        }
        if (addrEl) setInputVal(addrEl, '/')
        const saveBtn = addDoc.querySelector<HTMLElement>("a.save[id='1']") ?? addDoc.querySelector<HTMLElement>('a.save')
        clickEl(saveBtn)
        await sleep(1400)
        return true
      }

      let picked: HTMLInputElement | null = null
      for (const cb of allBoxes) {
        const rowText = cb.closest('tr')?.textContent ?? ''
        if (!rowText.includes(contact.name)) continue
        if (contact.phone && contact.phone !== '/' && rowText.includes(contact.phone)) {
          picked = cb
          break
        }
        if (!picked) picked = cb
      }
      ;(picked ?? allBoxes[0]).click()
      await sleep(600)
      return clickOkInDocs()
    }

    const engOk = await handleContact(payload.engineer, 'IPR经办人')
    steps.push({ name: '绑定 IPR 经办人', ok: engOk, detail: payload.engineer.name || '未提供' })
    const techOk = await handleContact(payload.technical, '技术联系人')
    steps.push({ name: '绑定技术联系人', ok: techOk, detail: payload.technical.name || '未提供' })

    // 4. Inventors (search up to 5 pages or create)
    if (payload.inventorNames.length > 0) {
      const invMore = findInDocs(d => d.querySelector<HTMLElement>("span[lid='S140826203758326']"))
      if (clickEl(invMore)) {
        await sleep(1400)
        const searchAndCheckInv = async (name: string): Promise<boolean> => {
          const inp = (await waitInDocs(d => d.getElementById('InventorList_TxtSheetSearchKey'), 5000)) as HTMLInputElement | null
          if (!inp) return false
          const doc = inp.ownerDocument
          setInputVal(inp, name)
          await sleep(250)
          clickEl(doc.querySelector<HTMLElement>('a.btn-search'))
          await sleep(1200)
          for (let page = 0; page < 5; page += 1) {
            const cbs = Array.from(doc.querySelectorAll<HTMLInputElement>("input[type='checkbox'][id^='box']"))
            for (const cb of cbs) {
              if (cb.offsetParent === null) continue
              const tds = Array.from(cb.closest('tr')?.querySelectorAll('td') ?? [])
              const cellName = (tds[1]?.textContent ?? tds[0]?.textContent ?? '').trim()
              if (cellName === name) {
                cb.click()
                await sleep(400)
                return true
              }
            }
            const nextBtn = doc.querySelector<HTMLElement>('a.pagenext.enable_page_btn')
            if (!nextBtn) break
            nextBtn.click()
            await sleep(1200)
          }
          return false
        }

        for (const invName of payload.inventorNames) {
          let found = await searchAndCheckInv(invName)
          if (!found) {
            const newBtn = findById('newapplicant')
            if (clickEl(newBtn)) {
              await sleep(1000)
              const createBtn = await waitInDocs(
                d => d.querySelector<HTMLElement>('a.new') ?? d.querySelector<HTMLElement>("a[title='新建']"),
                4000
              )
              if (clickEl(createBtn)) {
                await sleep(1000)
                const nameInp = (await waitInDocs(d => d.getElementById('inventor_name_cn'), 5000)) as HTMLInputElement | null
                if (nameInp) {
                  setInputVal(nameInp, invName)
                  const saveInv =
                    findInDocs(d => d.querySelector<HTMLElement>("a.save[id='1']")) ??
                    findInDocs(d => d.querySelector<HTMLElement>("a[class*='save']"))
                  clickEl(saveInv)
                  await sleep(1600)
                  await closeLayerDialogs()
                  found = await searchAndCheckInv(invName)
                }
              }
            }
          }
        }
        await clickOkInDocs()
      }
      steps.push({ name: '选择发明人', ok: true, detail: payload.inventorNames.join('、') })
    }

    // 5. Applicant
    if (payload.applicantName) {
      const appMore = findInDocs(
        d =>
          d.querySelector<HTMLElement>("span[lid='S160607103048832']") ??
          Array.from(d.querySelectorAll<HTMLElement>('span')).find(s => (s.textContent ?? '').includes('更多')) ??
          null
      )
      if (clickEl(appMore)) {
        await sleep(1400)
        const appInput = (await waitInDocs(
          d =>
            d.getElementById('Applicant_TxtSheetSearchKey') ??
            d.querySelector<HTMLInputElement>("input[placeholder*='输入申请人姓名查询']"),
          5000
        )) as HTMLInputElement | null
        if (appInput) {
          const doc = appInput.ownerDocument
          setInputVal(appInput, payload.applicantName)
          await sleep(250)
          clickEl(doc.querySelector<HTMLElement>('a.btn-search'))
          await sleep(1400)
          const firstBox =
            doc.querySelector<HTMLInputElement>("input[type='checkbox'][id^='box']") ??
            doc.querySelector<HTMLInputElement>("input[type='checkbox']")
          if (firstBox) {
            firstBox.checked = true
            firstBox.dispatchEvent(new Event('change', { bubbles: true }))
            await sleep(400)
          }
          await clickOkInDocs()
        }
      }
      steps.push({ name: '绑定申请人', ok: true, detail: payload.applicantName })
    }

    // 6. Add sub-case (#btn_addcase -> UncoilPatent)
    const addCaseBtn = findById('btn_addcase')
    if (!clickEl(addCaseBtn)) return failReceipt('未找到「新增案件」按钮 (#btn_addcase)。')
    await sleep(1600)

    const volInput = (await waitInDocs(d => d.getElementById('a_apply_case_list__customer_volume'), 8000)) as HTMLInputElement | null
    if (!volInput) return failReceipt('未找到子案客户文号输入框 (#a_apply_case_list__customer_volume)。')
    const caseDoc = volInput.ownerDocument
    setInputVal(volInput, payload.caseNumber)

    const applyTypeEl = caseDoc.getElementById('a_apply_case_list__apply_type_id') as HTMLSelectElement | null
    if (applyTypeEl) {
      applyTypeEl.value = payload.applyTypeId
      applyTypeEl.dispatchEvent(new Event('change', { bubbles: true }))
    }
    if (payload.remark) {
      const remarkEl = caseDoc.getElementById('a_apply_case_list__remark') as HTMLTextAreaElement | null
      if (remarkEl) setInputVal(remarkEl, payload.remark)
    }
    const dasEl = caseDoc.getElementById('a_apply_case_list__is_request_das')
    if (dasEl) dasEl.click()
    await sleep(300)

    // 承办信息 -> 代理人
    const picTab = findInDocs(d => d.querySelector<HTMLElement>("span[lid='S140822210146379']"))
    if (clickEl(picTab)) await sleep(600)
    const txtPic = findById('txt_pic')
    if (clickEl(txtPic)) {
      await sleep(1200)
      const txtSearch = (await waitInDocs(d => d.getElementById('txtSearch'), 5000)) as HTMLInputElement | null
      if (txtSearch) {
        const sDoc = txtSearch.ownerDocument
        setInputVal(txtSearch, payload.resolvedAgent)
        await sleep(250)
        clickEl(sDoc.getElementById('btnApplicant'))
        await sleep(1200)
        const firstRow = sDoc.querySelector<HTMLElement>("tr[id^='tr_']")
        if (firstRow) {
          firstRow.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
          await sleep(600)
        }
        const submitBtn = findInDocs(
          d =>
            d.getElementById('btnSubmit') ??
            Array.from(d.querySelectorAll<HTMLElement>('a')).find(a => (a.textContent ?? '').trim() === '确定' && a.offsetParent !== null) ??
            null
        )
        clickEl(submitBtn)
        await sleep(800)
      }
    }

    if (!payload.procMode.allocate) {
      const allocFalse = findById('a_apply_case_list__allocate_false')
      if (allocFalse) allocFalse.click()
    } else {
      const procInput = findById('a_apply_case_list__ctrl_proc_id') as HTMLInputElement | null
      if (procInput) {
        procInput.value = ''
        procInput.click()
        await sleep(400)
        const procLi = await waitInDocs(
          d => Array.from(d.querySelectorAll<HTMLElement>('li')).find(li => (li.textContent ?? '').includes(payload.procMode.procName)) ?? null,
          3000
        )
        if (procLi) procLi.click()
        else setInputVal(procInput, payload.procMode.procName)
      }
    }

    const cusDue = findById('a_apply_case_list__cus_due_date') as HTMLInputElement | null
    const intDue = findById('a_apply_case_list__int_due_date') as HTMLInputElement | null
    if (cusDue) setInputVal(cusDue, payload.dueDate)
    if (intDue) setInputVal(intDue, payload.dueDate)

    const feeTab = findInDocs(d => d.querySelector<HTMLElement>("span[lid='S140822152655291']"))
    if (clickEl(feeTab)) await sleep(600)
    const rbAx = findById('rbConfigAX')
    if (rbAx) rbAx.click()
    await sleep(300)

    const caseSaveBtn = findInDocs(d => d.getElementById('btn_save'))
    if (!clickEl(caseSaveBtn)) return failReceipt('未找到子案保存按钮 (#btn_save)。')
    await sleep(1600)
    await closeLayerDialogs()
    steps.push({ name: '新增并保存子案', ok: true, detail: `${payload.caseNumber} (${payload.procMode.procName})` })

    // 7. Optional disclosure Excel upload & file type = 技术交底书
    if (uploadFile) {
      const addFileBtn = findById('btn_addfile')
      if (!clickEl(addFileBtn)) return failReceipt('未找到「上传文件」按钮 (#btn_addfile)。')
      await sleep(1600)

      const fileInput = (await waitInDocs(d => d.getElementById('upload-file'), 8000)) as HTMLInputElement | null
      if (!fileInput) return failReceipt('未找到文件上传控件 (#upload-file)。')

      const bin = atob(uploadFile.base64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
      const fileObj = new File([bytes], uploadFile.name, {
        type: uploadFile.mimeType || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      })
      const dt = new DataTransfer()
      dt.items.add(fileObj)
      fileInput.files = dt.files
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
      await sleep(2200)

      const dropdown = await waitInDocs<HTMLInputElement>(
        d => Array.from(d.querySelectorAll<HTMLInputElement>("input[id^='file_type_']")).find(el => el.type === 'text') ?? null,
        8000
      )
      if (!dropdown) return failReceipt('文件上传后未找到文件类型下拉框 (file_type_*)。')
      dropdown.click()
      await sleep(500)

      const fileIndex = dropdown.id.replace('file_type_', '')
      const treeSearch = (await waitInDocs(
        d => d.getElementById(`Treefiletype_${fileIndex}txtSearch`),
        5000
      )) as HTMLInputElement | null
      if (!treeSearch) return failReceipt('未找到文件类型树搜索框。')
      setInputVal(treeSearch, '技术交底书')
      treeSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await sleep(1000)

      const checked = findInDocs(d => {
        const spans = Array.from(d.querySelectorAll<HTMLElement>("span[id$='_span']"))
        for (const sp of spans) {
          if ((sp.textContent ?? '').includes('技术交底书')) {
            const prefix = sp.id.slice(0, -5)
            const chk = d.getElementById(`${prefix}_check`)
            if (chk) return chk
          }
        }
        const links = Array.from(d.querySelectorAll<HTMLElement>("a[title='技术交底书']"))
        for (const a of links) {
          const prefix = a.id.slice(0, -2)
          const chk = d.getElementById(`${prefix}_check`)
          if (chk) return chk
        }
        return null
      })
      if (!clickEl(checked)) return failReceipt('未能勾选文件类型「技术交底书」。')
      await sleep(400)

      const btnUpload = await waitInDocs(d => d.getElementById('btnUpload'), 5000)
      if (!clickEl(btnUpload)) return failReceipt('未找到「上传」确认按钮 (#btnUpload)。')
      await sleep(1600)
      steps.push({ name: '上传技术交底书', ok: true, detail: uploadFile.name })
    }

    // 8. Final main proposal save
    const mainSaveBtn = findInDocs(d => d.getElementById('btn_save'))
    if (!clickEl(mainSaveBtn)) return failReceipt('未找到主提案保存按钮 (#btn_save)。')
    await sleep(2000)
    steps.push({ name: '主提案最终保存', ok: true })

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

export function createGeelyAutomationHandler(host: GeelyAutomationHost) {
  const wal = new GeelyProposalWal(host.journal)

  return async (message: unknown, sender: chrome.runtime.MessageSender): Promise<unknown> => {
    if (!isAppSender(sender, host.extensionId) || !isRecord(message) || message.channel !== GEELY_AUTOMATION_CHANNEL) {
      return { ok: false, error: '吉利自动化调用方无效。' }
    }

    if (message.action === 'listExmailTabs') {
      try {
        const tabs = await host.queryTabs()
        const matched = tabs
          .filter(tab => Number.isSafeInteger(tab.id) && isExmailTab(tab))
          .map(tab => ({
            id: tab.id!,
            title: typeof tab.title === 'string' && tab.title.trim() ? tab.title.trim() : '腾讯企业邮箱',
            url: tab.url ?? EXMAIL_ORIGIN,
          }))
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
        if (isRecord(reply) && typeof reply.ok === 'boolean') return reply
        return { ok: false, error: '腾讯企业邮页面没有返回邮件抓取结果。' } satisfies GeelyFetchExmailMailsReply
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '读取企业邮页面失败，请确认已登录并停留在企业邮页面。',
        } satisfies GeelyFetchExmailMailsReply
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
