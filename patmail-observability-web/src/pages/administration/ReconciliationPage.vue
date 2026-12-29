<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { usePermissions } from '../../composables/usePermissions'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import type { ReconciliationReport } from '../../services/api'
import {
  fetchLayeredDataQuality,
  fetchReconciliation,
  fetchRetentionDryRun,
  type LayeredDataQualityResponse,
  type RetentionDryRunResponse,
} from '../../services/administration-api'
import ReconciliationSummary from '../../components/ReconciliationSummary.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'

const { token } = useSession()
const { hasPermission } = usePermissions()
const { filters, queryParamsKey } = useDashboardFilters()
const { begin } = useRequestCancellation()
const { globalVersion } = useRefreshBus()

const report = ref<ReconciliationReport | null>(null)
const quality = ref<LayeredDataQualityResponse | null>(null)
const retention = ref<RetentionDryRunResponse | null>(null)
const loading = ref(false)
const error = ref('')

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('reconciliation')
  loading.value = true
  error.value = ''
  try {
    const rep = await fetchReconciliation(token.value, {
      from: filters.value.from || undefined,
      to: filters.value.to || undefined,
      workflowId: filters.value.workflowId || undefined,
      installationId: filters.value.installationId || undefined,
    }, req.signal)
    if (!req.isCurrent()) return
    report.value = rep
    const [dq, ret] = await Promise.allSettled([
      fetchLayeredDataQuality(token.value, req.signal),
      hasPermission('reconciliation:read') ? fetchRetentionDryRun(token.value, req.signal) : Promise.resolve(null),
    ])
    if (!req.isCurrent()) return
    quality.value = dq.status === 'fulfilled' ? dq.value : null
    retention.value = ret.status === 'fulfilled' ? ret.value : null
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载数据对账失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

watch([queryParamsKey, globalVersion], () => load())
onMounted(() => load())
</script>

<template>
  <div class="page-stack">
    <ErrorState v-if="error && !report" :message="error" @retry="load" />
    <LoadingSkeleton v-else-if="loading && !report" :rows="6" />
    <template v-else-if="report">
      <!-- Visual data-flow conservation pipeline -->
      <section class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">数据流一致性链路</h3>
            <span class="card-sub">严格区分原始事件、有效运行与业务事实实体，不混淆不同粒度计数</span>
          </div>
          <span class="badge" :class="report.consistent ? 'ok' : 'warn'">
            {{ report.consistent ? '对账一致' : '存在待核对差异' }}
          </span>
        </div>
        <div class="flow-strip">
          <div class="flow-node">
            <span class="fn-label">接收事件</span>
            <strong class="tabular">{{ report.receivedEvents }}</strong>
            <small>含重复 {{ report.duplicateEvents }} · 拒收 {{ report.rejectedEvents }}</small>
          </div>
          <span class="flow-arrow" aria-hidden="true">→</span>
          <div class="flow-node">
            <span class="fn-label">唯一事件</span>
            <strong class="tabular">{{ report.uniqueEvents }}</strong>
            <small>跨日补传 {{ report.crossDayBackfillEvents ?? 0 }}</small>
          </div>
          <span class="flow-arrow" aria-hidden="true">→</span>
          <div class="flow-node">
            <span class="fn-label">工作流运行投影</span>
            <strong class="tabular">{{ report.runCount }}</strong>
            <small>缺终态 {{ report.missingTerminalRuns }}</small>
          </div>
          <span class="flow-arrow" aria-hidden="true">→</span>
          <div class="flow-node">
            <span class="fn-label">业务操作事实</span>
            <strong class="tabular">{{ report.operationCount }}</strong>
            <small>投影差异 {{ report.projectionDriftCount }}</small>
          </div>
        </div>
      </section>

      <ReconciliationSummary :reconciliation="report" />

      <section v-if="report.windowSyncEvidence" class="card" data-testid="reconciliation-window-evidence">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">午间同步证据核验</h3>
            <span class="card-sub">与管理总览、终端健康和告警共享同一服务端验证器</span>
          </div>
          <span class="badge" :class="report.windowSyncEvidence.scheduledBusinessUploadVerified || report.windowSyncEvidence.scheduledEmptyVerified ? 'ok' : 'warn'">
            {{ report.windowSyncEvidence.receiptVerificationLabelZh || report.windowSyncEvidence.receiptVerificationReason || '待核实' }}
          </span>
        </div>
        <div class="kv-inline">
          <span>原因码：<code class="mono">{{ report.windowSyncEvidence.receiptVerificationReason || '—' }}</code></span>
          <span>闭合类型：<code class="mono">{{ report.windowSyncEvidence.closureKind || 'none' }}</code></span>
          <span>匹配会话：<code class="mono">{{ report.windowSyncEvidence.matchedSessionId || '—' }}</code></span>
          <span>服务端可证上界：<strong class="tabular">{{ report.windowSyncEvidence.provableBatchEventBound ?? '—' }}</strong></span>
        </div>
      </section>

      <section v-if="quality" class="card" data-testid="layered-data-quality-card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">分层数据质量检查</h3>
            <span class="card-sub">{{ quality.note }}</span>
          </div>
          <span class="badge" :class="quality.overallStatus === 'good' ? 'ok' : 'warn'">
            {{ quality.totalIssueCount }} 项发现
          </span>
        </div>
        <div class="dq-grid">
          <div v-for="(layer, key) in quality.layers" :key="key" class="dq-layer">
            <div class="dq-layer-head">
              <strong>{{ layer.label }}</strong>
              <span class="badge neutral">{{ layer.issueCount }}</span>
            </div>
            <div v-if="layer.issues.length === 0" class="muted dq-empty">当前无异常证据</div>
            <div v-for="iss in layer.issues" :key="iss.code" class="dq-issue">
              <div class="dq-issue-title">{{ iss.title }}（{{ iss.count }}）</div>
              <small class="muted">{{ iss.evidence }}</small>
            </div>
          </div>
        </div>
      </section>

      <section v-if="retention" class="card" data-testid="retention-dry-run-card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">数据保留预演（只读 dry-run）</h3>
            <span class="card-sub">预计可归档/回收 {{ retention.estimatedReclaimableMb }} MB · 已删除 0 行 · 归档清单 {{ retention.activeArchiveManifests }} 份</span>
          </div>
          <span class="badge neutral">仅预演</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>数据表</th><th>总行数</th><th>超期候选</th><th>保留天数</th><th>保护状态</th></tr></thead>
            <tbody>
              <tr v-for="t in retention.tables" :key="t.table">
                <td class="mono">{{ t.table }}</td>
                <td class="tabular">{{ t.totalRows }}</td>
                <td class="tabular">{{ t.eligibleForArchiveOrPrune }}</td>
                <td class="tabular">{{ t.retentionDays ?? '永久' }}</td>
                <td><span class="badge" :class="t.protected ? 'ok' : 'neutral'">{{ t.protected ? '永久保护' : '可评估归档' }}</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.page-stack { display: flex; flex-direction: column; gap: var(--space-4); }
.kv-inline { display: flex; flex-wrap: wrap; gap: 16px; font-size: 13px; color: var(--text-secondary); }
.dq-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
.dq-layer { border: 1px solid var(--border-default); border-radius: var(--radius-md); padding: 12px; background: var(--bg-subtle); }
.dq-layer-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.dq-issue { border-top: 1px dashed var(--border-default); padding-top: 6px; margin-top: 6px; font-size: 12px; }
.dq-issue-title { font-weight: 600; color: var(--text-primary); }
.dq-empty { font-size: 12px; }
.flow-strip {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.flow-node {
  flex: 1;
  min-width: 170px;
  padding: 14px 16px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-default);
  background: var(--bg-subtle);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.fn-label { font-size: 12px; color: var(--text-secondary); }
.flow-node strong { font-size: 24px; font-weight: 700; color: var(--text-primary); }
.flow-node small { font-size: 11px; color: var(--text-muted); }
.flow-arrow { font-size: 20px; color: var(--text-muted); font-weight: 600; }
@media (max-width: 900px) {
  .flow-strip { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .flow-node { min-width: 0; }
  .flow-arrow { display: none; }
}
@media (max-width: 560px) {
  .flow-strip { grid-template-columns: 1fr; }
}
</style>
