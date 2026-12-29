<script setup lang="ts">
import { ref } from 'vue'
import type { InstallationItem } from '../../services/api'
import { maskInstallationId } from '../../utils/number-format'

defineProps<{
  targetKind: 'single' | 'selected'
  devices: readonly InstallationItem[]
  selectedIds: readonly string[]
  loading: boolean
  deviceSearch: string
  manualIdsText: string
}>()

const emit = defineEmits<{
  'update:deviceSearch': [val: string]
  'update:manualIdsText': [val: string]
  toggle: [id: string]
  selectAll: []
  selectBacklog: []
  clear: []
}>()

const manualPasteOpen = ref(false)
</script>

<template>
  <div class="picker-box">
    <div class="picker-toolbar">
      <input
        :value="deviceSearch"
        class="field-input compact"
        placeholder="搜索别名、部门、版本或 ID…"
        style="flex: 1; min-width: 160px"
        @input="emit('update:deviceSearch', ($event.target as HTMLInputElement).value)"
      />
      <button v-if="targetKind === 'selected'" type="button" class="btn sm ghost" @click="emit('selectAll')">全选</button>
      <button v-if="targetKind === 'selected'" type="button" class="btn sm ghost" @click="emit('selectBacklog')">仅选积压/延迟</button>
      <button type="button" class="btn sm ghost" @click="emit('clear')">清空</button>
    </div>
    <div v-if="loading" class="muted" style="font-size: 12px; padding: 8px">正在加载终端列表…</div>
    <div v-else-if="devices.length" class="device-list">
      <label v-for="d in devices" :key="d.installation_id" class="device-row">
        <input
          :type="targetKind === 'single' ? 'radio' : 'checkbox'"
          :checked="selectedIds.includes(d.installation_id)"
          @change="emit('toggle', d.installation_id)"
        />
        <span class="device-main">
          <strong class="truncate" :title="d.device_alias || d.installation_id">
            {{ d.device_alias || maskInstallationId(d.installation_id) }}
          </strong>
          <small class="muted truncate">{{ d.department_id || '未分部门' }} · v{{ d.extension_version }}</small>
        </span>
        <span class="device-meta">
          <span :class="['dot', d.healthStatus === 'healthy' ? 'ok' : 'warn']" />
          {{ d.last_pending_count != null ? `待传 ${d.last_pending_count}` : '待传未知' }}
        </span>
      </label>
    </div>
    <p v-else class="muted" style="font-size: 12px; margin: 4px 0">暂无匹配的已接入终端，也可展开手动粘贴 ID。</p>
    <button type="button" class="link-btn" @click="manualPasteOpen = !manualPasteOpen">
      {{ manualPasteOpen ? '收起手动粘贴 ID' : '高级：手动粘贴终端 ID' }}
    </button>
    <textarea
      v-if="manualPasteOpen"
      :value="manualIdsText"
      class="field-input"
      style="height: auto; padding: 8px 10px"
      rows="2"
      placeholder="换行或逗号分隔终端 ID"
      @input="emit('update:manualIdsText', ($event.target as HTMLTextAreaElement).value)"
    />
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

.device-row:hover {
  border-color: var(--brand-border);
}

.device-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  font-size: 12px;
}

.device-meta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  flex-shrink: 0;
}

.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}
.dot.ok { background: var(--status-success); }
.dot.warn { background: var(--status-warn); }

.link-btn {
  align-self: flex-start;
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--brand-primary);
  font-size: 12px;
  cursor: pointer;
}
</style>
