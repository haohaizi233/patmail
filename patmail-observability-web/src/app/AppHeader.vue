<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { useCatalog } from '../composables/useCatalog'
import { useDashboardFilters } from '../composables/useDashboardFilters'
import { usePermissions } from '../composables/usePermissions'
import { useSession } from '../composables/useSession'
import {
  actOnOpsAlert,
  evaluateOpsAlerts,
  fetchOpsAlerts,
  type OpsAlertItem,
} from '../services/administration-api'
import ActiveFilterChips from '../components/filters/ActiveFilterChips.vue'
import GlobalFilterBar from '../components/filters/GlobalFilterBar.vue'
import DetailDrawer from '../components/common/DetailDrawer.vue'

defineProps<{
  loading?: boolean
}>()

const emit = defineEmits<{ refresh: [] }>()

const route = useRoute()
const { session } = useSession()
const { hasPermission } = usePermissions()
const { filters, filterError, reportTimezone, updateFilters, applyDatePreset, setCustomDateRange, clearAllFilters } =
  useDashboardFilters()
const { catalogItems } = useCatalog()

const title = computed(() => String(route.meta.title ?? 'PatMail Observability'))
const subtitle = computed(() => String(route.meta.subtitle ?? ''))

const showComparison = computed(() => ['/overview', '/workflows'].includes(route.path))
const showWorkflow = computed(() => ['/overview', '/runs', '/errors', '/releases', '/departments'].includes(route.path))
const showGlobalFilters = computed(() => !['/policies'].includes(route.path))

const alertsOpen = ref(false)
const alertsLoading = ref(false)
const firingCount = ref(0)
const alerts = ref<OpsAlertItem[]>([])
const canWriteAlert = computed(() => hasPermission('installations:write'))

async function loadAlerts() {
  if (!session.value?.token || !hasPermission('metrics:read')) return
  alertsLoading.value = true
  try {
    const res = await fetchOpsAlerts(session.value.token)
    alerts.value = res.items ?? []
    firingCount.value = res.firingCount ?? 0
  } catch {
    // Non-blocking: header badge fails quietly when endpoint unavailable
  } finally {
    alertsLoading.value = false
  }
}

async function openAlerts() {
  alertsOpen.value = true
  await loadAlerts()
}

async function runAlertEval() {
  if (!session.value?.token || !hasPermission('reconciliation:read')) return
  await evaluateOpsAlerts(session.value.token).catch(() => undefined)
  await loadAlerts()
}

async function doAlertAction(alertId: string, action: 'acknowledge' | 'silence' | 'resolve') {
  if (!session.value?.token) return
  await actOnOpsAlert(session.value.token, alertId, action).catch(() => undefined)
  await loadAlerts()
}

onMounted(() => {
  void loadAlerts()
})
</script>

<template>
  <header class="app-header">
    <div class="hd-left">
      <h1 class="page-title">{{ title }}</h1>
      <p v-if="subtitle" class="page-subtitle">{{ subtitle }}</p>
    </div>

    <div class="hd-right">
      <GlobalFilterBar
        v-if="showGlobalFilters"
        :filters="filters"
        :catalog="catalogItems"
        :show-comparison="showComparison"
        :show-workflow="showWorkflow"
        :loading="loading"
        :report-timezone="reportTimezone"
        @preset="applyDatePreset"
        @range="setCustomDateRange"
        @update="updateFilters"
        @clear="clearAllFilters"
        @refresh="emit('refresh')"
      />
      <button
        v-if="hasPermission('metrics:read')"
        type="button"
        class="btn btn-ghost alert-bell-btn"
        aria-label="运营告警"
        data-testid="ops-alerts-button"
        @click="openAlerts"
      >
        告警
        <span v-if="firingCount > 0" class="alert-badge-count">{{ firingCount }}</span>
      </button>
    </div>

    <div v-if="filterError" class="alert-banner err hd-full">{{ filterError }}</div>
    <div v-if="showGlobalFilters" class="hd-chips">
      <ActiveFilterChips
        :filters="filters"
        @remove="k => updateFilters({ [k]: '' })"
        @clear-all="clearAllFilters"
      />
    </div>

    <DetailDrawer :open="alertsOpen" title="平台运营告警" width="480px" @close="alertsOpen = false">
      <div class="alerts-drawer-toolbar">
        <span class="muted">共 {{ alerts.length }} 条记录（触发中 {{ firingCount }}）</span>
        <button
          v-if="hasPermission('reconciliation:read')"
          type="button"
          class="btn btn-ghost btn-sm"
          :disabled="alertsLoading"
          @click="runAlertEval"
        >
          立即评估
        </button>
      </div>
      <div v-if="alerts.length === 0" class="muted empty-alerts">当前暂无运营告警。</div>
      <div v-for="a in alerts" :key="a.alert_id" class="alert-item-card">
        <div class="alert-item-head">
          <strong>{{ a.title }}</strong>
          <span class="alert-pill" :class="a.status">{{ a.status }}</span>
        </div>
        <div class="alert-item-detail">{{ a.detail }}</div>
        <div v-if="a.remediation" class="alert-item-rem">排查建议：{{ a.remediation }}</div>
        <div v-if="canWriteAlert && a.status !== 'resolved'" class="alert-item-actions">
          <button type="button" class="btn btn-ghost btn-sm" @click="doAlertAction(a.alert_id, 'acknowledge')">确认</button>
          <button type="button" class="btn btn-ghost btn-sm" @click="doAlertAction(a.alert_id, 'silence')">静默 1h</button>
          <button type="button" class="btn btn-ghost btn-sm" @click="doAlertAction(a.alert_id, 'resolve')">标记恢复</button>
        </div>
      </div>
    </DetailDrawer>
  </header>
</template>

<style scoped>
.hd-left {
  display: flex;
  flex-direction: column;
  min-width: 220px;
}

.hd-right {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}

.hd-full,
.hd-chips {
  width: 100%;
}

.hd-chips:empty {
  display: none;
}

.alert-bell-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.alert-badge-count {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--color-error, #e24a5a);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
  line-height: 18px;
  text-align: center;
}

.alerts-drawer-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}

.empty-alerts {
  padding: 20px 0;
  text-align: center;
}

.alert-item-card {
  border: 1px solid var(--border-subtle, #e5e9f0);
  border-radius: 10px;
  padding: 12px;
  margin-bottom: 10px;
  background: var(--surface-card, #fff);
}

.alert-item-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.alert-pill {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--surface-muted, #f1f5f9);
}

.alert-pill.firing {
  background: rgba(226, 74, 90, 0.14);
  color: #b42318;
}

.alert-item-detail,
.alert-item-rem {
  font-size: 12px;
  color: var(--text-secondary, #64748b);
  margin-bottom: 4px;
}

.alert-item-actions {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}
</style>
