<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  total: number
  limit: number
  offset: number
}>()

const emit = defineEmits<{ change: [offset: number] }>()

const currentPage = computed(() => Math.floor(props.offset / Math.max(1, props.limit)) + 1)
const totalPages = computed(() => Math.max(1, Math.ceil(props.total / Math.max(1, props.limit))))
const canPrev = computed(() => props.offset > 0)
const canNext = computed(() => props.offset + props.limit < props.total)
</script>

<template>
  <div v-if="total > 0" class="pagination">
    <span class="muted tabular" style="font-size: 12px">
      共 {{ total }} 条 · 第 {{ currentPage }} / {{ totalPages }} 页
    </span>
    <div class="pag-actions">
      <button
        type="button"
        class="btn sm"
        :disabled="!canPrev"
        @click="emit('change', Math.max(0, offset - limit))"
      >
        上一页
      </button>
      <button
        type="button"
        class="btn sm"
        :disabled="!canNext"
        @click="emit('change', offset + limit)"
      >
        下一页
      </button>
    </div>
  </div>
</template>

<style scoped>
.pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 12px;
  flex-wrap: wrap;
}

.pag-actions {
  display: inline-flex;
  gap: 6px;
}
</style>
