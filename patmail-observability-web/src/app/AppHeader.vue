<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { useCatalog } from '../composables/useCatalog'
import { useDashboardFilters } from '../composables/useDashboardFilters'
import { useRefreshBus } from '../composables/useRefreshBus'
import type { FilterBarMeta } from './routes'
import RefreshingBar from '../components/common/RefreshingBar.vue'
import ActiveFilterChips from '../components/filters/ActiveFilterChips.vue'
import GlobalFilterBar from '../components/filters/GlobalFilterBar.vue'
import Breadcrumbs from '../components/layout/Breadcrumbs.vue'
import LiveRefreshControl from '../components/layout/LiveRefreshControl.vue'
import OpsAlertsDrawer from '../components/layout/OpsAlertsDrawer.vue'

defineProps<{
  loading?: boolean
}>()

const emit = defineEmits<{
  refresh: []
  toggleMobileNav: []
  openPalette: []
}>()

const route = useRoute()
const { isRefreshing } = useRefreshBus()
const {
  filters,
  filterError,
  reportTimezone,
  updateFilters,
  applyDatePreset,
  setCustomDateRange,
  clearAllFilters,
} = useDashboardFilters()
const { catalogItems } = useCatalog()

const title = computed(() => String(route.meta.title ?? 'PatMail Observability'))
const subtitle = computed(() => String(route.meta.subtitle ?? ''))
const parentPath = computed(() => (typeof route.meta.parentPath === 'string' ? route.meta.parentPath : ''))
const parentTitle = computed(() => (typeof route.meta.parentTitle === 'string' ? route.meta.parentTitle : ''))

const filterMeta = computed<FilterBarMeta>(() => {
  const m = route.meta.filterBar as FilterBarMeta | undefined
  return m ?? { visible: true, comparison: false, workflow: false }
})

function onRemoveFilterKeys(keys: Array<keyof typeof filters.value>): void {
  const patch: Record<string, string> = {}
  for (const k of keys) patch[k] = ''
  updateFilters(patch)
}
</script>

<template>
  <header class="app-header">
    <div class="hd-top">
      <div class="hd-left">
        <button
          type="button"
          class="btn sm ghost mobile-menu-btn"
          aria-label="打开导航菜单"
          @click="emit('toggleMobileNav')"
        >
          ☰
        </button>
        <div class="hd-titles">
          <Breadcrumbs :parent-path="parentPath" :parent-title="parentTitle" :current-title="title" />
          <h1 class="page-title truncate">{{ title }}</h1>
          <p v-if="subtitle" class="page-subtitle truncate" :title="subtitle">{{ subtitle }}</p>
        </div>
      </div>

      <div class="hd-actions">
        <button
          type="button"
          class="cmd-trigger-btn"
          aria-label="打开快速搜索命令面板"
          data-testid="cmd-palette-trigger"
          @click="emit('openPalette')"
        >
          <span>快速跳转…</span>
          <kbd>Ctrl K</kbd>
        </button>
        <OpsAlertsDrawer />
        <LiveRefreshControl :loading="loading" :timezone="reportTimezone" @refresh="emit('refresh')" />
      </div>
    </div>

    <div v-if="filterMeta.visible" class="hd-toolbar">
      <GlobalFilterBar
        :filters="filters"
        :catalog="catalogItems"
        :show-comparison="Boolean(filterMeta.comparison)"
        :show-workflow="Boolean(filterMeta.workflow)"
        :loading="loading"
        :report-timezone="reportTimezone"
        :show-refresh="false"
        @preset="applyDatePreset"
        @range="setCustomDateRange"
        @update="updateFilters"
        @clear="clearAllFilters"
        @refresh="emit('refresh')"
      />
    </div>

    <div v-if="filterError" class="alert-banner err">{{ filterError }}</div>

    <div v-if="filterMeta.visible" class="hd-chips">
      <ActiveFilterChips
        :filters="filters"
        @remove="k => updateFilters({ [k]: '' })"
        @remove-keys="onRemoveFilterKeys"
        @clear-all="clearAllFilters"
      />
    </div>

    <RefreshingBar :active="isRefreshing" />
  </header>
</template>

<style scoped>
.hd-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1;
}

.hd-titles {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.hd-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.hd-chips:empty {
  display: none;
}

.mobile-menu-btn {
  display: none;
  flex-shrink: 0;
  font-size: 16px;
  padding: 0 8px;
}

.cmd-trigger-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-default);
  background: var(--bg-subtle);
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color var(--motion-fast) var(--ease-standard), background var(--motion-fast) var(--ease-standard), color var(--motion-fast) var(--ease-standard);
}

.cmd-trigger-btn:hover {
  border-color: var(--border-strong);
  background: var(--bg-card);
  color: var(--text-primary);
}

.cmd-trigger-btn kbd {
  font-family: var(--font-mono);
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--border-default);
  background: var(--bg-card);
  color: var(--text-muted);
}

@media (max-width: 1120px) {
  .cmd-trigger-btn {
    display: none;
  }
}

@media (max-width: 960px) {
  .mobile-menu-btn {
    display: inline-flex;
  }
}
</style>
