<script setup lang="ts">
import { computed } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import {
  EASY_FLOW_URGENCY_OPTIONS,
  type WorkflowSubmitSelectOption,
} from '../../workflow/submit-flow'

const props = withDefaults(
  defineProps<{
    autoSubmit: boolean
    autoSubmitLabel?: string
    reviewerId: string
    reviewerLabel?: string
    reviewerOptions: readonly WorkflowSubmitSelectOption[]
    reviewerPlaceholder?: string
    urgencyId: string
    urgencyLabel?: string
    urgencyOptions?: readonly WorkflowSubmitSelectOption[]
    showRemark?: boolean
    remark?: string
    remarkPlaceholder?: string
    disabled?: boolean
  }>(),
  {
    autoSubmitLabel: '保存后自动提审',
    reviewerLabel: '提审审核人',
    reviewerPlaceholder: '选择审核人',
    urgencyLabel: '紧急程度',
    urgencyOptions: () => EASY_FLOW_URGENCY_OPTIONS,
    showRemark: true,
    remark: '',
    remarkPlaceholder: '提审备注（选填）',
    disabled: false,
  }
)

const emit = defineEmits<{
  'update:autoSubmit': [value: boolean]
  'update:reviewerId': [value: string]
  'update:urgencyId': [value: string]
  'update:remark': [value: string]
  'open-reviewers': []
}>()

const mutableReviewerOptions = computed(() => props.reviewerOptions.map(o => ({ ...o })))
const mutableUrgencyOptions = computed(() => props.urgencyOptions.map(o => ({ ...o })))

function onToggleAutoSubmit(event: Event): void {
  const target = event.target as HTMLInputElement | null
  emit('update:autoSubmit', Boolean(target?.checked))
}

function onRemarkInput(event: Event): void {
  const target = event.target as HTMLInputElement | null
  emit('update:remark', target?.value ?? '')
}
</script>

<template>
  <div class="wf-submit-bar">
    <label class="wf-submit-check" :class="{ 'is-disabled': disabled }">
      <input
        type="checkbox"
        :checked="autoSubmit"
        :disabled="disabled"
        @change="onToggleAutoSubmit"
      >
      <span>{{ autoSubmitLabel }}</span>
    </label>

    <slot name="extra-checks" />

    <div class="wf-submit-field wf-submit-reviewer">
      <span class="wf-submit-label">{{ reviewerLabel }}</span>
      <ThemeSelect
        :model-value="reviewerId"
        :options="mutableReviewerOptions"
        :placeholder="reviewerPlaceholder"
        :disabled="disabled"
        :aria-label="reviewerLabel"
        @update:model-value="v => emit('update:reviewerId', String(v))"
        @open="emit('open-reviewers')"
      />
    </div>

    <div class="wf-submit-field wf-submit-urgency">
      <span class="wf-submit-label">{{ urgencyLabel }}</span>
      <ThemeSelect
        :model-value="urgencyId"
        :options="mutableUrgencyOptions"
        :disabled="disabled"
        :aria-label="urgencyLabel"
        @update:model-value="v => emit('update:urgencyId', String(v))"
      />
    </div>

    <input
      v-if="showRemark"
      type="text"
      class="wf-submit-remark"
      :value="remark"
      :disabled="disabled"
      :placeholder="remarkPlaceholder"
      @input="onRemarkInput"
    >

    <div v-if="$slots.actions" class="wf-submit-actions">
      <slot name="actions" />
    </div>
  </div>
</template>

<style scoped>
.wf-submit-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 12px;
  padding: 9px 12px;
  border: 1px solid var(--border, #f2dce6);
  border-radius: 10px;
  background: #fff9fc;
  font-size: 12.5px;
}

.wf-submit-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink, #4a3140);
  white-space: nowrap;
  cursor: pointer;
}

.wf-submit-check.is-disabled {
  opacity: 0.65;
  cursor: not-allowed;
}

.wf-submit-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.wf-submit-label {
  font-size: 12px;
  color: var(--muted, #7d6272);
  white-space: nowrap;
}

.wf-submit-reviewer {
  flex: 0 1 240px;
  min-width: 190px;
}

.wf-submit-reviewer :deep(.theme-select) {
  flex: 1 1 auto;
  min-width: 0;
}

.wf-submit-urgency {
  flex: 0 0 auto;
}

.wf-submit-urgency :deep(.theme-select) {
  width: 96px;
  min-width: 0;
}

.wf-submit-bar :deep(.theme-select-trigger) {
  min-width: 0;
  height: 32px;
  padding: 0 26px 0 10px;
  font-size: 12.5px;
}

.wf-submit-remark {
  flex: 1 1 180px;
  min-width: 150px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border, #ebd5df);
  border-radius: 8px;
  font-size: 12.5px;
  background: #fff;
  color: var(--ink, #4a3140);
  outline: none;
  box-sizing: border-box;
  transition: border-color 0.15s, box-shadow 0.15s;
}

.wf-submit-remark:focus {
  border-color: var(--accent, #e45b86);
  box-shadow: 0 0 0 2px rgba(228, 91, 134, 0.12);
}

.wf-submit-remark:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.wf-submit-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}
</style>
