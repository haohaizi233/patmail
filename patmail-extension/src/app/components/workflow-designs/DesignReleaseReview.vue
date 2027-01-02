<script setup lang="ts">
import { onBeforeUnmount, onMounted, watch, ref } from 'vue'
import type { DesignHead } from '../../../workflow/designs/contracts'
import {
  RELEASE_HONEST_DISCLAIMER,
  type EligibilityAssessment,
  type QualificationPlan,
  type ReleaseSandboxMode,
} from '../../../workflow/releases/contracts'

const props = defineProps<{
  open: boolean
  loading: boolean
  submitting: boolean
  head: DesignHead | null
  plan: QualificationPlan | null
  assessment: EligibilityAssessment | null
  humanConfirmed: boolean
  canFreeze: boolean
  resultBanner: string
  errorMessage: string
}>()

const emit = defineEmits<{
  close: []
  'update:humanConfirmed': [value: boolean]
  freeze: []
  'go-trial': []
  'locate-step': [stepId: string]
  'open-history': []
}>()

const closeBtnRef = ref<HTMLButtonElement | null>(null)

function modeLabel(mode: ReleaseSandboxMode): string {
  switch (mode) {
    case 'pure-local':
      return '纯本地计算'
    case 'manual-pause':
      return '人工确认门禁'
    case 'fixture':
      return '合成夹具（非真实接口）'
    case 'artifact-preview':
      return '产物预览（非真实字节）'
    default:
      return '未覆盖 / 默认阻断'
  }
}

function onKeyDown(ev: KeyboardEvent): void {
  if (ev.key === 'Escape' && props.open) {
    ev.preventDefault()
    emit('close')
  }
}

watch(
  () => props.open,
  isOpen => {
    if (isOpen) {
      setTimeout(() => closeBtnRef.value?.focus(), 0)
    }
  },
)

onMounted(() => window.addEventListener('keydown', onKeyDown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeyDown))
</script>

<template>
  <div
    v-if="open"
    class="wfr-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label="发布候选资格审核"
    data-testid="release-review-dialog"
  >
    <div class="wfr-dialog">
      <header class="wfr-header">
        <div>
          <h2 class="wfr-title">发布候选资格审核</h2>
          <p v-if="head" class="wfr-subtitle">
            {{ head.title }} · 源版本 v{{ head.headVersion }}（修订 r{{ head.revision }}）
          </p>
        </div>
        <div class="wfr-header-actions">
          <button type="button" class="workflow-button" @click="emit('open-history')">候选历史</button>
          <button
            ref="closeBtnRef"
            type="button"
            class="workflow-button"
            data-testid="release-review-close-btn"
            @click="emit('close')"
          >关闭</button>
        </div>
      </header>

      <div class="wfr-disclaimer" role="note">
        <strong>审核边界声明：</strong>{{ RELEASE_HONEST_DISCLAIMER }}。审核通过仅代表“候选资格审核通过（尚未授权正式执行）”，不会上线或写入生产工作台。
      </div>

      <p v-if="resultBanner" class="wfr-result-banner" role="status" data-testid="release-result-banner">
        {{ resultBanner }}
      </p>
      <p v-if="errorMessage" class="workflow-alarm" role="alert" data-testid="release-review-error">
        {{ errorMessage }}
      </p>

      <div v-if="loading" class="wfr-loading" role="status">正在读取权威版本并运行静态资格审核…</div>

      <div v-else-if="assessment" class="wfr-body">
        <section class="wfr-col-left" aria-label="能力链审核明细">
          <h3 class="wfr-section-title">能力链与副作用核验</h3>
          <div class="wfr-step-list">
            <article
              v-for="step in assessment.stepAssessments"
              :key="step.stepId"
              class="wfr-step-card"
              :class="{ 'is-blocked': !step.eligible }"
              :data-testid="`release-step-${step.stepId}`"
            >
              <div class="wfr-step-head">
                <strong>{{ step.title }}</strong>
                <span class="wfr-mode-badge" :data-mode="step.mode">{{ modeLabel(step.mode) }}</span>
              </div>
              <div class="wfr-step-meta">
                <span>{{ step.capabilityId }}@v{{ step.capabilityVersion }}</span>
                <span>证据：{{ step.evidenceStatus === 'verified' ? '已核验' : step.evidenceStatus === 'mismatch' ? '基线不一致' : '缺失' }}</span>
                <span>结论：{{ step.conclusionLabel }}</span>
              </div>
              <p class="wfr-step-reason">{{ step.reason }}</p>
              <div class="wfr-step-actions">
                <button
                  type="button"
                  class="workflow-button"
                  data-testid="release-step-locate-btn"
                  @click="emit('locate-step', step.stepId)"
                >定位到图谱</button>
              </div>
            </article>
          </div>
        </section>

        <section class="wfr-col-right" aria-label="审核汇总与确认">
          <div v-if="assessment.blockingItems.length" class="wfr-group wfr-group-block" data-testid="release-blocking-list">
            <h3>阻断项（{{ assessment.blockingItems.length }}）</h3>
            <ul>
              <li v-for="(item, idx) in assessment.blockingItems" :key="`${item.code}-${idx}`">
                <strong>[{{ item.code }}]</strong> {{ item.message }}
                <span v-if="item.nextAction" class="wfr-next-action">下一步：{{ item.nextAction }}</span>
              </li>
            </ul>
            <button
              v-if="assessment.blockingItems.some(i => i.category === 'evidence')"
              type="button"
              class="workflow-button"
              data-testid="release-go-trial-btn"
              @click="emit('go-trial')"
            >前往沙箱试运行</button>
          </div>

          <div v-if="assessment.reviewItems.length" class="wfr-group wfr-group-warn">
            <h3>待核对（{{ assessment.reviewItems.length }}）</h3>
            <ul>
              <li v-for="(item, idx) in assessment.reviewItems" :key="`${item.code}-${idx}`">
                {{ item.message }}
              </li>
            </ul>
          </div>

          <div v-if="assessment.verifiedItems.length" class="wfr-group wfr-group-ok">
            <h3>已核验（{{ assessment.verifiedItems.length }}）</h3>
            <ul>
              <li v-for="(item, idx) in assessment.verifiedItems" :key="`${item.code}-${idx}`">
                {{ item.message }}
              </li>
            </ul>
          </div>

          <details class="wfr-tech-details">
            <summary>技术摘要（默认折叠）</summary>
            <dl class="wfr-kv">
              <dt>policyVersion</dt><dd>{{ assessment.baseline.policyVersion }}</dd>
              <dt>planDigest</dt><dd class="wfr-mono">{{ assessment.baseline.planDigest.slice(0, 32) }}…</dd>
              <dt>assessmentDigest</dt><dd class="wfr-mono">{{ assessment.assessmentDigest.slice(0, 32) }}…</dd>
              <dt>executionAllowed</dt><dd>false（恒不可执行）</dd>
            </dl>
          </details>

          <label class="wfr-confirm-box">
            <input
              type="checkbox"
              :checked="humanConfirmed"
              :disabled="!assessment.canConfirm || submitting"
              data-testid="release-confirm-checkbox"
              @change="emit('update:humanConfirmed', ($event.target as HTMLInputElement).checked)"
            />
            <span>我已知晓上述审核边界：仅冻结为不可执行的发布候选记录，不代表已授权正式生产执行。</span>
          </label>

          <footer class="wfr-footer">
            <button
              type="button"
              class="workflow-button workflow-button-primary"
              :disabled="!canFreeze"
              data-testid="release-freeze-btn"
              @click="emit('freeze')"
            >{{ submitting ? '正在登记…' : '冻结并登记候选' }}</button>
          </footer>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.wfr-backdrop {
  position: fixed;
  inset: 0;
  z-index: 950;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  justify-content: flex-end;
  padding: 12px;
}
.wfr-dialog {
  width: min(980px, 100%);
  max-height: calc(100vh - 24px);
  overflow: auto;
  background: var(--surface, #ffffff);
  color: var(--text, #0f172a);
  border-radius: 12px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.28);
}
.wfr-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.3);
  padding-bottom: 10px;
}
.wfr-title {
  margin: 0;
  font-size: 17px;
}
.wfr-subtitle {
  margin: 2px 0 0;
  font-size: 12px;
  opacity: 0.78;
}
.wfr-header-actions {
  display: flex;
  gap: 8px;
}
.wfr-disclaimer {
  font-size: 12px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(217, 119, 6, 0.1);
  border: 1px solid rgba(217, 119, 6, 0.35);
}
.wfr-result-banner {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(13, 148, 136, 0.12);
  color: #0f766e;
  font-size: 12px;
  font-weight: 600;
}
.wfr-body {
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr);
  gap: 14px;
}
@media (max-width: 900px) {
  .wfr-body {
    grid-template-columns: 1fr;
  }
}
.wfr-section-title {
  margin: 0 0 8px;
  font-size: 13px;
}
.wfr-step-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wfr-step-card {
  border: 1px solid rgba(148, 163, 184, 0.35);
  border-radius: 8px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.wfr-step-card.is-blocked {
  border-color: rgba(220, 38, 38, 0.5);
  background: rgba(254, 242, 242, 0.55);
}
.wfr-step-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  align-items: center;
}
.wfr-mode-badge {
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 999px;
  background: rgba(37, 99, 235, 0.1);
  color: #1d4ed8;
}
.wfr-mode-badge[data-mode='fixture'],
.wfr-mode-badge[data-mode='artifact-preview'] {
  background: rgba(217, 119, 6, 0.15);
  color: #b45309;
}
.wfr-mode-badge[data-mode='disabled'] {
  background: rgba(220, 38, 38, 0.12);
  color: #b91c1c;
}
.wfr-step-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 11px;
  opacity: 0.8;
}
.wfr-step-reason {
  margin: 0;
  font-size: 12px;
}
.wfr-group {
  border-radius: 8px;
  padding: 10px;
  margin-bottom: 10px;
  font-size: 12px;
}
.wfr-group h3 {
  margin: 0 0 6px;
  font-size: 13px;
}
.wfr-group ul {
  margin: 0 0 6px 16px;
  padding: 0;
}
.wfr-group-block {
  background: rgba(254, 242, 242, 0.7);
  border: 1px solid rgba(220, 38, 38, 0.35);
}
.wfr-group-warn {
  background: rgba(255, 251, 235, 0.8);
  border: 1px solid rgba(217, 119, 6, 0.35);
}
.wfr-group-ok {
  background: rgba(240, 253, 250, 0.8);
  border: 1px solid rgba(13, 148, 136, 0.3);
}
.wfr-next-action {
  display: block;
  opacity: 0.82;
}
.wfr-tech-details {
  font-size: 12px;
  margin-bottom: 10px;
}
.wfr-kv {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 4px 10px;
  margin: 6px 0 0;
}
.wfr-mono {
  font-family: monospace;
  word-break: break-all;
}
.wfr-confirm-box {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  font-size: 12px;
  margin-bottom: 10px;
}
.wfr-footer {
  display: flex;
  justify-content: flex-end;
}
@media (prefers-reduced-motion: reduce) {
  .wfr-backdrop,
  .wfr-dialog {
    transition: none;
    animation: none;
  }
}
</style>
