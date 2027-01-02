<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import type { ArtifactValidationResult } from '../../../workflow/enterprise-control/artifact'
import type {
  EnterpriseAuthorizationReceipt,
  EnterpriseSubmissionSummary,
} from '../../../workflow/enterprise-control/contracts'
import type { ReleaseHead } from '../../../workflow/releases/contracts'

const props = defineProps<{
  open: boolean
  syntheticAuthEnabled: boolean
  releaseHead: ReleaseHead | null
  artifactPreview: ArtifactValidationResult | null
  submissions: readonly EnterpriseSubmissionSummary[]
  lastReceipt: EnterpriseAuthorizationReceipt | null
  defaultDepartmentId: string
  loading: boolean
  submitting: boolean
  redeeming: boolean
  errorMessage: string
  statusMessage: string
}>()

const emit = defineEmits<{
  close: []
  refresh: []
  submit: [payload: { departmentId: string }]
  withdraw: [payload: { submissionId: string; expectedRevision: number }]
  redeem: [payload: { token: string; installationId: string }]
}>()

const departmentId = ref(props.defaultDepartmentId || 'dept-ip')
const submitConfirmed = ref(false)
const redeemConfirmed = ref(false)
const syntheticTokenInput = ref('')
const installationIdInput = ref('')

function handleWindowKeydown(ev: KeyboardEvent): void {
  if (ev.key === 'Escape' && props.open) {
    ev.preventDefault()
    emit('close')
  }
}

watch(
  () => props.open,
  isOpen => {
    if (!isOpen) {
      submitConfirmed.value = false
      redeemConfirmed.value = false
      syntheticTokenInput.value = ''
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', handleWindowKeydown)
      }
    } else {
      departmentId.value = props.defaultDepartmentId || 'dept-ip'
      if (typeof window !== 'undefined') {
        window.addEventListener('keydown', handleWindowKeydown)
      }
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleWindowKeydown)
  }
})

function onSubmit(): void {
  if (!submitConfirmed.value) return
  emit('submit', { departmentId: departmentId.value.trim() })
}

function onRedeem(): void {
  if (!redeemConfirmed.value || !syntheticTokenInput.value.trim()) return
  const tok = syntheticTokenInput.value.trim()
  const inst = installationIdInput.value.trim()
  syntheticTokenInput.value = ''
  redeemConfirmed.value = false
  emit('redeem', { token: tok, installationId: inst })
}
</script>

<template>
  <div
    v-if="open"
    class="wea-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label="企业发布审批与合成授权控制面"
    data-testid="enterprise-approval-drawer"
    @keydown.esc="emit('close')"
  >
    <div class="wea-drawer">
      <header class="wea-header">
        <div>
          <h2 class="wea-title">企业发布审批（Phase 15.0 控制面）</h2>
          <p class="wea-subtitle">
            本地候选：资格审核通过 · 未授权执行 ｜ 生产执行硬禁用（executionAllowed: false）
          </p>
        </div>
        <div class="wea-head-actions">
          <button type="button" class="workflow-button" :disabled="loading" @click="emit('refresh')">刷新状态</button>
          <button type="button" class="workflow-button" data-testid="enterprise-drawer-close-btn" @click="emit('close')">关闭</button>
        </div>
      </header>

      <p v-if="errorMessage" class="workflow-alarm" role="alert" data-testid="enterprise-error-banner">{{ errorMessage }}</p>
      <p v-if="statusMessage" class="wea-status-ok" role="status" data-testid="enterprise-status-banner">{{ statusMessage }}</p>

      <section v-if="releaseHead" class="wea-card">
        <h3>1. 发起组织审批预览（显式提交）</h3>
        <div class="wea-grid">
          <span>本地 RC：{{ releaseHead.releaseId }} (v{{ releaseHead.headCandidateVersion }} / r{{ releaseHead.revision }})</span>
          <span>源设计：{{ releaseHead.designId }} v{{ releaseHead.designVersion }}</span>
          <span>本地状态：资格审核通过 · 未授权执行</span>
          <span v-if="artifactPreview?.ok">制品摘要：{{ artifactPreview.artifactDigest.slice(0, 28) }}…</span>
          <span v-else class="wea-warn">制品结构无法自动验证：{{ artifactPreview?.reason ?? '缺少设计快照' }}</span>
        </div>
        <p class="wea-allowlist">
          <strong>仅提交白名单</strong>：releaseId、candidateVersion/revision、designId/digest、frozenPlanDigest、evidenceDigest、artifactId/digest、部门标识。<br>
          <strong>禁止上传</strong>：客户名、Excel/CSV 正文、EASY token/Cookie、自由文本备注、原始设计业务值。
        </p>
        <label class="wea-field">
          目标部门 ID：
          <input v-model="departmentId" type="text" maxlength="64" data-testid="enterprise-department-input" />
        </label>
        <label class="wea-check">
          <input v-model="submitConfirmed" type="checkbox" data-testid="enterprise-submit-confirm-checkbox" />
          <span>我已确认最小提交内容；本次仅提交企业审批申请，不产生生产执行权限。</span>
        </label>
        <button
          type="button"
          class="workflow-button workflow-button-primary"
          :disabled="!submitConfirmed || submitting"
          data-testid="enterprise-submit-btn"
          @click="onSubmit"
        >
          {{ submitting ? '正在提交…' : '提交组织审批' }}
        </button>
      </section>

      <section class="wea-card">
        <h3>2. 企业审批状态（{{ submissions.length }}）</h3>
        <div v-if="submissions.length === 0" class="wea-muted">暂无组织审批记录（未提交）。</div>
        <div v-else class="wea-list">
          <article
            v-for="sub in submissions"
            :key="sub.submissionId"
            class="wea-sub-row"
            :data-testid="`enterprise-sub-row-${sub.submissionId}`"
          >
            <div class="wea-sub-top">
              <strong>{{ sub.submissionId }} · r{{ sub.revision }}</strong>
              <span class="wea-badge">{{ sub.status }} / {{ sub.validityStatus }}</span>
            </div>
            <div class="wea-grid">
              <span>证据级：{{ sub.evidenceTier }}</span>
              <span>风险：{{ sub.riskLevel }}</span>
              <span>RC：{{ sub.sourceReleaseId }}</span>
              <span>executionAllowed: false</span>
            </div>
            <button
              v-if="sub.status === 'SUBMITTED' || sub.status === 'IN_REVIEW'"
              type="button"
              class="workflow-button"
              @click="emit('withdraw', { submissionId: sub.submissionId, expectedRevision: sub.revision })"
            >撤回申请</button>
          </article>
        </div>
      </section>

      <section v-if="syntheticAuthEnabled" class="wea-card" data-testid="enterprise-synthetic-section">
        <h3>3. 验证授权（仅合成测试 · 无生产执行）</h3>
        <p class="wea-muted">
          在线一次性兑换仅返回合成验证回执（<code>executionOccurred: false</code>、<code>executorInvocations: 0</code>），
          凭据仅短暂驻留内存，绝不写入本地存储。
        </p>
        <label class="wea-field">
          安装实例 ID：
          <input v-model="installationIdInput" type="text" maxlength="128" data-testid="enterprise-install-id-input" />
        </label>
        <label class="wea-field">
          临时授权凭据（提交后立即清空）：
          <input
            v-model="syntheticTokenInput"
            type="password"
            autocomplete="off"
            data-testid="enterprise-synth-token-input"
          />
        </label>
        <label class="wea-check">
          <input v-model="redeemConfirmed" type="checkbox" data-testid="enterprise-redeem-confirm-checkbox" />
          <span>确认仅执行隔离测试的合成授权验证，不会触发任何业务接口或工作流执行器。</span>
        </label>
        <button
          type="button"
          class="workflow-button"
          :disabled="!redeemConfirmed || !syntheticTokenInput.trim() || redeeming"
          data-testid="enterprise-redeem-btn"
          @click="onRedeem"
        >
          {{ redeeming ? '验证中…' : '验证授权（合成）' }}
        </button>

        <div v-if="lastReceipt" class="wea-receipt" data-testid="enterprise-receipt-banner">
          <strong>回执：{{ lastReceipt.receiptId }}</strong>
          <span>kind: {{ lastReceipt.receiptKind }}</span>
          <span>executionOccurred: {{ String(lastReceipt.executionOccurred) }}</span>
          <span>executorInvocations: {{ lastReceipt.executorInvocations }}</span>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.wea-backdrop {
  position: fixed;
  inset: 0;
  z-index: 980;
  background: rgba(15, 23, 42, 0.5);
  display: flex;
  justify-content: flex-end;
  padding: 12px;
}
.wea-drawer {
  width: min(720px, 100%);
  max-height: calc(100vh - 24px);
  overflow: auto;
  background: var(--surface, #ffffff);
  color: var(--text, #0f172a);
  border-radius: 12px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.wea-header {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.wea-title {
  margin: 0;
  font-size: 16px;
}
.wea-subtitle {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-muted, #64748b);
}
.wea-head-actions {
  display: flex;
  gap: 8px;
}
.wea-card {
  border: 1px solid var(--border-subtle, #e2e8f0);
  border-radius: 8px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wea-card h3 {
  margin: 0;
  font-size: 14px;
}
.wea-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 12px;
  word-break: break-all;
}
.wea-allowlist {
  margin: 0;
  padding: 8px;
  border-radius: 6px;
  background: var(--bg-subtle, #f8fafc);
  font-size: 12px;
  line-height: 1.5;
}
.wea-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}
.wea-check {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 12px;
}
.wea-status-ok {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: #ecfdf5;
  color: #065f46;
  font-size: 12px;
}
.wea-warn {
  color: #b45309;
}
.wea-muted {
  margin: 0;
  font-size: 12px;
  color: var(--text-muted, #64748b);
}
.wea-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wea-sub-row {
  border: 1px solid var(--border-subtle, #e2e8f0);
  border-radius: 6px;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.wea-sub-top {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}
.wea-badge {
  padding: 2px 6px;
  border-radius: 4px;
  background: #eff6ff;
  color: #1d4ed8;
  font-size: 11px;
}
.wea-receipt {
  border: 1px solid #86efac;
  background: #f0fdf4;
  border-radius: 6px;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
  word-break: break-all;
}
</style>
