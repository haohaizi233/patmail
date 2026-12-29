<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { useCatalog } from '../composables/useCatalog'
import { useDashboardFilters } from '../composables/useDashboardFilters'
import type { FilterBarMeta } from './routes'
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
}>()

const route = useRoute()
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

@media (max-width: 960px) {
  .mobile-menu-btn {
    display: inline-flex;
  }
}
</style>
