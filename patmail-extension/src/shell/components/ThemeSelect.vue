<script setup lang="ts" generic="T extends string | number">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { filterSelectOptions, highlightAfterKey, menuBoxStyle, menuWidthForLabels, placeMenu, sameOptionValue, selectNeedsSearch, selectTriggerText, showsGroup, type ThemeSelectOption } from './theme-select'

interface Option extends ThemeSelectOption { value: T }

const props = withDefaults(defineProps<{
  // eslint-disable-next-line vue/require-default-prop -- 存量豁免：optional prop 由父组件保证传入
  modelValue?: T
  options: Option[]
  disabled?: boolean
  placeholder?: string
  emptyText?: string
  valueLabel?: string
  /** 触发器（role=combobox）的可访问名；外层 label 文案与它不同时用它精确定位。 */
  ariaLabel?: string
}>(), {
  disabled: false,
  placeholder: '请选择',
  emptyText: '',
  valueLabel: '',
  ariaLabel: undefined
})

const emit = defineEmits<{
  'update:modelValue': [value: T]
  change: [value: T]
  open: []
}>()

const root = ref<HTMLElement | null>(null)
const trigger = ref<HTMLButtonElement | null>(null)
const menu = ref<HTMLElement | null>(null)
const searchBox = ref<HTMLInputElement | null>(null)
const opened = ref(false)
const query = ref('')
const highlight = ref(-1)
const portal = ref<HTMLElement | string>('body')
const menuStyle = ref<Record<string, string>>({})
const internal = ref<T | undefined>(props.modelValue ?? props.options[0]?.value)
const listId = `theme-select-${Math.random().toString(36).slice(2, 9)}`
const owner = Symbol('theme-select')

const current = computed(() => props.modelValue !== undefined ? props.modelValue : internal.value)
const selected = computed(() => props.options.find(item => sameOptionValue(item.value, current.value ?? '')))
const searchable = computed(() => selectNeedsSearch(props.options.length))
/** 选项再多也只渲染前 100 条，靠搜索缩小范围。量大的名单（如中小客户三万家）全渲染会卡死。 */
const filtered = computed(() => searchable.value ? filterSelectOptions(props.options, query.value) : props.options)
const listed = computed(() => filtered.value.slice(0, 100))
const hiddenCount = computed(() => Math.max(0, filtered.value.length - listed.value.length))
const triggerText = computed(() => selectTriggerText({
  label: selected.value?.label,
  valueLabel: props.valueLabel,
  value: current.value,
  placeholder: props.placeholder
}))
const shown = computed(() => triggerText.value.text)
const placeholderShown = computed(() => triggerText.value.placeholder)

function optionId(index: number): string {
  return `${listId}-${index}`
}

function optionSelected(value: string | number): boolean {
  return current.value != null && current.value !== '' && sameOptionValue(value, current.value)
}

function toneClass(tone: string | undefined): string {
  return tone === 'site' || tone === 'diy' ? `is-tone-${tone}` : ''
}

function resolvePortal(): HTMLElement | string {
  const node = root.value?.getRootNode()
  if (node instanceof ShadowRoot) {
    let holder = node.querySelector<HTMLElement>('#theme-select-portal')
    if (!holder) {
      holder = document.createElement('div')
      holder.id = 'theme-select-portal'
      node.appendChild(holder)
    }
    return holder
  }
  const openDialog = root.value?.closest('dialog[open]')
  if (openDialog instanceof HTMLElement) return openDialog
  return 'body'
}

function updatePosition(): void {
  const el = trigger.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const labels = listed.value.flatMap(item => {
    const text = item.badge ? `${item.badge} ${item.label}` : item.label
    return item.group ? [text, item.group] : [text]
  })
  if (hiddenCount.value > 0) labels.push(`还有 ${hiddenCount.value} 条没显示`)
  const placed = placeMenu(
    { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width },
    { width: window.innerWidth, height: window.innerHeight },
    240,
    menuWidthForLabels(labels),
    searchable.value ? 160 : 0
  )
  const next = menuBoxStyle(placed)
  if (Object.keys(next).some(key => next[key] !== menuStyle.value[key])) menuStyle.value = next
}

function scrollHighlight(): void {
  if (highlight.value < 0) return
  const list = menu.value
  const row = list?.querySelector<HTMLElement>(`#${CSS.escape(optionId(highlight.value))}`)
  if (!list || !row) return
  const top = row.offsetTop
  const bottom = top + row.offsetHeight
  // 只移动列表内部，不能让 scrollIntoView 带动页面或表单的滚动容器。
  if (top < list.scrollTop) list.scrollTop = top
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
}

function closeOthers(): void {
  window.dispatchEvent(new CustomEvent('theme-select-open', { detail: owner }))
}

function show(): void {
  if (props.disabled || opened.value) return
  portal.value = resolvePortal()
  query.value = ''
  const index = props.options.findIndex(item => current.value != null && item.value !== '' && sameOptionValue(item.value, current.value))
  // 已选的那条不在当前显示的前 100 条里时不高亮，避免高亮到错行。
  highlight.value = index >= 0 && index < listed.value.length ? index : (index >= 0 ? -1 : 0)
  updatePosition()
  opened.value = true
  closeOthers()
  emit('open')
  void nextTick(() => {
    updatePosition()
    if (searchable.value) searchBox.value?.focus({ preventScroll: true })
    scrollHighlight()
  })
}

function close(): void {
  opened.value = false
}

function choose(option: Option): void {
  if (option.disabled) return
  internal.value = option.value
  emit('update:modelValue', option.value)
  emit('change', option.value)
  close()
  trigger.value?.focus({ preventScroll: true })
}

function onKey(event: KeyboardEvent): void {
  if (props.disabled) return
  const result = highlightAfterKey(highlight.value, listed.value.length, event.key, opened.value)
  if (result.action === 'none') return
  if (result.action === 'open') {
    event.preventDefault()
    show()
    return
  }
  if (result.action === 'close') {
    event.preventDefault()
    close()
    return
  }
  event.preventDefault()
  highlight.value = result.highlight
  if (result.action === 'select') {
    const option = listed.value[result.highlight]
    if (option) choose(option)
    return
  }
  void nextTick(scrollHighlight)
}

function onPointer(event: Event): void {
  if (!opened.value) return
  const path = event.composedPath()
  if ((root.value && path.includes(root.value)) || (menu.value && path.includes(menu.value))) return
  close()
}

function onAnother(event: Event): void {
  if ((event as CustomEvent).detail !== owner) close()
}

watch(opened, (value) => {
  if (value) {
    document.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    window.addEventListener('theme-select-open', onAnother)
    return
  }
  document.removeEventListener('pointerdown', onPointer, true)
  window.removeEventListener('resize', updatePosition)
  window.removeEventListener('scroll', updatePosition, true)
  window.removeEventListener('theme-select-open', onAnother)
})

function onSearchKey(event: KeyboardEvent): void {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End' || event.key === 'Enter' || event.key === 'Escape') onKey(event)
}

// 异步选项到达后重新测量，不重开菜单、不滚动页面、不重复抢焦点。
watch(() => props.options, () => {
  if (!opened.value) return
  if (highlight.value >= listed.value.length) highlight.value = listed.value.length ? 0 : -1
  void nextTick(updatePosition)
})

watch(query, (value) => {
  if (!opened.value || !value.trim()) return
  highlight.value = listed.value.length ? 0 : -1
})

watch(() => props.modelValue, (value) => {
  if (value !== undefined) internal.value = value
})

onBeforeUnmount(() => {
  opened.value = false
  document.removeEventListener('pointerdown', onPointer, true)
  window.removeEventListener('resize', updatePosition)
  window.removeEventListener('scroll', updatePosition, true)
  window.removeEventListener('theme-select-open', onAnother)
})
</script>

<template>
  <span ref="root" class="theme-select">
    <button
      ref="trigger"
      type="button"
      class="theme-select-trigger"
      :class="{ 'is-open': opened }"
      role="combobox"
      :aria-label="ariaLabel"
      :aria-expanded="opened"
      aria-haspopup="listbox"
      :aria-controls="listId"
      :aria-activedescendant="opened && highlight >= 0 ? optionId(highlight) : undefined"
      :disabled="disabled"
      @click="opened ? close() : show()"
      @keydown="onKey"
    >
      <span class="theme-select-value" :class="{ 'is-placeholder': placeholderShown }">
        <span v-if="selected?.badge && !placeholderShown" class="theme-select-badge" :class="toneClass(selected.tone)">{{ selected.badge }}</span>
        <span class="theme-select-label" v-hint.clip="shown">{{ shown }}</span>
      </span>
      <svg class="theme-select-chevron" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 4.2 6 8l4-3.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
    <Teleport :to="portal">
      <ul v-if="opened" :id="listId" ref="menu" class="theme-select-menu" role="listbox" :style="menuStyle" @mousedown.prevent>
        <li v-if="searchable" class="theme-select-search" role="presentation" @mousedown.stop>
          <input ref="searchBox" v-model="query" type="search" placeholder="搜索" aria-label="搜索选项" @keydown="onSearchKey" />
        </li>
        <template v-for="(option, index) in listed" :key="`${option.group ?? ''}:${String(option.value)}:${index}`">
          <li v-if="showsGroup(listed, index)" class="theme-select-group" role="presentation">{{ option.group }}</li>
          <li
            :id="optionId(index)"
            role="option"
            :aria-selected="optionSelected(option.value)"
            :class="[toneClass(option.tone), { 'is-selected': optionSelected(option.value), 'is-active': index === highlight, 'is-disabled': option.disabled }]"
            @mouseenter="highlight = index"
            @click="choose(option)"
          >
            <span v-if="option.badge" class="theme-select-badge" :class="toneClass(option.tone)">{{ option.badge }}</span>
            <span class="theme-select-label" v-hint.clip="option.label">{{ option.label }}</span>
          </li>
        </template>
        <li v-if="hiddenCount > 0" class="theme-select-empty" role="presentation">已显示前 {{ listed.length }} 条，还有 {{ hiddenCount }} 条没显示。输入关键词缩小范围。</li>
        <li v-if="listed.length === 0" class="theme-select-empty" role="presentation">{{ query.trim() ? '没有匹配的选项' : (emptyText || '没有可选项') }}</li>
      </ul>
    </Teleport>
  </span>
</template>
