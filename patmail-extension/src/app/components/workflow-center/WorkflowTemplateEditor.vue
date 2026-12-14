<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import ThemeSelect from '../../../shell/components/ThemeSelect.vue'
import { WORKFLOW_ROLES, type WorkflowRoleId } from '../../../workflow/registry/taxonomy'
import { resolveTemplateMatch } from '../../../workflow/templates/matcher'
import { defaultDynamicRules } from '../../../workflow/templates/schema'
import type {
  TemplateLandingView,
  TemplateMode,
  TemplateSortMode,
  TemplateUpdatePolicy,
  WorkspaceTemplate,
} from '../../../workflow/templates/types'
import type { WorkflowOperationType, WorkflowRegistry, WorkflowSource } from '../../../workflow/registry/types'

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

const sortOptions: { value: TemplateSortMode; label: string }[] = [
  { value: 'personal', label: '个人顺序' },
  { value: 'default', label: '业务优先级' },
  { value: 'name', label: '名称排序' },
]

const updatePolicyOptions: { value: TemplateUpdatePolicy; label: string }[] = [
  { value: 'follow', label: '智能跟随' },
  { value: 'manual', label: '手动确认' },
  { value: 'frozen', label: '冻结工作台' },
]

const operationTypeOptions: { value: WorkflowOperationType; label: string }[] = [
  { value: 'readonly', label: '只读' },
  { value: 'write', label: '写入' },
  { value: 'hybrid', label: '读写' },
  { value: 'unknown', label: '未标注' },
]

const sourceTypeOptions: { value: WorkflowSource; label: string }[] = [
  { value: 'system', label: '系统' },
  { value: 'custom', label: '自定义' },
]

const allPlatforms = computed(() => [...new Set(props.registry.workflows.flatMap(w => w.metadata.platforms))].sort())
const allTags = computed(() => [...new Set(props.registry.workflows.flatMap(w => w.metadata.tags))].sort())
const allPatentTypes = computed(() => [...new Set(props.registry.workflows.flatMap(w => w.metadata.patentTypes))].sort())
const initialMatch = computed(() => resolveTemplateMatch(props.modelValue, props.registry))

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

function toggleRoleId(roleId: WorkflowRoleId): void {
  const rules = ensureRules()
  const list = rules.roleIds ?? []
  rules.roleIds = list.includes(roleId) ? list.filter(x => x !== roleId) : [...list, roleId]
}

const preview = computed(() => resolveTemplateMatch(draft.value, props.registry))
const addedVsInitial = computed(() => {
  const base = new Set(initialMatch.value.matchedWorkflowIds)
  return preview.value.matchedWorkflowIds.filter(id => !base.has(id))
})
const removedVsInitial = computed(() => {
  const next = new Set(preview.value.matchedWorkflowIds)
  return initialMatch.value.matchedWorkflowIds.filter(id => !next.has(id))
})
const excludedEntries = computed(() =>
  Object.values(preview.value.matchReasons).filter(r => !r.matched && r.excludedBy)
)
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
        <div class="wft-grid-2">
          <label class="workflow-field-stack">
            <span>默认排序策略</span>
            <ThemeSelect
              :model-value="draft.rules?.defaultSort ?? 'personal'"
              :options="sortOptions"
              :disabled="readonly"
              aria-label="默认排序策略"
              @update:model-value="val => { ensureRules().defaultSort = val as TemplateSortMode }"
            />
          </label>
          <label class="workflow-field-stack">
            <span>默认更新策略</span>
            <ThemeSelect
              :model-value="draft.defaultUpdateMode ?? 'follow'"
              :options="updatePolicyOptions"
              :disabled="readonly"
              aria-label="默认更新策略"
              @update:model-value="val => { draft.defaultUpdateMode = val as TemplateUpdatePolicy }"
            />
          </label>
        </div>
        <div class="wft-chip-picker">
          <span class="wft-sub-label">匹配岗位：</span>
          <button
            v-for="r in WORKFLOW_ROLES.filter(x => x.id !== 'custom')"
            :key="r.id"
            type="button"
            class="workflow-button"
            :aria-pressed="(draft.rules?.roleIds ?? []).includes(r.id)"
            :disabled="readonly"
            @click="toggleRoleId(r.id)"
          >{{ r.label }}</button>
        </div>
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

        <details class="wft-advanced-rules">
          <summary>高级匹配规则（平台、标签、专利类型、操作、来源、显式包含/排除）</summary>
          <div class="wft-toggles">
            <label class="workflow-toggle-pill">
              <input
                type="checkbox"
                :checked="draft.rules?.matchAll === true"
                :disabled="readonly"
                @change="ensureRules().matchAll = ($event.target as HTMLInputElement).checked"
              >
              <span>全量匹配所有可用工作流</span>
            </label>
          </div>
          <div v-if="allPlatforms.length" class="wft-chip-picker">
            <span class="wft-sub-label">支持平台：</span>
            <button
              v-for="p in allPlatforms"
              :key="`plat-${p}`"
              type="button"
              class="workflow-button"
              :aria-pressed="(draft.rules?.platforms ?? []).includes(p)"
              :disabled="readonly"
              @click="ensureRules().platforms = toggleArrayItem(ensureRules().platforms, p)"
            >{{ p }}</button>
          </div>
          <div v-if="allTags.length" class="wft-chip-picker">
            <span class="wft-sub-label">业务标签：</span>
            <button
              v-for="t in allTags"
              :key="`tag-${t}`"
              type="button"
              class="workflow-button"
              :aria-pressed="(draft.rules?.tags ?? []).includes(t)"
              :disabled="readonly"
              @click="ensureRules().tags = toggleArrayItem(ensureRules().tags, t)"
            >{{ t }}</button>
          </div>
          <div v-if="allPatentTypes.length" class="wft-chip-picker">
            <span class="wft-sub-label">专利类型：</span>
            <button
              v-for="pt in allPatentTypes"
              :key="`pt-${pt}`"
              type="button"
              class="workflow-button"
              :aria-pressed="(draft.rules?.patentTypes ?? []).includes(pt)"
              :disabled="readonly"
              @click="ensureRules().patentTypes = toggleArrayItem(ensureRules().patentTypes, pt)"
            >{{ pt }}</button>
          </div>
          <div class="wft-chip-picker">
            <span class="wft-sub-label">操作类型：</span>
            <button
              v-for="op in operationTypeOptions"
              :key="`op-${op.value}`"
              type="button"
              class="workflow-button"
              :aria-pressed="(draft.rules?.operationTypes ?? []).includes(op.value)"
              :disabled="readonly"
              @click="ensureRules().operationTypes = toggleArrayItem(ensureRules().operationTypes, op.value) as WorkflowOperationType[]"
            >{{ op.label }}</button>
          </div>
          <div class="wft-chip-picker">
            <span class="wft-sub-label">工作流来源：</span>
            <button
              v-for="src in sourceTypeOptions"
              :key="`src-${src.value}`"
              type="button"
              class="workflow-button"
              :aria-pressed="(draft.rules?.sources ?? []).includes(src.value)"
              :disabled="readonly"
              @click="ensureRules().sources = toggleArrayItem(ensureRules().sources, src.value) as WorkflowSource[]"
            >{{ src.label }}</button>
          </div>
          <div class="wft-chip-picker">
            <span class="wft-sub-label">明确包含：</span>
            <button
              v-for="wf in registry.workflows"
              :key="`inc-${wf.metadata.id}`"
              type="button"
              class="workflow-button"
              :aria-pressed="(draft.rules?.includeWorkflowIds ?? []).includes(wf.metadata.id)"
              :disabled="readonly"
              @click="ensureRules().includeWorkflowIds = toggleArrayItem(ensureRules().includeWorkflowIds, wf.metadata.id)"
            >{{ wf.metadata.title }}</button>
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
        </details>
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
        <ul v-if="preview.matchedWorkflowIds.length" class="wft-meta">
          <li v-for="id in preview.matchedWorkflowIds.slice(0, 8)" :key="`reason-${id}`">
            {{ titleOf(id) }}：{{ preview.matchReasons[id]?.reasons.join('；') || '规则匹配' }}
          </li>
        </ul>
      </div>
      <div v-if="addedVsInitial.length || removedVsInitial.length" class="wft-preview-block">
        <strong>规则变更差异</strong>
        <p v-if="addedVsInitial.length">新增匹配：{{ addedVsInitial.map(titleOf).join('、') }}</p>
        <p v-if="removedVsInitial.length">移除匹配：{{ removedVsInitial.map(titleOf).join('、') }}</p>
      </div>
      <div v-if="excludedEntries.length" class="wft-preview-block">
        <strong>已排除（{{ excludedEntries.length }}）</strong>
        <p>{{ excludedEntries.map(e => `${titleOf(e.workflowId)}（${e.reasons.join('、')}）`).join('；') }}</p>
      </div>
      <p v-if="preview.missingWorkflowIds.length" class="workflow-alarm">
        缺失工作流引用：{{ preview.missingWorkflowIds.join('、') }}
      </p>
    </aside>
  </div>
</template>
