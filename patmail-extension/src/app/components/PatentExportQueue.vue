<script setup lang="ts">
import { computed, inject, reactive, ref, watch, type Ref } from 'vue'
import type { FeeExportResponse, PatentExportQueueItem } from '../../api/fee-export'
import { MessageType, type MessageBridge } from '../../shared/message'
import { sendToBackground } from '../../utils/runtime'

const props = defineProps<{
  open: boolean
  readBridge: MessageBridge
  downloadBridge?: MessageBridge
  receipt: { fileGuid?: string } | null
}>()
defineEmits<{ close: [] }>()

const route = inject<Ref<string>>('activeRoute', ref('/patents'))
const active = computed(() => props.open && route.value === '/patents')
const panel = ref<HTMLDialogElement>()
const items = ref<PatentExportQueueItem[]>([])
const loading = ref(false)
const loaded = ref(false)
const error = ref('')
const downloads = ref<Record<string, FeeExportResponse>>({})
const autoDownloads = reactive(new Set<string>())
const selectedFile = ref<{ receipt: NonNullable<typeof props.receipt>; fileGuid: string }>()
const linkedGuid = computed(() => props.receipt?.fileGuid ??
  (props.receipt && selectedFile.value?.receipt === props.receipt ? selectedFile.value.fileGuid : undefined))
const polling = computed(() => active.value || autoDownloads.size > 0 ||
  Object.values(downloads.value).some(download => download.downloadId !== undefined &&
    (download.status === 'download_started' || download.status === 'downloading')))
let timer: ReturnType<typeof setTimeout> | undefined
let generation = 0

const receiptText = computed(() => {
  if (!props.receipt) return ''
  if (!linkedGuid.value) return '原站已受理，回执未附任务编号。核对文件名和提交时间后，可选择一条记录跟踪并自动下载。'
  if (!items.value.some(item => item.fileGuid === linkedGuid.value)) return '原站已受理，正在等待本次任务出现在下载清单。确认文件就绪后会自动下载。'
  if (submittedRow.value?.phase === 'export_failed') return '原站导出失败。可重新提交导出。'
  if (autoDownloads.has(linkedGuid.value)) return '确认文件就绪后会自动下载，关闭弹窗后仍会跟踪。'
  return ''
})

type Phase = PatentExportQueueItem['phase'] | 'downloading' | 'completed' | 'interrupted' | 'failed' | 'unconfirmed'
const phaseLabels: Record<Phase, string> = {
  generating: '原站生成中',
  ready: '可下载',
  downloading: '浏览器下载中',
  completed: '已下载',
  export_failed: '导出失败',
  interrupted: '下载中断',
  failed: '下载失败',
  unconfirmed: '下载回执待确认',
  unknown: '原站状态待确认'
}
const stages = [
  { label: '已受理', phase: 'accepted' },
  { label: '生成中', phase: 'generating' },
  { label: '可下载', phase: 'ready' },
  { label: '已下载', phase: 'completed' },
  { label: '导出失败', phase: 'export_failed' }
] as const
const filter = ref<typeof stages[number]['phase']>()

function displayPhase(item: PatentExportQueueItem): Phase {
  const status = downloads.value[item.fileGuid]?.status
  if (status === 'download_completed') return 'completed'
  if (status === 'download_interrupted') return 'interrupted'
  if (status === 'failed') return 'failed'
  if (status === 'download_started' || status === 'downloading') return 'downloading'
  return status === 'unknown' ? 'unconfirmed' : item.phase
}

const rows = computed(() => items.value.map(item => ({ ...item, display: displayPhase(item) })))
const submittedRow = computed(() => rows.value.find(row => row.fileGuid === linkedGuid.value))
const currentStage = computed<typeof stages[number]['phase']>(() => {
  const row = submittedRow.value
  if (!row || row.phase === 'unknown') return 'accepted'
  return row.display === 'completed' ? 'completed' : row.phase
})
const completedSteps = computed(() => currentStage.value === 'export_failed'
  ? 0 : stages.findIndex(stage => stage.phase === currentStage.value))
const visibleRows = computed(() => {
  const stage = filter.value
  if (!stage) return rows.value
  if (stage === 'accepted') return submittedRow.value && currentStage.value === 'accepted' ? [submittedRow.value] : []
  if (stage === 'ready') return rows.value.filter(row => canDownload(row))
  return rows.value.filter(row => row.display === stage)
})

watch([active, panel], ([visible, dialog]) => {
  if (!dialog) return
  if (visible && !dialog.open) dialog.showModal()
  if (!visible && dialog.open) dialog.close()
}, { flush: 'post' })

function canDownload(item: PatentExportQueueItem): boolean {
  const status = downloads.value[item.fileGuid]?.status
  return item.phase === 'ready' && Boolean(props.downloadBridge) &&
    (status === undefined || status === 'failed' || status === 'download_interrupted')
}

async function refreshDownloads(current: number): Promise<void> {
  const updates = await Promise.all(Object.entries(downloads.value).map(async ([fileGuid, download]) => {
    if (download.downloadId === undefined || (download.status !== 'downloading' && download.status !== 'download_started')) return null
    const response = await sendToBackground({ type: MessageType.DownloadState, payload: { downloadId: download.downloadId } })
      .catch(() => null)
    if (response?.type !== MessageType.DownloadStateResult || !response.payload.ok) return null
    const state = response.payload.state
    const next: FeeExportResponse = state === 'complete'
      ? { ...download, status: 'download_completed', message: '浏览器已确认文件保存完成。' }
      : state === 'interrupted'
        ? { ...download, status: 'download_interrupted', message: '浏览器报告下载中断，可重新发起下载。' }
        : { ...download, status: 'downloading', message: '浏览器正在保存文件。' }
    return { fileGuid, download, next }
  }))
  if (current !== generation) return
  for (const update of updates) {
    if (update && downloads.value[update.fileGuid] === update.download) downloads.value[update.fileGuid] = update.next
  }
}

async function refresh(): Promise<void> {
  if (!polling.value || loading.value) return
  const current = generation
  clearTimeout(timer)
  loading.value = true
  try {
    const [response] = await Promise.all([
      props.readBridge.request({ type: MessageType.ReadPatentExportQueue, payload: {} }),
      refreshDownloads(current)
    ])
    if (current !== generation) return
    if (response.type === MessageType.ReadPatentExportQueueResult && response.payload.ok) {
      items.value = response.payload.data
      loaded.value = true
      error.value = ''
      for (const item of response.payload.data) {
        if (!autoDownloads.has(item.fileGuid)) continue
        if (item.phase === 'export_failed') autoDownloads.delete(item.fileGuid)
        else if (canDownload(item)) void download(item)
      }
    } else {
      error.value = response.type === MessageType.ReadPatentExportQueueResult && !response.payload.ok
        ? response.payload.error.message
        : response.type === MessageType.Error ? response.payload.message : '读取原站导出进度失败。'
    }
  } catch {
    if (current === generation) error.value = '读取原站导出进度失败，稍后将重试。'
  } finally {
    if (current === generation) {
      loading.value = false
      timer = setTimeout(() => { void refresh() }, 15_000)
    }
  }
}

async function download(item: PatentExportQueueItem): Promise<void> {
  const bridge = props.downloadBridge
  if (!bridge || !canDownload(item)) return
  const { fileGuid } = item
  downloads.value[fileGuid] = { async: false, status: 'download_started', message: '正在核对原站文件并发起下载。' }
  autoDownloads.delete(fileGuid)
  const failed = (message: string): FeeExportResponse => ({ async: false, status: 'failed', message })
  try {
    const response = await bridge.request({ type: MessageType.DownloadPatentExport, payload: { fileGuid } })
    if (response.type === MessageType.ExportFeeResult) {
      downloads.value[fileGuid] = response.payload.ok ? response.payload.data : failed(response.payload.error.message)
    } else {
      downloads.value[fileGuid] = { async: false, status: 'unknown', message: '未收到明确下载回执，请检查浏览器下载记录。' }
    }
  } catch {
    downloads.value[fileGuid] = { async: false, status: 'unknown', message: '未收到明确下载回执，请检查浏览器下载记录。' }
  }
}

function canTrack(item: PatentExportQueueItem): boolean {
  return Boolean(props.receipt && !linkedGuid.value && props.downloadBridge &&
    (item.phase === 'generating' || canDownload(item)) && !autoDownloads.has(item.fileGuid))
}

function track(item: PatentExportQueueItem): void {
  if (!props.receipt || !canTrack(item)) return
  selectedFile.value = { receipt: props.receipt, fileGuid: item.fileGuid }
  autoDownloads.add(item.fileGuid)
  void refresh()
}

watch(polling, (enabled, _, onCleanup) => {
  if (!enabled) return
  onCleanup(() => {
    generation += 1
    clearTimeout(timer)
    loading.value = false
  })
  void refresh()
}, { immediate: true })
watch(() => props.receipt, receipt => {
  filter.value = undefined
  if (receipt?.fileGuid && !downloads.value[receipt.fileGuid]) autoDownloads.add(receipt.fileGuid)
  void refresh()
}, { immediate: true })
watch(active, visible => {
  if (visible) void refresh()
})
</script>

<template>
  <Teleport to="body">
    <dialog ref="panel" class="card patent-export-queue" aria-labelledby="patent-export-queue-title" @cancel.prevent="$emit('close')">
      <div class="queue-header">
        <h2 id="patent-export-queue-title">专利清单导出进度</h2>
        <div class="queue-actions">
          <button type="button" class="ghost tiny" :disabled="loading" @click="refresh">{{ loading ? '正在同步…' : '刷新进度' }}</button>
          <button type="button" class="ghost tiny" autofocus @click="$emit('close')">关闭</button>
        </div>
      </div>
      <div class="queue-progress">
        <strong>{{ receipt ? '本次导出' : '导出状态' }}</strong>
        <ol class="queue-stages" aria-label="按导出阶段筛选记录">
          <li v-for="(stage, index) in stages" :key="stage.phase"
            :class="{ current: receipt && stage.phase === currentStage, done: receipt && index < completedSteps }"
            :aria-current="receipt && stage.phase === currentStage ? 'step' : undefined">
            <button type="button" :aria-pressed="filter === stage.phase" @click="filter = filter === stage.phase ? undefined : stage.phase">
              <span class="stage-dot" aria-hidden="true">{{ receipt && index < completedSteps ? '✓' : '' }}</span>{{ stage.label }}
            </button>
          </li>
        </ol>
        <p v-if="receiptText" class="queue-note" role="status">{{ receiptText }}</p>
        <p v-else-if="submittedRow && ['downloading', 'interrupted', 'failed', 'unconfirmed', 'unknown'].includes(submittedRow.display)" class="queue-note">
          {{ phaseLabels[submittedRow.display] }}
        </p>
      </div>
      <p v-if="error" class="queue-error" role="alert">{{ error }}<span v-if="loaded"> 当前显示上次同步的记录。</span></p>
      <p v-else-if="!loaded && loading" class="queue-note" role="status">正在从 EASY 同步下载清单…</p>
      <p v-else-if="loaded && !rows.length" class="queue-note">EASY 下载清单暂无案件清单。</p>
      <p v-if="filter && loaded && !visibleRows.length" class="queue-note">当前阶段没有记录。<button type="button" class="ghost tiny" @click="filter = undefined">查看全部</button></p>
      <div v-if="visibleRows.length" class="queue-table">
        <table class="grid">
          <thead><tr><th scope="col">文件</th><th scope="col">提交时间（EASY）</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="item in visibleRows" :key="item.fileGuid" :class="{ 'linked-row': submittedRow?.fileGuid === item.fileGuid }">
              <td>{{ item.fileName || '案件清单' }} <small v-if="submittedRow?.fileGuid === item.fileGuid">本次导出</small></td>
              <td>{{ item.submittedAt || '—' }}</td>
              <td>
                <span class="queue-badge" :data-phase="item.display">
                  {{ phaseLabels[item.display] }}
                </span>
                <small v-if="downloads[item.fileGuid]?.message">{{ downloads[item.fileGuid].message }}</small>
              </td>
              <td>
                <button v-if="canTrack(item)" type="button" class="ghost tiny" @click="track(item)">跟踪并自动下载</button>
                <button v-if="canDownload(item)" type="button" class="ghost tiny" @click="download(item)">下载 Excel</button>
                <span v-if="!canTrack(item) && !canDownload(item)">—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.patent-export-queue {
  width: min(920px, calc(100% - 32px));
  max-height: min(680px, calc(100dvh - 32px));
  box-sizing: border-box;
  margin: auto;
  overflow: auto;
  overscroll-behavior: contain;
  background: #fff;
  color: var(--text, #15294a);
  box-shadow: 0 24px 70px rgb(40 27 49 / 24%);
}
.patent-export-queue::backdrop { background: rgb(30 23 49 / 40%); }
.queue-header, .queue-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.queue-header { justify-content: space-between; }
.queue-header h2 { margin: 0; font-size: 17px; }
.queue-progress { margin-top: 12px; padding: 12px 14px; border-radius: 12px; background: #fff4fa; color: #572544; }
.queue-stages { display: flex; flex-wrap: wrap; gap: 6px; list-style: none; margin: 9px 0 0; padding: 0; }
.queue-stages button { display: inline-flex; align-items: center; gap: 6px; padding: 4px 8px; border: 1px solid #edc6d9; border-radius: 8px; background: #fff; color: #67576a; cursor: pointer; }
.queue-stages button:hover, .queue-stages button[aria-pressed="true"] { background: #fce0ee; border-color: #ca5b8a; color: #891943; }
.queue-stages li.current button { color: #a91b58; font-weight: 700; }
.stage-dot { display: grid; place-items: center; width: 14px; height: 14px; border: 1px solid #aa91a1; border-radius: 50%; font-size: 10px; }
.current .stage-dot { border: 4px solid #c7266b; }
.done .stage-dot { border-color: #aa2b61; background: #aa2b61; color: white; }
.queue-note, .queue-error { margin: 8px 0 0; font-size: 12px; }
.queue-error { color: #9a2542; }
.queue-table { margin-top: 12px; overflow: auto; max-height: min(420px, 54dvh); overscroll-behavior: contain; border: 1px solid #ecdfeb; border-radius: 10px; }
.queue-table .grid { width: 100%; }
.queue-table thead th { position: sticky; top: 0; background: #fdf6fb; z-index: 1; }
.linked-row td { background: #fff8fc; }
.queue-badge { display: inline-block; border-radius: 999px; background: #f2eef3; color: #615068; padding: 3px 8px; font-weight: 600; white-space: nowrap; }
.queue-badge[data-phase="generating"], .queue-badge[data-phase="downloading"] { background: #f1ebff; color: #5d3f93; }
.queue-badge[data-phase="ready"], .queue-badge[data-phase="completed"] { background: #e6f5ec; color: #245d3e; }
.queue-badge[data-phase="interrupted"], .queue-badge[data-phase="failed"], .queue-badge[data-phase="export_failed"] { background: #ffedf0; color: #9a2542; }
.queue-table small { display: block; color: var(--sub); }
</style>
