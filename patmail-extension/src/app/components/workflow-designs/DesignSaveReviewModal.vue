<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { SaveReviewState } from '../../composables/usePersonalDesigns'
import type { DesignValidationIssue } from '../../../workflow/designs/contracts'

const props = defineProps<{
  state: SaveReviewState
}>()

const emit = defineEmits<{
  close: []
  confirm: []
  'update:humanConfirmed': [value: boolean]
  'update:title': [value: string]
  'update:description': [value: string]
  'locate-issue': [issue: DesignValidationIssue]
  'open-design': [designId: string]
  'back-to-ocean': []
}>()

const titleInput = ref<HTMLInputElement | null>(null)
let previouslyFocusedEl: HTMLElement | null = null

const isSaved = computed(() => Boolean(props.state.savedHead))
const isUnchanged = computed(
  () => props.state.mode === 'append' && props.state.diff !== null && !props.state.diff.hasSemanticChanges,
)
const canSubmit = computed(() => {
  if (props.state.submitting || isSaved.value || isUnchanged.value) return false
  if (!props.state.validation?.canSave) return false
  return props.state.humanConfirmed
})
const nextVersionLabel = computed(() => {
  if (props.state.mode === 'create' || props.state.mode === 'save_as_new') return 'v1'
  return `v${(props.state.expectedHeadVersion ?? 1) + 1}`
})
const confirmButtonLabel = computed(() => {
  if (props.state.submitting) return '正在保存…'
  if (props.state.mode === 'save_as_new') return '另存为新设计 v1'
  return `保存为 ${nextVersionLabel.value}`
})

const keySources = computed(() => {
  const steps = props.state.candidate?.steps ?? []
  const byId = new Map(steps.map(s => [s.stepId, s.title]))
  const lines: Array<{ id: string; text: string }> = []
  for (const step of steps) {
    for (const [paramKey, b] of Object.entries(step.bindings)) {
      if (b.source === 'step') {
        lines.push({
          id: `${step.stepId}:${paramKey}`,
          text: `「${step.title}」.${paramKey} ← ${byId.get(b.stepId) ?? b.stepId}.${b.path}`,
        })
      } else if (b.source === 'input') {
        lines.push({
          id: `${step.stepId}:${paramKey}`,
          text: `「${step.title}」.${paramKey} ← 输入 ${b.name}`,
        })
      }
    }
  }
  return lines.slice(0, 12)
})

function onKeyDown(ev: KeyboardEvent): void {
  if (!props.state.open) return
  if (ev.key === 'Escape' && !props.state.submitting) {
    ev.preventDefault()
    emit('close')
  }
}

watch(
  () => props.state.open,
  open => {
    if (open) {
      previouslyFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
      void nextTick(() => titleInput.value?.focus())
    } else if (previouslyFocusedEl) {
      const target = previouslyFocusedEl
      previouslyFocusedEl = null
      void nextTick(() => {
        if (target.isConnected) target.focus()
      })
    }
  },
)

onMounted(() => {
  window.addEventListener('keydown', onKeyDown)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeyDown)
})
</script>

<template>
  <div
    v-if="state.open"
    class="wfd-modal-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label="保存为个人设计确认"
    data-testid="design-save-review-modal"
  >
    <div class="card wfd-modal-card">
      <header class="wfd-modal-head">
        <h3>
          {{
            isSaved
              ? `已保存为 v${state.savedHead?.headVersion}`
              : state.mode === 'save_as_new'
                ? '另存为新设计'
                : state.mode === 'append'
                  ? `保存新版本（${nextVersionLabel}）`
                  : '保存为个人设计'
          }}
        </h3>
        <button
          type="button"
          class="ghost"
          :disabled="state.submitting"
          data-testid="design-save-cancel"
          @click="emit('close')"
        >关闭</button>
      </header>

      <div v-if="isSaved" class="wfd-saved-banner" role="status" data-testid="design-save-success">
        <p class="wfd-saved-title">
          {{ state.savedStatus === 'unchanged' ? '内容未变化，未新增空版本。' : `已保存为 v${state.savedHead?.headVersion}（仅设计 · 暂不可运行）` }}
        </p>
        <p class="hint">仅保存在当前浏览器的当前知易通账号下；清除扩展数据会丢失本地历史。</p>
        <div class="flow-actions">
          <button
            v-if="state.savedHead"
            type="button"
            class="workflow-button workflow-button-primary"
            data-testid="design-save-open-btn"
            @click="emit('open-design', state.savedHead.designId)"
          >打开设计</button>
          <button
            type="button"
            class="ghost"
            data-testid="design-save-back-ocean"
            @click="emit('back-to-ocean')"
          >返回知识海洋</button>
          <button type="button" class="ghost" @click="emit('close')">留在当前页面</button>
        </div>
      </div>

      <template v-else>
        <div class="wfd-form-grid">
          <label class="wfd-field">
            <span>设计名称</span>
            <input
              ref="titleInput"
              type="text"
              maxlength="80"
              data-testid="design-save-title-input"
              :value="state.title"
              :disabled="state.submitting"
              @input="emit('update:title', ($event.target as HTMLInputElement).value)"
            />
          </label>
          <label class="wfd-field">
            <span>说明（可选）</span>
            <input
              type="text"
              maxlength="240"
              data-testid="design-save-desc-input"
              placeholder="简短说明这条设计的用途"
              :value="state.description"
              :disabled="state.submitting"
              @input="emit('update:description', ($event.target as HTMLInputElement).value)"
            />
          </label>
        </div>

        <div class="wfd-summary-grid">
          <div><b>步骤数：</b>{{ state.candidate?.steps.length ?? 0 }}</div>
          <div><b>声明输入：</b>{{ state.candidate?.inputs.length ?? 0 }}</div>
          <div><b>目标版本：</b>仅设计 · {{ nextVersionLabel }}</div>
          <div><b>可运行：</b>否（暂不支持执行）</div>
        </div>

        <p v-if="isUnchanged" class="hint" role="status" data-testid="design-save-unchanged">
          没有需要保存的修改（内容摘要与当前版本一致）。
        </p>

        <section v-if="state.diff && state.diff.hasSemanticChanges" class="wfd-section">
          <h4>相对 {{ state.diff.fromLabel }} 的变化（{{ state.diff.summaryCounts.total }} 项）</h4>
          <ul class="wfd-list">
            <li v-for="item in state.diff.items" :key="item.id">{{ item.summaryZh }}</li>
          </ul>
        </section>

        <section v-if="keySources.length > 0" class="wfd-section">
          <h4>关键参数来源</h4>
          <ul class="wfd-list">
            <li v-for="line in keySources" :key="line.id">{{ line.text }}</li>
          </ul>
        </section>

        <section
          v-if="(state.validation?.blockingItems.length ?? 0) > 0"
          class="wfd-section wfd-blocking"
          role="alert"
          data-testid="design-save-blockers"
        >
          <h4>存在阻断项，暂无法保存（{{ state.validation?.blockingItems.length }} 项）</h4>
          <ul class="wfd-list">
            <li v-for="issue in state.validation?.blockingItems" :key="issue.id">
              <span>{{ issue.message }}</span>
              <button
                v-if="issue.stepId"
                type="button"
                class="flow-text"
                @click="emit('locate-issue', issue)"
              >定位问题</button>
            </li>
          </ul>
        </section>

        <section
          v-if="(state.validation?.reviewItems.length ?? 0) > 0"
          class="wfd-section wfd-review"
          data-testid="design-save-reviews"
        >
          <h4>待核对项（{{ state.validation?.reviewItems.length }} 项）</h4>
          <ul class="wfd-list">
            <li v-for="issue in state.validation?.reviewItems" :key="issue.id">
              <span>{{ issue.message }}</span>
              <button
                v-if="issue.stepId"
                type="button"
                class="flow-text"
                @click="emit('locate-issue', issue)"
              >定位问题</button>
            </li>
          </ul>
        </section>

        <p class="wfd-scope-note">
          仅保存在当前浏览器的当前知易通账号下。保存后可编辑和比较版本，暂不能运行。清除扩展数据将丢失本地历史记录。
        </p>

        <label class="wfd-confirm-check">
          <input
            type="checkbox"
            data-testid="design-save-confirm-checkbox"
            :checked="state.humanConfirmed"
            :disabled="!state.validation?.canSave || state.submitting || isUnchanged"
            @change="emit('update:humanConfirmed', ($event.target as HTMLInputElement).checked)"
          />
          <span>我已核对名称、步骤、输入与参数来源，确认保存为仅设计版本</span>
        </label>

        <p v-if="state.error" class="workflow-alarm" role="alert" data-testid="design-save-error">{{ state.error }}</p>

        <footer class="flow-actions wfd-modal-foot">
          <button
            type="button"
            class="ghost"
            :disabled="state.submitting"
            @click="emit('close')"
          >取消</button>
          <button
            type="button"
            class="workflow-button workflow-button-primary"
            :disabled="!canSubmit"
            data-testid="design-save-confirm-btn"
            @click="emit('confirm')"
          >{{ confirmButtonLabel }}</button>
        </footer>
      </template>
    </div>
  </div>
</template>

<style scoped>
.wfd-modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1200;
  padding: 16px;
}
.wfd-modal-card {
  width: min(680px, 100%);
  max-height: min(88vh, 820px);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 18px;
}
.wfd-modal-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.wfd-modal-head h3 {
  margin: 0;
  font-size: 16px;
}
.wfd-form-grid {
  display: grid;
  gap: 10px;
}
.wfd-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}
.wfd-summary-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px;
  font-size: 12px;
  padding: 10px;
  border-radius: 8px;
  background: var(--surface-subtle, rgba(15, 23, 42, 0.04));
}
.wfd-section {
  font-size: 12px;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle, rgba(15, 23, 42, 0.12));
}
.wfd-section h4 {
  margin: 0 0 6px;
  font-size: 13px;
}
.wfd-blocking {
  border-color: #dc2626;
}
.wfd-review {
  border-color: #d97706;
}
.wfd-list {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.wfd-scope-note {
  font-size: 12px;
  margin: 0;
  opacity: 0.85;
}
.wfd-confirm-check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  cursor: pointer;
}
.wfd-modal-foot {
  justify-content: flex-end;
}
.wfd-saved-banner {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.wfd-saved-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}
</style>
