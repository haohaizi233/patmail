<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import {
  apiGet,
  apiPost,
  fetchWorkflowCatalog,
  type CatalogLoadStatus,
  type DiagnosticSessionItem,
  type PolicyRolloutItem,
  type PolicyVersionItem,
  type WorkflowCatalogEntry,
} from '../services/api'

const props = defineProps<{ token: string }>()

type OverrideMode = 'inherit' | 'enabled' | 'disabled'

const versions = ref<PolicyVersionItem[]>([])
const rollout = ref<PolicyRolloutItem[]>([])
const diagnostics = ref<DiagnosticSessionItem[]>([])
const catalog = ref<WorkflowCatalogEntry[]>([])
const statusMsg = ref('')
const errorMsg = ref('')
const workflowQuery = ref('')
const rolloutFilter = ref<'all' | 'applied' | 'pending' | 'rejected' | 'offline' | 'revoked'>('all')
const baselineRevision = ref<number>(0)
const baselineSnapshot = ref<Record<string, unknown> | null>(null)

const draft = ref({
  enabled: true,
  workflowLifecycle: true,
  stepLifecycle: true,
  businessOutcomes: true,
  errors: true,
  wal: true,
  sampleRate: 0.25,
  slowThresholdMs: 3000,
  syncEnabled: true,
  timezone: 'Asia/Shanghai',
  windowStart: '12:00',
  windowEnd: '14:00',
  jitterMinutes: 90,
  maxBatchEvents: 250,
  maxBatchBytes: 262144,
  compression: 'gzip' as 'gzip' | 'none',
  catchUpMissedWindow: true,
  acknowledgedDays: 7,
  diagnosticDays: 7,
  retryInitialDelayMs: 30000,
  retryMaxDelayMs: 3600000,
  retryMultiplier: 2,
  retryJitterRatio: 0.2,
  remoteSyncEnabled: false,
  remoteSyncPollMinutes: 30,
  remoteSyncIdleGraceSeconds: 120,
  workflowOverrides: {} as Record<string, OverrideMode>,
  notes: '',
})

const diagForm = ref({
  installationId: '',
  workflowId: '',
  durationMinutes: 30,
})

function hydrateDraftFromPolicy(published: PolicyVersionItem | undefined): void {
  if (!published) {
    baselineRevision.value = 0
    baselineSnapshot.value = null
    return
  }
  const p = published.policy ?? {}
  const col = (p.collection ?? {}) as Record<string, unknown>
  const perf = (col.performance ?? {}) as Record<string, unknown>
  const sync = (p.sync ?? {}) as Record<string, unknown>
  const ret = (p.retention ?? {}) as Record<string, unknown>
  const retry = (p.retry ?? {}) as Record<string, unknown>
  const rs = (p.remoteSync ?? {}) as Record<string, unknown>
  const rawOverrides = (p.workflowOverrides ?? {}) as Record<string, { enabled?: boolean | null }>

  const overrides: Record<string, OverrideMode> = {}
  for (const [wfId, val] of Object.entries(rawOverrides)) {
    if (val?.enabled === true) overrides[wfId] = 'enabled'
    else if (val?.enabled === false) overrides[wfId] = 'disabled'
  }

  draft.value = {
    enabled: typeof col.enabled === 'boolean' ? col.enabled : true,
    workflowLifecycle: typeof col.workflowLifecycle === 'boolean' ? col.workflowLifecycle : true,
    stepLifecycle: typeof col.stepLifecycle === 'boolean' ? col.stepLifecycle : true,
    businessOutcomes: typeof col.businessOutcomes === 'boolean' ? col.businessOutcomes : true,
    errors: typeof col.errors === 'boolean' ? col.errors : true,
    wal: typeof col.wal === 'boolean' ? col.wal : true,
    sampleRate: typeof perf.sampleRate === 'number' ? perf.sampleRate : 0.25,
    slowThresholdMs: typeof perf.slowThresholdMs === 'number' ? perf.slowThresholdMs : 3000,
    syncEnabled: typeof sync.enabled === 'boolean' ? sync.enabled : true,
    timezone: typeof sync.timezone === 'string' ? sync.timezone : 'Asia/Shanghai',
    windowStart: typeof sync.windowStart === 'string' ? sync.windowStart : '12:00',
    windowEnd: typeof sync.windowEnd === 'string' ? sync.windowEnd : '14:00',
    jitterMinutes: typeof sync.jitterMinutes === 'number' ? sync.jitterMinutes : 90,
    maxBatchEvents: typeof sync.maxBatchEvents === 'number' ? sync.maxBatchEvents : 250,
    maxBatchBytes: typeof sync.maxBatchBytes === 'number' ? sync.maxBatchBytes : 262144,
    compression: sync.compression === 'none' ? 'none' : 'gzip',
    catchUpMissedWindow: typeof sync.catchUpMissedWindow === 'boolean' ? sync.catchUpMissedWindow : true,
    acknowledgedDays: typeof ret.acknowledgedDays === 'number' ? ret.acknowledgedDays : 7,
    diagnosticDays: typeof ret.diagnosticDays === 'number' ? ret.diagnosticDays : 7,
    retryInitialDelayMs: typeof retry.initialDelayMs === 'number' ? retry.initialDelayMs : 30000,
    retryMaxDelayMs: typeof retry.maxDelayMs === 'number' ? retry.maxDelayMs : 3600000,
    retryMultiplier: typeof retry.multiplier === 'number' ? retry.multiplier : 2,
    retryJitterRatio: typeof retry.jitterRatio === 'number' ? retry.jitterRatio : 0.2,
    remoteSyncEnabled: typeof rs.enabled === 'boolean' ? rs.enabled : false,
    remoteSyncPollMinutes: typeof rs.pollIntervalMinutes === 'number' ? rs.pollIntervalMinutes : 30,
    remoteSyncIdleGraceSeconds: typeof rs.idleGraceSeconds === 'number' ? rs.idleGraceSeconds : 120,
    workflowOverrides: overrides,
    notes: '',
  }
  baselineRevision.value = published.revision
  baselineSnapshot.value = JSON.parse(JSON.stringify(p)) as Record<string, unknown>
}

const uniqueCatalog = computed(() => {
  const seen = new Map<string, WorkflowCatalogEntry>()
  for (const item of catalog.value) {
    if (!seen.has(item.workflow_id)) {
      seen.set(item.workflow_id, item)
    }
  }
  return [...seen.values()]
})

const filteredCatalog = computed(() => {
  const q = workflowQuery.value.trim().toLowerCase()
  if (!q) return uniqueCatalog.value
  return uniqueCatalog.value.filter(
    wf =>
      wf.workflow_id.toLowerCase().includes(q) ||
      wf.display_name.toLowerCase().includes(q) ||
      wf.category_id.toLowerCase().includes(q),
  )
})

const filteredRollout = computed(() => {
  if (rolloutFilter.value === 'all') return rollout.value
  if (rolloutFilter.value === 'offline') {
    return rollout.value.filter(r => r.connectivityState === 'offline')
  }
  return rollout.value.filter(r => (r.policyApplicationState || r.state) === rolloutFilter.value)
})

const appliedCount = computed(
  () => rollout.value.filter(r => (r.policyApplicationState || r.state) === 'applied').length,
)
const pendingCount = computed(
  () => rollout.value.filter(r => (r.policyApplicationState || r.state) === 'pending').length,
)
const rejectedCount = computed(
  () => rollout.value.filter(r => (r.policyApplicationState || r.state) === 'rejected').length,
)
const offlineCount = computed(
  () => rollout.value.filter(r => r.connectivityState === 'offline').length,
)
const revokedCount = computed(
  () => rollout.value.filter(r => (r.policyApplicationState || r.state) === 'revoked').length,
)
const adoptionPct = computed(() =>
  rollout.value.length > 0 ? Math.round((appliedCount.value / rollout.value.length) * 100) : 0,
)

function formatLocalTime(iso: string | null | undefined): string {
  if (!iso) return '暂无连接'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function appStateBadgeClass(state: string): string {
  if (state === 'applied') return 'badge ok'
  if (state === 'pending') return 'badge warn'
  if (state === 'rejected' || state === 'revoked') return 'badge err'
  return 'badge pc-badge-neutral'
}

function appStateLabel(state: string): string {
  const map: Record<string, string> = {
    applied: '已应用',
    pending: '待应用',
    rejected: '已拒绝',
    revoked: '已吊销',
  }
  return map[state] ?? state
}

function connBadgeClass(state: string): string {
  if (state === 'online') return 'badge ok'
  if (state === 'offline') return 'badge err'
  return 'badge pc-badge-neutral'
}

function connStateLabel(state: string): string {
  const map: Record<string, string> = {
    online: '在线',
    offline: '离线',
    unknown: '未知',
  }
  return map[state] ?? state
}

function versionBadgeClass(status: string): string {
  if (status === 'published' || status === 'active') return 'badge ok'
  if (status === 'draft') return 'badge warn'
  if (status === 'revoked') return 'badge err'
  return 'badge pc-badge-neutral'
}

function versionStatusLabel(status: string): string {
  const map: Record<string, string> = {
    published: '已发布',
    superseded: '已替代',
    draft: '草稿',
    active: '生效中',
    revoked: '已撤销',
    expired: '已过期',
  }
  return map[status] ?? status
}

const changeSummary = computed(() => {
  const base = baselineSnapshot.value
  if (!base) return ['首次发布企业策略']
  const diffs: string[] = []
  const col = (base.collection ?? {}) as Record<string, unknown>
  const sync = (base.sync ?? {}) as Record<string, unknown>
  if (col.enabled !== draft.value.enabled) diffs.push(`全局采集: ${String(col.enabled)} → ${draft.value.enabled}`)
  if (sync.enabled !== draft.value.syncEnabled) diffs.push(`上传开关: ${String(sync.enabled)} → ${draft.value.syncEnabled}`)
  if (sync.windowStart !== draft.value.windowStart || sync.windowEnd !== draft.value.windowEnd) {
    diffs.push(`上传窗口: ${String(sync.windowStart)}-${String(sync.windowEnd)} → ${draft.value.windowStart}-${draft.value.windowEnd}`)
  }
  if (sync.maxBatchEvents !== draft.value.maxBatchEvents) {
    diffs.push(`每批事件数: ${String(sync.maxBatchEvents)} → ${draft.value.maxBatchEvents}`)
  }
  const baseOv = (base.workflowOverrides ?? {}) as Record<string, { enabled?: boolean }>
  for (const [id, mode] of Object.entries(draft.value.workflowOverrides)) {
    const prev = baseOv[id]?.enabled === true ? 'enabled' : baseOv[id]?.enabled === false ? 'disabled' : 'inherit'
    if (prev !== mode) diffs.push(`工作流 ${id}: ${prev} → ${mode}`)
  }
  return diffs
})

function setWorkflowOverride(workflowId: string, mode: OverrideMode): void {
  const next = { ...draft.value.workflowOverrides }
  if (mode === 'inherit') delete next[workflowId]
  else next[workflowId] = mode
  draft.value.workflowOverrides = next
}

function getWorkflowOverride(workflowId: string): OverrideMode {
  return draft.value.workflowOverrides[workflowId] ?? 'inherit'
}

const catalogStatus = ref<CatalogLoadStatus>('idle')
const catalogErrorMsg = ref('')

async function loadAll(preserveDraft = false): Promise<void> {
  errorMsg.value = ''
  catalogStatus.value = 'loading'
  catalogErrorMsg.value = ''
  try {
    const [polRes, rollRes, diagRes, catRes] = await Promise.all([
      apiGet<{ versions: PolicyVersionItem[] }>('/api/v1/policies', props.token),
      apiGet<{ items: PolicyRolloutItem[] }>('/api/v1/policies/rollout', props.token),
      apiGet<{ items: DiagnosticSessionItem[] }>('/api/v1/diagnostics/sessions', props.token),
      fetchWorkflowCatalog(props.token, { force: true }),
    ])
    versions.value = polRes.versions ?? []
    rollout.value = rollRes.items ?? []
    diagnostics.value = diagRes.items ?? []
    catalogStatus.value = catRes.status
    if (catRes.status === 'loaded' || catRes.status === 'empty') {
      catalog.value = catRes.items
    } else {
      // Preserve last known catalog on error/forbidden; never overwrite unsaved overrides with empty list.
      catalogErrorMsg.value = catRes.error || (catRes.status === 'forbidden' ? '无目录查看权限 (403)' : '目录加载失败')
    }
    if (!preserveDraft) {
      hydrateDraftFromPolicy(versions.value.find(v => v.status === 'published'))
    }
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '加载策略中心失败'
    catalogStatus.value = 'error'
    catalogErrorMsg.value = errorMsg.value
  }
}

async function saveAndPublish(): Promise<void> {
  statusMsg.value = ''
  errorMsg.value = ''
  try {
    // R208: Detect concurrent revision changes before overwriting.
    const latestRes = await apiGet<{ versions: PolicyVersionItem[] }>('/api/v1/policies', props.token)
    const latestPublished = (latestRes.versions ?? []).find(v => v.status === 'published')
    if (latestPublished && latestPublished.revision !== baselineRevision.value) {
      errorMsg.value = `检测到策略版本冲突：编辑基线为 v${baselineRevision.value}，当前已发布 v${latestPublished.revision}，请先刷新合并。`
      return
    }

    const overridesPayload: Record<string, { enabled: boolean }> = {}
    for (const [id, mode] of Object.entries(draft.value.workflowOverrides)) {
      if (mode === 'enabled') overridesPayload[id] = { enabled: true }
      else if (mode === 'disabled') overridesPayload[id] = { enabled: false }
    }

    const created = await apiPost<{ revision: number }>(
      '/api/v1/policies/draft',
      {
        policyId: 'enterprise-default',
        scopeType: 'organization',
        scopeTarget: '*',
        collection: {
          enabled: draft.value.enabled,
          workflowLifecycle: draft.value.workflowLifecycle,
          stepLifecycle: draft.value.stepLifecycle,
          businessOutcomes: draft.value.businessOutcomes,
          errors: draft.value.errors,
          wal: draft.value.wal,
          performance: {
            enabled: true,
            sampleRate: Number(draft.value.sampleRate),
            slowThresholdMs: Number(draft.value.slowThresholdMs),
          },
        },
        sync: {
          enabled: draft.value.syncEnabled,
          timezone: draft.value.timezone,
          windowStart: draft.value.windowStart,
          windowEnd: draft.value.windowEnd,
          jitterMinutes: Number(draft.value.jitterMinutes),
          maxBatchEvents: Number(draft.value.maxBatchEvents),
          maxBatchBytes: Number(draft.value.maxBatchBytes),
          compression: draft.value.compression,
          catchUpMissedWindow: draft.value.catchUpMissedWindow,
        },
        retry: {
          initialDelayMs: Number(draft.value.retryInitialDelayMs),
          maxDelayMs: Number(draft.value.retryMaxDelayMs),
          multiplier: Number(draft.value.retryMultiplier),
          jitterRatio: Number(draft.value.retryJitterRatio),
        },
        retention: {
          acknowledgedDays: Number(draft.value.acknowledgedDays),
          diagnosticDays: Number(draft.value.diagnosticDays),
        },
        remoteSync: {
          enabled: Boolean(draft.value.remoteSyncEnabled),
          pollIntervalMinutes: Number(draft.value.remoteSyncPollMinutes),
          idleGraceSeconds: Number(draft.value.remoteSyncIdleGraceSeconds),
          allowedCommandTypes: draft.value.remoteSyncEnabled
            ? ['FLUSH_PENDING', 'RECONCILE_RETAINED']
            : ['FLUSH_PENDING'],
        },
        workflowOverrides: overridesPayload,
        notes: draft.value.notes || undefined,
      },
      props.token,
    )
    await apiPost('/api/v1/policies/enterprise-default/publish', { revision: created.revision }, props.token)
    statusMsg.value = `已发布企业策略 v${created.revision}`
    await loadAll(false)
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '发布策略失败'
  }
}

async function rollbackTo(targetRevision: number): Promise<void> {
  statusMsg.value = ''
  errorMsg.value = ''
  try {
    const res = await apiPost<{ revision: number }>(
      '/api/v1/policies/enterprise-default/rollback',
      { targetRevision },
      props.token,
    )
    statusMsg.value = `已回滚至 v${targetRevision}（生成新版本 v${res.revision}）`
    await loadAll(false)
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '回滚失败'
  }
}

async function startDiagnostic(): Promise<void> {
  statusMsg.value = ''
  errorMsg.value = ''
  try {
    await apiPost(
      '/api/v1/diagnostics/sessions',
      {
        installationId: diagForm.value.installationId.trim(),
        workflowId: diagForm.value.workflowId.trim(),
        durationMinutes: Number(diagForm.value.durationMinutes),
      },
      props.token,
    )
    statusMsg.value = '已创建限时诊断会话（等待终端拉取并确认应用）'
    await loadAll(true)
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '创建诊断失败'
  }
}

async function revokeDiagnostic(sessionId: string): Promise<void> {
  try {
    await apiPost(`/api/v1/diagnostics/sessions/${sessionId}/revoke`, {}, props.token)
    statusMsg.value = `已撤销诊断会话 ${sessionId}`
    await loadAll(true)
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '撤销失败'
  }
}

onMounted(() => {
  void loadAll(false)
})
</script>

<template>
  <section class="pc-stack">
    <!-- 顶部栏 -->
    <header class="card pc-header">
      <div class="pc-header-left">
        <h2 class="pc-title">遥测策略中心</h2>
        <span class="pc-version-pill">当前编辑基线 v{{ baselineRevision }}</span>
      </div>
      <button type="button" class="btn" @click="loadAll(false)">刷新并同步基线</button>
    </header>

    <div v-if="statusMsg" class="pc-alert ok">{{ statusMsg }}</div>
    <div v-if="errorMsg" class="pc-alert err">{{ errorMsg }}</div>

    <!-- 采集策略 & 增量上传策略 -->
    <div class="pc-grid-2">
      <div class="card pc-section">
        <div class="pc-card-head">
          <h3 class="pc-card-title">采集策略</h3>
          <span class="pc-card-sub">控制终端采集范围与采样阈值</span>
        </div>

        <label class="pc-switch pc-switch-master">
          <span class="pc-switch-text">
            <strong>全局普通业务日志采集开关</strong>
            <small>关闭后所有工作流停止写入普通业务日志</small>
          </span>
          <input v-model="draft.enabled" type="checkbox" class="pc-switch-input" />
          <span class="pc-switch-track" aria-hidden="true" />
        </label>

        <div class="pc-switch-grid">
          <label class="pc-switch pc-switch-compact">
            <span>工作流生命周期</span>
            <input v-model="draft.workflowLifecycle" type="checkbox" class="pc-switch-input" />
            <span class="pc-switch-track" aria-hidden="true" />
          </label>
          <label class="pc-switch pc-switch-compact">
            <span>业务确认结果</span>
            <input v-model="draft.businessOutcomes" type="checkbox" class="pc-switch-input" />
            <span class="pc-switch-track" aria-hidden="true" />
          </label>
          <label class="pc-switch pc-switch-compact">
            <span>错误与异常</span>
            <input v-model="draft.errors" type="checkbox" class="pc-switch-input" />
            <span class="pc-switch-track" aria-hidden="true" />
          </label>
          <label class="pc-switch pc-switch-compact">
            <span>WAL 与恢复</span>
            <input v-model="draft.wal" type="checkbox" class="pc-switch-input" />
            <span class="pc-switch-track" aria-hidden="true" />
          </label>
        </div>

        <div class="pc-form-grid">
          <label class="pc-field">
            <span>性能采样 (0-1)</span>
            <input v-model.number="draft.sampleRate" type="number" step="0.05" min="0" max="1" class="pc-input" />
          </label>
          <label class="pc-field">
            <span>慢请求阈值 (ms)</span>
            <input v-model.number="draft.slowThresholdMs" type="number" min="100" class="pc-input" />
          </label>
        </div>
      </div>

      <div class="card pc-section">
        <div class="pc-card-head">
          <h3 class="pc-card-title">增量上传策略</h3>
          <span class="pc-card-sub">午休窗口错峰批量上报与保留策略</span>
        </div>

        <label class="pc-switch pc-switch-master">
          <span class="pc-switch-text">
            <strong>启用上传</strong>
            <small>允许终端在指定窗口内自动同步本地日志</small>
          </span>
          <input v-model="draft.syncEnabled" type="checkbox" class="pc-switch-input" />
          <span class="pc-switch-track" aria-hidden="true" />
        </label>

        <div class="pc-form-grid">
          <label class="pc-field">
            <span>开始时间</span>
            <input v-model="draft.windowStart" type="text" placeholder="12:00" class="pc-input" />
          </label>
          <label class="pc-field">
            <span>结束时间</span>
            <input v-model="draft.windowEnd" type="text" placeholder="14:00" class="pc-input" />
          </label>
          <label class="pc-field">
            <span>错峰分钟</span>
            <input v-model.number="draft.jitterMinutes" type="number" min="0" class="pc-input" />
          </label>
          <label class="pc-field">
            <span>每批事件数</span>
            <input v-model.number="draft.maxBatchEvents" type="number" min="1" max="1000" class="pc-input" />
          </label>
          <label class="pc-field">
            <span>保留天数</span>
            <input v-model.number="draft.acknowledgedDays" type="number" min="1" max="365" class="pc-input" />
          </label>
        </div>
      </div>
    </div>

    <!-- 工作流级采集覆盖 -->
    <div class="card pc-section">
      <div class="pc-card-head pc-card-head-row">
        <div>
          <h3 class="pc-card-title">
            工作流级采集覆盖
            <span class="badge pc-badge-neutral pc-count-pill">{{ uniqueCatalog.length }}</span>
          </h3>
          <span class="pc-card-sub">三态覆盖：继承全局 / 允许 / 禁止</span>
        </div>
        <input
          v-model="workflowQuery"
          type="text"
          placeholder="按工作流 ID、名称或分类筛选"
          class="pc-input pc-search-input"
        />
      </div>

      <div v-if="filteredCatalog.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>工作流</th>
              <th>分类</th>
              <th>来源</th>
              <th style="width: 220px;">策略覆盖</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="wf in filteredCatalog" :key="wf.workflow_id">
              <td>
                <div class="pc-wf-name">{{ wf.display_name }}</div>
                <div class="pc-mono pc-muted">{{ wf.workflow_id }}</div>
              </td>
              <td>{{ wf.category_id }}</td>
              <td><span class="badge pc-badge-neutral">{{ wf.source }}</span></td>
              <td>
                <select
                  class="pc-select"
                  :value="getWorkflowOverride(wf.workflow_id)"
                  @change="setWorkflowOverride(wf.workflow_id, ($event.target as HTMLSelectElement).value as OverrideMode)"
                >
                  <option value="inherit">继承全局 (inherit)</option>
                  <option value="enabled">允许 (enabled)</option>
                  <option value="disabled">禁止 (disabled)</option>
                </select>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else-if="catalogStatus === 'loading'" class="empty pc-empty-compact">正在加载工作流目录…</div>
      <div v-else-if="catalogStatus === 'forbidden'" class="alert-banner warn">
        无权查看工作流目录（HTTP 403），已保留现有编辑草稿。
      </div>
      <div v-else-if="catalogStatus === 'error'" class="alert-banner err">
        工作流目录加载失败：{{ catalogErrorMsg || '请求异常' }}，已保留原有策略规则与草稿。
        <button type="button" class="btn sm" style="margin-left: 8px;" @click="loadAll(true)">重试</button>
      </div>
      <div v-else-if="uniqueCatalog.length > 0 && filteredCatalog.length === 0" class="empty pc-empty-compact">
        当前搜索无匹配工作流（已上报 {{ uniqueCatalog.length }} 项）
      </div>
      <div v-else class="empty pc-empty-compact">暂无已上报工作流目录（合法空目录，终端上报后自动展示）</div>
    </div>

    <!-- 待发布变更预览与发布栏 -->
    <div class="card pc-publish-card">
      <div v-if="changeSummary.length" class="pc-diff-box">
        <span class="pc-diff-label">待发布变更预览</span>
        <div class="pc-diff-pills">
          <span v-for="(diff, idx) in changeSummary" :key="idx" class="pc-diff-pill">{{ diff }}</span>
        </div>
      </div>
      <div class="pc-publish-bar">
        <input v-model="draft.notes" type="text" placeholder="发布说明（可选）" class="pc-input pc-publish-input" />
        <button type="button" class="btn primary pc-publish-btn" @click="saveAndPublish">保存并发布新策略</button>
      </div>
    </div>

    <!-- 限时开发者诊断 -->
    <div class="card pc-section">
      <div class="pc-card-head">
        <h3 class="pc-card-title">限时开发者诊断</h3>
        <span class="pc-card-sub">按终端与工作流临时开启高细粒度诊断会话</span>
      </div>
      <div class="pc-diag-bar">
        <input
          v-model="diagForm.installationId"
          type="text"
          placeholder="终端 ID (installationId)"
          class="pc-input pc-diag-id"
        />
        <select v-if="uniqueCatalog.length" v-model="diagForm.workflowId" class="pc-select pc-diag-wf">
          <option value="">选择工作流</option>
          <option value="*">*（全局授权诊断）</option>
          <option v-for="wf in uniqueCatalog" :key="wf.workflow_id" :value="wf.workflow_id">
            {{ wf.display_name }} ({{ wf.workflow_id }})
          </option>
        </select>
        <input v-else v-model="diagForm.workflowId" type="text" placeholder="工作流 ID" class="pc-input pc-diag-wf" />
        <div class="pc-diag-duration">
          <input
            v-model.number="diagForm.durationMinutes"
            type="number"
            min="5"
            max="240"
            class="pc-input"
            aria-label="诊断时长（分钟）"
          />
          <span class="pc-unit">分钟</span>
        </div>
        <button type="button" class="btn primary" @click="startDiagnostic">开启诊断</button>
      </div>

      <div v-if="diagnostics.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>会话</th>
              <th>终端</th>
              <th>工作流</th>
              <th>状态</th>
              <th>过期时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="d in diagnostics" :key="d.session_id">
              <td class="pc-mono">{{ d.session_id }}</td>
              <td class="pc-mono">{{ d.installation_id }}</td>
              <td class="pc-mono">{{ d.workflow_id }}</td>
              <td><span :class="versionBadgeClass(d.status)">{{ versionStatusLabel(d.status) }}</span></td>
              <td class="pc-nowrap pc-muted">{{ formatLocalTime(d.expires_at) }}</td>
              <td>
                <button v-if="d.status === 'active'" type="button" class="btn pc-btn-sm pc-btn-danger" @click="revokeDiagnostic(d.session_id)">
                  撤销
                </button>
                <span v-else class="pc-muted">-</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 终端策略生效情况 -->
    <div class="card pc-section">
      <div class="pc-card-head pc-card-head-row">
        <div>
          <h3 class="pc-card-title">终端策略生效情况</h3>
          <span class="pc-card-sub">各终端当前策略版本与最近心跳状态</span>
        </div>
        <select v-model="rolloutFilter" class="pc-select pc-filter-select">
          <option value="all">全部状态</option>
          <option value="applied">已应用</option>
          <option value="pending">待应用</option>
          <option value="rejected">已拒绝</option>
          <option value="offline">离线</option>
          <option value="revoked">已吊销</option>
        </select>
      </div>

      <div class="pc-kpi-strip">
        <div class="pc-kpi-item">
          <span>目标终端</span>
          <strong>{{ rollout.length }}</strong>
        </div>
        <div class="pc-kpi-item accent">
          <span>应用率</span>
          <strong>{{ adoptionPct }}%</strong>
        </div>
        <div class="pc-kpi-item ok">
          <span>已应用</span>
          <strong>{{ appliedCount }}</strong>
        </div>
        <div class="pc-kpi-item warn">
          <span>待应用</span>
          <strong>{{ pendingCount }}</strong>
        </div>
        <div class="pc-kpi-item err">
          <span>拒绝</span>
          <strong>{{ rejectedCount }}</strong>
        </div>
        <div class="pc-kpi-item">
          <span>离线</span>
          <strong>{{ offlineCount }}</strong>
        </div>
        <div class="pc-kpi-item">
          <span>已吊销</span>
          <strong>{{ revokedCount }}</strong>
        </div>
      </div>

      <div v-if="filteredRollout.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>终端</th>
              <th>部门</th>
              <th>版本</th>
              <th>当前策略</th>
              <th>目标策略</th>
              <th>应用状态</th>
              <th>在线状态</th>
              <th>错误原因</th>
              <th>最近检查</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in filteredRollout" :key="r.installation_id">
              <td class="pc-mono">{{ r.installation_id }}</td>
              <td>{{ r.department_id || '-' }}</td>
              <td class="pc-mono">{{ r.extension_version }}</td>
              <td><span class="pc-rev-pill">v{{ r.applied_revision }}</span></td>
              <td><span class="pc-rev-pill target">v{{ r.target_revision }}</span></td>
              <td>
                <span
                  :class="appStateBadgeClass(r.policyApplicationState || r.state)"
                  :title="r.policyApplicationState || r.state"
                >
                  {{ appStateLabel(r.policyApplicationState || r.state) }}
                </span>
              </td>
              <td>
                <span
                  :class="connBadgeClass(r.connectivityState || 'unknown')"
                  :title="r.connectivityState || 'unknown'"
                >
                  {{ connStateLabel(r.connectivityState || 'unknown') }}
                </span>
              </td>
              <td class="pc-muted">{{ r.last_error || '-' }}</td>
              <td class="pc-nowrap pc-muted" :title="r.last_checked_at || ''">{{ formatLocalTime(r.last_checked_at) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="empty pc-empty-compact">暂无匹配终端记录</div>
    </div>

    <!-- 发布历史 -->
    <div class="card pc-section">
      <div class="pc-card-head">
        <h3 class="pc-card-title">发布历史</h3>
        <span class="pc-card-sub">历史策略版本审计与一键回滚</span>
      </div>
      <div v-if="versions.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>版本</th>
              <th>状态</th>
              <th>发布人</th>
              <th>时间</th>
              <th>说明</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="v in versions" :key="`${v.policy_id}-${v.revision}`">
              <td><span class="pc-rev-pill">v{{ v.revision }}</span></td>
              <td><span :class="versionBadgeClass(v.status)" :title="v.status">{{ versionStatusLabel(v.status) }}</span></td>
              <td>{{ v.created_by }}</td>
              <td class="pc-nowrap pc-muted">{{ formatLocalTime(v.published_at || v.created_at) }}</td>
              <td>{{ v.notes || '-' }}</td>
              <td>
                <button v-if="v.status === 'superseded'" type="button" class="btn pc-btn-sm" @click="rollbackTo(v.revision)">
                  回滚
                </button>
                <span v-else class="pc-muted">-</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="empty pc-empty-compact">暂无历史发布记录</div>
    </div>
  </section>
</template>

<style scoped>
.pc-stack {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.pc-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 14px 18px;
}

.pc-header-left {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.pc-title {
  margin: 0;
  font-size: 18px;
  font-weight: 700;
  color: var(--text);
}

.pc-version-pill {
  display: inline-flex;
  align-items: center;
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--primary-soft);
  color: var(--primary);
  font-size: 12px;
  font-weight: 600;
}

.pc-alert {
  padding: 10px 14px;
  border-radius: 10px;
  font-size: 13px;
  font-weight: 500;
}

.pc-alert.ok {
  background: var(--ok-soft);
  border: 1px solid #b7e3cb;
  color: var(--ok);
}

.pc-alert.err {
  background: var(--err-soft);
  border: 1px solid #f2c0c0;
  color: var(--err);
}

.pc-grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
  gap: 16px;
}

.pc-section {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px;
}

.pc-card-head {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.pc-card-head-row {
  flex-direction: row;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.pc-card-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.pc-card-sub {
  font-size: 12px;
  color: var(--muted);
}

.pc-switch {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  cursor: pointer;
  user-select: none;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: #fafbfd;
  transition: border-color 0.15s ease, background 0.15s ease;
}

.pc-switch:hover {
  border-color: #cbd3e3;
  background: #f4f6fb;
}

.pc-switch-master {
  padding: 12px 14px;
  background: #fcf7fa;
  border-color: #f1d4e2;
}

.pc-switch-master:hover {
  background: #faeff5;
  border-color: #e6b8cf;
}

.pc-switch-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.pc-switch-text strong {
  font-size: 13px;
  color: var(--text);
}

.pc-switch-text small {
  font-size: 11px;
  color: var(--muted);
}

.pc-switch-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.pc-switch-compact {
  padding: 9px 12px;
  font-size: 13px;
  color: var(--text);
}

.pc-switch-input {
  position: absolute;
  opacity: 0;
  width: 0;
  height: 0;
  pointer-events: none;
}

.pc-switch-track {
  position: relative;
  flex-shrink: 0;
  width: 36px;
  height: 20px;
  border-radius: 999px;
  background: #cfd6e3;
  transition: background 0.18s ease;
}

.pc-switch-track::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.2);
  transition: transform 0.18s ease;
}

.pc-switch-input:checked + .pc-switch-track {
  background: var(--primary);
}

.pc-switch-input:checked + .pc-switch-track::after {
  transform: translateX(16px);
}

.pc-switch-input:focus-visible + .pc-switch-track {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}

.pc-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.pc-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  font-weight: 500;
  color: var(--muted);
}

.pc-input,
.pc-select {
  height: 36px;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #ffffff;
  color: var(--text);
  font-size: 13px;
  font-family: inherit;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.pc-input:focus,
.pc-select:focus {
  outline: none;
  border-color: var(--primary);
  box-shadow: 0 0 0 3px rgba(201, 59, 123, 0.14);
}

.pc-search-input {
  width: 280px;
  max-width: 100%;
}

.pc-publish-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 18px;
  background: #fafbfe;
}

.pc-diff-box {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 8px;
  background: #f1f4fa;
  border: 1px solid #dfe6f2;
  font-size: 12px;
}

.pc-diff-label {
  font-weight: 600;
  color: #364561;
  white-space: nowrap;
}

.pc-diff-pills {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.pc-diff-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  background: #ffffff;
  border: 1px solid #d7dfec;
  color: var(--text);
  font-size: 12px;
}

.pc-publish-bar {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}

.pc-publish-input {
  flex: 1;
  min-width: 220px;
}

.pc-publish-btn {
  height: 36px;
  padding: 0 18px;
  font-weight: 600;
  white-space: nowrap;
}

.pc-diag-bar {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  align-items: center;
}

.pc-diag-id {
  flex: 1.2;
  min-width: 200px;
}

.pc-diag-wf {
  flex: 1;
  min-width: 180px;
}

.pc-diag-duration {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  width: 126px;
}

.pc-diag-duration .pc-input {
  width: 100%;
}

.pc-unit {
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
}

.pc-filter-select {
  min-width: 132px;
}

.pc-kpi-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(105px, 1fr));
  gap: 10px;
}

.pc-kpi-item {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 10px 12px;
  background: #fafbfd;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.pc-kpi-item span {
  font-size: 11px;
  color: var(--muted);
}

.pc-kpi-item strong {
  font-size: 19px;
  line-height: 1.1;
  color: var(--text);
}

.pc-kpi-item.accent {
  background: var(--primary-soft);
  border-color: #f1d4e2;
}
.pc-kpi-item.accent strong { color: var(--primary); }

.pc-kpi-item.ok {
  background: var(--ok-soft);
  border-color: #ccead9;
}
.pc-kpi-item.ok strong { color: var(--ok); }

.pc-kpi-item.warn {
  background: var(--warn-soft);
  border-color: #f5dfb8;
}
.pc-kpi-item.warn strong { color: var(--warn); }

.pc-kpi-item.err {
  background: var(--err-soft);
  border-color: #f4cbcb;
}
.pc-kpi-item.err strong { color: var(--err); }

.pc-wf-name {
  font-weight: 500;
  color: var(--text);
}

.pc-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
}

.pc-muted {
  color: var(--muted);
}

.pc-nowrap {
  white-space: nowrap;
}

.pc-rev-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 6px;
  background: #eef1f7;
  color: #364561;
  font-size: 12px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.pc-rev-pill.target {
  background: var(--primary-soft);
  color: var(--primary);
}

.pc-badge-neutral {
  background: #eef1f7;
  color: #4a5772;
}

.pc-count-pill {
  font-size: 11px;
  padding: 1px 7px;
}

.pc-empty-compact {
  padding: 20px 12px;
  font-size: 13px;
  border: 1px dashed var(--border);
  border-radius: 10px;
  background: #fafbfd;
}

.pc-btn-sm {
  padding: 4px 10px;
  font-size: 12px;
}

.pc-btn-danger {
  color: var(--err);
  border-color: #efc4c4;
}

.pc-btn-danger:hover {
  background: var(--err-soft);
}
</style>
