<script setup lang="ts">
import { unitLabel, workflowLabel, type OverviewMetrics } from '../services/api'

defineProps<{
  items: NonNullable<OverviewMetrics['volumeByUnit']>
}>()
</script>

<template>
  <section v-if="items.length" class="card" style="margin-bottom: 16px;">
    <h3 style="margin-top: 0;">按业务单位分组产量（严禁跨单位相加）</h3>
    <div class="kpi-grid">
      <div
        v-for="u in items"
        :key="`${u.workflowId}:${u.businessUnit}:${u.measurementVersion}:${u.metricId}`"
        class="kpi"
      >
        <span>
          {{ unitLabel(u.businessUnit) }}
          <small style="color: var(--muted)">v{{ u.measurementVersion }}</small>
        </span>
        <strong>{{ u.verified }}</strong>
        <small>
          {{ workflowLabel(u.workflowId) }} · 失败 {{ u.failed }} · 跳过 {{ u.skipped }} · 待确认 {{ u.pending + u.unknown }}
        </small>
      </div>
    </div>
  </section>
</template>
