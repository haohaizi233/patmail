<script setup lang="ts">
import { computed, inject, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useGridReorderAnimation } from '../../composables/useGridReorderAnimation'
import { useRealtimeGridDrag } from '../../composables/useRealtimeGridDrag'
import type { AnchorMoveOp } from '../../../workflow/drag/types'
import type { WorkflowRecord, WorkflowSearchResult } from '../../../workflow/registry/types'
import type { UserWorkspacePreferences } from '../../../workflow/preferences/types'
import WorkflowOceanCard from '../workflow-ocean/WorkflowOceanCard.vue'
import WorkflowOrderControl from './WorkflowOrderControl.vue'
import { SORT_BARRIER_KEY } from './sort-barrier'

const props = withDefaults(defineProps<{
  groupId?: string
  records: readonly WorkflowRecord[]
  preferences: UserWorkspacePreferences
  editing?: boolean
  sortable?: boolean
  selected?: string
  results?: ReadonlyMap<string, WorkflowSearchResult>
  categoryNames: ReadonlyMap<string, string>
  pageSize?: number
  newWorkflowIds?: readonly string[]
}>(), {
  groupId: 'grid',
  selected: undefined,
  results: undefined,
  pageSize: 12,
  newWorkflowIds: undefined,
})

const emit = defineEmits<{
  open: [workflow: WorkflowRecord, intent: 'open' | 'use' | 'guide' | 'copy' | 'remove']
  change: [field: 'favoriteWorkflowIds' | 'pinnedWorkflowIds' | 'hiddenWorkflowIds', id: string]
  move: [id: string, target: string]
  commitOrder: [movedId: string, order: string[], anchor: AnchorMoveOp | null]
}>()

const page = ref(0)
const gridHost = ref<HTMLElement | null>(null)
const effectivePageSize = computed(() => Math.max(1, props.pageSize))
const pageCount = computed(() => Math.ceil(props.records.length / effectivePageSize.value))
const pageOffset = computed(() => page.value * effectivePageSize.value)
const baseVisibleRecords = computed(() => props.records.slice(pageOffset.value, pageOffset.value + effectivePageSize.value))
const recordMap = computed(() => new Map(props.records.map(r => [r.metadata.id, r])))

const reorder = reactive(useGridReorderAnimation(gridHost))

const drag = reactive(useRealtimeGridDrag({
  groupId: props.groupId,
  container: gridHost,
  getOrder: () => baseVisibleRecords.value.map(r => r.metadata.id),
  isEnabled: () => Boolean(props.sortable),
  onBeforeDragStart: () => reorder.cancelReorderAnimation(),
  onKeyboardAnimate: (req, apply) => reorder.animateReorder(req, apply),
  onCommit: (movedId, projectedPageOrder, anchor) => {
    const fullIds = props.records.map(r => r.metadata.id)
    const nextFull = [
      ...fullIds.slice(0, pageOffset.value),
      ...projectedPageOrder,
      ...fullIds.slice(pageOffset.value + projectedPageOrder.length),
    ]
    emit('commitOrder', movedId, nextFull, anchor)
  },
}))

const barrier = inject(SORT_BARRIER_KEY, null)
const unregisterBarrier = barrier?.register({
  flush: () => drag.flushPendingSort(),
  cancel: () => {
    drag.cancelDrag()
    reorder.cancelReorderAnimation()
  },
})
onBeforeUnmount(() => {
  barrier?.setActive?.(props.groupId, false)
  unregisterBarrier?.()
})

const isPointerActive = computed(() => drag.isPointerActive)
const isSortInteractionActive = computed(() => drag.phase !== 'idle' || Boolean(drag.keyboardActiveId) || reorder.isReorderAnimating)
watch(
  isSortInteractionActive,
  active => {
    barrier?.setActive?.(props.groupId, active)
  },
  { immediate: true, flush: 'sync' }
)
const displayOrderIds = computed(() => drag.displayOrder(baseVisibleRecords.value.map(r => r.metadata.id)))
const projectedOrderIds = computed(() =>
  isPointerActive.value || drag.keyboardActiveId
    ? drag.projectedOrder
    : baseVisibleRecords.value.map(r => r.metadata.id)
)
const visibleRecords = computed(() =>
  displayOrderIds.value.flatMap(id => {
    const rec = recordMap.value.get(id)
    return rec ? [rec] : []
  })
)
const activeOverlayRecord = computed(() => (drag.activeId ? recordMap.value.get(drag.activeId) ?? null : null))

watch(pageCount, count => {
  page.value = Math.min(page.value, Math.max(0, count - 1))
})
watch(() => [props.selected, props.records, effectivePageSize.value] as const, ([selected]) => {
  if (!selected) return
  const index = props.records.findIndex(record => record.metadata.id === selected)
  if (index >= 0) page.value = Math.floor(index / effectivePageSize.value)
})
watch([() => props.sortable, page], ([enabled], [, prevPage]) => {
  if (!enabled || page.value !== prevPage) {
    drag.cancelDrag()
    reorder.cancelReorderAnimation()
  }
})
watch(() => props.records.map(r => r.metadata.id).join(','), () => {
  if (isPointerActive.value && drag.activeId && !recordMap.value.has(drag.activeId)) {
    drag.cancelDrag()
  }
})

function cardAction(workflow: WorkflowRecord, intent: 'open' | 'use' | 'guide' | 'copy' | 'remove'): void {
  if (!props.editing) emit('open', workflow, intent)
}

function moveBy(id: string, delta: -1 | 1): void {
  if (!props.sortable || isPointerActive.value || Boolean(drag.keyboardActiveId)) return
  const previousOrder = props.records.map(r => r.metadata.id)
  const currentIndex = previousOrder.indexOf(id)
  const targetId = previousOrder[currentIndex + delta]
  if (currentIndex < 0 || !targetId) return
  const nextOrder = previousOrder.filter(item => item !== id)
  nextOrder.splice(currentIndex + delta, 0, id)
  void reorder.animateReorder(
    { activeId: id, previousOrder, nextOrder, reason: 'button' },
    () => emit('move', id, targetId)
  )
}

function moveEdge(id: string, target: 'start' | 'end'): void {
  if (!props.sortable || isPointerActive.value || Boolean(drag.keyboardActiveId)) return
  const previousOrder = props.records.map(r => r.metadata.id)
  const targetRecord = target === 'start' ? props.records[0] : props.records[props.records.length - 1]
  if (!targetRecord || targetRecord.metadata.id === id) return
  const nextOrder = previousOrder.filter(item => item !== id)
  if (target === 'start') nextOrder.unshift(id)
  else nextOrder.push(id)
  void reorder.animateReorder(
    { activeId: id, previousOrder, nextOrder, reason: 'edge' },
    () => emit('move', id, targetRecord.metadata.id)
  )
}

function chipsFor(workflow: WorkflowRecord): string[] {
  return [...new Set([
    props.categoryNames.get(workflow.metadata.categoryId),
    ...workflow.metadata.customerNames,
    ...workflow.metadata.platforms,
    ...workflow.metadata.patentTypes,
    ...workflow.metadata.tags,
  ].filter((x): x is string => Boolean(x)))].slice(0, 7)
}
</script>

<template>
  <div
    ref="gridHost"
    class="wfc-grid-host"
    :data-drag-phase="drag.phase"
    :data-interaction-mode="drag.interactionMode"
    :data-reorder-animating="reorder.isReorderAnimating ? 'true' : 'false'"
    :data-sort-active="isSortInteractionActive ? 'true' : 'false'"
    :data-projected-order="projectedOrderIds.join(',')"
  >
    <span class="wfc-sr-only" aria-live="polite">{{ drag.liveAnnouncement }}</span>
    <div class="sea ocean-grid" :data-workflow-result-total="records.length">
      <div
        v-for="(workflow, index) in visibleRecords"
        :key="workflow.metadata.id"
        :data-drag-id="workflow.metadata.id"
        class="wfc-drag-slot"
        :class="{
          'is-drag-origin': isPointerActive && drag.activeId === workflow.metadata.id,
        }"
        :style="drag.slotStyle(workflow.metadata.id)"
      >
        <WorkflowOceanCard
          :card="workflow.card"
          :class="{ 'workflow-card-selected': selected === workflow.metadata.id }"
          :management-only="editing"
          @open="cardAction(workflow, 'open')"
          @use="cardAction(workflow, 'use')"
          @guide="cardAction(workflow, 'guide')"
          @copy="cardAction(workflow, 'copy')"
          @remove="cardAction(workflow, 'remove')"
        >
          <template #details>
            <span class="workflow-chips">
              <span v-if="newWorkflowIds?.includes(workflow.metadata.id)" class="workflow-chip">NEW</span>
              <span v-for="chip in chipsFor(workflow)" :key="chip" class="workflow-chip">{{ chip }}</span>
              <span v-if="preferences.hiddenWorkflowIds.includes(workflow.metadata.id)" class="workflow-chip workflow-hidden">已隐藏</span>
            </span>
            <span v-if="results?.get(workflow.metadata.id)?.matchedFields.length" class="workflow-chips">
              <mark
                v-for="match in results.get(workflow.metadata.id)?.matchedFields"
                :key="match"
                class="workflow-chip"
              >{{ match.length > 48 ? match.slice(0, 48) + '…' : match }}</mark>
            </span>
          </template>
          <template #management>
            <div class="workflow-actions workflow-card-tools">
              <button
                type="button"
                class="workflow-button"
                :aria-label="`${preferences.favoriteWorkflowIds.includes(workflow.metadata.id) ? '取消收藏' : '收藏'}${workflow.metadata.title}`"
                :aria-pressed="preferences.favoriteWorkflowIds.includes(workflow.metadata.id)"
                @click="emit('change', 'favoriteWorkflowIds', workflow.metadata.id)"
              >
                {{ preferences.favoriteWorkflowIds.includes(workflow.metadata.id) ? '已收藏' : '收藏' }}
              </button>
              <button
                type="button"
                class="workflow-button"
                :aria-label="`${preferences.pinnedWorkflowIds.includes(workflow.metadata.id) ? '取消置顶' : '置顶'}${workflow.metadata.title}`"
                :aria-pressed="preferences.pinnedWorkflowIds.includes(workflow.metadata.id)"
                @click="emit('change', 'pinnedWorkflowIds', workflow.metadata.id)"
              >
                {{ preferences.pinnedWorkflowIds.includes(workflow.metadata.id) ? '已置顶' : '置顶' }}
              </button>
              <button
                type="button"
                class="workflow-button"
                :aria-label="`${preferences.hiddenWorkflowIds.includes(workflow.metadata.id) ? '恢复显示' : '隐藏'}${workflow.metadata.title}`"
                @click="emit('change', 'hiddenWorkflowIds', workflow.metadata.id)"
              >
                {{ preferences.hiddenWorkflowIds.includes(workflow.metadata.id) ? '恢复显示' : '隐藏' }}
              </button>
              <WorkflowOrderControl
                v-if="sortable"
                :label="workflow.metadata.title"
                :first="pageOffset + index === 0"
                :last="pageOffset + index === records.length - 1"
                :paginated="pageCount > 1"
                :sorting="isSortInteractionActive"
                @move="moveBy(workflow.metadata.id, $event)"
                @edge="moveEdge(workflow.metadata.id, $event)"
                @dragstart="drag.onHandlePointerDown($event, workflow.metadata.id)"
                @dragkey="drag.onHandleKeyDown($event, workflow.metadata.id)"
              />
            </div>
          </template>
        </WorkflowOceanCard>
      </div>
    </div>

    <Teleport to="body">
      <div v-if="isPointerActive && activeOverlayRecord" class="wfc-drag-portal workflow-ocean workflow-center" aria-hidden="true">
        <div
          class="wfc-drag-overlay"
          :data-drag-group="props.groupId"
          :data-phase="drag.phase"
          :style="drag.overlayStyle"
        >
          <WorkflowOceanCard
            class="wfc-drag-overlay-card"
            :card="activeOverlayRecord.card"
            :management-only="editing"
            :presentation-only="true"
          >
            <template #details>
              <span class="workflow-chips">
                <span v-for="chip in chipsFor(activeOverlayRecord)" :key="chip" class="workflow-chip">{{ chip }}</span>
                <span v-if="preferences.hiddenWorkflowIds.includes(activeOverlayRecord.metadata.id)" class="workflow-chip workflow-hidden">已隐藏</span>
              </span>
            </template>
            <template #management>
              <div class="workflow-actions workflow-card-tools">
                <span class="workflow-button">{{ preferences.favoriteWorkflowIds.includes(activeOverlayRecord.metadata.id) ? '已收藏' : '收藏' }}</span>
                <span class="workflow-button">{{ preferences.pinnedWorkflowIds.includes(activeOverlayRecord.metadata.id) ? '已置顶' : '置顶' }}</span>
                <span class="workflow-button">{{ preferences.hiddenWorkflowIds.includes(activeOverlayRecord.metadata.id) ? '恢复显示' : '隐藏' }}</span>
              </div>
            </template>
          </WorkflowOceanCard>
        </div>
      </div>
    </Teleport>

    <div v-if="pageCount > 1" class="workflow-actions workflow-pagination" aria-label="工作流分页">
      <button type="button" class="workflow-button" :disabled="page === 0" @click="page -= 1">上一页</button>
      <span role="status">第 {{ page + 1 }} / {{ pageCount }} 页 · {{ records.length }} 项</span>
      <button type="button" class="workflow-button" :disabled="page + 1 >= pageCount" @click="page += 1">下一页</button>
    </div>
  </div>
</template>
