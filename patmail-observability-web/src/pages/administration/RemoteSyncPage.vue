<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { usePermissions } from '../../composables/usePermissions'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import { buildHalfOpenDateRange, type RemoteSyncCommandSummary } from '../../models/remote-sync'
import { fetchRemoteSyncCommands } from '../../services/remote-sync-api'
import { formatDateTimeInTz } from '../../utils/duration-format'
import CreateRemoteSyncModal from '../../components/CreateRemoteSyncModal.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'

const router = useRouter()
const { token } = useSession()
const { reportTimezone } = useDashboardFilters()
const { canCreateSingleRemoteSync, canCreateBatchRemoteSync } = usePermissions()
const { begin } = useRequestCancellation()

const items = ref<RemoteSyncCommandSummary[]>([])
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

async function load(): Promise<void> {
  if (!token.value) return
  loading.value = true
  error.value = ''
  const { signal, isCurrent } = begin('list')
  const range = buildHalfOpenDateRange(filterDateFrom.value, filterDateTo.value, reportTimezone.value)
  try {
    const res = await fetchRemoteSyncCommands(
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
    )
    if (!isCurrent()) return
    items.value = res.items
    total.value = res.total
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    error.value = err instanceof Error ? err.message : '加载任务列表失败'
  } finally {
    loading.value = false
  }
}

function onCreated(cmd: RemoteSyncCommandSummary): void {
  createOpen.value = false
  void router.push(`/remote-sync/${encodeURIComponent(cmd.commandId)}`)
}

onMounted(() => void load())
</script>

<template>
  <div class="page-stack">
    <section class="card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">远程同步任务中心 <span class="badge neutral">{{ total }}</span></h3>
          <span class="card-sub">终端仅在空闲满 120 秒且策略允许时主动领取；强制同步不影响自然午间覆盖率</span>
        </div>
        <div class="filter-bar">
          <button type="button" class="btn ghost sm" :disabled="loading" @click="load">刷新</button>
          <button
            v-if="canCreateSingleRemoteSync || canCreateBatchRemoteSync"
            type="button"
            class="btn primary sm"
            data-testid="btn-new-remote-sync"
            @click="createOpen = true"
          >
            新建同步任务
          </button>
        </div>
      </div>

      <div class="filter-bar" style="margin-bottom: 12px">
        <select v-model="filterType" class="field-input compact" @change="load">
          <option value="">全部类型</option>
          <option value="FLUSH_PENDING">同步全部待传日志</option>
          <option value="RECONCILE_RETAINED">核对并补传保留期日志</option>
        </select>
        <select v-model="filterKind" class="field-input compact" @change="load">
          <option value="">全部范围</option>
          <option value="single">单台</option>
          <option value="selected">多选</option>
          <option value="department">部门</option>
          <option value="extension_version">版本</option>
          <option value="all_authorized">全组织</option>
        </select>
        <select v-model="filterStatus" class="field-input compact" @change="load">
          <option value="">全部状态</option>
          <option value="pending">待领取/等待</option>
          <option value="running">执行中</option>
          <option value="succeeded">已完成</option>
          <option value="empty">空队列</option>
          <option value="partial">部分完成</option>
          <option value="failed">失败</option>
          <option value="cancelled">已取消</option>
          <option value="expired">已过期</option>
        </select>
        <input v-model="filterDateFrom" type="date" class="field-input compact" aria-label="开始日期" @change="load" />
        <input v-model="filterDateTo" type="date" class="field-input compact" aria-label="结束日期" @change="load" />
        <input v-model="filterCreator" class="field-input compact" placeholder="发起人" style="width: 140px" @keyup.enter="load" />
        <button type="button" class="btn sm ghost" @click="load">筛选</button>
      </div>

      <ErrorState v-if="error && !items.length" :message="error" @retry="load" />

      <div v-else-if="items.length" class="table-wrap">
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
              <td>{{ cmd.type === 'FLUSH_PENDING' ? '同步待传' : '保留期对账' }}</td>
              <td>{{ cmd.frozenTargetCount }} 台（{{ cmd.target.kind }}）</td>
              <td><StatusBadge :status="cmd.status" :label="cmd.status" /></td>
              <td class="tabular">{{ cmd.completedCount }} / {{ cmd.unverifiedCount }}</td>
              <td>{{ cmd.createdBy }}</td>
              <td class="mono nowrap">{{ formatDateTimeInTz(cmd.issuedAt, reportTimezone) }}</td>
              <td class="mono nowrap">{{ formatDateTimeInTz(cmd.expiresAt, reportTimezone) }}</td>
              <td>
                <button
                  type="button"
                  class="btn sm ghost"
                  @click.stop="router.push(`/remote-sync/${encodeURIComponent(cmd.commandId)}`)"
                >
                  详情
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="暂无远程同步任务" description="点击「新建同步任务」可向授权终端下发待传同步或保留期对账指令。" />
    </section>

    <CreateRemoteSyncModal :open="createOpen" @close="createOpen = false" @created="onCreated" />
  </div>
</template>

<style scoped>
.page-stack { display: flex; flex-direction: column; gap: var(--space-4); }
</style>
