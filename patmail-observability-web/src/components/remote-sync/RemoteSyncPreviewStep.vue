<script setup lang="ts">
import { ref } from 'vue'
import type { RemoteSyncCommandType, RemoteSyncPreviewResponse } from '../../models/remote-sync'
import { formatDateTimeInTz } from '../../utils/duration-format'
import CopyButton from '../common/CopyButton.vue'

defineProps<{
  preview: RemoteSyncPreviewResponse
  commandType: RemoteSyncCommandType
  reason: string
  idempotencyKey: string
  confirmLargeScope: boolean
  timezone: string
}>()

const emit = defineEmits<{
  'update:confirmLargeScope': [val: boolean]
}>()

const showExcluded = ref(false)
</script>

<template>
  <div class="preview-step" data-testid="remote-sync-preview">
    <div class="alert-banner info">{{ preview.deliveryNotice }}</div>

    <div class="preview-grid">
      <div class="pv-item"><span class="muted">冻结目标数</span><strong class="tabular">{{ preview.targetCount }} 台</strong></div>
      <div class="pv-item"><span class="muted">排除设备数</span><strong class="tabular">{{ preview.excludedCount }} 台</strong></div>
      <div class="pv-item"><span class="muted">能力未知设备</span><strong class="tabular">{{ preview.unknownCapabilityCount }} 台</strong></div>
      <div class="pv-item"><span class="muted">预计待传事件</span><strong class="tabular">{{ preview.estimatedPendingEvents ?? '未知' }}</strong></div>
      <div class="pv-item"><span class="muted">模式</span><strong>{{ commandType === 'FLUSH_PENDING' ? '强制清空待传日志' : '保留期对账并补传' }}</strong></div>
      <div class="pv-item"><span class="muted">截止时间</span><span class="mono">{{ formatDateTimeInTz(preview.expiresAt, timezone) }}</span></div>
    </div>

    <div v-if="preview.excluded && preview.excluded.length > 0" class="excluded-box">
      <button type="button" class="btn sm ghost" @click="showExcluded = !showExcluded">
        {{ showExcluded ? '▾ 收起排除设备明细' : `▸ 查看排除设备明细（${preview.excluded.length} 台）` }}
      </button>
      <div v-if="showExcluded" class="table-wrap" style="max-height: 180px; overflow-y: auto">
        <table>
          <thead><tr><th>设备</th><th>排除原因</th></tr></thead>
          <tbody>
            <tr v-for="ex in preview.excluded" :key="ex.installationId">
              <td class="mono">{{ ex.maskedInstallationId }}</td>
              <td>{{ ex.reason }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="preview.filterExclusionNote" class="alert-banner warn">{{ preview.filterExclusionNote }}</div>

    <label v-if="preview.requiresLargeScopeConfirm" class="confirm-box">
      <input
        type="checkbox"
        :checked="confirmLargeScope"
        @change="emit('update:confirmLargeScope', ($event.target as HTMLInputElement).checked)"
      />
      <span>确认向这 {{ preview.targetCount }} 台终端下发（无需员工操作，仅空闲时执行）。</span>
    </label>

    <div class="pv-meta muted">
      <span>原因：{{ reason }}</span>
      <span class="pv-idem">
        幂等键：<code>{{ idempotencyKey }}</code>
        <CopyButton :value="idempotencyKey" />
      </span>
    </div>
  </div>
</template>

<style scoped>
.preview-step {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.preview-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
}

.pv-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
  font-size: 12px;
}

.pv-item strong {
  font-size: 14px;
  color: var(--text-primary);
}

.excluded-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: flex-start;
}

.confirm-box {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--status-warn-soft);
  border: 1px solid var(--status-warn-border);
  color: var(--status-warn-text);
  font-size: 12px;
  cursor: pointer;
}

.pv-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}

.pv-idem {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
</style>
