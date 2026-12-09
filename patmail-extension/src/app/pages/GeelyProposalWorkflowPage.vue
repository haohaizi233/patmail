<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { BasicDataSnapshot, FileTypeTreeSnapshot } from '../../api/dictionaries/types'
import { downloadXlsxSheets } from '../../customer/xlsx-table'
import { scopeFromConnection } from '../../shared/connection'
import { MessageType, type MessageBridge } from '../../shared/message'
import { PermitPool } from '../../utils/permit-pool'
import {
  type GeelyExmailTabInfo,
  type GeelyProposalExecutionReceipt,
  type GeelyUploadFilePayload,
} from '../../shared/geely-proposal-channel'
import {
  executeGeelyProposal,
  fetchGeelyExmailMails,
  listGeelyExmailTabs,
} from '../services/geely-automation-client'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import { useWriteSwitch } from '../../settings/use-write-switch'
import { confirmDialog } from '../dialog'
import { createWorkflowBridge } from '../services/full-page-bridge'
import {
  buildGeelyWorkbookSheets,
  parseGeelyCaseNumbers,
  parseGeelyMailBatch,
  resolveGeelyDictionaryIds,
  toGeelySubmitPayload,
  type GeelyDictionaryResolution,
  type GeelyProposalItem
} from '../../workflow/geely-proposal'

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

const STORAGE_KEY = 'patmail.geelyProposalWorkflow.rawMailText.v1'
const CONCURRENCY = 6
const bridge: MessageBridge = createWorkflowBridge('geely-proposal')
const { connection } = useWorkspace()
const { open: writeSwitchOpen } = useWriteSwitch()

const rawMailText = ref('')
const items = ref<GeelyProposalItem[]>([])
const dictInfo = ref<GeelyDictionaryResolution | null>(null)
const runningPreflight = ref(false)
const doneCount = ref(0)
const totalCount = ref(0)
const statusMessage = ref('')
const errorMessage = ref('')

// 腾讯企业邮自动抓取状态
const exmailTabs = ref<GeelyExmailTabInfo[]>([])
const selectedExmailTabId = ref<number | null>(null)
const caseNumbersInput = ref('')
const mailKeyword = ref('代理机构确认收到委托')
const senderFilter = ref('geelyip@geely.com')
const fetchingMails = ref(false)

// 交底书 Excel 上传状态
const selectedUploadFile = ref<{ name: string; size: number; lastModified: number; mimeType: string; base64: string } | null>(null)

// 自动建案执行状态
const selectedIds = ref<Set<string>>(new Set())
const receipts = ref<Record<string, GeelyProposalExecutionReceipt>>({})
const runningCreate = ref(false)
const createDoneCount = ref(0)
const createTotalCount = ref(0)
let createStopRequested = false

let disposed = false
let runToken = 0
let activeController: AbortController | null = null

async function refreshExmailTabs(): Promise<void> {
  try {
    const res = await listGeelyExmailTabs()
    if (!res.ok) {
      errorMessage.value = res.error
      return
    }
    exmailTabs.value = res.tabs
    if (res.tabs.length > 0 && !res.tabs.some(t => t.id === selectedExmailTabId.value)) {
      selectedExmailTabId.value = res.tabs[0].id
    } else if (res.tabs.length === 0) {
      selectedExmailTabId.value = null
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  }
}

async function fetchMailsFromExmail(): Promise<void> {
  if (fetchingMails.value || runningPreflight.value || runningCreate.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  if (selectedExmailTabId.value === null) {
    errorMessage.value = '请先在浏览器中打开并登录腾讯企业邮箱（https://exmail.qq.com），再点击刷新邮箱标签。'
    return
  }
  const { valid, invalid } = parseGeelyCaseNumbers(caseNumbersInput.value)
  if (!valid.length) {
    errorMessage.value = '请输入至少一个标准 6 位吉利文号（如 JL264960）。'
    return
  }
  fetchingMails.value = true
  try {
    const res = await fetchGeelyExmailMails({
      tabId: selectedExmailTabId.value,
      caseNumbers: valid,
      keyword: mailKeyword.value.trim(),
      senderFilter: senderFilter.value.trim(),
    })
    if (!res.ok) {
      errorMessage.value = res.error
      return
    }
    const okBodies = res.results.filter(r => r.ok && r.bodyText).map(r => r.bodyText)
    const failedCases = res.results.filter(r => !r.ok).map(r => `${r.caseNumber}(${r.error || '未找到'})`)
    if (okBodies.length > 0) {
      rawMailText.value = okBodies.join('\n---\n')
    }
    const parts = [`企业邮抓取完成：成功 ${okBodies.length}/${valid.length} 封`]
    if (failedCases.length) parts.push(`未抓取：${failedCases.join('、')}`)
    if (invalid.length) parts.push(`忽略格式不符文号：${invalid.join('、')}`)
    statusMessage.value = parts.join('；')
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    fetchingMails.value = false
  }
}

async function onExcelFilesSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? []).filter(f => /\.(xlsx|xls)$/i.test(f.name))
  if (!files.length) return
  const latest = files.reduce((best, cur) => (cur.lastModified >= best.lastModified ? cur : best))
  const buffer = await latest.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  selectedUploadFile.value = {
    name: latest.name,
    size: latest.size,
    lastModified: latest.lastModified,
    mimeType: latest.type || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    base64: btoa(binary),
  }
  input.value = ''
}

function clearUploadFile(): void {
  selectedUploadFile.value = null
}

function syncDefaultSelection(): void {
  const next = new Set<string>()
  for (const item of items.value) {
    if (!item.skip && item.checkStatus !== 'exists') {
      next.add(item.id)
    }
  }
  selectedIds.value = next
}

function toggleSelectItem(id: string): void {
  const next = new Set(selectedIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedIds.value = next
}

const currentAccount = computed(() => scopeFromConnection(connection.value))
const isConnected = computed(() => Boolean(currentAccount.value))
const connectedText = computed(() => {
  const account = currentAccount.value
  if (!account) return '未连接 EASY 账号，请先在浏览器中登录'
  const who = connection.value.displayName || account.operatorId
  const host = account.easyOrigin.replace(/^https?:\/\//, '')
  return who ? `已连接（${who} · ${host}）` : `已连接（${host}）`
})

watch(rawMailText, text => {
  try {
    localStorage.setItem(STORAGE_KEY, text)
  } catch {
    // ignore storage errors
  }
  items.value = parseGeelyMailBatch(text)
  syncDefaultSelection()
})

onMounted(() => {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved) rawMailText.value = saved
  } catch {
    // ignore
  }
  void refreshExmailTabs()
})

onBeforeUnmount(() => {
  disposed = true
  runToken += 1
  activeController?.abort()
  activeController = null
})

const topProgress = computed<TopProgress>(() => {
  if (runningCreate.value) {
    const total = Math.max(1, createTotalCount.value)
    const done = createDoneCount.value
    const percent = Math.min(99, Math.max(5, Math.round((done / total) * 100)))
    return {
      visible: true,
      done,
      total,
      percent,
      eta: '',
      status: 'running',
      label: '吉利提案批量自动建案',
      summary: `已完成 ${done}/${createTotalCount.value} 件`,
      detail: '正在依次写入 EASY 新建提案、子案、联系人/发明人与交底书...',
    }
  }
  if (!runningPreflight.value) {
    return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
  }
  const total = Math.max(1, totalCount.value)
  const done = doneCount.value
  const percent = Math.min(99, Math.max(5, Math.round((done / total) * 100)))
  return {
    visible: true,
    done,
    total,
    percent,
    eta: '',
    status: 'running',
    label: '吉利提案字典预检与查重',
    summary: `已完成 ${done}/${totalCount.value} 件`,
    detail: '6 路并发核对大客户系统已存在客户文号...'
  }
})

useTopProgress(topProgress, computed(() => props.isActive))

function fillSampleMail(): void {
  rawMailText.value = [
    '主题：JL264960_代理机构确认收到委托',
    '专利名称：一种新能源汽车热管理系统及控制方法',
    '专利类型：发明',
    '专利工程师：张三(13800138000 / zhangsan@geely.com)',
    '技术联系人：李四(13900139000 / lisi@geely.com)',
    '发明人：王五，赵六',
    '申请人：浙江吉利控股集团有限公司',
    '要求递交期限：2026-12-20',
    '委案要求：需先做案前检索',
    '代理人：晏波(主)',
    '是否加急：是',
    '---',
    '主题：JL264961_代理机构确认收到委托',
    '专利名称：车载显示屏支架外观设计',
    '专利类型：外观设计',
    '专利工程师：张三(13800138000 / zhangsan@geely.com)',
    '技术联系人：钱七(qianqi@geely.com)',
    '发明人：孙八',
    '要求递交期限：无',
    '委案要求：无',
    '代理人：无',
    '是否加急：无'
  ].join('\n')
}

function clearAll(): void {
  rawMailText.value = ''
  errorMessage.value = ''
  statusMessage.value = ''
}

async function loadLargeDictionaries(): Promise<GeelyDictionaryResolution> {
  const basicRes = await bridge.request({ type: MessageType.LoadDictionary, payload: { kind: 'basic', force: false } })
  if (basicRes.type === MessageType.Error) throw new Error(basicRes.payload.message)
  if (basicRes.type !== MessageType.DictionaryResult || !basicRes.payload.ok || basicRes.payload.data.kind !== 'basic') {
    throw new Error(basicRes.type === MessageType.DictionaryResult && !basicRes.payload.ok
      ? basicRes.payload.error.message
      : '读取大客户基础字典失败。')
  }
  const basic = basicRes.payload.data as BasicDataSnapshot
  const provisional = resolveGeelyDictionaryIds(basic, null)
  if (!provisional.patentCaseTypeId) throw new Error('未在当前 EASY 系统找到「专利」案件类型。')

  const ftRes = await bridge.request({
    type: MessageType.LoadDictionary,
    payload: { kind: 'fileType', caseTypeId: provisional.patentCaseTypeId, force: false }
  })
  if (ftRes.type === MessageType.Error) throw new Error(ftRes.payload.message)
  if (ftRes.type !== MessageType.DictionaryResult || !ftRes.payload.ok || ftRes.payload.data.kind !== 'fileType') {
    throw new Error(ftRes.type === MessageType.DictionaryResult && !ftRes.payload.ok
      ? ftRes.payload.error.message
      : '读取大客户文件类型树失败。')
  }
  const resolved = resolveGeelyDictionaryIds(basic, ftRes.payload.data as FileTypeTreeSnapshot)
  if (!resolved.ok) {
    throw new Error(`大客户字典缺少：${resolved.missing.join('、')}`)
  }
  return resolved
}

async function runPreflightCheck(): Promise<void> {
  if (runningPreflight.value) return
  errorMessage.value = ''
  statusMessage.value = ''

  const targets = items.value.filter(item => !item.skip && item.caseNumber)
  if (targets.length === 0) {
    errorMessage.value = '请先粘贴包含标准文号（JLxxxxxx）的吉利委托邮件内容。'
    return
  }

  if (!isConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接已登录的大客户 EASY 账号。'
    return
  }

  const token = ++runToken
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller

  runningPreflight.value = true
  doneCount.value = 0
  totalCount.value = targets.length

  try {
    const resolved = await loadLargeDictionaries()
    if (disposed || token !== runToken || controller.signal.aborted) return
    dictInfo.value = resolved

    const pool = new PermitPool(CONCURRENCY)
    await Promise.all(targets.map(async target => {
      target.checkStatus = 'checking'
      target.checkMessage = '查重中...'
      try {
        const res = await pool.run(() => bridge.request({
          type: MessageType.SearchFiles,
          payload: {
            query: {
              resolvedFields: {
                case_type: resolved.patentCaseTypeId,
                case_volume_customer: target.caseNumber
              },
              pageIndex: 1,
              pageSize: 10
            },
            timeoutMs: 60_000,
            batch: true
          }
        }, controller.signal), controller.signal)

        if (disposed || token !== runToken || controller.signal.aborted) return
        if (res.type === MessageType.Error) {
          target.checkStatus = 'error'
          target.checkMessage = res.payload.message
        } else if (res.type === MessageType.SearchFilesResult && res.payload.ok) {
          const total = res.payload.data.total
          target.existingCount = total
          if (total > 0) {
            target.checkStatus = 'exists'
            target.checkMessage = `已存在 ${total} 条文件`
          } else {
            target.checkStatus = 'available'
            target.checkMessage = '未建案，可新建'
          }
        } else {
          target.checkStatus = 'error'
          target.checkMessage = res.type === MessageType.SearchFilesResult && !res.payload.ok
            ? res.payload.error.message
            : '查重响应异常'
        }
      } catch (err) {
        if (disposed || token !== runToken || controller.signal.aborted) return
        target.checkStatus = 'error'
        target.checkMessage = err instanceof Error ? err.message : String(err)
      } finally {
        if (!disposed && token === runToken) doneCount.value += 1
      }
    }))

    if (!disposed && token === runToken) {
      const existsCount = items.value.filter(i => i.checkStatus === 'exists').length
      const availCount = items.value.filter(i => i.checkStatus === 'available').length
      syncDefaultSelection()
      statusMessage.value = `字典预检与查重完成：可新建 ${availCount} 件，库中已存在 ${existsCount} 件。`
    }
  } catch (err) {
    if (!disposed && token === runToken) {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (activeController === controller) activeController = null
    if (!disposed && token === runToken) runningPreflight.value = false
  }
}

function stopPreflight(): void {
  if (!runningPreflight.value) return
  runToken += 1
  activeController?.abort()
  runningPreflight.value = false
  statusMessage.value = '已停止查重。'
}

const summary = computed(() => {
  let ready = 0
  let skipped = 0
  let exists = 0
  let warn = 0
  for (const item of items.value) {
    if (item.skip) skipped += 1
    else ready += 1
    if (item.checkStatus === 'exists') exists += 1
    if (item.warnings.length > 0) warn += 1
  }
  return { total: items.value.length, ready, skipped, exists, warn }
})

function exportExcel(): void {
  if (!items.value.length) return
  const sheets = buildGeelyWorkbookSheets(items.value)
  const today = new Date()
  const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  downloadXlsxSheets(sheets, `吉利新建提案核对清单_${stamp}.xlsx`)
}

const selectedTargets = computed(() =>
  items.value.filter(item => selectedIds.value.has(item.id) && !item.skip && Boolean(item.caseNumber) && Boolean(item.patentName))
)

async function runBatchCreateProposals(): Promise<void> {
  if (runningCreate.value || runningPreflight.value) return
  errorMessage.value = ''
  statusMessage.value = ''

  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先在系统设置打开「写开关」后再执行建案写入。'
    return
  }
  if (!isConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接已登录的大客户 EASY 账号。'
    return
  }
  const targets = selectedTargets.value
  if (!targets.length) {
    errorMessage.value = '请至少勾选 1 件包含文号和专利名称的待建案件。'
    return
  }

  const confirmed = await confirmDialog({
    title: `确认批量新建 ${targets.length} 件吉利提案？`,
    message: [
      `目标站点：${connectedText.value}`,
      `建案文号：${targets.map(t => t.caseNumber).join('、')}`,
      `交底书附件：${selectedUploadFile.value ? selectedUploadFile.value.name : '未选择（仅建案，不上传交底书）'}`,
    ].join('\n'),
    confirmLabel: '开始自动建案',
  })
  if (!confirmed) return

  runningCreate.value = true
  createStopRequested = false
  createDoneCount.value = 0
  createTotalCount.value = targets.length

  const uploadPayload: GeelyUploadFilePayload | null = selectedUploadFile.value
    ? {
        name: selectedUploadFile.value.name,
        mimeType: selectedUploadFile.value.mimeType,
        base64: selectedUploadFile.value.base64,
      }
    : null

  let success = 0
  let failed = 0
  try {
    for (const item of targets) {
      if (disposed || createStopRequested) break
      const submitPayload = toGeelySubmitPayload(item, dictInfo.value)
      try {
        const res = await executeGeelyProposal({
          item: submitPayload,
          uploadFile: uploadPayload,
        })
        if (res.receipt) {
          receipts.value = { ...receipts.value, [item.id]: res.receipt }
        }
        if (res.ok && res.receipt?.status === 'created') {
          success += 1
        } else {
          failed += 1
        }
      } catch (err) {
        failed += 1
        const msg = err instanceof Error ? err.message : String(err)
        receipts.value = {
          ...receipts.value,
          [item.id]: {
            caseNumber: item.caseNumber,
            status: 'failed',
            steps: [],
            finishedAt: new Date().toISOString(),
            error: msg,
          },
        }
      }
      createDoneCount.value += 1
    }
    statusMessage.value = createStopRequested
      ? `已停止建案：成功 ${success} 件，失败 ${failed} 件。`
      : `吉利自动建案结束：成功 ${success} 件，失败 ${failed} 件。`
  } finally {
    runningCreate.value = false
  }
}

function stopBatchCreate(): void {
  if (!runningCreate.value) return
  createStopRequested = true
}
</script>

<template>
  <div class="geely-page">
    <section class="panel-card">
      <div class="card-head">
        <div>
          <h2>1. 大客户系统连接与委托邮件解析</h2>
          <p class="muted">纯只读核对：粘贴一封或多封吉利委托邮件正文，自动推导绝限、流程、代理人与备注，并支持 6 路并发查重。</p>
        </div>
        <div class="head-status">
          <span class="status-pill" :class="isConnected ? 'ok' : 'warn'">
            {{ connectedText }}
          </span>
        </div>
      </div>

      <div v-if="dictInfo" class="resolved-tags">
        <span>专利类型ID：{{ dictInfo.patentCaseTypeId }}</span>
        <span>文件类型：{{ dictInfo.fileTypeJiaodiName }}</span>
        <span>流程字典：{{ Object.keys(dictInfo.procIds).join(' / ') }}</span>
        <span :class="writeSwitchOpen ? 'pill-on' : 'pill-off'">写开关：{{ writeSwitchOpen ? '已开启' : '已关闭' }}</span>
      </div>

      <div class="exmail-bar">
        <div class="exmail-row">
          <label class="field-inline">
            <span>企业邮标签</span>
            <select v-model="selectedExmailTabId" class="compact-select" :disabled="fetchingMails || runningCreate">
              <option :value="null">-- 请先打开 exmail.qq.com --</option>
              <option v-for="tab in exmailTabs" :key="tab.id" :value="tab.id">{{ tab.title }}</option>
            </select>
          </label>
          <button type="button" class="btn-chip" :disabled="fetchingMails || runningCreate" @click="refreshExmailTabs">
            刷新邮箱标签
          </button>
          <label class="field-inline">
            <span>关键词</span>
            <input v-model="mailKeyword" type="text" class="compact-input" :disabled="fetchingMails || runningCreate">
          </label>
          <label class="field-inline">
            <span>发件人</span>
            <input v-model="senderFilter" type="text" class="compact-input" :disabled="fetchingMails || runningCreate">
          </label>
        </div>
        <div class="exmail-row">
          <textarea
            v-model="caseNumbersInput"
            class="case-input"
            rows="2"
            placeholder="输入待抓取文号（如 JL264960、JL264936，支持换行/逗号/空格分隔），点击右侧按钮自动从腾讯企业邮提取委托正文..."
            :disabled="fetchingMails || runningCreate"
          />
          <button
            type="button"
            class="btn-secondary"
            :disabled="fetchingMails || runningCreate"
            @click="fetchMailsFromExmail"
          >
            {{ fetchingMails ? '正在抓取企业邮...' : '从企业邮抓取委托邮件' }}
          </button>
        </div>
        <div class="exmail-row">
          <label class="upload-label">
            <span>技术交底书附件（自动取最新 .xlsx/.xls）：</span>
            <input type="file" accept=".xlsx,.xls" multiple :disabled="runningCreate" @change="onExcelFilesSelected">
          </label>
          <span v-if="selectedUploadFile" class="upload-pill">
            已选：{{ selectedUploadFile.name }} ({{ (selectedUploadFile.size / 1024).toFixed(1) }} KB)
          </span>
          <button v-if="selectedUploadFile" type="button" class="btn-link" :disabled="runningCreate" @click="clearUploadFile">
            清空附件
          </button>
        </div>
      </div>

      <textarea
        v-model="rawMailText"
        class="mail-textarea"
        rows="7"
        placeholder="请在此粘贴吉利委托邮件内容（多封可用 --- 分隔，或直接连同「主题：JLxxxxxx...」连续粘贴）..."
      />

      <div class="action-bar">
        <div class="left-actions">
          <button type="button" class="btn-chip" :disabled="runningPreflight" @click="fillSampleMail">
            填入示例邮件
          </button>
          <button type="button" class="btn-chip" :disabled="runningPreflight || !rawMailText" @click="clearAll">
            清空内容
          </button>
        </div>
        <div class="right-actions">
          <button
            v-if="!runningPreflight"
            type="button"
            class="btn-primary"
            :disabled="summary.ready === 0"
            @click="runPreflightCheck"
          >
            字典预检 & 6 路并发查重
          </button>
          <button v-else type="button" class="btn-danger" @click="stopPreflight">
            停止查重
          </button>
          <button
            type="button"
            class="btn-secondary"
            :disabled="items.length === 0"
            @click="exportExcel"
          >
            导出核对清单 (.xlsx)
          </button>
          <button
            v-if="!runningCreate"
            type="button"
            class="btn-primary"
            :disabled="selectedTargets.length === 0 || runningPreflight"
            @click="runBatchCreateProposals"
          >
            开始批量自动建案 ({{ selectedTargets.length }})
          </button>
          <button v-else type="button" class="btn-danger" @click="stopBatchCreate">
            停止建案
          </button>
        </div>
      </div>

      <p v-if="errorMessage" class="notice-error">{{ errorMessage }}</p>
      <p v-else-if="statusMessage" class="notice-info">{{ statusMessage }}</p>
    </section>

    <section v-if="items.length > 0" class="panel-card">
      <div class="card-head">
        <div class="summary-strip">
          <div class="stat-item">
            <span class="stat-label">解析总数</span>
            <strong>{{ summary.total }}</strong>
          </div>
          <div class="stat-item">
            <span class="stat-label">可建案</span>
            <strong class="ok">{{ summary.ready }}</strong>
          </div>
          <div class="stat-item">
            <span class="stat-label">特殊后缀跳过</span>
            <strong>{{ summary.skipped }}</strong>
          </div>
          <div class="stat-item">
            <span class="stat-label">库中已存在</span>
            <strong class="bad">{{ summary.exists }}</strong>
          </div>
          <div class="stat-item">
            <span class="stat-label">缺项提醒</span>
            <strong class="warn">{{ summary.warn }}</strong>
          </div>
        </div>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>建案</th>
              <th>客户文号</th>
              <th>专利名称</th>
              <th>专利类型</th>
              <th>IPR经办人</th>
              <th>技术联系人</th>
              <th>发明人</th>
              <th>承办代理人</th>
              <th>流程分配</th>
              <th>计算绝限</th>
              <th>查重状态</th>
              <th>建案回执</th>
              <th>备注 / 提醒</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="item in items"
              :key="item.id"
              :class="{ 'row-skip': item.skip, 'row-exists': item.checkStatus === 'exists' }"
            >
              <td>
                <input
                  type="checkbox"
                  :checked="selectedIds.has(item.id)"
                  :disabled="item.skip || !item.caseNumber || !item.patentName || runningCreate"
                  @change="toggleSelectItem(item.id)"
                >
              </td>
              <td class="mono">{{ item.caseNumber || '—' }}</td>
              <td class="col-wide" :title="item.patentName">{{ item.patentName || '—' }}</td>
              <td>{{ item.patentType }}</td>
              <td>{{ item.engineer.name || '—' }}</td>
              <td>{{ item.technical.name || '—' }}</td>
              <td class="col-mid" :title="item.inventorNames.join('、')">{{ item.inventorNames.join('、') || '—' }}</td>
              <td>{{ item.resolvedAgent }}</td>
              <td>{{ item.procMode.procName }}</td>
              <td class="mono">{{ item.dueDate }}</td>
              <td>
                <span
                  class="flag-pill"
                  :class="item.checkStatus === 'available' ? 'ok' : item.checkStatus === 'exists' || item.checkStatus === 'error' ? 'bad' : 'neutral'"
                >
                  {{ item.checkMessage }}
                </span>
              </td>
              <td>
                <span
                  v-if="receipts[item.id]"
                  class="flag-pill"
                  :class="receipts[item.id].status === 'created' ? 'ok' : 'bad'"
                  :title="receipts[item.id].steps.map(s => `${s.name}:${s.ok ? '成功' : '失败'}`).join(' | ') || receipts[item.id].error"
                >
                  {{ receipts[item.id].status === 'created' ? '建案成功' : receipts[item.id].status === 'already_submitted' ? '已提交拦截' : `失败: ${receipts[item.id].error || ''}` }}
                </span>
                <span v-else class="flag-pill neutral">待执行</span>
              </td>
              <td class="col-wide" :title="item.remark || item.warnings.join('；')">
                {{ item.skip ? item.skipReason : (item.warnings.length ? item.warnings.join('；') : (item.remark.replace(/\n/g, ' | ') || '完整')) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<style scoped>
.geely-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.panel-card {
  background: var(--surface-card, #fff);
  border: 1px solid var(--border-subtle, #e2e8f0);
  border-radius: 14px;
  padding: 16px 20px;
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.card-head h2 {
  margin: 0;
  font-size: 16px;
}
.muted {
  color: var(--text-muted, #64748b);
  font-size: 13px;
  margin: 4px 0 0;
}
.head-status {
  display: flex;
  align-items: center;
  gap: 8px;
}
.status-pill {
  font-size: 12px;
  padding: 3px 10px;
  border-radius: 999px;
  white-space: nowrap;
}
.status-pill.ok {
  background: #dcfce7;
  color: #166534;
}
.status-pill.warn {
  background: #fef3c7;
  color: #92400e;
}
.resolved-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 11px;
  color: var(--text-muted, #475569);
}
.resolved-tags span {
  background: var(--surface-subtle, #f1f5f9);
  padding: 2px 8px;
  border-radius: 4px;
}
.mail-textarea {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--border-subtle, #cbd5e1);
  border-radius: 10px;
  padding: 10px 12px;
  font-size: 13px;
  line-height: 1.5;
  resize: vertical;
  font-family: inherit;
}
.action-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 12px;
}
.left-actions,
.right-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.btn-primary,
.btn-secondary,
.btn-danger,
.btn-chip,
.btn-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  flex-shrink: 0;
  line-height: 1.4;
  min-height: 34px;
  box-sizing: border-box;
  border-radius: 8px;
  cursor: pointer;
  font-size: 13px;
  border: 1px solid transparent;
}
.btn-primary {
  background: var(--accent, #2563eb);
  color: #fff;
  padding: 6px 16px;
}
.btn-primary:disabled,
.btn-secondary:disabled,
.btn-chip:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.btn-secondary {
  background: var(--surface-subtle, #f1f5f9);
  border-color: var(--border-subtle, #cbd5e1);
  color: inherit;
  padding: 6px 14px;
}
.btn-danger {
  background: #dc2626;
  color: #fff;
  padding: 6px 16px;
}
.btn-chip {
  background: var(--surface-subtle, #f8fafc);
  border-color: var(--border-subtle, #cbd5e1);
  color: inherit;
  padding: 6px 12px;
}
.btn-link {
  min-height: 26px;
  background: transparent;
  color: var(--accent, #2563eb);
  padding: 2px 8px;
}
.notice-error {
  margin: 10px 0 0;
  color: #b91c1c;
  font-size: 13px;
}
.notice-info {
  margin: 10px 0 0;
  color: #0369a1;
  font-size: 13px;
}
.summary-strip {
  display: flex;
  gap: 20px;
  flex-wrap: wrap;
}
.stat-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.stat-label {
  font-size: 12px;
  color: var(--text-muted, #64748b);
}
.stat-item strong {
  font-size: 18px;
}
.stat-item strong.ok {
  color: #15803d;
}
.stat-item strong.bad {
  color: #dc2626;
}
.stat-item strong.warn {
  color: #b45309;
}
.table-wrap {
  overflow: auto;
  max-height: 520px;
  border: 1px solid var(--border-subtle, #e2e8f0);
  border-radius: 10px;
}
.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.data-table th,
.data-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--border-subtle, #e2e8f0);
  text-align: left;
  white-space: nowrap;
}
.data-table th {
  position: sticky;
  top: 0;
  background: var(--surface-subtle, #f8fafc);
  z-index: 1;
}
.row-skip {
  opacity: 0.65;
  background: #f8fafc;
}
.row-exists {
  background: #fef2f2;
}
.col-wide {
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.col-mid {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.flag-pill {
  display: inline-block;
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 600;
}
.flag-pill.ok {
  background: #dcfce7;
  color: #166534;
}
.flag-pill.bad {
  background: #fee2e2;
  color: #b91c1c;
}
.flag-pill.neutral {
  background: #f1f5f9;
  color: #475569;
}
.exmail-bar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--surface-subtle, #f8fafc);
  border: 1px solid var(--border-subtle, #e2e8f0);
}
.exmail-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.field-inline {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}
.compact-select,
.compact-input {
  border: 1px solid var(--border-subtle, #cbd5e1);
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
  min-height: 28px;
  background: #fff;
}
.case-input {
  flex: 1;
  min-width: 240px;
  border: 1px solid var(--border-subtle, #cbd5e1);
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.upload-label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.upload-pill {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 6px;
  background: #dcfce7;
  color: #166534;
}
.pill-on {
  background: #dcfce7 !important;
  color: #166534;
}
.pill-off {
  background: #fee2e2 !important;
  color: #b91c1c;
}
</style>
