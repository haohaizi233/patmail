<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useConfirm } from '../composables/useConfirm'
import { usePermissions } from '../composables/usePermissions'
import { useRefreshBus } from '../composables/useRefreshBus'
import { useRequestCancellation } from '../composables/useRequestCancellation'
import { useRuntimeConfig } from '../composables/useRuntimeConfig'
import { useToast } from '../composables/useToast'
import {
  apiGet,
  apiPost,
  fetchWorkflowCatalog,
  type CatalogLoadStatus,
  type DiagnosticSessionItem,
  type PolicyRolloutItem,
  type PolicyVersionItem,
  type WorkflowCatalogEntry,
} from '../services/api'
import PolicyCollectionCard, { type PolicyCollectionDraft } from './policy/PolicyCollectionCard.vue'
import PolicyDiagnosticsCard from './policy/PolicyDiagnosticsCard.vue'
import PolicyHistoryCard from './policy/PolicyHistoryCard.vue'
import PolicyRolloutCard from './policy/PolicyRolloutCard.vue'
import PolicySyncCard, { type PolicySyncDraft } from './policy/PolicySyncCard.vue'
import PolicyWorkflowOverridesCard from './policy/PolicyWorkflowOverridesCard.vue'
import {
  buildPolicyDraftPayload,
  computePolicyChangeSummary,
  createDefaultCollectionDraft,
  createDefaultSyncDraft,
  hydratePolicyDraft,
  type OverrideMode,
} from './policy/policy-draft-mapper'

const props = defineProps<{ token: string }>()

const { canWritePolicy, canWriteDiagnostics } = usePermissions()
const { reportTimezone, loadRuntimeConfig } = useRuntimeConfig()
const { emitRefresh, topicVersion } = useRefreshBus()
const { begin } = useRequestCancellation()
const { confirm } = useConfirm()
const toast = useToast()

const policyRefreshVer = topicVersion('policy')

const versions = ref<PolicyVersionItem[]>([])
const rollout = ref<PolicyRolloutItem[]>([])
const diagnostics = ref<DiagnosticSessionItem[]>([])
const catalog = ref<WorkflowCatalogEntry[]>([])
const loading = ref(false)
const publishing = ref(false)
const statusMsg = ref('')
const errorMsg = ref('')
const baselineRevision = ref<number>(0)
const baselineSnapshot = ref<Record<string, unknown> | null>(null)
const catalogStatus = ref<CatalogLoadStatus>('idle')
const catalogErrorMsg = ref('')
const notes = ref('')
const workflowOverrides = ref<Record<string, OverrideMode>>({})

const collectionDraft = ref<PolicyCollectionDraft>(createDefaultCollectionDraft())

const syncDraft = ref<PolicySyncDraft>(createDefaultSyncDraft(reportTimezone.value))

function hydrateDraftFromPolicy(published: PolicyVersionItem | undefined): void {
  const hydrated = hydratePolicyDraft(published, reportTimezone.value)
  if (!hydrated) {
    baselineRevision.value = 0
    baselineSnapshot.value = null
    return
  }
  workflowOverrides.value = hydrated.workflowOverrides
  collectionDraft.value = hydrated.collectionDraft
  syncDraft.value = hydrated.syncDraft
  notes.value = ''
  baselineRevision.value = hydrated.baselineRevision
  baselineSnapshot.value = hydrated.baselineSnapshot
}

const uniqueCatalog = computed(() => {
  const seen = new Map<string, WorkflowCatalogEntry>()
  for (const item of catalog.value) {
    if (!seen.has(item.workflow_id)) seen.set(item.workflow_id, item)
  }
  return [...seen.values()]
})

const changeSummary = computed(() =>
  computePolicyChangeSummary(baselineSnapshot.value, collectionDraft.value, syncDraft.value, workflowOverrides.value),
)

function setWorkflowOverride(workflowId: string, mode: OverrideMode): void {
  const next = { ...workflowOverrides.value }
  if (mode === 'inherit') delete next[workflowId]
  else next[workflowId] = mode
  workflowOverrides.value = next
}

async function loadAll(preserveDraft = false): Promise<void> {
  const req = begin('policy-all')
  loading.value = true
  errorMsg.value = ''
  catalogStatus.value = 'loading'
  catalogErrorMsg.value = ''
  try {
    const [polRes, rollRes, diagRes, catRes] = await Promise.all([
      apiGet<{ versions: PolicyVersionItem[] }>('/api/v1/policies', props.token, req.signal),
      apiGet<{ items: PolicyRolloutItem[] }>('/api/v1/policies/rollout', props.token, req.signal),
      apiGet<{ items: DiagnosticSessionItem[] }>('/api/v1/diagnostics/sessions', props.token, req.signal),
      fetchWorkflowCatalog(props.token, { force: true, signal: req.signal }),
    ])
    if (!req.isCurrent()) return
    versions.value = polRes.versions ?? []
    rollout.value = rollRes.items ?? []
    diagnostics.value = diagRes.items ?? []
    catalogStatus.value = catRes.status
    if (catRes.status === 'loaded' || catRes.status === 'empty') {
      catalog.value = catRes.items
    } else {
      catalogErrorMsg.value = catRes.error || (catRes.status === 'forbidden' ? '无目录查看权限 (403)' : '目录加载失败')
    }
    if (!preserveDraft) {
      hydrateDraftFromPolicy(versions.value.find(v => v.status === 'published'))
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (!req.isCurrent()) return
    errorMsg.value = err instanceof Error ? err.message : '加载策略中心失败'
    catalogStatus.value = 'error'
    catalogErrorMsg.value = errorMsg.value
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

async function saveAndPublish(): Promise<void> {
  if (!canWritePolicy.value || publishing.value) return
  publishing.value = true
  statusMsg.value = ''
  errorMsg.value = ''
  try {
    const latestRes = await apiGet<{ versions: PolicyVersionItem[] }>('/api/v1/policies', props.token)
    const latestPublished = (latestRes.versions ?? []).find(v => v.status === 'published')
    if (latestPublished && latestPublished.revision !== baselineRevision.value) {
      errorMsg.value = `检测到策略版本冲突：编辑基线为 v${baselineRevision.value}，当前已发布 v${latestPublished.revision}，请先刷新合并。`
      return
    }

    const created = await apiPost<{ revision: number }>(
      '/api/v1/policies/draft',
      buildPolicyDraftPayload(collectionDraft.value, syncDraft.value, workflowOverrides.value, notes.value),
      props.token,
    )
    await apiPost('/api/v1/policies/enterprise-default/publish', { revision: created.revision }, props.token)
    statusMsg.value = `已发布企业策略 v${created.revision}`
    toast.success(`已发布企业策略 v${created.revision}`)
    await loadAll(false)
    void loadRuntimeConfig(props.token, { force: true, silent: true })
    emitRefresh('policy')
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '发布策略失败'
    toast.error(errorMsg.value)
  } finally {
    publishing.value = false
  }
}

async function rollbackTo(targetRevision: number): Promise<void> {
  const ok = await confirm({
    title: '确认回滚企业策略',
    message: `确定要将当前策略回滚到 v${targetRevision} 吗？系统会基于该历史版本生成一个全新的已发布版本。`,
    confirmText: '确认回滚',
    variant: 'danger',
  })
  if (!ok) return
  statusMsg.value = ''
  errorMsg.value = ''
  try {
    const res = await apiPost<{ revision: number }>(
      '/api/v1/policies/enterprise-default/rollback',
      { targetRevision },
      props.token,
    )
    statusMsg.value = `已回滚至 v${targetRevision}（生成新版本 v${res.revision}）`
    toast.success(statusMsg.value)
    await loadAll(false)
    void loadRuntimeConfig(props.token, { force: true, silent: true })
    emitRefresh('policy')
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '回滚失败'
  }
}

async function startDiagnostic(payload: { installationId: string; workflowId: string; durationMinutes: number }): Promise<void> {
  statusMsg.value = ''
  errorMsg.value = ''
  try {
    await apiPost('/api/v1/diagnostics/sessions', payload, props.token)
    statusMsg.value = '已创建限时诊断会话（等待终端拉取并确认应用）'
    toast.success(statusMsg.value)
    await loadAll(true)
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '创建诊断失败'
  }
}

async function revokeDiagnostic(sessionId: string): Promise<void> {
  const ok = await confirm({
    title: '撤销限时诊断会话',
    message: `确定立即撤销诊断会话 ${sessionId} 吗？`,
    confirmText: '确认撤销',
    variant: 'danger',
  })
  if (!ok) return
  try {
    await apiPost(`/api/v1/diagnostics/sessions/${sessionId}/revoke`, {}, props.token)
    statusMsg.value = `已撤销诊断会话 ${sessionId}`
    toast.success(statusMsg.value)
    await loadAll(true)
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '撤销失败'
  }
}

watch(policyRefreshVer, () => {
  void loadAll(false)
})

onMounted(() => {
  void loadAll(false)
})
</script>

<template>
  <section class="page-stack">
    <header class="card pc-header">
      <div class="pc-header-left">
        <h2 class="section-title">遥测策略中心</h2>
        <span class="badge brand tabular">当前编辑基线 v{{ baselineRevision }}</span>
        <span v-if="!canWritePolicy" class="badge neutral">只读权限</span>
      </div>
      <button type="button" class="btn sm" :disabled="loading" @click="loadAll(false)">
        {{ loading ? '同步中…' : '刷新并同步基线' }}
      </button>
    </header>

    <div v-if="statusMsg" class="alert-banner ok" role="status">{{ statusMsg }}</div>
    <div v-if="errorMsg" class="alert-banner err" role="alert">{{ errorMsg }}</div>

    <div class="grid-12">
      <div class="col-span-6">
        <PolicyCollectionCard v-model="collectionDraft" :readonly="!canWritePolicy" />
      </div>
      <div class="col-span-6">
        <PolicySyncCard v-model="syncDraft" :readonly="!canWritePolicy" />
      </div>
    </div>

    <PolicyWorkflowOverridesCard
      :catalog="uniqueCatalog"
      :catalog-status="catalogStatus"
      :catalog-error-msg="catalogErrorMsg"
      :overrides="workflowOverrides"
      :readonly="!canWritePolicy"
      @set-override="setWorkflowOverride"
      @clear-all-overrides="workflowOverrides = {}"
      @retry-catalog="loadAll(true)"
    />

    <div v-if="canWritePolicy" class="card pc-publish-card">
      <div v-if="changeSummary.length" class="pc-diff-box">
        <span class="pc-diff-label">待发布变更预览</span>
        <div class="pc-diff-pills">
          <span v-for="(diff, idx) in changeSummary" :key="idx" class="badge info">{{ diff }}</span>
        </div>
      </div>
      <div class="pc-publish-bar">
        <input v-model="notes" type="text" placeholder="发布说明（可选）" class="field-input pc-publish-input" />
        <button type="button" class="btn primary" :disabled="publishing" @click="saveAndPublish">
          {{ publishing ? '发布中…' : '保存并发布新策略' }}
        </button>
      </div>
    </div>

    <PolicyDiagnosticsCard
      :catalog="uniqueCatalog"
      :rollout="rollout"
      :diagnostics="diagnostics"
      :timezone="syncDraft.timezone || reportTimezone"
      :can-write="canWriteDiagnostics"
      @start="startDiagnostic"
      @revoke="revokeDiagnostic"
    />

    <PolicyRolloutCard :rollout="rollout" :timezone="syncDraft.timezone || reportTimezone" />

    <PolicyHistoryCard
      :versions="versions"
      :timezone="syncDraft.timezone || reportTimezone"
      :can-write="canWritePolicy"
      @rollback="rollbackTo"
    />
  </section>
</template>

<style scoped>
.pc-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 14px 18px;
}

.pc-header-left {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.pc-publish-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  background: var(--bg-subtle);
}

.pc-diff-box {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--data-blue-soft);
  border: 1px solid #c8d9fb;
  font-size: 12px;
}

.pc-diff-label {
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
}

.pc-diff-pills {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.pc-publish-bar {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}

.pc-publish-input {
  flex: 1;
  min-width: 220px;
}
</style>
