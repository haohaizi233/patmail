<script setup lang="ts">
import { useRouter } from 'vue-router'

defineProps<{
  parentPath?: string
  parentTitle?: string
  currentTitle: string
}>()

const router = useRouter()
</script>

<template>
  <nav v-if="parentPath && parentTitle" class="breadcrumbs" aria-label="面包屑导航">
    <button type="button" class="bc-link" @click="router.push(parentPath)">
      {{ parentTitle }}
    </button>
    <span class="bc-sep" aria-hidden="true">/</span>
    <span class="bc-current">{{ currentTitle }}</span>
  </nav>
</template>

<style scoped>
.breadcrumbs {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-muted);
  margin-bottom: 2px;
}

.bc-link {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  cursor: pointer;
}

.bc-link:hover {
  color: var(--brand-primary);
  text-decoration: underline;
}

.bc-sep {
  color: var(--border-strong);
}

.bc-current {
  color: var(--text-primary);
  font-weight: 500;
}
</style>
