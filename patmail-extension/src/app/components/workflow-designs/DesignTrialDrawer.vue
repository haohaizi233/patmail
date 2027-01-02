<script setup lang="ts">
// Phase 14.8 Controlled Trial Drawer (sandbox-only, synthetic data, zero business writes).
// Reuses PatMail workflow workbench visual language.

import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type {
  TrialCapabilityMode,
  TrialManualPrompt,
  TrialPlan,
  TrialStepStatus,
} from '../../../workflow/trials/contracts'
import { TRIAL_FIXTURES, type TrialPrivacyWarning } from '../../../workflow/trials/fixtures'
import type { TrialRunSnapshot } from '../../workflow-trials/runner'

const props = defineProps<{
  open: boolean
  loadingPlan: boolean
  phase: 'review' | 'running' | 'result'
  plan: TrialPlan | null
  rawInputs: Record<string, string>
  selectedFixtureId: string
  fieldErrors: Record<string, string>
  inputGlobalError?: string
  privacyWarnings: TrialPrivacyWarning[]
  humanConfirmed: boolean
  errorMessage: string
  submitting: boolean
  canStart: boolean
  isRunning: boolean
  snapshot: TrialRunSnapshot | null
  manualPrompt: TrialManualPrompt | null
  releasesEnabled?: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'cancel'): void
  (e: 'start'): void
  (e: 'retry'): void
  (e: 'apply-fixture', fixtureId: string): void
  (e: 'update-input', payload: { name: string; value: string }): void
  (e: 'update:humanConfirmed', value: boolean): void
  (e: 'manual-decision', payload: { approved: boolean; note?: string }): void
  (e: 'locate-graph'): void
  (e: 'locate-step', stepId: string): void
  (e: 'open-release-review'): void
}>()

const selectedStepId = ref('')
const closeConfirmOpen = ref(false)
const manualNote = ref('')
const dialogRef = ref<HTMLElement | null>(null)
let lastFocusedEl: HTMLElement | null = null

const MODE_LABELS: Record<TrialCapabilityMode, { text: string; tone: string }> = {
  'pure-local': { text: '本地算法', tone: 'pure' },
  fixture: { text: '模拟查询', tone: 'sim' },
  'artifact-preview': { text: '仅产物预览', tone: 'preview' },
  'manual-pause': { text: '人工暂停', tone: 'manual' },
}

const STEP_STATUS_LABELS: Record<TrialStepStatus, { text: string; icon: string }> = {
  pending: { text: '未开始', icon: '○' },
  running: { text: '运行中', icon: '◐' },
  waiting_confirmation: { text: '待人工确认', icon: '⏸' },
  succeeded: { text: '通过', icon: '✓' },
  failed: { text: '失败', icon: '✕' },
  cancelled: { text: '已取消', icon: '■' },
  timed_out: { text: '已超时', icon: '⏱' },
  skipped: { text: '已跳过', icon: '↷' },
}

const RUN_STATUS_LABELS: Record<string, string> = {
  ready: '待启动',
  running: '试运行中',
  waiting_confirmation: '等待人工核对',
  succeeded: '试运行通过',
  failed: '试运行失败',
  cancelled: '已取消',
  timed_out: '已超时',
  revoked: '已撤销',
  rejected: '已阻断',
}

const selectedStep = computed(() => {
  const steps = props.snapshot?.steps ?? []
  if (!steps.length) return null
  return steps.find(s => s.stepId === selectedStepId.value) ?? steps[0]
})

const conclusionText = computed(() => {
  const snap = props.snapshot
  if (!snap || props.phase !== 'result') return ''
  if (snap.status === 'succeeded') {
    const hasSim = snap.steps.some(s => s.mode === 'fixture')
    const hasPreview = snap.steps.some(s => s.mode === 'artifact-preview')
    if (hasSim) return '全部步骤已完成（含模拟查询，未访问真实接口）'
    if (hasPreview) return '全部步骤已完成（含 Excel 结构预览，0 字节落盘、未下载）'
    return '全部本地纯算法步骤验证通过（无业务写入、无真实请求）'
  }
  return snap.terminationReason || RUN_STATUS_LABELS[snap.status] || '试运行已结束'
})

watch(
  () => props.open,
  opened => {
    closeConfirmOpen.value = false
    if (opened) {
      lastFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setTimeout(() => dialogRef.value?.focus(), 0)
    } else if (lastFocusedEl) {
      lastFocusedEl.focus()
      lastFocusedEl = null
    }
  },
)

watch(
  () => props.snapshot?.steps,
  steps => {
    if (!steps?.length) return
    if (!selectedStepId.value || !steps.some(s => s.stepId === selectedStepId.value)) {
      const failed = steps.find(s => s.status === 'failed' || s.status === 'timed_out' || s.status === 'waiting_confirmation')
      selectedStepId.value = failed?.stepId ?? steps[0].stepId
    }
  },
  { immediate: true },
)

function requestClose(): void {
  if (props.isRunning) {
    closeConfirmOpen.value = true
    return
  }
  emit('close')
}

function confirmCancelAndClose(): void {
  closeConfirmOpen.value = false
  emit('cancel')
  emit('close')
}

function formatBytes(text: string): string {
  const bytes = new TextEncoder().encode(text).length
  return `${bytes} B`
}

function onKeydown(ev: KeyboardEvent): void {
  if (!props.open || ev.key !== 'Escape') return
  ev.preventDefault()
  if (closeConfirmOpen.value) {
    closeConfirmOpen.value = false
    return
  }
  requestClose()
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div
    v-if="open"
    class="trial-drawer-backdrop"
    data-testid="design-trial-drawer"
    role="dialog"
    aria-modal="true"
    aria-label="知识海洋受控试运行"
    @click.self="requestClose"
  >
    <div ref="dialogRef" class="trial-drawer-panel" tabindex="-1">
      <header class="trial-drawer-header">
        <div class="trial-header-main">
          <div class="trial-badges">
            <span class="trial-badge trial-badge--sandbox">仅沙箱</span>
            <span v-if="!loadingPlan && plan" class="trial-badge">设计 v{{ plan.designVersion }}</span>
            <span class="trial-badge">使用合成数据</span>
            <span class="trial-badge trial-badge--safe">不产生业务写入</span>
          </div>
          <h3 class="trial-title">{{ loadingPlan ? '受控试运行' : plan?.title || '受控试运行' }}</h3>
        </div>
        <div class="trial-header-actions">
          <button
            v-if="isRunning"
            type="button"
            class="ghost trial-btn-danger"
            data-testid="trial-cancel-btn"
            @click="emit('cancel')"
          >取消试运行</button>
          <button
            type="button"
            class="ghost"
            data-testid="trial-close-btn"
            aria-label="关闭试运行抽屉"
            @click="requestClose"
          >关闭</button>
        </div>
      </header>

      <div
        v-if="closeConfirmOpen"
        class="trial-alert-dialog"
        role="alertdialog"
        aria-label="取消试运行确认"
        data-testid="trial-close-confirm"
      >
        <span>当前试运行仍在执行，关闭将立即取消并回收沙箱资源。</span>
        <div class="trial-alert-actions">
          <button type="button" class="ghost" @click="closeConfirmOpen = false">继续运行</button>
          <button type="button" class="trial-btn-danger-solid" data-testid="trial-close-confirm-cancel" @click="confirmCancelAndClose">
            取消试运行并关闭
          </button>
        </div>
      </div>

      <div v-if="errorMessage" class="trial-error-banner" role="alert" data-testid="trial-error-banner">
        {{ errorMessage }}
      </div>

      <div v-if="loadingPlan" class="trial-loading">正在读取已保存版本并编译试运行计划…</div>

      <template v-else-if="phase === 'review' && plan">
        <div class="trial-body-review">
          <section class="trial-section">
            <h4>试运行步骤与准入边界（共 {{ plan.steps.length }} 步）</h4>
            <div v-if="!plan.runnable" class="trial-blocked-list" data-testid="trial-blocked-diagnostics">
              <div
                v-for="(diag, idx) in plan.diagnostics"
                :key="idx"
                class="trial-diag-item"
              >
                <span class="trial-diag-code">{{ diag.code }}</span>
                <span>{{ diag.message }}</span>
                <button
                  v-if="diag.stepId"
                  type="button"
                  class="trial-link-btn"
                  @click="emit('locate-step', diag.stepId)"
                >定位到原步骤</button>
              </div>
            </div>
            <ul v-else class="trial-step-list">
              <li v-for="step in plan.steps" :key="step.stepId" class="trial-step-row">
                <span class="trial-step-index">{{ step.index + 1 }}</span>
                <span class="trial-step-name">{{ step.title }}</span>
                <span class="trial-step-cap">{{ step.capabilityId }}@v{{ step.capabilityVersion }}</span>
                <span class="trial-mode-tag" :class="`trial-mode-tag--${MODE_LABELS[step.mode].tone}`">
                  {{ MODE_LABELS[step.mode].text }}
                </span>
              </li>
            </ul>
            <p class="trial-hint">
              试运行仅验证当前已保存版本逻辑，无业务执行权限；不访问知易通接口、不生成真实文件或下载。
            </p>
          </section>

          <section v-if="plan.inputs.length > 0 && plan.runnable" class="trial-section">
            <div class="trial-section-head">
              <h4>合成输入数据</h4>
              <label class="trial-fixture-select-label">
                <span>内置合成夹具：</span>
                <select
                  :value="selectedFixtureId"
                  data-testid="trial-fixture-select"
                  @change="emit('apply-fixture', ($event.target as HTMLSelectElement).value)"
                >
                  <option v-for="fx in TRIAL_FIXTURES" :key="fx.fixtureId" :value="fx.fixtureId">
                    {{ fx.label }}
                  </option>
                </select>
              </label>
            </div>
            <div v-for="inp in plan.inputs" :key="inp.inputId" class="trial-input-group">
              <div class="trial-input-meta">
                <strong>{{ inp.label || inp.name }}</strong>
                <span class="trial-input-type">{{ inp.type }} · {{ inp.required ? '必填' : '可选' }} · {{ formatBytes(rawInputs[inp.name] ?? '') }}</span>
              </div>
              <textarea
                :value="rawInputs[inp.name] ?? ''"
                :data-testid="`trial-input-${inp.name}`"
                rows="5"
                spellcheck="false"
                @input="emit('update-input', { name: inp.name, value: ($event.target as HTMLTextAreaElement).value })"
              />
              <p v-if="fieldErrors[inp.name]" class="trial-field-error">{{ fieldErrors[inp.name] }}</p>
            </div>
            <p v-if="inputGlobalError" class="trial-field-error" role="alert" data-testid="trial-input-global-error">{{ inputGlobalError }}</p>
            <div v-if="privacyWarnings.length" class="trial-warning-box" role="status">
              <div v-for="(w, i) in privacyWarnings" :key="i">⚠ {{ w.message }}</div>
            </div>
          </section>

          <footer v-if="plan.runnable" class="trial-review-footer">
            <label class="trial-confirm-label">
              <input
                type="checkbox"
                :checked="humanConfirmed"
                data-testid="trial-confirm-checkbox"
                @change="emit('update:humanConfirmed', ($event.target as HTMLInputElement).checked)"
              />
              <span>我确认仅使用合成数据在本地隔离沙箱试运行，不会产生任何业务写入或下载。</span>
            </label>
            <button
              type="button"
              class="workflow-button"
              data-testid="trial-start-btn"
              :disabled="!canStart"
              @click="emit('start')"
            >{{ submitting ? '启动中…' : '开始试运行' }}</button>
          </footer>
        </div>
      </template>

      <template v-else-if="snapshot">
        <div class="trial-status-bar" role="status" aria-live="polite" data-testid="trial-status-bar">
          <span class="trial-status-pill" :data-status="snapshot.status">
            {{ RUN_STATUS_LABELS[snapshot.status] || snapshot.status }}
          </span>
          <span>已完成 {{ snapshot.completedSteps }} / {{ snapshot.totalSteps }} 步</span>
          <span v-if="snapshot.durationMs !== null">耗时 {{ snapshot.durationMs }} ms</span>
          <span v-if="conclusionText" class="trial-conclusion">{{ conclusionText }}</span>
        </div>

        <div
          v-if="manualPrompt"
          class="trial-manual-card"
          role="region"
          aria-label="人工暂停确认"
          data-testid="trial-manual-prompt"
        >
          <strong>⏸ 人工暂停：{{ manualPrompt.title }}</strong>
          <p>{{ manualPrompt.note }}</p>
          <input
            v-model="manualNote"
            type="text"
            placeholder="可选核对备注（仅本次内存）"
            data-testid="trial-manual-note"
          />
          <div class="trial-manual-actions">
            <button
              type="button"
              class="workflow-button"
              data-testid="trial-manual-approve-btn"
              @click="emit('manual-decision', { approved: true, note: manualNote }); manualNote = ''"
            >通过核对</button>
            <button
              type="button"
              class="trial-btn-danger-solid"
              data-testid="trial-manual-reject-btn"
              @click="emit('manual-decision', { approved: false, note: manualNote }); manualNote = ''"
            >拒绝并停止</button>
          </div>
        </div>

        <div class="trial-split">
          <aside class="trial-timeline" aria-label="试运行步骤时间线">
            <button
              v-for="st in snapshot.steps"
              :key="st.stepId"
              type="button"
              class="trial-timeline-item"
              :class="{ 'is-selected': selectedStep?.stepId === st.stepId }"
              :data-testid="`trial-step-${st.stepId}`"
              @click="selectedStepId = st.stepId"
            >
              <span class="trial-step-icon" :data-step-status="st.status">
                {{ STEP_STATUS_LABELS[st.status].icon }}
              </span>
              <span class="trial-timeline-text">
                <strong>{{ st.title }}</strong>
                <small>{{ STEP_STATUS_LABELS[st.status].text }} · {{ MODE_LABELS[st.mode].text }}</small>
              </span>
              <span v-if="st.durationMs !== null" class="trial-timeline-ms">{{ st.durationMs }}ms</span>
            </button>
          </aside>

          <section v-if="selectedStep" class="trial-detail" data-testid="trial-step-detail">
            <div class="trial-detail-head">
              <h4>{{ selectedStep.title }}</h4>
              <span class="trial-mode-tag" :class="`trial-mode-tag--${MODE_LABELS[selectedStep.mode].tone}`">
                {{ MODE_LABELS[selectedStep.mode].text }}
              </span>
            </div>
            <dl class="trial-kv">
              <dt>能力版本</dt>
              <dd>{{ selectedStep.capabilityId }}@v{{ selectedStep.capabilityVersion }}</dd>
              <dt>步骤状态</dt>
              <dd>{{ STEP_STATUS_LABELS[selectedStep.status].icon }} {{ STEP_STATUS_LABELS[selectedStep.status].text }}</dd>
              <dt>输入来源</dt>
              <dd>{{ selectedStep.inputSummary }}</dd>
              <dt>输出摘要</dt>
              <dd>{{ selectedStep.outputSummary }}</dd>
            </dl>
            <div v-if="selectedStep.errorMessage" class="trial-error-detail" role="alert">
              <strong>{{ selectedStep.errorCode || '错误' }}：</strong>{{ selectedStep.errorMessage }}
              <button
                type="button"
                class="trial-link-btn"
                @click="emit('locate-step', selectedStep.stepId)"
              >回到编辑器定位</button>
            </div>
            <div v-if="selectedStep.artifactPreview" class="trial-preview-card">
              Excel 结构预览：{{ selectedStep.artifactPreview.filename }}（{{ selectedStep.artifactPreview.sheetName }}）·
              {{ selectedStep.artifactPreview.rowCount }} 行 × {{ selectedStep.artifactPreview.columnCount }} 列 ·
              已生成字节：0（未下载）
            </div>
            <pre v-if="selectedStep.outputSample !== null && selectedStep.outputSample !== undefined" class="trial-sample">{{ JSON.stringify(selectedStep.outputSample, null, 2) }}</pre>
          </section>
        </div>

        <footer v-if="phase === 'result'" class="trial-result-footer">
          <button type="button" class="ghost" data-testid="trial-back-design-btn" @click="emit('close')">返回设计</button>
          <button
            type="button"
            class="ghost"
            data-testid="trial-locate-graph-btn"
            :disabled="snapshot.status !== 'succeeded' && snapshot.status !== 'failed'"
            @click="emit('locate-graph')"
          >
            在知识海洋定位
          </button>
          <button
            v-if="releasesEnabled && snapshot.status === 'succeeded'"
            type="button"
            class="workflow-button workflow-button-primary"
            data-testid="trial-open-release-review-btn"
            @click="emit('open-release-review')"
          >
            基于本次试运行进入发布审核
          </button>
          <button type="button" class="workflow-button" data-testid="trial-retry-btn" @click="emit('retry')">
            重新试运行
          </button>
        </footer>
      </template>
    </div>
  </div>
</template>

<style scoped>
.trial-drawer-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.45);
  z-index: 950;
  display: flex;
  justify-content: flex-end;
}
.trial-drawer-panel {
  width: min(820px, 96vw);
  height: 100%;
  background: var(--surface, #fff);
  color: var(--text, #1e293b);
  display: flex;
  flex-direction: column;
  padding: 16px 20px;
  gap: 12px;
  overflow-y: auto;
  box-shadow: -8px 0 28px rgba(15, 23, 42, 0.16);
}
.trial-drawer-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  border-bottom: 1px solid #e2e8f0;
  padding-bottom: 10px;
}
.trial-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 6px;
}
.trial-badge {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #f1f5f9;
  color: #334155;
  font-weight: 600;
}
.trial-badge--sandbox {
  background: #ede9fe;
  color: #5b21b6;
}
.trial-badge--safe {
  background: #dcfce7;
  color: #166534;
}
.trial-title {
  margin: 0;
  font-size: 16px;
  word-break: break-word;
}
.trial-header-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}
.trial-alert-dialog {
  border: 1px solid #dc2626;
  background: #fef2f2;
  padding: 10px 12px;
  border-radius: 8px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 13px;
}
.trial-alert-actions {
  display: flex;
  gap: 8px;
}
.trial-error-banner {
  background: #fef2f2;
  color: #991b1b;
  border: 1px solid #fecaca;
  padding: 8px 12px;
  border-radius: 6px;
  font-size: 13px;
}
.trial-section {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 12px;
  margin-bottom: 10px;
}
.trial-section h4 {
  margin: 0 0 8px;
  font-size: 14px;
}
.trial-section-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.trial-fixture-select-label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}
.trial-step-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.trial-step-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 8px;
  background: #f8fafc;
  border-radius: 6px;
  font-size: 13px;
}
.trial-step-index {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: #e2e8f0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 700;
}
.trial-step-cap {
  font-size: 11px;
  color: #64748b;
}
.trial-mode-tag {
  margin-left: auto;
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 4px;
  font-weight: 600;
}
.trial-mode-tag--pure { background: #dbeafe; color: #1d4ed8; }
.trial-mode-tag--sim { background: #fef3c7; color: #92400e; }
.trial-mode-tag--preview { background: #e0e7ff; color: #3730a3; }
.trial-mode-tag--manual { background: #fce7f3; color: #9d174d; }
.trial-input-group {
  margin-bottom: 10px;
}
.trial-input-meta {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  margin-bottom: 4px;
}
.trial-input-group textarea {
  width: 100%;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  padding: 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  box-sizing: border-box;
}
.trial-field-error {
  color: #b91c1c;
  font-size: 12px;
  margin: 4px 0 0;
}
.trial-warning-box {
  background: #fffbeb;
  border: 1px solid #fcd34d;
  color: #92400e;
  padding: 8px;
  border-radius: 6px;
  font-size: 12px;
}
.trial-hint {
  font-size: 12px;
  color: #64748b;
  margin: 8px 0 0;
}
.trial-review-footer,
.trial-result-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding-top: 8px;
  border-top: 1px solid #e2e8f0;
}
.trial-confirm-label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.trial-status-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 13px;
  background: #f8fafc;
  padding: 8px 10px;
  border-radius: 8px;
}
.trial-status-pill {
  padding: 2px 8px;
  border-radius: 999px;
  font-weight: 700;
  font-size: 12px;
  background: #e2e8f0;
}
.trial-status-pill[data-status='succeeded'] { background: #dcfce7; color: #166534; }
.trial-status-pill[data-status='failed'],
.trial-status-pill[data-status='timed_out'] { background: #fee2e2; color: #991b1b; }
.trial-conclusion {
  color: #334155;
  font-size: 12px;
}
.trial-manual-card {
  border: 1px solid #db2777;
  background: #fdf2f8;
  border-radius: 8px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.trial-manual-card input {
  padding: 6px 8px;
  border: 1px solid #f472b6;
  border-radius: 6px;
}
.trial-manual-actions {
  display: flex;
  gap: 8px;
}
.trial-split {
  display: grid;
  grid-template-columns: minmax(210px, 34%) 1fr;
  gap: 12px;
  min-height: 280px;
}
@media (max-width: 720px) {
  .trial-split {
    grid-template-columns: 1fr;
  }
}
.trial-timeline {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.trial-timeline-item {
  display: flex;
  align-items: center;
  gap: 8px;
  text-align: left;
  padding: 8px;
  border: 1px solid #e2e8f0;
  border-radius: 6px;
  background: #fff;
  cursor: pointer;
}
.trial-timeline-item.is-selected {
  border-color: #2563eb;
  background: #eff6ff;
}
.trial-timeline-text {
  display: flex;
  flex-direction: column;
  font-size: 12px;
  min-width: 0;
}
.trial-timeline-ms {
  margin-left: auto;
  font-size: 11px;
  color: #64748b;
}
.trial-detail {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 12px;
  overflow: auto;
}
.trial-detail-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.trial-detail-head h4 {
  margin: 0;
}
.trial-kv {
  display: grid;
  grid-template-columns: 80px 1fr;
  gap: 4px 10px;
  font-size: 12px;
  margin: 0 0 10px;
}
.trial-kv dt { color: #64748b; }
.trial-kv dd { margin: 0; word-break: break-word; }
.trial-error-detail {
  background: #fef2f2;
  color: #991b1b;
  padding: 8px;
  border-radius: 6px;
  font-size: 12px;
  margin-bottom: 8px;
}
.trial-preview-card {
  background: #eef2ff;
  color: #3730a3;
  padding: 8px;
  border-radius: 6px;
  font-size: 12px;
  margin-bottom: 8px;
}
.trial-sample {
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  padding: 8px;
  border-radius: 6px;
  font-size: 11px;
  overflow-x: auto;
  max-height: 240px;
  margin: 0;
}
.trial-btn-danger { color: #dc2626; }
.trial-btn-danger-solid {
  background: #dc2626;
  color: #fff;
  border: 0;
  padding: 6px 12px;
  border-radius: 6px;
  cursor: pointer;
}
.trial-link-btn {
  background: none;
  border: 0;
  color: #2563eb;
  text-decoration: underline;
  cursor: pointer;
  font-size: 12px;
  padding: 0 4px;
}
.trial-diag-item {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  padding: 6px 8px;
  background: #fef2f2;
  border-radius: 6px;
  margin-bottom: 6px;
}
.trial-diag-code {
  font-weight: 700;
  color: #991b1b;
}
@media (prefers-reduced-motion: reduce) {
  .trial-drawer-panel {
    transition: none !important;
    animation: none !important;
  }
}
</style>
