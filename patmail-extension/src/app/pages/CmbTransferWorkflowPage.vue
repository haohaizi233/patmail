<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import { FILE_SEARCH_TIMEOUT_MS, type FileSearchTimeoutMs } from '../../api/file-search-params'
import type { PatentFile } from '../../api/file-search-types'
import { downloadXlsxSheets } from '../../customer/xlsx-table'
import { scopeFromConnection } from '../../shared/connection'
import { MessageType, type MessageBridge } from '../../shared/message'
import { PermitPool } from '../../utils/permit-pool'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import { runPagedFetch, type PageFetchResult } from '../page-pool'
import { createWorkflowBridge } from '../services/full-page-bridge'
import {
  buildCmbPlanSheets,
  classifyCmbFiles,
  CMB_DEFAULT_QUERY,
  CMB_MAIL_DEFAULTS,
  CMB_MARK_FN_KEYWORDS,
  CMB_SEND_BRANCHES,
  patentFileToCmbRecord,
  type CmbFileRecord,
  type CmbMailConfig
} from '../../workflow/cmb-transfer'

const props = withDefaults(
  defineProps<{
    embedded?: boolean
    isActive?: boolean
  }>(),
  { embedded: false, isActive: true }
)

defineEmits<{
  back: []
}>()

const STORAGE_KEY = 'patmail.cmbTransferWorkflow.params.v1'
const CONCURRENCY = 6
const PAGE_SIZE = 100
const bridge: MessageBridge = createWorkflowBridge('cmb-transfer')
const { connection } = useWorkspace()
const currentAccount = computed(() => scopeFromConnection(connection.value))
const isConnected = computed(() => Boolean(currentAccount.value))
const connectedLabel = computed(() => {
  const account = currentAccount.value
  if (!account) return '未连接 EASY 账号，请先在浏览器中登录大客户系统'
  const who = connection.value.displayName || account.operatorId
  const host = account.easyOrigin.replace(/^https?:\/\//, '')
  return who ? `已连接（${who} · ${host}）` : `已连接（${host}）`
})

function todayDate(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

const customerName = ref<string>(CMB_DEFAULT_QUERY.customerName)
const updateStart = ref<string>(CMB_DEFAULT_QUERY.updateStart)
const updateEnd = ref<string>(todayDate())
const timeoutMs = ref<FileSearchTimeoutMs>(300_000)

const timeoutOptions = FILE_SEARCH_TIMEOUT_MS.map(ms => ({
  value: ms,
  label: `${Math.round(ms / 60_000)} 分钟`
}))

const branchFilterOptions = [
  { value: 'all', label: '全部分支' },
  ...CMB_SEND_BRANCHES.map(b => ({ value: b.id, label: `${b.index}. ${b.label}` }))
]

const mailConfig = reactive<CmbMailConfig>({
  fixedSender: CMB_MAIL_DEFAULTS.fixedSender,
  fixedTo: CMB_MAIL_DEFAULTS.fixedTo,
  fixedCcFirst: CMB_MAIL_DEFAULTS.fixedCcFirst,
  fixedBcc: [...CMB_MAIL_DEFAULTS.fixedBcc],
  signatureName: CMB_MAIL_DEFAULTS.signatureName,
  postFileTempText: CMB_MAIL_DEFAULTS.postFileTempText,
  targetFileDesc: CMB_MAIL_DEFAULTS.targetFileDesc,
  salutationFrom: CMB_MAIL_DEFAULTS.salutationFrom,
  salutationTo: CMB_MAIL_DEFAULTS.salutationTo,
  replyReplacement: CMB_MAIL_DEFAULTS.replyReplacement,
})

const running = ref(false)
const cancelled = ref(false)
const errorMessage = ref('')
const statusMessage = ref('')
const activeTab = ref<'send' | 'fn' | 'rest' | 'rules'>('send')
const branchFilter = ref<string>('all')
const keyword = ref('')

const rawFiles = ref<CmbFileRecord[]>([])
const totalCount = ref(0)
const totalPages = ref(1)
const completedPages = ref(0)

let disposed = false
let runToken = 0
let activeController: AbortController | null = null
const seenFileIds = new Set<string>()

function loadSavedParams(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed.customerName === 'string' && parsed.customerName.trim()) {
      customerName.value = parsed.customerName.trim()
    }
    if (typeof parsed.updateStart === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.updateStart)) {
      updateStart.value = parsed.updateStart
    }
    if (typeof parsed.updateEnd === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.updateEnd)) {
      updateEnd.value = parsed.updateEnd
    }
    if (typeof parsed.timeoutMs === 'number' && (FILE_SEARCH_TIMEOUT_MS as readonly number[]).includes(parsed.timeoutMs)) {
      timeoutMs.value = parsed.timeoutMs as FileSearchTimeoutMs
    }
  } catch {
    // ignore storage errors
  }
}

watch([customerName, updateStart, updateEnd, timeoutMs], () => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      customerName: customerName.value,
      updateStart: updateStart.value,
      updateEnd: updateEnd.value,
      timeoutMs: timeoutMs.value,
    }))
  } catch {
    // ignore storage errors
  }
})

onMounted(() => {
  loadSavedParams()
})

onBeforeUnmount(() => {
  disposed = true
  runToken += 1
  activeController?.abort()
  activeController = null
})

const plan = computed(() => classifyCmbFiles(rawFiles.value))

const filteredSendTasks = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return plan.value.sendTasks.filter(t => {
    if (branchFilter.value !== 'all' && t.branchId !== branchFilter.value) return false
    if (!kw) return true
    const hay = `${t.branchLabel} ${t.caseVolume} ${t.customerVolume} ${t.applicationNo} ${t.caseName} ${t.fileDescriptions} ${t.mailTypeName}`.toLowerCase()
    return hay.includes(kw)
  })
})

const filteredFnRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return plan.value.markFnRows
  return plan.value.markFnRows.filter(r => {
    const hay = `${r.caseVolume} ${r.customerVolume ?? ''} ${r.applicationNo ?? ''} ${r.caseName ?? ''} ${r.fileDescription} ${r.fileName}`.toLowerCase()
    return hay.includes(kw)
  })
})

const filteredRestRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  const combined = [
    ...plan.value.unpairedNoticeRows.map(r => ({ kind: '公布/实审未成对', row: r })),
    ...plan.value.unmatchedRows.map(r => ({ kind: '其他未匹配规则', row: r })),
  ]
  if (!kw) return combined
  return combined.filter(({ kind, row }) => {
    const hay = `${kind} ${row.caseVolume} ${row.customerVolume ?? ''} ${row.applicationNo ?? ''} ${row.caseName ?? ''} ${row.fileDescription} ${row.fileName}`.toLowerCase()
    return hay.includes(kw)
  })
})

const canStart = computed(() => {
  if (running.value) return false
  if (!customerName.value.trim()) return false
  if (!updateStart.value || !updateEnd.value) return false
  return updateStart.value <= updateEnd.value
})

const topProgress = computed<TopProgress>(() => {
  if (!running.value) {
    return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
  }
  const total = Math.max(totalPages.value, 1)
  const done = completedPages.value
  const percent = Math.min(99, Math.max(5, Math.round((done / total) * 100)))
  return {
    visible: true,
    done,
    total,
    percent,
    eta: '',
    status: 'running',
    label: '招商官文转文',
    summary: `已完成 ${done}/${total} 页 · 已拉取 ${rawFiles.value.length} 条`,
    detail: `待标FN ${plan.value.markFnRows.length} · 8分支计划 ${plan.value.sendTasks.length}`
  }
})

useTopProgress(topProgress, computed(() => props.isActive))

function appendStreamFiles(items: readonly PatentFile[], token: number): void {
  if (disposed || token !== runToken) return
  const next: CmbFileRecord[] = []
  for (const item of items) {
    if (!item.fileId || seenFileIds.has(item.fileId)) continue
    seenFileIds.add(item.fileId)
    next.push(patentFileToCmbRecord(item))
  }
  if (next.length > 0) {
    rawFiles.value = [...rawFiles.value, ...next]
  }
}

async function startFetch(): Promise<void> {
  if (!canStart.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  cancelled.value = false

  if (!isConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接已登录的大客户 EASY 账号。'
    return
  }

  runToken += 1
  const token = runToken
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller

  running.value = true
  rawFiles.value = []
  seenFileIds.clear()
  totalCount.value = 0
  totalPages.value = 1
  completedPages.value = 0
  statusMessage.value = '正在查询第 1 页以探测总页数...'

  const resolvedFields: Record<string, string> = {
    customer_name_vague: customerName.value.trim(),
    flow_direction: CMB_DEFAULT_QUERY.flowDirection,
    fileclass: CMB_DEFAULT_QUERY.fileClass,
    file_status: CMB_DEFAULT_QUERY.fileStatus,
    update_s: updateStart.value,
    update_e: updateEnd.value,
  }

  const pool = new PermitPool(CONCURRENCY)

  try {
    const firstRes = await pool.run(() => bridge.request({
      type: MessageType.SearchFiles,
      payload: {
        query: {
          resolvedFields,
          pageIndex: 1,
          pageSize: PAGE_SIZE,
        },
        timeoutMs: timeoutMs.value,
        batch: true,
      },
    }, controller.signal), controller.signal)

    if (disposed || token !== runToken || controller.signal.aborted) return

    if (firstRes.type === MessageType.Error) {
      throw new Error(firstRes.payload.message)
    }
    if (firstRes.type !== MessageType.SearchFilesResult || !firstRes.payload.ok) {
      throw new Error(firstRes.type === MessageType.SearchFilesResult && !firstRes.payload.ok
        ? firstRes.payload.error.message
        : '大客户文件查询返回异常。')
    }

    const firstData = firstRes.payload.data
    totalCount.value = firstData.total
    totalPages.value = Math.max(1, firstData.totalPages)
    completedPages.value = 1
    appendStreamFiles(firstData.items, token)

    if (firstData.total === 0 || totalPages.value <= 1) {
      statusMessage.value = `检索完成：共 ${rawFiles.value.length} 条未处理 CPC 官文，待标 FN ${plan.value.markFnRows.length} 条，8 分支计划 ${plan.value.sendTasks.length} 封。`
      return
    }

    const remaining = Array.from({ length: totalPages.value - 1 }, (_, i) => i + 2)
    statusMessage.value = `6 路并发流式拉取中：已完成 1/${totalPages.value} 页（已入库 ${rawFiles.value.length} 条）`

    const fetchPage = async (page: number): Promise<PageFetchResult<PatentFile>> => {
      if (disposed || token !== runToken || controller.signal.aborted) {
        return { ok: false, session: false }
      }
      const res = await pool.run(() => bridge.request({
        type: MessageType.SearchFiles,
        payload: {
          query: {
            resolvedFields,
            pageIndex: page,
            pageSize: PAGE_SIZE,
          },
          timeoutMs: timeoutMs.value,
          batch: true,
        },
      }, controller.signal), controller.signal)

      if (res.type === MessageType.SearchFilesResult && res.payload.ok) {
        return { ok: true, rows: res.payload.data.items }
      }
      const sessionExpired = res.type === MessageType.SearchFilesResult && !res.payload.ok && res.payload.error.code === 'SESSION_EXPIRED'
      return { ok: false, session: sessionExpired }
    }

    const missed = await runPagedFetch<PatentFile>(remaining, fetchPage, {
      concurrency: CONCURRENCY,
      attempts: 3,
      signal: controller.signal,
      onPage: (_page, items) => {
        if (disposed || token !== runToken || controller.signal.aborted) return
        completedPages.value += 1
        appendStreamFiles(items, token)
        statusMessage.value = `6 路并发流式拉取中：已完成 ${completedPages.value}/${totalPages.value} 页（已入库 ${rawFiles.value.length} 条）`
      },
    })

    if (disposed || token !== runToken || controller.signal.aborted) return

    if (missed.length > 0) {
      throw new Error(`部分页面拉取失败（第 ${missed.slice(0, 5).join('、')} 页${missed.length > 5 ? '等' : ''}）。`)
    }

    statusMessage.value = `检索完成：共 ${rawFiles.value.length} 条未处理 CPC 官文，待标 FN ${plan.value.markFnRows.length} 条，8 分支计划 ${plan.value.sendTasks.length} 封。`
  } catch (err) {
    if (controller.signal.aborted) {
      statusMessage.value = `已停止检索（已保留已拉取的 ${rawFiles.value.length} 条结果）。`
    } else {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (!disposed && token === runToken) {
      running.value = false
      activeController = null
    }
  }
}

function stopFetch(): void {
  if (!running.value) return
  cancelled.value = true
  activeController?.abort()
}

function exportWorkbook(): void {
  const sheets = buildCmbPlanSheets(plan.value)
  const stamp = todayDate().replace(/-/g, '')
  downloadXlsxSheets(sheets, `招商官文转文规划_${stamp}.xlsx`)
}
</script>

<template>
  <div class="cmb-page">
    <div class="cmb-card">
      <div class="cmb-card-head">
        <div>
          <h3>1. 系统连接与检索范围</h3>
          <p class="cmb-sub">复用当前已登录的大客户 EASY 会话，并发流式拉取招商银行未处理 CPC 官文并按 6 类标 FN + 8 分支发文规划。</p>
        </div>
        <div class="cmb-conn-badge" :class="{ ready: isConnected }">
          <span class="cmb-dot" />
          <span>{{ connectedLabel }}</span>
        </div>
      </div>

      <div class="cmb-form-row">
        <label class="cmb-field">
          <span>客户名称</span>
          <input v-model="customerName" type="text" class="cmb-input" :disabled="running" placeholder="招商银行">
        </label>
        <label class="cmb-field">
          <span>上传起始日期</span>
          <WDatePicker v-model="updateStart" :disabled="running" />
        </label>
        <label class="cmb-field">
          <span>上传截止日期</span>
          <WDatePicker v-model="updateEnd" :disabled="running" />
        </label>
        <label class="cmb-field">
          <span>单页查询超时</span>
          <ThemeSelect
            v-model="timeoutMs"
            :options="timeoutOptions"
            :disabled="running"
          />
        </label>
        <div class="cmb-actions">
          <button
            v-if="!running"
            type="button"
            class="cmb-btn cmb-btn-primary"
            :disabled="!canStart"
            @click="startFetch"
          >
            开始检索与分类
          </button>
          <button
            v-else
            type="button"
            class="cmb-btn cmb-btn-danger"
            @click="stopFetch"
          >
            停止检索
          </button>
          <button
            type="button"
            class="cmb-btn cmb-btn-ghost"
            :disabled="rawFiles.length === 0"
            @click="exportWorkbook"
          >
            导出规划表 (.xlsx)
          </button>
        </div>
      </div>

      <div class="cmb-fixed-tags">
        <span>流向：内-内 (II) / 外-内 (OI)</span>
        <span>文件来源：官方来文(CPC文件)</span>
        <span>状态：未处理 (UN)</span>
        <span>并发：6 路共享池</span>
      </div>

      <p v-if="statusMessage" class="cmb-msg cmb-msg-info">{{ statusMessage }}</p>
      <p v-if="errorMessage" class="cmb-msg cmb-msg-err">{{ errorMessage }}</p>
    </div>

    <div class="cmb-card">
      <div class="cmb-stats-bar">
        <div class="cmb-stat">
          <span class="cmb-stat-label">未处理官文</span>
          <strong class="cmb-stat-val">{{ rawFiles.length }}</strong>
        </div>
        <div class="cmb-stat">
          <span class="cmb-stat-label">8分支发文计划</span>
          <strong class="cmb-stat-val accent">{{ plan.sendTasks.length }}</strong>
        </div>
        <div class="cmb-stat">
          <span class="cmb-stat-label">待标 FN (已登回执)</span>
          <strong class="cmb-stat-val warn">{{ plan.markFnRows.length }}</strong>
        </div>
        <div class="cmb-stat">
          <span class="cmb-stat-label">未配对 / 其他</span>
          <strong class="cmb-stat-val">{{ plan.unpairedNoticeRows.length + plan.unmatchedRows.length }}</strong>
        </div>
      </div>

      <div class="cmb-toolbar">
        <div class="cmb-tabs">
          <button
            type="button"
            class="cmb-tab"
            :class="{ active: activeTab === 'send' }"
            @click="activeTab = 'send'"
          >
            8分支发文计划 ({{ plan.sendTasks.length }})
          </button>
          <button
            type="button"
            class="cmb-tab"
            :class="{ active: activeTab === 'fn' }"
            @click="activeTab = 'fn'"
          >
            待标FN清单 ({{ plan.markFnRows.length }})
          </button>
          <button
            type="button"
            class="cmb-tab"
            :class="{ active: activeTab === 'rest' }"
            @click="activeTab = 'rest'"
          >
            未配对 / 其他 ({{ plan.unpairedNoticeRows.length + plan.unmatchedRows.length }})
          </button>
          <button
            type="button"
            class="cmb-tab"
            :class="{ active: activeTab === 'rules' }"
            @click="activeTab = 'rules'"
          >
            邮件与分支规则
          </button>
        </div>
        <div v-if="activeTab !== 'rules'" class="cmb-filter-box">
          <div v-if="activeTab === 'send'" class="cmb-branch-select">
            <ThemeSelect v-model="branchFilter" :options="branchFilterOptions" />
          </div>
          <input
            v-model="keyword"
            type="text"
            class="cmb-input-search"
            placeholder="过滤文号 / 申请号 / 文件描述"
          >
        </div>
      </div>

      <div v-if="activeTab === 'send'" class="cmb-table-wrap">
        <table class="cmb-table">
          <thead>
            <tr>
              <th>分支</th>
              <th>我方文号</th>
              <th>申请号</th>
              <th>文件描述</th>
              <th>EASY 发文类型</th>
              <th>特殊标记</th>
              <th>上传时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredSendTasks.length === 0">
              <td colspan="7" class="cmb-empty">{{ running ? '正在流式拉取...' : '暂无匹配的 8 分支发文计划' }}</td>
            </tr>
            <tr v-for="task in filteredSendTasks" :key="task.taskKey">
              <td><span class="cmb-tag">{{ task.branchIndex }}</span></td>
              <td class="mono">{{ task.caseVolume || '-' }}</td>
              <td class="mono">{{ task.applicationNo || '-' }}</td>
              <td>{{ task.fileDescriptions }}</td>
              <td>{{ task.mailTypeName }}</td>
              <td>
                <span v-if="task.paired" class="cmb-pill pill-blue">两两配对 (2份)</span>
                <span v-if="task.needAttachments" class="cmb-pill pill-amber">补挂: {{ task.attachmentKeyword }}</span>
                <span v-if="task.replaceReplyText" class="cmb-pill pill-rose">办登正文替换</span>
                <span v-if="!task.paired && !task.needAttachments && !task.replaceReplyText">-</span>
              </td>
              <td class="mono">{{ task.uploadTime || '-' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else-if="activeTab === 'fn'" class="cmb-table-wrap">
        <table class="cmb-table">
          <thead>
            <tr>
              <th>我方文号</th>
              <th>客户文号</th>
              <th>申请号</th>
              <th>案件名称</th>
              <th>文件描述</th>
              <th>上传时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredFnRows.length === 0">
              <td colspan="6" class="cmb-empty">{{ running ? '正在流式拉取...' : '暂无待标 FN 文件' }}</td>
            </tr>
            <tr v-for="row in filteredFnRows" :key="row.fileId">
              <td class="mono">{{ row.caseVolume || '-' }}</td>
              <td class="mono">{{ row.customerVolume || '-' }}</td>
              <td class="mono">{{ row.applicationNo || '-' }}</td>
              <td>{{ row.caseName || '-' }}</td>
              <td>{{ row.fileDescription }}</td>
              <td class="mono">{{ row.uploadTime || '-' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else-if="activeTab === 'rest'" class="cmb-table-wrap">
        <table class="cmb-table">
          <thead>
            <tr>
              <th>归类状态</th>
              <th>我方文号</th>
              <th>申请号</th>
              <th>案件名称</th>
              <th>文件描述</th>
              <th>上传时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredRestRows.length === 0">
              <td colspan="6" class="cmb-empty">暂无未配对或其他未命中文件</td>
            </tr>
            <tr v-for="item in filteredRestRows" :key="item.row.fileId">
              <td><span class="cmb-pill pill-muted">{{ item.kind }}</span></td>
              <td class="mono">{{ item.row.caseVolume || '-' }}</td>
              <td class="mono">{{ item.row.applicationNo || '-' }}</td>
              <td>{{ item.row.caseName || '-' }}</td>
              <td>{{ item.row.fileDescription || item.row.fileName }}</td>
              <td class="mono">{{ item.row.uploadTime || '-' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else class="cmb-rules-panel">
        <div class="cmb-rules-block">
          <h4>邮件固定配置</h4>
          <div class="cmb-rules-grid">
            <label class="cmb-field">
              <span>发件人</span>
              <input v-model="mailConfig.fixedSender" type="text" class="cmb-input">
            </label>
            <label class="cmb-field">
              <span>主送 (To)</span>
              <input v-model="mailConfig.fixedTo" type="text" class="cmb-input">
            </label>
            <label class="cmb-field">
              <span>首位抄送 (CC)</span>
              <input v-model="mailConfig.fixedCcFirst" type="text" class="cmb-input">
            </label>
            <label class="cmb-field">
              <span>签名</span>
              <input v-model="mailConfig.signatureName" type="text" class="cmb-input">
            </label>
          </div>
          <p class="cmb-sub" style="margin-top: 8px;">
            阶段 A 批量标 FN 关键词：{{ CMB_MARK_FN_KEYWORDS.join('、') }}
          </p>
        </div>

        <div class="cmb-rules-block">
          <h4>8 分支映射表（已通过原站 GetMailType 核对 GUID）</h4>
          <div class="cmb-table-wrap">
            <table class="cmb-table">
              <thead>
                <tr>
                  <th>分支</th>
                  <th>匹配官文关键词</th>
                  <th>EASY 发文类型</th>
                  <th>MailType GUID</th>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="b in CMB_SEND_BRANCHES" :key="b.id">
                  <td>{{ b.index }}</td>
                  <td>{{ b.keywords.join(' + ') }}</td>
                  <td>{{ b.mailTypeName }}</td>
                  <td class="mono">{{ b.mailTypeId }}</td>
                  <td>{{ b.note }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cmb-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.cmb-card {
  background: var(--surface-card, #fff);
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.72));
  border-radius: 16px;
  padding: 16px 18px;
  box-shadow: 0 4px 16px rgba(92, 62, 82, 0.04);
}

.cmb-card-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}

.cmb-card-head h3 {
  margin: 0 0 4px;
  font-size: 15px;
  color: var(--ink, #4a3140);
}

.cmb-sub {
  margin: 0;
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.cmb-conn-badge {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 999px;
  font-size: 12px;
  background: #fdf2f4;
  color: #9e3953;
  border: 1px solid rgba(224, 120, 148, 0.3);
  white-space: nowrap;
}

.cmb-conn-badge.ready {
  background: #eefaf2;
  color: #1f7a44;
  border-color: rgba(44, 165, 93, 0.3);
}

.cmb-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}

.cmb-btn-link {
  border: none;
  background: transparent;
  color: inherit;
  text-decoration: underline;
  cursor: pointer;
  font-size: 12px;
  padding: 0;
}

.cmb-form-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 12px;
}

.cmb-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 150px;
}

.cmb-field > span {
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.cmb-input {
  height: 36px;
  padding: 0 10px;
  border-radius: 10px;
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.9));
  background: #fff;
  font-size: 13px;
  color: var(--ink, #4a3140);
}

.cmb-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.cmb-btn {
  height: 36px;
  padding: 0 16px;
  border-radius: 10px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  border: 1px solid transparent;
  transition: opacity 0.15s ease;
}

.cmb-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.cmb-btn-primary {
  background: var(--accent, #e45b86);
  color: #fff;
}

.cmb-btn-danger {
  background: #d93848;
  color: #fff;
}

.cmb-btn-ghost {
  background: #fff;
  color: var(--ink, #4a3140);
  border-color: var(--border-soft, rgba(226, 204, 214, 0.9));
}

.cmb-fixed-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.cmb-fixed-tags span {
  font-size: 11px;
  padding: 3px 10px;
  border-radius: 999px;
  background: rgba(247, 232, 238, 0.65);
  color: var(--muted, #7d6272);
}

.cmb-msg {
  margin: 10px 0 0;
  font-size: 12px;
  padding: 8px 12px;
  border-radius: 10px;
}

.cmb-msg-info {
  background: #f4f8ff;
  color: #295294;
}

.cmb-msg-err {
  background: #fff2f4;
  color: #b7273c;
}

.cmb-stats-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 20px;
  padding-bottom: 12px;
  border-bottom: 1px solid rgba(235, 217, 224, 0.7);
  margin-bottom: 12px;
}

.cmb-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cmb-stat-label {
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.cmb-stat-val {
  font-size: 18px;
  color: var(--ink, #4a3140);
}

.cmb-stat-val.accent {
  color: #0e6ad8;
}

.cmb-stat-val.warn {
  color: #c25b00;
}

.cmb-toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.cmb-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.cmb-tab {
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid rgba(226, 204, 214, 0.85);
  background: #fff;
  font-size: 12px;
  color: var(--muted, #7d6272);
  cursor: pointer;
  white-space: nowrap;
}

.cmb-tab.active {
  background: var(--accent, #e45b86);
  color: #fff;
  border-color: transparent;
}

.cmb-filter-box {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.cmb-branch-select {
  min-width: 220px;
}

.cmb-input-search {
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid rgba(226, 204, 214, 0.9);
  font-size: 12px;
  color: var(--ink, #4a3140);
  background: #fff;
}

.cmb-input-search {
  min-width: 210px;
}

.cmb-table-wrap {
  overflow-x: auto;
}

.cmb-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.cmb-table th,
.cmb-table td {
  padding: 8px 10px;
  border-bottom: 1px solid rgba(235, 217, 224, 0.65);
  text-align: left;
  vertical-align: middle;
}

.cmb-table th {
  color: var(--muted, #7d6272);
  font-weight: 600;
  white-space: nowrap;
}

.cmb-empty {
  text-align: center;
  color: var(--muted, #7d6272);
  padding: 20px 10px !important;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.cmb-tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: #f7e6ee;
  color: #a93b61;
  font-weight: 700;
}

.cmb-pill {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  margin-right: 4px;
  white-space: nowrap;
}

.pill-blue {
  background: #e9f2ff;
  color: #1659b5;
}

.pill-amber {
  background: #fff5e5;
  color: #a65c00;
}

.pill-rose {
  background: #fdecef;
  color: #b42646;
}

.pill-muted {
  background: #f3eff2;
  color: #6f5d68;
}

.cmb-rules-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.cmb-rules-block h4 {
  margin: 0 0 8px;
  font-size: 13px;
  color: var(--ink, #4a3140);
}

.cmb-rules-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}
</style>
