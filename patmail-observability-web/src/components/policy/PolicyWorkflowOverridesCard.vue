<script setup lang="ts">
import { computed, ref } from 'vue'
import type { CatalogLoadStatus, WorkflowCatalogEntry } from '../../services/api'

type OverrideMode = 'inherit' | 'enabled' | 'disabled'

const props = defineProps<{
  catalog: readonly WorkflowCatalogEntry[]
  catalogStatus: CatalogLoadStatus
  catalogErrorMsg: string
  overrides: Record<string, OverrideMode>
  readonly?: boolean
}>()

const emit = defineEmits<{
  setOverride: [workflowId: string, mode: OverrideMode]
  clearAllOverrides: []
  retryCatalog: []
}>()

const query = ref('')
const onlyOverridden = ref(false)

const overrideCount = computed(() => Object.keys(props.overrides).length)

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  return props.catalog.filter(wf => {
    if (onlyOverridden.value && !(wf.workflow_id in props.overrides)) return false
    if (!q) return true
    return (
      wf.workflow_id.toLowerCase().includes(q) ||
      wf.display_name.toLowerCase().includes(q) ||
      wf.category_id.toLowerCase().includes(q)
    )
  })
})
</script>

<template>
  <div class="card pc-section">
    <div class="card-head">
      <div class="card-title-group">
        <h3 class="card-title">
          工作流级采集覆盖
          <span class="badge neutral tabular">{{ catalog.length }}</span>
          <span v-if="overrideCount > 0" class="badge brand tabular">已覆盖 {{ overrideCount }}</span>
        </h3>
        <span class="card-sub">三态覆盖：继承全局 / 允许 / 禁止</span>
      </div>
      <div class="card-actions">
        <input
          v-model="query"
          type="text"
          placeholder="按工作流 ID、名称或分类筛选"
          class="field-input compact pc-search"
        />
        <label class="pc-chk">
          <input v-model="onlyOverridden" type="checkbox" />
          <span>仅看已覆盖</span>
        </label>
        <button
          v-if="!readonly && overrideCount > 0"
          type="button"
          class="btn sm ghost"
          @click="emit('clearAllOverrides')"
        >
          全部恢复继承
        </button>
      </div>
    </div>

    <div v-if="filtered.length" class="table-wrap table-scroll-y">
      <table>
        <thead>
          <tr>
            <th>工作流</th>
            <th>分类</th>
            <th>来源</th>
            <th style="width: 210px;">策略覆盖</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="wf in filtered" :key="wf.workflow_id">
            <td>
              <div class="wf-cell">
                <strong :title="wf.display_name">{{ wf.display_name }}</strong>
                <small :title="wf.workflow_id">{{ wf.workflow_id }}</small>
              </div>
            </td>
            <td><span class="badge neutral">{{ wf.category_id }}</span></td>
            <td><span class="badge neutral">{{ wf.source }}</span></td>
            <td>
              <select
                class="field-select compact"
                style="width: 100%;"
                :disabled="readonly"
                :value="overrides[wf.workflow_id] ?? 'inherit'"
                @change="emit('setOverride', wf.workflow_id, ($event.target as HTMLSelectElement).value as OverrideMode)"
              >
                <option value="inherit">继承全局 (inherit)</option>
                <option value="enabled">允许 (enabled)</option>
                <option value="disabled">禁止 (disabled)</option>
              </select>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else-if="catalogStatus === 'loading'" class="empty">正在加载工作流目录…</div>
    <div v-else-if="catalogStatus === 'forbidden'" class="alert-banner warn">
      无权查看工作流目录（HTTP 403），已保留现有编辑草稿。
    </div>
    <div v-else-if="catalogStatus === 'error'" class="alert-banner err">
      工作流目录加载失败：{{ catalogErrorMsg || '请求异常' }}，已保留原有策略规则与草稿。
      <button type="button" class="btn sm" style="margin-left: 8px;" @click="emit('retryCatalog')">重试</button>
    </div>
    <div v-else-if="catalog.length > 0 && filtered.length === 0" class="empty">
      当前筛选条件无匹配工作流（已上报 {{ catalog.length }} 项）
    </div>
    <div v-else class="empty">暂无已上报工作流目录（合法空目录，终端上报后自动展示）</div>
  </div>
</template>

<style scoped>
.pc-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.pc-search {
  width: 240px;
  max-width: 100%;
}

.pc-chk {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
  white-space: nowrap;
}
</style>
