<script setup lang="ts">
import { computed, ref } from 'vue'
import { downloadXlsxRows, readXlsxSheets } from '../../customer/xlsx-table'
import { useWriteSwitch } from '../../settings/use-write-switch'
import { accountScopeMatches, scopeFromConnection, type ExpectedAccountScope } from '../../shared/connection'
import { LAW_REMARKS_MAX_CASES, LAW_REMARKS_WORKFLOW_ID, type LawRemarkRow, type LawRemarkStatus } from '../../shared/law-remarks'
import { MessageType } from '../../shared/message'
import { lawRemarkVolumesFromSheet, parseLawRemarkVolumes } from '../../workflow/law-remarks'
import { useWorkspace } from '../composables/useWorkspace'
import { confirmDialog } from '../dialog'
import { createWorkflowBridge } from '../services/full-page-bridge'

const { connection } = useWorkspace()
const { open: writeOpen } = useWriteSwitch()
const bridge = createWorkflowBridge(LAW_REMARKS_WORKFLOW_ID)
const text = ref('')
const rows = ref<LawRemarkRow[]>([])
const scope = ref<ExpectedAccountScope | null>(null)
const selected = ref<string[]>([])
const busy = ref('')
const notice = ref('')
const progress = ref('')
const connected = computed(() => !!scopeFromConnection(connection.value))
const canUsePreview = computed(() => !!scope.value && accountScopeMatches(connection.value, scope.value))
const ready = computed(() => rows.value.filter(row => row.status === 'ready' && selected.value.includes(row.volume)))
const pending = computed(() => rows.value.filter(row => row.status === 'pending' && row.target))
const retryable = computed(() => rows.value.filter(row => ['queued', 'failed', 'stale'].includes(row.status)))
const confirmedStatuses: readonly LawRemarkStatus[] = ['saved', 'verified', 'already-present']
const unfinished = computed(() => rows.value.filter(row => !confirmedStatuses.includes(row.status)))
const counts = computed(() => ({
  ready: rows.value.filter(row => row.status === 'ready').length,
  done: rows.value.length - unfinished.value.length
}))
const labels: Record<LawRemarkStatus, string> = {
  queued: '待预检', ready: '可写入', 'not-found': '未找到案件', ambiguous: '案件待确认', 'no-process': '无处理事项',
  'no-laws': '无法条', 'already-present': '备注已有', unsupported: '需检查', saved: '写入成功',
  verified: '回读确认', stale: '需重新预检', pending: '待核验', failed: '失败'
}

function replaceRow(row: LawRemarkRow): void {
  const index = rows.value.findIndex(item => item.volume === row.volume)
  if (index === -1) rows.value.push(row)
  else rows.value.splice(index, 1, row)
  selected.value = selected.value.filter(volume => volume !== row.volume)
  if (row.status === 'ready') selected.value.push(row.volume)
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
    const [sheet] = await readXlsxSheets(await file.arrayBuffer(), undefined, { maxRows: LAW_REMARKS_MAX_CASES + 3 })
    if (sheet.truncated) throw new Error('表格超出单批处理范围，请分批导入。')
    const volumes = lawRemarkVolumesFromSheet(sheet.rows)
    if (!volumes.length) throw new Error('表格前两行没有可用的「我方文号」或「文号」列。')
    text.value = volumes.join('\n')
    if (sheet.hiddenRows) notice.value = `已跳过首个工作表中的 ${sheet.hiddenRows} 个隐藏行。`
  } catch (error) {
    notice.value = errorText(error, 'Excel 读取失败。')
  } finally {
    busy.value = ''
  }
}

async function preflight(retry = false): Promise<void> {
  const account = retry ? scope.value : scopeFromConnection(connection.value)
  if (!account || !accountScopeMatches(connection.value, account) || busy.value) return
  const volumes = retry ? retryable.value.map(row => row.volume) : parseLawRemarkVolumes(text.value)
  if (!volumes.length || volumes.length > LAW_REMARKS_MAX_CASES) {
    notice.value = `请输入 1 至 ${LAW_REMARKS_MAX_CASES} 个我方文号。`
    return
  }
  if (!retry) {
    scope.value = account
    rows.value = volumes.map(volume => ({ volume, status: 'queued', message: '等待预检。' }))
    selected.value = []
  }
  busy.value = '正在预检'
  notice.value = ''
  try {
    for (const [index, volume] of volumes.entries()) {
      if (!accountScopeMatches(connection.value, account)) throw new Error('EASY 连接已变化，请重新预检。')
      progress.value = `${index + 1} / ${volumes.length}`
      try {
        const reply = await bridge.request({ type: MessageType.ReadLawRemark, payload: { volume, expectedScope: account } })
        if (reply.type === MessageType.ReadLawRemarkResult && reply.payload.ok) {
          replaceRow(reply.payload.data)
          continue
        }
        const message = reply.type === MessageType.ReadLawRemarkResult && !reply.payload.ok ? reply.payload.error.message
          : reply.type === MessageType.Error ? reply.payload.message : 'EASY 未返回预检结果。'
        replaceRow({ volume, status: 'failed', message })
      } catch (error) {
        replaceRow({ volume, status: 'failed', message: errorText(error, '预检失败。') })
      }
    }
    notice.value = '预检完成。'
  } catch (error) {
    notice.value = errorText(error, '预检中断。')
  } finally {
    busy.value = ''
    progress.value = ''
  }
}

async function submitRow(row: LawRemarkRow, account: ExpectedAccountScope, verifyOnly: boolean): Promise<LawRemarkRow> {
  if (!row.target) return row
  try {
    const reply = await bridge.request({
      type: MessageType.WriteLawRemark,
      payload: { ...row.target, volume: row.volume, expectedScope: account, verifyOnly }
    })
    if (reply.type === MessageType.WriteLawRemarkResult && reply.payload.ok) return { ...row, ...reply.payload.data }
    const message = reply.type === MessageType.WriteLawRemarkResult && !reply.payload.ok ? reply.payload.error.message
      : reply.type === MessageType.Error ? reply.payload.message : 'EASY 未返回写入结果。'
    return { ...row, status: 'pending', message }
  } catch (error) {
    return { ...row, status: 'pending', message: errorText(error, '写入结果待核验。') }
  }
}

async function runWrite(verifyOnly = false): Promise<void> {
  const account = scope.value
  const targets = [...(verifyOnly ? pending.value : ready.value)]
  if (!account || !canUsePreview.value || (!verifyOnly && !writeOpen.value) || !targets.length || busy.value) return
  busy.value = verifyOnly ? '正在核验' : '正在写入'
  notice.value = ''
  try {
    if (!verifyOnly && !(await confirmDialog({
      title: '确认写入引用法条',
      message: `将为 ${targets.length} 件已勾选的案件补充处理事项备注。`,
      confirmLabel: '开始写入'
    }))) return
    for (const [index, row] of targets.entries()) {
      if (!accountScopeMatches(connection.value, account) || (!verifyOnly && !writeOpen.value)) {
        throw new Error('EASY 连接或写开关已变化，批次已暂停。')
      }
      progress.value = `${index + 1} / ${targets.length}`
      let result = await submitRow(row, account, verifyOnly)
      if (!verifyOnly && result.status === 'pending' && accountScopeMatches(connection.value, account) && writeOpen.value) {
        result = await submitRow(result, account, true)
      }
      replaceRow(result)
    }
    notice.value = verifyOnly ? '核验完成。' : '本批执行完成。'
  } catch (error) {
    notice.value = errorText(error, '批次已暂停。')
  } finally {
    progress.value = ''
    busy.value = ''
  }
}

function exportResults(): void {
  downloadXlsxRows([
    ['我方文号', '处理事项', '状态', '说明', '原备注', '拟写入备注'],
    ...rows.value.map(row => [row.volume, row.process ?? '', labels[row.status], row.message, row.original ?? '', row.proposed ?? ''])
  ], '引用法条备注核对清单.xlsx', '处理结果')
}

function exportUnfinished(): void {
  downloadXlsxRows([
    ['我方文号', '状态', '说明'],
    ...unfinished.value.map(row => [row.volume, labels[row.status], row.message])
  ], '引用法条未完成文号.xlsx', '未完成文号')
}
</script>

<template>
  <div class="law-remarks">
    <section class="law-card">
      <label class="law-label" for="law-remark-volumes">我方文号</label>
      <textarea id="law-remark-volumes" v-model="text" :disabled="!!busy" rows="5" placeholder="每行一个文号，也可以用逗号分隔" />
      <div class="law-actions">
        <label class="btn btn-ghost law-import" :class="{ 'is-busy': busy }">
          导入 Excel
          <input type="file" accept=".xlsx" :disabled="!!busy" @change="importSheet" />
        </label>
        <button class="btn btn-primary" :disabled="!!busy || !connected || !text.trim()" @click="preflight()">预检引用法条</button>
        <span v-if="!connected" class="law-muted">请先连接 EASY</span>
        <span v-else class="law-muted">{{ connection.displayName || '当前 EASY 账号' }} · 每批最多 {{ LAW_REMARKS_MAX_CASES }} 件</span>
      </div>
      <p v-if="busy || notice" class="law-status" role="status">{{ busy ? `${busy} ${progress}` : notice }}</p>
    </section>

    <section v-if="rows.length" class="law-card">
      <div class="law-results-head">
        <div>
          <h3>预检与写入结果</h3>
          <span class="law-muted">共 {{ rows.length }} 件 · 可写 {{ counts.ready }} · 已确认 {{ counts.done }} · 待核验 {{ pending.length }}</span>
        </div>
        <div class="law-actions">
          <button class="btn btn-ghost" :disabled="!!busy" @click="exportResults">导出结果</button>
          <button v-if="unfinished.length" class="btn btn-ghost" :disabled="!!busy" @click="exportUnfinished">导出未完成文号</button>
          <button v-if="retryable.length" class="btn btn-ghost" :disabled="!!busy || !canUsePreview" @click="preflight(true)">重试预检</button>
          <button v-if="pending.length" class="btn btn-ghost" :disabled="!!busy || !canUsePreview" @click="runWrite(true)">回读核验</button>
          <button class="btn btn-primary" :disabled="!!busy || !canUsePreview || !writeOpen || !ready.length" @click="runWrite()">批量写入（{{ ready.length }}）</button>
        </div>
      </div>
      <p v-if="!canUsePreview || !writeOpen" class="law-muted">
        {{ !canUsePreview ? 'EASY 连接已变化，请重新预检。' : '写开关已关闭，可继续预检、回读和导出。' }}
      </p>
      <div class="law-table-scroll">
        <table class="law-table">
          <thead>
            <tr><th scope="col">写入</th><th scope="col">我方文号</th><th scope="col">处理事项</th><th scope="col">状态</th><th scope="col">备注核对</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.volume">
              <td><input v-model="selected" type="checkbox" :value="row.volume" :disabled="!!busy || row.status !== 'ready' || !canUsePreview" :aria-label="`写入 ${row.volume}`" /></td>
              <td class="law-volume">{{ row.volume }}</td>
              <td>{{ row.process || '—' }}</td>
              <td><span class="law-badge" :data-status="row.status">{{ labels[row.status] }}</span></td>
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
.law-status { margin: 10px 0 0; }
.law-table-scroll { overflow: auto; margin-top: 12px; border: 1px solid var(--border, #ead9e2); border-radius: 10px; }
.law-table { width: 100%; min-width: 620px; border-collapse: collapse; font-size: 13px; text-align: left; }
.law-table th, .law-table td { padding: 10px 12px; border-bottom: 1px solid var(--border, #ead9e2); vertical-align: top; }
.law-table tr:last-child td { border-bottom: 0; }
.law-table th { background: var(--surface-soft, #fdf5f8); white-space: nowrap; }
.law-volume { white-space: nowrap; font-family: ui-monospace, monospace; }
.law-badge { display: inline-block; white-space: nowrap; padding: 2px 8px; border-radius: 20px; background: #f2ebf7; color: #614280; }
.law-badge[data-status='saved'], .law-badge[data-status='verified'], .law-badge[data-status='already-present'] { background: #e9f6ee; color: #21603e; }
.law-badge[data-status='pending'], .law-badge[data-status='stale'], .law-badge[data-status='failed'] { background: #fff0e5; color: #844216; }
summary { cursor: pointer; }
.law-notes { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; margin: 8px 0 0; }
.law-notes dt { font-weight: 700; }
.law-notes dd { margin: 4px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
