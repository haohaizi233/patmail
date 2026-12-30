<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import DualEasyModeBar from '../components/DualEasyModeBar.vue'
import { downloadEasyPdfBytes, isPdfBytes } from '../../api/qihu360-easy-pdf'
import { sha256Hex } from '../../automation/sha256'
import { readTabularFileSheets, TABULAR_FILE_ACCEPT } from '../../customer/tabular-import'
import { downloadXlsxRows } from '../../customer/xlsx-table'
import { createRecoveryClient } from '../../recovery/client'
import { originsForMode, type CustomerMode } from '../../settings/customer-mode'
import { useWriteSwitch } from '../../settings/use-write-switch'
import type { ExpectedAccountScope } from '../../shared/connection'
import { isLawRemarkPdfLaws, LAW_REMARKS_MAX_CASES, LAW_REMARKS_WORKFLOW_ID, type LawRemarkRow, type LawRemarkStatus } from '../../shared/law-remarks'
import { MessageType } from '../../shared/message'
import {
  appendMissingLaws,
  chunkLawRemarkVolumes,
  classifyLawRemarkGuardReason,
  LAW_REMARKS_CONCURRENCY,
  lawRemarksDeskScope,
  lawRemarkVolumesFromSheet,
  normalizeLawRemark,
  parseLawRemarkDeskSnapshot,
  parseLawRemarkVolumes,
  runLawRemarkPipeline,
  type LawRemarkDeskPhase,
  type LawRemarkDeskSnapshot,
  type LawRemarkGuardCategory,
  type LawRemarkStatusFilter,
} from '../../workflow/law-remarks'
import { extractCheckedOaLawsFromPdfBytes } from '../../workflow/oa-pdf-laws'
import { useDualEasySystems } from '../composables/useDualEasySystems'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { confirmDialog } from '../dialog'
import { createWorkflowBridge } from '../services/full-page-bridge'

const props = withDefaults(defineProps<{ isActive?: boolean }>(), { isActive: true })

const { open: writeOpen } = useWriteSwitch()
const recovery = createRecoveryClient()
const bridges: Record<CustomerMode, ReturnType<typeof createWorkflowBridge>> = {
  large: createWorkflowBridge(LAW_REMARKS_WORKFLOW_ID, 'large'),
  sme: createWorkflowBridge(LAW_REMARKS_WORKFLOW_ID, 'sme'),
}
const text = ref('')
const rows = ref<LawRemarkRow[]>([])
const scope = ref<ExpectedAccountScope | null>(null)
const selected = ref<string[]>([])
const busy = ref('')
const notice = ref('')
const progress = ref('')
const phase = ref<LawRemarkDeskPhase>('idle')
const progressDone = ref(0)
const progressTotal = ref(0)
const progressDetail = ref('')
const progressDismissed = ref(false)
const stopRequested = ref(false)
const statusFilter = ref<LawRemarkStatusFilter>('all')
const dualEasy = useDualEasySystems({
  isActive: () => props.isActive,
  isBusy: () => Boolean(busy.value),
  storageKey: 'patmail.lawRemarks.selectedMode.v1',
})

const WAL_SAVE_DELAY_MS = 400
let walSaveTimer: ReturnType<typeof setTimeout> | undefined
let hydrated = false
let hydrating = false
let disposed = false
let lastHydratedScope = ''

interface ModeCachedState {
  text: string
  rows: LawRemarkRow[]
  scope: ExpectedAccountScope | null
  selected: string[]
  notice: string
  statusFilter: LawRemarkStatusFilter
  phase: LawRemarkDeskPhase
  progressDone: number
  progressTotal: number
  progressDetail: string
}
const modeStateCache = new Map<CustomerMode, ModeCachedState>()

function captureModeState(): ModeCachedState {
  return {
    text: text.value,
    rows: rows.value.map(row => ({
      ...row,
      target: row.target ? { ...row.target } : undefined,
      pdfRef: row.pdfRef ? { ...row.pdfRef } : undefined,
      pdfLaws: row.pdfLaws ? [...row.pdfLaws] : undefined,
    })),
    scope: scope.value ? { ...scope.value } : null,
    selected: [...selected.value],
    notice: notice.value,
    statusFilter: statusFilter.value,
    phase: phase.value,
    progressDone: progressDone.value,
    progressTotal: progressTotal.value,
    progressDetail: progressDetail.value,
  }
}

function saveModeState(mode: CustomerMode): void {
  modeStateCache.set(mode, captureModeState())
}

function restoreModeState(mode: CustomerMode): void {
  const cached = modeStateCache.get(mode)
  if (!cached) {
    text.value = ''
    rows.value = []
    scope.value = null
    selected.value = []
    notice.value = ''
    statusFilter.value = 'all'
    phase.value = 'idle'
    progressDone.value = 0
    progressTotal.value = 0
    progressDetail.value = ''
    progressDismissed.value = false
    return
  }
  text.value = cached.text
  rows.value = cached.rows
  scope.value = cached.scope
  selected.value = cached.selected
  notice.value = cached.notice
  statusFilter.value = cached.statusFilter
  phase.value = cached.phase
  progressDone.value = cached.progressDone
  progressTotal.value = cached.progressTotal
  progressDetail.value = cached.progressDetail
  progressDismissed.value = false
}

function currentDeskOrigin(mode: CustomerMode): string {
  return dualEasy.scopeForMode(mode)?.easyOrigin
    || dualEasy.dualStatus.value?.[mode]?.origin
    || originsForMode(mode)[0]
    || ''
}

function currentDeskOperator(mode: CustomerMode): string {
  return dualEasy.scopeForMode(mode)?.operatorId || ''
}

function currentDeskScope(mode: CustomerMode = dualEasy.selectedMode.value): string {
  return lawRemarksDeskScope(currentDeskOrigin(mode), currentDeskOperator(mode), mode)
}

function buildDeskSnapshot(mode: CustomerMode, state: ModeCachedState): LawRemarkDeskSnapshot {
  return {
    version: 1,
    savedAt: Date.now(),
    mode,
    text: state.text,
    rows: state.rows,
    selected: state.selected,
    statusFilter: state.statusFilter,
    scope: state.scope,
    phase: state.phase,
    progressDone: state.progressDone,
    progressTotal: state.progressTotal,
    notice: state.notice,
  }
}

async function flushWalNow(mode: CustomerMode = dualEasy.selectedMode.value): Promise<void> {
  if (!hydrated || hydrating) return
  if (walSaveTimer !== undefined) {
    clearTimeout(walSaveTimer)
    walSaveTimer = undefined
  }
  const state = mode === dualEasy.selectedMode.value ? captureModeState() : modeStateCache.get(mode)
  if (!state) return
  if (mode === dualEasy.selectedMode.value) modeStateCache.set(mode, state)
  if (!state.text && !state.rows.length && !state.notice) return
  await recovery.put('workflow-desk', currentDeskScope(mode), buildDeskSnapshot(mode, state)).catch(() => {})
}

function scheduleWalSave(): void {
  if (!hydrated || hydrating || disposed) return
  if (walSaveTimer !== undefined) clearTimeout(walSaveTimer)
  walSaveTimer = setTimeout(() => {
    walSaveTimer = undefined
    void flushWalNow()
  }, WAL_SAVE_DELAY_MS)
}

function applyDeskSnapshot(snap: LawRemarkDeskSnapshot): void {
  text.value = snap.text
  rows.value = snap.rows
  scope.value = snap.scope
  selected.value = snap.selected
  statusFilter.value = snap.statusFilter
  progressDone.value = snap.progressDone
  progressTotal.value = snap.progressTotal
  progressDismissed.value = false
  if (snap.phase === 'preflighting' || snap.phase === 'writing' || snap.phase === 'verifying') {
    phase.value = 'paused'
    notice.value = `已从 WAL 恢复上次中断的现场（已完成 ${snap.progressDone} / ${snap.progressTotal || snap.rows.length} 件），可点击继续预检或回读核验。`
    progressDetail.value = notice.value
  } else {
    phase.value = snap.phase
    notice.value = snap.notice || (snap.rows.length ? `已从 WAL 恢复 ${snap.rows.length} 件案件现场。` : '')
    progressDetail.value = ''
  }
  saveModeState(dualEasy.selectedMode.value)
}

async function hydrateFromWal(force = false, mode: CustomerMode = dualEasy.selectedMode.value): Promise<void> {
  const deskScope = currentDeskScope(mode)
  if (!force && hydrated && deskScope === lastHydratedScope) return
  hydrating = true
  try {
    let raw = await recovery.get('workflow-desk', deskScope).catch(() => null)
    let snap = parseLawRemarkDeskSnapshot(raw)
    if (!snap && currentDeskOperator(mode)) {
      const fallback = lawRemarksDeskScope(currentDeskOrigin(mode), '', mode)
      if (fallback !== deskScope) {
        raw = await recovery.get('workflow-desk', fallback).catch(() => null)
        snap = parseLawRemarkDeskSnapshot(raw)
      }
    }
    if (disposed || mode !== dualEasy.selectedMode.value) return
    lastHydratedScope = deskScope
    hydrated = true
    if (!snap) return
    const hasLocalUnsaved = Boolean(text.value.trim() || rows.value.length)
    if (!force && hasLocalUnsaved) return
    applyDeskSnapshot(snap)
  } finally {
    hydrating = false
  }
}

async function clearDesk(): Promise<void> {
  if (busy.value) return
  const mode = dualEasy.selectedMode.value
  text.value = ''
  rows.value = []
  scope.value = null
  selected.value = []
  notice.value = ''
  statusFilter.value = 'all'
  phase.value = 'idle'
  progressDone.value = 0
  progressTotal.value = 0
  progressDetail.value = ''
  progressDismissed.value = false
  modeStateCache.delete(mode)
  const primaryScope = currentDeskScope(mode)
  await recovery.forget('workflow-desk', primaryScope).catch(() => {})
  if (currentDeskOperator(mode)) {
    await recovery.forget('workflow-desk', lawRemarksDeskScope(currentDeskOrigin(mode), '', mode)).catch(() => {})
  }
}

async function handleSwitchMode(mode: CustomerMode): Promise<void> {
  if (busy.value || mode === dualEasy.selectedMode.value) return
  const prev = dualEasy.selectedMode.value
  saveModeState(prev)
  void flushWalNow(prev)
  await dualEasy.switchMode(mode)
  if (modeStateCache.has(mode)) {
    restoreModeState(mode)
    lastHydratedScope = currentDeskScope(mode)
    return
  }
  restoreModeState(mode)
  await hydrateFromWal(true, mode)
}

function scopeMatches(current: ExpectedAccountScope | null, expected: ExpectedAccountScope | null): boolean {
  if (!current || !expected) return false
  return current.easyOrigin === expected.easyOrigin &&
    current.easyTabId === expected.easyTabId &&
    current.operatorId.toLowerCase() === expected.operatorId.toLowerCase()
}

const currentScope = computed(() => dualEasy.scopeForMode(dualEasy.selectedMode.value))
const connected = computed(() => !!currentScope.value)
const canUsePreview = computed(() => scopeMatches(currentScope.value, scope.value))
const ready = computed(() => rows.value.filter(row => row.status === 'ready' && selected.value.includes(rowKey(row))))
const pending = computed(() => rows.value.filter(row => row.status === 'pending' && row.target))
const retryable = computed(() => rows.value.filter(row => ['queued', 'failed', 'stale'].includes(row.status)))
const hasQueuedRows = computed(() => rows.value.some(row => row.status === 'queued'))
const confirmedStatuses: readonly LawRemarkStatus[] = ['saved', 'verified', 'already-present']
const unfinished = computed(() => rows.value.filter(row => !confirmedStatuses.includes(row.status)))
const counts = computed(() => ({
  ready: rows.value.filter(row => row.status === 'ready').length,
  guarded: rows.value.filter(row => row.status === 'unsupported').length,
  done: rows.value.length - unfinished.value.length,
  issue: rows.value.filter(row => ['not-found', 'ambiguous', 'no-process', 'no-laws', 'stale', 'pending', 'failed'].includes(row.status)).length,
}))
const filteredRows = computed(() => {
  if (statusFilter.value === 'ready') return rows.value.filter(row => row.status === 'ready')
  if (statusFilter.value === 'guarded') return rows.value.filter(row => row.status === 'unsupported')
  if (statusFilter.value === 'done') return rows.value.filter(row => confirmedStatuses.includes(row.status))
  if (statusFilter.value === 'issue') return rows.value.filter(row => ['not-found', 'ambiguous', 'no-process', 'no-laws', 'stale', 'pending', 'failed'].includes(row.status)).length ? rows.value.filter(row => ['not-found', 'ambiguous', 'no-process', 'no-laws', 'stale', 'pending', 'failed'].includes(row.status)) : []
  return rows.value
})
const progressView = computed<TopProgress>(() => {
  if (progressDismissed.value && !busy.value) {
    return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
  }
  const total = progressTotal.value
  const done = Math.min(progressDone.value, total)
  if (busy.value) {
    const percent = total > 0 ? Math.min(99, Math.max(5, Math.round((done / total) * 100))) : 5
    const label = phase.value === 'preflighting'
      ? '引用法条 · 正在预检'
      : phase.value === 'verifying'
        ? '引用法条 · 回读核验'
        : '引用法条 · 批量写入'
    return {
      visible: true,
      done,
      total: Math.max(1, total),
      percent,
      eta: '',
      status: 'run',
      label,
      summary: progress.value || `${done} / ${total}`,
      detail: progressDetail.value || `${dualEasy.selectedMode.value === 'large' ? '大客户' : '中小客户'} · WAL 实时保护中`,
    }
  }
  if (phase.value === 'paused' && total > 0) {
    const percent = Math.min(99, Math.round((done / total) * 100))
    return {
      visible: true,
      done,
      total,
      percent,
      eta: '',
      status: 'hold',
      label: '引用法条 · 已暂停/待续跑',
      summary: `已完成 ${done} / ${total} 件`,
      detail: notice.value || '现场已由 WAL 保存，可随时继续',
      onDismiss: () => { progressDismissed.value = true },
    }
  }
  if (phase.value === 'done' && total > 0) {
    return {
      visible: true,
      done: total,
      total,
      percent: 100,
      eta: '',
      status: 'done',
      label: '引用法条 · 处理完成',
      summary: `共 ${rows.value.length} 件 · 可写 ${counts.value.ready} · 已确认 ${counts.value.done} · 待核验 ${pending.value.length}`,
      detail: notice.value || '现场已保存到 WAL',
      onDismiss: () => { progressDismissed.value = true },
    }
  }
  return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
})
useTopProgress(progressView, computed(() => props.isActive))
const guardLabels: Record<LawRemarkGuardCategory, string> = {
  closed: '已结案拦截',
  'reviewed-or-order': '已审核/订单拦截',
  'format-limit': '格式/长度受限',
  other: '安全拦截',
}
const labels: Record<LawRemarkStatus, string> = {
  queued: '待预检', ready: '可写入', 'not-found': '未找到案件', ambiguous: '案件待确认', 'no-process': '无处理事项',
  'no-laws': '无法条', 'already-present': '备注已有', unsupported: '需检查', saved: '写入成功',
  verified: '回读确认', stale: '需重新预检', pending: '待核验', failed: '失败'
}

function rowKey(row: LawRemarkRow): string {
  return row.procId ? `proc:${row.procId.toLowerCase()}` : row.volume
}

function replacePreview(volume: string, results: LawRemarkRow[]): void {
  const previous = rows.value.filter(row => row.volume === volume)
  const next = new Map(results.map(row => [rowKey(row), row]))
  const readFailed = results.some(row => !row.procId && row.status === 'failed')
  for (const row of previous) {
    if (row.status === 'pending' || row.status === 'saved' || row.status === 'verified' ||
        (readFailed && row.procId)) next.set(rowKey(row), row)
  }
  const previousKeys = new Map(previous.map(row => [rowKey(row), row.status]))
  const checked = new Set(selected.value)
  for (const key of previousKeys.keys()) if (next.get(key)?.status !== 'ready') checked.delete(key)
  for (const [key, row] of next) {
    if (row.status === 'ready' && previousKeys.get(key) !== 'ready') checked.add(key)
  }

  const index = rows.value.findIndex(row => row.volume === volume)
  rows.value.splice(index, previous.length, ...next.values())
  selected.value = [...checked]
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

async function importSheet(event: Event): Promise<void> {
  const input = event.currentTarget as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || busy.value) return
  busy.value = '正在读取表格'
  notice.value = ''
  try {
    const [sheet] = await readTabularFileSheets(file, { maxRows: 10_000 })
    if (sheet.truncated) throw new Error('表格超过 10,000 行上限，请拆分后导入。')
    const volumes = lawRemarkVolumesFromSheet(sheet.rows)
    if (!volumes.length) throw new Error('表格前两行没有可用的「我方文号」或「文号」列。')
    text.value = volumes.join('\n')
    const batchTip = volumes.length > LAW_REMARKS_MAX_CASES
      ? `已导入 ${volumes.length} 个文号，将自动拆分为 ${Math.ceil(volumes.length / LAW_REMARKS_MAX_CASES)} 批处理。`
      : ''
    if (sheet.hiddenRows) notice.value = `已跳过首个工作表中的 ${sheet.hiddenRows} 个隐藏行。${batchTip}`
    else if (batchTip) notice.value = batchTip
    await flushWalNow()
  } catch (error) {
    notice.value = errorText(error, '表格读取失败。')
  } finally {
    busy.value = ''
  }
}

async function enrichRowsWithPdfFallback(
  items: LawRemarkRow[],
  easyOrigin: string,
): Promise<LawRemarkRow[]> {
  const enriched: LawRemarkRow[] = []
  for (const row of items) {
    if (row.status !== 'no-laws' || !row.pdfRef || stopRequested.value) {
      enriched.push(row)
      continue
    }
    const { caseId, procId, fileNo, fileName } = row.pdfRef
    try {
      progressDetail.value = `正在解析通知书 PDF ${row.volume}`
      const doc = await downloadEasyPdfBytes(easyOrigin, fileNo, fileName)
      if (!isPdfBytes(doc.bytes)) {
        enriched.push({ ...row, message: 'EASY 未返回可解析的通知书 PDF，请人工核对。' })
        continue
      }
      const detected = await extractCheckedOaLawsFromPdfBytes(doc.bytes)
      if (!isLawRemarkPdfLaws(detected)) {
        enriched.push({ ...row, message: '来文库与通知书 PDF 均未识别到勾选的引用法条。' })
        continue
      }
      const original = normalizeLawRemark(row.original ?? '')
      const proposed = appendMissingLaws(original, detected)
      if (proposed === original) {
        enriched.push({ ...row, original, proposed, pdfLaws: detected, status: 'already-present', message: 'PDF 识别的引用法条已全部存在。' })
        continue
      }
      if (proposed.includes('\\') || proposed.length > 16_000) {
        enriched.push({ ...row, original, proposed, pdfLaws: detected, status: 'unsupported', message: '备注格式受限，请在 EASY 核对。' })
        continue
      }
      enriched.push({
        ...row,
        original,
        proposed,
        pdfLaws: detected,
        target: { caseId, procId, snapshot: sha256Hex(original), receipt: sha256Hex(proposed) },
        status: 'ready',
        message: '待写入引用法条（已从通知书 PDF 识别）。',
      })
    } catch (error) {
      enriched.push({ ...row, message: `EASY 来文库无法条，且通知书 PDF 解析失败：${errorText(error, '未知错误')}` })
    }
  }
  return enriched
}

async function preflight(retry = false): Promise<void> {
  const mode = dualEasy.selectedMode.value
  const activeBridge = bridges[mode]
  const account = retry ? scope.value : currentScope.value
  if (!account || !scopeMatches(dualEasy.scopeForMode(mode), account) || busy.value) return
  const volumes = retry ? [...new Set(retryable.value.map(row => row.volume))] : parseLawRemarkVolumes(text.value)
  if (!volumes.length) {
    notice.value = '请输入至少 1 个我方文号。'
    return
  }
  if (!retry) {
    scope.value = account
    rows.value = volumes.map(volume => ({ volume, status: 'queued', message: '等待预检。' }))
    selected.value = []
    statusFilter.value = 'all'
  }
  const batches = chunkLawRemarkVolumes(volumes, LAW_REMARKS_MAX_CASES)
  stopRequested.value = false
  progressDismissed.value = false
  phase.value = 'preflighting'
  progressDone.value = 0
  progressTotal.value = volumes.length
  progressDetail.value = ''
  busy.value = '正在预检'
  notice.value = ''
  await flushWalNow(mode)
  let processed = 0
  let paused = false
  let abortError: Error | null = null
  try {
    for (const [batchIdx, batch] of batches.entries()) {
      await runLawRemarkPipeline(
        batch,
        LAW_REMARKS_CONCURRENCY,
        async volume => {
          if (stopRequested.value || abortError) return
          if (!scopeMatches(dualEasy.scopeForMode(mode), account)) {
            abortError = new Error('EASY 连接已变化，请重新预检。')
            return
          }
          progressDetail.value = `正在预检 ${volume}`
          try {
            const reply = await activeBridge.request({ type: MessageType.ReadLawRemark, payload: { volume, expectedScope: account } })
            if (reply.type === MessageType.ReadLawRemarkResult && reply.payload.ok) {
              const enriched = await enrichRowsWithPdfFallback(reply.payload.data, account.easyOrigin)
              replacePreview(volume, enriched)
            } else {
              const message = reply.type === MessageType.ReadLawRemarkResult && !reply.payload.ok ? reply.payload.error.message
                : reply.type === MessageType.Error ? reply.payload.message : 'EASY 未返回预检结果。'
              replacePreview(volume, [{ volume, status: 'failed', message }])
            }
          } catch (error) {
            replacePreview(volume, [{ volume, status: 'failed', message: errorText(error, '预检失败。') }])
          }
          processed += 1
          progressDone.value = processed
          progress.value = batches.length > 1
            ? `第 ${batchIdx + 1}/${batches.length} 批 · ${processed} / ${volumes.length}`
            : `${processed} / ${volumes.length}`
          scheduleWalSave()
        },
        () => stopRequested.value || Boolean(abortError),
      )
      if (abortError) throw abortError
      if (stopRequested.value) {
        paused = true
        phase.value = 'paused'
        notice.value = `预检已暂停（已完成 ${processed} / ${volumes.length} 件），可点击「继续预检」继续剩余文号。`
        await flushWalNow(mode)
        return
      }
    }
    phase.value = 'done'
    notice.value = batches.length > 1
      ? `全部 ${batches.length} 批共 ${volumes.length} 件预检完成。`
      : '预检完成。'
  } catch (error) {
    paused = true
    phase.value = 'paused'
    notice.value = errorText(error, '预检中断。')
  } finally {
    busy.value = ''
    progress.value = ''
    progressDetail.value = ''
    stopRequested.value = false
    if (!paused && phase.value === 'preflighting') phase.value = 'done'
    await flushWalNow(mode)
  }
}

async function submitRow(
  activeBridge: ReturnType<typeof createWorkflowBridge>,
  row: LawRemarkRow,
  account: ExpectedAccountScope,
  verifyOnly: boolean,
): Promise<LawRemarkRow> {
  if (!row.target) return row
  try {
    const reply = await activeBridge.request({
      type: MessageType.WriteLawRemark,
      payload: {
        ...row.target,
        volume: row.volume,
        expectedScope: account,
        verifyOnly,
        ...(row.pdfLaws?.length ? { pdfLaws: row.pdfLaws } : {}),
      }
    })
    if (reply.type === MessageType.WriteLawRemarkResult && reply.payload.ok) return { ...row, ...reply.payload.data }
    const message = reply.type === MessageType.WriteLawRemarkResult && !reply.payload.ok ? reply.payload.error.message
      : reply.type === MessageType.Error ? reply.payload.message : 'EASY 未返回写入结果。'
    return { ...row, status: 'pending', message }
  } catch (error) {
    return { ...row, status: 'pending', message: errorText(error, '写入结果待核验。') }
  }
}

import { executeWorkflowAction } from '../../workflow/runtime/execution-runtime'

async function runWrite(verifyOnly = false): Promise<void> {
  await executeWorkflowAction({
    workflowId: 'lawArticleRemarks',
    completionMode: 'explicit',
    action: async handle => {
      const targetCount = (verifyOnly ? pending.value : ready.value).length
      if (targetCount > 0) handle.recordResult({ outcome: 'detected', count: targetCount })
      await runWriteInner(verifyOnly)
      if (!busy.value && notice.value && notice.value.includes('失败')) {
        handle.fail(new Error(notice.value))
      } else {
        handle.complete({ status: targetCount > 0 ? 'success' : 'no_op' })
      }
    },
  })
}

async function runWriteInner(verifyOnly = false): Promise<void> {
  const mode = dualEasy.selectedMode.value
  const activeBridge = bridges[mode]
  const account = scope.value
  const targets = [...(verifyOnly ? pending.value : ready.value)]
  if (!account || !canUsePreview.value || (!verifyOnly && !writeOpen.value) || !targets.length || busy.value) return
  busy.value = verifyOnly ? '正在核验' : '正在写入'
  notice.value = ''
  progressDismissed.value = false
  let interrupted = false
  try {
    if (!verifyOnly && !(await confirmDialog({
      title: '确认写入引用法条',
      message: `将为 ${targets.length} 条已勾选的处理审查意见补充事项备注。`,
      confirmLabel: '开始写入'
    }))) return
    phase.value = verifyOnly ? 'verifying' : 'writing'
    progressDone.value = 0
    progressTotal.value = targets.length
    progressDetail.value = ''
    await flushWalNow(mode)
    let completed = 0
    let abortError: Error | null = null
    await runLawRemarkPipeline(
      targets,
      LAW_REMARKS_CONCURRENCY,
      async row => {
        if (abortError) return
        if (!scopeMatches(dualEasy.scopeForMode(mode), account) || (!verifyOnly && !writeOpen.value)) {
          abortError = new Error('EASY 连接或写开关已变化，批次已暂停。')
          return
        }
        progressDetail.value = `${verifyOnly ? '正在回读' : '正在写入'} ${row.volume}`
        let result = await submitRow(activeBridge, row, account, verifyOnly)
        if (!verifyOnly && result.status === 'pending' && scopeMatches(dualEasy.scopeForMode(mode), account) && writeOpen.value) {
          result = await submitRow(activeBridge, result, account, true)
        }
        const key = rowKey(row)
        rows.value.splice(rows.value.findIndex(item => rowKey(item) === key), 1, result)
        selected.value = selected.value.filter(value => value !== key)
        completed += 1
        progressDone.value = completed
        progress.value = `${completed} / ${targets.length}`
        scheduleWalSave()
      },
      () => Boolean(abortError),
    )
    if (abortError) throw abortError
    phase.value = 'done'
    notice.value = verifyOnly ? '核验完成。' : '本批执行完成。'
  } catch (error) {
    interrupted = true
    phase.value = 'paused'
    notice.value = errorText(error, '批次已暂停。')
  } finally {
    progress.value = ''
    progressDetail.value = ''
    busy.value = ''
    if (!interrupted && (phase.value === 'writing' || phase.value === 'verifying')) phase.value = 'done'
    await flushWalNow(mode)
  }
}

function exportResults(): void {
  downloadXlsxRows([
    ['我方文号', '处理事项', '案件阶段', '状态', '说明', '原备注', '拟写入备注'],
    ...rows.value.map(row => [row.volume, row.process ?? '', row.stage ?? '', labels[row.status], row.message, row.original ?? '', row.proposed ?? ''])
  ], '引用法条备注核对清单.xlsx', '处理结果')
}

function exportUnfinished(): void {
  downloadXlsxRows([
    ['我方文号', '处理事项', '案件阶段', '状态', '说明'],
    ...unfinished.value.map(row => [row.volume, row.process ?? '', row.stage ?? '', labels[row.status], row.message])
  ], '引用法条未完成文号.xlsx', '未完成文号')
}
function onPageHide(): void {
  void flushWalNow()
}

watch([text, selected, statusFilter], () => {
  scheduleWalSave()
})

watch(currentScope, () => {
  if (!busy.value) void hydrateFromWal(false, dualEasy.selectedMode.value)
})

onMounted(() => {
  void hydrateFromWal(true)
  window.addEventListener('pagehide', onPageHide)
})

onBeforeUnmount(() => {
  disposed = true
  if (walSaveTimer !== undefined) {
    clearTimeout(walSaveTimer)
    walSaveTimer = undefined
  }
  window.removeEventListener('pagehide', onPageHide)
  void flushWalNow()
})
</script>

<template>
  <div class="law-remarks">
    <DualEasyModeBar
      :selected-mode="dualEasy.selectedMode.value"
      :dual-status="dualEasy.dualStatus.value"
      :checking-systems="dualEasy.checkingSystems.value"
      :disabled="!!busy"
      :mode-status-text="dualEasy.modeStatusText"
      :is-mode-ready="dualEasy.isModeReady"
      @switch-mode="mode => void handleSwitchMode(mode)"
      @refresh="void dualEasy.silentCheck()"
      @open-login="mode => void dualEasy.openLogin(mode)"
    />
    <section class="law-card">
      <label class="law-label" for="law-remark-volumes">我方文号</label>
      <textarea id="law-remark-volumes" v-model="text" :disabled="!!busy" rows="5" placeholder="每行一个文号，也可以用逗号分隔" />
      <div class="law-actions">
        <label class="btn btn-ghost law-import" :class="{ 'is-busy': busy }">
          导入表格 (.xlsx / .csv)
          <input type="file" :accept="TABULAR_FILE_ACCEPT" :disabled="!!busy" @change="importSheet" />
        </label>
        <button class="btn btn-primary" :disabled="!!busy || !connected || !text.trim()" @click="preflight()">预检引用法条</button>
        <button v-if="busy === '正在预检'" type="button" class="btn btn-ghost" @click="stopRequested = true">暂停</button>
        <button v-if="text.trim() || rows.length" type="button" class="btn btn-ghost" :disabled="!!busy" @click="void clearDesk()">清空现场</button>
        <span v-if="!connected" class="law-muted">请先连接 EASY</span>
        <span v-else class="law-muted">{{ dualEasy.modeDisplayName(dualEasy.selectedMode.value) || '当前 EASY 账号' }} · 每批 {{ LAW_REMARKS_MAX_CASES }} 件 · {{ LAW_REMARKS_CONCURRENCY }} 路并发</span>
        <span v-if="busy || notice" class="law-status" role="status">{{ busy ? `${busy} ${progress}` : notice }}</span>
      </div>
    </section>

    <section v-if="rows.length" class="law-card">
      <div class="law-results-head">
        <div>
          <h3>预检与写入结果</h3>
          <span class="law-muted">共 {{ rows.length }} 条结果 · 可写 {{ counts.ready }} · 保护拦截 {{ counts.guarded }} · 已确认 {{ counts.done }} · 待核验 {{ pending.length }}</span>
        </div>
        <div class="law-actions">
          <button class="btn btn-ghost" :disabled="!!busy" @click="exportResults">导出结果</button>
          <button v-if="unfinished.length" class="btn btn-ghost" :disabled="!!busy" @click="exportUnfinished">导出未完成文号</button>
          <button v-if="retryable.length" class="btn btn-ghost" :disabled="!!busy || !canUsePreview" @click="preflight(true)">{{ hasQueuedRows ? `继续预检（${retryable.length}）` : '重试预检' }}</button>
          <button v-if="pending.length" class="btn btn-ghost" :disabled="!!busy || !canUsePreview" @click="runWrite(true)">回读核验</button>
          <button class="btn btn-primary" :disabled="!!busy || !canUsePreview || !writeOpen || !ready.length" @click="runWrite()">批量写入（{{ ready.length }}）</button>
        </div>
      </div>
      <div class="law-actions law-filter-bar" role="group" aria-label="结果筛选">
        <button type="button" class="btn btn-ghost" :aria-pressed="statusFilter === 'all'" @click="statusFilter = 'all'">全部（{{ rows.length }}）</button>
        <button type="button" class="btn btn-ghost" :aria-pressed="statusFilter === 'ready'" @click="statusFilter = 'ready'">可写入（{{ counts.ready }}）</button>
        <button v-if="counts.guarded" type="button" class="btn btn-ghost" :aria-pressed="statusFilter === 'guarded'" @click="statusFilter = 'guarded'">保护拦截（{{ counts.guarded }}）</button>
        <button v-if="counts.done" type="button" class="btn btn-ghost" :aria-pressed="statusFilter === 'done'" @click="statusFilter = 'done'">已完成（{{ counts.done }}）</button>
        <button v-if="counts.issue" type="button" class="btn btn-ghost" :aria-pressed="statusFilter === 'issue'" @click="statusFilter = 'issue'">异常（{{ counts.issue }}）</button>
      </div>
      <p v-if="!canUsePreview || !writeOpen" class="law-muted">
        {{ !canUsePreview ? 'EASY 连接已变化，请重新预检。' : '写开关已关闭，可继续预检、回读和导出。' }}
      </p>
      <div class="law-table-scroll">
        <table class="law-table">
          <thead>
            <tr><th scope="col">写入</th><th scope="col">我方文号</th><th scope="col">处理事项</th><th scope="col">案件阶段</th><th scope="col">状态</th><th scope="col">备注核对</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in filteredRows" :key="rowKey(row)">
              <td><input v-model="selected" type="checkbox" :value="rowKey(row)" :disabled="!!busy || row.status !== 'ready' || !canUsePreview" :aria-label="`写入 ${row.volume} ${row.stage || row.process || ''}`" /></td>
              <td class="law-volume">{{ row.volume }}</td>
              <td>{{ row.process || '—' }}</td>
              <td>{{ row.stage || '—' }}</td>
              <td>
                <span class="law-badge" :data-status="row.status">{{ labels[row.status] }}</span>
                <span v-if="row.status === 'unsupported'" class="law-guard-tag">{{ guardLabels[classifyLawRemarkGuardReason(row.message)] }}</span>
              </td>
              <td>
                <details v-if="row.proposed !== undefined">
                  <summary>{{ row.message }}</summary>
                  <dl class="law-notes">
                    <div><dt>原备注</dt><dd>{{ row.original || '（空）' }}</dd></div>
                    <div><dt>拟写入备注</dt><dd>{{ row.proposed || '（空）' }}</dd></div>
                  </dl>
                </details>
                <span v-else>{{ row.message }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<style scoped>
.law-remarks { display: grid; gap: 16px; }
.law-card { padding: 16px; background: var(--surface-card, #fff); border: 1px solid var(--border, #ead9e2); border-radius: 16px; }
.law-label { display: block; margin-bottom: 8px; font-weight: 700; }
textarea { display: block; width: 100%; resize: vertical; padding: 10px 12px; border: 1px solid var(--border, #ead9e2); border-radius: 10px; background: var(--surface, #fff); color: inherit; font: inherit; }
.law-actions, .law-results-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.btn { display: inline-flex; align-items: center; justify-content: center; padding: 6px 14px; min-height: 34px; border: 1px solid transparent; border-radius: 9px; font: inherit; font-size: 13px; white-space: nowrap; cursor: pointer; }
.btn-primary { background: var(--accent, #c52c67); color: #fff; }
.btn-ghost { background: var(--surface-card, #fff); border-color: var(--border, #ead9e2); color: inherit; }
.btn:disabled { opacity: .5; cursor: not-allowed; }
.law-card > .law-actions { margin-top: 12px; }
.law-results-head { justify-content: space-between; gap: 12px; }
h3 { margin: 0 0 4px; font-size: 16px; }
.law-import { position: relative; cursor: pointer; overflow: hidden; }
.law-import input { position: absolute; inset: 0; width: 100%; opacity: 0; cursor: inherit; }
.law-import:focus-within { outline: 2px solid var(--primary, #bd3269); outline-offset: 2px; }
.law-import.is-busy { opacity: .55; cursor: default; }
.law-muted, .law-status { color: var(--text-muted, #645460); font-size: 13px; }
.law-status { margin: 0; }
.law-table-scroll { overflow: auto; margin-top: 12px; border: 1px solid var(--border, #ead9e2); border-radius: 10px; }
.law-table { width: 100%; min-width: 620px; border-collapse: collapse; font-size: 13px; text-align: left; }
.law-table th, .law-table td { padding: 10px 12px; border-bottom: 1px solid var(--border, #ead9e2); vertical-align: top; }
.law-table tr:last-child td { border-bottom: 0; }
.law-table th { background: var(--surface-soft, #fdf5f8); white-space: nowrap; }
.law-volume { white-space: nowrap; font-family: ui-monospace, monospace; }
.law-badge { display: inline-block; white-space: nowrap; padding: 2px 8px; border-radius: 20px; background: #f2ebf7; color: #614280; }
.law-badge[data-status='saved'], .law-badge[data-status='verified'], .law-badge[data-status='already-present'] { background: #e9f6ee; color: #21603e; }
.law-badge[data-status='pending'], .law-badge[data-status='stale'], .law-badge[data-status='failed'] { background: #fff0e5; color: #844216; }
.law-filter-bar { margin-top: 10px; }
.law-filter-bar .btn[aria-pressed='true'] { border-color: var(--accent, #c52c67); color: var(--accent, #c52c67); }
.law-guard-tag { display: inline-block; margin-left: 6px; padding: 2px 6px; border-radius: 6px; font-size: 11px; background: #fef3c7; color: #92400e; }
summary { cursor: pointer; }
.law-notes { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; margin: 8px 0 0; }
.law-notes dt { font-weight: 700; }
.law-notes dd { margin: 4px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
