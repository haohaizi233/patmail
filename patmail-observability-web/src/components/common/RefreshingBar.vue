<script setup lang="ts">
defineProps<{
  active: boolean
}>()
</script>

<template>
  <Transition name="rbar-fade">
    <div
      v-if="active"
      class="refreshing-bar-overlay"
      role="status"
      aria-label="正在后台更新数据"
    >
      <div class="refreshing-bar-track" />
    </div>
  </Transition>
</template>

<style scoped>
.refreshing-bar-overlay {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  overflow: hidden;
  pointer-events: none;
  z-index: 5;
  background: var(--brand-soft);
}

.refreshing-bar-track {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 36%;
  background: linear-gradient(90deg, transparent, var(--brand-primary), var(--data-blue), transparent);
  animation: rbar-slide 1.05s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes rbar-slide {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(300%); }
}

.rbar-fade-enter-active,
.rbar-fade-leave-active {
  transition: opacity 180ms ease;
}

.rbar-fade-enter-from,
.rbar-fade-leave-to {
  opacity: 0;
}
</style>
