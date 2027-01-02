<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { usePermissions } from '../composables/usePermissions'
import { useRuntimeConfig } from '../composables/useRuntimeConfig'
import { useSession } from '../composables/useSession'
import { INHERITABLE_FILTER_KEYS } from '../utils/drilldown-query'
import { NAV_GROUPS } from './navigation'

const props = defineProps<{
  collapsed: boolean
}>()

const emit = defineEmits<{
  toggleCollapse: []
  navigated: []
}>()

const route = useRoute()
const router = useRouter()
const { session, logout } = useSession()
const { hasPermission, hasOceanPermission } = usePermissions()
const { oceanControlEnabled } = useRuntimeConfig()

const collapsedGroups = ref<Set<string>>(new Set())

const visibleGroups = computed(() =>
  NAV_GROUPS.map(g => ({
    ...g,
    items: g.items.filter(item => {
      if (item.requiresOceanControl && !oceanControlEnabled.value) return false
      if (item.requiredOceanPermission && !hasOceanPermission(item.requiredOceanPermission)) return false
      if (item.requiredPermission && !hasPermission(item.requiredPermission)) return false
      return true
    }),
  })).filter(g => g.items.length > 0),
)

function toggleGroup(id: string): void {
  const next = new Set(collapsedGroups.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  collapsedGroups.value = next
}

function isActive(path: string): boolean {
  return route.path === path || route.path.startsWith(`${path}/`)
}

function navigate(path: string): void {
  const q: Record<string, string> = {}
  for (const k of INHERITABLE_FILTER_KEYS) {
    if (typeof route.query[k] === 'string' && route.query[k]) {
      q[k] = route.query[k] as string
    }
  }
  void router.push({ path, query: q })
  emit('navigated')
}
</script>

<template>
  <aside class="app-sidebar" :class="{ collapsed: props.collapsed }" aria-label="主导航">
    <div class="sb-brand">
      <div class="brand-mark" aria-hidden="true">P</div>
      <div v-if="!props.collapsed" class="sb-brand-text">
        <div class="sb-title">PatMail</div>
        <div class="sb-sub">Automation Intelligence</div>
      </div>
      <button
        type="button"
        class="sb-collapse-btn"
        :title="props.collapsed ? '展开侧边栏' : '收起侧边栏'"
        :aria-label="props.collapsed ? '展开侧边栏' : '收起侧边栏'"
        @click="emit('toggleCollapse')"
      >
        {{ props.collapsed ? '»' : '«' }}
      </button>
    </div>

    <nav class="sb-nav">
      <div v-for="group in visibleGroups" :key="group.id" class="sb-group">
        <button
          v-if="!props.collapsed"
          type="button"
          class="sb-group-head"
          @click="toggleGroup(group.id)"
        >
          <span>{{ group.label }}</span>
          <span class="sb-caret">{{ collapsedGroups.has(group.id) ? '▸' : '▾' }}</span>
        </button>
        <div v-show="props.collapsed || !collapsedGroups.has(group.id)" class="sb-items">
          <button
            v-for="item in group.items"
            :key="item.id"
            type="button"
            class="sb-item"
            :class="{ active: isActive(item.path) }"
            :title="props.collapsed ? item.label : undefined"
            :aria-current="isActive(item.path) ? 'page' : undefined"
            @click="navigate(item.path)"
          >
            <svg class="sb-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
              <path v-if="item.icon === 'overview'" d="M3 10.5 10 4l7 6.5M5 9.5V16h10V9.5" stroke-linecap="round" stroke-linejoin="round" />
              <path v-else-if="item.icon === 'workflows'" d="M3 5h5v4H3zM12 11h5v4h-5zM8 7h4v6h-1" stroke-linecap="round" stroke-linejoin="round" />
              <path v-else-if="item.icon === 'departments'" d="M3 16h14M5 16V8l5-4 5 4v8M9 12h2" stroke-linecap="round" stroke-linejoin="round" />
              <path v-else-if="item.icon === 'accounts'" d="M10 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM4 16.5c0-2.5 2.7-4.5 6-4.5s6 2 6 4.5" stroke-linecap="round" stroke-linejoin="round" />
              <path v-else-if="item.icon === 'baselines'" d="M4 15l4-5 3 3 5-7M4 17h12" stroke-linecap="round" stroke-linejoin="round" />
              <path v-else-if="item.icon === 'runs'" d="M4 6h12M4 10h12M4 14h8" stroke-linecap="round" />
              <path v-else-if="item.icon === 'trace'" d="M3 6h6M7 10h10M5 14h8" stroke-linecap="round" />
              <path v-else-if="item.icon === 'network'" d="M4 10h12M10 4a6 6 0 1 0 0 12 6 6 0 0 0 0-12zm0 0c2 2 2 10 0 12m0-12c-2 2-2 10 0 12" stroke-linecap="round" stroke-linejoin="round" />
              <path v-else-if="item.icon === 'errors'" d="M10 3l8 14H2L10 3zM10 8.5v3.5M10 14.5h.01" stroke-linecap="round" stroke-linejoin="round" />
              <path v-else-if="item.icon === 'releases'" d="M6 4v12M14 4v12M6 8h8M6 12h8" stroke-linecap="round" />
              <path v-else-if="item.icon === 'installations'" d="M3 5h14v9H3zM7 17h6M10 14v3" stroke-linecap="round" stroke-linejoin="round" />
              <path v-else-if="item.icon === 'remote-sync'" d="M4 9a6 6 0 0 1 10.3-4.2L16 6.5M16 11a6 6 0 0 1-10.3 4.2L4 13.5M16 3v3.5h-3.5M4 17v-3.5h3.5" stroke-linecap="round" stroke-linejoin="round" />
              <path v-else-if="item.icon === 'reconciliation'" d="M4 6h5v8H4zM11 6h5v8h-5zM9 10h2" stroke-linecap="round" stroke-linejoin="round" />
              <path v-else-if="item.icon === 'identity'" d="M10 3l6 2.5V10c0 3.5-2.5 6-6 7-3.5-1-6-3.5-6-7V5.5L10 3zM7.5 10l1.8 1.8L13 8" stroke-linecap="round" stroke-linejoin="round" />
              <path v-else-if="item.icon === 'approvals'" d="M4 4h12v12H4zM7 10l2 2 4-4" stroke-linecap="round" stroke-linejoin="round" />
              <path v-else d="M10 3l6 2.5V10c0 3.5-2.5 6-6 7-3.5-1-6-3.5-6-7V5.5L10 3z" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span v-if="!props.collapsed" class="sb-item-label">{{ item.label }}</span>
          </button>
        </div>
      </div>
    </nav>

    <div class="sb-footer">
      <div v-if="!props.collapsed && session" class="sb-account">
        <div class="sb-org" :title="session.organizationId">{{ session.organizationId }}</div>
        <div class="sb-role" :title="session.roles.join(', ')">{{ session.roles.join(' · ') }}</div>
      </div>
      <button
        type="button"
        class="btn sm sb-logout"
        :title="props.collapsed ? '退出登录' : undefined"
        @click="logout"
      >
        {{ props.collapsed ? '退出' : '退出登录' }}
      </button>
    </div>
  </aside>
</template>

<style scoped>
.sb-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 14px;
  border-bottom: 1px solid var(--border-subtle);
  min-height: var(--header-height);
}

.sb-brand-text {
  flex: 1;
  min-width: 0;
}

.sb-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--text-primary);
  line-height: 1.2;
}

.sb-sub {
  font-size: 10px;
  color: var(--text-muted);
  letter-spacing: 0.02em;
}

.sb-collapse-btn {
  width: 24px;
  height: 24px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-default);
  background: var(--bg-subtle);
  color: var(--text-secondary);
  cursor: pointer;
  flex-shrink: 0;
  font-size: 12px;
  line-height: 1;
}

.app-sidebar.collapsed .sb-brand {
  flex-direction: column;
  padding: 12px 8px;
  gap: 8px;
}

.sb-nav {
  flex: 1;
  overflow-y: auto;
  padding: 10px 10px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.sb-group-head {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 8px;
  border: 0;
  background: transparent;
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.03em;
  cursor: pointer;
}

.sb-caret {
  font-size: 10px;
}

.sb-items {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 2px;
}

.sb-item {
  position: relative;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  transition: background var(--motion-fast) var(--ease-standard), color var(--motion-fast) var(--ease-standard);
}

.sb-item.active::before {
  content: '';
  position: absolute;
  left: 0;
  top: 7px;
  bottom: 7px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--brand-primary);
}

.app-sidebar.collapsed .sb-item {
  justify-content: center;
  padding: 10px 0;
}

.sb-item:hover {
  background: var(--bg-subtle);
  color: var(--text-primary);
}

.sb-item.active {
  background: var(--brand-soft);
  color: var(--brand-text);
  font-weight: 600;
}

.sb-icon {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
}

.sb-item-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-footer {
  padding: 12px 12px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.sb-account {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
}

.sb-org {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-role {
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-logout {
  width: 100%;
}
</style>
