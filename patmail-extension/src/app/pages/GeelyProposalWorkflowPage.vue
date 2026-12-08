<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { BasicDataSnapshot, FileTypeTreeSnapshot } from '../../api/dictionaries/types'
import { downloadXlsxSheets } from '../../customer/xlsx-table'
import { scopeFromConnection } from '../../shared/connection'
import { MessageType, type MessageBridge } from '../../shared/message'
import { PermitPool } from '../../utils/permit-pool'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import { createWorkflowBridge } from '../services/full-page-bridge'
import {
  buildGeelyWorkbookSheets,
  parseGeelyMailBatch,
  resolveGeelyDictionaryIds,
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

const rawMailText = ref('')
const items = ref<GeelyProposalItem[]>([])
const dictInfo = ref<GeelyDictionaryResolution | null>(null)
const runningPreflight = ref(false)
const doneCount = ref(0)
const totalCount = ref(0)
const statusMessage = ref('')
const errorMessage = ref('')

let disposed = false
let runToken = 0
let activeController: AbortController | null = null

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
})

onMounted(() => {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved) rawMailText.value = saved
  } catch {
    // ignore
  }
})

onBeforeUnmount(() => {
  disposed = true
  runToken += 1
  activeController?.abort()
  activeController = null
})

const topProgress = computed<TopProgress>(() => {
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
              <th>备注 / 提醒</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="item in items"
              :key="item.id"
              :class="{ 'row-skip': item.skip, 'row-exists': item.checkStatus === 'exists' }"
            >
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
</style>
