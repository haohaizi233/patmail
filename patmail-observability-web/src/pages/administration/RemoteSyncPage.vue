<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useConfirm } from '../../composables/useConfirm'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { usePermissions } from '../../composables/usePermissions'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useRuntimeConfig } from '../../composables/useRuntimeConfig'
import { useSession } from '../../composables/useSession'
import { useToast } from '../../composables/useToast'
import { buildHalfOpenDateRange, type RemoteSyncCommandSummary } from '../../models/remote-sync'
import type { InstallationItem } from '../../services/api'
import { fetchInstallations } from '../../services/administration-api'
import {
  deleteRemoteSyncCommand,
  fetchRemoteSyncCommands,
  fetchRemoteSyncPolicyStatus,
  setOrgRemoteSyncEnabled,
  type RemoteSyncPolicyStatus,
} from '../../services/remote-sync-api'
import { remoteSyncStatusLabel, remoteSyncTargetKindLabel } from '../../utils/domain-labels'
import { formatDateTimeInTz } from '../../utils/duration-format'
import { offsetDateInTimeZone } from '../../utils/report-date'
import CreateRemoteSyncModal, { type RemoteSyncPresetInput } from '../../components/CreateRemoteSyncModal.vue'
import DateInput from '../../components/common/DateInput.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'

const router = useRouter()
const { token } = useSession()
const { reportTimezone } = useDashboardFilters()
const { loadRuntimeConfig } = useRuntimeConfig()
const {
  canCreateSingleRemoteSync,
  canCreateBatchRemoteSync,
  canCreateOrgRemoteSync,
  canCreateReconcile,
  canCancelRemoteSync,
  canWritePolicy,
} = usePermissions()
const { begin } = useRequestCancellation()
const { globalVersion, topicVersion } = useRefreshBus()
const { confirm } = useConfirm()
const toast = useToast()

const syncVer = topicVersion('remote-sync')
const policyVer = topicVersion('policy')

const items = ref<RemoteSyncCommandSummary[]>([])
const installations = ref<InstallationItem[]>([])
const policyStatus = ref<RemoteSyncPolicyStatus | null>(null)
const policyBusy = ref(false)
const total = ref(0)
const loading = ref(false)
const error = ref('')
const filterType = ref('')
const filterKind = ref('')
const filterStatus = ref('')
const filterDateFrom = ref('')
const filterDateTo = ref('')
const filterCreator = ref('')
const createOpen = ref(false)
const activePreset = ref<RemoteSyncPresetInput | null>(null)

const backlogDeviceIds = computed(() =>
  installations.value
    .filter(d => d.healthStatus !== 'healthy' || (d.last_pending_count ?? 0) > 0)
    .map(d => d.installation_id),
)

const quickPresets = computed<Array<RemoteSyncPresetInput & { desc: string; countLabel: string; visible: boolean }>>(() => {
  const tz = reportTimezone.value
  const today = offsetDateInTimeZone(0, tz)
  const sevenAgo = offsetDateInTimeZone(-6, tz)
  const list: Array<RemoteSyncPresetInput & { desc: string; countLabel: string; visible: boolean }> = [
    {
      id: 'flush-all',
      label: '全员待传立即强制获取',
      desc: '拉取全部终端未上传及到期重试日志（免员工点击）',
      countLabel: `${installations.value.length} 台`,
      commandType: 'FLUSH_PENDING',
      targetKind: canCreateOrgRemoteSync.value ? 'all_authorized' : 'selected',
      installationIds: canCreateOrgRemoteSync.value ? [] : installations.value.map(i => i.installation_id),
      reason: '全员待传日志强制补齐',
      autoPreview: installations.value.length > 0,
      visible: canCreateOrgRemoteSync.value || canCreateBatchRemoteSync.value,
    },
    {
      id: 'flush-today',
      label: '拉取今日业务日志',
      desc: `仅同步今天（${tz}）产生的待传记录`,
      countLabel: today,
      commandType: 'FLUSH_PENDING',
      targetKind: canCreateOrgRemoteSync.value ? 'all_authorized' : 'selected',
      installationIds: canCreateOrgRemoteSync.value ? [] : installations.value.map(i => i.installation_id),
      dateFrom: today,
      dateTo: today,
      reason: '拉取今日业务日志核对',
      autoPreview: installations.value.length > 0,
      visible: canCreateOrgRemoteSync.value || canCreateBatchRemoteSync.value,
    },
    {
      id: 'flush-backlog',
      label: '仅清理积压 / 延迟终端',
      desc: '自动选中状态非健康或仍有待传量的终端',
      countLabel: `${backlogDeviceIds.value.length} 台`,
      commandType: 'FLUSH_PENDING',
      targetKind: 'selected',
      installationIds: backlogDeviceIds.value,
      reason: '排查漏传与积压终端',
      autoPreview: backlogDeviceIds.value.length > 0,
      visible: canCreateBatchRemoteSync.value,
    },
    {
      id: 'reconcile-7d',
      label: '近 7 天保留期对账补传',
      desc: '核对本机保留日志，仅补传服务端确实缺失的记录',
      countLabel: '近 7 天',
      commandType: 'RECONCILE_RETAINED',
      targetKind: canCreateOrgRemoteSync.value ? 'all_authorized' : 'selected',
      installationIds: canCreateOrgRemoteSync.value ? [] : installations.value.map(i => i.installation_id),
      dateFrom: sevenAgo,
      dateTo: today,
      reason: '近 7 天保留期对账与缺失补传',
      autoPreview: installations.value.length > 0,
      visible: canCreateReconcile.value,
    },
    {
      id: 'custom',
      label: '自定义终端 / 部门 / 工作流',
      desc: '可视化勾选指定设备、按部门、账号或扩展版本精准下发',
      countLabel: '灵活筛选',
      commandType: 'FLUSH_PENDING',
      targetKind: canCreateBatchRemoteSync.value ? 'selected' : 'single',
      reason: '下午业务数据核对',
      autoPreview: false,
      visible: canCreateSingleRemoteSync.value || canCreateBatchRemoteSync.value,
    },
  ]
  return list.filter(p => p.visible)
})

async function load(): Promise<void> {
  if (!token.value) return
  loading.value = true
  error.value = ''
  const { signal, isCurrent } = begin('list')
  const range = buildHalfOpenDateRange(filterDateFrom.value, filterDateTo.value, reportTimezone.value)
  try {
    const [res, pol, instRes] = await Promise.all([
      fetchRemoteSyncCommands(
        token.value,
        {
          type: filterType.value || undefined,
          targetKind: filterKind.value || undefined,
          status: filterStatus.value || undefined,
          dateFrom: range.occurredFrom || undefined,
          dateTo: range.occurredTo || undefined,
          createdBy: filterCreator.value.trim() || undefined,
          limit: 50,
        },
        signal,
      ),
      fetchRemoteSyncPolicyStatus(token.value, signal).catch(() => null),
      fetchInstallations(token.value, signal).catch(() => ({ items: [] })),
    ])
    if (!isCurrent()) return
    items.value = res.items
    total.value = res.total
    if (pol) policyStatus.value = pol
    installations.value = instRes.items ?? []
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (isCurrent()) error.value = err instanceof Error ? err.message : '加载任务列表失败'
  } finally {
    if (isCurrent()) loading.value = false
  }
}

async function onTogglePolicy(nextEnabled: boolean): Promise<void> {
  if (!token.value || policyBusy.value) return
  if (!nextEnabled) {
    const ok = await confirm({
      title: '关闭强制远程获取总开关',
      message: '关闭后，已下发但尚未被领取的远程同步任务将暂停领取，已提交数据不受影响。确定关闭吗？',
      confirmText: '确认关闭',
      variant: 'danger',
    })
    if (!ok) return
  }
  policyBusy.value = true
  error.value = ''
  try {
    policyStatus.value = await setOrgRemoteSyncEnabled(token.value, nextEnabled)
    toast.success(nextEnabled ? '已开启强制远程获取总开关' : '已关闭强制远程获取总开关')
    void loadRuntimeConfig(token.value, { force: true, silent: true })
  } catch (err) {
    error.value = err instanceof Error ? err.message : '更新远程获取开关失败'
  } finally {
    policyBusy.value = false
  }
}

function launchPreset(preset: RemoteSyncPresetInput): void {
  activePreset.value = preset.id === 'custom' ? null : preset
  createOpen.value = true
}

function openNewCustom(): void {
  activePreset.value = null
  createOpen.value = true
}

function onCreated(cmd: RemoteSyncCommandSummary): void {
  createOpen.value = false
  activePreset.value = null
  toast.success('已创建远程同步任务')
  void router.push(`/remote-sync/${encodeURIComponent(cmd.commandId)}`)
}

async function onDeleteCommand(cmd: RemoteSyncCommandSummary): Promise<void> {
  if (!token.value) return
  const ok = await confirm({
    title: '删除同步任务',
    message: `确定永久删除任务 ${cmd.commandId.slice(0, 12)} 及其终端明细与审计记录吗？（已上报的业务日志不受影响）`,
    confirmText: '确认删除',
    variant: 'danger',
  })
  if (!ok) return
  try {
    await deleteRemoteSyncCommand(token.value, cmd.commandId)
    toast.success('已删除同步任务')
    await load()
  } catch (err) {
    toast.error(err instanceof Error ? err.message : '删除失败')
  }
}

function onPolicyChanged(enabled: boolean): void {
  if (policyStatus.value) policyStatus.value = { ...policyStatus.value, enabled }
  else void load()
}

watch([globalVersion, syncVer, policyVer], () => void load())
onMounted(() => void load())
</script>

<template>
  <div class="page-stack">
    <section
      v-if="policyStatus"
      class="policy-banner"
      :class="policyStatus.enabled ? 'is-on' : 'is-off'"
      data-testid="remote-sync-policy-banner"
    >
      <div class="policy-banner-info">
        <strong>{{ policyStatus.enabled ? '强制远程获取已开启' : '强制远程获取总开关未开启' }}</strong>
        <span class="muted">
          无需员工点击授权：已接入本组织的插件在空闲满 {{ policyStatus.idleGraceSeconds }} 秒时自动静默拉取并上传（每 {{ policyStatus.pollIntervalMinutes }} 分钟检查，不阻塞业务）。
        </span>
      </div>
      <div v-if="canWritePolicy" class="policy-banner-actions">
        <button
          v-if="!policyStatus.enabled"
          type="button"
          class="btn primary sm"
          :disabled="policyBusy"
          data-testid="btn-enable-remote-sync"
          @click="onTogglePolicy(true)"
        >
          {{ policyBusy ? '开启中…' : '一键开启强制获取' }}
        </button>
        <button
          v-else
          type="button"
          class="btn ghost sm"
          :disabled="policyBusy"
          @click="onTogglePolicy(false)"
        >
          {{ policyBusy ? '关闭中…' : '关闭总开关' }}
        </button>
      </div>
    </section>

    <section class="card" data-testid="remote-sync-presets">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">快捷任务预设</h3>
          <span class="card-sub">点击任一模板直接预填并预览影响范围，告别手动输入终端 ID</span>
        </div>
        <button
          v-if="canCreateSingleRemoteSync || canCreateBatchRemoteSync"
          type="button"
          class="btn primary sm"
          data-testid="btn-new-remote-sync"
          @click="openNewCustom"
        >
          新建同步任务
        </button>
      </div>
      <div class="preset-grid">
        <button
          v-for="p in quickPresets"
          :key="p.id"
          type="button"
          class="preset-card"
          :data-testid="`preset-${p.id}`"
          @click="launchPreset(p)"
        >
          <div class="preset-top">
            <strong>{{ p.label }}</strong>
            <span class="preset-tag">{{ p.countLabel }}</span>
          </div>
          <span class="preset-desc">{{ p.desc }}</span>
        </button>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">任务记录 <span class="badge neutral tabular">{{ total }}</span></h3>
          <span class="card-sub">强制同步不改变自然午间覆盖率统计</span>
        </div>
        <button type="button" class="btn ghost sm" :disabled="loading" @click="load">刷新</button>
      </div>

      <div class="filter-bar">
        <select v-model="filterType" class="field-select compact" @change="load">
          <option value="">全部类型</option>
          <option value="FLUSH_PENDING">强制清空待传日志</option>
          <option value="RECONCILE_RETAINED">保留期对账并补传</option>
        </select>
        <select v-model="filterKind" class="field-select compact" @change="load">
          <option value="">全部范围</option>
          <option value="single">单台终端</option>
          <option value="selected">勾选多台</option>
          <option value="department">设备登记部门</option>
          <option value="extension_version">扩展版本</option>
          <option value="account">单账号</option>
          <option value="accounts">多账号</option>
          <option value="business_department">业务部门</option>
          <option value="all_authorized">全部终端</option>
        </select>
        <select v-model="filterStatus" class="field-select compact" @change="load">
          <option value="">全部状态</option>
          <option value="pending">待领取</option>
          <option value="running">执行中</option>
          <option value="succeeded">已完成</option>
          <option value="empty">空队列</option>
          <option value="partial">部分完成</option>
          <option value="failed">失败</option>
          <option value="cancelled">已取消</option>
          <option value="expired">已过期</option>
        </select>
        <DateInput v-model="filterDateFrom" :range-start="filterDateFrom" :range-end="filterDateTo" placeholder="开始日期" aria-label="开始日期" @change="load" />
        <DateInput v-model="filterDateTo" :range-start="filterDateFrom" :range-end="filterDateTo" placeholder="结束日期" aria-label="结束日期" @change="load" />
        <input v-model="filterCreator" class="field-input compact" placeholder="发起人" style="width: 140px" @keyup.enter="load" />
        <button type="button" class="btn sm ghost" @click="load">筛选</button>
      </div>

      <ErrorState v-if="error && !items.length" :message="error" @retry="load" />

      <div v-else-if="items.length" class="table-wrap table-scroll-y">
        <table>
          <thead>
            <tr>
              <th>任务 ID</th>
              <th>类型</th>
              <th>目标范围</th>
              <th>状态</th>
              <th>已完成 / 未核实</th>
              <th>发起人</th>
              <th>创建时间</th>
              <th>截止时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="cmd in items"
              :key="cmd.commandId"
              class="row-clickable"
              @click="router.push(`/remote-sync/${encodeURIComponent(cmd.commandId)}`)"
            >
              <td class="mono">{{ cmd.commandId.slice(0, 12) }}</td>
              <td>{{ cmd.type === 'FLUSH_PENDING' ? '强制清空' : '保留期对账' }}</td>
              <td>{{ cmd.frozenTargetCount }} 台（{{ remoteSyncTargetKindLabel(cmd.target.kind) }}）</td>
              <td><StatusBadge :status="cmd.status" :label="remoteSyncStatusLabel(cmd.status)" /></td>
              <td class="tabular">{{ cmd.completedCount }} / {{ cmd.unverifiedCount }}</td>
              <td>{{ cmd.createdBy }}</td>
              <td class="mono nowrap">{{ formatDateTimeInTz(cmd.issuedAt, reportTimezone) }}</td>
              <td class="mono nowrap">{{ formatDateTimeInTz(cmd.expiresAt, reportTimezone) }}</td>
              <td>
                <div class="row-actions">
                  <button
                    type="button"
                    class="btn sm ghost"
                    @click.stop="router.push(`/remote-sync/${encodeURIComponent(cmd.commandId)}`)"
                  >
                    详情
                  </button>
                  <button
                    v-if="canCancelRemoteSync"
                    type="button"
                    class="btn sm ghost text-error"
                    :disabled="cmd.status === 'running'"
                    :title="cmd.status === 'running' ? '有终端正在同步中，请先进入详情取消并等待结束' : '删除该同步任务'"
                    @click.stop="onDeleteCommand(cmd)"
                  >
                    删除
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="暂无远程同步任务" description="可点击上方「快捷任务预设」一键发起，无需手动填写终端 ID。" />
    </section>

    <CreateRemoteSyncModal
      :open="createOpen"
      :initial-preset="activePreset"
      :policy-enabled="policyStatus?.enabled"
      :idle-grace-seconds="policyStatus?.idleGraceSeconds"
      @close="createOpen = false"
      @created="onCreated"
      @policy-changed="onPolicyChanged"
    />
  </div>
</template>

<style scoped>
.row-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.policy-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 16px;
  border-radius: var(--radius-xl);
  border: 1px solid var(--border-default);
  flex-wrap: wrap;
}
.policy-banner.is-on {
  background: var(--status-success-soft);
  border-color: var(--status-success-border);
}
.policy-banner.is-off {
  background: var(--status-warn-soft);
  border-color: var(--status-warn-border);
}
.policy-banner-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 13px;
}
.preset-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 10px;
}
.preset-card {
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-default);
  background: var(--bg-subtle);
  cursor: pointer;
  font-family: inherit;
  transition: border-color var(--motion-fast) var(--ease-standard), box-shadow var(--motion-fast) var(--ease-standard), background var(--motion-fast) var(--ease-standard);
}
.preset-card:hover {
  border-color: var(--brand-primary);
  box-shadow: var(--shadow-sm);
  background: var(--bg-card);
}
.preset-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-primary);
}
.preset-tag {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  background: var(--bg-card);
  border: 1px solid var(--border-default);
  color: var(--text-secondary);
  white-space: nowrap;
  flex-shrink: 0;
}
.preset-desc {
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.4;
}
</style>
