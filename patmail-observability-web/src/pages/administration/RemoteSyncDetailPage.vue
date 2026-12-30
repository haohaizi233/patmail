<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useConfirm } from '../../composables/useConfirm'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { usePermissions } from '../../composables/usePermissions'
import { usePolling } from '../../composables/usePolling'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import { useToast } from '../../composables/useToast'
import {
  buildMutuallyExclusiveBreakdown,
  formatFreshnessLabel,
  getRetryableTargetCount,
  type RemoteSyncCommandEventItem,
  type RemoteSyncCommandSummary,
  type RemoteSyncCommandTargetItem,
} from '../../models/remote-sync'
import {
  cancelRemoteSyncCommand,
  deleteRemoteSyncCommand,
  downloadRemoteSyncCsv,
  fetchRemoteSyncCommandDetail,
  fetchRemoteSyncCommandEvents,
  fetchRemoteSyncCommandTargets,
  retryFailedRemoteSyncCommand,
} from '../../services/remote-sync-api'
import { remoteSyncStatusLabel, sourceSystemLabel } from '../../utils/domain-labels'
import { formatDateTimeInTz } from '../../utils/duration-format'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'
import RemoteSyncTargetDrawer from '../../components/remote-sync/RemoteSyncTargetDrawer.vue'

const route = useRoute()
const router = useRouter()
const { token } = useSession()
const { reportTimezone } = useDashboardFilters()
const { canReadRemoteSyncDevices, canCancelRemoteSync, canRetryRemoteSync, canExportRemoteSync } = usePermissions()
const { begin } = useRequestCancellation()
const { globalVersion } = useRefreshBus()
const { confirm } = useConfirm()
const toast = useToast()

const commandId = computed(() => String(route.params.commandId || ''))
const command = ref<RemoteSyncCommandSummary | null>(null)
const targets = ref<RemoteSyncCommandTargetItem[]>([])
const loading = ref(false)
const error = ref('')
const statusFilter = ref('')
const errorCodeFilter = ref('')
const actionMsg = ref('')
const selectedTarget = ref<RemoteSyncCommandTargetItem | null>(null)
const targetEvents = ref<RemoteSyncCommandEventItem[]>([])
const targetEventsLoading = ref(false)
const autoTrack = ref(true)

const breakdown = computed(() => (command.value ? buildMutuallyExclusiveBreakdown(command.value) : null))
const retryableCount = computed(() => (command.value ? getRetryableTargetCount(command.value) : 0))
const isActiveCommand = computed(() => {
  const st = command.value?.status
  return Boolean(st && !['succeeded', 'empty', 'failed', 'cancelled', 'expired'].includes(st))
})
const pollIntervalMs = computed(() => (autoTrack.value && isActiveCommand.value ? 8000 : 0))

usePolling(() => load(), { intervalMs: pollIntervalMs, pauseWhenHidden: true })

async function openTargetDrawer(item: RemoteSyncCommandTargetItem): Promise<void> {
  selectedTarget.value = item
  targetEvents.value = []
  if (!token.value || !commandId.value) return
  targetEventsLoading.value = true
  try {
    const res = await fetchRemoteSyncCommandEvents(token.value, commandId.value, {
      installationId: item.installationId,
      limit: 50,
    })
    targetEvents.value = res.items
  } catch {
    targetEvents.value = []
  } finally {
    targetEventsLoading.value = false
  }
}

async function load(): Promise<void> {
  if (!token.value || !commandId.value) return
  loading.value = true
  error.value = ''
  const { signal, isCurrent } = begin('detail')
  try {
    const det = await fetchRemoteSyncCommandDetail(token.value, commandId.value, signal)
    if (!isCurrent()) return
    command.value = det
    if (canReadRemoteSyncDevices.value) {
      const tRes = await fetchRemoteSyncCommandTargets(
        token.value,
        commandId.value,
        {
          status: statusFilter.value || undefined,
          errorCode: errorCodeFilter.value.trim() || undefined,
          limit: 200,
        },
        signal,
      )
      if (isCurrent()) targets.value = tRes.items
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (isCurrent()) error.value = err instanceof Error ? err.message : '加载任务详情失败'
  } finally {
    if (isCurrent()) loading.value = false
  }
}

async function onCancel(): Promise<void> {
  if (!token.value || !commandId.value) return
  const ok = await confirm({
    title: '确认取消同步任务',
    message: '未执行目标将被取消；运行中目标将在当前批次结算后停止（已提交数据不会撤回）。',
    confirmText: '确认取消',
    variant: 'danger',
  })
  if (!ok) return
  try {
    command.value = await cancelRemoteSyncCommand(token.value, commandId.value, '管理员手动取消')
    actionMsg.value = '已发起取消：未执行目标已取消；运行中目标将在当前批次结算后停止（已提交数据不会撤回）。'
    toast.info('已发起任务取消')
    await load()
  } catch (err) {
    error.value = err instanceof Error ? err.message : '取消失败'
  }
}

async function onRetryFailed(): Promise<void> {
  if (!token.value || !commandId.value) return
  try {
    const child = await retryFailedRemoteSyncCommand(token.value, commandId.value, '管理员重试失败目标')
    actionMsg.value = `已创建子任务 ${child.commandId.slice(0, 12)}，仅覆盖原任务可重试失败项。`
    toast.success('已创建失败项重试子任务')
    void router.push(`/remote-sync/${encodeURIComponent(child.commandId)}`)
  } catch (err) {
    error.value = err instanceof Error ? err.message : '重试失败'
  }
}

async function onDelete(): Promise<void> {
  if (!token.value || !commandId.value) return
  const ok = await confirm({
    title: '删除同步任务',
    message: '将永久删除该任务及其终端执行明细和审计记录（已上报的业务日志不受影响）。',
    confirmText: '确认删除',
    variant: 'danger',
  })
  if (!ok) return
  try {
    await deleteRemoteSyncCommand(token.value, commandId.value)
    toast.success('已删除同步任务')
    await router.push('/remote-sync')
  } catch (err) {
    error.value = err instanceof Error ? err.message : '删除失败'
    toast.error(error.value)
  }
}

async function onExportCsv(): Promise<void> {
  if (!token.value || !commandId.value) return
  try {
    await downloadRemoteSyncCsv(token.value, commandId.value)
    toast.success('已导出脱敏 CSV')
  } catch (err) {
    error.value = err instanceof Error ? err.message : '导出失败'
  }
}

watch([commandId, globalVersion], () => void load())
onMounted(() => void load())
</script>

<template>
  <div class="page-stack">
    <div class="detail-top-bar">
      <button type="button" class="btn sm ghost back-btn" @click="router.push('/remote-sync')">
        ← 返回同步任务列表
      </button>
      <span v-if="command" class="muted mono" style="font-size: 12px">{{ command.commandId }}</span>
    </div>
    <ErrorState v-if="error && !command" :message="error" @retry="load" />

    <section v-if="command" class="card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">
            任务 {{ command.commandId.slice(0, 12) }}
            <StatusBadge :status="command.status" :label="remoteSyncStatusLabel(command.status)" />
          </h3>
          <span class="card-sub">
            {{ command.type === 'FLUSH_PENDING' ? '同步全部待传日志' : '核对并补传保留期日志' }}
            · 原因：{{ command.reason }}
            · 截止：{{ formatDateTimeInTz(command.expiresAt, reportTimezone) }}
          </span>
        </div>
        <div class="filter-bar" style="margin-bottom: 0">
          <label v-if="isActiveCommand" class="auto-track-chk">
            <input v-model="autoTrack" type="checkbox" />
            <span>自动跟踪 (8s)</span>
          </label>
          <button type="button" class="btn sm ghost" @click="router.push('/remote-sync')">返回列表</button>
          <button type="button" class="btn sm ghost" :disabled="loading" @click="load">刷新</button>
          <button v-if="canExportRemoteSync" type="button" class="btn sm ghost" @click="onExportCsv">导出脱敏 CSV</button>
          <button
            v-if="canRetryRemoteSync"
            type="button"
            class="btn sm ghost"
            :disabled="retryableCount === 0"
            :title="retryableCount === 0 ? '当前没有可重试的失败/部分/过期目标' : `仅重试 ${retryableCount} 台失败目标`"
            @click="onRetryFailed"
          >
            重试失败项 ({{ retryableCount }})
          </button>
          <button v-if="canCancelRemoteSync && !command.cancelledAt && isActiveCommand" type="button" class="btn sm ghost text-error" @click="onCancel">取消任务</button>
          <button
            v-if="canCancelRemoteSync"
            type="button"
            class="btn sm ghost text-error"
            :disabled="Boolean(breakdown && breakdown.syncing > 0)"
            :title="breakdown && breakdown.syncing > 0 ? '有终端正在同步中，请先取消并等待结束后再删除' : '删除该同步任务及明细'"
            @click="onDelete"
          >
            删除任务
          </button>
        </div>
      </div>

      <div v-if="actionMsg" class="alert-banner info" style="margin-bottom: 12px">{{ actionMsg }}</div>

      <KpiGrid v-if="breakdown" :columns="6">
        <MetricCard title="冻结目标总数" :value="breakdown.total" />
        <MetricCard title="未领取" :value="breakdown.unclaimed" />
        <MetricCard title="已领取等待空闲" :value="breakdown.waitingIdle" />
        <MetricCard title="同步中" :value="breakdown.syncing" />
        <MetricCard title="已完成" :value="breakdown.completed" />
        <MetricCard title="失败 / 终止" :value="breakdown.failed" />
      </KpiGrid>

      <p v-if="breakdown" class="muted" style="margin: 10px 0 0; font-size: 12px" data-testid="breakdown-check">
        互斥合计校验：{{ breakdown.unclaimed }} + {{ breakdown.waitingIdle }} + {{ breakdown.syncing }} + {{ breakdown.completed }} + {{ breakdown.failed }} = {{ breakdown.total }}
        · 辅助指标（非互斥）：累计领取 {{ breakdown.cumulativeClaimed }} 台
        · 已接收 {{ command.eventCounts.accepted }} / 去重 {{ command.eventCounts.duplicate }} / 隔离 {{ command.eventCounts.quarantined }} / 缺失 {{ command.eventCounts.missing }}
      </p>
    </section>

    <section v-if="command && command.accountStatuses && command.accountStatuses.length" class="card" data-testid="account-status-section">
      <div class="card-head">
        <h3 class="card-title">按账号聚合状态 <span class="badge neutral tabular">{{ command.accountStatuses.length }}</span></h3>
        <span class="muted" style="font-size: 12px">仅当该账号全部目标终端完成时才记为已完成</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>账号 ID</th>
              <th>聚合状态</th>
              <th>目标终端数</th>
              <th>已完成终端</th>
              <th>失败 / 不支持终端</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="as in command.accountStatuses" :key="as.accountId">
              <td class="mono">{{ as.accountId }}</td>
              <td>
                <StatusBadge
                  :status="as.status"
                  :label="as.status === 'succeeded' ? '全部完成' : as.status === 'partial' ? '部分完成' : as.status === 'failed' ? '失败' : as.status === 'running' ? '执行中' : '等待中'"
                />
              </td>
              <td class="tabular">{{ as.targetDeviceCount }}</td>
              <td class="tabular">{{ as.completedDeviceCount }}</td>
              <td class="tabular">{{ as.failedDeviceCount }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section v-if="command && canReadRemoteSyncDevices" class="card">
      <div class="card-head">
        <h3 class="card-title">终端执行明细 <span class="badge neutral tabular">{{ targets.length }}</span></h3>
        <div class="filter-bar" style="margin-bottom: 0">
          <select v-model="statusFilter" class="field-select compact" @change="load">
            <option value="">全部状态</option>
            <option value="queued">未领取</option>
            <option value="paused_busy">已领取等待空闲</option>
            <option value="running">同步中</option>
            <option value="succeeded">已完成</option>
            <option value="empty">空队列</option>
            <option value="partial">部分完成</option>
            <option value="failed">失败</option>
            <option value="cancelled">已取消</option>
            <option value="expired">已过期</option>
            <option value="unsupported">版本不支持</option>
          </select>
          <input
            v-model="errorCodeFilter"
            class="field-input compact"
            placeholder="按错误码筛选"
            style="width: 150px"
            @keyup.enter="load"
          />
          <button type="button" class="btn sm ghost" @click="load">筛选</button>
        </div>
      </div>

      <div v-if="targets.length" class="table-wrap table-scroll-y">
        <table>
          <thead>
            <tr>
              <th>终端</th>
              <th>账号别名</th>
              <th>来源</th>
              <th>业务部门</th>
              <th>状态</th>
              <th>上次报告</th>
              <th>尝试</th>
              <th>目标 / 接收 / 去重 / 剩余</th>
              <th>错误码</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="t in targets" :key="t.installationId" class="row-clickable" @click="openTargetDrawer(t)">
              <td class="mono">{{ t.deviceAlias || t.maskedInstallationId }}</td>
              <td>
                <template v-if="t.accountId">
                  <strong>{{ t.accountDisplayAlias || t.accountId }}</strong>
                  <div class="muted mono" style="font-size: 11px">{{ t.accountId }}</div>
                </template>
                <span v-else class="muted">待识别</span>
              </td>
              <td>
                <span v-if="t.sourceSystemId" class="badge info">{{ sourceSystemLabel(t.sourceSystemId) }}</span>
                <span v-else class="muted">—</span>
              </td>
              <td>
                <span v-if="t.businessDepartmentName" class="badge ok" :title="t.businessDepartmentId || undefined">{{ t.businessDepartmentName }}</span>
                <span v-else-if="t.departmentName">{{ t.departmentName }}</span>
                <span v-else-if="t.departmentId && t.departmentId !== 'unassigned'">{{ t.departmentId }}</span>
                <span v-else class="muted">待识别</span>
              </td>
              <td><StatusBadge :status="t.status" :label="t.statusLabelZh" /></td>
              <td class="nowrap">{{ formatFreshnessLabel(t.lastActivityReportedAt, t.lastActivityState) }}</td>
              <td class="tabular">{{ t.attempt }}</td>
              <td class="tabular">{{ t.targetCount ?? '未知' }} / {{ t.acceptedCount }} / {{ t.duplicateCount }} / {{ t.pendingCount ?? '未知' }}</td>
              <td class="text-error">{{ t.lastErrorCode || '—' }}</td>
              <td><button type="button" class="btn sm ghost" @click.stop="openTargetDrawer(t)">详情</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="暂无匹配的终端明细" />
    </section>

    <RemoteSyncTargetDrawer
      :target="selectedTarget"
      :events="targetEvents"
      :events-loading="targetEventsLoading"
      :timezone="reportTimezone"
      @close="selectedTarget = null"
      @view-runs="id => router.push({ path: '/runs', query: { installationId: id } })"
      @open-trace="router.push({ path: '/trace' })"
    />
  </div>
</template>

<style scoped>
.detail-top-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.back-btn {
  font-weight: 600;
}

.auto-track-chk {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
  white-space: nowrap;
}
</style>
