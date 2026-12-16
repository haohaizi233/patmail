<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { loadSavedExportColumns, saveExportColumns } from '../export-columns-store'

const props = defineProps<{
  open: boolean
  title: string
  columns: readonly string[]
  storageKey: string
  rowCount: number
}>()

const emit = defineEmits<{
  close: []
  confirm: [selectedColumns: string[]]
}>()

const selectedSet = ref<Set<string>>(new Set())
const loading = ref(false)
const saveState = ref<'idle' | 'saving' | 'saved' | 'empty'>('idle')
let saveSeq = 0
let latestWritePromise: Promise<void> | null = null

const orderedSelected = computed(() => props.columns.filter(col => selectedSet.value.has(col)))

const statusText = computed(() => {
  if (loading.value) return '正在读取历史配置…'
  if (saveState.value === 'saving') return '保存中…'
  if (saveState.value === 'saved') return '已实时保存'
  if (saveState.value === 'empty') return '请至少勾选 1 列'
  return ''
})

async function loadSaved(): Promise<void> {
  if (!props.columns.length) {
    selectedSet.value = new Set()
    saveState.value = 'idle'
    return
  }
  loading.value = true
  saveState.value = 'idle'
  try {
    const saved = await loadSavedExportColumns(props.storageKey, props.columns)
    selectedSet.value = new Set(saved)
  } finally {
    loading.value = false
  }
}

watch(
  () => [props.open, props.storageKey, props.columns.join('|')] as const,
  ([isOpen]) => {
    if (isOpen) {
      void loadSaved()
    }
  },
  { immediate: true }
)

function applySelection(next: Set<string>): void {
  selectedSet.value = next
  const ordered = props.columns.filter(col => next.has(col))
  if (ordered.length === 0) {
    saveState.value = 'empty'
    return
  }
  const seq = (saveSeq += 1)
  saveState.value = 'saving'
  const write = saveExportColumns(props.storageKey, ordered)
    .then(() => {
      if (seq === saveSeq) {
        saveState.value = 'saved'
      }
    })
    .catch(() => {
      if (seq === saveSeq) {
        saveState.value = 'idle'
      }
    })
  latestWritePromise = write
}

function toggleColumn(col: string): void {
  const next = new Set(selectedSet.value)
  if (next.has(col)) next.delete(col)
  else next.add(col)
  applySelection(next)
}

function selectAll(): void {
  applySelection(new Set(props.columns))
}

function invertSelection(): void {
  const next = new Set<string>()
  for (const col of props.columns) {
    if (!selectedSet.value.has(col)) next.add(col)
  }
  applySelection(next)
}

function resetDefault(): void {
  applySelection(new Set(props.columns))
}

async function onConfirm(): Promise<void> {
  if (orderedSelected.value.length === 0) return
  if (latestWritePromise) {
    try {
      await latestWritePromise
    } catch {
      // export still proceeds even if WAL persistence temporarily fails
    }
  }
  emit('confirm', [...orderedSelected.value])
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="col-exp-backdrop" @click.self="emit('close')">
      <div class="col-exp-dialog" role="dialog" aria-modal="true" :aria-label="title">
        <div class="col-exp-head">
          <div>
            <h4>{{ title }}</h4>
            <p class="col-exp-sub">
              已选 <strong>{{ orderedSelected.length }}</strong> / {{ columns.length }} 列<template v-if="rowCount > 0"> · 共 {{ rowCount }} 行</template> · 每次改动实时记忆 (WAL)
            </p>
          </div>
          <button type="button" class="col-exp-close" aria-label="关闭" @click="emit('close')">×</button>
        </div>

        <div class="col-exp-toolbar">
          <button type="button" class="col-exp-tool-btn" @click="selectAll">全选</button>
          <button type="button" class="col-exp-tool-btn" @click="invertSelection">反选</button>
          <button type="button" class="col-exp-tool-btn" @click="resetDefault">恢复默认</button>
          <span
            v-if="statusText"
            class="col-exp-loading"
            :class="{ saved: saveState === 'saved', warn: saveState === 'empty' }"
          >{{ statusText }}</span>
        </div>

        <div class="col-exp-grid">
          <label
            v-for="col in columns"
            :key="col"
            class="col-exp-item"
            :class="{ checked: selectedSet.has(col) }"
          >
            <input
              type="checkbox"
              :checked="selectedSet.has(col)"
              @change="toggleColumn(col)"
            >
            <span v-hint.clip="col">{{ col }}</span>
          </label>
        </div>

        <div class="col-exp-foot">
          <button type="button" class="col-exp-btn ghost" @click="emit('close')">关闭</button>
          <button
            v-if="rowCount > 0"
            type="button"
            class="col-exp-btn solid"
            :disabled="orderedSelected.length === 0"
            @click="onConfirm"
          >
            立即导出 (.xlsx)
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.col-exp-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(58, 36, 49, 0.34);
  backdrop-filter: blur(2px);
}

.col-exp-dialog {
  width: min(620px, 92vw);
  max-height: 82vh;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 18px 20px;
  border-radius: 16px;
  background: #fff;
  border: 1px solid rgba(232, 198, 215, 0.9);
  box-shadow: 0 20px 50px rgba(84, 42, 64, 0.18);
  color: #4a3140;
}

.col-exp-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.col-exp-head h4 {
  margin: 0;
  font-size: 15px;
  color: #422536;
}

.col-exp-sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: #826475;
}

.col-exp-close {
  border: none;
  background: transparent;
  font-size: 20px;
  line-height: 1;
  color: #8c6a7d;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 8px;
}

.col-exp-close:hover {
  background: #fff1f7;
  color: #c23874;
}

.col-exp-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
}

.col-exp-tool-btn {
  height: 28px;
  padding: 0 11px;
  border-radius: 8px;
  border: 1px solid rgba(226, 200, 213, 0.9);
  background: #fff9fc;
  color: #6b455b;
  font-size: 12px;
  cursor: pointer;
}

.col-exp-tool-btn:hover {
  border-color: #ef84b2;
  color: #c43673;
}

.col-exp-loading {
  font-size: 11.5px;
  color: #8e7282;
}

.col-exp-loading.saved {
  color: #1f8a5b;
}

.col-exp-loading.warn {
  color: #c43673;
}

.col-exp-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 8px;
  overflow-y: auto;
  padding: 2px 2px 4px;
}

.col-exp-item {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  padding: 7px 10px;
  border-radius: 10px;
  border: 1px solid rgba(226, 204, 214, 0.78);
  background: #fff;
  font-size: 12.5px;
  color: #543748;
  cursor: pointer;
  user-select: none;
  transition: border-color 0.14s ease, background-color 0.14s ease;
}

.col-exp-item:hover {
  border-color: #ec8cb6;
}

.col-exp-item.checked {
  border-color: #ea78aa;
  background: #fff2f8;
  color: #9e275a;
}

.col-exp-item input {
  flex: 0 0 auto;
  accent-color: #e45c97;
}

.col-exp-item span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.col-exp-foot {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding-top: 4px;
}

.col-exp-btn {
  height: 34px;
  padding: 0 16px;
  border-radius: 10px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.col-exp-btn.ghost {
  border: 1px solid rgba(220, 193, 206, 0.9);
  background: #fff;
  color: #6b455b;
}

.col-exp-btn.solid {
  border: none;
  background: linear-gradient(135deg, #f16fa8, #e6498e);
  color: #fff;
}

.col-exp-btn.solid:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>
