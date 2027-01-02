<script setup lang="ts">
import { ref, watch } from 'vue'
import type { HandoffReviewItem, HandoffReviewSummary } from '../../../knowledge-ocean/composition/handoff-proposal'

const props = defineProps<{
  review: HandoffReviewSummary
  busy?: boolean
  submitError?: string
}>()

const emit = defineEmits<{
  close: []
  recheck: []
  locate: [payload: { stepId: string; parameterKey?: string }]
  submit: [payload: { humanConfirmed: boolean; lastLocatedStepId?: string | null }]
}>()

const humanConfirmed = ref(false)
const lastLocatedStepId = ref<string | null>(null)
const expandedStepIds = ref<Record<string, boolean>>({})

// Reset explicit human confirmation whenever proposal identity, content digest, scope, revision, rules, graph, catalog, or counts change.
// Locating another step within the SAME reviewed content keeps proposalId/contentDigest unchanged and preserves humanConfirmed.
watch(
  () =>
    `${props.review.proposal.proposalId}:${props.review.proposal.contentDigest}:${props.review.proposal.scopeToken}:${props.review.proposal.sourceRevision}:${props.review.proposal.graphContentId}:${props.review.proposal.rulesVersion}:${props.review.proposal.catalogSignature}:${props.review.blockingCount}:${props.review.reviewCount}`,
  () => {
    humanConfirmed.value = false
  },
)

function toggleStepDetail(stepId: string): void {
  expandedStepIds.value = {
    ...expandedStepIds.value,
    [stepId]: !expandedStepIds.value[stepId],
  }
}

function onLocateItem(item: HandoffReviewItem): void {
  if (!item.stepId) return
  lastLocatedStepId.value = item.stepId
  emit('locate', { stepId: item.stepId, parameterKey: item.parameterKey })
}

function onLocateStep(stepId: string): void {
  lastLocatedStepId.value = stepId
  emit('locate', { stepId })
}

function onSubmit(): void {
  if (!props.review.canOpenTempEditor || !humanConfirmed.value || props.busy) return
  emit('submit', { humanConfirmed: true, lastLocatedStepId: lastLocatedStepId.value })
}
</script>

<template>
  <div
    class="ko-handoff-review"
    data-testid="ko-handoff-review"
    role="dialog"
    aria-label="交接检查抽屉"
  >
    <div class="ko-handoff-review-head">
      <div>
        <strong style="font-size:13px;color:#f0f6ff;">交接前核对（只读检查）</strong>
        <div style="font-size:10px;color:#94a3b8;margin-top:2px;">
          仅打开临时内存草稿 · 未保存 · 未执行
        </div>
      </div>
      <button
        type="button"
        class="ko-btn ko-btn-sm"
        data-testid="ko-handoff-close"
        aria-label="返回预演"
        @click="emit('close')"
      >返回预演</button>
    </div>

    <div class="ko-handoff-status-grid" data-testid="ko-handoff-status-grid">
      <div class="ko-handoff-stat">
        <span class="ko-handoff-stat-label">结构检查</span>
        <strong :class="review.blockingCount > 0 ? 'ko-text-err' : 'ko-text-ok'">{{ review.structuralStatusLabel }}</strong>
      </div>
      <div class="ko-handoff-stat">
        <span class="ko-handoff-stat-label">人工核对</span>
        <strong :class="review.reviewCount > 0 ? 'ko-text-warn' : 'ko-text-ok'">{{ review.reviewStatusLabel }}</strong>
      </div>
      <div class="ko-handoff-stat">
        <span class="ko-handoff-stat-label">已保存</span>
        <strong>{{ review.savedLabel }}</strong>
      </div>
      <div class="ko-handoff-stat">
        <span class="ko-handoff-stat-label">可执行</span>
        <strong>{{ review.executableLabel }}</strong>
      </div>
    </div>

    <div class="ko-handoff-counts" data-testid="ko-handoff-counts">
      <span><strong>{{ review.stepCount }} 个步骤 · {{ review.stepLinkCount }} 条连接 · {{ review.inputCount }} 个输入</strong></span>
      <span>待核对 <strong>{{ review.reviewCount }}</strong> 项</span>
      <span>阻断 <strong>{{ review.blockingCount }}</strong> 项</span>
    </div>

    <div class="ko-cap-banner" data-testid="ko-handoff-artifact-notice" style="font-size:11px;line-height:1.45;">
      {{ review.artifactOnlyNotice }}
    </div>

    <div
      v-if="submitError"
      class="ko-error-banner"
      data-testid="ko-handoff-submit-error"
      role="alert"
      style="font-size:11px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;"
    >
      <span>{{ submitError }}</span>
      <button
        type="button"
        class="ko-btn ko-btn-sm"
        data-testid="ko-handoff-recheck"
        @click="emit('recheck')"
      >重新检查</button>
    </div>

    <div class="ko-handoff-scroll">
      <section v-if="review.blockingItems.length > 0" class="ko-handoff-section" data-testid="ko-handoff-blocking-list">
        <div class="ko-section-label ko-text-err">阻断项（{{ review.blockingItems.length }}，需返回预演修正）</div>
        <button
          v-for="item in review.blockingItems"
          :key="item.id"
          type="button"
          class="ko-handoff-item is-blocking"
          :data-testid="`ko-handoff-item-${item.code}`"
          :disabled="!item.stepId"
          @click="onLocateItem(item)"
        >
          <div class="ko-handoff-item-title">
            <span class="ko-badge-err">阻断</span>
            <span>{{ item.stepTitle ? `「${item.stepTitle}」` : '' }}{{ item.message }}</span>
          </div>
          <div v-if="item.remedy" class="ko-handoff-item-remedy">建议：{{ item.remedy }}</div>
          <div v-if="item.stepId" class="ko-handoff-item-locate">点击定位到步骤并高亮路径</div>
        </button>
      </section>

      <section v-if="review.reviewItems.length > 0" class="ko-handoff-section" data-testid="ko-handoff-review-list">
        <div class="ko-section-label ko-text-warn">待人工核对项（{{ review.reviewItems.length }}）</div>
        <button
          v-for="item in review.reviewItems"
          :key="item.id"
          type="button"
          class="ko-handoff-item is-review"
          :data-testid="`ko-handoff-item-${item.code}`"
          :disabled="!item.stepId"
          @click="onLocateItem(item)"
        >
          <div class="ko-handoff-item-title">
            <span class="ko-badge-cond">核对</span>
            <span>{{ item.stepTitle ? `「${item.stepTitle}」` : '' }}{{ item.message }}</span>
          </div>
          <div v-if="item.remedy" class="ko-handoff-item-remedy">建议：{{ item.remedy }}</div>
          <div v-if="item.stepId" class="ko-handoff-item-locate">点击定位到步骤并高亮路径</div>
        </button>
      </section>

      <section class="ko-handoff-section" data-testid="ko-handoff-steps">
        <div class="ko-section-label">步骤摘要（{{ review.stepSummaries.length }}）</div>
        <div
          v-for="s in review.stepSummaries"
          :key="s.stepId"
          class="ko-card ko-handoff-step-card"
          :class="{ 'is-error': s.status === 'blocked', 'is-review': s.status === 'review' }"
        >
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <strong style="font-size:12px;">{{ s.order }}. {{ s.title }}</strong>
            <span
              :class="s.status === 'blocked' ? 'ko-badge-err' : s.status === 'review' ? 'ko-badge-cond' : 'ko-badge-ok'"
            >{{ s.status === 'blocked' ? '阻断' : s.status === 'review' ? '待核对' : '通过' }}</span>
          </div>
          <div style="font-size:11px;color:#cbd5e1;">
            上游连线 {{ s.stepLinkCount }} · 输入引用 {{ s.inputRefCount }} · 常量 {{ s.constCount }}
          </div>
          <ul v-if="s.bindingLines?.length" style="margin:2px 0 2px 14px;padding:0;font-size:10px;color:#e2e8f0;line-height:1.45;">
            <li v-for="line in s.bindingLines" :key="line.parameterKey">{{ line.sentenceZh }}</li>
          </ul>
          <div style="font-size:10px;color:#94a3b8;">{{ s.note }}</div>
          <div style="display:flex;gap:6px;margin-top:2px;">
            <button
              type="button"
              class="ko-btn ko-btn-sm"
              @click="onLocateStep(s.stepId)"
            >定位步骤</button>
            <button
              type="button"
              class="ko-btn ko-btn-sm"
              @click="toggleStepDetail(s.stepId)"
            >{{ expandedStepIds[s.stepId] ? '收起技术标识' : '技术标识' }}</button>
          </div>
          <div v-if="expandedStepIds[s.stepId]" class="ko-mono" style="font-size:10px;margin-top:2px;">
            stepId={{ s.stepId }} · {{ s.capabilityId }}@v{{ s.capabilityVersion }} · type={{ s.operationType }} · maturity={{ s.maturity }}
          </div>
        </div>
      </section>
    </div>

    <div class="ko-handoff-footer">
      <label class="ko-handoff-confirm" data-testid="ko-handoff-confirm-label">
        <input
          v-model="humanConfirmed"
          type="checkbox"
          data-testid="ko-handoff-confirm-checkbox"
          :disabled="!review.canOpenTempEditor || busy"
        />
        <span>我已核对以上结构与提示，知悉本次仅打开临时草稿（不会保存、不会执行）</span>
      </label>
      <div style="display:flex;gap:8px;justify-content:flex-end;">
        <button
          type="button"
          class="ko-btn ko-btn-sm"
          data-testid="ko-handoff-cancel"
          @click="emit('close')"
        >返回预演</button>
        <button
          type="button"
          class="ko-btn ko-btn-sm is-active"
          data-testid="ko-handoff-submit"
          :disabled="!review.canOpenTempEditor || !humanConfirmed || busy"
          @click="onSubmit"
        >{{ busy ? '校验并打开中…' : '在编辑器中打开临时草稿' }}</button>
      </div>
    </div>
  </div>
</template>
