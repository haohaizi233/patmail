<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from 'vue'
import { defineResilientAsyncComponent } from '../utils/async-component'

export type Qihu360WorkspaceMode = 'proposal' | 'transfer'

interface ModeDefinition {
  id: Qihu360WorkspaceMode
  label: string
  badge: string
  description: string
}

const STORAGE_KEY = 'patmail.qihu360Workspace.activeMode.v1'

const MODES: readonly ModeDefinition[] = [
  {
    id: 'proposal',
    label: '360 立案',
    badge: 'OA 委托建案',
    description: '从 360 OA 拉取新申请委托，查重后在 EASY 建案、提审并确认委托',
  },
  {
    id: 'transfer',
    label: '360 官文',
    badge: 'IPMS 转文',
    description: '从 EASY 检索 360 CPC 官文，PDF 解析并按 4 分支自动转文至 360 IPMS',
  },
]

const Qihu360ProposalWorkflowPage = defineResilientAsyncComponent(() =>
  import('./Qihu360ProposalWorkflowPage.vue').then(module => module.default)
)
const Qihu360TransferWorkflowPage = defineResilientAsyncComponent(() =>
  import('./Qihu360TransferWorkflowPage.vue').then(module => module.default)
)

const props = withDefaults(
  defineProps<{
    embedded?: boolean
    isActive?: boolean
    initialMode?: Qihu360WorkspaceMode
  }>(),
  { embedded: false, isActive: true, initialMode: undefined }
)

const emit = defineEmits<{
  back: []
  modeChange: [mode: Qihu360WorkspaceMode]
}>()

function isValidMode(value: unknown): value is Qihu360WorkspaceMode {
  return value === 'proposal' || value === 'transfer'
}

function readStoredMode(): Qihu360WorkspaceMode {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (isValidMode(saved)) return saved
  } catch {
    // ignore storage access errors
  }
  return 'proposal'
}

function persistMode(mode: Qihu360WorkspaceMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode)
  } catch {
    // ignore storage access errors
  }
}

const activeMode = ref<Qihu360WorkspaceMode>(
  isValidMode(props.initialMode) ? props.initialMode : readStoredMode()
)

const tabsExtraId = inject<string | null>('workflowTabsExtraId', null)
const isMounted = ref(false)
onMounted(() => {
  isMounted.value = true
})

const proposalMounted = ref(activeMode.value === 'proposal')
const transferMounted = ref(activeMode.value === 'transfer')

const currentModeDef = computed(() =>
  MODES.find(m => m.id === activeMode.value) ?? MODES[0]
)

function selectMode(mode: Qihu360WorkspaceMode): void {
  if (mode === activeMode.value) return
  activeMode.value = mode
}

watch(activeMode, (mode) => {
  if (mode === 'proposal') proposalMounted.value = true
  if (mode === 'transfer') transferMounted.value = true
  persistMode(mode)
  emit('modeChange', mode)
}, { immediate: false })

watch(() => props.initialMode, (next) => {
  if (isValidMode(next) && next !== activeMode.value) {
    activeMode.value = next
  }
})
</script>

<template>
  <div class="q360w-root">
    <Teleport v-if="isMounted && tabsExtraId && isActive" :to="`#${tabsExtraId}`">
      <div class="q360w-tabs q360w-tabs--inline" role="tablist" aria-label="360 业务模式切换">
        <button
          v-for="mode in MODES"
          :key="mode.id"
          type="button"
          role="tab"
          class="q360w-tab"
          :class="{ active: activeMode === mode.id }"
          :aria-selected="activeMode === mode.id"
          :title="mode.description"
          @click="selectMode(mode.id)"
        >
          <span class="q360w-tab-label">{{ mode.label }}</span>
          <span class="q360w-tab-badge">{{ mode.badge }}</span>
        </button>
      </div>
    </Teleport>

    <div v-if="!tabsExtraId" class="q360w-switcher" role="tablist" aria-label="360 业务模式切换">
      <div class="q360w-tabs">
        <button
          v-for="mode in MODES"
          :key="mode.id"
          type="button"
          role="tab"
          class="q360w-tab"
          :class="{ active: activeMode === mode.id }"
          :aria-selected="activeMode === mode.id"
          :title="mode.description"
          @click="selectMode(mode.id)"
        >
          <span class="q360w-tab-label">{{ mode.label }}</span>
          <span class="q360w-tab-badge">{{ mode.badge }}</span>
        </button>
      </div>
      <p class="q360w-mode-desc">{{ currentModeDef.description }}</p>
    </div>

    <div
      v-if="proposalMounted"
      v-show="activeMode === 'proposal'"
      class="q360w-pane"
      role="tabpanel"
      aria-label="360 立案"
    >
      <Qihu360ProposalWorkflowPage
        :embedded="embedded"
        :is-active="isActive && activeMode === 'proposal'"
        @back="emit('back')"
      />
    </div>

    <div
      v-if="transferMounted"
      v-show="activeMode === 'transfer'"
      class="q360w-pane"
      role="tabpanel"
      aria-label="360 官文"
    >
      <Qihu360TransferWorkflowPage
        :embedded="embedded"
        :is-active="isActive && activeMode === 'transfer'"
        @back="emit('back')"
      />
    </div>
  </div>
</template>

<style scoped>
.q360w-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  min-width: 0;
}

.q360w-switcher {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
  padding: 10px 14px;
  border-radius: 14px;
  background: var(--surface, #fff);
  border: 1px solid var(--border, #f0dbe5);
  box-shadow: 0 2px 10px rgba(173, 74, 114, 0.05);
}

.q360w-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: 10px;
  background: var(--surface-soft, #faf2f6);
  border: 1px solid var(--border, #eedae4);
}

.q360w-tabs--inline {
  max-width: 100%;
  overflow-x: auto;
  background: var(--surface, #fff);
  box-shadow: 0 2px 8px rgba(173, 74, 114, 0.06);
}

.q360w-tabs--inline .q360w-tab {
  height: 30px;
  padding: 0 12px;
  gap: 6px;
  font-size: 12.5px;
}

.q360w-tab {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 14px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--muted, #6f5665);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}

.q360w-tab:hover:not(.active) {
  color: var(--ink, #3f2836);
  background: rgba(255, 255, 255, 0.7);
}

.q360w-tab.active {
  background: #fff;
  color: var(--accent, #e45b86);
  border-color: var(--accent-soft, #f3bfd1);
  box-shadow: 0 2px 6px rgba(228, 91, 134, 0.12);
}

.q360w-tab-badge {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  background: rgba(125, 98, 114, 0.1);
  color: inherit;
}

.q360w-tab.active .q360w-tab-badge {
  background: rgba(228, 91, 134, 0.12);
  color: var(--accent, #d94a77);
}

.q360w-mode-desc {
  margin: 0;
  font-size: 12.5px;
  color: var(--muted, #7d6272);
  line-height: 1.45;
}

.q360w-pane {
  width: 100%;
  min-width: 0;
}

@media (prefers-color-scheme: dark) {
  .q360w-tab:hover:not(.active) {
    background: rgba(255, 255, 255, 0.08);
  }
}
</style>
