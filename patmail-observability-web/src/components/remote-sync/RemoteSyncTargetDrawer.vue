<script setup lang="ts">
import type { RemoteSyncCommandEventItem, RemoteSyncCommandTargetItem } from '../../models/remote-sync'
import { sourceSystemLabel } from '../../utils/domain-labels'
import { formatDateTimeInTz } from '../../utils/duration-format'
import DetailDrawer from '../common/DetailDrawer.vue'

defineProps<{
  target: RemoteSyncCommandTargetItem | null
  events: readonly RemoteSyncCommandEventItem[]
  eventsLoading: boolean
  timezone: string
}>()

const emit = defineEmits<{
  close: []
  viewRuns: [installationId: string]
  openTrace: []
}>()
</script>

<template>
  <DetailDrawer
    :open="Boolean(target)"
    :title="target ? (target.deviceAlias || target.maskedInstallationId) : '明细'"
    subtitle="脱敏命令回执与执行诊断"
    @close="emit('close')"
  >
    <div v-if="target" class="kv-grid">
      <div>
        <span class="muted">账号别名：</span>
        <strong>{{ target.accountDisplayAlias || target.accountId || '待识别' }}</strong>
        <template v-if="target.accountId">（<code class="mono">{{ target.accountId }}</code>）</template>
      </div>
      <div><span class="muted">来源：</span>{{ target.sourceSystemId ? sourceSystemLabel(target.sourceSystemId) : '—' }}</div>
      <div>
        <span class="muted">业务部门：</span>
        {{ target.businessDepartmentName || target.departmentName || (target.departmentId !== 'unassigned' ? target.departmentId : '待识别') }}
      </div>
      <div><span class="muted">状态：</span><strong>{{ target.statusLabelZh }}</strong>（<code class="mono">{{ target.status }}</code>）</div>
      <div><span class="muted">等待原因：</span>{{ target.waitReason || '—' }}</div>
      <div><span class="muted">租约代次 / 尝试：</span>gen {{ target.leaseGeneration }} / attempt {{ target.attempt }}</div>
      <div><span class="muted">关联会话 ID：</span><code class="mono">{{ target.syncSessionId || '—' }}</code></div>
      <div><span class="muted">最近错误码：</span>{{ target.lastErrorCode || '—' }}</div>
      <div><span class="muted">最近联系时间：</span>{{ formatDateTimeInTz(target.lastContactAt, timezone, '等待终端联系') }}</div>
      <div v-if="target.reconcileSummary" class="alert-banner info">
        对账摘要：扫描 {{ target.reconcileSummary.scannedCount ?? 0 }} / 已存在 {{ target.reconcileSummary.existingCount ?? 0 }} / 初始缺口 {{ target.reconcileSummary.initialMissingCount ?? target.reconcileSummary.missingRecoverableCount ?? 0 }} / 已补回 {{ target.reconcileSummary.recoveredCount ?? (Number(target.reconcileSummary.backfilledAcceptedCount ?? 0) + Number(target.reconcileSummary.backfilledDuplicateCount ?? 0)) }} / 剩余缺口 {{ target.reconcileSummary.remainingMissingCount ?? target.missingCount ?? 0 }}
      </div>
      <div class="drawer-actions">
        <button type="button" class="btn sm ghost" @click="emit('viewRuns', target.installationId)">
          查看关联运行
        </button>
        <button type="button" class="btn sm ghost" @click="emit('openTrace')">
          打开链路追踪
        </button>
      </div>
      <div class="timeline-section">
        <h4 style="margin: 8px 0 4px; font-size: 13px">审计时间线（脱敏）</h4>
        <p v-if="eventsLoading" class="muted" style="font-size: 12px">加载时间线中…</p>
        <ul v-else-if="events.length" class="timeline-list">
          <li v-for="ev in events" :key="ev.eventId">
            <span class="mono">{{ formatDateTimeInTz(ev.createdAt, timezone) }}</span>
            <strong>{{ ev.eventKind }}</strong>
            <span v-if="ev.fromStatus || ev.toStatus" class="muted">({{ ev.fromStatus || '—' }} → {{ ev.toStatus || '—' }})</span>
            <span v-if="ev.reasonCode" class="muted">· {{ ev.reasonCode }}</span>
          </li>
        </ul>
        <p v-else class="muted" style="font-size: 12px">暂无设备审计记录</p>
      </div>
    </div>
  </DetailDrawer>
</template>

<style scoped>
.kv-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
}

.drawer-actions {
  display: flex;
  gap: 8px;
  margin-top: 4px;
  flex-wrap: wrap;
}

.timeline-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
}

.timeline-list li {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 6px 8px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
}
</style>
