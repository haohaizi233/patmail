<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import ThemeSelect from '../../../shell/components/ThemeSelect.vue'
import { useWorkspaceTemplates } from '../../composables/useWorkspaceTemplates'
import type { PreferencePatch, UserWorkspacePreferences } from '../../../workflow/preferences/types'
import type { WorkflowRegistry } from '../../../workflow/registry/types'
import { buildTemplateApplyPatch, previewTemplateApply, templateLayoutFromPreferences } from '../../../workflow/templates/apply'
import { resolveTemplateMatch } from '../../../workflow/templates/matcher'
import {
  buildQuickRolePatch,
  inferRoleFromProfile,
  type QuickMatchRole,
  type UserOrgProfile,
} from '../../../workflow/templates/role-inference'
import {
  commitTemplateImportBatch,
  parseTemplateImportJson,
  serializeTemplateBundle,
  serializeTemplateDocument,
  serializeWorkspaceConfigExport,
  type TemplateImportParseResult,
} from '../../../workflow/templates/import-export'
import { defaultDynamicRules, defaultTemplateLayout } from '../../../workflow/templates/schema'
import {
  WORKSPACE_TEMPLATE_SCHEMA_VERSION,
  type HiddenConflictPolicy,
  type ImportConflictPolicy,
  type MissingReferencePolicy,
  type TemplateApplyMode,
  type TemplateUpdatePolicy,
  type WorkspaceTemplate,
} from '../../../workflow/templates/types'
import type { ResolvedWorkspace } from '../../../workflow/workspace/types'
import { downloadNamedBlob } from '../../../utils/download-blob'
import WorkflowTemplateEditor from './WorkflowTemplateEditor.vue'

const props = defineProps<{
  registry: WorkflowRegistry
  customers: readonly { id: string; name: string }[]
  preferences?: UserWorkspacePreferences
  scope?: string
  profile?: UserOrgProfile
  resolved?: ResolvedWorkspace
  canRollback?: boolean
}>()
const emit = defineEmits<{
  apply: [patch: PreferencePatch]
  bind: [template: WorkspaceTemplate, updateMode?: TemplateUpdatePolicy]
  acceptUpdate: []
  deferUpdate: []
  rollbackUpdate: []
  setUpdateMode: [mode: TemplateUpdatePolicy]
  clearPersonal: []
  unbind: []
  refreshProfile: []
}>()

const dialog = ref<HTMLDialogElement | null>(null)
const tab = ref<'quick' | 'library' | 'editor' | 'import' | 'apply'>('quick')
const role = ref<QuickMatchRole>('国内流程专员')
const customer = ref('')
const detectedMatch = computed(() => inferRoleFromProfile(props.profile))
const searchQuery = ref('')
const sourceFilter = ref<'all' | 'system' | 'custom' | 'imported'>('all')
const editingTemplate = ref<WorkspaceTemplate | null>(null)
const applyingTemplate = ref<WorkspaceTemplate | null>(null)
const applyMode = ref<TemplateApplyMode>('merge')
const applyUpdateMode = ref<TemplateUpdatePolicy>('follow')
const hiddenPolicy = ref<HiddenConflictPolicy>('keep-hidden')
const updatePolicyOptions: { value: TemplateUpdatePolicy; label: string }[] = [
  { value: 'follow', label: '智能跟随（默认推荐）' },
  { value: 'manual', label: '手动确认更新' },
  { value: 'frozen', label: '冻结工作台' },
]
const importParse = ref<TemplateImportParseResult | null>(null)
const importConflictPolicy = ref<ImportConflictPolicy>('copy')
const importMissingPolicy = ref<MissingReferencePolicy>('keep')
const statusMessage = ref('')
const fileInput = ref<HTMLInputElement | null>(null)

const roles = ['国内流程专员', '涉外流程专员', '客户专案人员', '财务人员', '自定义工作台']
const roleOptions = roles.map(item => ({ value: item, label: item }))
const customerOptions = computed(() => [
  { value: '', label: '选择客户', disabled: true },
  ...props.customers.map(item => ({ value: item.id, label: item.name })),
])
const sourceFilterOptions = [
  { value: 'all', label: '全部来源' },
  { value: 'system', label: '系统内置' },
  { value: 'custom', label: '自定义' },
  { value: 'imported', label: '外部导入' },
]
const applyModeOptions: { value: TemplateApplyMode; label: string }[] = [
  { value: 'merge', label: '合并模式（保留现有自定义）' },
  { value: 'replace', label: '替换模式（完整套用模板）' },
]
const hiddenPolicyOptions: { value: HiddenConflictPolicy; label: string }[] = [
  { value: 'keep-hidden', label: '保留我的隐藏设置' },
  { value: 'unhide-recommended', label: '恢复显示模板推荐工具' },
  { value: 'use-template', label: '采用模板的可见性定义' },
]

const templatesState = useWorkspaceTemplates(
  () => props.scope ?? 'local:default',
  () => props.registry
)

const selected = computed(() =>
  props.registry.workflows.filter(({ metadata }) =>
    role.value === '客户专案人员'
      ? metadata.customerIds.includes(customer.value)
      : metadata.applicableRoles.includes(role.value)
  )
)
const categoryIds = computed(() => [...new Set(selected.value.map(record => record.metadata.categoryId))])
const categoryNames = computed(() =>
  categoryIds.value.map(id => props.registry.categories.find(category => category.id === id)?.name)
)

const filteredTemplates = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  return templatesState.allTemplates.value.filter(tpl => {
    if (sourceFilter.value !== 'all' && tpl.source !== sourceFilter.value) return false
    if (!q) return true
    return [tpl.name, tpl.description, tpl.domain, ...tpl.tags, ...tpl.applicableRoles]
      .some(field => field.toLowerCase().includes(q))
  })
})

const applyPreview = computed(() => {
  if (!applyingTemplate.value || !props.preferences) return null
  return previewTemplateApply(applyingTemplate.value, props.preferences, props.registry, applyMode.value)
})

function titleOf(id: string): string {
  return props.registry.get(id)?.metadata.title ?? id
}

const templateMatchCounts = computed(() => {
  const map = new Map<string, number>()
  for (const tpl of templatesState.allTemplates.value) {
    map.set(tpl.id, resolveTemplateMatch(tpl, props.registry).matchedWorkflowIds.length)
  }
  return map
})

function applyQuick(): void {
  if (role.value === '客户专案人员' && !customer.value) return
  emit('apply', buildQuickRolePatch(role.value, customer.value, props.registry))
  dialog.value?.close()
}

function applyDetectedMatch(): void {
  role.value = detectedMatch.value.role
  customer.value = detectedMatch.value.customerId ?? ''
  applyQuick()
}

function createTemplate(fromCurrent: boolean): void {
  const now = new Date().toISOString()
  const layout = fromCurrent && props.preferences
    ? templateLayoutFromPreferences(props.preferences)
    : defaultTemplateLayout()
  editingTemplate.value = {
    id: `tpl-custom-${Date.now()}`,
    name: fromCurrent ? '我的工作台模板' : '新建工作台模板',
    description: fromCurrent ? '根据当前个人工作台布局生成' : '',
    domain: '自定义工作台',
    applicableRoles: [],
    customerIds: [],
    tags: ['自定义'],
    icon: 'custom-crystal',
    tone: 'prism',
    source: 'custom',
    mode: 'snapshot',
    version: 1,
    schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION,
    readonly: false,
    createdAt: now,
    updatedAt: now,
    layout,
  }
  tab.value = 'editor'
}

function cloneTemplate(tpl: WorkspaceTemplate): WorkspaceTemplate {
  return JSON.parse(JSON.stringify(tpl)) as WorkspaceTemplate
}

function duplicateTemplate(tpl: WorkspaceTemplate): void {
  const now = new Date().toISOString()
  editingTemplate.value = {
    ...cloneTemplate(tpl),
    id: `tpl-copy-${Date.now()}`,
    name: `${tpl.name}（副本）`,
    source: 'custom',
    readonly: false,
    version: 1,
    createdAt: now,
    updatedAt: now,
    ...(tpl.mode === 'dynamic' && !tpl.rules ? { rules: defaultDynamicRules() } : {}),
  }
  tab.value = 'editor'
}

async function saveEditedTemplate(tpl: WorkspaceTemplate): Promise<void> {
  await templatesState.saveTemplate(tpl)
  statusMessage.value = `已保存模板「${tpl.name}」。`
  tab.value = 'library'
}

async function updateTemplateFromCurrent(tpl: WorkspaceTemplate): Promise<void> {
  if (!props.preferences || tpl.readonly) return
  await templatesState.saveTemplate(cloneTemplate({
    ...tpl,
    layout: templateLayoutFromPreferences(props.preferences),
  }))
  statusMessage.value = `已将当前工作台布局更新至「${tpl.name}」。`
}

async function removeCustomTemplate(tpl: WorkspaceTemplate): Promise<void> {
  if (tpl.readonly) return
  await templatesState.removeTemplate(tpl.id)
  statusMessage.value = `已删除模板「${tpl.name}」。`
}

function exportSingle(tpl: WorkspaceTemplate): void {
  const json = serializeTemplateDocument(tpl)
  downloadNamedBlob(new Blob([json], { type: 'application/json;charset=utf-8' }), `${tpl.id}.patmail-template.json`)
  statusMessage.value = `已导出模板「${tpl.name}」。`
}

function exportBundle(): void {
  const list = templatesState.customTemplates.value.length
    ? templatesState.customTemplates.value
    : templatesState.allTemplates.value
  const json = serializeTemplateBundle(list)
  downloadNamedBlob(new Blob([json], { type: 'application/json;charset=utf-8' }), `patmail-templates-bundle.patmail-template.json`)
  statusMessage.value = `已批量导出 ${list.length} 个模板。`
}

function exportPersonalConfig(): void {
  if (!props.preferences) return
  const json = serializeWorkspaceConfigExport(props.preferences, props.resolved?.templateId ?? null)
  downloadNamedBlob(new Blob([json], { type: 'application/json;charset=utf-8' }), `patmail-workspace-config.patmail-template.json`)
  statusMessage.value = '已导出个人工作台配置。'
}

async function onImportFile(event: Event): Promise<void> {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (!file) return
  const text = await file.text()
  const existing = new Set(templatesState.allTemplates.value.map(t => t.id))
  importParse.value = parseTemplateImportJson(text, props.registry, existing)
  tab.value = 'import'
}

async function commitImport(): Promise<void> {
  if (!importParse.value?.ok) return
  const existing = new Set(templatesState.allTemplates.value.map(t => t.id))
  const res = await commitTemplateImportBatch(
    props.scope ?? 'local:default',
    importParse.value.items,
    existing,
    {
      conflictPolicy: importConflictPolicy.value,
      missingPolicy: importMissingPolicy.value,
    }
  )
  await templatesState.refresh()
  statusMessage.value = `导入完成：新增/更新 ${res.savedIds.length} 项，跳过 ${res.skippedIds.length} 项，失败 ${res.failed.length} 项。`
  tab.value = 'library'
}

function startApply(tpl: WorkspaceTemplate): void {
  applyingTemplate.value = tpl
  applyUpdateMode.value = tpl.defaultUpdateMode ?? (tpl.mode === 'dynamic' ? 'follow' : 'manual')
  tab.value = 'apply'
}

function confirmApply(): void {
  if (!applyingTemplate.value || !props.preferences) return
  const patch = buildTemplateApplyPatch(applyingTemplate.value, props.preferences, props.registry, {
    mode: applyMode.value,
    hiddenConflictPolicy: hiddenPolicy.value,
    updateMode: applyUpdateMode.value,
  })
  emit('apply', patch)
  dialog.value?.close()
}

watch(detectedMatch, next => {
  if (!dialog.value?.open || next.confidence === 'fallback') return
  role.value = next.role
  customer.value = next.customerId ?? ''
})

defineExpose({
  open: () => {
    statusMessage.value = ''
    tab.value = 'quick'
    editingTemplate.value = null
    applyingTemplate.value = null
    importParse.value = null
    if (detectedMatch.value.confidence !== 'fallback') {
      role.value = detectedMatch.value.role
      customer.value = detectedMatch.value.customerId ?? ''
    } else {
      emit('refreshProfile')
    }
    dialog.value?.showModal()
  },
  close: () => dialog.value?.close(),
})
</script>

<template>
  <dialog ref="dialog" class="workflow-template workflow-template-wide workflow-panel" aria-labelledby="workflow-template-title">
    <div class="wft-header">
      <h2 id="workflow-template-title">岗位与工作台模板中心</h2>
      <div class="workflow-actions">
        <button type="button" class="workflow-button" :aria-pressed="tab === 'quick'" @click="tab = 'quick'">快速匹配</button>
        <button type="button" class="workflow-button" :aria-pressed="tab === 'library'" @click="tab = 'library'">模板库管理</button>
        <button type="button" class="workflow-button" @click="dialog?.close()">关闭</button>
      </div>
    </div>

    <p v-if="statusMessage" class="workflow-hint-line" role="status">{{ statusMessage }}</p>

    <form v-if="tab === 'quick'" @submit.prevent="applyQuick">
      <div class="wft-preview-block">
        <strong>智能识别：{{ detectedMatch.role }}</strong>
        <p class="wft-meta">
          EASY 部门：{{ props.profile?.deptFullName || props.profile?.deptName || '未获取到部门信息' }}
        </p>
        <p class="wft-meta">{{ detectedMatch.reason }}</p>
        <div class="workflow-actions">
          <button
            v-if="detectedMatch.confidence !== 'fallback'"
            type="button"
            class="workflow-button workflow-button-primary"
            :disabled="detectedMatch.role === '客户专案人员' && !detectedMatch.customerId"
            @click="applyDetectedMatch"
          >
            一键应用推荐岗位（{{ detectedMatch.role }}）
          </button>
          <button
            v-else
            type="button"
            class="workflow-button"
            @click="emit('refreshProfile')"
          >
            重新读取部门信息
          </button>
        </div>
      </div>
      <label class="workflow-field-stack">
        <span>岗位</span>
        <ThemeSelect v-model="role" :options="roleOptions" aria-label="岗位" />
      </label>
      <label v-if="role === '客户专案人员'" class="workflow-field-stack">
        <span>客户</span>
        <ThemeSelect v-model="customer" :options="customerOptions" aria-label="客户" placeholder="选择客户" />
      </label>
      <p>应用模板会替换分类顺序和置顶列表。</p>
      <p>优先分类 {{ categoryNames.join('、') || '默认顺序' }}</p>
      <p>置顶工具 {{ selected.slice(0, 4).map(record => record.metadata.title).join('、') || '无' }}</p>
      <div class="workflow-actions">
        <button type="button" class="workflow-button" @click="dialog?.close()">取消</button>
        <button type="submit" class="workflow-button workflow-button-primary" :disabled="role === '客户专案人员' && !customer">应用模板</button>
      </div>
    </form>

    <section v-else-if="tab === 'library'" class="wft-library">
      <div v-if="resolved?.templateId" class="wft-preview-block">
        <div class="workflow-actions">
          <strong>当前绑定：{{ resolved.templateName || resolved.templateId }}</strong>
          <span class="workflow-count-pill">{{ resolved.updateMode === 'follow' ? '智能跟随' : resolved.updateMode === 'manual' ? '手动确认' : '已冻结' }}</span>
          <span v-if="resolved.hasPendingUpdate" class="workflow-alarm">有待确认更新</span>
          <ThemeSelect
            :model-value="resolved.updateMode"
            :options="updatePolicyOptions"
            aria-label="当前更新策略"
            @update:model-value="val => emit('setUpdateMode', val as TemplateUpdatePolicy)"
          />
          <button v-if="resolved.hasPendingUpdate" type="button" class="workflow-button workflow-button-primary" @click="emit('acceptUpdate')">接受更新</button>
          <button v-if="canRollback" type="button" class="workflow-button" @click="emit('rollbackUpdate')">回退上次更新</button>
          <button type="button" class="workflow-button" @click="emit('clearPersonal')">清除个人布局</button>
          <button type="button" class="workflow-button" @click="emit('unbind')">取消绑定</button>
        </div>
      </div>

      <div class="workflow-actions wft-toolbar">
        <input v-model="searchQuery" type="search" class="wft-input wft-search" placeholder="搜索模板名称、岗位或标签…">
        <ThemeSelect v-model="sourceFilter" :options="sourceFilterOptions" aria-label="模板来源" />
        <button type="button" class="workflow-button workflow-button-primary" @click="createTemplate(false)">新建模板</button>
        <button type="button" class="workflow-button" @click="createTemplate(true)">从当前工作台创建</button>
        <button type="button" class="workflow-button" @click="fileInput?.click()">导入 JSON</button>
        <button type="button" class="workflow-button" @click="exportBundle">批量导出</button>
        <button v-if="preferences" type="button" class="workflow-button" @click="exportPersonalConfig">导出个人配置</button>
        <input ref="fileInput" type="file" accept=".json,.patmail-template.json" class="wft-file-hidden" @change="onImportFile">
      </div>

      <div class="wft-list">
        <article v-for="tpl in filteredTemplates" :key="tpl.id" class="wft-item" :data-template-id="tpl.id">
          <div class="wft-item-main">
            <div class="wft-item-title">
              <strong>{{ tpl.name }}</strong>
              <span class="workflow-count-pill">{{ tpl.generatedBy === 'customer-factory' ? '自动客户专案' : tpl.source === 'system' ? '系统内置' : tpl.source === 'imported' ? '导入' : '自定义' }}</span>
              <span class="workflow-count-pill">{{ tpl.mode === 'dynamic' ? '动态规则' : '静态快照' }}</span>
              <span class="workflow-count-pill">v{{ tpl.version }}</span>
              <span class="workflow-count-pill">{{ templateMatchCounts.get(tpl.id) ?? 0 }} 项匹配</span>
              <span v-if="resolved?.templateId === tpl.id" class="workflow-count-pill">当前使用中</span>
              <span v-if="resolved?.templateId === tpl.id && resolved?.hasPendingUpdate" class="workflow-alarm">待更新</span>
            </div>
            <p class="wft-meta">{{ tpl.description || '无描述' }}</p>
            <p v-if="tpl.applicableRoles.length || tpl.customerIds.length" class="wft-meta">
              <template v-if="tpl.applicableRoles.length">适用岗位：{{ tpl.applicableRoles.join('、') }}</template>
              <template v-if="tpl.applicableRoles.length && tpl.customerIds.length"> · </template>
              <template v-if="tpl.customerIds.length">适用客户：{{ tpl.customerIds.map(id => customers.find(c => c.id === id)?.name ?? id).join('、') }}</template>
            </p>
          </div>
          <div class="workflow-actions">
            <button type="button" class="workflow-button workflow-button-primary" @click="startApply(tpl)">预览并应用</button>
            <button v-if="!tpl.readonly" type="button" class="workflow-button" @click="editingTemplate = tpl; tab = 'editor'">编辑</button>
            <button type="button" class="workflow-button" @click="duplicateTemplate(tpl)">复制</button>
            <button v-if="!tpl.readonly && preferences" type="button" class="workflow-button" @click="updateTemplateFromCurrent(tpl)">更新为当前布局</button>
            <button type="button" class="workflow-button" @click="exportSingle(tpl)">导出</button>
            <button v-if="!tpl.readonly" type="button" class="workflow-button" @click="removeCustomTemplate(tpl)">删除</button>
          </div>
        </article>
      </div>
    </section>

    <WorkflowTemplateEditor
      v-else-if="tab === 'editor' && editingTemplate"
      :model-value="editingTemplate"
      :registry="registry"
      :customers="customers"
      :readonly="editingTemplate.readonly"
      @save="saveEditedTemplate"
      @cancel="tab = 'library'"
    />

    <section v-else-if="tab === 'import' && importParse" class="wft-import">
      <h3>导入校验与冲突处理</h3>
      <ul v-if="importParse.issues.length" class="wft-issues">
        <li v-for="(issue, i) in importParse.issues" :key="i">{{ issue.path }}: {{ issue.message }}</li>
      </ul>
      <template v-else>
        <p>已解析 {{ importParse.items.length }} 个模板（{{ importParse.kind === 'bundle' ? '模板包' : '单模板' }}）：</p>
        <div v-for="item in importParse.items" :key="item.template.id" class="wft-preview-block">
          <strong>{{ item.template.name }} ({{ item.template.id }})</strong>
          <p>
            已匹配工作流：{{ item.report.matchedWorkflowIds.length }} 项 ·
            缺失工作流：{{ item.report.missingWorkflowIds.length }} 项 ·
            未知分类：{{ item.report.unknownCategoryIds.length }} 项 ·
            ID 冲突：{{ item.report.conflictIds.length }} 项
          </p>
        </div>
        <div class="wft-grid-2">
          <label class="workflow-field-stack">
            <span>冲突处理策略</span>
            <ThemeSelect
              v-model="importConflictPolicy"
              :options="[
                { value: 'copy', label: '导入为新副本' },
                { value: 'keep-local', label: '保留本地模板（跳过）' },
                { value: 'overwrite', label: '确认覆盖同名模板' },
              ]"
              aria-label="冲突处理策略"
            />
          </label>
          <label class="workflow-field-stack">
            <span>缺失引用处理</span>
            <ThemeSelect
              v-model="importMissingPolicy"
              :options="[
                { value: 'keep', label: '保留缺失引用' },
                { value: 'ignore', label: '忽略并清理缺失项' },
              ]"
              aria-label="缺失引用处理"
            />
          </label>
        </div>
        <div class="workflow-actions">
          <button type="button" class="workflow-button" @click="tab = 'library'">取消</button>
          <button type="button" class="workflow-button workflow-button-primary" @click="commitImport">确认导入</button>
        </div>
      </template>
    </section>

    <section v-else-if="tab === 'apply' && applyingTemplate && applyPreview" class="wft-apply">
      <h3>应用模板差异预览：{{ applyingTemplate.name }}</h3>
      <div class="wft-grid-2">
        <label class="workflow-field-stack">
          <span>应用模式</span>
          <ThemeSelect v-model="applyMode" :options="applyModeOptions" aria-label="应用模式" />
        </label>
        <label class="workflow-field-stack">
          <span>后续更新策略</span>
          <ThemeSelect v-model="applyUpdateMode" :options="updatePolicyOptions" aria-label="后续更新策略" />
        </label>
        <label v-if="applyPreview.diff.hiddenConflicts.length" class="workflow-field-stack">
          <span>隐藏工具冲突（{{ applyPreview.diff.hiddenConflicts.length }} 项）</span>
          <ThemeSelect v-model="hiddenPolicy" :options="hiddenPolicyOptions" aria-label="隐藏工具冲突处理" />
        </label>
      </div>
      <div class="wft-preview-block">
        <p>新增置顶：{{ applyPreview.diff.addedPinned.map(titleOf).join('、') || '无' }}</p>
        <p>移除置顶：{{ applyPreview.diff.removedPinned.map(titleOf).join('、') || '无' }}</p>
        <p>分类顺序变化：{{ applyPreview.diff.categoryOrderChanged ? '是' : '否' }}</p>
        <p v-if="applyPreview.diff.hiddenConflicts.length" class="workflow-alarm">
          冲突提醒：你当前隐藏了「{{ applyPreview.diff.hiddenConflicts.map(titleOf).join('、') }}」，但该模板推荐置顶/展示。默认不会静默取消你的隐藏。
        </p>
      </div>
      <div class="workflow-actions">
        <button type="button" class="workflow-button" @click="tab = 'library'">返回</button>
        <button type="button" class="workflow-button workflow-button-primary" @click="confirmApply">确认应用</button>
      </div>
    </section>
  </dialog>
</template>
