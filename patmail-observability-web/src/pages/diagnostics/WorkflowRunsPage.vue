<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { useDrilldown } from '../../composables/useDrilldown'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import type { RunGroup } from '../../models/metrics'
import { workflowLabel, type WorkflowRunItem } from '../../services/api'
import { fetchWorkflowRuns } from '../../services/diagnostics-api'
import { exportRowsToCsv } from '../../utils/csv-export'
import { formatDateTimeInTz, formatDuration } from '../../utils/duration-format'
import { completenessLabelZh, runGroupLabelZh } from '../../utils/metric-semantics'
import { maskInstallationId } from '../../utils/number-format'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'
import Pagination from '../../components/common/Pagination.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import TruncatedText from '../../components/common/TruncatedText.vue'

const { token } = useSession()
const { filters, queryParamsKey, reportTimezone, updateFilters } = useDashboardFilters()
const { goToTrace } = useDrilldown()
const { begin } = useRequestCancellation()
const { globalVersion } = useRefreshBus()

const runs = ref<WorkflowRunItem[]>([])
const total = ref(0)
const allTotal = ref(0)
const groupCounts = ref<Record<'counted' | 'subflow' | 'orphan' | 'uncounted', number>>({
  counted: 0,
  subflow: 0,
  orphan: 0,
  uncounted: 0,
})
const offset = ref(0)
const limit = 25
const loading = ref(false)
const error = ref('')

const statusInput = ref(filters.value.status)

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('runs')
  loading.value = true
  error.value = ''
  try {
    const f = filters.value
    const res = await fetchWorkflowRuns(
      token.value,
      {
        from: f.from || undefined,
        to: f.to || undefined,
        timezone: reportTimezone.value,
        workflowId: f.workflowId || undefined,
        departmentId: f.departmentId || undefined,
        category: f.category || undefined,
        installationId: f.installationId || undefined,
        extensionVersion: f.extensionVersion || undefined,
        status: statusInput.value || f.status || undefined,
        weekday: f.weekday !== '' ? Number(f.weekday) : undefined,
        hour: f.hour !== '' ? Number(f.hour) : undefined,
        runGroup: f.runGroup || 'counted',
        limit,
        offset: offset.value,
      },
      req.signal,
    )
    if (!req.isCurrent()) return
    runs.value = res.items
    total.value = res.total
    allTotal.value = res.allTotal ?? res.total
    if (res.groupCounts) groupCounts.value = res.groupCounts
  } catch (err) {
    if (!req.isCurrent()) return
    error.value = err instanceof Error ? err.message : '加载运行记录失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

function selectGroup(grp: RunGroup): void {
  offset.value = 0
  updateFilters({ runGroup: grp })
}

function onPageChange(nextOffset: number): void {
  offset.value = nextOffset
  void load()
}

watch([queryParamsKey, globalVersion], () => {
  statusInput.value = filters.value.status
  offset.value = 0
  void load()
})

function onExportCsv(): void {
  exportRowsToCsv('patmail-workflow-runs', runs.value, [
    { label: '工作流', value: r => workflowLabel(r.workflow_id) },
    { label: 'Run ID', value: r => r.run_id },
    { label: '终端', value: r => maskInstallationId(r.installation_id) },
    { label: '知易通账号', value: r => r.account_display_alias || (r.installation_account_alias ? `${r.installation_account_alias}(终端关联)` : '未识别') },
    { label: '所属部门', value: r => r.business_department_name || r.installation_department_name || '未分配部门' },
    { label: '状态', value: r => r.status },
    { label: '开始时间', value: r => r.started_at },
    { label: '耗时(ms)', value: r => r.duration_ms ?? '' },
    { label: '已核验', value: r => r.item_verified },
    { label: '失败', value: r => r.item_failed },
    { label: '错误数', value: r => r.error_count },
    { label: '版本', value: r => r.extension_version || '' },
  ])
}

onMounted(() => load())
</script>

<template>
  <section class="card">
    <div class="card-head">
      <div class="card-title-group">
        <h3 class="card-title">
          工作流运行记录
          <span class="badge neutral tabular">{{ total }}</span>
        </h3>
        <span class="card-sub">互斥运行分组与可重叠异常标签分开展示；点击任意行进入 (installationId, runId) 复合链路追踪</span>
      </div>
      <button v-if="runs.length" type="button" class="btn sm ghost" @click="onExportCsv">导出当前页 CSV</button>
    </div>

    <div class="group-bar">
      <div class="segmented" role="tablist" aria-label="互斥运行分组">
        <button
          type="button"
          class="seg-btn"
          :class="{ active: filters.runGroup === 'counted' }"
          data-testid="run-group-counted"
          @click="selectGroup('counted')"
        >
          {{ runGroupLabelZh('counted') }} ({{ groupCounts.counted }})
        </button>
        <button
          type="button"
          class="seg-btn"
          :class="{ active: filters.runGroup === 'all' }"
          data-testid="run-group-all"
          @click="selectGroup('all')"
        >
          {{ runGroupLabelZh('all') }} ({{ allTotal }})
        </button>
        <button
          type="button"
          class="seg-btn"
          :class="{ active: filters.runGroup === 'subflow' }"
          data-testid="run-group-subflow"
          @click="selectGroup('subflow')"
        >
          {{ runGroupLabelZh('subflow') }} ({{ groupCounts.subflow }})
        </button>
        <button
          type="button"
          class="seg-btn"
          :class="{ active: filters.runGroup === 'orphan' }"
          data-testid="run-group-orphan"
          @click="selectGroup('orphan')"
        >
          {{ runGroupLabelZh('orphan') }} ({{ groupCounts.orphan }})
        </button>
        <button
          type="button"
          class="seg-btn"
          :class="{ active: filters.runGroup === 'uncounted' }"
          data-testid="run-group-uncounted"
          @click="selectGroup('uncounted')"
        >
          {{ runGroupLabelZh('uncounted') }} ({{ groupCounts.uncounted }})
        </button>
      </div>

      <select
        v-model="statusInput"
        class="field-select compact"
        aria-label="运行状态筛选"
        @change="updateFilters({ status: statusInput })"
      >
        <option value="">全部状态</option>
        <option value="success">完整完成</option>
        <option value="partial_success">部分完成</option>
        <option value="failed">失败</option>
        <option value="cancelled">已取消</option>
        <option value="blocked">已阻塞</option>
        <option value="interrupted">已中断</option>
        <option value="unknown">未知</option>
      </select>
    </div>

    <ErrorState v-if="error && !runs.length" :message="error" @retry="load" />
    <LoadingSkeleton v-else-if="loading && !runs.length" :rows="8" />
    <div v-else-if="runs.length" class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>工作流</th>
            <th>Run ID</th>
            <th>终端</th>
            <th>知易通账号</th>
            <th>所属部门</th>
            <th>状态</th>
            <th>完整性</th>
            <th>开始时间</th>
            <th>耗时</th>
            <th>核验 / 失败</th>
            <th>错误</th>
            <th>版本</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="r in runs"
            :key="`${r.installation_id || 'unknown'}:${r.run_id}`"
            class="row-clickable"
            @click="goToTrace(r.installation_id, r.run_id)"
          >
            <td>
              <div class="wf-cell">
                <strong>{{ workflowLabel(r.workflow_id) }}</strong>
                <small>{{ r.workflow_id }}</small>
              </div>
            </td>
            <td class="mono nowrap">
              <TruncatedText :text="r.run_id" mono max-width="170px" copyable />
            </td>
            <td class="mono muted">{{ maskInstallationId(r.installation_id) }}</td>
            <td class="nowrap">
              <template v-if="r.account_display_alias && r.account_id">
                <button
                  type="button"
                  class="btn sm ghost"
                  style="padding: 0 4px; font-weight: 600"
                  @click.stop="$router.push(`/accounts/${encodeURIComponent(r.account_id)}`)"
                >
                  {{ r.account_display_alias }}
                </button>
              </template>
              <template v-else-if="r.installation_account_alias && r.installation_account_id">
                <button
                  type="button"
                  class="btn sm ghost"
                  style="padding: 0 4px; font-weight: 600"
                  title="该历史运行未记录当时账号，此处显示该终端最近关联的知易通账号"
                  @click.stop="$router.push(`/accounts/${encodeURIComponent(r.installation_account_id)}`)"
                >
                  {{ r.installation_account_alias }}
                </button>
                <span class="badge neutral" style="margin-left: 4px; font-size: 10px" title="该历史运行未记录当时账号，此处显示该终端最近关联的知易通账号">终端关联</span>
              </template>
              <span v-else class="muted">未识别</span>
            </td>
            <td class="nowrap">
              <span v-if="r.business_department_name" class="badge ok" :title="r.business_department_id || undefined">
                {{ r.business_department_name }}
              </span>
              <span v-else-if="r.installation_department_name" class="badge neutral" :title="r.installation_department_id || undefined">
                {{ r.installation_department_name }}
              </span>
              <span v-else class="muted">—</span>
            </td>
            <td><StatusBadge :status="r.status" /></td>
            <td>
              <StatusBadge
                :status="r.completeness_status || (r.data_complete ? 'complete' : 'missing_terminal')"
                :label="completenessLabelZh(r.completeness_status || (r.data_complete ? 'complete' : 'missing_terminal'))"
              />
            </td>
            <td class="mono nowrap">{{ formatDateTimeInTz(r.started_at, reportTimezone) }}</td>
            <td class="tabular mono nowrap">{{ formatDuration(r.duration_ms) }}</td>
            <td class="tabular nowrap">
              <span class="text-success">{{ r.item_verified }}</span> /
              <span :class="r.item_failed > 0 ? 'text-error' : 'muted'">{{ r.item_failed }}</span>
            </td>
            <td>
              <span class="badge tabular" :class="r.error_count > 0 ? 'err' : 'neutral'">{{ r.error_count }}</span>
            </td>
            <td class="mono">{{ r.extension_version || '—' }}</td>
            <td>
              <button
                type="button"
                class="btn sm ghost"
                @click.stop="goToTrace(r.installation_id, r.run_id)"
              >
                查看链路
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <EmptyState v-else title="暂无匹配的运行记录" description="尝试切换运行分组或调整筛选时间范围。" />

    <Pagination :total="total" :limit="limit" :offset="offset" @change="onPageChange" />
  </section>
</template>

<style scoped>
.group-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
</style>
