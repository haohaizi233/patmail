<script setup lang="ts">
import { computed } from 'vue'
import type { WindowCoverageResponse } from '../../services/administration-api'
import { windowReasonLabel } from '../../utils/domain-labels'
import { formatPercent } from '../../utils/number-format'

const props = defineProps<{
  coverage: WindowCoverageResponse
}>()

const emit = defineEmits<{
  reasonClick: [code: string]
}>()

const pct = computed(() => {
  if (!props.coverage.rosterCount) return 0
  return Math.max(0, Math.min(100, Math.round((props.coverage.checkExecutedCount / props.coverage.rosterCount) * 100)))
})
</script>

<template>
  <section class="card" data-testid="window-coverage-card">
    <div class="card-head">
      <div class="card-title-group">
        <h3 class="card-title">午间同步窗口覆盖（{{ coverage.windowDate }}）</h3>
        <span class="card-sub">
          [{{ coverage.windowStart }}, {{ coverage.windowEnd }}) {{ coverage.timezone }} · 策略 rev {{ coverage.policyRevision }}
        </span>
      </div>
      <span
        class="badge"
        :class="coverage.inProgress ? 'info' : coverage.unverifiedCount === 0 && coverage.rosterCount > 0 ? 'ok' : 'warn'"
      >
        {{ coverage.inProgress ? '窗口进行中' : '窗口已闭合' }}
      </span>
    </div>

    <div v-if="coverage.rosterCount === 0" class="muted" style="font-size: 13px">暂无适用终端</div>
    <template v-else>
      <div class="wc-progress-wrap" aria-hidden="true">
        <div class="wc-progress-bar" :style="{ width: `${pct}%` }" />
      </div>
      <div class="window-cov-grid">
        <div class="wc-stat">
          <span class="wc-label">按时检查覆盖</span>
          <strong class="tabular">
            {{ coverage.checkExecutedCount }} / {{ coverage.rosterCount }}（{{ formatPercent(coverage.checkCoverageRate) }}）
          </strong>
        </div>
        <div class="wc-stat">
          <span class="wc-label">已验证业务上传</span>
          <strong class="tabular">{{ coverage.businessUploadVerifiedCount }} 台</strong>
          <small class="muted">占名单 {{ formatPercent(coverage.businessUploadShare) }}</small>
        </div>
        <div class="wc-stat">
          <span class="wc-label">无业务检查已验证</span>
          <strong class="tabular">{{ coverage.emptyCheckVerifiedCount }} 台</strong>
        </div>
        <div class="wc-stat">
          <span class="wc-label">待核实</span>
          <strong class="tabular" :class="coverage.unverifiedCount > 0 ? 'text-warn' : ''">{{ coverage.unverifiedCount }} 台</strong>
        </div>
      </div>
    </template>

    <div v-if="coverage.unverifiedByReason && Object.keys(coverage.unverifiedByReason).length" class="wc-reasons">
      <button
        v-for="(cnt, code) in coverage.unverifiedByReason"
        :key="code"
        type="button"
        class="wc-chip"
        :title="`${code}：${cnt} 台`"
        @click="emit('reasonClick', String(code))"
      >
        {{ windowReasonLabel(String(code)) }}：{{ cnt }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.wc-progress-wrap {
  height: 6px;
  width: 100%;
  border-radius: var(--radius-pill);
  background: var(--bg-subtle);
  overflow: hidden;
  margin-bottom: 12px;
}

.wc-progress-bar {
  height: 100%;
  border-radius: var(--radius-pill);
  background: linear-gradient(90deg, var(--data-blue), var(--status-success));
  transition: width var(--motion-chart) var(--ease-standard);
}

.window-cov-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 12px;
}

.wc-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  min-width: 0;
}

.wc-label {
  font-size: 12px;
  color: var(--text-secondary);
}

.wc-stat strong {
  font-size: 16px;
  color: var(--text-primary);
}

.wc-reasons {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
}

.wc-chip {
  padding: 3px 10px;
  font-size: 12px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--status-warn-border);
  background: var(--status-warn-soft);
  color: var(--status-warn-text);
  cursor: pointer;
  font-family: inherit;
}

.wc-chip:hover {
  filter: brightness(0.97);
}
</style>
