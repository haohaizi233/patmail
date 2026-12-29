<script setup lang="ts">
import { computed, ref } from 'vue'
import type { PolicyRolloutItem } from '../../services/api'
import { connectivityStateLabel, policyAppStateLabel } from '../../utils/domain-labels'
import { formatDateTimeInTz } from '../../utils/duration-format'
import TruncatedText from '../common/TruncatedText.vue'

type RolloutFilter = 'all' | 'applied' | 'pending' | 'rejected' | 'offline' | 'revoked'

const props = defineProps<{
  rollout: readonly PolicyRolloutItem[]
  timezone: string
}>()

const rolloutFilter = ref<RolloutFilter>('all')
const search = ref('')

const appliedCount = computed(
  () => props.rollout.filter(r => (r.policyApplicationState || r.state) === 'applied').length,
)
const pendingCount = computed(
  () => props.rollout.filter(r => (r.policyApplicationState || r.state) === 'pending').length,
)
const rejectedCount = computed(
  () => props.rollout.filter(r => (r.policyApplicationState || r.state) === 'rejected').length,
)
const offlineCount = computed(
  () => props.rollout.filter(r => r.connectivityState === 'offline').length,
)
const revokedCount = computed(
  () => props.rollout.filter(r => (r.policyApplicationState || r.state) === 'revoked').length,
)
const adoptionPct = computed(() =>
  props.rollout.length > 0 ? Math.round((appliedCount.value / props.rollout.length) * 100) : 0,
)

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase()
  return props.rollout.filter(r => {
    const appState = r.policyApplicationState || r.state
    if (rolloutFilter.value === 'offline' && r.connectivityState !== 'offline') return false
    if (rolloutFilter.value !== 'all' && rolloutFilter.value !== 'offline' && appState !== rolloutFilter.value) {
      return false
    }
    if (!q) return true
    return (
      r.installation_id.toLowerCase().includes(q) ||
      (r.department_id || '').toLowerCase().includes(q) ||
      (r.extension_version || '').toLowerCase().includes(q)
    )
  })
})

function appBadge(state: string): string {
  if (state === 'applied') return 'badge ok'
  if (state === 'pending') return 'badge warn'
  if (state === 'rejected' || state === 'revoked') return 'badge err'
  return 'badge neutral'
}

function connBadge(state: string): string {
  if (state === 'online') return 'badge ok'
  if (state === 'offline') return 'badge err'
  return 'badge neutral'
}
</script>

<template>
  <div class="card pc-section">
    <div class="card-head">
      <div class="card-title-group">
        <h3 class="card-title">终端策略生效情况</h3>
        <span class="card-sub">点击下方状态卡片可快速筛选对应终端</span>
      </div>
      <div class="card-actions">
        <input v-model="search" class="field-input compact" placeholder="搜索终端 / 部门 / 版本" style="width: 200px;" />
        <select v-model="rolloutFilter" class="field-select compact">
          <option value="all">全部状态</option>
          <option value="applied">已应用</option>
          <option value="pending">待应用</option>
          <option value="rejected">已拒绝</option>
          <option value="offline">离线</option>
          <option value="revoked">已吊销</option>
        </select>
      </div>
    </div>

    <div class="pc-kpi-strip">
      <button type="button" class="pc-kpi-item" :class="{ active: rolloutFilter === 'all' }" @click="rolloutFilter = 'all'">
        <span>目标终端</span>
        <strong class="tabular">{{ rollout.length }}</strong>
      </button>
      <div class="pc-kpi-item accent">
        <span>应用率</span>
        <strong class="tabular">{{ adoptionPct }}%</strong>
      </div>
      <button type="button" class="pc-kpi-item ok" :class="{ active: rolloutFilter === 'applied' }" @click="rolloutFilter = 'applied'">
        <span>已应用</span>
        <strong class="tabular">{{ appliedCount }}</strong>
      </button>
      <button type="button" class="pc-kpi-item warn" :class="{ active: rolloutFilter === 'pending' }" @click="rolloutFilter = 'pending'">
        <span>待应用</span>
        <strong class="tabular">{{ pendingCount }}</strong>
      </button>
      <button type="button" class="pc-kpi-item err" :class="{ active: rolloutFilter === 'rejected' }" @click="rolloutFilter = 'rejected'">
        <span>拒绝</span>
        <strong class="tabular">{{ rejectedCount }}</strong>
      </button>
      <button type="button" class="pc-kpi-item" :class="{ active: rolloutFilter === 'offline' }" @click="rolloutFilter = 'offline'">
        <span>离线</span>
        <strong class="tabular">{{ offlineCount }}</strong>
      </button>
      <button type="button" class="pc-kpi-item" :class="{ active: rolloutFilter === 'revoked' }" @click="rolloutFilter = 'revoked'">
        <span>已吊销</span>
        <strong class="tabular">{{ revokedCount }}</strong>
      </button>
    </div>

    <div v-if="filtered.length" class="table-wrap table-scroll-y">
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
          <tr v-for="r in filtered" :key="r.installation_id">
            <td><TruncatedText :text="r.installation_id" mono max-width="180px" copyable /></td>
            <td>{{ r.department_id || '-' }}</td>
            <td class="mono">{{ r.extension_version }}</td>
            <td><span class="badge neutral tabular">v{{ r.applied_revision }}</span></td>
            <td><span class="badge brand tabular">v{{ r.target_revision }}</span></td>
            <td>
              <span :class="appBadge(r.policyApplicationState || r.state)" :title="r.policyApplicationState || r.state">
                {{ policyAppStateLabel(r.policyApplicationState || r.state) }}
              </span>
            </td>
            <td>
              <span :class="connBadge(r.connectivityState || 'unknown')" :title="r.connectivityState || 'unknown'">
                {{ connectivityStateLabel(r.connectivityState || 'unknown') }}
              </span>
            </td>
            <td class="muted">
              <TruncatedText :text="r.last_error || '-'" max-width="200px" />
            </td>
            <td class="nowrap muted" :title="r.last_checked_at || ''">
              {{ formatDateTimeInTz(r.last_checked_at, timezone, '暂无连接') }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty" style="padding: 18px 12px;">暂无匹配终端记录</div>
  </div>
</template>

<style scoped>
.pc-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.pc-kpi-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(105px, 1fr));
  gap: 8px;
}

.pc-kpi-item {
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  padding: 10px 12px;
  background: var(--bg-subtle);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  font-family: inherit;
  cursor: pointer;
  transition: border-color var(--motion-fast) var(--ease-standard), box-shadow var(--motion-fast) var(--ease-standard);
}

div.pc-kpi-item {
  cursor: default;
}

.pc-kpi-item.active {
  box-shadow: 0 0 0 2px var(--brand-border);
  border-color: var(--brand-primary);
}

.pc-kpi-item span {
  font-size: 11px;
  color: var(--text-secondary);
}

.pc-kpi-item strong {
  font-size: 19px;
  line-height: 1.1;
  color: var(--text-primary);
}

.pc-kpi-item.accent {
  background: var(--brand-soft);
  border-color: var(--brand-border);
}
.pc-kpi-item.accent strong { color: var(--brand-text); }

.pc-kpi-item.ok {
  background: var(--status-success-soft);
  border-color: var(--status-success-border);
}
.pc-kpi-item.ok strong { color: var(--status-success-text); }

.pc-kpi-item.warn {
  background: var(--status-warn-soft);
  border-color: var(--status-warn-border);
}
.pc-kpi-item.warn strong { color: var(--status-warn-text); }

.pc-kpi-item.err {
  background: var(--status-error-soft);
  border-color: var(--status-error-border);
}
.pc-kpi-item.err strong { color: var(--status-error-text); }
</style>
