import { numberToChineseRound, type Qihu360BranchId } from '../workflow/qihu360-transfer'
import { QIHU360_IPMS_ORIGIN } from './qihu360-ipms-client'

export interface Qihu360ExecRequest {
  branch: Qihu360BranchId
  managerNo: string
  workClass: string
  targetNoticeType: string
  reviewRound: number | null
  isDesignCase: boolean
  fieldValues: Record<string, string>
  abstractText: string
  pdfBase64: string
  pdfFileName: string
  dryRun: boolean
}

export interface Qihu360ExecResult {
  status: 'success' | 'dry_run' | 'skipped' | 'error'
  message: string
  steps: string[]
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    binary += String.fromCharCode(...sub)
  }
  return btoa(binary)
}

export async function find360IpmsTabId(): Promise<number> {
  const tabs = await chrome.tabs.query({ url: `${QIHU360_IPMS_ORIGIN}/*` })
  const active = tabs.find(t => t.active && typeof t.id === 'number') ?? tabs.find(t => typeof t.id === 'number')
  if (!active || typeof active.id !== 'number') {
    throw new Error(`未找到已打开的 360 IPMS 标签页，请先在 360 浏览器中打开并登录 ${QIHU360_IPMS_ORIGIN}/`)
  }
  return active.id
}

/**
 * Self-contained MAIN-world runner injected into the live 360 IPMS tab.
 * Must NOT reference any outer-scope variables or imports.
 */
async function run360TaskInMainWorld(
  req: Qihu360ExecRequest & { expectedSkipToken: string }
): Promise<Qihu360ExecResult> {
  const steps: string[] = []
  const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

  const isVisible = (el: Element | null): el is HTMLElement => {
    if (!el || !(el instanceof HTMLElement)) return false
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    return el.getBoundingClientRect().width > 0 || el.getBoundingClientRect().height > 0
  }

  const waitFor = async <T extends Element>(
    finder: () => T | null,
    label: string,
    timeoutMs = 15000
  ): Promise<T> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = finder()
      if (found) return found
      await sleep(250)
    }
    throw new Error(`等待元素超时: ${label}`)
  }

  const clickChosenOrEl = (el: HTMLElement): void => {
    el.scrollIntoView({ block: 'center' })
    const inChosen = Boolean(el.closest('.chosen-container'))
    if (inChosen) {
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
    }
    el.click()
  }

  const findButtonByText = (text: string, last = false): HTMLElement | null => {
    const all = Array.from(document.querySelectorAll('button')).filter(
      b => b.textContent?.trim() === text && isVisible(b)
    )
    if (all.length === 0) return null
    return last ? all[all.length - 1] : all[0]
  }

  const findLinkByText = (text: string, exact = true): HTMLElement | null => {
    const all = Array.from(document.querySelectorAll('a')).filter(a => {
      const t = a.textContent?.trim() ?? ''
      return exact ? t === text : t.includes(text)
    })
    return all.find(isVisible) ?? all[0] ?? null
  }

  const setInputValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
    el.focus()
    el.removeAttribute('readonly')
    el.removeAttribute('disabled')
    el.value = value
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    el.dispatchEvent(new Event('blur', { bubbles: true }))
  }

  const setBoundField = async (dataBind: string, value: string, timeoutMs = 10000): Promise<void> => {
    const el = await waitFor(
      () =>
        document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
          `input[data-bind="${dataBind}"], textarea[data-bind="${dataBind}"]`
        ),
      `字段 ${dataBind}`,
      timeoutMs
    )
    setInputValue(el, value)
    steps.push(`填写 ${dataBind}=${value}`)
  }

  const attachPdfFile = async (base64: string, fileName: string): Promise<void> => {
    const input = await waitFor(
      () => document.querySelector<HTMLInputElement>('input[type="file"][name="qqfile"]'),
      'PDF 上传控件 (qqfile)',
      15000
    )
    const binStr = atob(base64)
    const bytes = new Uint8Array(binStr.length)
    for (let i = 0; i < binStr.length; i += 1) {
      bytes[i] = binStr.charCodeAt(i)
    }
    const file = new File([bytes], fileName, { type: 'application/pdf' })
    const dt = new DataTransfer()
    dt.items.add(file)
    input.files = dt.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await sleep(1200)
    steps.push(`挂载 PDF: ${fileName}`)
  }

  const openCase1409 = async (managerNo: string): Promise<void> => {
    if (!document.querySelector('input[data-bind="MANAGERNO"]')) {
      const proxyMenu = findLinkByText('代理协同', false)
      if (proxyMenu) {
        clickChosenOrEl(proxyMenu)
        await sleep(500)
      }
      const domesticMenu = findLinkByText('国内申请', true)
      if (domesticMenu) {
        clickChosenOrEl(domesticMenu)
        await sleep(1000)
      }
    }
    const mgrInput = await waitFor(
      () => document.querySelector<HTMLInputElement>('input[data-bind="MANAGERNO"]'),
      '1401 管理编号输入框',
      15000
    )
    setInputValue(mgrInput, managerNo)
    await sleep(400)

    const searchBtn = await waitFor(() => findButtonByText('查询', false), '1401 查询按钮', 10000)
    clickChosenOrEl(searchBtn)
    await sleep(1500)

    const caseLink = await waitFor(() => {
      const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[onclick*="MANAGERNOClick"]'))
      return links.find(a => a.textContent?.trim() === managerNo) ?? null
    }, `案件链接 ${managerNo}`, 15000)
    clickChosenOrEl(caseLink)
    await sleep(1500)
    steps.push(`进入 1409 案件详情: ${managerNo}`)
  }

  const selectZTreeFileType = async (keyword: string): Promise<void> => {
    const typeInput = await waitFor(
      () => document.querySelector<HTMLInputElement>('#fileType1_text'),
      '文件类型输入框 (#fileType1_text)',
      10000
    )
    clickChosenOrEl(typeInput)
    await sleep(1000)

    const searchInput = await waitFor(
      () => document.querySelector<HTMLInputElement>('#fileType1_search'),
      'zTree 搜索框 (#fileType1_search)',
      10000
    )
    setInputValue(searchInput, keyword)
    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }))
    searchInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', keyCode: 13, bubbles: true }))
    await sleep(1200)

    const spans = Array.from(document.querySelectorAll<HTMLElement>('[id^="fileType1_zTree_"][id$="_span"]'))
    let matched = spans.find(s => (s.textContent?.trim() ?? '').includes(keyword))
    if (!matched) {
      matched = Array.from(document.querySelectorAll<HTMLElement>('span.node_name')).find(
        s => isVisible(s) && (s.textContent?.trim() ?? '').includes(keyword)
      )
    }
    if (matched) {
      const anchor = matched.closest('a') ?? matched
      clickChosenOrEl(anchor)
      await sleep(800)
      steps.push(`选中文件类型: ${matched.textContent?.trim() ?? keyword}`)
    } else {
      steps.push(`未命中 zTree 类型「${keyword}」，继续执行`)
    }
  }

  try {
    const closeBtns = Array.from(
      document.querySelectorAll<HTMLElement>('button.close, .modal .close, .ui-dialog-titlebar-close')
    ).filter(isVisible)
    for (const closeBtn of closeBtns) {
      closeBtn.click()
    }
    if (closeBtns.length > 0) {
      await sleep(300)
    }

    if (req.branch === 'rejection' || req.branch === 'examination') {
      await openCase1409(req.managerNo)

      if (req.branch === 'examination' && req.expectedSkipToken) {
        const statusEl = document.querySelector<HTMLInputElement>('input[data-bind="STATUSCODE"]')
        const statusVal = statusEl?.value?.trim() ?? ''
        if (statusVal.includes(req.expectedSkipToken)) {
          return {
            status: 'skipped',
            message: `360 页面状态为「${statusVal}」，触发「${req.expectedSkipToken}」自动跳过`,
            steps,
          }
        }
      }

      const addActionBtn = await waitFor(
        () => document.querySelector<HTMLElement>('#btnAddAction'),
        '新建答复按钮 (#btnAddAction)',
        15000
      )
      clickChosenOrEl(addActionBtn)
      await sleep(1000)

      const workClassInput = await waitFor(
        () => document.querySelector<HTMLInputElement>('input[data-bind="WORKCLASS"]'),
        'WORKCLASS 输入框',
        20000
      )
      setInputValue(workClassInput, req.workClass)
      await sleep(500)

      const modalQueryBtn = await waitFor(() => findButtonByText('查询', true), '弹窗查询按钮', 10000)
      clickChosenOrEl(modalQueryBtn)
      await sleep(1800)

      const selectedBtn = await waitFor(() => {
        const cmds = Array.from(document.querySelectorAll<HTMLElement>('#cmdselect'))
        if (cmds.length === 0) return null
        if (req.branch === 'rejection') return cmds[0]
        return cmds.find(b => !(b.closest('tr')?.textContent ?? '').includes('优先审查')) ?? null
      }, '可选答复行 (#cmdselect)', 15000)
      clickChosenOrEl(selectedBtn)
      await sleep(1500)
      steps.push(`选定答复类型: ${req.workClass}`)

      const uploadDocLink = await waitFor(
        () => document.querySelector<HTMLElement>('a[onclick*="uploadDocument"]'),
        '添加附件链接',
        15000
      )
      clickChosenOrEl(uploadDocLink)
      await sleep(1000)

      await attachPdfFile(req.pdfBase64, req.pdfFileName)
      if (req.branch === 'examination' && req.targetNoticeType) {
        await selectZTreeFileType(req.targetNoticeType)
      }

      const okBtn = await waitFor(() => document.querySelector<HTMLElement>('#btnOk'), '附件确认按钮 (#btnOk)', 10000)
      clickChosenOrEl(okBtn)
      await sleep(1500)

      if (req.fieldValues.OFFICIALSENDDATE) {
        await setBoundField('OFFICIALSENDDATE', req.fieldValues.OFFICIALSENDDATE)
      }

      if (req.dryRun) {
        return { status: 'dry_run', message: '干跑完成（已填表并挂载 PDF，未点击提交）', steps }
      }
      const submitBtn = await waitFor(() => document.querySelector<HTMLElement>('#btnSubmit'), '保存按钮 (#btnSubmit)', 10000)
      clickChosenOrEl(submitBtn)
      await sleep(1800)
      steps.push('已点击 #btnSubmit 提交')
      return { status: 'success', message: '已提交答复并上传官文', steps }
    }

    if (req.branch === 'acceptance') {
      if (req.isDesignCase && !req.abstractText.trim()) {
        return {
          status: 'skipped',
          message: '外观设计受理通知书未能提取到「外观设计简要说明」，按原业务规则自动跳过',
          steps,
        }
      }

      if (!document.querySelector('input[data-bind="FINSID.NAME"]')) {
        const flowMenu = findLinkByText('流程中心', false)
        if (flowMenu) {
          clickChosenOrEl(flowMenu)
          await sleep(500)
        }
        const todoLink = findLinkByText('待我处理', true)
        if (todoLink) {
          clickChosenOrEl(todoLink)
          await sleep(1500)
        }
      }

      await setBoundField('FINSID.NAME', req.managerNo, 15000)
      await sleep(400)
      const qBtn = await waitFor(() => findButtonByText('查询', false), '0603 查询按钮', 10000)
      clickChosenOrEl(qBtn)
      await sleep(1500)

      const todoItem = await waitFor(() => {
        const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[onclick*="FINSID.NAMEClick"]'))
        return links.find(a => (a.textContent ?? '').includes(req.managerNo)) ?? links[0] ?? null
      }, `0603 待办主题 (${req.managerNo})`, 15000)
      clickChosenOrEl(todoItem)
      await sleep(1500)
      steps.push(`打开 0603 待我处理: ${req.managerNo}`)

      await attachPdfFile(req.pdfBase64, req.pdfFileName)

      for (const key of ['APPNO', 'APPDATE', 'CLAIMSCOUNT'] as const) {
        if (req.fieldValues[key]) {
          await setBoundField(key, req.fieldValues[key])
        }
      }
      if (req.isDesignCase && req.abstractText.trim()) {
        const absEl = await waitFor(
          () => document.querySelector<HTMLTextAreaElement>('textarea[data-bind="ABSTRACT"]'),
          '外观设计简要说明 (ABSTRACT)',
          10000
        )
        setInputValue(absEl, req.abstractText)
        steps.push(`填写 ABSTRACT (${req.abstractText.split('\n').length} 行)`)
      }

      if (req.dryRun) {
        return { status: 'dry_run', message: '干跑完成（已填好受理信息与附件，未点击提交）', steps }
      }
      const submitBtn = await waitFor(() => findButtonByText('提交', false), '0603 提交按钮', 10000)
      clickChosenOrEl(submitBtn)
      await sleep(1800)
      steps.push('已点击提交')
      return { status: 'success', message: '已提交受理通知书流程', steps }
    }

    // Branch 4: general (普通通知书)
    await openCase1409(req.managerNo)
    if (req.targetNoticeType.includes('办理登记手续通知书')) {
      const statusEl = document.querySelector<HTMLInputElement>('input[data-bind="STATUSCODE"]')
      const statusVal = statusEl?.value?.trim() ?? ''
      if (statusVal === '授权办登') {
        return {
          status: 'skipped',
          message: '360 页面状态为「授权办登」，自动跳过',
          steps,
        }
      }
    }
    const uploadBtn = await waitFor(
      () => document.querySelector<HTMLElement>('#btnFileUpload'),
      '上传普通通知书按钮 (#btnFileUpload)',
      15000
    )
    clickChosenOrEl(uploadBtn)
    await sleep(1200)

    const chosenSingle = await waitFor(
      () => document.querySelector<HTMLElement>('#noticesTypeselect_chosen a.chosen-single'),
      '通知书类型下拉框 (#noticesTypeselect_chosen)',
      12000
    )
    clickChosenOrEl(chosenSingle)
    await sleep(400)

    const chosenInput = await waitFor(
      () => document.querySelector<HTMLInputElement>('#noticesTypeselect_chosen div.chosen-search input'),
      '通知书类型搜索框',
      10000
    )
    chosenInput.value = req.targetNoticeType
    chosenInput.dispatchEvent(new Event('input', { bubbles: true }))
    chosenInput.dispatchEvent(new Event('change', { bubbles: true }))
    chosenInput.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }))
    await sleep(800)

    const optionItems = Array.from(
      document.querySelectorAll<HTMLElement>('#noticesTypeselect_chosen li.active-result')
    )
    const pickedOption =
      optionItems.find(o => o.textContent?.trim() === req.targetNoticeType) ??
      optionItems.find(o => (o.textContent?.trim() ?? '').includes(req.targetNoticeType)) ??
      optionItems[0]
    if (!pickedOption) {
      throw new Error(`未在 360 下拉框找到通知书类型: ${req.targetNoticeType}`)
    }
    clickChosenOrEl(pickedOption)
    await sleep(900)
    steps.push(`选中通知书类型: ${pickedOption.textContent?.trim() ?? req.targetNoticeType}`)

    await attachPdfFile(req.pdfBase64, req.pdfFileName)

    for (const [key, val] of Object.entries(req.fieldValues)) {
      if (!val) continue
      const targetEl = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        `input[data-bind="${key}"], textarea[data-bind="${key}"]`
      )
      if (targetEl) {
        setInputValue(targetEl, val)
        steps.push(`填写 ${key}=${val}`)
      }
    }

    if (req.dryRun) {
      return { status: 'dry_run', message: '干跑完成（已选择类型、挂载 PDF 并填表，未点击确定）', steps }
    }
    const okBtn = await waitFor(() => document.querySelector<HTMLElement>('#btnOk'), '上传确认按钮 (#btnOk)', 10000)
    clickChosenOrEl(okBtn)
    await sleep(1800)
    steps.push('已点击 #btnOk 上传提交')
    return { status: 'success', message: '已上传普通通知书并保存', steps }
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : String(err),
      steps,
    }
  }
}

export async function execute360TaskInTab(req: Qihu360ExecRequest): Promise<Qihu360ExecResult> {
  const tabId = await find360IpmsTabId()
  const expectedSkipToken =
    req.branch === 'examination' && req.reviewRound !== null && req.reviewRound >= 2
      ? `${numberToChineseRound(req.reviewRound)}通答复`
      : ''

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: run360TaskInMainWorld,
    args: [{ ...req, expectedSkipToken }],
  })

  const first = results[0]?.result
  if (!first) {
    return { status: 'error', message: '360 页面执行未返回结果', steps: [] }
  }
  return first
}
