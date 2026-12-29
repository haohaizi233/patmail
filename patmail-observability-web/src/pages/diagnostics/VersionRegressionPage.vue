<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import type { VersionComparisonResponse } from '../../models/analytics'
import { fetchVersionComparison } from '../../services/diagnostics-api'
import { CHART_COLORS } from '../../utils/chart-format'
import { formatDuration } from '../../utils/duration-format'
import { formatPercent } from '../../utils/number-format'
import StackedBarChart from '../../components/charts/StackedBarChart.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'

const { token } = useSession()
const { filters, queryParamsKey } = useDashboardFilters()
const { begin } = useRequestCancellation()
const { globalVersion } = useRefreshBus()

const data = ref<VersionComparisonResponse | null>(null)
const loading = ref(false)
const error = ref('')
const baseVersion = ref('')
const targetVersion = ref('')

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('releases')
  loading.value = true
  error.value = ''
  try {
    const res = await fetchVersionComparison(token.value, {
      from: filters.value.from || undefined,
      to: filters.value.to || undefined,
      workflowId: filters.value.workflowId || undefined,
      baseVersion: baseVersion.value || undefined,
      targetVersion: targetVersion.value || undefined,
    }, req.signal)
    if (!req.isCurrent()) return
    data.value = res
    if (!baseVersion.value && res.baseVersion) baseVersion.value = res.baseVersion
    if (!targetVersion.value && res.targetVersion) targetVersion.value = res.targetVersion
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载版本回归失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

watch([queryParamsKey, globalVersion], () => load())
onMounted(() => load())
</script>

<template>
  <div class="page-stack">
    <ErrorState v-if="error && !data" :message="error" @retry="load" />

    <section v-if="data" class="card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">多版本对比</h3>
          <span class="card-sub">样本量不足或仅单版本时不会自动断言版本回归</span>
        </div>
        <div class="card-actions">
          <select v-model="baseVersion" class="field-select compact" aria-label="基准版本" @change="load">
            <option value="">自动选择基准</option>
            <option v-for="v in data.availableVersions" :key="v" :value="v">{{ v }}</option>
          </select>
          <span class="muted">对比</span>
          <select v-model="targetVersion" class="field-select compact" aria-label="目标版本" @change="load">
            <option value="">自动选择目标</option>
            <option v-for="v in data.availableVersions" :key="v" :value="v">{{ v }}</option>
          </select>
        </div>
      </div>

      <div v-for="(c, idx) in data.caveats" :key="idx" class="alert-banner warn" style="margin-bottom: 10px">
        {{ c }}
      </div>

      <div class="grid-12" style="margin-top: 8px">
        <div class="col-span-6">
          <StackedBarChart
            v-if="data.versions.length"
            :labels="data.versions.map(v => v.extensionVersion)"
            :series="[{ name: '失败率 (%)', data: data.versions.map(v => Math.round((v.failedRunRate ?? 0) * 1000) / 10), color: CHART_COLORS.error }]"
            height="220px"
          />
        </div>
        <div class="col-span-6">
          <StackedBarChart
            v-if="data.versions.length"
            :labels="data.versions.map(v => v.extensionVersion)"
            :series="[
              { name: 'P50 (ms)', data: data.versions.map(v => v.p50DurationMs ?? 0), color: CHART_COLORS.blue },
              { name: 'P95 (ms)', data: data.versions.map(v => v.p95DurationMs ?? 0), color: CHART_COLORS.purple },
            ]"
            height="220px"
          />
        </div>
      </div>
    </section>

    <section v-if="data" class="card">
      <div class="card-head"><h3 class="card-title">版本指标汇总</h3></div>
      <div v-if="data.versions.length" class="table-wrap">
        <table>
          <thead><tr><th>版本</th><th>样本量</th><th>完整完成率</th><th>失败率</th><th>P50 / P95</th><th>受影响终端</th><th>WAL 待核验</th></tr></thead>
          <tbody>
            <tr v-for="v in data.versions" :key="v.extensionVersion">
              <td class="mono"><strong>{{ v.extensionVersion }}</strong></td>
              <td class="tabular">
                {{ v.sampleSize }}
                <span v-if="!v.sufficientSample" class="badge warn" style="margin-left: 4px">样本不足</span>
              </td>
              <td class="tabular">{{ formatPercent(v.completedRate) }}</td>
              <td class="tabular" :class="(v.failedRunRate ?? 0) > 0.15 ? 'text-error' : ''">{{ formatPercent(v.failedRunRate) }}</td>
              <td class="tabular mono">{{ formatDuration(v.p50DurationMs) }} / {{ formatDuration(v.p95DurationMs) }}</td>
              <td class="tabular">{{ v.affectedTerminals }}</td>
              <td class="tabular">{{ v.walPendingCount }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="暂无版本样本数据" />
    </section>

    <section v-if="data && data.workflowMatrix.length" class="card">
      <div class="card-head"><h3 class="card-title">工作流级回归矩阵</h3></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>工作流</th><th>基准样本</th><th>目标样本</th><th>基准失败率</th><th>目标失败率</th><th>基准 P95</th><th>目标 P95</th><th>结论</th></tr></thead>
          <tbody>
            <tr v-for="m in data.workflowMatrix" :key="m.workflowId">
              <td><strong>{{ m.displayName }}</strong></td>
              <td class="tabular">{{ m.baseSampleSize }}</td>
              <td class="tabular">{{ m.targetSampleSize }}</td>
              <td class="tabular">{{ formatPercent(m.baseFailedRate) }}</td>
              <td class="tabular">{{ formatPercent(m.targetFailedRate) }}</td>
              <td class="tabular mono">{{ formatDuration(m.baseP95Ms) }}</td>
              <td class="tabular mono">{{ formatDuration(m.targetP95Ms) }}</td>
              <td>
                <StatusBadge
                  :status="m.status"
                  :label="m.status === 'regressed' ? '疑似退化' : m.status === 'improved' ? '有改善' : m.status === 'stable' ? '稳定' : m.status === 'single_version' ? '单版本' : '样本不足'"
                />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<style scoped>
.page-stack { display: flex; flex-direction: column; gap: var(--space-4); }
</style>
