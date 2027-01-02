<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import DetailDrawer from '../../components/common/DetailDrawer.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import Pagination from '../../components/common/Pagination.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import { usePermissions } from '../../composables/usePermissions'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import { useToast } from '../../composables/useToast'
import {
  assertSafeSubmissionPayload,
  diffSubmissionRevisions,
  disableOceanGateEmergency,
  fetchOceanAudit,
  fetchOceanAuthorizations,
  fetchOceanCapabilities,
  fetchOceanSubmissionDetail,
  fetchOceanSubmissionHistory,
  fetchOceanSubmissions,
  issueOceanSyntheticAuthorization,
  postOceanSubmissionAction,
  revokeOceanAuthorization,
  type OceanAuditItem,
  type OceanAuthorizationItem,
  type OceanCapabilities,
  type OceanSubmissionHistoryVersion,
  type OceanSubmissionItem,
} from '../../services/ocean-approvals-api'

const { token, session } = useSession()
const { hasOceanPermission } = usePermissions()
const { begin, cancel } = useRequestCancellation()
const toast = useToast()

const activeTab = ref<'submissions' | 'authorizations' | 'audit'>('submissions')
const capabilities = ref<OceanCapabilities | null>(null)
const error = ref('')
const loading = ref(false)

// Submissions tab
const statusFilter = ref('')
const deptFilter = ref('')
const pageSize = 20
const subOffset = ref(0)
const subTotal = ref(0)
const submissions = ref<OceanSubmissionItem[]>([])

// Detail drawer
const drawerOpen = ref(false)
const activeDetail = ref<OceanSubmissionItem | null>(null)
const historyVersions = ref<OceanSubmissionHistoryVersion[]>([])
const decisionReason = ref('VERIFIED_LOW_RISK_PURE_PILOT')
const decisionNote = ref('')
const actionBusy = ref(false)

// Authorizations tab (isolated test synthetic grants — NEVER production execution)
const authorizations = ref<OceanAuthorizationItem[]>([])
const issueSubjectActorId = ref('')
const issueInstallationId = ref('')
const issueTtlSeconds = ref(60)
const issuedOnceToken = ref<string | null>(null)

// Audit tab
const auditTargetFilter = ref('')
const auditEventFilter = ref('')
const auditOffset = ref(0)
const auditTotal = ref(0)
const auditItems = ref<OceanAuditItem[]>([])

const canApprove = computed(() => hasOceanPermission('ocean_release:approve'))
const canReject = computed(() => hasOceanPermission('ocean_release:reject'))
const canRevokeSub = computed(() => hasOceanPermission('ocean_release:revoke'))
const canIssueAuth = computed(() => hasOceanPermission('ocean_authorization:issue'))
const canRevokeAuth = computed(() => hasOceanPermission('ocean_authorization:revoke'))
const canReadAudit = computed(() => hasOceanPermission('ocean_audit:read'))
const canManageGate = computed(() => hasOceanPermission('ocean_control:manage'))

const isSelfSubmission = computed(
  () => Boolean(activeDetail.value && session.value && activeDetail.value.submitterActorId === session.value.userId),
)

const versionDiffSummary = computed(() => {
  if (historyVersions.value.length < 2) return ['initial_revision']
  const [curr, prev] = historyVersions.value
  return diffSubmissionRevisions(prev ?? null, curr).changedFields
})

function statusLabel(status: string): string {
  return status
}
void statusLabel

async function loadOverview(): Promise<void> {
  if (!token.value) return
  const capReq = begin('caps')
  try {
    const caps = await fetchOceanCapabilities(token.value, capReq.signal)
    if (!capReq.isCurrent()) return
    capabilities.value = caps
  } catch (err) {
    if (!capReq.isCurrent()) return
    error.value = err instanceof Error ? err.message : '加载控制面能力失败'
  }
}

async function loadSubmissions(): Promise<void> {
  if (!token.value) return
  const req = begin('subs')
  loading.value = true
  error.value = ''
  try {
    const page = Math.floor(subOffset.value / pageSize) + 1
    const res = await fetchOceanSubmissions(
      token.value,
      {
        status: statusFilter.value || undefined,
        departmentId: deptFilter.value.trim() || undefined,
        page,
        pageSize,
      },
      req.signal,
    )
    if (!req.isCurrent()) return
    for (const item of res.items) assertSafeSubmissionPayload(item)
    submissions.value = res.items
    subTotal.value = res.total
  } catch (err) {
    if (!req.isCurrent()) return
    error.value = err instanceof Error ? err.message : '加载审批列表失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

async function openDetail(sub: OceanSubmissionItem): Promise<void> {
  if (!token.value) return
  drawerOpen.value = true
  issuedOnceToken.value = null
  decisionNote.value = ''
  const req = begin('detail')
  try {
    const [detail, hist] = await Promise.all([
      fetchOceanSubmissionDetail(token.value, sub.submissionId, req.signal),
      fetchOceanSubmissionHistory(token.value, sub.submissionId, req.signal),
    ])
    if (!req.isCurrent()) return
    assertSafeSubmissionPayload(detail)
    activeDetail.value = detail
    historyVersions.value = hist.versions
  } catch (err) {
    if (!req.isCurrent()) return
    toast.error(err instanceof Error ? err.message : '读取申请详情失败')
  }
}

async function submitAction(action: 'review' | 'approve' | 'reject' | 'withdraw' | 'revoke'): Promise<void> {
  if (!token.value || !activeDetail.value || actionBusy.value) return
  actionBusy.value = true
  try {
    await postOceanSubmissionAction(token.value, activeDetail.value.submissionId, action, {
      idempotencyKey: `web_${action}_${activeDetail.value.submissionId}_${Date.now()}`,
      expectedRevision: activeDetail.value.revision,
      reasonCode: decisionReason.value,
      note: decisionNote.value.trim() || undefined,
    })
    toast.success(`操作 ${action} 已提交（productionExecution 仍硬禁用）`)
    decisionNote.value = ''
    await openDetail(activeDetail.value)
    await loadSubmissions()
  } catch (err) {
    toast.error(err instanceof Error ? err.message : '操作失败，请刷新确认最新状态')
    await openDetail(activeDetail.value)
  } finally {
    actionBusy.value = false
  }
}

async function loadAuthorizations(): Promise<void> {
  if (!token.value) return
  const req = begin('auths')
  loading.value = true
  error.value = ''
  try {
    const res = await fetchOceanAuthorizations(token.value, req.signal)
    if (!req.isCurrent()) return
    authorizations.value = res.items
  } catch (err) {
    if (!req.isCurrent()) return
    error.value = err instanceof Error ? err.message : '加载合成授权列表失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

async function onIssueSyntheticGrant(): Promise<void> {
  if (!token.value || !activeDetail.value || actionBusy.value) return
  actionBusy.value = true
  issuedOnceToken.value = null
  try {
    const res = await issueOceanSyntheticAuthorization(token.value, activeDetail.value.submissionId, {
      idempotencyKey: `web_iss_${activeDetail.value.submissionId}_${Date.now()}`,
      expectedRevision: activeDetail.value.revision,
      subjectActorId: issueSubjectActorId.value.trim(),
      installationId: issueInstallationId.value.trim(),
      ttlSeconds: Math.max(1, Math.min(120, Number(issueTtlSeconds.value) || 60)),
    })
    if (res.tokenAvailable && res.token) {
      issuedOnceToken.value = res.token
    }
    toast.success(`已签发一次性合成授权 ${res.authorization.grantId}（仅验证，不可生产执行）`)
    await loadAuthorizations()
  } catch (err) {
    toast.error(err instanceof Error ? err.message : '签发失败')
  } finally {
    actionBusy.value = false
  }
}

async function onRevokeAuth(grantId: string): Promise<void> {
  if (!token.value) return
  try {
    await revokeOceanAuthorization(token.value, grantId)
    toast.success(`已撤销授权 ${grantId}`)
    await loadAuthorizations()
  } catch (err) {
    toast.error(err instanceof Error ? err.message : '撤销授权失败')
  }
}

async function onEmergencyDisable(): Promise<void> {
  if (!token.value) return
  try {
    const res = await disableOceanGateEmergency(token.value, 'web_emergency_kill_switch')
    toast.warning(`已触发紧急停用（gateEpoch=${res.gateEpoch}），所有未兑换授权立即失效`)
    await loadOverview()
    await loadAuthorizations()
  } catch (err) {
    toast.error(err instanceof Error ? err.message : '停用失败')
  }
}

async function loadAudit(): Promise<void> {
  if (!token.value || !canReadAudit.value) return
  const req = begin('audit')
  loading.value = true
  error.value = ''
  try {
    const page = Math.floor(auditOffset.value / pageSize) + 1
    const res = await fetchOceanAudit(
      token.value,
      {
        targetId: auditTargetFilter.value.trim() || undefined,
        eventType: auditEventFilter.value.trim() || undefined,
        page,
        pageSize,
      },
      req.signal,
    )
    if (!req.isCurrent()) return
    auditItems.value = res.items
    auditTotal.value = res.total
  } catch (err) {
    if (!req.isCurrent()) return
    error.value = err instanceof Error ? err.message : '加载审计日志失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

watch(activeTab, tab => {
  cancel()
  if (tab === 'submissions') void loadSubmissions()
  else if (tab === 'authorizations') void loadAuthorizations()
  else if (tab === 'audit') void loadAudit()
})

onMounted(() => {
  void loadOverview()
  void loadSubmissions()
})
</script>

<template>
  <div class="oa-page" data-testid="ocean-approvals-page">
    <div class="oa-banner" role="status">
      <strong>Phase 15.0 授权控制面 · 生产执行硬禁用（executionAllowed: false）</strong>
      <span v-if="capabilities">
        gateEpoch: {{ capabilities.gateEpoch }} · policyRev: {{ capabilities.policyRevision }} ·
        syntheticAuth: {{ capabilities.syntheticAuthEnabled ? 'ON (隔离测试)' : 'OFF' }}
      </span>
    </div>

    <div class="oa-tabs" role="tablist">
      <button
        type="button"
        class="btn sm"
        :class="{ primary: activeTab === 'submissions' }"
        data-testid="ocean-tab-submissions"
        @click="activeTab = 'submissions'"
      >待审阅列表</button>
      <button
        type="button"
        class="btn sm"
        :class="{ primary: activeTab === 'authorizations' }"
        data-testid="ocean-tab-authorizations"
        @click="activeTab = 'authorizations'"
      >合成授权管理</button>
      <button
        v-if="canReadAudit"
        type="button"
        class="btn sm"
        :class="{ primary: activeTab === 'audit' }"
        data-testid="ocean-tab-audit"
        @click="activeTab = 'audit'"
      >审计日志</button>
      <button
        v-if="canManageGate"
        type="button"
        class="btn sm oa-danger-btn"
        data-testid="ocean-kill-switch-btn"
        @click="onEmergencyDisable"
      >紧急停用（Kill Switch）</button>
    </div>

    <ErrorState v-if="error" :message="error" @retry="activeTab === 'submissions' ? loadSubmissions() : activeTab === 'authorizations' ? loadAuthorizations() : loadAudit()" />

    <!-- Submissions Tab -->
    <section v-else-if="activeTab === 'submissions'" class="oa-section">
      <div class="oa-filters">
        <select v-model="statusFilter" class="input sm" @change="subOffset = 0; loadSubmissions()">
          <option value="">全部状态</option>
          <option value="SUBMITTED">SUBMITTED</option>
          <option value="IN_REVIEW">IN_REVIEW</option>
          <option value="APPROVED">APPROVED</option>
          <option value="REJECTED">REJECTED</option>
          <option value="WITHDRAWN">WITHDRAWN</option>
        </select>
        <input v-model="deptFilter" class="input sm" placeholder="部门过滤" @keyup.enter="subOffset = 0; loadSubmissions()" />
        <button type="button" class="btn sm" @click="loadSubmissions">刷新</button>
      </div>

      <EmptyState v-if="!loading && submissions.length === 0" title="暂无审批申请" description="当前作用域下没有企业发布审批记录。" />
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>申请 ID</th>
              <th>制品 / 修订</th>
              <th>部门</th>
              <th>证据级</th>
              <th>风险</th>
              <th>审批状态</th>
              <th>有效性</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="sub in submissions" :key="sub.submissionId" :data-testid="`ocean-submission-row-${sub.submissionId}`">
              <td class="mono">{{ sub.submissionId }}</td>
              <td class="mono">{{ sub.artifactId }} · r{{ sub.revision }}</td>
              <td>{{ sub.departmentId }}</td>
              <td>{{ sub.evidenceTier }}</td>
              <td>{{ sub.riskLevel }}</td>
              <td><StatusBadge :status="sub.status" :label="sub.status" /></td>
              <td><StatusBadge :status="sub.validityStatus" :label="sub.validityStatus" /></td>
              <td><button type="button" class="btn sm" @click="openDetail(sub)">详情</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <Pagination :total="subTotal" :limit="pageSize" :offset="subOffset" @change="o => { subOffset = o; loadSubmissions() }" />
    </section>

    <!-- Authorizations Tab -->
    <section v-else-if="activeTab === 'authorizations'" class="oa-section">
      <EmptyState v-if="!loading && authorizations.length === 0" title="暂无合成授权" description="审批通过不会自动签发；仅在受控测试模式下显式签发一次性合成授权。" />
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>授权 ID</th>
              <th>申请 ID</th>
              <th>主体 / 安装</th>
              <th>gateEpoch</th>
              <th>状态</th>
              <th>过期时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="auth in authorizations" :key="auth.grantId">
              <td class="mono">{{ auth.grantId }}</td>
              <td class="mono">{{ auth.submissionId }}</td>
              <td class="mono">{{ auth.subjectActorId }} / {{ auth.installationId }}</td>
              <td>{{ auth.gateEpoch }}</td>
              <td><StatusBadge :status="auth.state" :label="auth.state" /></td>
              <td class="mono">{{ auth.expiresAt }}</td>
              <td>
                <button
                  v-if="canRevokeAuth && auth.state === 'ISSUED'"
                  type="button"
                  class="btn sm"
                  @click="onRevokeAuth(auth.grantId)"
                >撤销</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- Audit Tab -->
    <section v-else-if="activeTab === 'audit'" class="oa-section">
      <div class="oa-filters">
        <input v-model="auditTargetFilter" class="input sm" placeholder="目标 ID 过滤" @keyup.enter="auditOffset = 0; loadAudit()" />
        <input v-model="auditEventFilter" class="input sm" placeholder="事件类型过滤" @keyup.enter="auditOffset = 0; loadAudit()" />
        <button type="button" class="btn sm" @click="loadAudit">查询</button>
      </div>
      <EmptyState v-if="!loading && auditItems.length === 0" title="暂无审计记录" />
      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>时间 (UTC)</th>
              <th>事件</th>
              <th>操作者</th>
              <th>目标</th>
              <th>状态</th>
              <th>原因码</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="ev in auditItems" :key="ev.eventId">
              <td class="mono">{{ ev.createdAt }}</td>
              <td class="mono">{{ ev.eventType }}</td>
              <td class="mono">{{ ev.actorId }}</td>
              <td class="mono">{{ ev.targetId }}</td>
              <td>{{ ev.status }}</td>
              <td>{{ ev.reasonCode }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <Pagination :total="auditTotal" :limit="pageSize" :offset="auditOffset" @change="o => { auditOffset = o; loadAudit() }" />
    </section>

    <!-- Detail Drawer -->
    <DetailDrawer
      :open="drawerOpen"
      :title="activeDetail ? `申请 ${activeDetail.submissionId} (r${activeDetail.revision})` : '审批详情'"
      subtitle="只读审核与授权管理 · 生产执行硬禁用（executionAllowed: false）"
      width="720px"
      @close="drawerOpen = false; issuedOnceToken = null"
    >
      <div v-if="activeDetail" class="oa-drawer-body">
        <div class="oa-meta">
          <span>状态：<StatusBadge :status="activeDetail.status" :label="activeDetail.status" /></span>
          <span>有效性：<StatusBadge :status="activeDetail.validityStatus" :label="activeDetail.validityStatus" /></span>
          <span>证据级：{{ activeDetail.evidenceTier }}</span>
          <span>风险：{{ activeDetail.riskLevel }}</span>
          <span>版本变更字段：{{ versionDiffSummary.join(', ') }}</span>
          <span class="mono">artifactDigest: {{ activeDetail.artifactDigest }}</span>
        </div>

        <p v-if="activeDetail.blockingCodes.length" class="oa-warn">
          阻断原因：{{ activeDetail.blockingCodes.join('、') }}
        </p>
        <p v-if="isSelfSubmission" class="oa-warn">
          职责分离（SoD）：不能审批或签发自己提交的申请。
        </p>

        <div v-if="['SUBMITTED', 'IN_REVIEW'].includes(activeDetail.status) && !isSelfSubmission && (canApprove || canReject)" class="oa-action-box">
          <h4>审批决定</h4>
          <div class="oa-filters">
            <select v-model="decisionReason" class="input sm">
              <option value="VERIFIED_LOW_RISK_PURE_PILOT">VERIFIED_LOW_RISK_PURE_PILOT</option>
              <option value="ARTIFACT_UNVERIFIED">ARTIFACT_UNVERIFIED</option>
              <option value="CAPABILITY_NOT_ALLOWED">CAPABILITY_NOT_ALLOWED</option>
              <option value="POLICY_MISMATCH">POLICY_MISMATCH</option>
              <option value="EVIDENCE_INSUFFICIENT">EVIDENCE_INSUFFICIENT</option>
              <option value="SECURITY_RISK_REJECTED">SECURITY_RISK_REJECTED</option>
            </select>
            <input v-model="decisionNote" class="input sm" maxlength="120" placeholder="可选脱敏附注（勿填隐私）" />
          </div>
          <div class="oa-filters">
            <button v-if="canApprove && activeDetail.status === 'SUBMITTED'" type="button" class="btn sm" :disabled="actionBusy" @click="submitAction('review')">开始审阅</button>
            <button v-if="canApprove" type="button" class="btn sm primary" :disabled="actionBusy || activeDetail.evidenceTier !== 'server_verified_artifact'" data-testid="ocean-approve-btn" @click="submitAction('approve')">批准（未授权执行）</button>
            <button v-if="canReject" type="button" class="btn sm oa-danger-btn" :disabled="actionBusy" data-testid="ocean-reject-btn" @click="submitAction('reject')">拒绝</button>
          </div>
        </div>

        <div v-if="canRevokeSub && activeDetail.validityStatus !== 'REVOKED'" class="oa-filters">
          <button type="button" class="btn sm oa-danger-btn" :disabled="actionBusy" @click="submitAction('revoke')">撤销申请与关联授权</button>
        </div>

        <div
          v-if="canIssueAuth && capabilities?.syntheticAuthEnabled && activeDetail.status === 'APPROVED' && activeDetail.validityStatus === 'CURRENT' && !isSelfSubmission"
          class="oa-action-box"
        >
          <h4>签发一次性合成授权（隔离测试 · 无生产执行）</h4>
          <div class="oa-filters">
            <input v-model="issueSubjectActorId" class="input sm" placeholder="主体 Actor ID" />
            <input v-model="issueInstallationId" class="input sm" placeholder="安装实例 ID" />
            <input v-model.number="issueTtlSeconds" type="number" min="1" max="120" class="input sm" style="width:90px" />
            <button type="button" class="btn sm primary" :disabled="actionBusy || !issueSubjectActorId.trim() || !issueInstallationId.trim()" @click="onIssueSyntheticGrant">签发（仅合成）</button>
          </div>
          <p v-if="issuedOnceToken" class="oa-warn">
            凭据仅展示一次，关闭抽屉即清除，绝不写入本地存储。
          </p>
        </div>

        <div class="oa-history">
          <h4>审批决定时间线</h4>
          <div v-if="!activeDetail.decisions?.length" class="muted">暂无决定记录</div>
          <div v-for="dec in activeDetail.decisions" :key="dec.approvalId" class="oa-dec-row">
            <StatusBadge :status="dec.decision" :label="dec.decision" />
            <span class="mono">{{ dec.reviewerActorId }}</span>
            <span>{{ dec.reasonCode }}</span>
            <span class="mono">{{ dec.decidedAt }}</span>
          </div>
        </div>
      </div>
    </DetailDrawer>
  </div>
</template>

<style scoped>
.oa-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.oa-banner {
  padding: 10px 14px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  border: 1px solid var(--border-default);
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 13px;
}
.oa-tabs, .oa-filters {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.oa-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.oa-danger-btn {
  border-color: var(--status-error-border);
  color: var(--status-error-text);
}
.oa-drawer-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.oa-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  font-size: 12px;
  word-break: break-all;
}
.oa-action-box {
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.oa-action-box h4, .oa-history h4 {
  margin: 0;
  font-size: 13px;
}
.oa-warn {
  margin: 0;
  padding: 8px;
  border-radius: var(--radius-sm);
  background: var(--status-warn-soft);
  color: var(--status-warn-text);
  font-size: 12px;
}
.oa-dec-row {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
  font-size: 12px;
  padding: 4px 0;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
}
</style>
