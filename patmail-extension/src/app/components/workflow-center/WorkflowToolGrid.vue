<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { WorkflowRecord, WorkflowSearchResult } from '../../../workflow/registry/types'
import type { UserWorkspacePreferences } from '../../../workflow/preferences/types'
import WorkflowOceanCard from '../workflow-ocean/WorkflowOceanCard.vue'
import WorkflowOrderControl from './WorkflowOrderControl.vue'

const props = withDefaults(defineProps<{
  records: readonly WorkflowRecord[]
  preferences: UserWorkspacePreferences
  editing?: boolean
  sortable?: boolean
  selected?: string
  results?: ReadonlyMap<string, WorkflowSearchResult>
  categoryNames: ReadonlyMap<string, string>
  pageSize?: number
}>(), {
  selected: undefined,
  results: undefined,
  pageSize: 12,
})

const emit = defineEmits<{
  open: [workflow: WorkflowRecord, intent: 'open' | 'use' | 'guide' | 'copy' | 'remove']
  change: [field: 'favoriteWorkflowIds' | 'pinnedWorkflowIds' | 'hiddenWorkflowIds', id: string]
  move: [id: string, target: string]
}>()

const page = ref(0)
const dragging = ref('')
const dragOverId = ref('')
const effectivePageSize = computed(() => Math.max(1, props.pageSize))
const pageCount = computed(() => Math.ceil(props.records.length / effectivePageSize.value))
const pageOffset = computed(() => page.value * effectivePageSize.value)
const visibleRecords = computed(() => props.records.slice(pageOffset.value, pageOffset.value + effectivePageSize.value))

watch(pageCount, count => { page.value = Math.min(page.value, Math.max(0, count - 1)) })
watch(() => [props.selected, props.records, effectivePageSize.value] as const, ([selected]) => {
  if (!selected) return
  const index = props.records.findIndex(record => record.metadata.id === selected)
  if (index >= 0) page.value = Math.floor(index / effectivePageSize.value)
})

function cardAction(workflow: WorkflowRecord, intent: 'open' | 'use' | 'guide' | 'copy' | 'remove'): void {
  if (!props.editing) emit('open', workflow, intent)
}

function drag(event: DragEvent, id: string): void {
  if (!event.dataTransfer || !props.sortable) return
  dragging.value = id
  dragOverId.value = ''
  event.dataTransfer.setData('text/plain', id)
  event.dataTransfer.effectAllowed = 'move'
}

function dragEnter(event: DragEvent, id: string): void {
  if (!props.sortable || !dragging.value || dragging.value === id) return
  event.preventDefault()
  dragOverId.value = id
}

function dragOver(event: DragEvent, id: string): void {
  if (!props.sortable || !dragging.value) return
  event.preventDefault()
  if (dragging.value !== id) dragOverId.value = id
}

function dragLeave(id: string): void {
  if (dragOverId.value === id) dragOverId.value = ''
}

function drop(event: DragEvent, target: string): void {
  if (!props.sortable || !dragging.value) return
  event.preventDefault()
  if (dragging.value !== target) emit('move', dragging.value, target)
  dragging.value = ''
  dragOverId.value = ''
}

function dragEnd(): void {
  dragging.value = ''
  dragOverId.value = ''
}

function moveBy(index: number, delta: number): void {
  const workflow = props.records[index]
  const target = props.records[index + delta]
  if (workflow && target) emit('move', workflow.metadata.id, target.metadata.id)
}
</script>

<template>
  <TransitionGroup tag="div" name="wfc-reorder" class="sea ocean-grid" :data-workflow-result-total="records.length">
    <WorkflowOceanCard
      v-for="(workflow, index) in visibleRecords"
      :key="workflow.metadata.id"
      :card="workflow.card"
      :class="{
        'workflow-card-selected': selected === workflow.metadata.id,
        'is-dragging': dragging === workflow.metadata.id,
        'is-drag-over': dragOverId === workflow.metadata.id && dragging !== workflow.metadata.id,
      }"
      :management-only="editing"
      @dragenter="dragEnter($event, workflow.metadata.id)"
      @dragover="dragOver($event, workflow.metadata.id)"
      @dragleave="dragLeave(workflow.metadata.id)"
      @drop="drop($event, workflow.metadata.id)"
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
            @move="moveBy(pageOffset + index, $event)"
            @drag="drag($event, workflow.metadata.id)"
            @end="dragEnd"
          />
        </div>
      </template>
    </WorkflowOceanCard>
  </TransitionGroup>
  <div v-if="pageCount > 1" class="workflow-actions workflow-pagination" aria-label="工作流分页">
    <button type="button" class="workflow-button" :disabled="page === 0" @click="page -= 1">上一页</button>
    <span role="status">第 {{ page + 1 }} / {{ pageCount }} 页 · {{ records.length }} 项</span>
    <button type="button" class="workflow-button" :disabled="page + 1 >= pageCount" @click="page += 1">下一页</button>
  </div>
</template>
