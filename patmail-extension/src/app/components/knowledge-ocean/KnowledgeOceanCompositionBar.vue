<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import type {
  CompositionOverlayStep,
  DraftState,
  PreviewAssessment,
  RemoveStepPreview,
} from '../../../knowledge-ocean/composition/types'

const props = defineProps<{
  draft: DraftState
  assessment: PreviewAssessment
  overlaySteps: readonly CompositionOverlayStep[]
  selectedStepId: string | null
  heldStepId: string | null
  cameraFocused?: boolean
  handoffEnabled?: boolean
  moveError?: string | null
  pendingRemove?: { stepId: string; preview: RemoveStepPreview } | null
}>()

const emit = defineEmits<{
  'select-step': [stepId: string]
  'hold-step': [stepId: string]
  'release-step': []
  'move-step': [stepId: string, targetIndex: number]
  'duplicate-step': [stepId: string]
  'remove-step': [stepId: string]
  'confirm-remove': [stepId: string]
  'cancel-remove': []
  'clear-move-error': []
  'toggle-focus': []
  'open-handoff': []
  undo: []
  redo: []
  exit: []
}>()

const collapsed = ref(false)
const stepsRowRef = ref<HTMLElement | null>(null)

function onStepKeyDown(stepId: string, idx: number, ev: KeyboardEvent): void {
  if (ev.altKey && ev.key === 'ArrowLeft') {
    ev.preventDefault()
    if (idx > 0) emit('move-step', stepId, idx - 1)
  } else if (ev.altKey && ev.key === 'ArrowRight') {
    ev.preventDefault()
    if (idx < props.overlaySteps.length - 1) emit('move-step', stepId, idx + 1)
  } else if (ev.code === 'Space') {
    ev.preventDefault()
    emit('hold-step', stepId)
  } else if (ev.key === 'Enter') {
    ev.preventDefault()
    emit('select-step', stepId)
  }
}

function onStepKeyUp(ev: KeyboardEvent): void {
  if (ev.code === 'Space') {
    ev.preventDefault()
    emit('release-step')
  }
}

function onStepBlur(): void {
  if (props.heldStepId) {
    emit('release-step')
  }
}

// Keep selected step scrolled into view inside horizontal step strip
watch(
  () => props.selectedStepId,
  stepId => {
    if (!stepId || !stepsRowRef.value) return
    void nextTick(() => {
      const btn = stepsRowRef.value?.querySelector(`[data-testid="ko-composition-step-${stepId}"]`) as HTMLElement | null
      btn?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    })
  },
)
</script>

<template>
  <div class="ko-composition-bar" data-testid="ko-composition-bar" role="region" aria-label="组合预演步骤栏">
    <div class="ko-composition-bar-head">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span class="ko-badge-cond" data-testid="ko-composition-legend">组合预演 · 未执行</span>
        <span style="font-size:10px;color:#94a3b8;">
          {{ draft.steps.length }} 步骤 · 候选/虚线 · 预演/实线 · 待核对/? · 不兼容/×
        </span>
      </div>
      <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;">
        <button
          type="button"
          class="ko-btn ko-btn-sm"
          :class="{ 'is-active': cameraFocused }"
          data-testid="ko-composition-focus-toggle"
          :disabled="overlaySteps.length === 0"
          @click="emit('toggle-focus')"
        >{{ cameraFocused ? '回到全景' : '聚焦预演' }}</button>
        <button
          type="button"
          class="ko-btn ko-btn-sm"
          data-testid="ko-composition-undo"
          :disabled="draft.past.length === 0"
          @click="emit('undo')"
        >撤销</button>
        <button
          type="button"
          class="ko-btn ko-btn-sm"
          data-testid="ko-composition-redo"
          :disabled="draft.future.length === 0"
          @click="emit('redo')"
        >重做</button>
        <button
          v-if="handoffEnabled"
          type="button"
          class="ko-btn ko-btn-sm is-active"
          style="margin-left:8px;"
          data-testid="ko-composition-open-handoff"
          :disabled="draft.steps.length === 0"
          :title="draft.steps.length === 0 ? '请先加入至少 1 个能力步骤后再交接检查' : '检查当前预演并可打开临时编辑草稿'"
          @click="emit('open-handoff')"
        >检查并交给编辑器</button>
        <span
          v-if="handoffEnabled && draft.steps.length === 0"
          data-testid="ko-composition-handoff-disabled-reason"
          style="font-size:10px;color:#94a3b8;margin-left:2px;"
        >需至少 1 步</span>
        <button type="button" class="ko-btn ko-btn-sm" @click="collapsed = !collapsed">
          {{ collapsed ? '展开步骤' : '收起步骤' }}
        </button>
        <button
          type="button"
          class="ko-btn ko-btn-sm ko-btn-back"
          data-testid="ko-composition-exit"
          @click="emit('exit')"
        >结束预演</button>
      </div>
    </div>

    <div
      v-if="moveError"
      class="ko-error-banner"
      data-testid="ko-composition-move-error"
      role="alert"
      style="margin-top:4px;display:flex;justify-content:space-between;align-items:center;gap:6px;font-size:11px;"
    >
      <span>{{ moveError }}</span>
      <button type="button" class="ko-btn ko-btn-sm" @click="emit('clear-move-error')">知道了</button>
    </div>

    <div
      v-if="pendingRemove"
      class="ko-cap-banner"
      data-testid="ko-composition-remove-confirm"
      role="alert"
      style="margin-top:4px;display:flex;justify-content:space-between;align-items:center;gap:6px;font-size:11px;"
    >
      <span>{{ pendingRemove.preview.summary }}</span>
      <span style="display:flex;gap:6px;flex-shrink:0;">
        <button
          type="button"
          class="ko-btn ko-btn-sm ko-btn-back"
          data-testid="ko-composition-confirm-remove"
          @click="emit('confirm-remove', pendingRemove.stepId)"
        >确认移除</button>
        <button
          type="button"
          class="ko-btn ko-btn-sm is-active"
          data-testid="ko-composition-cancel-remove"
          @click="emit('cancel-remove')"
        >取消</button>
      </span>
    </div>

    <div v-show="!collapsed" ref="stepsRowRef" class="ko-composition-steps-row">
      <div v-if="overlaySteps.length === 0" style="font-size:11px;color:#94a3b8;">
        尚未加入步骤：从左侧「能力」栏点击「加入预演」。
      </div>
      <div
        v-for="(s, idx) in overlaySteps"
        :key="s.stepId"
        class="ko-composition-step-chip"
        :class="{
          'is-selected': selectedStepId === s.stepId,
          'is-held': heldStepId === s.stepId,
          'is-error': s.status === 'error' || s.status === 'blocked',
          'is-review': s.status === 'review',
        }"
      >
        <button
          type="button"
          class="ko-composition-step-btn"
          :data-testid="`ko-composition-step-${s.stepId}`"
          @click="emit('select-step', s.stepId)"
          @pointerdown="emit('hold-step', s.stepId)"
          @pointerup="emit('release-step')"
          @pointercancel="emit('release-step')"
          @lostpointercapture="emit('release-step')"
          @pointerleave="emit('release-step')"
          @blur="onStepBlur"
          @keydown="onStepKeyDown(s.stepId, idx, $event)"
          @keyup="onStepKeyUp"
        >
          <span class="ko-step-num">{{ s.order }}</span>
          <span>{{ s.title }}</span>
          <span v-if="!s.hasGraphAnchor" class="ko-badge-count" title="当前视图无图谱坐标">仅步骤栏</span>
          <span v-if="s.status === 'error' || s.status === 'blocked'" class="ko-badge-err">×</span>
          <span v-else-if="s.status === 'review'" class="ko-badge-cond">?</span>
        </button>
        <span class="ko-composition-step-actions">
          <button
            type="button"
            class="ko-btn ko-btn-sm"
            :disabled="idx === 0"
            title="左移"
            aria-label="左移"
            :data-testid="`ko-composition-move-left-${s.stepId}`"
            @click.stop="emit('move-step', s.stepId, idx - 1)"
          >←</button>
          <button
            type="button"
            class="ko-btn ko-btn-sm"
            :disabled="idx === overlaySteps.length - 1"
            title="右移"
            aria-label="右移"
            :data-testid="`ko-composition-move-right-${s.stepId}`"
            @click.stop="emit('move-step', s.stepId, idx + 1)"
          >→</button>
          <button
            type="button"
            class="ko-btn ko-btn-sm"
            title="复制步骤"
            aria-label="复制步骤"
            :data-testid="`ko-composition-dup-${s.stepId}`"
            @click.stop="emit('duplicate-step', s.stepId)"
          >⧉</button>
          <button
            type="button"
            class="ko-btn ko-btn-sm"
            title="移除步骤"
            aria-label="移除步骤"
            :data-testid="`ko-composition-remove-${s.stepId}`"
            @click.stop="emit('remove-step', s.stepId)"
          >×</button>
        </span>
      </div>
    </div>
  </div>
</template>
