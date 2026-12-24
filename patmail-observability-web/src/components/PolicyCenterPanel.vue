<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import {
  apiGet,
  apiPost,
  setDynamicWorkflowCatalog,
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
const adoptionPct = computed(() =>
  rollout.value.length > 0 ? Math.round((appliedCount.value / rollout.value.length) * 100) : 0,
)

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

async function loadAll(preserveDraft = false): Promise<void> {
  errorMsg.value = ''
  try {
    const [polRes, rollRes, diagRes, catRes] = await Promise.all([
      apiGet<{ versions: PolicyVersionItem[] }>('/api/v1/policies', props.token),
      apiGet<{ items: PolicyRolloutItem[] }>('/api/v1/policies/rollout', props.token),
      apiGet<{ items: DiagnosticSessionItem[] }>('/api/v1/diagnostics/sessions', props.token),
      apiGet<{ items: WorkflowCatalogEntry[] }>('/api/v1/workflows/catalog', props.token).catch(() => ({ items: [] })),
    ])
    versions.value = polRes.versions ?? []
    rollout.value = rollRes.items ?? []
    diagnostics.value = diagRes.items ?? []
    catalog.value = catRes.items ?? []
    setDynamicWorkflowCatalog(catalog.value)
    if (!preserveDraft) {
      hydrateDraftFromPolicy(versions.value.find(v => v.status === 'published'))
    }
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '加载策略中心失败'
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
  <section class="panel" style="display: grid; gap: 16px;">
    <div style="display: flex; justify-content: space-between; align-items: center;">
      <h2 style="margin: 0;">遥测策略中心（当前编辑基线 v{{ baselineRevision }}）</h2>
      <button type="button" @click="loadAll(false)">刷新并同步基线</button>
    </div>

    <div v-if="statusMsg" style="color: #15803d;">{{ statusMsg }}</div>
    <div v-if="errorMsg" style="color: #b91c1c;">{{ errorMsg }}</div>

    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px;">
      <div>
        <h3>采集策略</h3>
        <label style="font-weight: 600;"><input v-model="draft.enabled" type="checkbox" /> 全局普通业务日志采集开关</label><br />
        <label><input v-model="draft.workflowLifecycle" type="checkbox" /> 工作流生命周期</label><br />
        <label><input v-model="draft.businessOutcomes" type="checkbox" /> 业务确认结果</label><br />
        <label><input v-model="draft.errors" type="checkbox" /> 错误与异常</label><br />
        <label><input v-model="draft.wal" type="checkbox" /> WAL 与恢复</label><br />
        <label>性能采样 (0-1) <input v-model.number="draft.sampleRate" type="number" step="0.05" min="0" max="1" /></label><br />
        <label>慢请求阈值 (ms) <input v-model.number="draft.slowThresholdMs" type="number" min="100" /></label>
      </div>
      <div>
        <h3>增量上传策略</h3>
        <label style="font-weight: 600;"><input v-model="draft.syncEnabled" type="checkbox" /> 启用上传</label><br />
        <label>开始时间 <input v-model="draft.windowStart" type="text" placeholder="12:00" /></label><br />
        <label>结束时间 <input v-model="draft.windowEnd" type="text" placeholder="14:00" /></label><br />
        <label>错峰分钟 <input v-model.number="draft.jitterMinutes" type="number" min="0" /></label><br />
        <label>每批事件数 <input v-model.number="draft.maxBatchEvents" type="number" min="1" max="1000" /></label><br />
        <label>保留天数 <input v-model.number="draft.acknowledgedDays" type="number" min="1" max="365" /></label>
      </div>
    </div>

    <div>
      <h3>工作流级采集覆盖（三态：继承 / 允许 / 禁止）</h3>
      <input
        v-model="workflowQuery"
        type="text"
        placeholder="按工作流 ID、名称或分类筛选"
        style="margin-bottom: 8px; width: 280px;"
      />
      <table v-if="filteredCatalog.length" style="width: 100%; border-collapse: collapse;">
        <thead><tr><th>工作流</th><th>分类</th><th>来源</th><th>策略覆盖</th></tr></thead>
        <tbody>
          <tr v-for="wf in filteredCatalog" :key="wf.workflow_id">
            <td>{{ wf.display_name }} ({{ wf.workflow_id }})</td>
            <td>{{ wf.category_id }}</td>
            <td>{{ wf.source }}</td>
            <td>
              <select
                :value="getWorkflowOverride(wf.workflow_id)"
                @change="setWorkflowOverride(wf.workflow_id, ($event.target as HTMLSelectElement).value as OverrideMode)"
              >
                <option value="inherit">inherit（继承全局）</option>
                <option value="enabled">enabled（允许）</option>
                <option value="disabled">disabled（禁止）</option>
              </select>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else style="opacity: 0.75;">暂无已上报工作流目录（终端上报后自动展示）</p>
    </div>

    <div v-if="changeSummary.length" style="background: rgba(148,163,184,0.12); padding: 8px 12px; border-radius: 6px;">
      <strong>待发布变更预览：</strong>
      <span>{{ changeSummary.join('；') }}</span>
    </div>

    <div style="display: flex; gap: 8px; align-items: center;">
      <input v-model="draft.notes" type="text" placeholder="发布说明（可选）" style="flex: 1;" />
      <button type="button" @click="saveAndPublish">保存并发布新策略</button>
    </div>

    <div>
      <h3>限时开发者诊断</h3>
      <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 8px;">
        <input v-model="diagForm.installationId" type="text" placeholder="终端 ID (installationId)" />
        <select v-if="uniqueCatalog.length" v-model="diagForm.workflowId">
          <option value="">选择工作流</option>
          <option value="*">*（全局授权诊断）</option>
          <option v-for="wf in uniqueCatalog" :key="wf.workflow_id" :value="wf.workflow_id">
            {{ wf.display_name }} ({{ wf.workflow_id }})
          </option>
        </select>
        <input v-else v-model="diagForm.workflowId" type="text" placeholder="工作流 ID" />
        <input v-model.number="diagForm.durationMinutes" type="number" min="5" max="240" style="width: 90px;" />
        <button type="button" @click="startDiagnostic">开启诊断</button>
      </div>
      <table v-if="diagnostics.length" style="width: 100%; border-collapse: collapse;">
        <thead><tr><th>会话</th><th>终端</th><th>工作流</th><th>状态</th><th>过期时间</th><th>操作</th></tr></thead>
        <tbody>
          <tr v-for="d in diagnostics" :key="d.session_id">
            <td>{{ d.session_id }}</td>
            <td>{{ d.installation_id }}</td>
            <td>{{ d.workflow_id }}</td>
            <td>{{ d.status }}</td>
            <td>{{ d.expires_at }}</td>
            <td>
              <button v-if="d.status === 'active'" type="button" @click="revokeDiagnostic(d.session_id)">撤销</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div>
      <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px;">
        <h3 style="margin: 0;">终端策略生效情况</h3>
        <select v-model="rolloutFilter">
          <option value="all">全部状态</option>
          <option value="applied">已应用</option>
          <option value="pending">待应用</option>
          <option value="rejected">已拒绝</option>
          <option value="offline">离线</option>
          <option value="revoked">已吊销</option>
        </select>
      </div>
      <p style="margin: 4px 0 8px; opacity: 0.85;">
        目标终端：{{ rollout.length }}
        · 当前目标版本应用率：{{ adoptionPct }}%
        · 已应用：{{ appliedCount }}
        · 待应用：{{ rollout.filter(r => (r.policyApplicationState || r.state) === 'pending').length }}
        · 拒绝：{{ rollout.filter(r => (r.policyApplicationState || r.state) === 'rejected').length }}
        · 离线：{{ rollout.filter(r => r.connectivityState === 'offline').length }}
        · 已吊销：{{ rollout.filter(r => (r.policyApplicationState || r.state) === 'revoked').length }}
      </p>
      <table v-if="filteredRollout.length" style="width: 100%; border-collapse: collapse;">
        <thead><tr><th>终端</th><th>部门</th><th>版本</th><th>当前策略</th><th>目标策略</th><th>应用状态</th><th>在线状态</th><th>错误原因</th><th>最近检查</th></tr></thead>
        <tbody>
          <tr v-for="r in filteredRollout" :key="r.installation_id">
            <td>{{ r.installation_id }}</td>
            <td>{{ r.department_id || '-' }}</td>
            <td>{{ r.extension_version }}</td>
            <td>v{{ r.applied_revision }}</td>
            <td>v{{ r.target_revision }}</td>
            <td>{{ r.policyApplicationState || r.state }}</td>
            <td>{{ r.connectivityState || 'unknown' }}</td>
            <td>{{ r.last_error || '-' }}</td>
            <td>{{ r.last_checked_at || '暂无连接' }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else>暂无匹配终端记录</p>
    </div>

    <div>
      <h3>发布历史</h3>
      <table v-if="versions.length" style="width: 100%; border-collapse: collapse;">
        <thead><tr><th>版本</th><th>状态</th><th>发布人</th><th>时间</th><th>说明</th><th>操作</th></tr></thead>
        <tbody>
          <tr v-for="v in versions" :key="`${v.policy_id}-${v.revision}`">
            <td>v{{ v.revision }}</td>
            <td>{{ v.status }}</td>
            <td>{{ v.created_by }}</td>
            <td>{{ v.published_at || v.created_at }}</td>
            <td>{{ v.notes || '-' }}</td>
            <td>
              <button v-if="v.status === 'superseded'" type="button" @click="rollbackTo(v.revision)">回滚</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
