<script setup lang="ts">
import { useConfirm } from '../../composables/useConfirm'
import BaseModal from './BaseModal.vue'

const { state, resolveConfirm, cancelConfirm } = useConfirm()
</script>

<template>
  <BaseModal
    :open="state.open"
    :title="state.title"
    max-width="460px"
    test-id="confirm-dialog"
    @close="cancelConfirm"
  >
    <p class="confirm-msg">{{ state.message }}</p>
    <ul v-if="state.details && state.details.length" class="confirm-details">
      <li v-for="(d, idx) in state.details" :key="idx">{{ d }}</li>
    </ul>
    <template #footer>
      <button type="button" class="btn sm ghost" @click="cancelConfirm">
        {{ state.cancelText }}
      </button>
      <button
        type="button"
        class="btn sm"
        :class="state.variant === 'danger' ? 'danger' : 'primary'"
        data-testid="confirm-dialog-ok"
        @click="resolveConfirm"
      >
        {{ state.confirmText }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.confirm-msg {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-primary);
}

.confirm-details {
  margin: 0;
  padding: 10px 14px 10px 28px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
  font-size: 12px;
  color: var(--text-secondary);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
</style>
