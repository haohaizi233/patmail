<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { NAV_GROUPS } from '../../app/navigation'
import { useCatalog } from '../../composables/useCatalog'
import { usePermissions } from '../../composables/usePermissions'

interface PaletteItem {
  id: string
  group: string
  title: string
  subtitle?: string
  keywords?: string
  action: () => void
}

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  close: []
  refresh: []
  toggleSidebar: []
}>()

const router = useRouter()
const { hasPermission } = usePermissions()
const { catalogItems } = useCatalog()

const query = ref('')
const activeIdx = ref(0)
const inputRef = ref<HTMLInputElement | null>(null)
const listRef = ref<HTMLDivElement | null>(null)

const allItems = computed<PaletteItem[]>(() => {
  const out: PaletteItem[] = []
  for (const g of NAV_GROUPS) {
    for (const item of g.items) {
      if (item.requiredPermission && !hasPermission(item.requiredPermission)) continue
      out.push({
        id: `nav:${item.id}`,
        group: `页面 · ${g.label}`,
        title: item.label,
        subtitle: item.path,
        keywords: `${item.id} ${item.path} ${item.subtitle}`,
        action: () => void router.push(item.path),
      })
    }
  }
  for (const wf of catalogItems.value) {
    if (!wf.workflow_id) continue
    out.push({
      id: `wf:${wf.workflow_id}`,
      group: '工作流目录',
      title: wf.display_name || wf.workflow_id,
      subtitle: `${wf.workflow_id} · ${wf.category_id}`,
      keywords: `${wf.workflow_id} ${wf.category_id} ${wf.business_unit}`,
      action: () => void router.push(`/workflows/${encodeURIComponent(wf.workflow_id)}`),
    })
  }
  out.push(
    {
      id: 'act:refresh',
      group: '快捷操作',
      title: '热更新当前页面数据',
      subtitle: '不重载页面，仅刷新数据与图表 (R)',
      keywords: 'refresh reload shuaxin 更新',
      action: () => emit('refresh'),
    },
    {
      id: 'act:sidebar',
      group: '快捷操作',
      title: '收起 / 展开侧边栏',
      subtitle: '切换主导航宽度',
      keywords: 'sidebar collapse cehang',
      action: () => emit('toggleSidebar'),
    },
  )
  return out
})

const filtered = computed<PaletteItem[]>(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return allItems.value.slice(0, 20)
  return allItems.value.filter(i =>
    `${i.title} ${i.subtitle || ''} ${i.group} ${i.keywords || ''}`.toLowerCase().includes(q),
  ).slice(0, 30)
})

watch(
  () => props.open,
  async val => {
    if (val) {
      query.value = ''
      activeIdx.value = 0
      await nextTick()
      inputRef.value?.focus()
    }
  },
)

watch(filtered, () => {
  activeIdx.value = 0
})

function runItem(item: PaletteItem | undefined): void {
  if (!item) return
  emit('close')
  item.action()
}

function onKeyDown(e: KeyboardEvent): void {
  if (!props.open) return
  if (e.key === 'Escape') {
    e.preventDefault()
    emit('close')
    return
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (!filtered.value.length) return
    activeIdx.value = (activeIdx.value + 1) % filtered.value.length
    scrollActive()
    return
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault()
    if (!filtered.value.length) return
    activeIdx.value = (activeIdx.value - 1 + filtered.value.length) % filtered.value.length
    scrollActive()
    return
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    runItem(filtered.value[activeIdx.value])
  }
}

function scrollActive(): void {
  void nextTick(() => {
    const el = listRef.value?.querySelector<HTMLElement>('.cp-item.active')
    el?.scrollIntoView({ block: 'nearest' })
  })
}

onMounted(() => window.addEventListener('keydown', onKeyDown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeyDown))
</script>

<template>
  <Teleport to="body">
    <Transition name="cp-fade">
      <div
        v-if="open"
        class="cp-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="快速命令面板"
        data-testid="command-palette"
        @click.self="emit('close')"
      >
        <div class="cp-dialog">
          <div class="cp-input-row">
            <svg class="cp-search-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
              <circle cx="9" cy="9" r="6" />
              <path d="m14 14 4 4" stroke-linecap="round" />
            </svg>
            <input
              ref="inputRef"
              v-model="query"
              type="text"
              class="cp-input"
              placeholder="搜索页面、工作流或快捷操作…"
              aria-label="搜索命令"
            />
            <kbd class="cp-kbd">Esc</kbd>
          </div>
          <div ref="listRef" class="cp-list">
            <div v-if="!filtered.length" class="empty" style="padding: 28px 16px;">无匹配项</div>
            <button
              v-for="(item, idx) in filtered"
              :key="item.id"
              type="button"
              class="cp-item"
              :class="{ active: idx === activeIdx }"
              @mouseenter="activeIdx = idx"
              @click="runItem(item)"
            >
              <span class="cp-item-main">
                <strong>{{ item.title }}</strong>
                <small v-if="item.subtitle" class="muted truncate">{{ item.subtitle }}</small>
              </span>
              <span class="badge neutral">{{ item.group }}</span>
            </button>
          </div>
          <div class="cp-foot muted">
            <span>↑↓ 选择</span>
            <span>Enter 跳转</span>
            <span>Esc 关闭</span>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.cp-backdrop {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  background: rgba(23, 32, 51, 0.42);
  backdrop-filter: blur(2px);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 12vh 16px 16px;
}

.cp-dialog {
  width: min(560px, 100%);
  max-height: 70vh;
  display: flex;
  flex-direction: column;
  background: var(--bg-card);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-md);
  overflow: hidden;
}

.cp-input-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-subtle);
}

.cp-search-icon {
  width: 17px;
  height: 17px;
  color: var(--text-muted);
  flex-shrink: 0;
}

.cp-input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  font-family: inherit;
  font-size: 14px;
  color: var(--text-primary);
}

.cp-kbd {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-default);
  background: var(--bg-subtle);
  color: var(--text-secondary);
}

.cp-list {
  flex: 1;
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cp-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 10px;
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  text-align: left;
  font-family: inherit;
  cursor: pointer;
  color: var(--text-primary);
}

.cp-item.active {
  background: var(--brand-soft);
  color: var(--brand-text);
}

.cp-item-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}

.cp-item-main strong {
  font-size: 13px;
  font-weight: 600;
}

.cp-item-main small {
  font-size: 11px;
}

.cp-foot {
  display: flex;
  gap: 14px;
  padding: 8px 16px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
  font-size: 11px;
}

.cp-fade-enter-active,
.cp-fade-leave-active {
  transition: opacity 120ms ease;
}

.cp-fade-enter-active .cp-dialog,
.cp-fade-leave-active .cp-dialog {
  transition: transform 140ms var(--ease-standard);
}

.cp-fade-enter-from,
.cp-fade-leave-to {
  opacity: 0;
}

.cp-fade-enter-from .cp-dialog,
.cp-fade-leave-to .cp-dialog {
  transform: translateY(-8px) scale(0.98);
}
</style>
