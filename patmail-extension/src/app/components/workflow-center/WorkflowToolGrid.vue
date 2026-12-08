<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRealtimeGridDrag } from '../../composables/useRealtimeGridDrag'
import type { AnchorMoveOp } from '../../../workflow/drag/types'
import type { WorkflowRecord, WorkflowSearchResult } from '../../../workflow/registry/types'
import type { UserWorkspacePreferences } from '../../../workflow/preferences/types'
import WorkflowOceanCard from '../workflow-ocean/WorkflowOceanCard.vue'
import WorkflowOceanIcon from '../workflow-ocean/WorkflowOceanIcon.vue'
import WorkflowOrderControl from './WorkflowOrderControl.vue'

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
}>(), {
  groupId: 'grid',
  selected: undefined,
  results: undefined,
  pageSize: 12,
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

const drag = useRealtimeGridDrag({
  groupId: props.groupId,
  container: gridHost,
  getOrder: () => baseVisibleRecords.value.map(r => r.metadata.id),
  isEnabled: () => Boolean(props.sortable),
  onCommit: (movedId, projectedPageOrder, anchor) => {
    const fullIds = props.records.map(r => r.metadata.id)
    const nextFull = [
      ...fullIds.slice(0, pageOffset.value),
      ...projectedPageOrder,
      ...fullIds.slice(pageOffset.value + projectedPageOrder.length),
    ]
    emit('commitOrder', movedId, nextFull, anchor)
  },
})

const visibleOrderIds = computed(() => drag.displayOrder(baseVisibleRecords.value.map(r => r.metadata.id)))
const visibleRecords = computed(() =>
  visibleOrderIds.value.flatMap(id => {
    const rec = recordMap.value.get(id)
    return rec ? [rec] : []
  })
)
const activeOverlayRecord = computed(() => (drag.activeId.value ? recordMap.value.get(drag.activeId.value) ?? null : null))

watch(pageCount, count => {
  page.value = Math.min(page.value, Math.max(0, count - 1))
})
watch(() => [props.selected, props.records, effectivePageSize.value] as const, ([selected]) => {
  if (!selected) return
  const index = props.records.findIndex(record => record.metadata.id === selected)
  if (index >= 0) page.value = Math.floor(index / effectivePageSize.value)
})
watch(() => props.sortable, enabled => {
  if (!enabled) drag.cancelDrag()
})

function cardAction(workflow: WorkflowRecord, intent: 'open' | 'use' | 'guide' | 'copy' | 'remove'): void {
  if (!props.editing) emit('open', workflow, intent)
}

function moveBy(index: number, delta: number): void {
  const workflow = props.records[index]
  const target = props.records[index + delta]
  if (workflow && target) emit('move', workflow.metadata.id, target.metadata.id)
}

function moveEdge(id: string, target: 'start' | 'end'): void {
  const targetRecord = target === 'start' ? props.records[0] : props.records[props.records.length - 1]
  if (targetRecord && targetRecord.metadata.id !== id) {
    emit('move', id, targetRecord.metadata.id)
  }
}
</script>

<template>
  <div
    ref="gridHost"
    class="wfc-grid-host"
    :data-drag-phase="drag.phase.value"
    :data-projected-order="visibleOrderIds.join(',')"
  >
    <span class="wfc-sr-only" aria-live="polite">{{ drag.liveAnnouncement.value }}</span>
    <TransitionGroup tag="div" name="wfc-reorder" class="sea ocean-grid" :data-workflow-result-total="records.length">
      <WorkflowOceanCard
        v-for="(workflow, index) in visibleRecords"
        :key="workflow.metadata.id"
        :data-drag-id="workflow.metadata.id"
        :card="workflow.card"
        :class="{
          'workflow-card-selected': selected === workflow.metadata.id,
          'is-drag-placeholder': drag.phase.value === 'dragging' && drag.activeId.value === workflow.metadata.id,
        }"
        :management-only="editing"
        @open="cardAction(workflow, 'open')"
        @use="cardAction(workflow, 'use')"
        @guide="cardAction(workflow, 'guide')"
        @copy="cardAction(workflow, 'copy')"
        @remove="cardAction(workflow, 'remove')"
      >
        <template #details>
          <span class="workflow-chips">
            <span
              v-for="chip in [...new Set([
                categoryNames.get(workflow.metadata.categoryId),
                ...workflow.metadata.customerNames, ...workflow.metadata.platforms,
                ...workflow.metadata.patentTypes, ...workflow.metadata.tags
              ].filter(Boolean))].slice(0, 7)"
              :key="chip"
              class="workflow-chip"
            >{{ chip }}</span>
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
              @move="moveBy(pageOffset + index, $event)"
              @edge="moveEdge(workflow.metadata.id, $event)"
              @dragstart="drag.onHandlePointerDown($event, workflow.metadata.id)"
              @dragkey="drag.onHandleKeyDown($event, workflow.metadata.id)"
            />
          </div>
        </template>
      </WorkflowOceanCard>
    </TransitionGroup>

    <Teleport to="body">
      <div
        v-if="drag.phase.value === 'dragging' && activeOverlayRecord"
        class="wfc-drag-overlay sea-card"
        :data-tone="activeOverlayRecord.card.tone"
        :style="drag.overlayStyle.value"
        aria-hidden="true"
      >
        <div class="wfc-drag-overlay-head">
          <WorkflowOceanIcon :icon="activeOverlayRecord.card.icon" :tone="activeOverlayRecord.card.tone" />
          <div>
            <strong>{{ activeOverlayRecord.metadata.title }}</strong>
            <p class="wfc-drag-overlay-sub">{{ activeOverlayRecord.card.badge }}</p>
          </div>
        </div>
        <p class="wfc-drag-overlay-desc">{{ activeOverlayRecord.card.summary }}</p>
      </div>
    </Teleport>

    <div v-if="pageCount > 1" class="workflow-actions workflow-pagination" aria-label="工作流分页">
      <button type="button" class="workflow-button" :disabled="page === 0" @click="page -= 1">上一页</button>
      <span role="status">第 {{ page + 1 }} / {{ pageCount }} 页 · {{ records.length }} 项</span>
      <button type="button" class="workflow-button" :disabled="page + 1 >= pageCount" @click="page += 1">下一页</button>
    </div>
  </div>
</template>
