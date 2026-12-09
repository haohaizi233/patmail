<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import ThemeSelect from '../../../shell/components/ThemeSelect.vue'
import { resolveTemplateMatch } from '../../../workflow/templates/matcher'
import { defaultDynamicRules } from '../../../workflow/templates/schema'
import type {
  TemplateLandingView,
  TemplateMode,
  WorkspaceTemplate,
} from '../../../workflow/templates/types'
import type { WorkflowRegistry } from '../../../workflow/registry/types'

const props = defineProps<{
  modelValue: WorkspaceTemplate
  registry: WorkflowRegistry
  customers: readonly { id: string; name: string }[]
  readonly?: boolean
}>()

const emit = defineEmits<{
  save: [template: WorkspaceTemplate]
  cancel: []
}>()

function cloneTemplate(tpl: WorkspaceTemplate): WorkspaceTemplate {
  return JSON.parse(JSON.stringify(tpl)) as WorkspaceTemplate
}

const draft = ref<WorkspaceTemplate>(cloneTemplate(props.modelValue))
watch(
  () => props.modelValue,
  next => {
    draft.value = cloneTemplate(next)
  },
  { deep: true }
)

const modeOptions: { value: TemplateMode; label: string }[] = [
  { value: 'snapshot', label: '静态快照模板' },
  { value: 'dynamic', label: '动态规则模板' },
]

const landingOptions: { value: TemplateLandingView; label: string }[] = [
  { value: 'workspace', label: '我的工作台' },
  { value: 'classic', label: '平铺所有' },
  { value: 'all', label: '全部工具' },
  { value: 'favorites', label: '我的收藏' },
]

const tagsInput = computed({
  get: () => draft.value.tags.join(', '),
  set: (val: string) => {
    draft.value.tags = val.split(/[,，]/).map(s => s.trim()).filter(Boolean)
  },
})

const rolesInput = computed({
  get: () => draft.value.applicableRoles.join(', '),
  set: (val: string) => {
    draft.value.applicableRoles = val.split(/[,，]/).map(s => s.trim()).filter(Boolean)
  },
})

function ensureRules() {
  if (!draft.value.rules) draft.value.rules = defaultDynamicRules()
  return draft.value.rules
}

function toggleArrayItem(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter(x => x !== id) : [...list, id]
}

function onModeChange(mode: TemplateMode): void {
  draft.value.mode = mode
  if (mode === 'dynamic' && !draft.value.rules) {
    draft.value.rules = defaultDynamicRules()
  }
}

const preview = computed(() => resolveTemplateMatch(draft.value, props.registry))
const workflowMap = computed(() => new Map(props.registry.workflows.map(w => [w.metadata.id, w.metadata.title])))
const categoryMap = computed(() => new Map(props.registry.categories.map(c => [c.id, c.name])))

function titleOf(id: string): string {
  return workflowMap.value.get(id) ?? `${id}（缺失）`
}
</script>

<template>
  <div class="wft-editor">
    <div class="wft-editor-form">
      <div class="wft-grid-2">
        <label class="workflow-field-stack">
          <span>模板名称</span>
          <input v-model="draft.name" type="text" class="wft-input" :disabled="readonly" maxlength="80" required>
        </label>
        <label class="workflow-field-stack">
          <span>模板模式</span>
          <ThemeSelect
            :model-value="draft.mode"
            :options="modeOptions"
            :disabled="readonly"
            aria-label="模板模式"
            @update:model-value="val => onModeChange(val as TemplateMode)"
          />
        </label>
      </div>

      <label class="workflow-field-stack">
        <span>模板描述</span>
        <input v-model="draft.description" type="text" class="wft-input" :disabled="readonly" maxlength="300">
      </label>

      <div class="wft-grid-2">
        <label class="workflow-field-stack">
          <span>业务领域</span>
          <input v-model="draft.domain" type="text" class="wft-input" :disabled="readonly" maxlength="60">
        </label>
        <label class="workflow-field-stack">
          <span>默认进入视图</span>
          <ThemeSelect
            v-model="draft.layout.preferredLandingView"
            :options="landingOptions"
            :disabled="readonly"
            aria-label="默认进入视图"
          />
        </label>
      </div>

      <div class="wft-grid-2">
        <label class="workflow-field-stack">
          <span>适用岗位（逗号分隔）</span>
          <input v-model="rolesInput" type="text" class="wft-input" :disabled="readonly">
        </label>
        <label class="workflow-field-stack">
          <span>自定义标签（逗号分隔）</span>
          <input v-model="tagsInput" type="text" class="wft-input" :disabled="readonly">
        </label>
      </div>

      <div v-if="draft.mode === 'dynamic'" class="wft-rule-box">
        <h4>动态匹配规则（仅声明式筛选）</h4>
        <div class="wft-chip-picker">
          <span class="wft-sub-label">匹配客户：</span>
          <button
            v-for="cust in customers"
            :key="cust.id"
            type="button"
            class="workflow-button"
            :aria-pressed="(draft.rules?.customerIds ?? []).includes(cust.id)"
            :disabled="readonly"
            @click="ensureRules().customerIds = toggleArrayItem(ensureRules().customerIds, cust.id)"
          >{{ cust.name }}</button>
        </div>
        <div class="wft-chip-picker">
          <span class="wft-sub-label">匹配分类：</span>
          <button
            v-for="cat in registry.categories"
            :key="cat.id"
            type="button"
            class="workflow-button"
            :aria-pressed="(draft.rules?.categoryIds ?? []).includes(cat.id)"
            :disabled="readonly"
            @click="ensureRules().categoryIds = toggleArrayItem(ensureRules().categoryIds, cat.id)"
          >{{ cat.name }}</button>
        </div>
        <div class="wft-chip-picker">
          <span class="wft-sub-label">明确排除：</span>
          <button
            v-for="wf in registry.workflows"
            :key="`ex-${wf.metadata.id}`"
            type="button"
            class="workflow-button"
            :aria-pressed="(draft.rules?.excludeWorkflowIds ?? []).includes(wf.metadata.id)"
            :disabled="readonly"
            @click="ensureRules().excludeWorkflowIds = toggleArrayItem(ensureRules().excludeWorkflowIds, wf.metadata.id)"
          >{{ wf.metadata.title }}</button>
        </div>
      </div>

      <div class="wft-chip-picker">
        <span class="wft-sub-label">置顶工作流：</span>
        <button
          v-for="wf in registry.workflows"
          :key="`pin-${wf.metadata.id}`"
          type="button"
          class="workflow-button"
          :aria-pressed="draft.layout.pinnedWorkflowIds.includes(wf.metadata.id)"
          :disabled="readonly"
          @click="draft.layout.pinnedWorkflowIds = toggleArrayItem(draft.layout.pinnedWorkflowIds, wf.metadata.id)"
        >{{ wf.metadata.title }}</button>
      </div>

      <div class="wft-toggles">
        <label class="workflow-toggle-pill">
          <input v-model="draft.layout.showRecent" type="checkbox" :disabled="readonly">
          <span>显示最近使用</span>
        </label>
        <label class="workflow-toggle-pill">
          <input v-model="draft.layout.showRecommendations" type="checkbox" :disabled="readonly">
          <span>显示常用推荐</span>
        </label>
      </div>

      <div class="workflow-actions">
        <button type="button" class="workflow-button" @click="emit('cancel')">返回列表</button>
        <button v-if="!readonly" type="button" class="workflow-button workflow-button-primary" :disabled="!draft.name.trim()" @click="emit('save', cloneTemplate(draft))">保存模板</button>
      </div>
    </div>

    <aside class="wft-editor-preview" aria-label="模板即时预览">
      <h4>即时布局预览（不影响当前工作台）</h4>
      <p class="wft-meta">模式：{{ draft.mode === 'dynamic' ? '动态规则' : '静态快照' }} · 默认视图：{{ landingOptions.find(o => o.value === draft.layout.preferredLandingView)?.label }}</p>
      <div class="wft-preview-block">
        <strong>置顶工具（{{ preview.resolvedLayout.pinnedWorkflowIds.length }}）</strong>
        <p>{{ preview.resolvedLayout.pinnedWorkflowIds.map(titleOf).join('、') || '无' }}</p>
      </div>
      <div class="wft-preview-block">
        <strong>分类顺序</strong>
        <p>{{ preview.resolvedLayout.categoryOrder.map(id => categoryMap.get(id) ?? id).join(' → ') || '系统默认' }}</p>
      </div>
      <div class="wft-preview-block">
        <strong>匹配工具（{{ preview.matchedWorkflowIds.length }}）</strong>
        <p>{{ preview.matchedWorkflowIds.map(titleOf).join('、') || '无' }}</p>
      </div>
      <p v-if="preview.missingWorkflowIds.length" class="workflow-alarm">
        缺失工作流引用：{{ preview.missingWorkflowIds.join('、') }}
      </p>
    </aside>
  </div>
</template>
