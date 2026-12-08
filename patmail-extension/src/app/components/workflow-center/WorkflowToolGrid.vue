<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { WorkflowRecord, WorkflowSearchResult } from '../../../workflow/registry/types'
import type { UserWorkspacePreferences } from '../../../workflow/preferences/types'
import WorkflowOceanCard from '../workflow-ocean/WorkflowOceanCard.vue'
import WorkflowOrderControl from './WorkflowOrderControl.vue'

const props = defineProps<{
  records: readonly WorkflowRecord[]
  preferences: UserWorkspacePreferences
  editing?: boolean
  sortable?: boolean
  selected?: string
  results?: ReadonlyMap<string, WorkflowSearchResult>
  categoryNames: ReadonlyMap<string, string>
}>()

const emit = defineEmits<{
  open: [workflow: WorkflowRecord, intent: 'open' | 'use' | 'guide' | 'copy' | 'remove']
  change: [field: 'favoriteWorkflowIds' | 'pinnedWorkflowIds' | 'hiddenWorkflowIds', id: string]
  move: [id: string, target: string]
}>()
const PAGE_SIZE = 12
const page = ref(0)
const dragging = ref('')
const pageCount = computed(() => Math.ceil(props.records.length / PAGE_SIZE))
const pageOffset = computed(() => page.value * PAGE_SIZE)
const visibleRecords = computed(() => props.records.slice(pageOffset.value, pageOffset.value + PAGE_SIZE))
watch(pageCount, count => { page.value = Math.min(page.value, Math.max(0, count - 1)) })
watch(() => [props.selected, props.records] as const, ([selected]) => {
  if (!selected) return
  const index = props.records.findIndex(record => record.metadata.id === selected)
  if (index >= 0) page.value = Math.floor(index / PAGE_SIZE)
})
function cardAction(workflow: WorkflowRecord, intent: 'open' | 'use' | 'guide' | 'copy' | 'remove'): void {
  if (!props.editing) emit('open', workflow, intent)
}
function drag(event: DragEvent, id: string): void {
  if (!event.dataTransfer || !props.sortable) return
  dragging.value = id
  event.dataTransfer.setData('text/plain', id)
  event.dataTransfer.effectAllowed = 'move'
}
function dragOver(event: DragEvent): void {
  if (props.sortable && dragging.value) event.preventDefault()
}
function drop(event: DragEvent, target: string): void {
  if (!props.sortable || !dragging.value) return
  event.preventDefault()
  emit('move', dragging.value, target)
  dragging.value = ''
}
function moveBy(index: number, delta: number): void {
  const workflow = props.records[index]
  const target = props.records[index + delta]
  if (workflow && target) emit('move', workflow.metadata.id, target.metadata.id)
}
</script>

<template>
  <div class="sea ocean-grid" :data-workflow-result-total="records.length">
    <WorkflowOceanCard v-for="(workflow, index) in visibleRecords" :key="workflow.metadata.id" :card="workflow.card"
      :class="{ 'workflow-card-selected': selected === workflow.metadata.id }" :management-only="editing"
      @dragover="dragOver" @drop="drop($event, workflow.metadata.id)"
      @open="cardAction(workflow, 'open')" @use="cardAction(workflow, 'use')" @guide="cardAction(workflow, 'guide')"
      @copy="cardAction(workflow, 'copy')" @remove="cardAction(workflow, 'remove')">
      <template #details>
        <span class="workflow-chips">
          <span v-for="chip in [...new Set([
            categoryNames.get(workflow.metadata.categoryId),
            ...workflow.metadata.customerNames, ...workflow.metadata.platforms,
            ...workflow.metadata.patentTypes, ...workflow.metadata.tags
          ].filter(Boolean))].slice(0, 7)" :key="chip" class="workflow-chip">{{ chip }}</span>
          <span v-if="preferences.hiddenWorkflowIds.includes(workflow.metadata.id)" class="workflow-chip workflow-hidden">已隐藏</span>
        </span>
        <span v-if="results?.get(workflow.metadata.id)?.matchedFields.length" class="workflow-chips">
          <mark v-for="match in results.get(workflow.metadata.id)?.matchedFields"
            :key="match" class="workflow-chip">{{ match.length > 48 ? match.slice(0, 48) + '…' : match }}</mark>
        </span>
      </template>
      <template #management>
        <div class="workflow-actions workflow-card-tools">
          <button type="button" class="workflow-button"
            :aria-label="`${preferences.favoriteWorkflowIds.includes(workflow.metadata.id) ? '取消收藏' : '收藏'}${workflow.metadata.title}`"
            :aria-pressed="preferences.favoriteWorkflowIds.includes(workflow.metadata.id)"
            @click="emit('change', 'favoriteWorkflowIds', workflow.metadata.id)">
            {{ preferences.favoriteWorkflowIds.includes(workflow.metadata.id) ? '已收藏' : '收藏' }}
          </button>
          <button type="button" class="workflow-button"
            :aria-label="`${preferences.pinnedWorkflowIds.includes(workflow.metadata.id) ? '取消置顶' : '置顶'}${workflow.metadata.title}`"
            :aria-pressed="preferences.pinnedWorkflowIds.includes(workflow.metadata.id)"
            @click="emit('change', 'pinnedWorkflowIds', workflow.metadata.id)">
            {{ preferences.pinnedWorkflowIds.includes(workflow.metadata.id) ? '已置顶' : '置顶' }}
          </button>
          <button v-if="editing || preferences.hiddenWorkflowIds.includes(workflow.metadata.id)" type="button" class="workflow-button"
            :aria-label="`${preferences.hiddenWorkflowIds.includes(workflow.metadata.id) ? '恢复显示' : '隐藏'}${workflow.metadata.title}`"
            @click="emit('change', 'hiddenWorkflowIds', workflow.metadata.id)">
            {{ preferences.hiddenWorkflowIds.includes(workflow.metadata.id) ? '恢复显示' : '隐藏' }}
          </button>
          <details v-else-if="!editing">
            <summary :aria-label="`更多操作 ${workflow.metadata.title}`">更多</summary>
            <button type="button" class="workflow-button"
              :aria-label="`隐藏${workflow.metadata.title}`"
              @click="emit('change', 'hiddenWorkflowIds', workflow.metadata.id); ($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open')">隐藏</button>
          </details>
          <WorkflowOrderControl v-if="sortable" :label="workflow.metadata.title" :first="pageOffset + index === 0"
            :last="pageOffset + index === records.length - 1" @move="moveBy(pageOffset + index, $event)"
            @drag="drag($event, workflow.metadata.id)" @end="dragging = ''" />
        </div>
      </template>
    </WorkflowOceanCard>
  </div>
  <div v-if="pageCount > 1" class="workflow-actions workflow-pagination" aria-label="工作流分页">
    <button type="button" class="workflow-button" :disabled="page === 0" @click="page -= 1">上一页</button>
    <span role="status">第 {{ page + 1 }} / {{ pageCount }} 页 · {{ records.length }} 项</span>
    <button type="button" class="workflow-button" :disabled="page + 1 >= pageCount" @click="page += 1">下一页</button>
  </div>
</template>
