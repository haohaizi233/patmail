<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    modelValue: string
    placeholder?: string
    ariaLabel?: string
    rangeStart?: string
    rangeEnd?: string
    clearable?: boolean
    required?: boolean
  }>(),
  {
    placeholder: '选择日期',
    ariaLabel: '选择日期',
    rangeStart: '',
    rangeEnd: '',
    clearable: true,
    required: false,
  },
)

const emit = defineEmits<{
  'update:modelValue': [value: string]
  change: [value: string]
}>()

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']
const POPOVER_WIDTH = 268
const POPOVER_EST_HEIGHT = 316

const triggerRef = ref<HTMLButtonElement | null>(null)
const popoverRef = ref<HTMLDivElement | null>(null)
const open = ref(false)
const viewYear = ref(new Date().getFullYear())
const viewMonth = ref(new Date().getMonth()) // 0-indexed
const popoverStyle = ref<Record<string, string>>({})

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatYmd(year: number, month0: number, day: number): string {
  return `${year}-${pad2(month0 + 1)}-${pad2(day)}`
}

function parseYmd(raw: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec((raw || '').trim())
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2]) - 1
  const day = Number(m[3])
  if (month < 0 || month > 11 || day < 1 || day > 31) return null
  return { year, month, day }
}

const todayStr = computed(() => {
  const d = new Date()
  return formatYmd(d.getFullYear(), d.getMonth(), d.getDate())
})

const displayValue = computed(() => (props.modelValue || '').slice(0, 10))

const yearOptions = computed(() => {
  const cur = new Date().getFullYear()
  const parsed = parseYmd(props.modelValue)
  const minY = Math.min(cur - 5, parsed ? parsed.year : cur - 5, viewYear.value - 2)
  const maxY = Math.max(cur + 5, parsed ? parsed.year : cur + 5, viewYear.value + 2)
  const list: number[] = []
  for (let y = minY; y <= maxY; y += 1) list.push(y)
  return list
})

const normalizedRange = computed(() => {
  const a = (props.rangeStart || '').slice(0, 10)
  const b = (props.rangeEnd || '').slice(0, 10)
  if (!a || !b) return { start: '', end: '' }
  return a <= b ? { start: a, end: b } : { start: b, end: a }
})

interface CalendarCell {
  dateStr: string
  day: number
  inMonth: boolean
  isToday: boolean
  isSelected: boolean
  isRangeStart: boolean
  isRangeEnd: boolean
  inRange: boolean
}

const calendarDays = computed<CalendarCell[]>(() => {
  const y = viewYear.value
  const m = viewMonth.value
  const firstOfMonth = new Date(y, m, 1)
  // Monday-first offset: Sun(0) -> 6, Mon(1) -> 0, ...
  const startOffset = (firstOfMonth.getDay() + 6) % 7
  const cells: CalendarCell[] = []
  const selected = displayValue.value
  const today = todayStr.value
  const { start, end } = normalizedRange.value

  for (let i = 0; i < 42; i += 1) {
    const dt = new Date(y, m, 1 - startOffset + i)
    const cy = dt.getFullYear()
    const cm = dt.getMonth()
    const cd = dt.getDate()
    const dateStr = formatYmd(cy, cm, cd)
    const isRangeStart = Boolean(start && dateStr === start)
    const isRangeEnd = Boolean(end && dateStr === end)
    const inRange = Boolean(start && end && dateStr > start && dateStr < end)
    cells.push({
      dateStr,
      day: cd,
      inMonth: cy === y && cm === m,
      isToday: dateStr === today,
      isSelected: Boolean(selected && dateStr === selected),
      isRangeStart,
      isRangeEnd,
      inRange,
    })
  }
  return cells
})

function updatePosition(): void {
  const el = triggerRef.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const popHeight = popoverRef.value?.offsetHeight || POPOVER_EST_HEIGHT

  let left = rect.left
  if (left + POPOVER_WIDTH > vw - 8) {
    left = vw - POPOVER_WIDTH - 8
  }
  if (left < 8) left = 8

  let top = rect.bottom + 6
  if (top + popHeight > vh - 8 && rect.top - popHeight - 6 >= 8) {
    top = rect.top - popHeight - 6
  }
  if (top + popHeight > vh - 8) {
    top = Math.max(8, vh - popHeight - 8)
  }

  popoverStyle.value = {
    position: 'fixed',
    top: `${Math.round(top)}px`,
    left: `${Math.round(left)}px`,
    width: `${POPOVER_WIDTH}px`,
    zIndex: '9999',
  }
}

function syncViewToValue(): void {
  const parsed = parseYmd(props.modelValue) || parseYmd(props.rangeStart) || parseYmd(props.rangeEnd)
  if (parsed) {
    viewYear.value = parsed.year
    viewMonth.value = parsed.month
  } else {
    const now = new Date()
    viewYear.value = now.getFullYear()
    viewMonth.value = now.getMonth()
  }
}

function toggleOpen(): void {
  if (open.value) {
    close()
  } else {
    syncViewToValue()
    open.value = true
    void nextTick(() => {
      updatePosition()
      attachListeners()
    })
  }
}

function close(): void {
  if (!open.value) return
  open.value = false
  detachListeners()
}

function selectDate(dateStr: string): void {
  emit('update:modelValue', dateStr)
  emit('change', dateStr)
  close()
}

function selectToday(): void {
  selectDate(todayStr.value)
}

function clearDate(): void {
  emit('update:modelValue', '')
  emit('change', '')
  close()
}

function stepMonth(delta: number): void {
  const dt = new Date(viewYear.value, viewMonth.value + delta, 1)
  viewYear.value = dt.getFullYear()
  viewMonth.value = dt.getMonth()
}

function stepYear(delta: number): void {
  viewYear.value += delta
}

function onOutsideMouseDown(e: MouseEvent): void {
  const target = e.target as Node | null
  if (!target) return
  if (triggerRef.value?.contains(target)) return
  if (popoverRef.value?.contains(target)) return
  close()
}

function onKeyDown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.stopPropagation()
    close()
  }
}

function onReposition(): void {
  if (open.value) updatePosition()
}

let listenersAttached = false
function attachListeners(): void {
  if (listenersAttached) return
  listenersAttached = true
  window.addEventListener('mousedown', onOutsideMouseDown, true)
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('scroll', onReposition, true)
  window.addEventListener('resize', onReposition)
}

function detachListeners(): void {
  if (!listenersAttached) return
  listenersAttached = false
  window.removeEventListener('mousedown', onOutsideMouseDown, true)
  window.removeEventListener('keydown', onKeyDown, true)
  window.removeEventListener('scroll', onReposition, true)
  window.removeEventListener('resize', onReposition)
}

watch(
  () => props.modelValue,
  () => {
    if (open.value) syncViewToValue()
  },
)

onBeforeUnmount(() => {
  detachListeners()
})
</script>

<template>
  <span class="di-wrap">
    <button
      ref="triggerRef"
      type="button"
      class="field-input compact di-trigger"
      :class="{ 'di-open': open }"
      :aria-label="ariaLabel"
      :aria-expanded="open"
      aria-haspopup="dialog"
      @click="toggleOpen"
    >
      <span class="di-text" :class="{ 'di-placeholder': !displayValue }">
        {{ displayValue || placeholder }}
      </span>
      <span class="di-actions">
        <span
          v-if="clearable && !required && displayValue"
          role="button"
          tabindex="-1"
          class="di-clear"
          title="清空日期"
          @click.stop="clearDate"
        >×</span>
        <svg class="di-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
          <rect x="2" y="3" width="12" height="11" rx="2" />
          <path d="M5 1.5V4M11 1.5V4M2 6.5H14" stroke-linecap="round" />
        </svg>
      </span>
    </button>

    <input
      v-if="required"
      type="text"
      class="di-hidden-input"
      tabindex="-1"
      :value="displayValue"
      required
      aria-hidden="true"
    />

    <Teleport to="body">
      <div
        v-if="open"
        ref="popoverRef"
        class="di-popover"
        :style="popoverStyle"
        role="dialog"
        :aria-label="ariaLabel"
        @mousedown.stop
      >
        <div class="di-header">
          <button type="button" class="di-nav-btn" title="上一年" @click="stepYear(-1)">«</button>
          <button type="button" class="di-nav-btn" title="上一月" @click="stepMonth(-1)">‹</button>
          <div class="di-ym">
            <select v-model.number="viewYear" class="di-select" aria-label="年份">
              <option v-for="y in yearOptions" :key="y" :value="y">{{ y }}年</option>
            </select>
            <select v-model.number="viewMonth" class="di-select" aria-label="月份">
              <option v-for="m in 12" :key="m" :value="m - 1">{{ m }}月</option>
            </select>
          </div>
          <button type="button" class="di-nav-btn" title="下一月" @click="stepMonth(1)">›</button>
          <button type="button" class="di-nav-btn" title="下一年" @click="stepYear(1)">»</button>
        </div>

        <div class="di-weekdays">
          <span v-for="w in WEEKDAYS" :key="w" class="di-weekday">{{ w }}</span>
        </div>

        <div class="di-grid">
          <button
            v-for="cell in calendarDays"
            :key="cell.dateStr"
            type="button"
            class="di-day"
            :class="{
              'is-outside': !cell.inMonth,
              'is-today': cell.isToday,
              'is-selected': cell.isSelected,
              'is-range-start': cell.isRangeStart,
              'is-range-end': cell.isRangeEnd,
              'is-in-range': cell.inRange,
            }"
            @click="selectDate(cell.dateStr)"
          >
            {{ cell.day }}
          </button>
        </div>

        <div class="di-footer">
          <button type="button" class="di-foot-btn" @click="selectToday">今天</button>
          <button v-if="clearable && !required" type="button" class="di-foot-btn muted" @click="clearDate">清空</button>
        </div>
      </div>
    </Teleport>
  </span>
</template>

<style scoped>
.di-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.di-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 132px;
  height: 30px;
  padding: 0 8px;
  font-size: 12px;
  cursor: pointer;
  text-align: left;
  background: var(--bg-card);
  user-select: none;
}

.di-trigger:hover {
  border-color: var(--border-strong);
}

.di-trigger.di-open {
  border-color: var(--brand-primary);
  box-shadow: 0 0 0 3px var(--brand-soft);
}

.di-text {
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
  white-space: nowrap;
}

.di-placeholder {
  color: var(--text-muted);
}

.di-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.di-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  font-size: 12px;
  line-height: 1;
  color: var(--text-muted);
  cursor: pointer;
}

.di-clear:hover {
  background: var(--bg-subtle);
  color: var(--text-primary);
}

.di-icon {
  width: 14px;
  height: 14px;
  color: var(--text-secondary);
  flex-shrink: 0;
}

.di-hidden-input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.di-popover {
  background: var(--bg-card);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-md);
  padding: 10px;
  user-select: none;
}

.di-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 2px;
  margin-bottom: 8px;
}

.di-nav-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: 14px;
  cursor: pointer;
  flex-shrink: 0;
}

.di-nav-btn:hover {
  background: var(--bg-subtle);
  color: var(--text-primary);
}

.di-ym {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.di-select {
  height: 24px;
  padding: 0 4px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  outline: none;
}

.di-select:hover,
.di-select:focus {
  background: var(--bg-subtle);
  border-color: var(--border-default);
}

.di-weekdays {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  margin-bottom: 4px;
}

.di-weekday {
  text-align: center;
  font-size: 11px;
  font-weight: 500;
  color: var(--text-muted);
  height: 24px;
  line-height: 24px;
}

.di-grid {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  row-gap: 2px;
}

.di-day {
  position: relative;
  height: 30px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background var(--motion-fast) var(--ease-standard), color var(--motion-fast) var(--ease-standard);
}

.di-day:hover {
  background: var(--bg-subtle);
}

.di-day.is-outside {
  color: var(--text-muted);
}

.di-day.is-in-range {
  background: var(--brand-soft);
  border-radius: 0;
  color: var(--brand-text);
}

.di-day.is-today:not(.is-selected) {
  border-color: var(--brand-border);
  font-weight: 600;
  color: var(--brand-text);
}

.di-day.is-selected,
.di-day.is-range-start,
.di-day.is-range-end {
  background: var(--brand-primary);
  color: var(--text-inverse);
  font-weight: 600;
}

.di-day.is-selected:hover,
.di-day.is-range-start:hover,
.di-day.is-range-end:hover {
  background: var(--brand-hover);
}

.di-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.di-foot-btn {
  border: 0;
  background: transparent;
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  color: var(--brand-primary);
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.di-foot-btn:hover {
  background: var(--brand-soft);
}

.di-foot-btn.muted {
  color: var(--text-secondary);
}

.di-foot-btn.muted:hover {
  background: var(--bg-subtle);
  color: var(--text-primary);
}
</style>
