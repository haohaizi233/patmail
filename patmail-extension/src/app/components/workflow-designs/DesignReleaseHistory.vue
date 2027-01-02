<script setup lang="ts">
import { ref } from 'vue'
import type { ReleaseHead, ReleaseRevocationReason } from '../../../workflow/releases/contracts'
import type { ReleaseHistoryRow } from '../../composables/useDesignReleases'
import DesignReleaseStatus from './DesignReleaseStatus.vue'

defineProps<{
  open: boolean
  loading: boolean
  submitting: boolean
  rows: readonly ReleaseHistoryRow[]
  total: number
  page: number
  hasMore: boolean
  errorMessage: string
  enterpriseApprovalEnabled?: boolean
}>()

const emit = defineEmits<{
  close: []
  'change-page': [page: number]
  revoke: [payload: { head: ReleaseHead; reason: ReleaseRevocationReason; note: string }]
  'enterprise-approval': [head: ReleaseHead]
}>()

const pendingRevoke = ref<ReleaseHead | null>(null)
const revokeReason = ref<ReleaseRevocationReason>('manual_revoke')
const revokeNote = ref('')

function confirmRevoke(): void {
  if (!pendingRevoke.value) return
  emit('revoke', {
    head: pendingRevoke.value,
    reason: revokeReason.value,
    note: revokeNote.value.trim(),
  })
  pendingRevoke.value = null
  revokeNote.value = ''
}
</script>

<template>
  <div
    v-if="open"
    class="wfrh-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label="发布候选历史"
    data-testid="release-history-dialog"
  >
    <div class="wfrh-dialog">
      <header class="wfrh-header">
        <div>
          <h2 class="wfrh-title">发布候选历史（{{ total }}）</h2>
          <p class="wfrh-subtitle">只读追溯与撤销 · 持久化记录永远不是生产执行授权凭证</p>
        </div>
        <button type="button" class="workflow-button" data-testid="release-history-close-btn" @click="emit('close')">关闭</button>
      </header>

      <p v-if="errorMessage" class="workflow-alarm" role="alert">{{ errorMessage }}</p>
      <div v-if="loading && rows.length === 0" role="status">正在加载候选历史…</div>
      <div v-else-if="rows.length === 0" role="status" data-testid="release-history-empty">当前账号下尚无发布候选记录。</div>

      <div v-else class="wfrh-list">
        <article
          v-for="row in rows"
          :key="row.item.releaseId"
          class="wfrh-row"
          :data-testid="`release-history-row-${row.item.releaseId}`"
        >
          <template v-if="row.item.head && row.item.health.status === 'ok'">
            <div class="wfrh-row-top">
              <strong>{{ row.item.head.title }}（{{ row.item.head.releaseId }} · RC v{{ row.item.head.headCandidateVersion }}）</strong>
              <DesignReleaseStatus
                :effective-state="row.effectiveState"
                :label="row.displayLabel"
                :candidate-version="row.item.head.headCandidateVersion"
              />
            </div>
            <div class="wfrh-meta">
              <span>源设计：{{ row.item.head.designId }} v{{ row.item.head.designVersion }} (r{{ row.item.head.designRevision }})</span>
              <span>策略：{{ row.item.head.policyVersion }}</span>
              <span>持久化状态：{{ row.item.head.state }}</span>
              <span>executionAllowed: false</span>
            </div>
            <p v-if="row.staleReasons.length" class="wfrh-stale-note" data-testid="release-stale-reasons">
              已失效原因：{{ row.staleReasons.join('、') }}
            </p>
            <div v-if="row.item.head.state === 'qualified'" class="wfrh-actions">
              <button
                v-if="enterpriseApprovalEnabled"
                type="button"
                class="workflow-button workflow-button-primary"
                :disabled="submitting"
                data-testid="release-open-enterprise-approval-btn"
                @click="emit('enterprise-approval', row.item.head)"
              >发起组织审批</button>
              <button
                type="button"
                class="workflow-button"
                :disabled="submitting"
                data-testid="release-revoke-open-btn"
                @click="pendingRevoke = row.item.head"
              >撤销候选</button>
            </div>
          </template>
          <template v-else>
            <strong>{{ row.item.releaseId }} · 记录异常（已只读保护）</strong>
          </template>
        </article>
      </div>

      <div v-if="pendingRevoke" class="wfrh-revoke-modal" role="alertdialog" aria-label="确认撤销候选">
        <p><strong>确认撤销 {{ pendingRevoke.releaseId }}？</strong> 撤销后不可恢复为 qualified，历史版本仍会只读保留。</p>
        <div class="wfrh-revoke-fields">
          <label>
            原因：
            <select v-model="revokeReason">
              <option value="manual_revoke">人工撤销</option>
              <option value="design_changed">源设计变更</option>
              <option value="policy_changed">策略变更</option>
              <option value="security_concern">安全顾虑</option>
              <option value="superseded">已被新版本替代</option>
            </select>
          </label>
          <input v-model="revokeNote" type="text" maxlength="120" placeholder="可选备注（勿填业务隐私）" />
        </div>
        <div class="wfrh-actions">
          <button type="button" class="workflow-button" @click="pendingRevoke = null">取消</button>
          <button
            type="button"
            class="workflow-button workflow-button-primary"
            :disabled="submitting"
            data-testid="release-revoke-confirm-btn"
            @click="confirmRevoke"
          >确认撤销</button>
        </div>
      </div>

      <footer v-if="page > 1 || hasMore" class="wfrh-pagination">
        <button type="button" class="workflow-button" :disabled="page <= 1 || loading" @click="emit('change-page', page - 1)">上一页</button>
        <span>第 {{ page }} 页</span>
        <button type="button" class="workflow-button" :disabled="!hasMore || loading" @click="emit('change-page', page + 1)">下一页</button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.wfrh-backdrop {
  position: fixed;
  inset: 0;
  z-index: 960;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  justify-content: flex-end;
  padding: 12px;
}
.wfrh-dialog {
  width: min(760px, 100%);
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
.wfrh-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
.wfrh-title {
  margin: 0;
  font-size: 16px;
}
.wfrh-subtitle {
  margin: 2px 0 0;
  font-size: 12px;
  opacity: 0.78;
}
.wfrh-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.wfrh-row {
  border: 1px solid rgba(148, 163, 184, 0.35);
  border-radius: 8px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.wfrh-row-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.wfrh-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 11px;
  opacity: 0.8;
}
.wfrh-stale-note {
  margin: 0;
  font-size: 12px;
  color: #b45309;
}
.wfrh-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
.wfrh-revoke-modal {
  border: 1px solid rgba(220, 38, 38, 0.45);
  background: rgba(254, 242, 242, 0.75);
  border-radius: 8px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
}
.wfrh-revoke-fields {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.wfrh-pagination {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  align-items: center;
}
</style>
