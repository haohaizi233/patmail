<script setup lang="ts">
import type { AccountSummaryItem } from '../../models/identity'

defineProps<{
  targetKind: 'account' | 'accounts'
  accountSearch: string
  accounts: readonly AccountSummaryItem[]
  selectedAccountIds: readonly string[]
  selectedAccountMeta: Record<string, AccountSummaryItem>
  loading: boolean
  loadError: string
  page: number
  total: number
  totalPages: number
}>()

const emit = defineEmits<{
  'update:accountSearch': [val: string]
  search: [page: number]
  toggle: [item: AccountSummaryItem]
  removeSelected: [id: string]
  clearSelected: []
}>()
</script>

<template>
  <div class="picker-box">
    <div class="picker-toolbar">
      <input
        :value="accountSearch"
        class="field-input compact"
        placeholder="服务端搜索账号 ID、别名、来源或部门…"
        style="flex: 1; min-width: 160px"
        @input="emit('update:accountSearch', ($event.target as HTMLInputElement).value)"
        @keydown.enter.prevent="emit('search', 1)"
      />
      <button type="button" class="btn sm ghost" :disabled="loading" @click="emit('search', 1)">搜索</button>
      <button type="button" class="btn sm ghost" @click="emit('clearSelected')">清空已选</button>
    </div>

    <div v-if="selectedAccountIds.length" class="selected-chips">
      <span v-for="sid in selectedAccountIds" :key="sid" class="sel-chip">
        <span class="truncate" style="max-width: 180px">{{ selectedAccountMeta[sid]?.displayAlias || sid }}</span>
        <button type="button" class="sel-chip-rm" aria-label="移除账号" @click="emit('removeSelected', sid)">×</button>
      </span>
    </div>

    <div v-if="loadError" class="alert-banner warn" role="alert" style="font-size: 12px; display: flex; justify-content: space-between; align-items: center; gap: 8px;">
      <span>{{ loadError }}</span>
      <button type="button" class="btn sm ghost" @click="emit('search', page)">重试</button>
    </div>
    <div v-else-if="loading" class="muted" style="font-size: 12px; margin: 4px 0">正在查询授权账号…</div>
    <div v-else-if="accounts.length" class="device-list">
      <label v-for="a in accounts" :key="a.accountId" class="device-row">
        <input
          :type="targetKind === 'account' ? 'radio' : 'checkbox'"
          :checked="selectedAccountIds.includes(a.accountId)"
          @change="emit('toggle', a)"
        />
        <span class="device-main">
          <strong class="truncate">{{ a.displayAlias }}</strong>
          <small class="muted truncate">
            {{ a.accountId }} · {{ a.sourceSystemId || '未知来源' }} · {{ a.departmentsInRange.map(d => a.departmentsInRangeNames?.[d] || d).join('/') || '待识别部门' }}
          </small>
        </span>
        <span class="device-meta">{{ a.activeInstallations }} 台 · {{ a.executions }} 次</span>
      </label>
    </div>
    <p v-else class="muted" style="font-size: 12px; margin: 4px 0">未找到匹配的授权账号。</p>

    <div v-if="total > 0" class="picker-toolbar" style="justify-content: space-between; font-size: 12px;">
      <span class="muted tabular">第 {{ page }} / {{ totalPages }} 页 · 共 {{ total }} 个授权账号</span>
      <div style="display: flex; gap: 6px">
        <button type="button" class="btn sm ghost" :disabled="page <= 1 || loading" @click="emit('search', page - 1)">上一页</button>
        <button type="button" class="btn sm ghost" :disabled="page >= totalPages || loading" @click="emit('search', page + 1)">下一页</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.picker-box {
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  padding: 10px;
  background: var(--bg-subtle);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.picker-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.selected-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.sel-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  font-size: 11px;
  font-weight: 600;
  background: var(--brand-primary);
  color: var(--text-inverse);
}

.sel-chip-rm {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0 2px;
  font-size: 13px;
  line-height: 1;
}

.device-list {
  max-height: 200px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.device-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--radius-md);
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
}

.device-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  font-size: 12px;
}

.device-meta {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  flex-shrink: 0;
}
</style>
