<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { usePermissions } from '../../composables/usePermissions'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useSession } from '../../composables/useSession'
import { useToast } from '../../composables/useToast'
import {
  actOnOpsAlert,
  evaluateOpsAlerts,
  fetchOpsAlerts,
  type OpsAlertItem,
} from '../../services/administration-api'
import { alertStatusLabel } from '../../utils/domain-labels'
import DetailDrawer from '../common/DetailDrawer.vue'

const { session } = useSession()
const { hasPermission } = usePermissions()
const { topicVersion } = useRefreshBus()
const toast = useToast()

const alertsOpen = ref(false)
const alertsLoading = ref(false)
const firingCount = ref(0)
const alerts = ref<OpsAlertItem[]>([])
const alertsVersion = topicVersion('alerts')

const canReadAlerts = computed(() => hasPermission('metrics:read'))
const canWriteAlert = computed(() => hasPermission('installations:write'))
const canEvaluateAlerts = computed(() => hasPermission('reconciliation:read'))

async function loadAlerts(): Promise<void> {
  if (!session.value?.token || !canReadAlerts.value) return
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

async function openAlerts(): Promise<void> {
  alertsOpen.value = true
  await loadAlerts()
}

async function runAlertEval(): Promise<void> {
  if (!session.value?.token || !canEvaluateAlerts.value) return
  try {
    await evaluateOpsAlerts(session.value.token)
    toast.success('已完成运营告警规则评估')
  } catch {
    toast.error('告警评估执行失败')
  }
  await loadAlerts()
}

async function doAlertAction(alertId: string, action: 'acknowledge' | 'silence' | 'resolve'): Promise<void> {
  if (!session.value?.token) return
  try {
    await actOnOpsAlert(session.value.token, alertId, action)
    toast.success(action === 'acknowledge' ? '已确认告警' : action === 'silence' ? '已静默 1 小时' : '已标记恢复')
  } catch {
    toast.error('更新告警状态失败')
  }
  await loadAlerts()
}

watch(alertsVersion, () => {
  void loadAlerts()
})

onMounted(() => {
  void loadAlerts()
})
</script>

<template>
  <button
    v-if="canReadAlerts"
    type="button"
    class="btn sm ghost alert-bell-btn"
    aria-label="运营告警"
    data-testid="ops-alerts-button"
    @click="openAlerts"
  >
    <span>告警</span>
    <span v-if="firingCount > 0" class="alert-badge-count tabular">{{ firingCount }}</span>
  </button>

  <DetailDrawer :open="alertsOpen" title="平台运营告警" width="480px" @close="alertsOpen = false">
    <div class="alerts-drawer-toolbar">
      <span class="muted">共 {{ alerts.length }} 条记录（触发中 {{ firingCount }}）</span>
      <button
        v-if="canEvaluateAlerts"
        type="button"
        class="btn ghost sm"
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
        <span class="alert-pill" :class="a.status" :title="a.status">
          {{ alertStatusLabel(a.status) }} · {{ a.status }}
        </span>
      </div>
      <div class="alert-item-detail">{{ a.detail }}</div>
      <div v-if="a.remediation" class="alert-item-rem">排查建议：{{ a.remediation }}</div>
      <div v-if="canWriteAlert && a.status !== 'resolved'" class="alert-item-actions">
        <button type="button" class="btn ghost sm" @click="doAlertAction(a.alert_id, 'acknowledge')">确认</button>
        <button type="button" class="btn ghost sm" @click="doAlertAction(a.alert_id, 'silence')">静默 1h</button>
        <button type="button" class="btn ghost sm" @click="doAlertAction(a.alert_id, 'resolve')">标记恢复</button>
      </div>
    </div>
  </DetailDrawer>
</template>

<style scoped>
.alert-bell-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.alert-badge-count {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: var(--radius-pill);
  background: var(--status-error);
  color: var(--text-inverse);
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
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  padding: 12px;
  margin-bottom: 10px;
  background: var(--bg-card);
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
  border-radius: var(--radius-pill);
  background: var(--status-neutral-soft);
  color: var(--status-neutral-text);
  white-space: nowrap;
}

.alert-pill.firing {
  background: var(--status-error-soft);
  color: var(--status-error-text);
}

.alert-pill.acknowledged {
  background: var(--status-warn-soft);
  color: var(--status-warn-text);
}

.alert-pill.resolved {
  background: var(--status-success-soft);
  color: var(--status-success-text);
}

.alert-item-detail,
.alert-item-rem {
  font-size: 12px;
  color: var(--text-secondary);
  margin-bottom: 4px;
  line-height: 1.45;
}

.alert-item-actions {
  display: flex;
  gap: 6px;
  margin-top: 8px;
  flex-wrap: wrap;
}
</style>
