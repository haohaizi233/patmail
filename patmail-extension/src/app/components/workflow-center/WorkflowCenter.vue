<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import ThemeSelect from '../../../shell/components/ThemeSelect.vue'
import { confirmDialog } from '../../dialog'
import type { useWorkflowPreferences } from '../../composables/useWorkflowPreferences'
import { useWorkspaceTemplates } from '../../composables/useWorkspaceTemplates'
import { useResolvedWorkspace } from '../../composables/useResolvedWorkspace'
import { useGridReorderAnimation } from '../../composables/useGridReorderAnimation'
import { useRealtimeGridDrag } from '../../composables/useRealtimeGridDrag'
import type { AnchorMoveOp } from '../../../workflow/drag/types'
import type { PreferencePatch, UserWorkspacePreferences } from '../../../workflow/preferences/types'
import type { WorkspaceAction } from '../../../workflow/workspace/types'
import type { UserOrgProfile } from '../../../workflow/templates/role-inference'
import { buildWorkflowSearch, normalizeWorkflowSearch } from '../../../workflow/registry/registry'
import type { WorkflowOperationType, WorkflowRecord, WorkflowRegistry, WorkflowSearchFilters, WorkflowSource } from '../../../workflow/registry/types'
import WorkflowOceanIcon from '../workflow-ocean/WorkflowOceanIcon.vue'
import WorkflowOceanScene from '../workflow-ocean/WorkflowOceanScene.vue'
import {
  isKnowledgeOceanDesignsEnabled,
  isKnowledgeOceanExplorerEnabled,
  subscribeKnowledgeOceanGateChange,
} from '../../../knowledge-ocean/explorer-gate'
import WorkflowOrderControl from './WorkflowOrderControl.vue'
import WorkflowRoleTemplate from './WorkflowRoleTemplate.vue'
import WorkflowToolGrid from './WorkflowToolGrid.vue'
import WorkflowViewNav from './WorkflowViewNav.vue'
import { SORT_BARRIER_KEY, type SortParticipant } from './sort-barrier'
import './workflow-center.css'

const props = defineProps<{
  registry: WorkflowRegistry
  state: ReturnType<typeof useWorkflowPreferences>
  active: boolean
  building: boolean
  profile?: UserOrgProfile
  autoRouteNotice?: string
}>()
const emit = defineEmits<{
  create: []
  explore: []
  open: [workflow: WorkflowRecord, intent: 'open' | 'use' | 'guide' | 'copy' | 'remove']
  refreshProfile: []
  'designs-tab-open': []
  'view-change': [view: Landing]
}>()

const exploreEnabled = isKnowledgeOceanExplorerEnabled()
const designsEnabled = ref(isKnowledgeOceanDesignsEnabled())
let unsubscribeDesignsGate: (() => void) | null = null
function onDesignsGateStorage(ev: StorageEvent): void {
  if (ev.key && !ev.key.includes('knowledgeOcean')) return
  const next = isKnowledgeOceanDesignsEnabled()
  designsEnabled.value = next
  if (!next && view.value === 'designs') {
    view.value = 'workspace'
  }
}
onMounted(() => {
  unsubscribeDesignsGate = subscribeKnowledgeOceanGateChange(() => {
    const next = isKnowledgeOceanDesignsEnabled()
    designsEnabled.value = next
    if (!next && view.value === 'designs') {
      view.value = 'workspace'
    }
  })
  window.addEventListener('storage', onDesignsGateStorage)
})
onBeforeUnmount(() => {
  unsubscribeDesignsGate?.()
  unsubscribeDesignsGate = null
  window.removeEventListener('storage', onDesignsGateStorage)
})

type Landing = 'workspace' | 'classic' | 'all' | 'favorites' | 'designs'
type PreferenceUpdate = (latest: UserWorkspacePreferences) => PreferencePatch
type ToggleField = 'favoriteWorkflowIds' | 'pinnedWorkflowIds' | 'hiddenWorkflowIds' | 'hiddenCategoryIds'
type SortGroup = 'pinned' | 'favorites' | 'classic' | `category:${string}`

const views = computed<{ id: Landing; label: string }[]>(() => {
  const base: { id: Landing; label: string }[] = [
    { id: 'workspace', label: '我的工作台' },
    { id: 'classic', label: '平铺所有' },
    { id: 'all', label: '全部工具' },
    { id: 'favorites', label: '我的收藏' },
  ]
  if (designsEnabled.value) {
    base.push({ id: 'designs', label: '我的设计' })
  }
  return base
})
const operationOptions = { readonly: '只读', write: '写入', hybrid: '读写', unknown: '未标注' }
const sortOptions = [
  { value: 'personal', label: '个人顺序' },
  { value: 'name', label: '名称' },
  { value: 'recent', label: '最近使用' },
  { value: 'frequency', label: '使用频率' },
]
const sourceOptions = [
  { value: '', label: '全部来源' },
  { value: 'system', label: '系统' },
  { value: 'custom', label: '自定义' },
]

const { preferences, ready, error, scope } = props.state
const view = ref<Landing>('workspace')
const category = ref('')
const query = ref('')
const searchField = ref<HTMLInputElement>()
const filters = ref<WorkflowSearchFilters>({})
const sort = ref('personal')
const hiddenOnly = ref(false)
const searchScope = ref<'global' | 'category' | 'favorites'>('global')
const selection = ref(-1)
const editing = ref(false)
const saving = ref(false)
const notice = ref('')
const panel = ref<InstanceType<typeof WorkflowRoleTemplate>>()
const updates = ref<PreferenceUpdate[]>([])
const viewMemory = new Map<string, { scrollTop: number; filters: WorkflowSearchFilters; sort: string; hiddenOnly: boolean }>()
const scopeLandingCache = new Map<string, Landing>()
let navSeq = 0
let editSessionId = 0
let userNavigated = false
const sortParticipants = new Set<SortParticipant>()
const activeGridSortGroups = ref<Set<string>>(new Set())
provide(SORT_BARRIER_KEY, {
  register(participant) {
    sortParticipants.add(participant)
    return () => {
      sortParticipants.delete(participant)
    }
  },
  setActive(groupId, active) {
    const next = new Set(activeGridSortGroups.value)
    if (active) next.add(groupId)
    else next.delete(groupId)
    activeGridSortGroups.value = next
  },
})

const categoryGridHost = ref<HTMLElement | null>(null)
const {
  isReorderAnimating: categoryReorderAnimating,
  animateReorder: animateCategoryReorder,
  cancelReorderAnimation: cancelCategoryReorder,
} = useGridReorderAnimation(categoryGridHost)
const {
  phase: categoryDragPhase,
  activeId: categoryDragActiveId,
  keyboardActiveId: categoryKeyboardActiveId,
  interactionMode: categoryInteractionMode,
  isPointerActive: isCategoryPointerActive,
  projectedOrder: categoryRawProjectedOrder,
  overlayStyle: categoryDragOverlayStyle,
  liveAnnouncement: categoryDragLive,
  slotStyle: categoryDragSlotStyle,
  onHandlePointerDown: onCategoryPointerDown,
  onHandleKeyDown: onCategoryKeyDown,
  displayOrder: displayCategoryOrder,
  flushPendingSort: flushCategoryDrag,
  cancelDrag: cancelCategoryDrag,
} = useRealtimeGridDrag({
  groupId: 'categories',
  container: categoryGridHost,
  getOrder: () => categoryList.value.map(item => item.id),
  isEnabled: () => sortable.value,
  onBeforeDragStart: () => cancelCategoryReorder(),
  onKeyboardAnimate: (req, apply) => animateCategoryReorder(req, apply),
  onCommit: (movedId, projected, anchor) => {
    commitOrder('categories', movedId, projected, anchor)
  },
})
const isCategorySortActive = computed(
  () => categoryDragPhase.value !== 'idle' || Boolean(categoryKeyboardActiveId.value) || categoryReorderAnimating.value
)
function moveCategoryAnimated(id: string, delta: -1 | 1): void {
  if (!sortable.value || isCategoryPointerActive.value || Boolean(categoryKeyboardActiveId.value)) return
  const prev = categoryList.value.map(c => c.id)
  const idx = prev.indexOf(id)
  const target = prev[idx + delta]
  if (idx < 0 || !target) return
  const next = prev.filter(item => item !== id)
  next.splice(idx + delta, 0, id)
  void animateCategoryReorder(
    { activeId: id, previousOrder: prev, nextOrder: next, reason: 'button' },
    () => change(current => resolvedWorkspace.buildOrderOverridePatch(current, 'categories', id, target))
  )
}
const categoryDisplayIds = computed(() => displayCategoryOrder(categoryList.value.map(item => item.id)))
const categoryProjectedOrder = computed(() =>
  isCategoryPointerActive.value || categoryKeyboardActiveId.value
    ? categoryRawProjectedOrder.value
    : categoryList.value.map(item => item.id)
)
const displayCategories = computed(() => {
  const map = new Map(categoryList.value.map(item => [item.id, item]))
  return categoryDisplayIds.value.flatMap(id => {
    const cat = map.get(id)
    return cat ? [cat] : []
  })
})
function flushAllSorts(): void {
  flushCategoryDrag()
  for (const participant of sortParticipants) {
    participant.flush()
  }
}
function cancelAllSorts(): void {
  cancelCategoryDrag()
  cancelCategoryReorder()
  for (const participant of sortParticipants) {
    participant.cancel()
  }
}
const activeCategoryOverlay = computed(() =>
  categoryDragActiveId.value ? categoryList.value.find(c => c.id === categoryDragActiveId.value) ?? null : null
)

const search = computed(() => buildWorkflowSearch(props.registry))
const searching = computed(() => Boolean(normalizeWorkflowSearch(query.value)))
const activeFilters = computed(() => Object.values(filters.value).some(Boolean))
const categoryNames = computed(() => new Map(props.registry.categories.map(item => [item.id, item.name])))
const stats = computed(() => {
  const custom = props.registry.workflows.filter(record => record.metadata.source === 'custom').length
  return { total: props.registry.workflows.length, custom, systemAndTool: props.registry.workflows.length - custom }
})
const effective = computed(() => updates.value.reduce((current, update) => ({ ...current, ...update(current) }), preferences.value))
const templatesState = useWorkspaceTemplates(() => scope.value, () => props.registry)
const resolvedWorkspace = useResolvedWorkspace({
  registry: () => props.registry,
  preferencesState: props.state,
  templatesState,
  effectivePreferences: () => effective.value,
  isInteractionActive: () => isCategorySortActive.value || activeGridSortGroups.value.size > 0,
})
const resolvedLayout = computed(() => resolvedWorkspace.resolved.value.effectiveLayout)
const effectiveViewPreferences = computed<UserWorkspacePreferences>(() => ({
  ...effective.value,
  ...resolvedLayout.value,
}))
const showTemplateUpdateDiff = ref(false)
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

const categoryFilterOptions = computed(() => [
  { value: '', label: '全部分类' },
  ...props.registry.categories.map(item => ({ value: item.id, label: item.name })),
])
const customerFilterOptions = computed(() => [
  { value: '', label: '全部客户' },
  ...customers.value.map(item => ({ value: item.id, label: item.name })),
])
const platformFilterOptions = computed(() => [
  { value: '', label: '全部平台' },
  ...platforms.value.map(item => ({ value: item, label: item })),
])
const tagFilterOptions = computed(() => [
  { value: '', label: '全部标签' },
  ...tags.value.map(item => ({ value: item, label: item })),
])
const operationFilterOptions = computed(() => [
  { value: '', label: '全部操作' },
  ...Object.entries(operationOptions).map(([id, label]) => ({ value: id, label })),
])

const filterCategoryId = computed({
  get: () => filters.value.categoryId ?? '',
  set: (val: string) => { filters.value = { ...filters.value, categoryId: val || undefined } },
})
const filterCustomerId = computed({
  get: () => filters.value.customerId ?? '',
  set: (val: string) => { filters.value = { ...filters.value, customerId: val || undefined } },
})
const filterPlatform = computed({
  get: () => filters.value.platform ?? '',
  set: (val: string) => { filters.value = { ...filters.value, platform: val || undefined } },
})
const filterTag = computed({
  get: () => filters.value.tag ?? '',
  set: (val: string) => { filters.value = { ...filters.value, tag: val || undefined } },
})
const filterOperationType = computed({
  get: () => filters.value.operationType ?? '',
  set: (val: string) => { filters.value = { ...filters.value, operationType: (val || undefined) as WorkflowOperationType | undefined } },
})
const filterSource = computed({
  get: () => filters.value.source ?? '',
  set: (val: string) => { filters.value = { ...filters.value, source: (val || undefined) as WorkflowSource | undefined } },
})

const activeCategory = computed(() => props.registry.categories.find(item => item.id === category.value))
const categoryList = computed(() => orderItems(props.registry.categories, resolvedLayout.value.categoryOrder, item => item.id)
  .filter(item => editing.value || (item.defaultVisible && !resolvedLayout.value.hiddenCategoryIds.includes(item.id)
    && (item.id !== 'uncategorized' || props.registry.byCategory(item.id).length > 0))))
const categoryCustomerPreviews = computed(() => new Map(props.registry.categories.map(item => [
  item.id, [...new Set(props.registry.byCategory(item.id).flatMap(record => record.metadata.customerNames))].slice(0, 3).join(' · ')
])))
const hiddenCategories = computed(() => props.registry.categories.filter(item => resolvedLayout.value.hiddenCategoryIds.includes(item.id)))
const searchResults = computed(() => {
  const activeScope = searching.value ? searchScope.value : 'global'
  const scopedCategory = activeScope === 'category' && category.value ? category.value : filters.value.categoryId
  return search.value(query.value, {
    ...filters.value,
    categoryId: searching.value ? scopedCategory : category.value || filters.value.categoryId
  }).filter(({ workflow }) => (!hiddenOnly.value || resolvedLayout.value.hiddenWorkflowIds.includes(workflow.metadata.id))
    && ((activeScope !== 'favorites' && view.value !== 'favorites') || resolvedLayout.value.favoriteWorkflowIds.includes(workflow.metadata.id)))
})
const resultMap = computed(() => new Map(searchResults.value.map(result => [result.workflow.metadata.id, result])))
const filteredRecords = computed(() => searchResults.value.map(result => result.workflow))
const classicRecords = computed(() => sortRecords(
  filteredRecords.value.filter(record => editing.value || hiddenOnly.value || !resolvedLayout.value.hiddenWorkflowIds.includes(record.metadata.id)),
  resolvedLayout.value.flatWorkflowOrder ?? []
))
const pinned = computed(() => resolveIds(resolvedLayout.value.pinnedWorkflowIds, editing.value))
const roleRecommendedRecords = computed(() => resolveIds(resolvedWorkspace.roleRecommendedWorkflowIds.value).slice(0, 8))
const favorites = computed(() => sortRecords(filteredRecords.value, resolvedLayout.value.favoriteOrder))
const recent = computed(() => resolveIds(effective.value.recentWorkflowIds).slice(0, 10))
const recommendations = computed(() => resolveIds(props.state.recommendations.value).slice(0, 4))
const groups = computed(() => props.registry.categories.map(item => ({
  category: item,
  records: sortRecords(filteredRecords.value.filter(record => record.metadata.categoryId === item.id
    && (!category.value || editing.value || !resolvedLayout.value.hiddenWorkflowIds.includes(record.metadata.id))),
  resolvedLayout.value.workflowOrderByCategory[item.id] ?? [])
})).filter(group => group.records.length > 0))
const sortable = computed(() => editing.value && !saving.value && !searching.value && !activeFilters.value && !hiddenOnly.value && sort.value === 'personal')
const selected = computed(() => filteredRecords.value[selection.value])

function resolveIds(ids: readonly string[], includeHidden = false): WorkflowRecord[] {
  return ids.flatMap(id => {
    const record = props.registry.get(id)
    return record && (includeHidden || !resolvedLayout.value.hiddenWorkflowIds.includes(id)) ? [record] : []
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
  const nextValue = !resolvedLayout.value[field].includes(id)
  const action: WorkspaceAction =
    field === 'pinnedWorkflowIds'
      ? { type: 'set-pinned', workflowId: id, value: nextValue }
      : field === 'favoriteWorkflowIds'
        ? { type: 'set-favorite', workflowId: id, value: nextValue }
        : field === 'hiddenWorkflowIds'
          ? { type: 'set-hidden', workflowId: id, value: nextValue }
          : { type: 'set-category-hidden', categoryId: id, value: nextValue }
  change(current => resolvedWorkspace.buildActionOverridePatch(current, action))
}
function move(group: SortGroup, id: string, target: string): void {
  if (!sortable.value) return
  change(current => resolvedWorkspace.buildOrderOverridePatch(current, group, id, target))
}
function commitOrder(group: SortGroup | 'categories', movedId: string, projected: string[], anchor: AnchorMoveOp | null): void {
  if (!sortable.value) return
  void movedId
  change(current => resolvedWorkspace.buildOrderOverridePatch(current, group, projected, anchor))
}
function currentLocation(): string { return category.value ? `category:${category.value}` : view.value }
async function navigate(next: Landing, nextCategory = '', remember = true): Promise<void> {
  const seq = ++navSeq
  if (remember) userNavigated = true
  cancelAllSorts()
  const scroller = document.querySelector<HTMLElement>('.workspace')
  if (scroller) viewMemory.set(currentLocation(), { scrollTop: scroller.scrollTop, filters: { ...filters.value }, sort: sort.value, hiddenOnly: hiddenOnly.value })
  view.value = next
  category.value = nextCategory
  query.value = ''
  const saved = viewMemory.get(currentLocation())
  filters.value = saved?.filters ?? {}
  hiddenOnly.value = saved?.hiddenOnly ?? false
  sort.value = saved?.sort ?? 'personal'
  if (!nextCategory && next !== 'designs') scopeLandingCache.set(scope.value, next)
  if (next === 'designs') {
    emit('designs-tab-open')
  }
  if (remember && !editing.value && ready.value && !nextCategory && next !== 'designs' && preferences.value.preferredLandingView !== next) {
    void persist(() => ({ preferredLandingView: next }))
  }
  await nextTick()
  if (seq === navSeq && scroller && (remember || saved || next === 'designs')) {
    scroller.scrollTop = saved?.scrollTop ?? 0
  }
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
  change(current => resolvedWorkspace.buildDisplayOverridePatch(current, { [field]: checked }))
}
function edit(): void {
  editSessionId += 1
  editing.value = true
  notice.value = ''
}
function cancelEdit(): void {
  editSessionId += 1
  cancelAllSorts()
  editing.value = false
  updates.value = []
}
async function finishEdit(): Promise<void> {
  if (saving.value) return
  flushAllSorts()
  const sessionAtStart = editSessionId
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
    if (saved && target === scope.value && sessionAtStart === editSessionId) cancelEdit()
  } finally { saving.value = false }
}
async function resetLayout(): Promise<void> {
  const target = scope.value
  const ok = await confirmDialog({ title: '恢复默认布局？', message: '将清除自定义顺序、置顶和隐藏设置。', confirmLabel: '恢复默认' })
  if (!ok || target !== scope.value) return
  change(() => ({ categoryOrder: [], workflowOrderByCategory: {}, flatWorkflowOrder: [], pinnedWorkflowIds: [], favoriteOrder: [],
    hiddenCategoryIds: [], hiddenWorkflowIds: [], selectedRoleTemplate: null, preferredLandingView: 'workspace',
    templateBinding: undefined, userOverrides: undefined, templateBaseline: null }))
}
async function clearHistory(): Promise<void> {
  const target = scope.value
  const ok = await confirmDialog({ title: '清除使用记录？', message: '最近使用和基于访问记录的推荐将重新开始。', confirmLabel: '清除记录' })
  if (ok && target === scope.value) change(() => ({ recentWorkflowIds: [], usageStatistics: {} }))
}
watch(searchResults, () => { selection.value = searching.value ? 0 : -1 })
watch([sortable, view, category, query, hiddenOnly, sort], ([canSort]) => {
  if (!canSort) {
    cancelCategoryDrag()
    cancelCategoryReorder()
  }
})
watch(() => categoryList.value.map(c => c.id).join(','), () => {
  if (isCategoryPointerActive.value && categoryDragActiveId.value && !categoryList.value.some(c => c.id === categoryDragActiveId.value)) {
    cancelCategoryDrag()
  }
})
watch(scope, nextScope => {
  cancelAllSorts()
  navSeq += 1
  userNavigated = false
  cancelEdit()
  notice.value = ''
  panel.value?.close()
  viewMemory.clear()
  view.value = scopeLandingCache.get(nextScope) ?? 'workspace'
  category.value = ''
  query.value = ''
  filters.value = {}
  hiddenOnly.value = false
  sort.value = 'personal'
  nextTick(() => document.querySelector<HTMLElement>('.workspace')?.scrollTo(0, 0))
}, { flush: 'sync' })
watch(view, next => {
  emit('view-change', next)
}, { immediate: true })

defineExpose({
  openDesignsView: async () => {
    if (!designsEnabled.value) return
    await navigate('designs', '', false)
  },
})

watch(ready, value => {
  if (!value || userNavigated) return
  const landing = preferences.value.preferredLandingView
  scopeLandingCache.set(scope.value, landing)
  if (landing !== view.value && (landing === 'classic' || landing === 'all' || landing === 'favorites')) {
    void navigate(landing, '', false)
  }
}, { immediate: true })
</script>

<template>
  <WorkflowOceanScene :active="active" :building="building" :stats="stats">
    <template #heading-extra>
      <div v-if="activeCategory" class="workflow-category-bar">
        <button type="button" class="workflow-category-back" @click="navigate('workspace')">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M10 3.5L5.5 8L10 12.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span>返回工作台</span>
        </button>
        <span class="workflow-crumb-sep" aria-hidden="true">/</span>
        <h2>{{ activeCategory.name }}</h2>
        <span class="workflow-count-pill">{{ registry.byCategory(activeCategory.id).length }} 项</span>
        <span class="workflow-inline-desc">{{ activeCategory.description }}</span>
      </div>
    </template>
    <template #search>
      <div class="ocean-search" role="search" aria-label="工作流">
        <span class="ocean-search-icon" aria-hidden="true">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round">
            <circle cx="8.5" cy="8.5" r="4.75" />
            <path d="m12 12 3.75 3.75" />
          </svg>
        </span>
        <input
          ref="searchField"
          v-model="query"
          type="search"
          aria-label="搜索工作流"
          placeholder="搜索工作流、客户或平台…"
          autocomplete="off"
          @keydown="searchKey"
        >
        <button v-if="query" type="button" aria-label="清空搜索" @click="clearSearch">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true">
            <path d="m5.75 5.75 8.5 8.5m0-8.5-8.5 8.5" />
          </svg>
        </button>
      </div>
    </template>
    <div class="workflow-center">
      <header class="workflow-toolbar">
        <WorkflowViewNav :views="views" :active-view="view" :in-category="Boolean(category)" @select="navigate($event)" />
        <div class="workflow-actions">
          <button
            v-if="!searching && !editing && exploreEnabled"
            type="button"
            class="workflow-button workflow-button-ocean"
            data-testid="workflow-ocean-explore-btn"
            @click="emit('explore')"
          >探索知识海洋</button>
          <button
            v-if="!searching && !editing"
            type="button"
            class="workflow-button"
            data-testid="workflow-ocean-add-card"
            @click="emit('create')"
          >新建工作流</button>
          <button
            v-if="!editing"
            type="button"
            class="workflow-button"
            :disabled="!ready"
            @click="edit"
          >自定义工作台</button>
          <template v-else>
            <button type="button" class="workflow-button" :disabled="saving" @click="cancelEdit">取消编辑</button>
            <button type="button" class="workflow-button workflow-button-primary" :disabled="saving" @click="finishEdit">{{ saving ? '保存中…' : '完成' }}</button>
          </template>
        </div>
      </header>

      <p v-if="notice || error" class="workflow-alarm" role="alert">{{ notice || '无法读取或保存工作台偏好。' }}</p>
      <p v-else-if="autoRouteNotice" class="workflow-hint-line" role="status">{{ autoRouteNotice }}</p>

      <div
        v-if="resolvedWorkspace.resolved.value.status === 'missing-template' && !editing"
        class="workflow-panel workflow-panel-compact"
        data-testid="workspace-missing-template-banner"
        role="status"
      >
        <div class="workflow-actions">
          <span>
            原绑定模板「{{ resolvedWorkspace.resolved.value.templateId }}」已不存在，已为您保留当前个人布局与快捷工作流。
          </span>
          <button type="button" class="workflow-button workflow-button-primary" @click="panel?.open()">重新选择模板</button>
          <button type="button" class="workflow-button" @click="resolvedWorkspace.unbindTemplate()">取消模板绑定</button>
        </div>
      </div>

      <div
        v-if="resolvedWorkspace.hasPendingUpdate.value && !editing"
        class="workflow-panel workflow-panel-compact"
        data-testid="workspace-template-update-banner"
        role="status"
      >
        <div class="workflow-actions">
          <span>
            「{{ resolvedWorkspace.resolved.value.templateName || '当前模板' }}」已更新
            <template v-if="resolvedWorkspace.resolved.value.diff.addedWorkflowIds.length">
              ，新增 {{ resolvedWorkspace.resolved.value.diff.addedWorkflowIds.length }} 项岗位工作流
            </template>
            ，您的个人设置已保留。
          </span>
          <button type="button" class="workflow-button" @click="showTemplateUpdateDiff = !showTemplateUpdateDiff">
            {{ showTemplateUpdateDiff ? '收起变化' : '查看变化' }}
          </button>
          <button type="button" class="workflow-button workflow-button-primary" @click="resolvedWorkspace.acceptUpdate()">接受更新</button>
          <button type="button" class="workflow-button" @click="resolvedWorkspace.deferUpdate()">暂缓</button>
          <button v-if="resolvedWorkspace.canRollback.value" type="button" class="workflow-button" @click="resolvedWorkspace.rollbackUpdate()">回退上次更新</button>
        </div>
        <div v-if="showTemplateUpdateDiff" class="wft-preview-block">
          <p v-if="resolvedWorkspace.resolved.value.diff.addedWorkflowIds.length">
            新增工作流：{{ resolvedWorkspace.resolved.value.diff.addedWorkflowIds.map(id => registry.get(id)?.metadata.title ?? id).join('、') }}
          </p>
          <p v-if="resolvedWorkspace.resolved.value.diff.addedDefaultPins.length">
            推荐置顶：{{ resolvedWorkspace.resolved.value.diff.addedDefaultPins.map(id => registry.get(id)?.metadata.title ?? id).join('、') }}
          </p>
          <p v-if="resolvedWorkspace.resolved.value.diff.preservedOverrides.length">
            保留个人配置：{{ resolvedWorkspace.resolved.value.diff.preservedOverrides.join('、') }}
          </p>
        </div>
      </div>

      <section v-if="editing" class="workflow-panel workflow-panel-compact">
        <div class="workflow-actions">
          <strong class="workflow-panel-title">布局设置</strong>
          <span class="workflow-count-pill">{{ scope === 'local:default' ? '本机档案' : 'EASY 账号档案' }}</span>
          <span v-if="resolvedWorkspace.resolved.value.templateName" class="workflow-count-pill">
            模板：{{ resolvedWorkspace.resolved.value.templateName }}（{{ resolvedWorkspace.resolved.value.updateMode === 'follow' ? '智能跟随' : resolvedWorkspace.resolved.value.updateMode === 'manual' ? '手动确认' : '已冻结' }}）
          </span>
          <button type="button" class="workflow-button" :disabled="saving" @click="resetLayout">恢复默认</button>
          <button type="button" class="workflow-button" :disabled="saving" @click="panel?.open()">岗位模板</button>
          <button v-if="resolvedWorkspace.resolved.value.templateId" type="button" class="workflow-button" :disabled="saving" @click="resolvedWorkspace.clearPersonalLayout()">清除个人布局</button>
          <button
            v-if="resolvedWorkspace.resolved.value.templateId"
            type="button"
            class="workflow-button"
            :disabled="saving"
            @click="resolvedWorkspace.setUpdateMode(resolvedWorkspace.resolved.value.updateMode === 'frozen' ? 'follow' : 'frozen')"
          >{{ resolvedWorkspace.resolved.value.updateMode === 'frozen' ? '恢复动态跟随' : '冻结当前布局' }}</button>
          <button v-if="resolvedWorkspace.resolved.value.templateId" type="button" class="workflow-button" :disabled="saving" @click="resolvedWorkspace.unbindTemplate()">取消模板绑定</button>
          <button type="button" class="workflow-button" :disabled="saving" @click="clearHistory">清除使用记录</button>
          <label class="workflow-toggle-pill">
            <input type="checkbox" :checked="effective.showRecent" :disabled="saving" @change="setDisplay('showRecent', $event)">
            <span>最近使用</span>
          </label>
          <label class="workflow-toggle-pill">
            <input type="checkbox" :checked="effective.showRecommendations" :disabled="saving" @change="setDisplay('showRecommendations', $event)">
            <span>常用推荐</span>
          </label>
        </div>
        <p v-if="!sortable" class="workflow-hint-line">清除筛选并选择个人顺序后可调整排序。</p>
      </section>

      <WorkflowRoleTemplate
        ref="panel"
        :registry="registry"
        :customers="customers"
        :preferences="effectiveViewPreferences"
        :scope="scope"
        :profile="profile"
        :resolved="resolvedWorkspace.resolved.value"
        :can-rollback="resolvedWorkspace.canRollback.value"
        @apply="patch => change(() => patch)"
        @bind="(tpl, mode) => resolvedWorkspace.bindTemplate(tpl, mode)"
        @accept-update="resolvedWorkspace.acceptUpdate()"
        @defer-update="resolvedWorkspace.deferUpdate()"
        @rollback-update="resolvedWorkspace.rollbackUpdate()"
        @set-update-mode="mode => resolvedWorkspace.setUpdateMode(mode)"
        @clear-personal="resolvedWorkspace.clearPersonalLayout()"
        @unbind="resolvedWorkspace.unbindTemplate()"
        @refresh-profile="emit('refreshProfile')"
      />

      <div v-if="(searching || category || view !== 'workspace') && view !== 'designs'" class="workflow-filters workflow-panel workflow-panel-compact">
        <label v-if="searching || !category" class="workflow-inline-select">
          <span>分类</span>
          <ThemeSelect v-model="filterCategoryId" :options="categoryFilterOptions" aria-label="分类" />
        </label>
        <label class="workflow-inline-select">
          <span>客户</span>
          <ThemeSelect v-model="filterCustomerId" :options="customerFilterOptions" aria-label="客户" />
        </label>
        <label class="workflow-inline-select">
          <span>平台</span>
          <ThemeSelect v-model="filterPlatform" :options="platformFilterOptions" aria-label="平台" />
        </label>
        <label class="workflow-inline-select">
          <span>标签</span>
          <ThemeSelect v-model="filterTag" :options="tagFilterOptions" aria-label="标签" />
        </label>
        <label v-if="!category" class="workflow-inline-select">
          <span>操作</span>
          <ThemeSelect v-model="filterOperationType" :options="operationFilterOptions" aria-label="操作类型" />
        </label>
        <label v-if="!category" class="workflow-inline-select">
          <span>来源</span>
          <ThemeSelect v-model="filterSource" :options="sourceOptions" aria-label="来源" />
        </label>
        <label v-if="!searching" class="workflow-inline-select">
          <span>排序</span>
          <ThemeSelect v-model="sort" :options="sortOptions" aria-label="排序" />
        </label>
        <label v-if="!category" class="workflow-toggle-pill">
          <input v-model="hiddenOnly" type="checkbox">
          <span>仅已隐藏</span>
        </label>
        <button v-if="activeFilters || hiddenOnly" type="button" class="workflow-button" @click="filters = {}; hiddenOnly = false">清除筛选</button>
      </div>

      <section v-if="searching" class="workflow-group" aria-label="搜索结果">
        <div class="workflow-section-heading" role="status">
          <h2>{{ searchScope === 'favorites' || view === 'favorites' ? '收藏搜索结果' : searchScope === 'category' && activeCategory ? `${activeCategory.name} · 搜索结果` : '全局搜索结果' }}</h2>
          <span class="workflow-count-pill">{{ filteredRecords.length }} 项</span>
          <div class="workflow-actions" role="group" aria-label="搜索范围">
            <button type="button" class="workflow-button" :aria-pressed="searchScope === 'global'" @click="searchScope = 'global'">全局</button>
            <button v-if="category" type="button" class="workflow-button" :aria-pressed="searchScope === 'category'" @click="searchScope = 'category'">当前分类</button>
            <button type="button" class="workflow-button" :aria-pressed="searchScope === 'favorites'" @click="searchScope = 'favorites'">我的收藏</button>
          </div>
        </div>
        <WorkflowToolGrid
          v-if="filteredRecords.length"
          :records="filteredRecords"
          :preferences="effectiveViewPreferences"
          :editing="editing"
          :selected="selected?.metadata.id"
          :results="resultMap"
          :category-names="categoryNames"
          @open="(...args) => emit('open', ...args)"
          @change="toggle"
        />
        <p v-else class="ocean-search-empty" role="status">未找到匹配的工作流</p>
      </section>

      <template v-else-if="view === 'workspace' && !category">
        <section class="workflow-group" data-testid="workflow-pinned">
          <div class="workflow-section-heading">
            <h2>我的快捷工作流</h2>
            <span class="workflow-count-pill">{{ pinned.length }} 项置顶</span>
          </div>
          <WorkflowToolGrid
            v-if="pinned.length"
            group-id="pinned"
            :records="pinned"
            :preferences="effectiveViewPreferences"
            :editing="editing"
            :sortable="sortable"
            :category-names="categoryNames"
            @open="(...args) => emit('open', ...args)"
            @change="toggle"
            @move="(id, target) => move('pinned', id, target)"
            @commit-order="(movedId, order, anchor) => commitOrder('pinned', movedId, order, anchor)"
          />
          <p v-else class="workflow-panel">从业务分类或全部工具中置顶工作流，随时从这里进入。</p>
        </section>

        <section
          v-if="resolvedWorkspace.resolved.value.templateId && roleRecommendedRecords.length"
          class="workflow-group"
          data-testid="workflow-role-recommendations"
          aria-label="岗位推荐工作流"
        >
          <div class="workflow-section-heading">
            <h2>岗位推荐工作流</h2>
            <span class="workflow-count-pill">{{ roleRecommendedRecords.length }} 项</span>
            <span v-if="resolvedWorkspace.newWorkflowIds.value.length" class="workflow-count-pill">
              新增 {{ resolvedWorkspace.newWorkflowIds.value.length }} 项
            </span>
            <div class="workflow-actions">
              <button
                v-if="resolvedWorkspace.newWorkflowIds.value.length"
                type="button"
                class="workflow-button"
                @click="resolvedWorkspace.markNewWorkflowsSeen()"
              >我知道了</button>
              <button
                type="button"
                class="workflow-button"
                @click="resolvedWorkspace.recalculateRecommendedPins()"
              >重新计算推荐</button>
            </div>
          </div>
          <WorkflowToolGrid
            :records="roleRecommendedRecords"
            :preferences="effectiveViewPreferences"
            :editing="editing"
            :category-names="categoryNames"
            :new-workflow-ids="resolvedWorkspace.newWorkflowIds.value"
            @open="(...args) => emit('open', ...args)"
            @change="toggle"
          />
        </section>

        <section class="workflow-group" aria-label="业务分类">
          <div class="workflow-section-heading"><h2>业务分类</h2></div>
          <div
            ref="categoryGridHost"
            class="wfc-grid-host"
            :data-drag-phase="categoryDragPhase"
            :data-interaction-mode="categoryInteractionMode"
            :data-reorder-animating="categoryReorderAnimating ? 'true' : 'false'"
            :data-sort-active="isCategorySortActive ? 'true' : 'false'"
            :data-projected-order="categoryProjectedOrder.join(',')"
          >
            <span class="wfc-sr-only" aria-live="polite">{{ categoryDragLive }}</span>
            <div class="sea ocean-grid">
              <div
                v-for="(item, index) in displayCategories"
                :key="item.id"
                :data-drag-id="item.id"
                class="wfc-drag-slot"
                :class="{ 'is-drag-origin': isCategoryPointerActive && categoryDragActiveId === item.id }"
                :style="categoryDragSlotStyle(item.id)"
              >
                <article
                  class="sea-card ocean-card workflow-category-card"
                  :class="`ocean-tone-${item.tone}`"
                >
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
                    <button
                      type="button"
                      class="workflow-button"
                      :aria-label="`${effective.hiddenCategoryIds.includes(item.id) ? '恢复显示' : '隐藏'}${item.name}`"
                      @click="toggle('hiddenCategoryIds', item.id)"
                    >{{ effective.hiddenCategoryIds.includes(item.id) ? '恢复显示' : '隐藏' }}</button>
                    <WorkflowOrderControl
                      v-if="sortable"
                      :label="item.name"
                      :first="index === 0"
                      :last="index === displayCategories.length - 1"
                      :sorting="isCategorySortActive"
                      @dragstart="onCategoryPointerDown($event, item.id)"
                      @dragkey="onCategoryKeyDown($event, item.id)"
                      @move="delta => moveCategoryAnimated(item.id, delta)"
                    />
                  </div>
                </article>
              </div>
            </div>
            <Teleport to="body">
              <div v-if="isCategoryPointerActive && activeCategoryOverlay" class="wfc-drag-portal workflow-ocean workflow-center" aria-hidden="true">
                <div
                  class="wfc-drag-overlay"
                  data-drag-group="categories"
                  :data-phase="categoryDragPhase"
                  :style="categoryDragOverlayStyle"
                >
                  <article
                    class="sea-card ocean-card workflow-category-card wfc-drag-overlay-card"
                    :class="`ocean-tone-${activeCategoryOverlay.tone}`"
                    inert
                  >
                    <div class="ocean-card-stage" aria-hidden="true"><div class="ocean-card-glass" /><div class="ocean-card-sheen" /></div>
                    <div class="workflow-category-open">
                      <span class="workflow-category-icon" aria-hidden="true"><WorkflowOceanIcon :icon="activeCategoryOverlay.icon" /></span>
                      <b>{{ activeCategoryOverlay.name }}</b>
                      <span class="workflow-category-description">{{ activeCategoryOverlay.description }}</span>
                      <span v-if="categoryCustomerPreviews.get(activeCategoryOverlay.id)" class="workflow-category-description">{{ categoryCustomerPreviews.get(activeCategoryOverlay.id) }}</span>
                      <span class="workflow-category-count">{{ registry.byCategory(activeCategoryOverlay.id).length }} 项工作流 <span aria-hidden="true">→</span></span>
                    </div>
                  </article>
                </div>
              </div>
            </Teleport>
          </div>
        </section>

        <section v-if="effective.showRecent" class="workflow-group" aria-label="最近使用">
          <div class="workflow-section-heading"><h2>最近使用</h2></div>
          <WorkflowToolGrid
            v-if="recent.length"
            :records="recent"
            :preferences="effectiveViewPreferences"
            :editing="editing"
            :category-names="categoryNames"
            @open="(...args) => emit('open', ...args)"
            @change="toggle"
          />
          <p v-else>打开工具后，最近访问的工作流会出现在这里。</p>
        </section>

        <section v-if="effective.showRecommendations && recommendations.length" class="workflow-group" aria-label="常用工具推荐">
          <div class="workflow-section-heading"><h2>常用工具推荐</h2></div>
          <WorkflowToolGrid
            :records="recommendations"
            :preferences="effectiveViewPreferences"
            :editing="editing"
            :category-names="categoryNames"
            @open="(...args) => emit('open', ...args)"
            @change="toggle"
          />
        </section>
      </template>

      <section v-else-if="view === 'designs'" class="workflow-group" aria-label="我的设计">
        <slot name="designs" />
      </section>

      <section v-else-if="view === 'classic'" class="workflow-group" aria-label="平铺所有工作流">
        <div class="workflow-section-heading">
          <h2>平铺所有工作流</h2>
          <span class="workflow-count-pill">{{ classicRecords.length }} 项</span>
        </div>
        <WorkflowToolGrid
          v-if="classicRecords.length"
          group-id="classic"
          :records="classicRecords"
          :preferences="effectiveViewPreferences"
          :editing="editing"
          :sortable="sortable"
          :page-size="24"
          :category-names="categoryNames"
          @open="(...args) => emit('open', ...args)"
          @change="toggle"
          @move="(id, target) => move('classic', id, target)"
          @commit-order="(movedId, order, anchor) => commitOrder('classic', movedId, order, anchor)"
        />
        <p v-else class="workflow-panel" role="status">当前没有可显示的工作流。</p>
      </section>

      <section v-else-if="view === 'favorites'" class="workflow-group" aria-label="我的收藏">
        <div class="workflow-section-heading">
          <h2>我的收藏</h2>
          <span class="workflow-count-pill">{{ favorites.length }} 项</span>
        </div>
        <WorkflowToolGrid
          v-if="favorites.length"
          group-id="favorites"
          :records="favorites"
          :preferences="effectiveViewPreferences"
          :editing="editing"
          :sortable="sortable"
          :category-names="categoryNames"
          @open="(...args) => emit('open', ...args)"
          @change="toggle"
          @move="(id, target) => move('favorites', id, target)"
          @commit-order="(movedId, order, anchor) => commitOrder('favorites', movedId, order, anchor)"
        />
        <p v-else>当前没有匹配的收藏。</p>
      </section>

      <template v-else>
        <section v-if="hiddenOnly && hiddenCategories.length" class="workflow-panel">
          <div class="workflow-section-heading"><h2>已隐藏分类</h2></div>
          <div class="workflow-actions">
            <button
              v-for="item in hiddenCategories"
              :key="item.id"
              type="button"
              class="workflow-button"
              @click="toggle('hiddenCategoryIds', item.id)"
            >恢复显示{{ item.name }}</button>
          </div>
        </section>
        <section v-for="group in groups" :key="group.category.id" class="workflow-group" :aria-label="group.category.name">
          <div v-if="!category" class="workflow-section-heading">
            <h2>{{ group.category.name }}</h2>
            <span class="workflow-count-pill">{{ group.records.length }} 项</span>
          </div>
          <WorkflowToolGrid
            :group-id="`category:${group.category.id}`"
            :records="group.records"
            :preferences="effectiveViewPreferences"
            :editing="editing"
            :sortable="sortable"
            :category-names="categoryNames"
            @open="(...args) => emit('open', ...args)"
            @change="toggle"
            @move="(id, target) => move(`category:${group.category.id}`, id, target)"
            @commit-order="(movedId, order, anchor) => commitOrder(`category:${group.category.id}`, movedId, order, anchor)"
          />
        </section>
        <p v-if="!groups.length" class="workflow-panel" role="status">当前没有可显示的工作流。</p>
      </template>
    </div>
    <template #builder><slot name="builder" /></template>
  </WorkflowOceanScene>
</template>
