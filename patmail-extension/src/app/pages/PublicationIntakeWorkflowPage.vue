<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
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
import {
  buildPublicationCsv,
  buildPublicationTsv,
  docKindLabel,
  extractTopReplyText,
  mergeAttachmentPublicationResults,
  parsePublicationFromText,
  reviewStatusLabel,
  scorePublicationEmailCandidate,
  type PublicationAttachmentAnalysis,
  type PublicationIntakeRow,
  type PublicationParseResult,
  type PublicationReviewStatus,
} from '../../workflow/publication-intake'
import { base64ToUint8Array, inspectPublicationPdfFirstPage } from '../../workflow/publication-intake-pdf'
import { createWorkflowBridge } from '../services/full-page-bridge'

const props = defineProps<{ embedded?: boolean; isActive?: boolean }>()
const emit = defineEmits<{ (e: 'back'): void }>()

// Keep bridge registration aligned with workflow WAL architecture policy.
const _bridge = createWorkflowBridge('publication-intake')
void _bridge

const tabs = ref<PublicationExmailTab[]>([])
const selectedTabId = ref<number | null>(null)
const loadingTabs = ref(false)

const folderId = ref('1')
const daysBack = ref(14)
const keyword = ref('')
const maxInspectCount = ref(30)
const excludeDomainsText = ref('centips.com')

const isRunning = ref(false)
const stopRequested = ref(false)
const statusMessage = ref('')
const errorMessage = ref('')
const progressText = ref('')
const progressCurrent = ref(0)
const progressTotal = ref(0)

const rows = ref<PublicationIntakeRow[]>([])
const activeFilter = ref<'all' | 'publication' | 'needs-review' | 'not-publication'>('all')
const expandedId = ref<string | null>(null)
const copySuccess = ref(false)

const filteredRows = computed(() => {
  if (activeFilter.value === 'all') return rows.value
  if (activeFilter.value === 'publication') {
    return rows.value.filter(r => r.reviewStatus !== 'not-publication')
  }
  if (activeFilter.value === 'needs-review') {
    return rows.value.filter(r => r.reviewStatus === 'needs-review' || r.reviewStatus === 'conflict')
  }
  return rows.value.filter(r => r.reviewStatus === 'not-publication')
})

const stats = computed(() => {
  const total = rows.value.length
  const confirmed = rows.value.filter(r => r.reviewStatus === 'confirmed').length
  const review = rows.value.filter(r => r.reviewStatus === 'needs-review' || r.reviewStatus === 'conflict').length
  const nonPub = rows.value.filter(r => r.reviewStatus === 'not-publication').length
  return { total, confirmed, review, nonPub }
})

const progressPercent = computed(() => {
  if (progressTotal.value <= 0) return 0
  return Math.min(100, Math.round((progressCurrent.value / progressTotal.value) * 100))
})

function upsertRow(next: PublicationIntakeRow): void {
  const idx = rows.value.findIndex(r => r.mailid === next.mailid)
  if (idx >= 0) {
    rows.value[idx] = next
  } else {
    rows.value.unshift(next)
  }
}

function formatSentTime(sentAt: number, fallbackText: string): string {
  if (fallbackText && fallbackText.length <= 40) return fallbackText
  if (sentAt > 0) {
    const d = new Date(sentAt)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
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
      selectedTabId.value = null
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
  forceVision = false
): Promise<PublicationIntakeRow> {
  const topReplyText = extractTopReplyText(mail.bodyText)
  const pdfAtts = mail.attachments.filter(a => a.isPdf)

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

  const results: PublicationAttachmentAnalysis[] = []

  for (const att of pdfAtts) {
    if (stopRequested.value) break

    progressText.value = `读取附件：${att.name}`
    const fetched = await sendPublicationIntakeMessage<PublicationFetchAttachmentReply>({
      action: 'fetch-exmail-attachment',
      tabId,
      href: att.href,
      fileName: att.name,
    })

    if (!fetched.ok) {
      results.push({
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
      })
      continue
    }

    try {
      const bytes = base64ToUint8Array(fetched.base64)
      const inspect = await inspectPublicationPdfFirstPage(bytes, { forceRenderImage: forceVision })

      if (!forceVision && inspect.pdfKind === 'text') {
        const ruleParsed = parsePublicationFromText(inspect.page1Text, att.name)
        if (ruleParsed.isPublication && ruleParsed.missingFields.length === 0) {
          results.push({
            fileName: att.name,
            href: att.href,
            pdfKind: 'text',
            meaningfulChars: inspect.meaningfulChars,
            detectMethod: 'rule',
            parsed: ruleParsed,
            rawTextPreview: inspect.page1Text.slice(0, 600),
          })
          continue
        }

        // Fall back to AI text extraction when rule didn't fully match
        progressText.value = `AI 文本分析：${att.name}`
        const llmRes = await sendPublicationIntakeMessage<PublicationAnalyzeLlmReply>({
          action: 'analyze-publication-with-llm',
          mode: 'text',
          fileName: att.name,
          emailSubject: mail.subject,
          emailSender: mail.sender,
          topReplyText,
          pdfPageText: inspect.page1Text,
        })

        if (llmRes.ok) {
          const parsed: PublicationParseResult = {
            ...llmRes.result,
            missingFields: [
              ...(llmRes.result.publicationNo ? [] : ['publicationNo']),
              ...(llmRes.result.publicationDate ? [] : ['publicationDate']),
            ],
          }
          results.push({
            fileName: att.name,
            href: att.href,
            pdfKind: 'text',
            meaningfulChars: inspect.meaningfulChars,
            detectMethod: 'llm-text',
            parsed,
            model: llmRes.model,
            rawTextPreview: inspect.page1Text.slice(0, 600),
          })
        } else {
          results.push({
            fileName: att.name,
            href: att.href,
            pdfKind: 'text',
            meaningfulChars: inspect.meaningfulChars,
            detectMethod: 'rule',
            parsed: ruleParsed,
            error: llmRes.error,
            rawTextPreview: inspect.page1Text.slice(0, 600),
          })
        }
        continue
      }

      // Image-based PDF or forced Vision re-analysis
      if (!inspect.imageDataUrl) {
        results.push({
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
        })
        continue
      }

      progressText.value = `视觉 AI 识别：${att.name}`
      const visionRes = await sendPublicationIntakeMessage<PublicationAnalyzeLlmReply>({
        action: 'analyze-publication-with-llm',
        mode: 'vision',
        fileName: att.name,
        emailSubject: mail.subject,
        emailSender: mail.sender,
        topReplyText,
        imageDataUrl: inspect.imageDataUrl,
      })

      if (visionRes.ok) {
        const parsed: PublicationParseResult = {
          ...visionRes.result,
          missingFields: [
            ...(visionRes.result.publicationNo ? [] : ['publicationNo']),
            ...(visionRes.result.publicationDate ? [] : ['publicationDate']),
          ],
        }
        results.push({
          fileName: att.name,
          href: att.href,
          pdfKind: inspect.pdfKind,
          meaningfulChars: inspect.meaningfulChars,
          detectMethod: 'llm-vision',
          parsed,
          model: visionRes.model,
        })
      } else {
        results.push({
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
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'PDF 解析失败'
      results.push({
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
          reason: msg,
        },
        error: msg,
      })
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
    results
  )
}

async function parseCurrentMail(): Promise<void> {
  if (!selectedTabId.value) {
    errorMessage.value = '请先打开并选择腾讯企业邮标签页。'
    return
  }
  isRunning.value = true
  stopRequested.value = false
  errorMessage.value = ''
  statusMessage.value = '正在读取当前打开的邮件…'
  progressCurrent.value = 0
  progressTotal.value = 1

  try {
    const res = await sendPublicationIntakeMessage<PublicationReadMailReply>({
      action: 'read-current-mail',
      tabId: selectedTabId.value,
    })
    if (!res.ok) {
      errorMessage.value = res.error
      statusMessage.value = ''
      return
    }
    const row = await analyzeOneMail(selectedTabId.value, res.mail, false)
    upsertRow(row)
    expandedId.value = row.id
    progressCurrent.value = 1
    statusMessage.value = `解析完成：${row.primaryFileName || row.subject}（${reviewStatusLabel(row.reviewStatus)}）`
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '解析当前邮件失败。'
    statusMessage.value = ''
  } finally {
    isRunning.value = false
    progressText.value = ''
  }
}

async function runBatchScan(): Promise<void> {
  if (!selectedTabId.value) {
    errorMessage.value = '请先打开并选择腾讯企业邮标签页。'
    return
  }
  isRunning.value = true
  stopRequested.value = false
  errorMessage.value = ''
  statusMessage.value = '正在扫描企业邮列表…'
  progressCurrent.value = 0
  progressTotal.value = 0

  const excludeDomains = excludeDomainsText.value
    .split(/[,，\s]+/)
    .map(d => d.trim().toLowerCase())
    .filter(Boolean)

  try {
    const listRes = await sendPublicationIntakeMessage<PublicationScanListReply>({
      action: 'scan-exmail-list',
      tabId: selectedTabId.value,
      folderId: folderId.value,
      daysBack: daysBack.value,
      keyword: keyword.value.trim(),
      maxPages: 8,
      excludeDomains,
    })
    if (!listRes.ok) {
      errorMessage.value = listRes.error
      statusMessage.value = ''
      return
    }

    const candidates = listRes.rows
      .filter(r => r.hasAttachment)
      .slice(0, Math.max(1, maxInspectCount.value))

    progressTotal.value = candidates.length
    statusMessage.value = `列表共扫描 ${listRes.totalScanned} 封，筛选出 ${candidates.length} 封含附件的外部邮件进行检测…`

    let hitCount = 0
    for (let i = 0; i < candidates.length; i += 1) {
      if (stopRequested.value) {
        statusMessage.value = `已手动停止（已检查 ${i} / ${candidates.length} 封，识别公布 ${hitCount} 条）`
        break
      }
      const item = candidates[i]
      progressCurrent.value = i + 1
      progressText.value = `读取邮件 ${i + 1}/${candidates.length}：${item.subject.slice(0, 42)}`

      const detailRes = await sendPublicationIntakeMessage<PublicationReadMailReply>({
        action: 'read-exmail-detail',
        tabId: selectedTabId.value,
        mailid: item.mailid,
      })
      if (!detailRes.ok) continue

      const mail = detailRes.mail
      if (!mail.sentAt && item.sentAt) mail.sentAt = item.sentAt
      if (!mail.sender && item.sender) mail.sender = item.sender
      if (!mail.senderDomain && item.senderDomain) mail.senderDomain = item.senderDomain

      const topReply = extractTopReplyText(mail.bodyText)
      const score = scorePublicationEmailCandidate({
        subject: mail.subject,
        sender: mail.sender,
        topReplyText: topReply,
        attachmentNames: mail.attachments.map(a => a.name),
        excludeDomains,
      })
      if (!score.shouldInspectPdf) continue

      const analyzed = await analyzeOneMail(selectedTabId.value, mail, false)
      upsertRow(analyzed)
      if (analyzed.reviewStatus !== 'not-publication') hitCount += 1
    }

    if (!stopRequested.value) {
      statusMessage.value = `批量扫描完成：共检查 ${candidates.length} 封含附件邮件，识别公布 ${hitCount} 条。`
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '批量扫描失败。'
  } finally {
    isRunning.value = false
    progressText.value = ''
  }
}

async function reanalyzeWithVision(row: PublicationIntakeRow): Promise<void> {
  if (!selectedTabId.value) {
    errorMessage.value = '请先选择腾讯企业邮标签页。'
    return
  }
  isRunning.value = true
  stopRequested.value = false
  errorMessage.value = ''
  statusMessage.value = `正在使用视觉 AI 重新识别：${row.subject.slice(0, 36)}…`
  try {
    const detailRes = await sendPublicationIntakeMessage<PublicationReadMailReply>({
      action: 'read-exmail-detail',
      tabId: selectedTabId.value,
      mailid: row.mailid,
    })
    if (!detailRes.ok) {
      errorMessage.value = detailRes.error
      return
    }
    const updated = await analyzeOneMail(selectedTabId.value, detailRes.mail, true)
    upsertRow(updated)
    statusMessage.value = `视觉 AI 重扫完成：${reviewStatusLabel(updated.reviewStatus)}`
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '视觉 AI 重扫失败。'
  } finally {
    isRunning.value = false
    progressText.value = ''
  }
}

function stopScan(): void {
  stopRequested.value = true
}

function markManualEdit(row: PublicationIntakeRow): void {
  row.detectMethod = 'manual'
  if (row.publicationNo.trim() && row.publicationDate.trim()) {
    row.reviewStatus = 'confirmed'
  }
}

function exportCsv(): void {
  const csv = buildPublicationCsv(filteredRows.value)
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `收文公布_${new Date().toISOString().slice(0, 10)}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

function exportJson(): void {
  const json = JSON.stringify(filteredRows.value, null, 2)
  const blob = new Blob([json], { type: 'application/json;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `收文公布_${new Date().toISOString().slice(0, 10)}.json`
  a.click()
  URL.revokeObjectURL(url)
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
  statusMessage.value = ''
}

onMounted(() => {
  void refreshTabs()
})
</script>

<template>
  <div class="pub-intake-page">
    <div v-if="!props.embedded" class="page-header">
      <button type="button" class="btn-secondary" @click="emit('back')">← 返回</button>
      <h2>收文公布（国际部）</h2>
    </div>

    <!-- Top connection & scan controls -->
    <section class="panel-card">
      <div class="connection-row">
        <label class="field-label">
          <span>企业邮标签页</span>
          <select v-model="selectedTabId" class="input-ctrl" :disabled="isRunning || loadingTabs">
            <option v-if="tabs.length === 0" :value="null">未检测到已打开的腾讯企业邮标签页</option>
            <option v-for="t in tabs" :key="t.tabId" :value="t.tabId">
              {{ t.title }} (#{{ t.tabId }})
            </option>
          </select>
        </label>
        <button type="button" class="btn-secondary" :disabled="loadingTabs || isRunning" @click="refreshTabs">
          {{ loadingTabs ? '检测中…' : '刷新标签页' }}
        </button>
        <button
          type="button"
          class="btn-primary"
          :disabled="isRunning || !selectedTabId"
          @click="parseCurrentMail"
        >
          解析当前打开邮件
        </button>
      </div>

      <div class="scan-grid">
        <label class="field-label">
          <span>扫描范围</span>
          <select v-model="folderId" class="input-ctrl" :disabled="isRunning">
            <option value="1">收件箱</option>
            <option value="all">全部邮件</option>
          </select>
        </label>
        <label class="field-label">
          <span>时间窗口</span>
          <select v-model.number="daysBack" class="input-ctrl" :disabled="isRunning">
            <option :value="7">近 7 天</option>
            <option :value="14">近 14 天</option>
            <option :value="30">近 30 天</option>
            <option :value="90">近 90 天</option>
          </select>
        </label>
        <label class="field-label">
          <span>关键词（可选）</span>
          <input v-model="keyword" type="text" class="input-ctrl" placeholder="留空则按附件粗筛" :disabled="isRunning" />
        </label>
        <label class="field-label">
          <span>最多检测封数</span>
          <input v-model.number="maxInspectCount" type="number" min="1" max="150" class="input-ctrl" :disabled="isRunning" />
        </label>
        <label class="field-label">
          <span>排除内部域名</span>
          <input v-model="excludeDomainsText" type="text" class="input-ctrl" placeholder="centips.com" :disabled="isRunning" />
        </label>
        <div class="scan-actions">
          <button
            v-if="!isRunning"
            type="button"
            class="btn-accent"
            :disabled="!selectedTabId"
            @click="runBatchScan"
          >
            开始批量扫描
          </button>
          <button v-else type="button" class="btn-danger" @click="stopScan">
            停止扫描
          </button>
        </div>
      </div>

      <div v-if="isRunning || progressTotal > 0" class="progress-wrap">
        <div class="progress-bar">
          <div class="progress-fill" :style="{ width: `${progressPercent}%` }" />
        </div>
        <div class="progress-meta">
          <span>{{ progressText || statusMessage }}</span>
          <span>{{ progressCurrent }} / {{ progressTotal }}</span>
        </div>
      </div>

      <p v-if="errorMessage" class="alert-error">{{ errorMessage }}</p>
      <p v-else-if="statusMessage && !isRunning" class="alert-info">{{ statusMessage }}</p>
    </section>

    <!-- Summary & export bar -->
    <section class="panel-card toolbar-row">
      <div class="filter-tabs">
        <button type="button" :class="{ active: activeFilter === 'all' }" @click="activeFilter = 'all'">
          全部 ({{ stats.total }})
        </button>
        <button type="button" :class="{ active: activeFilter === 'publication' }" @click="activeFilter = 'publication'">
          公布业务 ({{ stats.total - stats.nonPub }})
        </button>
        <button type="button" :class="{ active: activeFilter === 'needs-review' }" @click="activeFilter = 'needs-review'">
          需复核/冲突 ({{ stats.review }})
        </button>
        <button type="button" :class="{ active: activeFilter === 'not-publication' }" @click="activeFilter = 'not-publication'">
          非公布 ({{ stats.nonPub }})
        </button>
      </div>

      <div class="export-actions">
        <button type="button" class="btn-secondary" :disabled="filteredRows.length === 0" @click="copyTsv">
          {{ copySuccess ? '已复制 ✓' : '复制表格 (TSV)' }}
        </button>
        <button type="button" class="btn-secondary" :disabled="filteredRows.length === 0" @click="exportCsv">
          导出 CSV
        </button>
        <button type="button" class="btn-secondary" :disabled="filteredRows.length === 0" @click="exportJson">
          导出 JSON
        </button>
        <button type="button" class="btn-ghost" :disabled="rows.length === 0 || isRunning" @click="clearRows">
          清空
        </button>
      </div>
    </section>

    <!-- Results table -->
    <section class="panel-card table-card">
      <div v-if="filteredRows.length === 0" class="empty-state">
        暂无记录。请在企微中打开一封邮件后点击「解析当前打开邮件」，或使用「开始批量扫描」。
      </div>
      <div v-else class="table-scroll">
        <table class="data-table">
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
                  <input
                    v-model="row.publicationDate"
                    type="text"
                    class="inline-edit inline-date"
                    placeholder="YYYY-MM-DD"
                    @change="markManualEdit(row)"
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
                    class="btn-mini"
                    :disabled="isRunning || !selectedTabId"
                    @click="reanalyzeWithVision(row)"
                  >
                    视觉AI重扫
                  </button>
                  <button type="button" class="btn-mini" @click="toggleExpand(row.id)">
                    {{ expandedId === row.id ? '收起' : '详情' }}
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
                          <div v-if="att.error" class="att-err">{{ att.error }}</div>
                        </li>
                      </ul>
                    </div>
                  </div>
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
  padding: 4px 2px 24px;
}

.page-header {
  display: flex;
  align-items: center;
  gap: 12px;
}

.panel-card {
  background: var(--surface, #ffffff);
  border: 1px solid var(--border, #e2e8f0);
  border-radius: 12px;
  padding: 14px 16px;
}

.connection-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
  margin-bottom: 12px;
}

.connection-row .field-label {
  flex: 1 1 320px;
}

.scan-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 10px;
  align-items: flex-end;
}

.field-label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--text-muted, #475569);
}

.input-ctrl {
  height: 34px;
  border: 1px solid var(--border, #cbd5e1);
  border-radius: 8px;
  padding: 0 10px;
  font-size: 13px;
  background: #fff;
  color: #0f172a;
}

.scan-actions {
  display: flex;
  align-items: flex-end;
}

.btn-primary,
.btn-accent,
.btn-secondary,
.btn-danger,
.btn-ghost,
.btn-mini {
  border-radius: 8px;
  cursor: pointer;
  font-size: 13px;
  font-weight: 500;
  transition: opacity 0.15s ease;
}

.btn-primary,
.btn-accent,
.btn-secondary,
.btn-danger,
.btn-ghost {
  height: 34px;
  padding: 0 14px;
  border: 1px solid transparent;
}

.btn-primary {
  background: #2563eb;
  color: #fff;
}

.btn-accent {
  background: #0f766e;
  color: #fff;
}

.btn-danger {
  background: #dc2626;
  color: #fff;
}

.btn-secondary {
  background: #f1f5f9;
  color: #0f172a;
  border-color: #cbd5e1;
}

.btn-ghost {
  background: transparent;
  color: #64748b;
}

.btn-mini {
  padding: 4px 8px;
  font-size: 12px;
  background: #f8fafc;
  border: 1px solid #cbd5e1;
  color: #1e293b;
  margin-right: 4px;
}

button:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.progress-wrap {
  margin-top: 12px;
}

.progress-bar {
  height: 6px;
  border-radius: 999px;
  background: #e2e8f0;
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: linear-gradient(90deg, #0f766e, #2563eb);
  transition: width 0.2s ease;
}

.progress-meta {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: #475569;
  margin-top: 4px;
}

.alert-error {
  margin: 10px 0 0;
  padding: 8px 12px;
  border-radius: 8px;
  background: #fef2f2;
  color: #b91c1c;
  font-size: 13px;
}

.alert-info {
  margin: 10px 0 0;
  padding: 8px 12px;
  border-radius: 8px;
  background: #eff6ff;
  color: #1d4ed8;
  font-size: 13px;
}

.toolbar-row {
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
  border: 1px solid #cbd5e1;
  background: #f8fafc;
  color: #334155;
  border-radius: 999px;
  padding: 5px 12px;
  font-size: 12px;
  cursor: pointer;
}

.filter-tabs button.active {
  background: #1e293b;
  color: #fff;
  border-color: #1e293b;
}

.export-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.table-card {
  padding: 0;
  overflow: hidden;
}

.empty-state {
  padding: 36px 20px;
  text-align: center;
  color: #64748b;
  font-size: 13px;
}

.table-scroll {
  overflow-x: auto;
}

.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.data-table th,
.data-table td {
  padding: 10px 10px;
  border-bottom: 1px solid #e2e8f0;
  text-align: left;
  vertical-align: top;
}

.data-table th {
  background: #f8fafc;
  font-weight: 600;
  color: #334155;
  white-space: nowrap;
}

.cell-nowrap {
  white-space: nowrap;
}

.cell-subject {
  max-width: 260px;
}

.domain-tag {
  font-size: 11px;
  color: #0f766e;
  font-weight: 600;
}

.subject-text {
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  color: #0f172a;
}

.country-pill {
  display: inline-block;
  margin-right: 4px;
  padding: 1px 6px;
  border-radius: 4px;
  background: #e0f2fe;
  color: #0369a1;
  font-weight: 600;
  font-size: 11px;
}

.inline-edit {
  width: 162px;
  height: 28px;
  padding: 0 6px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.inline-date {
  width: 106px;
}

.sub-muted {
  font-size: 11px;
  color: #64748b;
  margin-top: 2px;
}

.sub-note {
  font-size: 11px;
  color: #64748b;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-top: 3px;
}

.status-badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}

.badge-confirmed {
  background: #dcfce7;
  color: #166534;
}

.badge-conflict {
  background: #fee2e2;
  color: #991b1b;
}

.badge-review {
  background: #fef3c7;
  color: #92400e;
}

.badge-muted {
  background: #f1f5f9;
  color: #475569;
}

.detail-row td {
  background: #f8fafc;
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
  color: #334155;
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 6px;
  padding: 8px;
}

.att-list {
  margin: 4px 0 0;
  padding-left: 18px;
}

.att-name {
  font-weight: 600;
  color: #0f172a;
}

.att-err {
  color: #b91c1c;
  font-size: 11.5px;
  margin-top: 2px;
}
</style>
