<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'

const props = defineProps<{ scroller: HTMLElement; controls: string }>()

const THUMB_HIT_TOLERANCE = 1
const TRACK_END_TOLERANCE = 3

const track = ref<HTMLElement | null>(null)
const thumb = ref<HTMLElement | null>(null)
const geometry = shallowRef({ height: 0, width: 0, range: 0 })
const thumbHeight = computed(() => {
  const { height, range } = geometry.value
  return Math.min(height, Math.max(28, height * height / (height + range) || 0))
})
const thumbTravel = computed(() => geometry.value.height - thumbHeight.value)
let observer: ResizeObserver | undefined
let drag: { pointerId: number; grabFraction: number; trackTop: number } | null = null
let pendingDragTop: number | null = null
let scrollFrame = 0

function measure(): void {
  const { clientHeight: height, clientWidth, offsetWidth, scrollHeight } = props.scroller
  const width = offsetWidth - clientWidth
  const range = Math.max(0, scrollHeight - height)
  const previous = geometry.value
  if (height !== previous.height || width !== previous.width || range !== previous.range) {
    geometry.value = { height, width, range }
  }
  if (drag && track.value) drag.trackTop = track.value.getBoundingClientRect().top
  scheduleScrollFrame()
}

function readScrollTop(): number {
  return Math.max(0, Math.min(props.scroller.scrollTop, geometry.value.range))
}

function positionOfThumb(scrollTop: number): number {
  const { range } = geometry.value
  return range > 0 ? (scrollTop / range) * thumbTravel.value : 0
}

function applyPendingDrag(): void {
  if (pendingDragTop === null) return
  props.scroller.scrollTo({ top: pendingDragTop })
  pendingDragTop = null
}

function scheduleScrollFrame(): void {
  if (scrollFrame) return
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0
    applyPendingDrag()
    if (!track.value || !thumb.value) return
    const top = readScrollTop()
    const transform = `translateY(${positionOfThumb(top)}px)`
    if (thumb.value.style.transform !== transform) thumb.value.style.transform = transform
    const accessiblePosition = String(Math.round(top))
    if (track.value.getAttribute('aria-valuenow') !== accessiblePosition) {
      track.value.setAttribute('aria-valuenow', accessiblePosition)
    }
  })
}

onMounted(() => {
  const scroller = props.scroller
  scroller.addEventListener('scroll', scheduleScrollFrame, { passive: true })
  observer = new ResizeObserver(measure)
  observer.observe(scroller)
  for (const child of scroller.children) observer.observe(child)
  measure()
})

onBeforeUnmount(() => {
  props.scroller.removeEventListener('scroll', scheduleScrollFrame)
  observer?.disconnect()
  if (scrollFrame) cancelAnimationFrame(scrollFrame)
})

function startDrag(event: PointerEvent): void {
  if (!event.isPrimary || event.button !== 0 || !thumb.value) return
  measure()
  if (thumbTravel.value <= 0) return
  const track = event.currentTarget as HTMLElement
  // scrollTop can change before the next frame paints the thumb. Hit-test
  // the visible thumb so a quick re-grab still starts a drag.
  const thumbRect = thumb.value.getBoundingClientRect()
  const grabOffset = event.clientY - thumbRect.top
  event.preventDefault()
  track.focus({ preventScroll: true })
  if (grabOffset < -THUMB_HIT_TOLERANCE || grabOffset > thumbRect.height + THUMB_HIT_TOLERANCE) {
    props.scroller.scrollBy({ top: Math.sign(grabOffset) * geometry.value.height })
    return
  }
  track.setPointerCapture(event.pointerId)
  drag = {
    pointerId: event.pointerId,
    grabFraction: Math.max(0, Math.min(1, grabOffset / thumbRect.height)),
    trackTop: track.getBoundingClientRect().top
  }
}

function moveThumb(event: PointerEvent): void {
  if (drag?.pointerId !== event.pointerId || thumbTravel.value <= 0) return
  const offset = event.clientY - drag.trackTop
  const { height, range } = geometry.value
  const fraction = (offset - drag.grabFraction * thumbHeight.value) / thumbTravel.value
  pendingDragTop = offset <= TRACK_END_TOLERANCE ? 0
    : offset >= height - TRACK_END_TOLERANCE ? range : fraction * range
  scheduleScrollFrame()
}

function endDrag(event: PointerEvent): void {
  if (drag?.pointerId !== event.pointerId) return
  drag = null
  applyPendingDrag()
}

function scrollWithKeyboard(event: KeyboardEvent): void {
  const { scroller } = props
  const { height, range } = geometry.value
  const target = {
    ArrowUp: scroller.scrollTop - 40,
    ArrowDown: scroller.scrollTop + 40,
    PageUp: scroller.scrollTop - height,
    PageDown: scroller.scrollTop + height,
    Home: 0,
    End: range
  }[event.key]
  if (typeof target !== 'number') return
  event.preventDefault()
  scroller.scrollTo({ top: target })
}

function scrollWithWheel(event: WheelEvent): void {
  if (event.ctrlKey || event.deltaY === 0) return
  event.preventDefault()
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? geometry.value.height
    : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1
  props.scroller.scrollBy({ top: event.deltaY * unit })
}
</script>

<template>
  <!-- 覆盖原生滑轨的命中区域，滚轮、内容和滚动位置仍由同一个工作区承载。 -->
  <div
    v-if="geometry.range > 0 && geometry.width > 0"
    ref="track"
    class="workspace-scrollbar"
    role="scrollbar"
    tabindex="0"
    aria-label="工作区垂直滚动"
    aria-orientation="vertical"
    :aria-controls="controls"
    :aria-valuemax="geometry.range"
    aria-valuenow="0"
    :style="{ height: geometry.height + 'px', width: geometry.width + 'px' }"
    @pointerdown="startDrag"
    @pointermove="moveThumb"
    @pointerup="endDrag"
    @lostpointercapture="endDrag"
    @keydown="scrollWithKeyboard"
    @wheel="scrollWithWheel"
  >
    <div
      ref="thumb"
      class="workspace-scrollbar-thumb"
      :style="{ height: thumbHeight + 'px' }"
    />
  </div>
</template>

<style scoped>
.workspace-scrollbar {
  position: absolute;
  top: 0;
  right: 0;
  z-index: 3;
  background: var(--cute-scroll-track) var(--cute-scroll-heart) left top / 24px 24px;
  border-radius: 999px;
  touch-action: none;
  user-select: none;
}
.workspace-scrollbar-thumb {
  width: 100%;
  height: 100%;
  border: 3px solid rgba(255, 255, 255, 0.65);
  border-radius: inherit;
  background-image: var(--cute-scroll-candy), var(--cute-scroll-thumb);
  background-position: center;
  background-repeat: no-repeat;
  background-size: 9px 9px, auto;
  background-clip: padding-box;
  pointer-events: none;
  will-change: transform;
}
.workspace-scrollbar:hover .workspace-scrollbar-thumb,
.workspace-scrollbar:focus-visible .workspace-scrollbar-thumb {
  background-image: var(--cute-scroll-candy), var(--cute-scroll-thumb-hover);
}
@media (forced-colors: active) {
  .workspace-scrollbar { background: Canvas; }
  .workspace-scrollbar-thumb { background: CanvasText; forced-color-adjust: none; }
}
</style>
