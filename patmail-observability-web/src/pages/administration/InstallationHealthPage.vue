<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { usePermissions } from '../../composables/usePermissions'
import { useSession } from '../../composables/useSession'
import type { InstallationDetailResponse } from '../../models/diagnostics'
import type { InstallationItem } from '../../services/api'
import {
  fetchInstallationDetail,
  fetchInstallations,
  issueEnrollmentToken,
  revokeInstallation,
} from '../../services/administration-api'
import { CHART_COLORS } from '../../utils/chart-format'
import { formatDateTimeInTz, formatDuration } from '../../utils/duration-format'
import { maskInstallationId } from '../../utils/number-format'
import CopyButton from '../../components/common/CopyButton.vue'
import DetailDrawer from '../../components/common/DetailDrawer.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'

const { token } = useSession()
const { canIssueEnrollment, canWriteInstallations } = usePermissions()
const { reportTimezone } = useDashboardFilters()

const items = ref<InstallationItem[]>([])
const loading = ref(false)
const error = ref('')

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
  loading.value = true
  error.value = ''
  try {
    const res = await fetchInstallations(token.value)
    items.value = res.items
  } catch (err) {
    error.value = err instanceof Error ? err.message : '加载终端列表失败'
  } finally {
    loading.value = false
  }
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
  try {
    await revokeInstallation(token.value, instId)
    await load()
  } catch (err) {
    error.value = err instanceof Error ? err.message : '撤销终端失败'
  }
}

onMounted(() => load())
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
        <h3 class="card-title">
          终端健康清单
          <span class="badge neutral">{{ items.length }}</span>
        </h3>
        <span class="card-sub">队列数量仅展示服务端已接收到的上报快照，未上报显示为未知</span>
      </div>
      <div v-if="items.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>终端 ID</th>
              <th>部门</th>
              <th>扩展版本</th>
              <th>兼容目标</th>
              <th>最近业务上报</th>
              <th>最近同步错误</th>
              <th>健康状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="inst in items" :key="inst.installation_id" class="row-clickable" @click="openDetail(inst.installation_id)">
              <td class="mono" :title="inst.installation_id">{{ maskInstallationId(inst.installation_id) }}</td>
              <td>{{ inst.department_id || '未分配部门' }}</td>
              <td class="mono">{{ inst.extension_version }}</td>
              <td class="mono muted">{{ inst.compatibility_target || '—' }}</td>
              <td class="mono nowrap">{{ formatDateTimeInTz(inst.last_received_at, reportTimezone, '从未上报') }}</td>
              <td class="text-error">{{ inst.last_sync_error || '—' }}</td>
              <td><StatusBadge :status="inst.healthStatus" :label="inst.healthStatus === 'healthy' ? '健康' : inst.healthStatus === 'delayed' ? '延迟' : inst.healthStatus === 'stale' ? '久未上报' : inst.healthStatus === 'sync_failed' ? '同步失败' : '未知'" /></td>
              <td class="nowrap">
                <button type="button" class="btn sm ghost" @click.stop="openDetail(inst.installation_id)">详情</button>
                <button v-if="canWriteInstallations" type="button" class="btn sm ghost text-error" @click.stop="onRevoke(inst.installation_id)">撤销</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="尚未接入任何终端" description="签发一次性注册凭证后，在 PatMail 扩展中完成终端注册。" />
    </section>

    <DetailDrawer
      :open="drawerOpen"
      :title="selectedDetail ? maskInstallationId(selectedDetail.installation.installation_id) : '终端详情'"
      subtitle="同步批次、策略状态与最近执行记录"
      @close="drawerOpen = false"
    >
      <div v-if="selectedDetail" class="drawer-stack">
        <div class="alert-banner info">{{ selectedDetail.queueEvidenceNote }}</div>
        <div class="kv-grid">
          <div><span class="muted">完整终端 ID：</span><code class="mono">{{ selectedDetail.installation.installation_id }}</code></div>
          <div><span class="muted">策略应用：</span><StatusBadge :status="selectedDetail.policyState.state" :label="`${selectedDetail.policyState.state} (rev ${selectedDetail.policyState.appliedRevision ?? '—'} / ${selectedDetail.policyState.targetRevision ?? '—'})`" /></div>
          <div><span class="muted">已知队列快照：</span><strong>{{ selectedDetail.installation.estimated_queue_size ?? '未知' }}</strong></div>
        </div>
        <h4>最近上报批次（发送前队列快照）</h4>
        <div v-if="selectedDetail.recentBatches.length" class="table-wrap">
          <table>
            <thead><tr><th>接收时间</th><th>事件数</th><th>接收/重复/拒收</th><th>触发 / 原始来源</th><th>发送前队列</th></tr></thead>
            <tbody>
              <tr v-for="b in selectedDetail.recentBatches" :key="b.batch_id">
                <td class="mono nowrap">{{ formatDateTimeInTz(b.received_at, reportTimezone) }}</td>
                <td class="tabular">{{ b.event_count }}</td>
                <td class="tabular">{{ b.accepted_count }} / {{ b.duplicate_count }} / {{ b.rejected_count }}</td>
                <td>
                  <span class="badge neutral">{{ b.sync_trigger || '未知' }}</span>
                  <span v-if="b.root_trigger && b.root_trigger !== b.sync_trigger" class="muted"> ← {{ b.root_trigger }}</span>
                </td>
                <td class="tabular">{{ b.queue_remaining ?? '未知' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <EmptyState v-else title="暂无上报批次" />
        <h4>ACK 提交后同步会话回执（最终队列证据）</h4>
        <div v-if="selectedDetail.recentSyncSessions?.length" class="table-wrap">
          <table>
            <thead><tr><th>回执时间</th><th>策略/窗口</th><th>原始来源</th><th>Cohort</th><th>最终队列状态</th></tr></thead>
            <tbody>
              <tr v-for="s in selectedDetail.recentSyncSessions" :key="s.sync_session_id">
                <td class="mono nowrap">{{ formatDateTimeInTz(s.queue_snapshot_at || s.received_at, reportTimezone) }}</td>
                <td class="mono">rev {{ s.policy_revision ?? '—' }} · {{ s.window_start || '12:00' }}-{{ s.window_end || '14:00' }}</td>
                <td><span class="badge neutral">{{ s.root_trigger || s.trigger }}</span></td>
                <td class="tabular">hw={{ s.cohort_high_water_seq ?? '—' }} / 待传={{ s.cohort_pending_count ?? '—' }}</td>
                <td><StatusBadge :status="s.queue_state === 'drained' || s.queue_state === 'cohort_drained' ? 'healthy' : 'delayed'" :label="s.queue_state" /></td>
              </tr>
            </tbody>
          </table>
        </div>
        <EmptyState v-else title="暂无 ACK 后同步会话回执" description="旧版终端仅上报发送前快照，升级后可核验 ACK 提交后最终队列状态。" />
        <h4>最近执行记录</h4>
        <div v-if="selectedDetail.recentRuns.length" class="table-wrap">
          <table>
            <thead><tr><th>Run ID</th><th>状态</th><th>耗时</th></tr></thead>
            <tbody>
              <tr v-for="r in selectedDetail.recentRuns" :key="r.run_id">
                <td class="mono">{{ r.run_id }}</td>
                <td><StatusBadge :status="r.status" /></td>
                <td class="tabular mono">{{ formatDuration(r.duration_ms) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div v-else class="empty">加载终端详情中…</div>
    </DetailDrawer>
  </div>
</template>

<style scoped>
.page-stack { display: flex; flex-direction: column; gap: var(--space-4); }
.token-box { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.token-val { word-break: break-all; }
.drawer-stack { display: flex; flex-direction: column; gap: 12px; }
.drawer-stack h4 { margin: 6px 0 0; font-size: 13px; color: var(--text-secondary); }
.kv-grid { display: flex; flex-direction: column; gap: 6px; font-size: 13px; }
</style>
