<script setup lang="ts">
import { unitLabel, workflowLabel, type OverviewMetrics } from '../services/api'
import { computeVerificationPassRate } from '../utils/metric-semantics'

defineProps<{
  items: NonNullable<OverviewMetrics['volumeByUnit']>
}>()

function passRateText(verified: number, failed: number): string {
  const r = computeVerificationPassRate(verified, failed)
  return r.denominator > 0 ? `${r.label} (${verified}/${r.denominator})` : r.label
}
</script>

<template>
  <section v-if="items.length" class="card">
    <div class="card-head">
      <div class="card-title-group">
        <h3 class="card-title">
          按业务单位分组产量（严禁跨单位相加）
          <span class="badge neutral">{{ items.length }}</span>
        </h3>
        <span class="card-sub">不同业务单元与计量版本独立核算，跳过项不计入核验分母</span>
      </div>
    </div>
    <div class="kpi-grid">
      <div
        v-for="u in items"
        :key="`${u.workflowId}:${u.businessUnit}:${u.measurementVersion}:${u.metricId}`"
        class="kpi bv-card"
      >
        <div class="bv-head">
          <span class="truncate" :title="unitLabel(u.businessUnit)">{{ unitLabel(u.businessUnit) }}</span>
          <span class="badge neutral">v{{ u.measurementVersion }}</span>
        </div>
        <strong class="tabular">{{ u.verified }}</strong>
        <small class="bv-wf truncate" :title="workflowLabel(u.workflowId)">{{ workflowLabel(u.workflowId) }}</small>
        <div class="bv-chips">
          <span class="badge" :class="u.failed > 0 ? 'warn' : 'ok'">
            核验率 {{ passRateText(u.verified, u.failed) }}
          </span>
          <span class="badge" :class="u.failed > 0 ? 'err' : 'neutral'">失败 {{ u.failed }}</span>
          <span class="badge neutral">跳过 {{ u.skipped }}</span>
          <span class="badge" :class="u.pending + u.unknown > 0 ? 'warn' : 'neutral'">
            待确认 {{ u.pending + u.unknown }}
          </span>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.bv-card {
  background: var(--panel-subtle);
}

.bv-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.bv-head span:first-child {
  min-width: 0;
}

.bv-card > strong {
  font-size: clamp(18px, 1.8vw, 24px);
}

.bv-wf {
  color: var(--text-secondary);
  font-weight: 500;
}

.bv-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 2px;
}
</style>
