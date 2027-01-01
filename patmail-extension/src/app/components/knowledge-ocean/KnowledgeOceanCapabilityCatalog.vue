<script setup lang="ts">
import { computed, ref } from 'vue'
import { searchCapabilityCatalog } from '../../../knowledge-ocean/composition/catalog-adapter'
import type { CapabilityCatalogEntry, CapabilityFilterMode } from '../../../knowledge-ocean/composition/types'

const props = defineProps<{
  entries: readonly CapabilityCatalogEntry[]
  selectedCapabilityId: string | null
  searchQuery: string
  filterMode?: CapabilityFilterMode
}>()

const emit = defineEmits<{
  'update:searchQuery': [value: string]
  'update:filterMode': [value: CapabilityFilterMode]
  inspect: [capabilityId: string]
  add: [capabilityId: string]
  clearSearch: []
}>()

const localFilterMode = ref<CapabilityFilterMode>(props.filterMode ?? 'all')
const activeFilterMode = computed<CapabilityFilterMode>({
  get: () => props.filterMode ?? localFilterMode.value,
  set: val => {
    localFilterMode.value = val
    emit('update:filterMode', val)
  },
})

const FILTER_OPTIONS: ReadonlyArray<{ id: CapabilityFilterMode; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'declared', label: '有声明' },
  { id: 'undeclared', label: '未发现声明' },
  { id: 'manual', label: '需要人工' },
  { id: 'restricted', label: '存在限制' },
]

const OPERATION_LABELS: Record<string, string> = {
  pure: '纯函数',
  readonly: '只读',
  write: '写入',
  manual: '人工确认',
  internal: '内部',
}

const filteredEntries = computed(() =>
  searchCapabilityCatalog(props.entries, {
    query: props.searchQuery,
    filter: activeFilterMode.value,
  }),
)

function clearAll(): void {
  activeFilterMode.value = 'all'
  emit('update:searchQuery', '')
  emit('clearSearch')
}
</script>

<template>
  <section class="ko-cap-catalog" data-testid="ko-composition-catalog" aria-label="能力目录">
    <div class="ko-section-label" style="margin:0;">
      能力目录（{{ filteredEntries.length }} / {{ entries.length }} · 只读契约）
    </div>
    <input
      type="search"
      class="ko-search"
      style="width:100%;"
      data-testid="ko-composition-search"
      aria-label="搜索能力名称、ID 或端口"
      placeholder="搜索表格、ID 或端口…"
      :value="searchQuery"
      @input="emit('update:searchQuery', ($event.target as HTMLInputElement).value)"
    />
    <div class="ko-chip-row" role="group" aria-label="能力筛选">
      <button
        v-for="opt in FILTER_OPTIONS"
        :key="opt.id"
        type="button"
        class="ko-chip"
        :class="{ 'is-active': activeFilterMode === opt.id }"
        :data-testid="`ko-composition-filter-${opt.id}`"
        @click="activeFilterMode = opt.id"
      >{{ opt.label }}</button>
    </div>

    <div v-if="filteredEntries.length === 0" class="ko-notice-banner" data-testid="ko-composition-empty-catalog">
      <div>没有匹配的能力项。</div>
      <button type="button" class="ko-btn ko-btn-sm" style="margin-top:4px;" @click="clearAll">
        清空筛选
      </button>
    </div>

    <div v-else class="ko-list">
      <article
        v-for="cap in filteredEntries"
        :key="cap.capabilityId"
        class="ko-card ko-cap-card"
        :class="{ 'is-active': selectedCapabilityId === cap.capabilityId }"
        :data-testid="`ko-composition-card-${cap.capabilityId}`"
      >
        <div class="ko-cap-card-head">
          <strong class="ko-cap-card-title">{{ cap.title }}</strong>
          <span v-if="cap.version !== null" class="ko-badge-count">v{{ cap.version }}</span>
          <span v-else class="ko-badge-cond">缺定义</span>
        </div>
        <div class="ko-mono ko-regression-reason-path" style="font-size:10px;color:#93b4ec;">
          {{ cap.capabilityId }}
        </div>
        <div style="font-size:10px;color:#cbd5e1;display:flex;flex-wrap:wrap;gap:4px;">
          <span v-if="cap.operationType" :class="cap.isRestrictedOrBlocked ? 'ko-badge-err' : cap.operationType === 'manual' ? 'ko-badge-cond' : 'ko-badge-ok'">
            {{ OPERATION_LABELS[cap.operationType] ?? cap.operationType }}
          </span>
          <span class="ko-badge-count">输入 {{ cap.requiredInputs.length }}/{{ cap.requiredInputs.length + cap.optionalParameters.length }}</span>
          <span class="ko-badge-count">输出 {{ cap.outputs.length }}</span>
        </div>
        <div style="font-size:10px;color:#94a3b8;">
          {{ cap.bindingStatusLabel }}
          <template v-if="cap.versionStatus === 'undeclared_in_graph'"> · 图中未声明版本</template>
          <template v-else-if="cap.versionStatus === 'mismatch'"> · 版本不一致</template>
        </div>
        <div style="display:flex;gap:6px;margin-top:4px;flex-wrap:wrap;">
          <button
            type="button"
            class="ko-btn ko-btn-sm"
            :data-testid="`ko-composition-inspect-${cap.capabilityId}`"
            @click="emit('inspect', cap.capabilityId)"
          >查看端口</button>
          <button
            v-if="cap.connectable"
            type="button"
            class="ko-btn ko-btn-sm is-active"
            :data-testid="`ko-composition-add-${cap.capabilityId}`"
            @click="emit('add', cap.capabilityId)"
          >加入预演</button>
          <span v-else class="ko-badge-err" style="align-self:center;font-size:10px;">不可加入</span>
        </div>
      </article>
    </div>
  </section>
</template>
