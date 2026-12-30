<script setup lang="ts">
import type { InstallationDetailResponse } from '../../models/diagnostics'
import type { WindowCoverageDeviceItem } from '../../services/administration-api'
import { formatDateTimeInTz, formatDuration } from '../../utils/duration-format'
import { maskInstallationId } from '../../utils/number-format'
import CopyButton from '../common/CopyButton.vue'
import DetailDrawer from '../common/DetailDrawer.vue'
import EmptyState from '../common/EmptyState.vue'
import StatusBadge from '../common/StatusBadge.vue'

defineProps<{
  open: boolean
  detail: InstallationDetailResponse | null
  coverage: WindowCoverageDeviceItem | null
  timezone: string
}>()

const emit = defineEmits<{
  close: []
  viewRuns: [installationId: string]
}>()
</script>

<template>
  <DetailDrawer
    :open="open"
    :title="detail ? maskInstallationId(detail.installation.installation_id) : '终端详情'"
    subtitle="同步批次、策略状态与最近执行记录"
    @close="emit('close')"
  >
    <div v-if="detail" class="drawer-stack">
      <div class="alert-banner info">{{ detail.queueEvidenceNote }}</div>
      <div class="kv-grid">
        <div class="kv-inline">
          <span class="muted">完整终端 ID：</span>
          <code class="mono break-all">{{ detail.installation.installation_id }}</code>
          <CopyButton :value="detail.installation.installation_id" />
        </div>
        <div>
          <span class="muted">策略应用：</span>
          <StatusBadge
            :status="detail.policyState.state"
            :label="`${detail.policyState.state} (rev ${detail.policyState.appliedRevision ?? '—'} / ${detail.policyState.targetRevision ?? '—'})`"
          />
        </div>
        <div><span class="muted">已知队列快照：</span><strong>{{ detail.installation.estimated_queue_size ?? '未知' }}</strong></div>
        <div v-if="detail.installation.associatedAccounts?.length">
          <span class="muted">关联知易通账号：</span>
          <span
            v-for="acct in detail.installation.associatedAccounts"
            :key="acct.accountId"
            class="badge neutral"
            style="margin-right: 6px"
          >
            {{ acct.displayAlias }}<template v-if="acct.businessDepartmentName"> · {{ acct.businessDepartmentName }}</template>
          </span>
        </div>
        <template v-if="coverage">
          <div><span class="muted">窗口结论：</span><strong>{{ coverage.reasonLabelZh }}</strong>（<code class="mono">{{ coverage.reasonCode }}</code>）</div>
          <div><span class="muted">会话 ID / 策略：</span><code class="mono">{{ coverage.matchedSessionId || '—' }}</code> · rev {{ coverage.policyRevision ?? '—' }}</div>
          <div>
            <span class="muted">期初目标 / 已确认 / 待传 / 在途：</span>
            <span class="tabular">{{ coverage.cohortTargetCount ?? '—' }} / {{ coverage.cohortAckedCount ?? '—' }} / {{ coverage.pendingCount ?? '—' }} / {{ coverage.inFlightCount ?? '—' }}</span>
          </div>
          <div v-if="coverage.category === 'empty_check_verified'" class="muted" style="font-size: 12px">
            本次为空检查，无运行记录。
          </div>
          <div v-else-if="coverage.runCount > 0">
            <button type="button" class="btn sm ghost" @click="emit('viewRuns', detail.installation.installation_id)">
              查看关联运行记录 →
            </button>
          </div>
        </template>
      </div>

      <h4>最近上报批次（发送前队列快照）</h4>
      <div v-if="detail.recentBatches.length" class="table-wrap">
        <table>
          <thead><tr><th>接收时间</th><th>事件数</th><th>接收/重复/拒收</th><th>触发 / 原始来源</th><th>发送前队列</th></tr></thead>
          <tbody>
            <tr v-for="b in detail.recentBatches" :key="b.batch_id">
              <td class="mono nowrap">{{ formatDateTimeInTz(b.received_at, timezone) }}</td>
              <td class="tabular">{{ b.event_count }}</td>
              <td class="tabular">{{ b.accepted_count }} / {{ b.duplicate_count }} / {{ b.rejected_count }}</td>
              <td>
                <span class="badge neutral">{{ b.sync_trigger || '未知' }}</span>
                <span v-if="b.root_trigger && b.root_trigger !== b.sync_trigger" class="muted"> ← {{ b.root_trigger }}</span>
              </td>
              <td class="tabular">{{ b.queue_remaining ?? '未知' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="暂无上报批次" />

      <h4>ACK 提交后同步会话回执（最终队列证据）</h4>
      <div v-if="detail.recentSyncSessions?.length" class="table-wrap">
        <table>
          <thead><tr><th>回执时间</th><th>策略/窗口</th><th>原始来源</th><th>Cohort</th><th>最终队列状态</th></tr></thead>
          <tbody>
            <tr v-for="s in detail.recentSyncSessions" :key="s.sync_session_id">
              <td class="mono nowrap">{{ formatDateTimeInTz(s.queue_snapshot_at || s.received_at, timezone) }}</td>
              <td class="mono">rev {{ s.policy_revision ?? '—' }} · {{ s.window_start || '12:00' }}-{{ s.window_end || '14:00' }}</td>
              <td><span class="badge neutral">{{ s.root_trigger || s.trigger }}</span></td>
              <td class="tabular">hw={{ s.cohort_high_water_seq ?? '—' }} / 待传={{ s.cohort_pending_count ?? '—' }}</td>
              <td><StatusBadge :status="s.queue_state === 'drained' || s.queue_state === 'cohort_drained' ? 'healthy' : 'delayed'" :label="s.queue_state" /></td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="暂无 ACK 后同步会话回执" description="旧版终端仅上报发送前快照，升级后可核验 ACK 提交后最终队列状态。" />

      <h4>最近执行记录</h4>
      <div v-if="detail.recentRuns.length" class="table-wrap">
        <table>
          <thead><tr><th>Run ID</th><th>状态</th><th>耗时</th></tr></thead>
          <tbody>
            <tr v-for="r in detail.recentRuns" :key="r.run_id">
              <td class="mono break-all">{{ r.run_id }}</td>
              <td><StatusBadge :status="r.status" /></td>
              <td class="tabular mono">{{ formatDuration(r.duration_ms) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
    <div v-else class="empty">加载终端详情中…</div>
  </DetailDrawer>
</template>

<style scoped>
.drawer-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.drawer-stack h4 {
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--text-secondary);
}

.kv-grid {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}

.kv-inline {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
</style>
