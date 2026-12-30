<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useConfirm } from '../../composables/useConfirm'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { usePermissions } from '../../composables/usePermissions'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import { useTableSort } from '../../composables/useTableSort'
import { useToast } from '../../composables/useToast'
import type { InstallationDetailResponse } from '../../models/diagnostics'
import { formatFreshnessLabel } from '../../models/remote-sync'
import type { InstallationItem } from '../../services/api'
import {
  fetchInstallationDetail,
  fetchInstallations,
  fetchWindowCoverage,
  issueEnrollmentToken,
  revokeInstallation,
  type WindowCoverageDeviceItem,
  type WindowCoverageResponse,
} from '../../services/administration-api'
import { CHART_COLORS } from '../../utils/chart-format'
import { exportRowsToCsv } from '../../utils/csv-export'
import { installationHealthLabel, windowReasonLabel } from '../../utils/domain-labels'
import { formatDateTimeInTz } from '../../utils/duration-format'
import { maskInstallationId } from '../../utils/number-format'
import CreateRemoteSyncModal from '../../components/CreateRemoteSyncModal.vue'
import CopyButton from '../../components/common/CopyButton.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import SortableTh from '../../components/common/SortableTh.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'
import InstallationDetailDrawer from '../../components/installations/InstallationDetailDrawer.vue'

const route = useRoute()
const router = useRouter()
const { token } = useSession()
const { canIssueEnrollment, canWriteInstallations, canCreateSingleRemoteSync, canCreateBatchRemoteSync } = usePermissions()
const { reportTimezone } = useDashboardFilters()
const { begin } = useRequestCancellation()
const { globalVersion, topicVersion } = useRefreshBus()
const { confirm } = useConfirm()
const toast = useToast()

const instRefreshVer = topicVersion('installations')

const items = ref<InstallationItem[]>([])
const windowCoverage = ref<WindowCoverageResponse | null>(null)
const activeCategory = ref<'all' | 'business_upload_verified' | 'empty_check_verified' | 'unverified'>('all')
const activeReason = ref(typeof route.query.windowReason === 'string' ? route.query.windowReason : '')
const searchText = ref('')
const loading = ref(false)
const error = ref('')
const selectedIds = ref<string[]>([])
const syncModalOpen = ref(false)
const syncModalTargetIds = ref<string[]>([])

const deptInput = ref('')
const issuedToken = ref('')
const issuedExpires = ref('')
const issuedMsg = ref('')
let clearTimer: ReturnType<typeof setTimeout> | null = null

const selectedDetail = ref<InstallationDetailResponse | null>(null)
const drawerOpen = ref(false)

function clearToken(): void {
  if (clearTimer) {
    clearTimeout(clearTimer)
    clearTimer = null
  }
  issuedToken.value = ''
  issuedExpires.value = ''
}

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('installations')
  loading.value = true
  error.value = ''
  try {
    const [res, cov] = await Promise.all([
      fetchInstallations(token.value, req.signal),
      fetchWindowCoverage(token.value, {}, req.signal).catch(() => null),
    ])
    if (!req.isCurrent()) return
    items.value = res.items
    windowCoverage.value =
      cov && typeof cov.rosterCount === 'number' && Array.isArray(cov.devices) ? cov : null
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载终端列表失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

const coverageByInst = computed(() => {
  const m = new Map<string, WindowCoverageDeviceItem>()
  for (const d of windowCoverage.value?.devices ?? []) {
    m.set(d.installationId, d)
  }
  return m
})

const filteredItems = computed(() => {
  const q = searchText.value.trim().toLowerCase()
  return items.value.filter(inst => {
    const cov = coverageByInst.value.get(inst.installation_id)
    if (activeReason.value && cov?.reasonCode !== activeReason.value) return false
    if (activeCategory.value !== 'all' && cov?.category !== activeCategory.value) return false
    if (q) {
      const assocText = (inst.associatedAccounts ?? [])
        .map(a => `${a.displayAlias} ${a.accountId} ${a.businessDepartmentName || ''}`)
        .join(' ')
      const hay = `${inst.installation_id} ${inst.device_alias || ''} ${inst.department_id || ''} ${inst.department_name || ''} ${inst.businessDepartmentName || ''} ${inst.latestAccount?.displayAlias || ''} ${assocText} ${inst.extension_version || ''}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
})

const { sortKey, sortDir, toggleSort, sortedItems } = useTableSort(
  filteredItems,
  {
    alias: i => i.device_alias || i.installation_id,
    account: i => i.latestAccount?.displayAlias || '',
    department: i => i.businessDepartmentName || i.department_name || i.department_id || '',
    version: i => i.extension_version || '',
    pending: i => i.last_pending_count,
    lastReceived: i => i.last_received_at,
    health: i => i.healthStatus,
  },
)

const selectedCoverage = computed(() => {
  const id = selectedDetail.value?.installation.installation_id
  return id ? coverageByInst.value.get(id) ?? null : null
})

function goToDeviceRuns(instId: string): void {
  drawerOpen.value = false
  void router.push({
    path: '/runs',
    query: {
      installationId: instId,
      ...(windowCoverage.value?.windowDate ? { from: windowCoverage.value.windowDate, to: windowCoverage.value.windowDate } : {}),
    },
  })
}

function toggleSelect(instId: string): void {
  const idx = selectedIds.value.indexOf(instId)
  if (idx >= 0) selectedIds.value.splice(idx, 1)
  else selectedIds.value.push(instId)
}

function selectAllFiltered(): void {
  selectedIds.value = sortedItems.value.map(i => i.installation_id)
}

function clearSelection(): void {
  selectedIds.value = []
}

function openSyncForDevices(ids: string[]): void {
  syncModalTargetIds.value = [...ids]
  syncModalOpen.value = true
}

function onRemoteSyncCreated(cmd: { commandId: string }): void {
  syncModalOpen.value = false
  selectedIds.value = []
  toast.success('已下发远程同步任务')
  void router.push(`/remote-sync/${encodeURIComponent(cmd.commandId)}`)
}

function onExportCsv(): void {
  exportRowsToCsv('patmail-installations', sortedItems.value, [
    { label: '设备别名', value: r => r.device_alias || '' },
    { label: '终端ID', value: r => r.installation_id },
    { label: '关联知易通账号', value: r => r.latestAccount?.displayAlias || '未绑定账号' },
    { label: '业务部门（知易通）', value: r => r.businessDepartmentName || '待识别' },
    { label: '设备登记部门', value: r => r.department_name || r.department_id || '未分配部门' },
    { label: '扩展版本', value: r => r.extension_version },
    { label: '待传量', value: r => r.last_pending_count ?? '未报告' },
    { label: '最近业务上报', value: r => r.last_received_at || '从未上报' },
    { label: '健康状态', value: r => installationHealthLabel(r.healthStatus) },
  ])
}

async function onIssue(): Promise<void> {
  if (!token.value) return
  clearToken()
  issuedMsg.value = ''
  try {
    const res = await issueEnrollmentToken(token.value, { departmentId: deptInput.value.trim() || null })
    issuedToken.value = res.enrollmentToken
    issuedExpires.value = res.expiresAt
    issuedMsg.value = '已签发一次性注册凭证（仅显示一次，5 分钟或离开本页后自动清除）'
    toast.success('已签发一次性注册凭证')
    clearTimer = setTimeout(() => {
      clearToken()
      issuedMsg.value = '凭证已因超时自动清除显示'
    }, 5 * 60_000)
  } catch (err) {
    issuedMsg.value = err instanceof Error ? err.message : '签发失败'
  }
}

async function openDetail(instId: string): Promise<void> {
  if (!token.value) return
  drawerOpen.value = true
  selectedDetail.value = null
  try {
    selectedDetail.value = await fetchInstallationDetail(token.value, instId)
  } catch {
    selectedDetail.value = null
  }
}

async function onRevoke(instId: string): Promise<void> {
  if (!token.value) return
  const ok = await confirm({
    title: '确认撤销终端凭证',
    message: `撤销后终端 ${maskInstallationId(instId)} 将无法继续上报遥测数据，且需要重新签发凭证才能恢复接入。`,
    confirmText: '确认撤销',
    variant: 'danger',
  })
  if (!ok) return
  try {
    await revokeInstallation(token.value, instId)
    toast.success('已撤销终端凭证')
    await load()
  } catch (err) {
    error.value = err instanceof Error ? err.message : '撤销终端失败'
  }
}

watch([globalVersion, instRefreshVer], () => void load())
onMounted(() => void load())
onBeforeUnmount(() => clearToken())

const stats = computed(() => {
  const all = items.value
  return {
    total: all.length,
    healthy: all.filter(i => i.healthStatus === 'healthy').length,
    delayed: all.filter(i => i.healthStatus === 'delayed' || i.healthStatus === 'stale').length,
    never: all.filter(i => !i.last_received_at).length,
    syncFailed: all.filter(i => i.healthStatus === 'sync_failed').length,
  }
})
</script>

<template>
  <div class="page-stack">
    <ErrorState v-if="error && !items.length" :message="error" @retry="load" />

    <KpiGrid :columns="5">
      <MetricCard title="已注册终端" :value="stats.total" :loading="loading && !items.length" />
      <MetricCard title="同步健康" :value="stats.healthy" :accent-color="CHART_COLORS.success" :loading="loading && !items.length" />
      <MetricCard title="延迟 / 久未上报" :value="stats.delayed" :accent-color="CHART_COLORS.warn" :loading="loading && !items.length" />
      <MetricCard title="从未上报" :value="stats.never" :loading="loading && !items.length" />
      <MetricCard title="同步异常" :value="stats.syncFailed" :accent-color="CHART_COLORS.error" :loading="loading && !items.length" />
    </KpiGrid>

    <section v-if="canIssueEnrollment" class="card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">签发终端一次性注册凭证</h3>
          <span class="card-sub">凭证仅在创建时显示一次，默认有效期 72 小时</span>
        </div>
      </div>
      <div class="filter-bar">
        <input v-model="deptInput" class="field-input compact" placeholder="所属部门 ID（可选）" style="width: 220px" />
        <button type="button" class="btn primary sm" @click="onIssue">签发凭证</button>
      </div>
      <div v-if="issuedToken" class="alert-banner info token-box">
        <code class="token-val">{{ issuedToken }}</code>
        <CopyButton :value="issuedToken" label="复制凭证" />
        <span class="muted" style="font-size: 11px">到期：{{ formatDateTimeInTz(issuedExpires, reportTimezone) }}</span>
      </div>
      <p v-if="issuedMsg" class="muted" style="margin: 6px 0 0; font-size: 12px">{{ issuedMsg }}</p>
    </section>

    <section class="card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">
            终端健康清单
            <span class="badge neutral tabular">{{ sortedItems.length }}</span>
          </h3>
          <span class="card-sub">队列数量仅展示服务端已接收到的上报快照，未上报显示为未知</span>
        </div>
        <div class="card-actions">
          <input v-model="searchText" class="field-input compact" placeholder="搜索别名 / ID / 部门 / 版本" style="width: 220px" />
          <button v-if="sortedItems.length" type="button" class="btn sm ghost" @click="onExportCsv">导出 CSV</button>
        </div>
      </div>

      <div v-if="windowCoverage" class="filter-bar" style="margin-bottom: 10px" data-testid="window-filter-chips">
        <button type="button" class="btn sm" :class="activeCategory === 'all' && !activeReason ? 'primary' : 'ghost'" @click="activeCategory = 'all'; activeReason = ''">全部 ({{ items.length }})</button>
        <button type="button" class="btn sm" :class="activeCategory === 'business_upload_verified' && !activeReason ? 'primary' : 'ghost'" @click="activeCategory = 'business_upload_verified'; activeReason = ''">业务已验证 ({{ windowCoverage.businessUploadVerifiedCount }})</button>
        <button type="button" class="btn sm" :class="activeCategory === 'empty_check_verified' && !activeReason ? 'primary' : 'ghost'" @click="activeCategory = 'empty_check_verified'; activeReason = ''">无业务检查 ({{ windowCoverage.emptyCheckVerifiedCount }})</button>
        <button type="button" class="btn sm" :class="activeCategory === 'unverified' && !activeReason ? 'primary' : 'ghost'" @click="activeCategory = 'unverified'; activeReason = ''">待核实 ({{ windowCoverage.unverifiedCount }})</button>
        <button v-if="activeReason" type="button" class="btn sm primary" @click="activeReason = ''">清除原因：{{ windowReasonLabel(activeReason) }} ×</button>
      </div>

      <div v-if="canCreateBatchRemoteSync && sortedItems.length" class="filter-bar" style="margin-bottom: 10px" data-testid="installation-selection-bar">
        <button type="button" class="btn sm ghost" @click="selectAllFiltered">全选当前筛选 ({{ sortedItems.length }})</button>
        <button v-if="selectedIds.length" type="button" class="btn sm ghost" @click="clearSelection">撤销选择</button>
        <button
          v-if="selectedIds.length"
          type="button"
          class="btn sm primary"
          data-testid="btn-batch-remote-sync"
          @click="openSyncForDevices(selectedIds)"
        >
          批量同步待传 ({{ selectedIds.length }} 台)
        </button>
      </div>

      <div v-if="sortedItems.length" class="table-wrap table-scroll-y">
        <table>
          <thead>
            <tr>
              <th v-if="canCreateBatchRemoteSync" style="width: 34px">选</th>
              <SortableTh label="设备别名 / ID" sort-key="alias" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <SortableTh label="知易通账号" sort-key="account" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <SortableTh label="所属部门（业务 / 登记）" sort-key="department" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <SortableTh class="col-hide-sm" label="扩展版本" sort-key="version" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <th class="col-hide-sm">上次报告业务状态</th>
              <SortableTh label="待传量" sort-key="pending" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <th class="col-hide-sm">窗口判定</th>
              <th class="col-hide-sm">当前任务</th>
              <SortableTh label="最近业务上报" sort-key="lastReceived" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <SortableTh label="健康状态" sort-key="health" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="inst in sortedItems" :key="inst.installation_id" class="row-clickable" @click="openDetail(inst.installation_id)">
              <td v-if="canCreateBatchRemoteSync" @click.stop>
                <input type="checkbox" :checked="selectedIds.includes(inst.installation_id)" @change="toggleSelect(inst.installation_id)" />
              </td>
              <td class="mono" :title="inst.installation_id">
                <span class="truncate" style="display: inline-block; max-width: 180px; vertical-align: middle;">
                  {{ inst.device_alias || maskInstallationId(inst.installation_id) }}
                </span>
              </td>
              <td>
                <template v-if="inst.latestAccount">
                  <button
                    type="button"
                    class="btn sm ghost"
                    style="padding: 0 4px; font-weight: 600"
                    @click.stop="router.push(`/accounts/${encodeURIComponent(inst.latestAccount.accountId)}`)"
                  >
                    {{ inst.latestAccount.displayAlias }}
                  </button>
                  <span
                    v-if="inst.associatedAccounts && inst.associatedAccounts.length > 1"
                    class="badge neutral"
                    style="margin-left: 4px"
                    :title="inst.associatedAccounts.map(a => a.displayAlias).join('、')"
                  >
                    +{{ inst.associatedAccounts.length - 1 }}
                  </span>
                </template>
                <span v-else class="muted">未绑定账号</span>
              </td>
              <td>
                <span v-if="inst.businessDepartmentName" class="badge ok" :title="inst.businessDepartmentId || undefined">
                  {{ inst.businessDepartmentName }}
                </span>
                <span v-else>{{ inst.department_name || inst.department_id || '未分配部门' }}</span>
              </td>
              <td class="mono col-hide-sm">{{ inst.extension_version }}</td>
              <td class="col-hide-sm nowrap">{{ formatFreshnessLabel(inst.last_activity_reported_at, inst.last_activity_state) }}</td>
              <td class="tabular">{{ inst.last_pending_count !== null && inst.last_pending_count !== undefined ? inst.last_pending_count : '未报告' }}</td>
              <td class="col-hide-sm">
                <span
                  v-if="coverageByInst.get(inst.installation_id)"
                  class="badge"
                  :class="coverageByInst.get(inst.installation_id)?.category === 'business_upload_verified' ? 'ok' : coverageByInst.get(inst.installation_id)?.category === 'empty_check_verified' ? 'info' : 'warn'"
                >
                  {{ coverageByInst.get(inst.installation_id)?.reasonLabelZh }}
                </span>
                <span v-else class="muted">—</span>
              </td>
              <td class="col-hide-sm">
                <span v-if="inst.activeRemoteCommand" class="badge info">{{ inst.activeRemoteCommand.statusLabelZh }}</span>
                <span v-else class="muted">无</span>
              </td>
              <td class="mono nowrap">{{ formatDateTimeInTz(inst.last_received_at, reportTimezone, '从未上报') }}</td>
              <td><StatusBadge :status="inst.healthStatus" :label="installationHealthLabel(inst.healthStatus)" /></td>
              <td class="nowrap">
                <button v-if="canCreateSingleRemoteSync" type="button" class="btn sm ghost" @click.stop="openSyncForDevices([inst.installation_id])">同步待传</button>
                <button type="button" class="btn sm ghost" @click.stop="openDetail(inst.installation_id)">详情</button>
                <button v-if="canWriteInstallations" type="button" class="btn sm ghost text-error" @click.stop="onRevoke(inst.installation_id)">撤销</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="尚未匹配到终端" description="签发一次性注册凭证后，在 PatMail 扩展中完成终端注册，或尝试清空筛选条件。" />
    </section>

    <InstallationDetailDrawer
      :open="drawerOpen"
      :detail="selectedDetail"
      :coverage="selectedCoverage"
      :timezone="reportTimezone"
      @close="drawerOpen = false"
      @view-runs="goToDeviceRuns"
    />

    <CreateRemoteSyncModal
      :open="syncModalOpen"
      :initial-installation-ids="syncModalTargetIds"
      @close="syncModalOpen = false"
      @created="onRemoteSyncCreated"
    />
  </div>
</template>

<style scoped>
.token-box { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.token-val { word-break: break-all; }
@media (max-width: 1180px) { .col-hide-sm { display: none; } }
</style>
