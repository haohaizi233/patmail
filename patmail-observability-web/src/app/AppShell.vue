<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useCatalog } from '../composables/useCatalog'
import { useSession } from '../composables/useSession'
import AppHeader from './AppHeader.vue'
import AppSidebar from './AppSidebar.vue'

const SIDEBAR_KEY = 'patmail_obs_sidebar_collapsed_v1'
const collapsed = ref(false)
const refreshKey = ref(0)

const { token } = useSession()
const { loadCatalog } = useCatalog()

function toggleCollapse(): void {
  collapsed.value = !collapsed.value
  try {
    localStorage.setItem(SIDEBAR_KEY, collapsed.value ? '1' : '0')
  } catch {
    /* ignore */
  }
}

function triggerRefresh(): void {
  refreshKey.value += 1
  if (token.value) void loadCatalog(token.value, true)
}

onMounted(() => {
  try {
    collapsed.value = localStorage.getItem(SIDEBAR_KEY) === '1'
  } catch {
    collapsed.value = false
  }
  if (token.value) void loadCatalog(token.value)
})
</script>

<template>
  <div class="app-shell" :class="{ 'sidebar-collapsed': collapsed }">
    <AppSidebar :collapsed="collapsed" @toggle-collapse="toggleCollapse" />
    <div class="app-main">
      <AppHeader @refresh="triggerRefresh" />
      <main class="app-content">
        <RouterView v-slot="{ Component, route }">
          <Transition name="page-fade" mode="out-in">
            <component :is="Component" :key="`${route.path}:${refreshKey}`" />
          </Transition>
        </RouterView>
      </main>
    </div>
  </div>
</template>
