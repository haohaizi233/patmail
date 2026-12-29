<script setup lang="ts">
import { ref } from 'vue'
import type { DiagnosticSessionItem, PolicyRolloutItem, WorkflowCatalogEntry } from '../../services/api'
import { policyVersionStatusLabel } from '../../utils/domain-labels'
import { formatDateTimeInTz } from '../../utils/duration-format'
import TruncatedText from '../common/TruncatedText.vue'

defineProps<{
  catalog: readonly WorkflowCatalogEntry[]
  rollout: readonly PolicyRolloutItem[]
  diagnostics: readonly DiagnosticSessionItem[]
  timezone: string
  canWrite?: boolean
}>()

const emit = defineEmits<{
  start: [payload: { installationId: string; workflowId: string; durationMinutes: number }]
  revoke: [sessionId: string]
}>()

const installationId = ref('')
const workflowId = ref('')
const durationMinutes = ref(30)

function onStart(): void {
  if (!installationId.value.trim() || !workflowId.value.trim()) return
  emit('start', {
    installationId: installationId.value.trim(),
    workflowId: workflowId.value.trim(),
    durationMinutes: durationMinutes.value,
  })
}

function badgeClass(status: string): string {
  if (status === 'published' || status === 'active') return 'badge ok'
  if (status === 'draft') return 'badge warn'
  if (status === 'revoked') return 'badge err'
  return 'badge neutral'
}
</script>

<template>
  <div class="card pc-section">
    <div class="card-head" style="margin-bottom: 0">
      <div class="card-title-group">
        <h3 class="card-title">限时开发者诊断</h3>
        <span class="card-sub">按终端与工作流临时开启高细粒度诊断会话</span>
      </div>
    </div>

    <div v-if="canWrite" class="pc-diag-bar">
      <input
        v-model="installationId"
        type="text"
        list="policy-rollout-inst-list"
        placeholder="选择或输入终端 ID"
        class="field-input compact pc-diag-id"
      />
      <datalist id="policy-rollout-inst-list">
        <option v-for="r in rollout" :key="r.installation_id" :value="r.installation_id">
          {{ r.department_id || '未分部门' }} · v{{ r.extension_version }}
        </option>
      </datalist>

      <select v-if="catalog.length" v-model="workflowId" class="field-select compact pc-diag-wf">
        <option value="">选择工作流</option>
        <option value="*">*（全局授权诊断）</option>
        <option v-for="wf in catalog" :key="wf.workflow_id" :value="wf.workflow_id">
          {{ wf.display_name }} ({{ wf.workflow_id }})
        </option>
      </select>
      <input v-else v-model="workflowId" type="text" placeholder="工作流 ID" class="field-input compact pc-diag-wf" />

      <div class="pc-diag-duration">
        <input
          v-model.number="durationMinutes"
          type="number"
          min="5"
          max="240"
          class="field-input compact"
          aria-label="诊断时长（分钟）"
        />
        <span class="muted nowrap" style="font-size: 12px;">分钟</span>
      </div>
      <button type="button" class="btn primary sm" @click="onStart">开启诊断</button>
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
            <th v-if="canWrite">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="d in diagnostics" :key="d.session_id">
            <td><TruncatedText :text="d.session_id" mono max-width="150px" copyable /></td>
            <td><TruncatedText :text="d.installation_id" mono max-width="160px" copyable /></td>
            <td class="mono">{{ d.workflow_id }}</td>
            <td><span :class="badgeClass(d.status)">{{ policyVersionStatusLabel(d.status) }}</span></td>
            <td class="nowrap muted">{{ formatDateTimeInTz(d.expires_at, timezone, '—') }}</td>
            <td v-if="canWrite">
              <button
                v-if="d.status === 'active'"
                type="button"
                class="btn sm danger"
                @click="emit('revoke', d.session_id)"
              >
                撤销
              </button>
              <span v-else class="muted">-</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty" style="padding: 18px 12px;">暂无限时诊断会话</div>
  </div>
</template>

<style scoped>
.pc-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.pc-diag-bar {
  display: flex;
  gap: 8px;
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
  width: 112px;
}

.pc-diag-duration .field-input {
  width: 100%;
}
</style>
