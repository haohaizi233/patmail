<script setup lang="ts">
import { workflowLabel, type ReconciliationReport } from '../services/api'

defineProps<{
  reconciliation: ReconciliationReport | null
}>()
</script>

<template>
  <section class="card table-wrap">
    <h3 style="margin-top: 0;">数据对账与投影一致性</h3>
    <div v-if="reconciliation">
      <div class="kpi-grid" style="margin-bottom: 14px;">
        <div class="kpi">
          <span>接收 / 唯一 / 重复 / 拒绝</span>
          <strong>
            {{ reconciliation.receivedEvents }} / {{ reconciliation.uniqueEvents }} /
            {{ reconciliation.duplicateEvents }} / {{ reconciliation.rejectedEvents }}
          </strong>
        </div>
        <div class="kpi">
          <span>运行数 / 业务操作数</span>
          <strong>{{ reconciliation.runCount }} / {{ reconciliation.operationCount }}</strong>
        </div>
        <div class="kpi">
          <span>投影差异 / 缺失终态</span>
          <strong>{{ reconciliation.projectionDriftCount }} / {{ reconciliation.missingTerminalRuns }}</strong>
          <small>
            <span class="badge" :class="reconciliation.consistent ? 'ok' : 'err'">
              {{ reconciliation.status ?? (reconciliation.consistent ? 'consistent' : 'drifted') }}
            </span>
          </small>
        </div>
        <div class="kpi">
          <span>缺失单位 / 版本异常</span>
          <strong>{{ reconciliation.missingBusinessUnitEvents }} / {{ reconciliation.incompatibleMeasurementVersions }}</strong>
        </div>
      </div>

      <div
        v-if="reconciliation.diagnostics?.length"
        style="margin-bottom: 14px; padding: 10px 12px; border: 1px solid #f0d6b4; background: #fff9f0; border-radius: 8px;"
      >
        <div style="font-weight: 600; margin-bottom: 6px;">对账诊断明细（{{ reconciliation.diagnostics.length }}）</div>
        <ul style="margin: 0; padding-left: 18px; font-size: 13px;">
          <li v-for="(d, idx) in reconciliation.diagnostics" :key="idx">
            <code>{{ d.code }}</code>
            <span style="margin-left: 6px; color: var(--muted);">[{{ d.severity }}]</span>
            <span style="margin-left: 6px;">{{ d.message }}</span>
          </li>
        </ul>
      </div>

      <table v-if="reconciliation.volumeByUnit.length">
        <thead>
          <tr>
            <th>业务单位</th>
            <th>版本</th>
            <th>工作流</th>
            <th>指标 ID</th>
            <th>已核验</th>
            <th>待确认</th>
            <th>失败</th>
            <th>跳过</th>
            <th>历史失败尝试</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="u in reconciliation.volumeByUnit"
            :key="`${u.workflowId}:${u.businessUnit}:${u.measurementVersion}:${u.metricId}`"
          >
            <td><code>{{ u.businessUnit }}</code></td>
            <td>v{{ u.measurementVersion }}</td>
            <td>{{ workflowLabel(u.workflowId) }}</td>
            <td><code>{{ u.metricId }}</code></td>
            <td>{{ u.verified }}</td>
            <td>{{ u.pending + u.unknown }}</td>
            <td>{{ u.failed }}</td>
            <td>{{ u.skipped }}</td>
            <td>{{ u.failureAttempts }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty">点击刷新加载对账报告（需管理员/开发者/审计权限）</div>
  </section>
</template>
