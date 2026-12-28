<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { useCatalog } from '../composables/useCatalog'
import { useDashboardFilters } from '../composables/useDashboardFilters'
import ActiveFilterChips from '../components/filters/ActiveFilterChips.vue'
import GlobalFilterBar from '../components/filters/GlobalFilterBar.vue'

defineProps<{
  loading?: boolean
}>()

const emit = defineEmits<{ refresh: [] }>()

const route = useRoute()
const { filters, filterError, reportTimezone, updateFilters, applyDatePreset, setCustomDateRange, clearAllFilters } =
  useDashboardFilters()
const { catalogItems } = useCatalog()

const title = computed(() => String(route.meta.title ?? 'PatMail Observability'))
const subtitle = computed(() => String(route.meta.subtitle ?? ''))

const showComparison = computed(() => ['/overview', '/workflows'].includes(route.path))
const showWorkflow = computed(() => ['/overview', '/runs', '/errors', '/releases', '/departments'].includes(route.path))
const showGlobalFilters = computed(() => !['/policies'].includes(route.path))
</script>

<template>
  <header class="app-header">
    <div class="hd-left">
      <h1 class="page-title">{{ title }}</h1>
      <p v-if="subtitle" class="page-subtitle">{{ subtitle }}</p>
    </div>

    <div v-if="showGlobalFilters" class="hd-right">
      <GlobalFilterBar
        :filters="filters"
        :catalog="catalogItems"
        :show-comparison="showComparison"
        :show-workflow="showWorkflow"
        :loading="loading"
        :report-timezone="reportTimezone"
        @preset="applyDatePreset"
        @range="setCustomDateRange"
        @update="updateFilters"
        @clear="clearAllFilters"
        @refresh="emit('refresh')"
      />
    </div>

    <div v-if="filterError" class="alert-banner err hd-full">{{ filterError }}</div>
    <div v-if="showGlobalFilters" class="hd-chips">
      <ActiveFilterChips
        :filters="filters"
        @remove="k => updateFilters({ [k]: '' })"
        @clear-all="clearAllFilters"
      />
    </div>
  </header>
</template>

<style scoped>
.hd-left {
  display: flex;
  flex-direction: column;
  min-width: 220px;
}

.hd-right {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}

.hd-full,
.hd-chips {
  width: 100%;
}

.hd-chips:empty {
  display: none;
}
</style>
