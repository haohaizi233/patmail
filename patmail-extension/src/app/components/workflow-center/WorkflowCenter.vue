<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { confirmDialog } from '../../dialog'
import type { useWorkflowPreferences } from '../../composables/useWorkflowPreferences'
import { mergeOrder, moveInOrder } from '../../../workflow/preferences/layout'
import type { PreferencePatch, UserWorkspacePreferences } from '../../../workflow/preferences/types'
import { buildWorkflowSearch, normalizeWorkflowSearch } from '../../../workflow/registry/registry'
import type { WorkflowRecord, WorkflowRegistry, WorkflowSearchFilters } from '../../../workflow/registry/types'
import WorkflowOceanIcon from '../workflow-ocean/WorkflowOceanIcon.vue'
import WorkflowOceanScene from '../workflow-ocean/WorkflowOceanScene.vue'
import WorkflowOrderControl from './WorkflowOrderControl.vue'
import WorkflowRoleTemplate from './WorkflowRoleTemplate.vue'
import WorkflowToolGrid from './WorkflowToolGrid.vue'
import './workflow-center.css'

const props = defineProps<{ registry: WorkflowRegistry; state: ReturnType<typeof useWorkflowPreferences>; active: boolean; building: boolean }>()
const emit = defineEmits<{
  create: []
  open: [workflow: WorkflowRecord, intent: 'open' | 'use' | 'guide' | 'copy' | 'remove']
}>()

type Landing = 'workspace' | 'all' | 'favorites'
type PreferenceUpdate = (latest: UserWorkspacePreferences) => PreferencePatch
type ToggleField = 'favoriteWorkflowIds' | 'pinnedWorkflowIds' | 'hiddenWorkflowIds' | 'hiddenCategoryIds'
type SortGroup = 'pinned' | 'favorites' | `category:${string}`
const views: { id: Landing; label: string }[] = [
  { id: 'workspace', label: '我的工作台' }, { id: 'all', label: '全部工具' }, { id: 'favorites', label: '我的收藏' }
]
const operationOptions = { readonly: '只读', write: '写入', hybrid: '读写', unknown: '未标注' }
const { preferences, ready, error, scope } = props.state
const view = ref<Landing>('workspace')
const category = ref('')
const query = ref('')
const searchField = ref<HTMLInputElement>()
const filters = ref<WorkflowSearchFilters>({})
const sort = ref('personal')
const hiddenOnly = ref(false)
const selection = ref(-1)
const editing = ref(false)
const saving = ref(false)
const notice = ref('')
const panel = ref<InstanceType<typeof WorkflowRoleTemplate>>()
const updates = ref<PreferenceUpdate[]>([])
const viewMemory = new Map<string, { scrollTop: number; filters: WorkflowSearchFilters; sort: string; hiddenOnly: boolean }>()
const draggingCategory = ref('')
const search = computed(() => buildWorkflowSearch(props.registry))
const searching = computed(() => Boolean(normalizeWorkflowSearch(query.value)))
const activeFilters = computed(() => Object.values(filters.value).some(Boolean))
const categoryNames = computed(() => new Map(props.registry.categories.map(item => [item.id, item.name])))
const stats = computed(() => {
  const custom = props.registry.workflows.filter(record => record.metadata.source === 'custom').length
  return { total: props.registry.workflows.length, custom, systemAndTool: props.registry.workflows.length - custom }
})
const effective = computed(() => updates.value.reduce((current, update) => ({ ...current, ...update(current) }), preferences.value))
const customers = computed(() => {
  const map = new Map<string, string>()
  for (const { metadata } of props.registry.workflows) {
    metadata.customerIds.forEach((id, index) => map.set(id, metadata.customerNames[index] ?? id))
  }
  return [...map].map(([id, name]) => ({ id, name }))
})
const platforms = computed(() => [...new Set(props.registry.workflows.flatMap(({ metadata }) => metadata.platforms))].sort())
const tags = computed(() => [...new Set((category.value ? props.registry.byCategory(category.value) : props.registry.workflows)
  .flatMap(({ metadata }) => metadata.tags))].sort())
const activeCategory = computed(() => props.registry.categories.find(item => item.id === category.value))
const categoryList = computed(() => orderItems(props.registry.categories, effective.value.categoryOrder, item => item.id)
  .filter(item => editing.value || (item.defaultVisible && !effective.value.hiddenCategoryIds.includes(item.id)
    && (item.id !== 'uncategorized' || props.registry.byCategory(item.id).length > 0))))
const categoryCustomerPreviews = computed(() => new Map(props.registry.categories.map(item => [
  item.id, [...new Set(props.registry.byCategory(item.id).flatMap(record => record.metadata.customerNames))].slice(0, 3).join(' · ')
])))
const hiddenCategories = computed(() => props.registry.categories.filter(item => effective.value.hiddenCategoryIds.includes(item.id)))
const searchResults = computed(() => search.value(query.value, {
  ...filters.value,
  categoryId: searching.value ? filters.value.categoryId : category.value || filters.value.categoryId
}).filter(({ workflow }) => (!hiddenOnly.value || effective.value.hiddenWorkflowIds.includes(workflow.metadata.id))
  && (view.value !== 'favorites' || effective.value.favoriteWorkflowIds.includes(workflow.metadata.id))))
const resultMap = computed(() => new Map(searchResults.value.map(result => [result.workflow.metadata.id, result])))
const filteredRecords = computed(() => searchResults.value.map(result => result.workflow))
const pinned = computed(() => resolveIds(effective.value.pinnedWorkflowIds, editing.value))
const favorites = computed(() => sortRecords(filteredRecords.value, effective.value.favoriteOrder))
const recent = computed(() => resolveIds(effective.value.recentWorkflowIds).slice(0, 10))
const recommendations = computed(() => resolveIds(props.state.recommendations.value).slice(0, 4))
const groups = computed(() => props.registry.categories.map(item => ({
  category: item,
  records: sortRecords(filteredRecords.value.filter(record => record.metadata.categoryId === item.id
    && (!category.value || editing.value || !effective.value.hiddenWorkflowIds.includes(record.metadata.id))),
  effective.value.workflowOrderByCategory[item.id] ?? [])
})).filter(group => group.records.length > 0))
const sortable = computed(() => editing.value && !saving.value && !searching.value && !activeFilters.value && !hiddenOnly.value && sort.value === 'personal')
const selected = computed(() => filteredRecords.value[selection.value])

function resolveIds(ids: readonly string[], includeHidden = false): WorkflowRecord[] {
  return ids.flatMap(id => {
    const record = props.registry.get(id)
    return record && (includeHidden || !effective.value.hiddenWorkflowIds.includes(id)) ? [record] : []
  })
}
function orderItems<T>(items: readonly T[], ids: readonly string[], idOf: (item: T) => string): T[] {
  const ranks = new Map(ids.map((id, index) => [id, index]))
  return [...items].sort((a, b) => (ranks.get(idOf(a)) ?? Infinity) - (ranks.get(idOf(b)) ?? Infinity))
}
function sortRecords(records: readonly WorkflowRecord[], order: string[]): WorkflowRecord[] {
  if (sort.value === 'personal') return orderItems(records, order, item => item.metadata.id)
  return [...records].sort((a, b) => {
    const first = effective.value.usageStatistics[a.metadata.id]
    const second = effective.value.usageStatistics[b.metadata.id]
    const rank = sort.value === 'recent'
      ? (second?.lastUsedAt ?? '').localeCompare(first?.lastUsedAt ?? '')
      : sort.value === 'frequency' ? (second?.openCount ?? 0) - (first?.openCount ?? 0) : 0
    return rank || a.metadata.title.localeCompare(b.metadata.title, 'zh-Hans') || a.metadata.defaultOrder - b.metadata.defaultOrder
  })
}
async function persist(update: PreferencePatch | PreferenceUpdate): Promise<boolean> {
  try {
    await props.state.update(update)
    notice.value = ''
    return true
  } catch {
    notice.value = '工作台设置保存失败，请重试。'
    return false
  }
}
function change(update: PreferenceUpdate): void {
  if (saving.value) return
  if (editing.value) updates.value = [...updates.value, update]
  else void persist(update)
}
function toggle(field: ToggleField, id: string): void {
  if (!ready.value) return
  const removing = effective.value[field].includes(id)
  change(current => {
    const ids = current[field]
    const value = removing ? ids.filter(item => item !== id) : mergeOrder(ids, [id])
    return field === 'favoriteWorkflowIds'
      ? { [field]: value, favoriteOrder: removing ? current.favoriteOrder.filter(item => item !== id) : current.favoriteOrder }
      : { [field]: value }
  })
}
function move(group: SortGroup, id: string, target: string): void {
  if (!sortable.value) return
  const categoryId = group.slice('category:'.length)
  change(current => {
    if (group === 'pinned') return { pinnedWorkflowIds: moveInOrder(current.pinnedWorkflowIds, id, target) }
    if (group === 'favorites') return { favoriteOrder: moveInOrder(mergeOrder(current.favoriteOrder, current.favoriteWorkflowIds), id, target) }
    const ids = props.registry.byCategory(categoryId).map(record => record.metadata.id)
    return { workflowOrderByCategory: { ...current.workflowOrderByCategory,
      [categoryId]: moveInOrder(mergeOrder(current.workflowOrderByCategory[categoryId] ?? [], ids), id, target) } }
  })
}
function moveCategory(id: string, target: string): void {
  if (!sortable.value) return
  change(current => ({ categoryOrder: moveInOrder(mergeOrder(current.categoryOrder, props.registry.categories.map(item => item.id)), id, target) }))
}
function dragCategory(event: DragEvent, id: string): void {
  if (!event.dataTransfer || !sortable.value) return
  event.dataTransfer.setData('text/plain', id)
  event.dataTransfer.effectAllowed = 'move'
  draggingCategory.value = id
}
function onCategoryDrop(event: DragEvent, id: string): void {
  if (!draggingCategory.value || !sortable.value) return
  event.preventDefault()
  moveCategory(draggingCategory.value, id)
  draggingCategory.value = ''
}
function currentLocation(): string { return category.value ? `category:${category.value}` : view.value }
async function navigate(next: Landing, nextCategory = ''): Promise<void> {
  const scroller = document.querySelector<HTMLElement>('.workspace')
  if (scroller) viewMemory.set(currentLocation(), { scrollTop: scroller.scrollTop, filters: { ...filters.value }, sort: sort.value, hiddenOnly: hiddenOnly.value })
  view.value = next
  category.value = nextCategory
  query.value = ''
  const saved = viewMemory.get(currentLocation())
  filters.value = saved?.filters ?? {}
  hiddenOnly.value = saved?.hiddenOnly ?? false
  sort.value = saved?.sort ?? 'personal'
  await nextTick()
  if (scroller) scroller.scrollTop = saved?.scrollTop ?? 0
}
function clearSearch(): void {
  query.value = ''
  searchField.value?.focus()
}
function searchKey(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Escape') {
    event.preventDefault()
    clearSearch()
  } else if (searching.value && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
    event.preventDefault()
    const delta = event.key === 'ArrowDown' ? 1 : -1
    const count = filteredRecords.value.length
    if (count) {
      selection.value = (selection.value + delta + count) % count
      nextTick(() => document.querySelector('.workflow-card-selected')?.scrollIntoView({ block: 'nearest' }))
    }
  } else if (event.key === 'Enter' && searching.value && selected.value && !editing.value) {
    event.preventDefault()
    emit('open', selected.value, 'open')
  }
}
function setDisplay(field: 'showRecent' | 'showRecommendations', event: Event): void {
  const checked = (event.target as HTMLInputElement).checked
  change(() => ({ [field]: checked }))
}
function setLanding(event: Event): void {
  const landing = (event.target as HTMLSelectElement).value as Landing
  change(() => ({ preferredLandingView: landing }))
}
function edit(): void {
  editing.value = true
  notice.value = ''
}
function cancelEdit(): void {
  editing.value = false
  updates.value = []
}
async function finishEdit(): Promise<void> {
  if (saving.value) return
  const queued = [...updates.value]
  if (!queued.length) { cancelEdit(); return }
  const target = scope.value
  saving.value = true
  try {
    const saved = await persist(current => {
      const patch: PreferencePatch = {}
      for (const update of queued) Object.assign(patch, update({ ...current, ...patch }))
      return patch
    })
    if (saved && target === scope.value) cancelEdit()
  } finally { saving.value = false }
}
async function resetLayout(): Promise<void> {
  const target = scope.value
  const ok = await confirmDialog({ title: '恢复默认布局？', message: '将清除自定义顺序、置顶和隐藏设置。', confirmLabel: '恢复默认' })
  if (!ok || target !== scope.value) return
  change(() => ({ categoryOrder: [], workflowOrderByCategory: {}, pinnedWorkflowIds: [], favoriteOrder: [],
    hiddenCategoryIds: [], hiddenWorkflowIds: [], selectedRoleTemplate: null, preferredLandingView: 'workspace' }))
}
async function clearHistory(): Promise<void> {
  const target = scope.value
  const ok = await confirmDialog({ title: '清除使用记录？', message: '最近使用和基于访问记录的推荐将重新开始。', confirmLabel: '清除记录' })
  if (ok && target === scope.value) change(() => ({ recentWorkflowIds: [], usageStatistics: {} }))
}
watch(searchResults, () => { selection.value = searching.value ? 0 : -1 })
watch(scope, () => {
  cancelEdit()
  notice.value = ''
  panel.value?.close()
  viewMemory.clear()
  view.value = 'workspace'
  category.value = ''
  query.value = ''
  filters.value = {}
  hiddenOnly.value = false
  sort.value = 'personal'
  nextTick(() => document.querySelector<HTMLElement>('.workspace')?.scrollTo(0, 0))
}, { flush: 'sync' })
watch(ready, value => {
  if (!value) return
  const landing = preferences.value.preferredLandingView
  if (landing === 'all' || landing === 'favorites') void navigate(landing)
}, { immediate: true })
</script>

<template>
  <WorkflowOceanScene :active="active" :building="building" :stats="stats">
    <template #search>
      <div class="ocean-search" role="search" aria-label="工作流">
        <span aria-hidden="true">⌕</span>
        <input ref="searchField" v-model="query" type="search" aria-label="搜索工作流"
          placeholder="搜索工作流、客户或平台…" autocomplete="off" @keydown="searchKey" />
        <button v-if="query" type="button" aria-label="清空搜索" @click="clearSearch">×</button>
      </div>
    </template>
    <div class="workflow-center">
      <header class="workflow-toolbar">
        <nav class="workflow-actions" aria-label="工作流视图">
          <button v-for="item in views" :key="item.id" type="button" class="workflow-button"
            :aria-current="view === item.id && !category ? 'page' : undefined"
            @click="navigate(item.id)">{{ item.label }}</button>
        </nav>
        <div class="workflow-actions">
          <button v-if="!searching && !editing" type="button" class="workflow-button"
            data-testid="workflow-ocean-add-card" @click="emit('create')">新建工作流</button>
          <button v-if="!editing" type="button" class="workflow-button" :disabled="!ready" @click="edit">自定义工作台</button>
          <template v-else>
            <button type="button" class="workflow-button" :disabled="saving" @click="cancelEdit">取消编辑</button>
            <button type="button" class="workflow-button" :disabled="saving" @click="finishEdit">{{ saving ? '保存中…' : '完成' }}</button>
          </template>
        </div>
      </header>
      <p v-if="notice || error" class="workflow-alarm" role="alert">{{ notice || '无法读取或保存工作台偏好。' }}</p>
      <section v-if="editing" class="workflow-panel">
        <div class="workflow-section-heading">
          <h2>布局设置</h2><span>{{ scope === 'local:default' ? '本机档案' : 'EASY 账号档案' }}</span>
        </div>
        <div class="workflow-actions">
          <button type="button" class="workflow-button" :disabled="saving" @click="resetLayout">恢复默认</button>
          <button type="button" class="workflow-button" :disabled="saving" @click="panel?.open()">岗位模板</button>
          <button type="button" class="workflow-button" :disabled="saving" @click="clearHistory">清除使用记录</button>
          <label><input type="checkbox" :checked="effective.showRecent" :disabled="saving"
            @change="setDisplay('showRecent', $event)" /> 最近使用</label>
          <label><input type="checkbox" :checked="effective.showRecommendations" :disabled="saving"
            @change="setDisplay('showRecommendations', $event)" /> 常用推荐</label>
          <label>默认页面
            <select :value="effective.preferredLandingView" :disabled="saving"
              @change="setLanding($event)">
              <option v-for="item in views" :key="item.id" :value="item.id">{{ item.label }}</option>
            </select>
          </label>
        </div>
        <p v-if="!sortable">清除筛选并选择个人顺序后可调整排序。</p>
      </section>
      <WorkflowRoleTemplate ref="panel" :registry="registry" :customers="customers" @apply="patch => change(() => patch)" />

      <div v-if="activeCategory" class="workflow-section-heading">
        <button type="button" class="workflow-button" @click="navigate('workspace')">返回工作台</button>
        <h2>{{ activeCategory.name }}</h2><span>{{ registry.byCategory(activeCategory.id).length }} 项工作流</span>
        <p>{{ activeCategory.description }}</p>
      </div>

      <div v-if="searching || category || view !== 'workspace'" class="workflow-filters workflow-panel">
        <label v-if="searching || !category">分类
          <select v-model="filters.categoryId"><option :value="undefined">全部分类</option>
            <option v-for="item in registry.categories" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select>
        </label>
        <label>客户
          <select v-model="filters.customerId"><option :value="undefined">全部客户</option>
            <option v-for="item in customers" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select>
        </label>
        <label>平台
          <select v-model="filters.platform"><option :value="undefined">全部平台</option>
            <option v-for="item in platforms" :key="item">{{ item }}</option>
          </select>
        </label>
        <label>标签
          <select v-model="filters.tag"><option :value="undefined">全部标签</option>
            <option v-for="item in tags" :key="item">{{ item }}</option>
          </select>
        </label>
        <label v-if="!category">操作类型
          <select v-model="filters.operationType"><option :value="undefined">全部操作</option>
            <option v-for="(label, id) in operationOptions" :key="id" :value="id">{{ label }}</option>
          </select>
        </label>
        <label v-if="!category">来源
          <select v-model="filters.source"><option :value="undefined">全部来源</option>
            <option value="system">系统</option><option value="custom">自定义</option>
          </select>
        </label>
        <label v-if="!searching">排序
          <select v-model="sort">
            <option value="personal">个人顺序</option><option value="name">名称</option>
            <option value="recent">最近使用</option><option value="frequency">使用频率</option>
          </select>
        </label>
        <label v-if="!category"><span>显示范围</span><span><input v-model="hiddenOnly" type="checkbox" /> 仅已隐藏</span></label>
        <button v-if="activeFilters || hiddenOnly" type="button" class="workflow-button" @click="filters = {}; hiddenOnly = false">清除筛选</button>
      </div>

      <section v-if="searching" class="workflow-group" aria-label="搜索结果">
        <div class="workflow-section-heading" role="status">
          <h2>{{ view === 'favorites' ? '收藏搜索结果' : '搜索结果' }}</h2><span>{{ filteredRecords.length }} 项</span>
        </div>
        <WorkflowToolGrid v-if="filteredRecords.length" :records="filteredRecords" :preferences="effective" :editing="editing"
          :selected="selected?.metadata.id" :results="resultMap" :category-names="categoryNames" @open="(...args) => emit('open', ...args)" @change="toggle" />
        <p v-else class="ocean-search-empty" role="status">未找到匹配的工作流</p>
      </section>

      <template v-else-if="view === 'workspace' && !category">
        <section class="workflow-group" data-testid="workflow-pinned">
          <div class="workflow-section-heading"><h2>我的快捷工作流</h2><span>{{ pinned.length }} 项置顶</span></div>
          <WorkflowToolGrid v-if="pinned.length" :records="pinned" :preferences="effective" :editing="editing"
            :sortable="sortable" :category-names="categoryNames" @open="(...args) => emit('open', ...args)"
            @change="toggle" @move="(id, target) => move('pinned', id, target)" />
          <p v-else class="workflow-panel">从业务分类或全部工具中置顶工作流，随时从这里进入。</p>
        </section>
        <section class="workflow-group" aria-label="业务分类">
          <div class="workflow-section-heading"><h2>业务分类</h2></div>
          <div class="sea ocean-grid">
            <article v-for="(item, index) in categoryList" :key="item.id"
              class="sea-card ocean-card workflow-category-card" :class="`ocean-tone-${item.tone}`"
              @dragover="draggingCategory && sortable ? $event.preventDefault() : undefined" @drop="onCategoryDrop($event, item.id)">
              <div class="ocean-card-stage" aria-hidden="true"><div class="ocean-card-glass" /><div class="ocean-card-sheen" /></div>
              <button type="button" class="workflow-category-open" :data-category-id="item.id" @click="navigate('workspace', item.id)">
                <span class="workflow-category-icon" aria-hidden="true"><WorkflowOceanIcon :icon="item.icon" /></span>
                <b>{{ item.name }}</b>
                <span class="workflow-category-description">{{ item.description }}</span>
                <span v-if="categoryCustomerPreviews.get(item.id)" class="workflow-category-description">{{ categoryCustomerPreviews.get(item.id) }}</span>
                <span class="workflow-category-count">{{ registry.byCategory(item.id).length }} 项工作流 <span aria-hidden="true">→</span></span>
                <span v-if="effective.hiddenCategoryIds.includes(item.id)" class="workflow-hidden">已隐藏</span>
              </button>
              <div v-if="editing" class="workflow-actions workflow-card-tools">
                <button type="button" class="workflow-button"
                  :aria-label="`${effective.hiddenCategoryIds.includes(item.id) ? '恢复显示' : '隐藏'}${item.name}`"
                  @click="toggle('hiddenCategoryIds', item.id)">{{ effective.hiddenCategoryIds.includes(item.id) ? '恢复显示' : '隐藏' }}</button>
                <WorkflowOrderControl v-if="sortable" :label="item.name" :first="index === 0" :last="index === categoryList.length - 1"
                  @drag="dragCategory($event, item.id)" @end="draggingCategory = ''"
                  @move="delta => { const destination = categoryList[index + delta]; if (destination) moveCategory(item.id, destination.id) }" />
              </div>
            </article>
          </div>
        </section>
        <section v-if="effective.showRecent" class="workflow-group" aria-label="最近使用">
          <div class="workflow-section-heading"><h2>最近使用</h2></div>
          <WorkflowToolGrid v-if="recent.length" :records="recent" :preferences="effective" :editing="editing"
            :category-names="categoryNames" @open="(...args) => emit('open', ...args)" @change="toggle" />
          <p v-else>打开工具后，最近访问的工作流会出现在这里。</p>
        </section>
        <section v-if="effective.showRecommendations && recommendations.length" class="workflow-group" aria-label="常用工具推荐">
          <div class="workflow-section-heading"><h2>常用工具推荐</h2></div>
          <WorkflowToolGrid :records="recommendations" :preferences="effective" :editing="editing"
            :category-names="categoryNames" @open="(...args) => emit('open', ...args)" @change="toggle" />
        </section>
      </template>

      <section v-else-if="view === 'favorites'" class="workflow-group" aria-label="我的收藏">
        <div class="workflow-section-heading"><h2>我的收藏</h2><span>{{ favorites.length }} 项</span></div>
        <WorkflowToolGrid v-if="favorites.length" :records="favorites" :preferences="effective" :editing="editing"
          :sortable="sortable" :category-names="categoryNames" @open="(...args) => emit('open', ...args)"
          @change="toggle" @move="(id, target) => move('favorites', id, target)" />
        <p v-else>当前没有匹配的收藏。</p>
      </section>
      <template v-else>
        <section v-if="hiddenOnly && hiddenCategories.length" class="workflow-panel">
          <div class="workflow-section-heading"><h2>已隐藏分类</h2></div>
          <div class="workflow-actions">
            <button v-for="item in hiddenCategories" :key="item.id" type="button" class="workflow-button"
              @click="toggle('hiddenCategoryIds', item.id)">恢复显示{{ item.name }}</button>
          </div>
        </section>
        <section v-for="group in groups" :key="group.category.id" class="workflow-group" :aria-label="group.category.name">
          <div v-if="!category" class="workflow-section-heading"><h2>{{ group.category.name }}</h2><span>{{ group.records.length }} 项</span></div>
          <WorkflowToolGrid :records="group.records" :preferences="effective" :editing="editing"
            :sortable="sortable" :category-names="categoryNames" @open="(...args) => emit('open', ...args)"
            @change="toggle" @move="(id, target) => move(`category:${group.category.id}`, id, target)" />
        </section>
        <p v-if="!groups.length" class="workflow-panel" role="status">当前没有可显示的工作流。</p>
      </template>
    </div>
    <template #builder><slot name="builder" /></template>
  </WorkflowOceanScene>
</template>
