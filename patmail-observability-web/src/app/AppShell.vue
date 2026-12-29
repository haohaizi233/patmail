<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useCatalog } from '../composables/useCatalog'
import { useRefreshBus } from '../composables/useRefreshBus'
import { useRuntimeConfig } from '../composables/useRuntimeConfig'
import { useSession } from '../composables/useSession'
import { useToast } from '../composables/useToast'
import ConfirmDialog from '../components/common/ConfirmDialog.vue'
import ErrorBoundary from '../components/common/ErrorBoundary.vue'
import ToastHost from '../components/common/ToastHost.vue'
import CommandPalette from '../components/layout/CommandPalette.vue'
import AppHeader from './AppHeader.vue'
import AppSidebar from './AppSidebar.vue'

const SIDEBAR_KEY = 'patmail_obs_sidebar_collapsed_v1'
const collapsed = ref(false)
const mobileNavOpen = ref(false)
const paletteOpen = ref(false)

const route = useRoute()
const router = useRouter()
const { token } = useSession()
const { loadCatalog } = useCatalog()
const { loadRuntimeConfig } = useRuntimeConfig()
const { emitRefresh } = useRefreshBus()
const toast = useToast()

function toggleCollapse(): void {
  collapsed.value = !collapsed.value
  try {
    localStorage.setItem(SIDEBAR_KEY, collapsed.value ? '1' : '0')
  } catch {
    /* ignore */
  }
}

function triggerRefresh(): void {
  if (token.value) {
    // Only hot-reload catalog when runtimeConfig detects digest/revision drift to avoid double-fetching.
    void loadRuntimeConfig(token.value, { force: true })
  }
  emitRefresh('all')
}

function onGlobalKeyDown(e: KeyboardEvent): void {
  if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
    e.preventDefault()
    paletteOpen.value = !paletteOpen.value
    return
  }
  if (e.key !== 'r' && e.key !== 'R') return
  if (e.ctrlKey || e.metaKey || e.altKey) return
  const target = e.target as HTMLElement | null
  const tag = target?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return
  triggerRefresh()
}

watch(
  () => route.path,
  () => {
    mobileNavOpen.value = false
  },
)

watch(
  () => route.query.denied,
  val => {
    if (val === '1') {
      toast.warning('当前账号无权访问该模块，已返回总览页', '权限提示')
      const nextQuery = { ...route.query }
      delete nextQuery.denied
      void router.replace({ path: route.path, query: nextQuery })
    }
  },
  { immediate: true },
)

onMounted(() => {
  try {
    collapsed.value = localStorage.getItem(SIDEBAR_KEY) === '1'
  } catch {
    collapsed.value = false
  }
  if (token.value) {
    void loadRuntimeConfig(token.value, { silent: true })
    void loadCatalog(token.value)
  }
  window.addEventListener('keydown', onGlobalKeyDown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKeyDown)
})
</script>

<template>
  <div
    class="app-shell"
    :class="{ 'sidebar-collapsed': collapsed, 'mobile-nav-open': mobileNavOpen }"
  >
    <div class="sidebar-backdrop" @click="mobileNavOpen = false" />
    <AppSidebar
      :collapsed="collapsed"
      @toggle-collapse="toggleCollapse"
      @navigated="mobileNavOpen = false"
    />
    <div class="app-main">
      <AppHeader
        @refresh="triggerRefresh"
        @toggle-mobile-nav="mobileNavOpen = !mobileNavOpen"
        @open-palette="paletteOpen = true"
      />
      <main class="app-content">
        <ErrorBoundary>
          <RouterView v-slot="{ Component, route: currentRoute }">
            <Transition name="page-fade" mode="out-in">
              <component :is="Component" :key="currentRoute.path" />
            </Transition>
          </RouterView>
        </ErrorBoundary>
      </main>
    </div>
    <CommandPalette
      :open="paletteOpen"
      @close="paletteOpen = false"
      @refresh="triggerRefresh"
      @toggle-sidebar="toggleCollapse"
    />
    <ToastHost />
    <ConfirmDialog />
  </div>
</template>
