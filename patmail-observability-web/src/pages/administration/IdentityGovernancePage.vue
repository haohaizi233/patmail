<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { usePermissions } from '../../composables/usePermissions'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import { useToast } from '../../composables/useToast'
import type { DepartmentTreeNode, IdentityIssuesResponse } from '../../models/identity'
import { applyIdentityResolution, fetchDepartmentTree, fetchIdentityIssues } from '../../services/identity-api'
import { CHART_COLORS } from '../../utils/chart-format'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'
import RefreshingBar from '../../components/common/RefreshingBar.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'
import IdentityIssueTables from '../../components/identity/IdentityIssueTables.vue'

type ResolutionAction =
  | 'bind_department'
  | 'review_department_observation'
  | 'register_department'
  | 'revert_revision'

const { token } = useSession()
const { hasPermission } = usePermissions()
const { reportTimezone } = useDashboardFilters()
const { begin } = useRequestCancellation()
const { emitRefresh, topicVersion } = useRefreshBus()
const toast = useToast()

const identityVer = topicVersion('identity')

const loading = ref(false)
const error = ref('')
const actionMsg = ref('')
const issues = ref<IdentityIssuesResponse | null>(null)
const deptNodes = ref<DepartmentTreeNode[]>([])

const resAction = ref<ResolutionAction>('bind_department')
const resTargetId = ref('')
const resInstallationId = ref('')
const resDecision = ref<'approve' | 'reject'>('approve')
const resDepartmentId = ref('')
const resDeptName = ref('')
const resParentId = ref('')
const resEffectiveFrom = ref('')
const resReason = ref('')
const previewResult = ref<Record<string, unknown> | null>(null)
const submitting = ref(false)

const totalPendingEvents = computed(() =>
  issues.value ? issues.value.attributionSummary.reduce((acc, s) => acc + Number(s.cnt || 0), 0) : 0,
)

function switchAction(next: ResolutionAction): void {
  resAction.value = next
  previewResult.value = null
  error.value = ''
  actionMsg.value = ''
}

function resetForm(): void {
  resTargetId.value = ''
  resInstallationId.value = ''
  resDecision.value = 'approve'
  resDepartmentId.value = ''
  resDeptName.value = ''
  resParentId.value = ''
  resEffectiveFrom.value = ''
  resReason.value = ''
  previewResult.value = null
  error.value = ''
}

function prefillFromObservation(obsRef: string, installationId: string): void {
  resAction.value = 'review_department_observation'
  resTargetId.value = obsRef
  resInstallationId.value = installationId
  resDecision.value = 'approve'
  resDepartmentId.value = ''
  resReason.value = ''
  previewResult.value = null
  window.scrollTo({ top: 0, behavior: 'smooth' })
}

function prefillFromConflict(accountId: string, departmentId: string | null, validFrom: string): void {
  resAction.value = 'bind_department'
  resTargetId.value = accountId
  resDepartmentId.value = departmentId || ''
  resEffectiveFrom.value = validFrom || ''
  resReason.value = ''
  previewResult.value = null
  window.scrollTo({ top: 0, behavior: 'smooth' })
}

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('identity-issues')
  loading.value = true
  error.value = ''
  try {
    const [res, tree] = await Promise.all([
      fetchIdentityIssues(token.value, 100, req.signal),
      fetchDepartmentTree(token.value, { includeDescendants: true }, req.signal).catch(() => null),
    ])
    if (!req.isCurrent()) return
    issues.value = res
    if (tree && Array.isArray(tree.nodes)) deptNodes.value = tree.nodes
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载归属质量数据失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

async function submitResolution(previewOnly: boolean): Promise<void> {
  if (!token.value || !resTargetId.value.trim() || !resReason.value.trim()) {
    error.value = '请填写目标 ID 和修订原因'
    return
  }
  submitting.value = true
  error.value = ''
  actionMsg.value = ''
  try {
    const body: Record<string, unknown> = {
      action: resAction.value,
      targetId: resTargetId.value.trim(),
      reason: resReason.value.trim(),
      previewOnly,
      ...(previewOnly ? {} : { idempotencyKey: `ui_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` }),
      ...(resDepartmentId.value.trim() ? { departmentId: resDepartmentId.value.trim() } : {}),
      ...(resDeptName.value.trim() ? { deptName: resDeptName.value.trim() } : {}),
      ...(resParentId.value.trim() ? { parentDepartmentId: resParentId.value.trim() } : {}),
      ...(resEffectiveFrom.value.trim() ? { effectiveFrom: resEffectiveFrom.value.trim() } : {}),
      ...(resAction.value === 'review_department_observation'
        ? {
            decision: resDecision.value,
            ...(resInstallationId.value.trim() ? { installationId: resInstallationId.value.trim() } : {}),
          }
        : {}),
    }
    const res = await applyIdentityResolution(token.value, body)
    if (previewOnly) {
      previewResult.value = res
    } else {
      previewResult.value = null
      actionMsg.value = `修订已提交（版本 ${String(res.revisionId || '')}），影响 ${String(res.affectedRows ?? 0)} 条。`
      toast.success(actionMsg.value)
      resReason.value = ''
      emitRefresh('identity')
      await load()
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '修订操作失败'
  } finally {
    submitting.value = false
  }
}

watch(identityVer, () => {
  void load()
})

onMounted(() => {
  void load()
})
</script>

<template>
  <div class="page-stack">
    <RefreshingBar :active="loading && Boolean(issues)" />

    <KpiGrid columns="auto">
      <MetricCard title="异常归属分组" :value="issues ? issues.attributionSummary.length : '—'" subtext="按账号/部门解析状态分组" :accent-color="CHART_COLORS.warn" :loading="loading && !issues" />
      <MetricCard title="待核验事件总数" :value="issues ? totalPendingEvents : '—'" subtext="需核对或补录归属的事件" :accent-color="CHART_COLORS.blue" :loading="loading && !issues" />
      <MetricCard title="同时间部门冲突" :value="issues ? issues.departmentConflicts.length : '—'" subtext="生效时间重叠的历史记录" :accent-color="CHART_COLORS.error" :loading="loading && !issues" />
      <MetricCard title="待处理部门观测" :value="issues ? issues.departmentObservationIssues.length : '—'" subtext="终端上报但未匹配的观测" :accent-color="CHART_COLORS.purple" :loading="loading && !issues" />
    </KpiGrid>

    <div v-if="error" class="alert-banner err" role="alert">{{ error }}</div>
    <div v-if="actionMsg" class="alert-banner ok" role="status">{{ actionMsg }}</div>

    <section v-if="hasPermission('identity:resolutions:write')" class="card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">身份 / 部门人工修订</h3>
          <span class="card-sub">严格遵循“先预览影响，再确认提交”，所有变更保留审计版本</span>
        </div>
        <div class="segmented" role="tablist" aria-label="修订操作类型">
          <button type="button" class="seg-btn" :class="{ active: resAction === 'bind_department' }" @click="switchAction('bind_department')">绑定账号当前部门</button>
          <button type="button" class="seg-btn" :class="{ active: resAction === 'review_department_observation' }" @click="switchAction('review_department_observation')">审核候选观测</button>
          <button type="button" class="seg-btn" :class="{ active: resAction === 'register_department' }" @click="switchAction('register_department')">注册/更新部门</button>
          <button type="button" class="seg-btn" :class="{ active: resAction === 'revert_revision' }" @click="switchAction('revert_revision')">撤回历史修订</button>
        </div>
      </div>

      <p v-if="resAction === 'bind_department'" class="muted" style="font-size: 12px; margin: 0 0 8px">
        仅调整账号当前及未来部门归属，不会自动确认待审核的候选部门观测证据。如需确认历史观测，请切换至「审核候选观测」。
      </p>

      <div class="res-form-grid">
        <label class="field-label">
          <span>{{
            resAction === 'revert_revision'
              ? '修订 ID *'
              : resAction === 'register_department'
                ? '部门 ID *'
                : resAction === 'review_department_observation'
                  ? '观测引用 (observationRef) *'
                  : '账号 ID *'
          }}</span>
          <input
            v-model="resTargetId"
            class="field-input"
            :list="resAction === 'register_department' ? 'identity-dept-list' : undefined"
            :placeholder="
              resAction === 'revert_revision'
                ? '输入要撤回的 revisionId'
                : resAction === 'register_department'
                  ? '如 dept_ip'
                  : resAction === 'review_department_observation'
                    ? '如 dobs_xxx'
                    : '如 acct_xxx'
            "
          />
        </label>

        <label v-if="resAction === 'review_department_observation'" class="field-label">
          <span>终端 ID（可选）</span>
          <input v-model="resInstallationId" class="field-input" placeholder="多设备同 ref 时必填" />
        </label>

        <label v-if="resAction === 'review_department_observation'" class="field-label">
          <span>审核结论</span>
          <select v-model="resDecision" class="field-select">
            <option value="approve">批准并绑定部门</option>
            <option value="reject">驳回（保持未归属）</option>
          </select>
        </label>

        <label v-if="resAction !== 'revert_revision' && !(resAction === 'review_department_observation' && resDecision === 'reject')" class="field-label">
          <span>业务部门 ID</span>
          <input v-model="resDepartmentId" class="field-input" list="identity-dept-list" placeholder="如 dept_ip_patent" />
        </label>

        <label v-if="resAction === 'register_department'" class="field-label">
          <span>部门名称</span>
          <input v-model="resDeptName" class="field-input" placeholder="如 涉外专利部" />
        </label>

        <label v-if="resAction === 'register_department'" class="field-label">
          <span>父部门 ID（可选）</span>
          <input v-model="resParentId" class="field-input" list="identity-dept-list" placeholder="如 dept_root" />
        </label>

        <label v-if="resAction === 'bind_department'" class="field-label">
          <span>生效时间 ISO（可选）</span>
          <input v-model="resEffectiveFrom" class="field-input" placeholder="2026-12-01T00:00:00Z" />
        </label>

        <label class="field-label res-reason-col">
          <span>修订原因 *</span>
          <input v-model="resReason" class="field-input" placeholder="请说明修订依据与工单/核对说明" />
        </label>
      </div>

      <datalist id="identity-dept-list">
        <option v-for="n in deptNodes" :key="n.departmentId" :value="n.departmentId">
          {{ n.name }}
        </option>
      </datalist>

      <div class="res-actions">
        <button type="button" class="btn" :disabled="submitting" @click="submitResolution(true)">
          {{ submitting ? '处理中...' : '预览影响' }}
        </button>
        <button type="button" class="btn primary" :disabled="submitting || !previewResult" @click="submitResolution(false)">
          确认提交
        </button>
        <button type="button" class="btn ghost" :disabled="submitting" @click="resetForm">重置</button>
        <button type="button" class="btn ghost" style="margin-left: auto" :disabled="loading" @click="load">
          刷新质量数据
        </button>
      </div>

      <div v-if="previewResult" class="preview-box">
        <div class="preview-head">
          <span class="badge info">影响预览（未写入）</span>
          <span class="muted">
            预计影响 <strong class="tabular">{{ String(previewResult.affectedRows ?? previewResult.estimatedRows ?? 0) }}</strong> 条记录
          </span>
        </div>
        <div class="preview-meta">
          <div v-if="previewResult.action"><span class="muted">操作类型：</span><code class="mono">{{ String(previewResult.action) }}</code></div>
          <div v-if="previewResult.targetId"><span class="muted">目标 ID：</span><code class="mono">{{ String(previewResult.targetId) }}</code></div>
          <div v-if="previewResult.departmentId"><span class="muted">业务部门：</span><code class="mono">{{ String(previewResult.departmentId) }}</code></div>
          <div v-if="previewResult.affectedEvents !== undefined"><span class="muted">影响事件/运行：</span><span class="tabular">{{ String(previewResult.affectedEvents) }} / {{ String(previewResult.affectedRuns ?? 0) }}</span></div>
          <div v-if="previewResult.affectedTimeRange"><span class="muted">影响时间段：</span><span class="mono">{{ String((previewResult.affectedTimeRange as Record<string, unknown>).earliestOccurredAt ?? '—') }} ~ {{ String((previewResult.affectedTimeRange as Record<string, unknown>).latestOccurredAt ?? '—') }}</span></div>
          <div v-if="previewResult.status"><span class="muted">校验状态：</span>{{ String(previewResult.status) }}</div>
        </div>
        <details class="preview-raw">
          <summary>查看原始预览响应</summary>
          <pre>{{ JSON.stringify(previewResult, null, 2) }}</pre>
        </details>
      </div>
    </section>

    <ErrorState v-if="error && !issues" :message="error" @retry="load" />
    <LoadingSkeleton v-else-if="loading && !issues" :rows="6" height="22px" />
    <IdentityIssueTables
      v-else-if="issues"
      :issues="issues"
      :timezone="reportTimezone"
      :can-write="hasPermission('identity:resolutions:write')"
      @prefill-conflict="prefillFromConflict"
      @prefill-observation="prefillFromObservation"
    />
  </div>
</template>

<style scoped>
.res-form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 12px;
}

.res-reason-col {
  grid-column: span 2;
}

@media (max-width: 900px) {
  .res-reason-col {
    grid-column: span 1;
  }
}

.res-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 14px;
  flex-wrap: wrap;
}

.preview-box {
  margin-top: 14px;
  padding: 12px 14px;
  border-radius: var(--radius-lg);
  border: 1px solid #c8d9fb;
  background: var(--data-blue-soft);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.preview-head {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
}

.preview-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  font-size: 12px;
  color: var(--text-primary);
}

.preview-raw {
  font-size: 12px;
  color: var(--text-secondary);
}

.preview-raw summary {
  cursor: pointer;
  user-select: none;
}

.preview-raw pre {
  margin: 8px 0 0;
  padding: 10px;
  border-radius: var(--radius-md);
  background: var(--bg-card);
  border: 1px solid var(--border-default);
  font-family: var(--font-mono);
  font-size: 11px;
  white-space: pre-wrap;
  overflow-x: auto;
}
</style>
