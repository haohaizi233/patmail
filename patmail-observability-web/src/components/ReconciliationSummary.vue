<script setup lang="ts">
import { workflowLabel, type ReconciliationReport } from '../services/api'

defineProps<{
  reconciliation: ReconciliationReport | null
}>()
</script>

<template>
  <section class="card">
    <div class="card-head">
      <div class="card-title-group">
        <h3 class="card-title">
          数据对账与投影一致性
          <span
            v-if="reconciliation"
            class="badge"
            :class="reconciliation.consistent ? 'ok' : 'err'"
          >
            {{ reconciliation.status ?? (reconciliation.consistent ? 'consistent' : 'drifted') }}
          </span>
        </h3>
        <span class="card-sub">核验原始接收事件、唯一去重计数、终态运行与业务投影差异</span>
      </div>
    </div>

    <div v-if="reconciliation" class="recon-body">
      <div class="kpi-grid">
        <div class="kpi recon-kpi">
          <span>发生唯一 / 批次接收 / 重复 / 拒绝</span>
          <strong>
            {{ reconciliation.occurredUniqueEvents ?? reconciliation.uniqueEvents }} /
            {{ reconciliation.receivedBatchEvents ?? reconciliation.receivedEvents }} /
            {{ reconciliation.duplicateEvents }} / {{ reconciliation.rejectedEvents }}
          </strong>
          <small>
            {{
              reconciliation.batchScopeSupported === false
                ? '当前筛选维度不支持批次级汇总'
                : reconciliation.batchConservationConsistent === false
                  ? '批次守恒存在差异'
                  : '发生时间轴与接收时间轴已分离'
            }}
          </small>
        </div>
        <div class="kpi recon-kpi">
          <span>运行数 / 业务操作数</span>
          <strong>{{ reconciliation.runCount }} / {{ reconciliation.operationCount }}</strong>
          <small>逻辑业务操作唯一去重</small>
        </div>
        <div class="kpi recon-kpi" :class="reconciliation.projectionDriftCount > 0 || reconciliation.missingTerminalRuns > 0 ? 'recon-kpi-err' : 'recon-kpi-ok'">
          <span>投影差异 / 缺失终态</span>
          <strong>{{ reconciliation.projectionDriftCount }} / {{ reconciliation.missingTerminalRuns }}</strong>
          <small>{{ reconciliation.consistent ? '投影与事实表一致' : '存在待核查差异' }}</small>
        </div>
        <div class="kpi recon-kpi">
          <span>缺失单位 / 版本异常</span>
          <strong>{{ reconciliation.missingBusinessUnitEvents }} / {{ reconciliation.incompatibleMeasurementVersions }}</strong>
          <small>契约完整性检查</small>
        </div>
      </div>

      <div v-if="reconciliation.diagnostics?.length" class="alert-banner warn">
        <div class="recon-diag-title">对账诊断明细（{{ reconciliation.diagnostics.length }}）</div>
        <ul class="recon-diag-list">
          <li v-for="(d, idx) in reconciliation.diagnostics" :key="idx">
            <code>{{ d.code }}</code>
            <span class="badge warn" style="margin-left: 6px;">{{ d.severity }}</span>
            <span style="margin-left: 6px;">{{ d.message }}</span>
          </li>
        </ul>
      </div>

      <div v-if="reconciliation.unattributedHistoricalRejections && reconciliation.unattributedHistoricalRejections > 0" class="alert-banner warn">
        历史拒收 {{ reconciliation.unattributedHistoricalRejections }} 条，缺少逐条原因（EVIDENCE_MISSING）
      </div>

      <div v-if="reconciliation.rejectionBreakdown?.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>拒收原因码</th>
              <th>永久拒收</th>
              <th>扩展版本</th>
              <th>工作流</th>
              <th>数量</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="(rej, idx) in reconciliation.rejectionBreakdown"
              :key="`${rej.reasonCode}:${rej.permanent}:${rej.extensionVersion || 'none'}:${rej.workflowId || 'none'}:${idx}`"
            >
              <td><code>{{ rej.reasonCode }}</code></td>
              <td>{{ rej.permanent ? '永久' : '可重试' }}</td>
              <td>{{ rej.extensionVersion || '未知' }}</td>
              <td>{{ rej.workflowId ? workflowLabel(rej.workflowId) : '未归属' }}</td>
              <td class="tabular"><strong>{{ rej.count }}</strong></td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="reconciliation.volumeByUnit.length" class="table-wrap">
        <table>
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
              <td><span class="badge neutral">v{{ u.measurementVersion }}</span></td>
              <td><strong>{{ workflowLabel(u.workflowId) }}</strong></td>
              <td><code>{{ u.metricId }}</code></td>
              <td class="tabular"><strong>{{ u.verified }}</strong></td>
              <td class="tabular">{{ u.pending + u.unknown }}</td>
              <td class="tabular">{{ u.failed }}</td>
              <td class="tabular">{{ u.skipped }}</td>
              <td class="tabular muted">{{ u.failureAttempts }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="empty">当前时间范围内暂无分单位对账明细</div>
    </div>
    <div v-else class="empty">点击刷新加载对账报告（需管理员/开发者/审计权限）</div>
  </section>
</template>

<style scoped>
.recon-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.recon-kpi {
  background: var(--panel-subtle);
}

.recon-kpi-ok {
  background: var(--status-success-soft);
  border-color: var(--status-success-border);
}

.recon-kpi-ok strong {
  color: var(--status-success-text);
}

.recon-kpi-err {
  background: var(--status-error-soft);
  border-color: var(--status-error-border);
}

.recon-kpi-err strong {
  color: var(--status-error-text);
}

.recon-diag-title {
  font-weight: 600;
  margin-bottom: 6px;
}

.recon-diag-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13px;
}
</style>
