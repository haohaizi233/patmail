<script setup lang="ts">
import { onMounted, ref } from 'vue'
import {
  apiGet,
  apiPost,
  type DiagnosticSessionItem,
  type PolicyRolloutItem,
  type PolicyVersionItem,
} from '../services/api'

const props = defineProps<{ token: string }>()

const versions = ref<PolicyVersionItem[]>([])
const rollout = ref<PolicyRolloutItem[]>([])
const diagnostics = ref<DiagnosticSessionItem[]>([])
const statusMsg = ref('')
const errorMsg = ref('')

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
  windowStart: '12:00',
  windowEnd: '14:00',
  jitterMinutes: 90,
  maxBatchEvents: 250,
  maxBatchBytes: 262144,
  acknowledgedDays: 7,
  notes: '',
})

const diagForm = ref({
  installationId: '',
  workflowId: '',
  durationMinutes: 30,
})

async function loadAll(): Promise<void> {
  errorMsg.value = ''
  try {
    const [polRes, rollRes, diagRes] = await Promise.all([
      apiGet<{ versions: PolicyVersionItem[] }>('/api/v1/policies', props.token),
      apiGet<{ items: PolicyRolloutItem[] }>('/api/v1/policies/rollout', props.token),
      apiGet<{ items: DiagnosticSessionItem[] }>('/api/v1/diagnostics/sessions', props.token),
    ])
    versions.value = polRes.versions ?? []
    rollout.value = rollRes.items ?? []
    diagnostics.value = diagRes.items ?? []
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '加载策略中心失败'
  }
}

async function saveAndPublish(): Promise<void> {
  statusMsg.value = ''
  errorMsg.value = ''
  try {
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
          timezone: 'Asia/Shanghai',
          windowStart: draft.value.windowStart,
          windowEnd: draft.value.windowEnd,
          jitterMinutes: Number(draft.value.jitterMinutes),
          maxBatchEvents: Number(draft.value.maxBatchEvents),
          maxBatchBytes: Number(draft.value.maxBatchBytes),
          compression: 'gzip',
          catchUpMissedWindow: true,
        },
        retention: {
          acknowledgedDays: Number(draft.value.acknowledgedDays),
          diagnosticDays: 7,
        },
        notes: draft.value.notes || undefined,
      },
      props.token,
    )
    await apiPost('/api/v1/policies/enterprise-default/publish', { revision: created.revision }, props.token)
    statusMsg.value = `已发布企业策略 v${created.revision}`
    await loadAll()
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
    await loadAll()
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
    statusMsg.value = '已创建限时诊断会话'
    await loadAll()
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '创建诊断失败'
  }
}

async function revokeDiagnostic(sessionId: string): Promise<void> {
  try {
    await apiPost(`/api/v1/diagnostics/sessions/${sessionId}/revoke`, {}, props.token)
    statusMsg.value = `已撤销诊断会话 ${sessionId}`
    await loadAll()
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '撤销失败'
  }
}

onMounted(() => {
  void loadAll()
})
</script>

<template>
  <section class="panel" style="display: grid; gap: 16px;">
    <div style="display: flex; justify-content: space-between; align-items: center;">
      <h2 style="margin: 0;">遥测策略中心</h2>
      <button type="button" @click="loadAll">刷新</button>
    </div>

    <div v-if="statusMsg" style="color: #15803d;">{{ statusMsg }}</div>
    <div v-if="errorMsg" style="color: #b91c1c;">{{ errorMsg }}</div>

    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px;">
      <div>
        <h3>采集策略</h3>
        <label><input v-model="draft.workflowLifecycle" type="checkbox" /> 工作流生命周期</label><br />
        <label><input v-model="draft.businessOutcomes" type="checkbox" /> 业务确认结果</label><br />
        <label><input v-model="draft.errors" type="checkbox" /> 错误与异常</label><br />
        <label><input v-model="draft.wal" type="checkbox" /> WAL 与恢复</label><br />
        <label>性能采样 (0-1) <input v-model.number="draft.sampleRate" type="number" step="0.05" min="0" max="1" /></label><br />
        <label>慢请求阈值 (ms) <input v-model.number="draft.slowThresholdMs" type="number" min="100" /></label>
      </div>
      <div>
        <h3>增量上传策略</h3>
        <label><input v-model="draft.syncEnabled" type="checkbox" /> 启用上传</label><br />
        <label>开始时间 <input v-model="draft.windowStart" type="text" placeholder="12:00" /></label><br />
        <label>结束时间 <input v-model="draft.windowEnd" type="text" placeholder="14:00" /></label><br />
        <label>错峰分钟 <input v-model.number="draft.jitterMinutes" type="number" min="0" /></label><br />
        <label>每批事件数 <input v-model.number="draft.maxBatchEvents" type="number" min="1" max="1000" /></label><br />
        <label>保留天数 <input v-model.number="draft.acknowledgedDays" type="number" min="1" max="365" /></label>
      </div>
    </div>

    <div style="display: flex; gap: 8px; align-items: center;">
      <input v-model="draft.notes" type="text" placeholder="发布说明（可选）" style="flex: 1;" />
      <button type="button" @click="saveAndPublish">保存并发布新策略</button>
    </div>

    <div>
      <h3>限时开发者诊断</h3>
      <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 8px;">
        <input v-model="diagForm.installationId" type="text" placeholder="终端 ID (installationId)" />
        <input v-model="diagForm.workflowId" type="text" placeholder="工作流 ID (如 pct-reminder)" />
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
      <h3>终端策略生效情况</h3>
      <p style="margin: 4px 0 8px; opacity: 0.85;">
        目标终端：{{ rollout.length }}
        · 已应用：{{ rollout.filter(r => (r.policyApplicationState || r.state) === 'applied').length }}
        · 待应用：{{ rollout.filter(r => (r.policyApplicationState || r.state) === 'pending').length }}
        · 拒绝：{{ rollout.filter(r => (r.policyApplicationState || r.state) === 'rejected').length }}
        · 离线：{{ rollout.filter(r => r.connectivityState === 'offline').length }}
        · 已吊销：{{ rollout.filter(r => (r.policyApplicationState || r.state) === 'revoked').length }}
      </p>
      <table v-if="rollout.length" style="width: 100%; border-collapse: collapse;">
        <thead><tr><th>终端</th><th>部门</th><th>版本</th><th>当前策略</th><th>目标策略</th><th>应用状态</th><th>在线状态</th><th>错误原因</th><th>最近检查</th></tr></thead>
        <tbody>
          <tr v-for="r in rollout" :key="r.installation_id">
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
      <p v-else>暂无终端记录</p>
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
