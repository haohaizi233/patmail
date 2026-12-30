<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, provide, ref, watch } from 'vue'
import { mirrorLocalExecutions, restoreLocalExecutions } from '../recovery/executions'
import { customerMode, hydrateCustomerMode, setCustomerMode, watchCustomerMode, type CustomerMode } from '../settings/customer-mode'
import { resetTaskCheckProgress } from './check-progress'
import { confirmDialog, progressDialog } from './dialog'
import { runWhenIdle } from '../utils/idle'
import { TELEMETRY_CHANNEL } from '../telemetry'
import { createFullPageBridge } from './services/full-page-bridge'
import { useWorkspace } from './composables/useWorkspace'
import { useAccountAvatar } from '../settings/use-account-avatar'
import AgentDock from './components/AgentDock.vue'
import DocsDock from './components/DocsDock.vue'
import CheckRainbow from './components/CheckRainbow.vue'
import HomePage from './pages/HomePage.vue'
import FilesPage from './pages/FilesPage.vue'
import CustomersPage from './pages/CustomersPage.vue'
import TemplatesPage from './pages/TemplatesPage.vue'
import RulesPage from './pages/RulesPage.vue'
import TasksPage from './pages/TasksPage.vue'
import DraftsPage from './pages/DraftsPage.vue'
import WorkflowPage from './pages/WorkflowPage.vue'
import RecordsPage from './pages/RecordsPage.vue'
import AcceptancePage from './pages/AcceptancePage.vue'
import SettingsPage from './pages/SettingsPage.vue'
import LimitsPage from './pages/LimitsPage.vue'
import FilingsPage from './pages/FilingsPage.vue'
import FeesPage from './pages/FeesPage.vue'
import PatentsPage from './pages/PatentsPage.vue'
import NoticesPage from './pages/NoticesPage.vue'
import CaseContactsPage from './pages/CaseContactsPage.vue'
import SnapshotProbe from './pages/SnapshotProbe.vue'
import { CASE_CONTACT_CUSTOMER_NAME } from '../customer/skills'
import Shell from '../shell/components/Shell.vue'
import AppDialog from './components/AppDialog.vue'

const nav = [
  { name: '首页', path: 'home', hash: '/', icon: 43 },
  { name: '综合查询', path: 'query', hash: '/files', icon: 45, children: [
  { name: '文件管理', path: 'file', hash: '/files', icon: 41 },
  { name: '期限监控', path: 'limit', hash: '/limits', icon: 42 },
  { name: '递交管理', path: 'filing', hash: '/filings', icon: 33 },
  { name: '费用查询', path: 'fee', hash: '/fees', icon: 44 },
  { name: '专利查询', path: 'patent', hash: '/patents', icon: 45 },
  { name: '来文管理', path: 'notice', hash: '/notices', icon: 46 },
  ] },
  { name: '客户管理', path: 'users', hash: '/customers', icon: 40 },
  { name: '发文映射', path: 'rule', hash: '/rules', icon: 32 },
  { name: '发文任务', path: 'task', hash: '/tasks', icon: 34 },
  { name: '发文记录', path: 'record', hash: '/records', icon: 35 },
  { name: '查询模板', path: 'chart', hash: '/templates', icon: 36 },
  { name: '邮件草稿', path: 'task', hash: '/drafts', icon: 37 },
  { name: '工作流', path: 'rule', hash: '/workflow', icon: 38 }
]
const routeItems = nav.flatMap(item => item.children ?? [item])
const hiddenRoutes = new Set(['/acceptance', '/settings', '/contacts', '/probe'])
const pages = { '/': HomePage, '/files': FilesPage, '/limits': LimitsPage, '/filings': FilingsPage, '/fees': FeesPage, '/patents': PatentsPage, '/notices': NoticesPage, '/customers': CustomersPage, '/contacts': CaseContactsPage, '/templates': TemplatesPage, '/rules': RulesPage, '/tasks': TasksPage, '/drafts': DraftsPage, '/workflow': WorkflowPage, '/records': RecordsPage, '/acceptance': AcceptancePage, '/settings': SettingsPage, '/probe': SnapshotProbe }

function readRoute(): string {
  const path = location.hash.replace(/^#/, '') || '/'
  if (path === '/probe') return path
  return routeItems.some(item => item.hash === path) || hiddenRoutes.has(path) ? path : '/'
}

const route = ref(readRoute())
const visitedRoutes = ref<string[]>([route.value])
watch(route, next => {
  if (!visitedRoutes.value.includes(next)) visitedRoutes.value.push(next)
})
const scrollTops = new Map<string, number>()
const workspace = useWorkspace()

function workspaceScroller(): HTMLElement | null {
  return document.querySelector('.workspace')
}
const pageName = computed(() => route.value === '/settings' ? '系统设置' : route.value === '/contacts' ? CASE_CONTACT_CUSTOMER_NAME : routeItems.find(item => item.hash === route.value)?.name ?? '首页')
const profileName = computed(() => workspace.connection.value.displayName || '未登录')
const mode = ref<CustomerMode>(customerMode())
const modeBusy = ref(false)
const profileDept = computed(() => workspace.connection.value.sessionStatus === 'authenticated' ? 'EASY 已连接' : '尚未连接')
watchCustomerMode(() => { mode.value = customerMode() })
const { src: avatarSrc, zoomed, zoomSrc, openZoom, closeZoom } = useAccountAvatar()

function go(name: string): void {
  const item = [...nav, ...routeItems].find(entry => entry.name === name)
  if (item) location.hash = item.hash
}

function onShellSettings(name: string): void {
  if (name === '系统设置' || name === '个人资料') location.hash = '/settings'
}

async function onMode(next: string): Promise<void> {
  if ((next !== 'large' && next !== 'sme') || next === mode.value || modeBusy.value) return
  modeBusy.value = true
  mode.value = next
  resetTaskCheckProgress()
  progressDialog.open = false
  try {
    await setCustomerMode(next)
    await workspace.call({ action: 'setCustomerMode', mode: next })
  } finally {
    mode.value = customerMode()
    modeBusy.value = false
  }
}
provide('bridge', createFullPageBridge())
provide('activeRoute', route)

function onHash(): void {
  const scroller = workspaceScroller()
  if (scroller) scrollTops.set(route.value, scroller.scrollTop)
  route.value = readRoute()
  const next = route.value
  void nextTick(() => {
    const node = workspaceScroller()
    if (node) node.scrollTop = scrollTops.get(next) ?? 0
  })
}
watch(() => workspace.connection.value.sessionStatus, (status, previous) => {
  if (previous === 'authenticated' && status !== 'authenticated') void mirrorLocalExecutions()
})

let askingOperator = ''
const recheckingAccount = ref(false)
const isDeclinedStay = computed(() =>
  workspace.connection.value.sessionStatus !== 'authenticated' &&
  !workspace.connection.value.accountOffer &&
  workspace.connection.value.message.includes('仍留在上一位登录人的现场')
)

async function recheckAccountSwitch(): Promise<void> {
  if (recheckingAccount.value) return
  recheckingAccount.value = true
  try {
    await workspace.call({ action: 'recheckAccountSwitch' })
  } finally {
    recheckingAccount.value = false
  }
}

watch(() => workspace.connection.value.accountOffer?.operatorId ?? '', async (operatorId) => {
  if (!operatorId || askingOperator === operatorId) return
  const offer = workspace.connection.value.accountOffer
  if (!offer) return
  askingOperator = operatorId
  const previousName = workspace.connection.value.lastDisplayName.trim() || '上一位登录人'
  const nextName = offer.displayName.trim() || '另一位登录人'
  const yes = await confirmDialog({
    title: '登录人变了',
    warn: true,
    confirmLabel: '切换账号',
    cancelLabel: '留在当前现场',
    message: `当前现场是「${previousName}」留下的。现在登录的是「${nextName}」。切换账号会丢掉当前现场。若选择「留在当前现场」，页面将保持未登录状态，可随时点击右上角「重新检测/切换账号」或刷新页面重新选择。`
  })
  if (workspace.connection.value.accountOffer?.operatorId !== operatorId) {
    askingOperator = ''
    return
  }
  if (yes) await workspace.call({ action: 'bind', tabId: offer.tabId })
  else await workspace.call({ action: 'declineAccountSwitch' })
  askingOperator = ''
})

let initialLoadRetryTimer: ReturnType<typeof setTimeout> | undefined

onMounted(() => {
  window.addEventListener('hashchange', onHash)
  // 开恢复账本要编译 WASM、抄执行记录，都不挡首屏：排到空闲里干。
  runWhenIdle(() => {
    void restoreLocalExecutions().finally(() => { void mirrorLocalExecutions() })
    try {
      chrome.runtime?.sendMessage?.({ channel: TELEMETRY_CHANNEL, action: 'check-remote-sync', manual: false }, () => {
        void chrome.runtime.lastError
      })
    } catch {
      // Best-effort idle check for backend pull tasks
    }
  })
  void hydrateCustomerMode().then(async () => {
    mode.value = customerMode()
    const res = await workspace.call({ action: 'load' })
    if (!res && workspace.connection.value.sessionStatus !== 'authenticated') {
      initialLoadRetryTimer = setTimeout(() => {
        initialLoadRetryTimer = undefined
        if (workspace.connection.value.sessionStatus !== 'authenticated') {
          void workspace.call({ action: 'load' })
        }
      }, 1500)
    }
  })
})
onUnmounted(() => {
  window.removeEventListener('hashchange', onHash)
  if (initialLoadRetryTimer !== undefined) {
    clearTimeout(initialLoadRetryTimer)
    initialLoadRetryTimer = undefined
  }
})
</script>

<template>
  <Shell :page="pageName" :items="nav" :profile-name="profileName" :profile-dept="profileDept" :avatar-src="avatarSrc" :show-demo="false" :show-settings="true" :show-mode="true" :mode="mode" :mode-busy="modeBusy" :workspace-scrollbar="route === '/workflow'" @navigate="go" @settings="onShellSettings" @mode="onMode" @preview="openZoom()">
    <template #top-actions>
      <button
        v-if="isDeclinedStay"
        type="button"
        style="height: 30px; padding: 0 12px; border-radius: 999px; border: 1px solid rgba(224, 120, 148, 0.45); background: #fff0f4; color: #b42646; font-size: 12px; font-weight: 600; cursor: pointer; white-space: nowrap;"
        :disabled="recheckingAccount"
        @click="recheckAccountSwitch"
      >
        {{ recheckingAccount ? '检测中...' : '未登录 · 重新检测/切换账号' }}
      </button>
      <CheckRainbow />
      <AgentDock />
      <DocsDock />
    </template>
    <div class="route-panes">
      <div
        v-for="path in visitedRoutes"
        :key="path"
        class="route-pane"
        :class="{ 'is-hidden-pane': path !== route }"
        :inert="path !== route"
        :aria-hidden="path !== route ? 'true' : undefined"
      >
        <component :is="pages[path as keyof typeof pages] ?? HomePage" />
      </div>
    </div>
  </Shell>
  <AppDialog />
  <div v-if="zoomed" class="avatar-zoom" @click="closeZoom">
    <button type="button" aria-label="关闭" @click="closeZoom">×</button>
    <img :src="zoomSrc" alt="" @click.stop />
  </div>
</template>
