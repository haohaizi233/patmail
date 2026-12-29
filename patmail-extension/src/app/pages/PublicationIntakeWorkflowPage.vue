<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import PublicationSyncPanel from '../components/PublicationSyncPanel.vue'
import {
  sendPublicationIntakeMessage,
  type PublicationAnalyzeLlmReply,
  type PublicationExmailDetail,
  type PublicationExmailTab,
  type PublicationFetchAttachmentReply,
  type PublicationListTabsReply,
  type PublicationReadMailReply,
  type PublicationScanListReply,
} from '../../shared/publication-intake-channel'
import { downloadNamedBlob } from '../../utils/download-blob'
import { PermitPool } from '../../utils/permit-pool'
import {
  buildPublicationCsv,
  buildPublicationTsv,
  classifyEmailBeforePdfDownload,
  docKindLabel,
  extractPubNoFromFileName,
  extractTopReplyText,
  mergeAttachmentPublicationResults,
  parsePublicationFromEmailBody,
  parsePublicationFromText,
  preFilterExmailListRow,
  reviewStatusLabel,
  shouldInspectPdfAttachment,
  shouldInvokeTextLlmFallback,
  sortPublicationPdfAttachments,
  type PublicationAttachmentAnalysis,
  type PublicationIntakeRow,
  type PublicationParseResult,
  type PublicationReviewStatus,
} from '../../workflow/publication-intake'
import { base64ToUint8Array, inspectPublicationPdfFirstPage } from '../../workflow/publication-intake-pdf'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { createWorkflowBridge } from '../services/full-page-bridge'

const props = withDefaults(defineProps<{ embedded?: boolean; isActive?: boolean }>(), {
  embedded: false,
  isActive: true,
})
const emit = defineEmits<{ (e: 'back'): void }>()

// Keep bridge registration aligned with workflow WAL architecture policy.
const _bridge = createWorkflowBridge('publication-intake')
void _bridge

const tabs = ref<PublicationExmailTab[]>([])
const selectedTabId = ref<number>(-1)
const loadingTabs = ref(false)

function formatLocalYmd(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

type ScanMode = 'firms' | 'westbridge' | 'fideli' | 'hauptman' | 'all'

const SCAN_MODE_DOMAINS: Record<Exclude<ScanMode, 'all'>, string> = {
  firms: 'westbridgeip.com, fidelilaw.com, ipfirm.com',
  westbridge: 'westbridgeip.com',
  fideli: 'fidelilaw.com',
  hauptman: 'ipfirm.com',
}

const scanMode = ref<ScanMode>('firms')
const targetDomainsText = ref(SCAN_MODE_DOMAINS.firms)

watch(scanMode, mode => {
  if (mode !== 'all') targetDomainsText.value = SCAN_MODE_DOMAINS[mode]
})
const folderId = ref('1')
const endDate = ref(formatLocalYmd(new Date()))
const startDate = ref(formatLocalYmd(new Date(Date.now() - 29 * 86_400_000)))
const keyword = ref('')
const excludeDomainsText = ref('centips.com')
const INTERNAL_MAX_INSPECT_COUNT = 1000

const isRunning = ref(false)
const scanPhase = ref<'idle' | 'list' | 'running' | 'done' | 'stopped' | 'error'>('idle')
const stageLabel = ref('')
const statusMessage = ref('')
const errorMessage = ref('')
const progressCurrent = ref(0)
const progressTotal = ref(0)
const elapsedSeconds = ref(0)
const skippedByPreFilter = ref(0)
const llmCallCount = ref(0)
const visionUnsupportedCount = ref(0)

const rows = ref<PublicationIntakeRow[]>([])
const activeFilter = ref<'all' | 'publication' | 'needs-review' | 'not-publication'>('all')
const expandedId = ref<string | null>(null)
const copySuccess = ref(false)

let activeAbort: AbortController | null = null
let activeRunId = 0
let elapsedTimer: ReturnType<typeof setInterval> | null = null
let settledTimer: ReturnType<typeof setTimeout> | null = null

const tabOptions = computed(() =>
  tabs.value.length > 0
    ? tabs.value.map(t => ({ value: t.tabId, label: `${t.title} (#${t.tabId})` }))
    : [{ value: -1, label: '未检测到已打开的腾讯企业邮标签页' }]
)

const scanModeOptions = [
  { value: 'firms', label: '美国常用所' },
  { value: 'westbridge', label: 'Westbridge' },
  { value: 'fideli', label: 'Fideli' },
  { value: 'hauptman', label: 'Hauptman' },
  { value: 'all', label: '全部外部邮件（按文件夹）' },
]

const folderOptions = [
  { value: '1', label: '收件箱' },
  { value: 'all', label: '全部邮件' },
]

const hasValidTab = computed(() => selectedTabId.value >= 0 && tabs.value.some(t => t.tabId === selectedTabId.value))

const filteredRows = computed(() => {
  const list =
    activeFilter.value === 'all'
      ? rows.value
      : activeFilter.value === 'publication'
        ? rows.value.filter(r => r.reviewStatus !== 'not-publication')
        : activeFilter.value === 'needs-review'
          ? rows.value.filter(r => r.reviewStatus === 'needs-review' || r.reviewStatus === 'conflict')
          : rows.value.filter(r => r.reviewStatus === 'not-publication')
  return list
    .map((row, index) => ({ row, index }))
    .sort((a, b) => (b.row.sentAt - a.row.sentAt) || (a.index - b.index))
    .map(item => item.row)
})

const stats = computed(() => {
  const total = rows.value.length
  const confirmed = rows.value.filter(r => r.reviewStatus === 'confirmed').length
  const review = rows.value.filter(r => r.reviewStatus === 'needs-review' || r.reviewStatus === 'conflict').length
  const nonPub = rows.value.filter(r => r.reviewStatus === 'not-publication').length
  return { total, confirmed, review, nonPub, pubTotal: total - nonPub }
})

const formattedElapsed = computed(() => {
  const sec = elapsedSeconds.value
  const mm = String(Math.floor(sec / 60)).padStart(2, '0')
  const ss = String(sec % 60).padStart(2, '0')
  return `${mm}:${ss}`
})

function dismissTopProgress(): void {
  if (settledTimer) {
    clearTimeout(settledTimer)
    settledTimer = null
  }
  if (isRunning.value) {
    stopScan()
  }
  scanPhase.value = 'idle'
}

const topProgress = computed<TopProgress>(() => {
  if (scanPhase.value === 'idle') {
    return {
      visible: false,
      done: 0,
      total: 0,
      percent: 0,
      eta: '',
      status: 'idle',
      label: '',
      summary: '',
      detail: '',
    }
  }
  const total = Math.max(1, progressTotal.value)
  const pct =
    scanPhase.value === 'done'
      ? 100
      : scanPhase.value === 'list'
        ? 8
        : Math.max(5, Math.min(99, Math.round((progressCurrent.value / total) * 100)))

  const status =
    scanPhase.value === 'done'
      ? 'done'
      : scanPhase.value === 'stopped'
        ? 'hold'
        : scanPhase.value === 'error'
          ? 'fail'
          : 'running'

  const stageMap: Record<typeof scanPhase.value, string> = {
    list: '扫描列表',
    running: stageLabel.value || '并发解析中',
    done: '已完成',
    stopped: '已停止',
    error: '失败',
  }

  return {
    visible: true,
    mode: 'state',
    done: progressCurrent.value,
    total: progressTotal.value,
    percent: pct,
    eta: '',
    status,
    label: '收文公布',
    stage: stageMap[scanPhase.value],
    elapsed: formattedElapsed.value,
    summary: errorMessage.value || statusMessage.value || '正在处理企微邮件…',
    detail: `命中 ${stats.value.pubTotal} 条 · 预筛跳过 ${skippedByPreFilter.value} 封 · AI 调用 ${llmCallCount.value} 次`,
    onDismiss: dismissTopProgress,
  }
})

useTopProgress(topProgress, computed(() => props.isActive))

function startClock(): void {
  stopClock()
  elapsedSeconds.value = 0
  elapsedTimer = setInterval(() => {
    elapsedSeconds.value += 1
  }, 1000)
}

function stopClock(): void {
  if (elapsedTimer) {
    clearInterval(elapsedTimer)
    elapsedTimer = null
  }
}

function scheduleSettledHide(): void {
  if (settledTimer) clearTimeout(settledTimer)
  settledTimer = setTimeout(() => {
    settledTimer = null
    if (!isRunning.value) scanPhase.value = 'idle'
  }, 8000)
}

function upsertRow(next: PublicationIntakeRow): void {
  const idx = rows.value.findIndex(r => r.mailid === next.mailid)
  if (idx >= 0) {
    rows.value[idx] = next
  } else {
    rows.value.unshift(next)
  }
}

function formatSentTime(sentAt: number, fallbackText: string): string {
  if (sentAt > 0) {
    const d = new Date(sentAt)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  if (fallbackText && !fallbackText.includes('@') && fallbackText.length <= 40) return fallbackText
  return ''
}

function statusBadgeClass(status: PublicationReviewStatus): string {
  switch (status) {
    case 'confirmed':
      return 'badge-confirmed'
    case 'conflict':
      return 'badge-conflict'
    case 'needs-review':
      return 'badge-review'
    default:
      return 'badge-muted'
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.message === '已停止' || err.name === 'AbortError')
}

async function refreshTabs(): Promise<void> {
  loadingTabs.value = true
  errorMessage.value = ''
  try {
    const res = await sendPublicationIntakeMessage<PublicationListTabsReply>({
      action: 'list-exmail-tabs',
    })
    if (!res.ok) {
      errorMessage.value = res.error
      return
    }
    tabs.value = res.tabs
    if (res.tabs.length > 0 && !res.tabs.some(t => t.tabId === selectedTabId.value)) {
      selectedTabId.value = res.tabs[0].tabId
    } else if (res.tabs.length === 0) {
      selectedTabId.value = -1
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '读取企业邮标签页失败。'
  } finally {
    loadingTabs.value = false
  }
}

async function analyzeOneMail(
  tabId: number,
  mail: PublicationExmailDetail,
  pools: { pdfPool: PermitPool; llmPool: PermitPool },
  signal: AbortSignal,
  forceVision = false
): Promise<PublicationIntakeRow> {
  const topReplyText = extractTopReplyText(mail.bodyText)
  const rawPdfAtts = mail.attachments.filter(a => a.isPdf && (forceVision || shouldInspectPdfAttachment(a.name)))
  const pdfAtts = sortPublicationPdfAttachments(rawPdfAtts)

  // Fast-path 1: Email body already carries both Publication No. & Publication Date (e.g., Fideli Law).
  // Skip PDF download only when applicationNo is also present (or no PDF exists); otherwise fall back
  // to inspecting the PDF to fill applicationNo and cross-check against the email body.
  let bodyCrossCheck: PublicationAttachmentAnalysis | null = null
  if (!forceVision) {
    const bodyParsed = parsePublicationFromEmailBody({
      subject: mail.subject,
      topReplyText,
      attachmentNames: mail.attachments.map(a => a.name),
    })
    if (bodyParsed) {
      if (bodyParsed.applicationNo || pdfAtts.length === 0) {
        const fnPubNo = pdfAtts.map(a => extractPubNoFromFileName(a.name)).find(Boolean) || ''
        const results: PublicationAttachmentAnalysis[] = [
          {
            fileName: pdfAtts[0]?.name || '邮件正文',
            href: pdfAtts[0]?.href || '',
            pdfKind: 'unknown',
            meaningfulChars: topReplyText.length,
            detectMethod: 'rule',
            parsed: bodyParsed,
          },
        ]
        if (fnPubNo && fnPubNo !== bodyParsed.publicationNo) {
          results.push({
            fileName: pdfAtts.find(a => extractPubNoFromFileName(a.name) === fnPubNo)?.name || '附件文件名',
            href: '',
            pdfKind: 'unknown',
            meaningfulChars: 0,
            detectMethod: 'rule',
            parsed: {
              ...bodyParsed,
              publicationNo: fnPubNo,
              reason: `附件文件名含公开号 ${fnPubNo}`,
            },
          })
        }
        return mergeAttachmentPublicationResults(
          {
            mailid: mail.mailid,
            subject: mail.subject,
            sender: mail.sender,
            senderDomain: mail.senderDomain,
            sentAt: mail.sentAt,
            sentTimeText: formatSentTime(mail.sentAt, mail.sentTimeText),
            topReplyText,
          },
          results
        )
      }
      bodyCrossCheck = {
        fileName: '邮件正文',
        href: '',
        pdfKind: 'unknown',
        meaningfulChars: topReplyText.length,
        detectMethod: 'rule',
        parsed: {
          ...bodyParsed,
          reason: '邮件正文含公开号与公开日（与 PDF 交叉校验）',
        },
      }
    }
  }

  if (pdfAtts.length === 0) {
    return mergeAttachmentPublicationResults(
      {
        mailid: mail.mailid,
        subject: mail.subject,
        sender: mail.sender,
        senderDomain: mail.senderDomain,
        sentAt: mail.sentAt,
        sentTimeText: formatSentTime(mail.sentAt, mail.sentTimeText),
        topReplyText,
      },
      []
    )
  }

  // Fast-path 2: Inspect Priority-0 (Notice of Publication / NTC.PUB) PDF first.
  // If it returns complete high-confidence fields, skip downloading the large multi-page second PDF.
  const inspectOneAttachment = async (att: (typeof pdfAtts)[number]): Promise<PublicationAttachmentAnalysis> => {
    const fetched = await pools.pdfPool.run(
      () =>
        sendPublicationIntakeMessage<PublicationFetchAttachmentReply>(
          {
            action: 'fetch-exmail-attachment',
            tabId,
            href: att.href,
            fileName: att.name,
          },
          signal
        ),
      signal
    )

    if (!fetched.ok) {
      return {
        fileName: att.name,
        href: att.href,
        pdfKind: 'unknown',
        meaningfulChars: 0,
        detectMethod: 'rule',
        parsed: {
          isPublication: false,
          country: '',
          docKind: 'unknown',
          publicationNo: '',
          publicationDate: '',
          applicationNo: '',
          docketNo: '',
          title: '',
          confidence: 0,
          missingFields: ['publicationNo', 'publicationDate'],
          reason: fetched.error,
        },
        error: fetched.error,
      }
    }

    const bytes = base64ToUint8Array(fetched.base64)
    const inspect = await inspectPublicationPdfFirstPage(bytes, { forceRenderImage: forceVision })

    if (!forceVision && inspect.pdfKind === 'text') {
      const ruleParsed = parsePublicationFromText(inspect.page1Text, att.name)
      if (ruleParsed.isPublication && ruleParsed.missingFields.length === 0) {
        return {
          fileName: att.name,
          href: att.href,
          pdfKind: 'text',
          meaningfulChars: inspect.meaningfulChars,
          detectMethod: 'rule',
          parsed: ruleParsed,
          rawTextPreview: inspect.page1Text.slice(0, 600),
        }
      }

      if (!shouldInvokeTextLlmFallback(inspect.page1Text, att.name)) {
        return {
          fileName: att.name,
          href: att.href,
          pdfKind: 'text',
          meaningfulChars: inspect.meaningfulChars,
          detectMethod: 'rule',
          parsed: {
            ...ruleParsed,
            isPublication: false,
            docKind: 'not_publication',
            reason: '文字型 PDF 未含公布关键词，已跳过 AI 调用',
          },
          rawTextPreview: inspect.page1Text.slice(0, 400),
        }
      }

      llmCallCount.value += 1
      const llmRes = await pools.llmPool.run(
        () =>
          sendPublicationIntakeMessage<PublicationAnalyzeLlmReply>(
            {
              action: 'analyze-publication-with-llm',
              mode: 'text',
              fileName: att.name,
              emailSubject: mail.subject,
              emailSender: mail.sender,
              topReplyText,
              pdfPageText: inspect.page1Text,
            },
            signal
          ),
        signal
      )

      if (llmRes.ok) {
        const parsed: PublicationParseResult = {
          ...llmRes.result,
          missingFields: [
            ...(llmRes.result.publicationNo ? [] : ['publicationNo']),
            ...(llmRes.result.publicationDate ? [] : ['publicationDate']),
          ],
        }
        return {
          fileName: att.name,
          href: att.href,
          pdfKind: 'text',
          meaningfulChars: inspect.meaningfulChars,
          detectMethod: 'llm-text',
          parsed,
          model: llmRes.model,
          rawTextPreview: inspect.page1Text.slice(0, 600),
        }
      }

      return {
        fileName: att.name,
        href: att.href,
        pdfKind: 'text',
        meaningfulChars: inspect.meaningfulChars,
        detectMethod: 'rule',
        parsed: ruleParsed,
        error: llmRes.error,
        rawTextPreview: inspect.page1Text.slice(0, 600),
      }
    }

    if (inspect.blankRender) {
      return {
        fileName: att.name,
        href: att.href,
        pdfKind: inspect.pdfKind,
        meaningfulChars: inspect.meaningfulChars,
        detectMethod: 'llm-vision',
        parsed: {
          isPublication: false,
          country: '',
          docKind: 'unknown',
          publicationNo: '',
          publicationDate: '',
          applicationNo: '',
          docketNo: '',
          title: '',
          confidence: 0,
          missingFields: ['publicationNo', 'publicationDate'],
          reason: 'PDF 第 1 页渲染结果为空白，未发送视觉 AI',
        },
        error: 'PDF 第 1 页渲染结果为空白，图像解码失败',
      }
    }

    if (!inspect.imageDataUrl) {
      return {
        fileName: att.name,
        href: att.href,
        pdfKind: inspect.pdfKind,
        meaningfulChars: inspect.meaningfulChars,
        detectMethod: 'llm-vision',
        parsed: {
          isPublication: false,
          country: '',
          docKind: 'unknown',
          publicationNo: '',
          publicationDate: '',
          applicationNo: '',
          docketNo: '',
          title: '',
          confidence: 0,
          missingFields: ['publicationNo', 'publicationDate'],
          reason: '未能渲染 PDF 第 1 页图片',
        },
        error: '未能渲染 PDF 第 1 页图片',
      }
    }

    llmCallCount.value += 1
    const visionRes = await pools.llmPool.run(
      () =>
        sendPublicationIntakeMessage<PublicationAnalyzeLlmReply>(
          {
            action: 'analyze-publication-with-llm',
            mode: 'vision',
            fileName: att.name,
            emailSubject: mail.subject,
            emailSender: mail.sender,
            topReplyText,
            imageDataUrl: inspect.imageDataUrl,
          },
          signal
        ),
      signal
    )

    if (visionRes.ok) {
      const parsed: PublicationParseResult = {
        ...visionRes.result,
        missingFields: [
          ...(visionRes.result.publicationNo ? [] : ['publicationNo']),
          ...(visionRes.result.publicationDate ? [] : ['publicationDate']),
        ],
      }
      return {
        fileName: att.name,
        href: att.href,
        pdfKind: inspect.pdfKind,
        meaningfulChars: inspect.meaningfulChars,
        detectMethod: 'llm-vision',
        parsed,
        model: visionRes.model,
      }
    }

    if (visionRes.visionUnsupported) visionUnsupportedCount.value += 1
    return {
      fileName: att.name,
      href: att.href,
      pdfKind: inspect.pdfKind,
      meaningfulChars: inspect.meaningfulChars,
      detectMethod: 'llm-vision',
      parsed: {
        isPublication: false,
        country: '',
        docKind: 'unknown',
        publicationNo: '',
        publicationDate: '',
        applicationNo: '',
        docketNo: '',
        title: '',
        confidence: 0,
        missingFields: ['publicationNo', 'publicationDate'],
        reason: visionRes.error,
      },
      error: visionRes.error,
      visionUnsupported: visionRes.visionUnsupported,
    }
  }

  const results: PublicationAttachmentAnalysis[] = []
  const firstAtt = pdfAtts[0]
  try {
    const firstResult = await inspectOneAttachment(firstAtt)
    results.push(firstResult)

    const firstComplete =
      !forceVision &&
      firstResult.parsed.isPublication &&
      firstResult.parsed.missingFields.length === 0 &&
      firstResult.parsed.confidence >= 0.85

    if (firstComplete && pdfAtts.length > 1) {
      // Cross-check remaining PDFs via filename pubNo without downloading multi-MB files.
      let matchedFileName = ''
      for (const restAtt of pdfAtts.slice(1)) {
        const fnPubNo = extractPubNoFromFileName(restAtt.name)
        if (fnPubNo && fnPubNo !== firstResult.parsed.publicationNo) {
          results.push({
            fileName: restAtt.name,
            href: restAtt.href,
            pdfKind: 'unknown',
            meaningfulChars: 0,
            detectMethod: 'rule',
            parsed: {
              ...firstResult.parsed,
              publicationNo: fnPubNo,
              reason: `附件文件名含公开号 ${fnPubNo}`,
            },
          })
        } else if (fnPubNo && fnPubNo === firstResult.parsed.publicationNo) {
          matchedFileName = restAtt.name
        }
      }
      if (matchedFileName && results.length === 1) {
        firstResult.parsed = {
          ...firstResult.parsed,
          reason: `${firstResult.parsed.reason}；已与第二份附件文件名核对一致（免下载大文件）`,
        }
      }
      return mergeAttachmentPublicationResults(
        {
          mailid: mail.mailid,
          subject: mail.subject,
          sender: mail.sender,
          senderDomain: mail.senderDomain,
          sentAt: mail.sentAt,
          sentTimeText: formatSentTime(mail.sentAt, mail.sentTimeText),
          topReplyText,
        },
        bodyCrossCheck ? [...results, bodyCrossCheck] : results
      )
    }
  } catch (err) {
    if (!isAbortError(err)) {
      const msg = err instanceof Error ? err.message : 'PDF 解析失败'
      results.push({
        fileName: firstAtt.name,
        href: firstAtt.href,
        pdfKind: 'unknown',
        meaningfulChars: 0,
        detectMethod: 'rule',
        parsed: {
          isPublication: false,
          country: '',
          docKind: 'unknown',
          publicationNo: '',
          publicationDate: '',
          applicationNo: '',
          docketNo: '',
          title: '',
          confidence: 0,
          missingFields: ['publicationNo', 'publicationDate'],
          reason: msg,
        },
        error: msg,
      })
    }
  }

  const remaining = pdfAtts.slice(1)
  if (remaining.length > 0 && !signal.aborted) {
    const settled = await Promise.allSettled(remaining.map(att => inspectOneAttachment(att)))
    for (let i = 0; i < settled.length; i += 1) {
      const item = settled[i]
      if (item.status === 'fulfilled') {
        results.push(item.value)
      } else if (!isAbortError(item.reason)) {
        const msg = item.reason instanceof Error ? item.reason.message : 'PDF 解析失败'
        results.push({
          fileName: remaining[i].name,
          href: remaining[i].href,
          pdfKind: 'unknown',
          meaningfulChars: 0,
          detectMethod: 'rule',
          parsed: {
            isPublication: false,
            country: '',
            docKind: 'unknown',
            publicationNo: '',
            publicationDate: '',
            applicationNo: '',
            docketNo: '',
            title: '',
            confidence: 0,
            missingFields: ['publicationNo', 'publicationDate'],
            reason: msg,
          },
          error: msg,
        })
      }
    }
  }

  return mergeAttachmentPublicationResults(
    {
      mailid: mail.mailid,
      subject: mail.subject,
      sender: mail.sender,
      senderDomain: mail.senderDomain,
      sentAt: mail.sentAt,
      sentTimeText: formatSentTime(mail.sentAt, mail.sentTimeText),
      topReplyText,
    },
    bodyCrossCheck ? [...results, bodyCrossCheck] : results
  )
}

async function parseCurrentMail(): Promise<void> {
  if (!hasValidTab.value) {
    errorMessage.value = '请先打开并选择腾讯企业邮标签页。'
    return
  }
  const runId = ++activeRunId
  const abort = new AbortController()
  activeAbort = abort
  isRunning.value = true
  scanPhase.value = 'running'
  stageLabel.value = '单封解析'
  errorMessage.value = ''
  statusMessage.value = '正在读取当前打开的邮件…'
  progressCurrent.value = 0
  progressTotal.value = 1
  startClock()

  try {
    const res = await sendPublicationIntakeMessage<PublicationReadMailReply>(
      {
        action: 'read-current-mail',
        tabId: selectedTabId.value,
      },
      abort.signal
    )
    if (runId !== activeRunId || abort.signal.aborted) return
    if (!res.ok) {
      errorMessage.value = res.error
      scanPhase.value = 'error'
      return
    }
    const pools = { pdfPool: new PermitPool(4), llmPool: new PermitPool(3) }
    const row = await analyzeOneMail(selectedTabId.value, res.mail, pools, abort.signal, false)
    if (runId !== activeRunId || abort.signal.aborted) return
    upsertRow(row)
    expandedId.value = row.id
    progressCurrent.value = 1
    statusMessage.value = `解析完成：${row.primaryFileName || row.subject}（${reviewStatusLabel(row.reviewStatus)}）`
    scanPhase.value = 'done'
    scheduleSettledHide()
  } catch (err) {
    if (runId !== activeRunId) return
    if (isAbortError(err)) {
      scanPhase.value = 'stopped'
      statusMessage.value = '已停止当前解析。'
    } else {
      errorMessage.value = err instanceof Error ? err.message : '解析当前邮件失败。'
      scanPhase.value = 'error'
    }
  } finally {
    if (runId === activeRunId) {
      isRunning.value = false
      activeAbort = null
      stopClock()
    }
  }
}

import { executeWorkflowAction } from '../../workflow/runtime/execution-runtime'

async function runBatchScan(): Promise<void> {
  await executeWorkflowAction({
    workflowId: 'publicationIntake',
    completionMode: 'explicit',
    action: async exec => {
      const preExistingConfirmedIds = new Set(
        rows.value.filter(r => r.reviewStatus === 'confirmed').map(r => r.id)
      )
      const preExistingIds = new Set(rows.value.map(r => r.id))
      try {
        if (!hasValidTab.value) {
          errorMessage.value = '请先打开并选择腾讯企业邮标签页。'
          exec.block('missing_mail_tab')
          return
        }
        if (startDate.value && endDate.value && startDate.value > endDate.value) {
          errorMessage.value = '开始日期不能晚于截止日期。'
          exec.block('invalid_date_range')
          return
        }
        await runBatchScanInner()
        const newRows = rows.value.filter(r => !preExistingIds.has(r.id))
        const newConfirmedRows = rows.value.filter(
          r => r.reviewStatus === 'confirmed' && !preExistingConfirmedIds.has(r.id)
        )
        const newConfirmedCount = newConfirmedRows.length
        const newReviewCount = newRows.filter(
          r => r.reviewStatus === 'needs-review' || r.reviewStatus === 'conflict'
        ).length
        const newNonPubCount = newRows.filter(r => r.reviewStatus === 'not-publication').length
        const skippedCount = skippedByPreFilter.value + newNonPubCount
        if (progressCurrent.value > 0) exec.recordResult({ outcome: 'detected', count: progressCurrent.value })
        // CR-07: Emit per-item verified facts with stable business identifier when available
        // so cross-device / cross-month deduplication works on individual publications.
        for (const row of newConfirmedRows) {
          const primaryNo = (row.publicationNo || row.applicationNo || row.docketNo || '').trim().toUpperCase()
          const stableId = primaryNo ? [row.country.trim().toUpperCase() || 'XX', primaryNo].join('|') : undefined
          const rawDate = (row.publicationDate || '').trim()
          const businessPeriod = /^\d{4}-(?:0[1-9]|1[0-2])/.test(rawDate) ? rawDate.slice(0, 7) : 'all'
          exec.recordResult(
            {
              resultStatus: 'confirmed',
              count: 1,
              ...(stableId ? { businessItemId: stableId } : {}),
            },
            { businessPeriod, operationSemantic: 'verified_publication' }
          )
        }
        if (newReviewCount > 0) exec.recordResult({ resultStatus: 'needs-review', count: newReviewCount })
        if (skippedCount > 0) exec.recordResult({ resultStatus: 'not-publication', count: skippedCount })
        if (scanPhase.value === 'stopped') {
          exec.cancel('user_stopped')
        } else if (errorMessage.value) {
          exec.complete({
            status: newConfirmedCount > 0 ? 'partial_success' : 'failed',
            error: new Error(errorMessage.value),
          })
        } else {
          exec.complete({
            status: newReviewCount > 0 && newConfirmedCount > 0 ? 'partial_success' : 'success',
          })
        }
      } catch (error) {
        if (isAbortError(error)) {
          exec.cancel('user_stopped')
        } else {
          exec.fail(error)
        }
        throw error
      }
    },
  })
}

async function runBatchScanInner(): Promise<void> {
  if (!hasValidTab.value) {
    errorMessage.value = '请先打开并选择腾讯企业邮标签页。'
    return
  }
  if (startDate.value && endDate.value && startDate.value > endDate.value) {
    errorMessage.value = '开始日期不能晚于截止日期。'
    return
  }
  const runId = ++activeRunId
  const abort = new AbortController()
  activeAbort = abort
  isRunning.value = true
  scanPhase.value = 'list'
  stageLabel.value = '扫描列表'
  errorMessage.value = ''
  statusMessage.value = '正在扫描企业邮列表…'
  progressCurrent.value = 0
  progressTotal.value = 0
  skippedByPreFilter.value = 0
  llmCallCount.value = 0
  visionUnsupportedCount.value = 0
  startClock()

  const excludeDomains = excludeDomainsText.value
    .split(/[,，\s]+/)
    .map(d => d.trim().toLowerCase())
    .filter(Boolean)
  const senderDomains =
    scanMode.value !== 'all'
      ? targetDomainsText.value
          .split(/[,，\s]+/)
          .map(d => d.trim().toLowerCase())
          .filter(Boolean)
      : []

  try {
    const listRes = await sendPublicationIntakeMessage<PublicationScanListReply>(
      {
        action: 'scan-exmail-list',
        tabId: selectedTabId.value,
        folderId: folderId.value,
        daysBack: 0,
        startDate: startDate.value,
        endDate: endDate.value,
        keyword: keyword.value.trim(),
        maxPages: 30,
        excludeDomains,
        senderDomains,
      },
      abort.signal
    )
    if (runId !== activeRunId || abort.signal.aborted) return
    if (!listRes.ok) {
      errorMessage.value = listRes.error
      scanPhase.value = 'error'
      return
    }

    const keptRows = listRes.rows.filter(row => {
      const verdict = preFilterExmailListRow(row, excludeDomains)
      if (!verdict.keep) {
        skippedByPreFilter.value += 1
        return false
      }
      return true
    })

    const candidates = keptRows.slice(0, INTERNAL_MAX_INSPECT_COUNT)
    progressTotal.value = candidates.length
    scanPhase.value = 'running'
    stageLabel.value = '并发解析中'
    statusMessage.value = `列表扫描 ${listRes.totalScanned} 封，主题预筛跳过 ${skippedByPreFilter.value} 封，并发检测 ${candidates.length} 封…`

    if (candidates.length === 0) {
      scanPhase.value = 'done'
      statusMessage.value = `扫描完成：列表共 ${listRes.totalScanned} 封，预筛跳过 ${skippedByPreFilter.value} 封，无可检候选。`
      scheduleSettledHide()
      return
    }

    const mailPool = new PermitPool(8)
    const pdfPool = new PermitPool(4)
    const llmPool = new PermitPool(4)
    let hitCount = 0

    await Promise.allSettled(
      candidates.map(async item => {
        try {
          const detailRes = await mailPool.run(
            () =>
              sendPublicationIntakeMessage<PublicationReadMailReply>(
                {
                  action: 'read-exmail-detail',
                  tabId: selectedTabId.value,
                  mailid: item.mailid,
                },
                abort.signal
              ),
            abort.signal
          )
          if (!detailRes.ok) return

          const mail = detailRes.mail
          if (item.sentAt > 0) mail.sentAt = item.sentAt
          if (!mail.sender && item.sender) mail.sender = item.sender
          if (!mail.senderDomain && item.senderDomain) mail.senderDomain = item.senderDomain

          const topReply = extractTopReplyText(mail.bodyText)
          const gate = classifyEmailBeforePdfDownload({
            subject: mail.subject,
            sender: mail.sender,
            topReplyText: topReply,
            attachmentNames: mail.attachments.map(a => a.name),
            excludeDomains,
          })
          if (!gate.shouldInspectPdf) {
            skippedByPreFilter.value += 1
            return
          }

          const analyzed = await analyzeOneMail(
            selectedTabId.value,
            mail,
            { pdfPool, llmPool },
            abort.signal,
            false
          )
          upsertRow(analyzed)
          if (analyzed.reviewStatus !== 'not-publication') hitCount += 1
        } catch (err) {
          if (!isAbortError(err)) {
            console.warn('[publicationIntake] candidate failed:', err)
          }
        } finally {
          progressCurrent.value += 1
          statusMessage.value = `并发检测 ${progressCurrent.value}/${candidates.length} · 命中 ${hitCount} 条 · 跳过 ${skippedByPreFilter.value} 封 · AI ${llmCallCount.value} 次`
        }
      })
    )

    if (runId !== activeRunId) return
    if (abort.signal.aborted) {
      scanPhase.value = 'stopped'
      statusMessage.value = `已停止（已完成 ${progressCurrent.value}/${candidates.length} 封，命中 ${hitCount} 条，跳过 ${skippedByPreFilter.value} 封，用时 ${formattedElapsed.value}）`
    } else {
      scanPhase.value = 'done'
      statusMessage.value = `批量扫描完成：检测 ${candidates.length} 封（预筛跳过 ${skippedByPreFilter.value} 封），命中公布 ${hitCount} 条，AI 调用 ${llmCallCount.value} 次，用时 ${formattedElapsed.value}。`
      if (hitCount > 0) {
        activeFilter.value = 'publication'
      }
      scheduleSettledHide()
    }
  } catch (err) {
    if (runId !== activeRunId) return
    if (isAbortError(err)) {
      scanPhase.value = 'stopped'
      statusMessage.value = '已手动停止扫描。'
    } else {
      errorMessage.value = err instanceof Error ? err.message : '批量扫描失败。'
      scanPhase.value = 'error'
    }
  } finally {
    if (runId === activeRunId) {
      isRunning.value = false
      activeAbort = null
      stopClock()
    }
  }
}

async function reanalyzeWithVision(row: PublicationIntakeRow): Promise<void> {
  if (!hasValidTab.value) {
    errorMessage.value = '请先选择腾讯企业邮标签页。'
    return
  }
  const runId = ++activeRunId
  const abort = new AbortController()
  activeAbort = abort
  isRunning.value = true
  scanPhase.value = 'running'
  stageLabel.value = '视觉AI重扫'
  errorMessage.value = ''
  progressCurrent.value = 0
  progressTotal.value = 1
  statusMessage.value = `正在使用视觉 AI 重新识别：${row.subject.slice(0, 36)}…`
  startClock()
  try {
    const detailRes = await sendPublicationIntakeMessage<PublicationReadMailReply>(
      {
        action: 'read-exmail-detail',
        tabId: selectedTabId.value,
        mailid: row.mailid,
      },
      abort.signal
    )
    if (runId !== activeRunId || abort.signal.aborted) return
    if (!detailRes.ok) {
      errorMessage.value = detailRes.error
      scanPhase.value = 'error'
      return
    }
    if (row.sentAt > 0) detailRes.mail.sentAt = row.sentAt
    if (!detailRes.mail.sender && row.sender) detailRes.mail.sender = row.sender
    if (!detailRes.mail.senderDomain && row.senderDomain) detailRes.mail.senderDomain = row.senderDomain
    if (!detailRes.mail.sentTimeText && row.sentTimeText) detailRes.mail.sentTimeText = row.sentTimeText
    const pools = { pdfPool: new PermitPool(4), llmPool: new PermitPool(3) }
    const updated = await analyzeOneMail(selectedTabId.value, detailRes.mail, pools, abort.signal, true)
    if (runId !== activeRunId || abort.signal.aborted) return
    upsertRow(updated)
    progressCurrent.value = 1
    statusMessage.value = `视觉 AI 重扫完成：${reviewStatusLabel(updated.reviewStatus)}`
    scanPhase.value = 'done'
    scheduleSettledHide()
  } catch (err) {
    if (runId !== activeRunId) return
    if (isAbortError(err)) {
      scanPhase.value = 'stopped'
      statusMessage.value = '已停止重扫。'
    } else {
      errorMessage.value = err instanceof Error ? err.message : '视觉 AI 重扫失败。'
      scanPhase.value = 'error'
    }
  } finally {
    if (runId === activeRunId) {
      isRunning.value = false
      activeAbort = null
      stopClock()
    }
  }
}

function stopScan(): void {
  activeRunId += 1
  const currentAbort = activeAbort
  activeAbort = null
  currentAbort?.abort()
  isRunning.value = false
  stopClock()
  if (scanPhase.value === 'list' || scanPhase.value === 'running') {
    scanPhase.value = 'stopped'
    statusMessage.value = '已手动停止扫描。'
  }
  if (hasValidTab.value) {
    void sendPublicationIntakeMessage({
      action: 'cancel-scan',
      tabId: selectedTabId.value,
    }).catch(() => {})
  }
}

function markManualEdit(row: PublicationIntakeRow): void {
  row.detectMethod = 'manual'
  if (row.publicationNo.trim() && row.publicationDate.trim()) {
    row.reviewStatus = 'confirmed'
  }
}

function exportCsv(): void {
  const csv = buildPublicationCsv(filteredRows.value)
  downloadNamedBlob(new Blob([csv], { type: 'text/csv;charset=utf-8;' }), `收文公布_${new Date().toISOString().slice(0, 10)}.csv`)
}

function exportJson(): void {
  const json = JSON.stringify(filteredRows.value, null, 2)
  downloadNamedBlob(new Blob([json], { type: 'application/json;charset=utf-8;' }), `收文公布_${new Date().toISOString().slice(0, 10)}.json`)
}

async function copyTsv(): Promise<void> {
  const tsv = buildPublicationTsv(filteredRows.value)
  await navigator.clipboard.writeText(tsv)
  copySuccess.value = true
  setTimeout(() => {
    copySuccess.value = false
  }, 1800)
}

function toggleExpand(id: string): void {
  expandedId.value = expandedId.value === id ? null : id
}

function clearRows(): void {
  rows.value = []
  expandedId.value = null
  skippedByPreFilter.value = 0
  llmCallCount.value = 0
  visionUnsupportedCount.value = 0
  statusMessage.value = ''
  errorMessage.value = ''
  activeFilter.value = 'all'
}

onMounted(() => {
  void refreshTabs()
})

onBeforeUnmount(() => {
  activeAbort?.abort()
  stopClock()
  if (settledTimer) clearTimeout(settledTimer)
})
</script>

<template>
  <div class="pub-intake-page">
    <div v-if="!props.embedded" class="page-header">
      <button type="button" class="pub-btn-soft" @click="emit('back')">← 返回</button>
      <h2>收文公布（国际部）</h2>
    </div>

    <!-- Top connection & concurrent scan controls -->
    <section class="card pub-card">
      <div class="connection-row">
        <div class="field-group field-grow">
          <span class="field-caption">企业邮标签页</span>
          <ThemeSelect
            v-model="selectedTabId"
            :options="tabOptions"
            :disabled="isRunning || loadingTabs"
            aria-label="企业邮标签页"
          />
        </div>
        <button type="button" class="pub-btn-soft" :disabled="loadingTabs || isRunning" @click="refreshTabs">
          {{ loadingTabs ? '检测中…' : '刷新标签页' }}
        </button>
        <button
          type="button"
          class="pub-btn-outline"
          :disabled="isRunning || !hasValidTab"
          @click="parseCurrentMail"
        >
          解析当前打开邮件
        </button>
      </div>

      <div class="scan-grid">
        <div class="field-group">
          <span class="field-caption">扫描模式</span>
          <ThemeSelect v-model="scanMode" :options="scanModeOptions" :disabled="isRunning" aria-label="扫描模式" />
        </div>
        <label v-if="scanMode !== 'all'" class="field-group">
          <span class="field-caption">目标外所域名</span>
          <input v-model="targetDomainsText" type="text" class="pub-input" placeholder="westbridgeip.com, fidelilaw.com, ipfirm.com" :disabled="isRunning" />
        </label>
        <div v-else class="field-group">
          <span class="field-caption">扫描范围</span>
          <ThemeSelect v-model="folderId" :options="folderOptions" :disabled="isRunning" aria-label="扫描范围" />
        </div>
        <div class="field-group">
          <span class="field-caption">开始日期</span>
          <WDatePicker v-model="startDate" :max="endDate" :disabled="isRunning" placeholder="开始日期" />
        </div>
        <div class="field-group">
          <span class="field-caption">截止日期</span>
          <WDatePicker v-model="endDate" :min="startDate" :disabled="isRunning" placeholder="截止日期" />
        </div>
        <label class="field-group">
          <span class="field-caption">关键词（可选）</span>
          <input v-model="keyword" type="text" class="pub-input" placeholder="留空则按附件粗筛" :disabled="isRunning" />
        </label>
        <div class="scan-actions">
          <button
            v-if="!isRunning"
            type="button"
            class="pub-btn-primary"
            :disabled="!hasValidTab"
            @click="runBatchScan"
          >
            开始并发扫描
          </button>
          <button v-else type="button" class="pub-btn-danger" @click="stopScan">
            停止扫描
          </button>
        </div>
      </div>

      <p class="pub-hint">
        并发管线：邮件详情 8 路 · PDF 下载/渲染 4 路 · 视觉 AI（mimo-v2.6-pro）4 路；正文直出公开号/公开日与申请号（如含申请号）免下载 PDF，缺申请号时自动回退读 PDF 第 1 页补齐并与正文交叉校验，双附件优先读小体积通知书并跳过大体积第二份。
      </p>

      <p v-if="errorMessage" class="pub-alert is-error">{{ errorMessage }}</p>
      <p v-else-if="statusMessage" class="pub-alert is-info">
        {{ statusMessage }}
        <span v-if="visionUnsupportedCount > 0">（有 {{ visionUnsupportedCount }} 份图片型 PDF 调用内置视觉模型 mimo-v2.6-pro 失败，请检查本地 .env 中的 VITE_VISION_DEFAULT_KEY）</span>
      </p>
    </section>

    <!-- Summary & export bar -->
    <section class="card pub-card pub-toolbar">
      <div class="filter-tabs">
        <button type="button" :class="{ active: activeFilter === 'all' }" @click="activeFilter = 'all'">
          全部 ({{ stats.total }})
        </button>
        <button type="button" :class="{ active: activeFilter === 'publication' }" @click="activeFilter = 'publication'">
          公布业务 ({{ stats.pubTotal }})
        </button>
        <button type="button" :class="{ active: activeFilter === 'needs-review' }" @click="activeFilter = 'needs-review'">
          需复核/冲突 ({{ stats.review }})
        </button>
        <button type="button" :class="{ active: activeFilter === 'not-publication' }" @click="activeFilter = 'not-publication'">
          非公布 ({{ stats.nonPub }})
        </button>
      </div>

      <div class="export-actions">
        <button type="button" class="pub-btn-soft" :disabled="filteredRows.length === 0" @click="copyTsv">
          {{ copySuccess ? '已复制 ✓' : '复制表格 (TSV)' }}
        </button>
        <button type="button" class="pub-btn-soft" :disabled="filteredRows.length === 0" @click="exportCsv">
          导出 CSV
        </button>
        <button type="button" class="pub-btn-soft" :disabled="filteredRows.length === 0" @click="exportJson">
          导出 JSON
        </button>
        <button type="button" class="pub-btn-ghost" :disabled="rows.length === 0 || isRunning" @click="clearRows">
          清空
        </button>
      </div>
    </section>

    <!-- Results table -->
    <section class="card pub-card pub-table-card">
      <div v-if="filteredRows.length === 0" class="empty-state">
        {{
          activeFilter === 'publication' && stats.total > 0
            ? '当前扫描结果中暂未命中公布业务，可切换到「全部」或扩大时间窗口重试。'
            : '暂无记录。请在企微中打开一封邮件后点击「解析当前打开邮件」，或点击「开始并发扫描」。'
        }}
      </div>
      <div v-else class="table-scroll">
        <table class="grid pub-table">
          <thead>
            <tr>
              <th>邮件时间</th>
              <th>外所 / 主题</th>
              <th>国家 / 文书</th>
              <th>公开号（可修订）</th>
              <th>公开日（可修订）</th>
              <th>申请号 / 案号</th>
              <th>PDF / 方式</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="row in filteredRows" :key="row.id">
              <tr>
                <td class="cell-nowrap">{{ row.sentTimeText || '—' }}</td>
                <td class="cell-subject">
                  <div class="domain-tag">{{ row.senderDomain || row.sender || '未知发件人' }}</div>
                  <div class="subject-text" :title="row.subject">{{ row.subject }}</div>
                </td>
                <td class="cell-nowrap">
                  <span v-if="row.country" class="country-pill">{{ row.country }}</span>
                  <span>{{ docKindLabel(row.docKind) }}</span>
                </td>
                <td>
                  <input
                    v-model="row.publicationNo"
                    type="text"
                    class="inline-edit"
                    placeholder="如 US-2025-0296743-A1"
                    @change="markManualEdit(row)"
                  />
                </td>
                <td>
                  <WDatePicker
                    v-model="row.publicationDate"
                    class="inline-date-picker"
                    placeholder="YYYY-MM-DD"
                    @update:model-value="markManualEdit(row)"
                  />
                </td>
                <td class="cell-nowrap">
                  <div>{{ row.applicationNo || '—' }}</div>
                  <div class="sub-muted">{{ row.docketNo || '—' }}</div>
                </td>
                <td class="cell-nowrap">
                  <div>{{ row.pdfKind === 'text' ? '文字型' : row.pdfKind === 'image' ? '图片型' : '未知' }}</div>
                  <div class="sub-muted">
                    {{
                      row.detectMethod === 'rule'
                        ? '规则'
                        : row.detectMethod === 'llm-text'
                          ? 'AI文本'
                          : row.detectMethod === 'llm-vision'
                            ? '视觉AI'
                            : '人工'
                    }}
                  </div>
                </td>
                <td class="cell-nowrap">
                  <span class="status-badge" :class="statusBadgeClass(row.reviewStatus)">
                    {{ reviewStatusLabel(row.reviewStatus) }}
                  </span>
                  <div v-if="row.reviewNote" class="sub-note" :title="row.reviewNote">
                    {{ row.reviewNote }}
                  </div>
                </td>
                <td class="cell-nowrap action-cell">
                  <button
                    type="button"
                    class="pub-btn-mini"
                    :disabled="isRunning || !hasValidTab"
                    @click="reanalyzeWithVision(row)"
                  >
                    视觉AI重扫
                  </button>
                  <button type="button" class="pub-btn-mini" @click="toggleExpand(row.id)">
                    {{ expandedId === row.id ? '收起' : '同步/详情' }}
                  </button>
                </td>
              </tr>
              <tr v-if="expandedId === row.id" class="detail-row">
                <td colspan="9">
                  <div class="detail-grid">
                    <div>
                      <strong>专利名称：</strong>{{ row.title || '—' }}
                    </div>
                    <div>
                      <strong>最新回复摘要：</strong>
                      <pre class="detail-pre">{{ row.topReplyText.slice(0, 500) || '—' }}</pre>
                    </div>
                    <div>
                      <strong>附件解析明细（{{ row.attachments.length }} 个 PDF）：</strong>
                      <ul class="att-list">
                        <li v-for="att in row.attachments" :key="att.fileName + att.href">
                          <span class="att-name">{{ att.fileName }}</span>
                          — {{ att.pdfKind === 'text' ? '文字型' : att.pdfKind === 'image' ? '图片型' : '未知' }}
                          ({{ att.meaningfulChars }} 字符) · {{ docKindLabel(att.parsed.docKind) }}
                          <span v-if="att.parsed.publicationNo"> · {{ att.parsed.publicationNo }}</span>
                          <span v-if="att.parsed.publicationDate"> · {{ att.parsed.publicationDate }}</span>
                          <span v-if="att.model" class="sub-muted"> [{{ att.model }}]</span>
                          <div v-if="att.parsed.reason" class="sub-muted">{{ att.parsed.reason }}</div>
                          <div v-if="att.error" class="att-err">{{ att.error }}</div>
                        </li>
                      </ul>
                    </div>
                  </div>
                  <PublicationSyncPanel
                    v-if="row.reviewStatus !== 'not-publication'"
                    :row="row"
                    :exmail-tab-id="selectedTabId"
                    default-system-mode="sme"
                  />
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<style scoped>
.pub-intake-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 2px 0 24px;
  color: var(--text, #243056);
}

.page-header {
  display: flex;
  align-items: center;
  gap: 12px;
}

.pub-card {
  background: var(--card, #fff);
  border: 1px solid #f4e4ec;
  border-radius: 16px;
  padding: 14px 16px;
  box-shadow: 0 6px 18px #f6d7e526;
}

.connection-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
  margin-bottom: 12px;
}

.field-grow {
  flex: 1 1 320px;
  min-width: 0;
}

.scan-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 10px;
  align-items: flex-end;
}

.field-group {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.field-caption {
  font-size: 12px;
  font-weight: 600;
  color: #5b6782;
}

.pub-input {
  height: 36px;
  border: 1px solid #eadff0;
  border-radius: 10px;
  padding: 0 11px;
  font-size: 13px;
  background: #fff;
  color: var(--text, #243056);
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.pub-input:hover:not(:disabled) {
  border-color: #e2c5d8;
}

.pub-input:focus {
  border-color: #ff7aaa;
  box-shadow: 0 0 0 3px #ff4f931f;
}

.scan-actions {
  display: flex;
  align-items: flex-end;
}

.pub-btn-primary,
.pub-btn-outline,
.pub-btn-soft,
.pub-btn-danger,
.pub-btn-ghost,
.pub-btn-mini {
  border-radius: 10px;
  font-size: 13px;
  font-weight: 600;
  transition: filter 0.15s ease, background 0.15s ease, border-color 0.15s ease;
}

.pub-btn-primary,
.pub-btn-outline,
.pub-btn-soft,
.pub-btn-danger,
.pub-btn-ghost {
  height: 36px;
  padding: 0 16px;
  white-space: nowrap;
}

.pub-btn-primary {
  border: 0;
  background: linear-gradient(180deg, #ff78ae, #ff4f93);
  color: #fff;
  box-shadow: 0 4px 12px #ff4f9333;
}

.pub-btn-primary:hover:not(:disabled) {
  filter: brightness(1.04);
}

.pub-btn-outline {
  border: 1px solid #f3c4d9;
  background: #fff;
  color: #c44b7e;
}

.pub-btn-outline:hover:not(:disabled) {
  background: #fff4f8;
  border-color: #f0a8c8;
}

.pub-btn-soft {
  border: 1px solid #eadff0;
  background: #fdf9fb;
  color: #4d5975;
}

.pub-btn-soft:hover:not(:disabled) {
  background: #fff0f6;
  border-color: #f3c4d9;
  color: #c44b7e;
}

.pub-btn-danger {
  border: 1px solid #f6bcca;
  background: #fff0f4;
  color: #c4234e;
}

.pub-btn-danger:hover:not(:disabled) {
  background: #ffe3ea;
}

.pub-btn-ghost {
  border: 1px solid transparent;
  background: transparent;
  color: var(--sub, #8d97b0);
}

.pub-btn-ghost:hover:not(:disabled) {
  color: #c44b7e;
}

.pub-btn-mini {
  padding: 4px 10px;
  font-size: 12px;
  border: 1px solid #f0cde0;
  background: #fff;
  color: #c44b7e;
  border-radius: 999px;
  margin-right: 4px;
}

.pub-btn-mini:hover:not(:disabled) {
  background: #fff0f6;
  border-color: #f3a6c7;
}

button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
  box-shadow: none;
}

.pub-hint {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--sub, #8d97b0);
}

.pub-alert {
  margin: 10px 0 0;
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 12.5px;
  line-height: 1.5;
}

.pub-alert.is-error {
  background: #fff4f4;
  border: 1px solid #f7d0d0;
  color: #b53a3a;
}

.pub-alert.is-info {
  background: #fff7fb;
  border: 1px solid #f6c5d8;
  color: #7a3e86;
}

.pub-toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
}

.filter-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.filter-tabs button {
  border: 1px solid #eadff0;
  background: #fdf9fb;
  color: #5b6782;
  border-radius: 999px;
  padding: 5px 12px;
  font-size: 12px;
  font-weight: 600;
}

.filter-tabs button:hover {
  border-color: #f3c4d9;
  color: #c44b7e;
}

.filter-tabs button.active {
  background: #ffe4ef;
  border-color: #f6b3cf;
  color: #b82964;
}

.export-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.pub-table-card {
  padding: 0;
  overflow: hidden;
}

.empty-state {
  padding: 36px 20px;
  text-align: center;
  color: var(--sub, #8d97b0);
  font-size: 13px;
}

.table-scroll {
  overflow-x: auto;
}

.pub-table {
  font-size: 12.5px;
}

.pub-table th,
.pub-table td {
  padding: 10px 10px;
  height: auto;
  vertical-align: top;
}

.pub-table th {
  background: #fff7fb;
  color: #c13c78;
  border-bottom: 1px solid #f4e4ec;
  white-space: nowrap;
}

.pub-table td {
  border-top: 1px solid #f6ebf0;
  white-space: normal;
}

.cell-nowrap {
  white-space: nowrap !important;
}

.cell-subject {
  max-width: 280px;
  min-width: 200px;
}

.domain-tag {
  font-size: 11px;
  color: #c44b7e;
  font-weight: 700;
}

.subject-text {
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  line-height: 1.45;
  color: var(--text, #243056);
}

.country-pill {
  display: inline-block;
  margin-right: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  background: #f4f1fc;
  color: #6a5fd0;
  border: 1px solid #dcd6f5;
  font-weight: 700;
  font-size: 11px;
}

.inline-edit {
  width: 164px;
  height: 30px;
  padding: 0 8px;
  border: 1px solid #eadff0;
  border-radius: 8px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.inline-edit:focus {
  border-color: #ff7aaa;
  box-shadow: 0 0 0 3px #ff4f931f;
}

.inline-date {
  width: 108px;
}

.inline-date-picker {
  width: 140px;
}

.inline-date-picker :deep(input),
.inline-date-picker :deep(.w-date-trigger) {
  height: 30px;
  font-size: 12px;
}

.sub-muted {
  font-size: 11px;
  color: var(--sub, #8d97b0);
  margin-top: 2px;
}

.sub-note {
  font-size: 11px;
  color: #7e7388;
  max-width: 170px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-top: 3px;
}

.status-badge {
  display: inline-block;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
}

.badge-confirmed {
  background: #edfaf3;
  border: 1px solid #bcebd3;
  color: #157a45;
}

.badge-conflict {
  background: #fff0f4;
  border: 1px solid #f6bcca;
  color: #c4234e;
}

.badge-review {
  background: #fff7e6;
  border: 1px solid #f3d49b;
  color: #9a6700;
}

.badge-muted {
  background: #f8f5fa;
  border: 1px solid #efe7f3;
  color: #7e7388;
}

.detail-row td {
  background: #fdf9fb;
}

.detail-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 6px;
}

.detail-pre {
  margin: 4px 0 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  color: #4d5975;
  background: #fff;
  border: 1px solid #f0dfe8;
  border-radius: 10px;
  padding: 8px 10px;
}

.att-list {
  margin: 4px 0 0;
  padding-left: 18px;
}

.att-name {
  font-weight: 700;
  color: var(--text, #243056);
}

.att-err {
  color: #b53a3a;
  font-size: 11.5px;
  margin-top: 2px;
}
</style>
