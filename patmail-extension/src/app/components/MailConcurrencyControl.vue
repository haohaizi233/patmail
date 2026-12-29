<script setup lang="ts">
import { useMailConcurrency } from '../../settings/use-mail-concurrency'

defineProps<{
  disabled?: boolean
}>()

const OPTIONS = [1, 2, 3, 4] as const
const { concurrency, ready, setConcurrency } = useMailConcurrency()
</script>

<template>
  <div
    class="mail-concurrency-pill"
    role="group"
    aria-label="发文并发数"
    v-hint="'批量提交到 EASY 时的并发封数（1–4），PCT 提醒与文件管理发文共用。'"
  >
    <span class="mail-concurrency-label">发文并发</span>
    <div class="mail-concurrency-segments">
      <button
        v-for="count in OPTIONS"
        :key="count"
        type="button"
        class="mail-concurrency-btn"
        :class="{ active: concurrency === count }"
        :aria-pressed="concurrency === count"
        :disabled="disabled || !ready"
        @click="setConcurrency(count)"
      >
        {{ count }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.mail-concurrency-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 3px 4px 3px 10px;
  border: 1px solid #f1d7e5;
  border-radius: 999px;
  background: #fff9fc;
  box-shadow: 0 1px 4px rgba(225, 77, 135, 0.08);
  flex: none;
}

.mail-concurrency-label {
  font-size: 12px;
  font-weight: 600;
  color: #8c5a74;
  line-height: 1;
  white-space: nowrap;
}

.mail-concurrency-segments {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 999px;
  background: #f9eaf2;
}

.mail-concurrency-btn {
  min-width: 24px;
  height: 22px;
  padding: 0 7px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: #7c4c65;
  font: inherit;
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  transition: background 0.16s ease, color 0.16s ease, box-shadow 0.16s ease;
}

.mail-concurrency-btn:hover:not(:disabled):not(.active) {
  background: rgba(255, 255, 255, 0.72);
  color: #b73b71;
}

.mail-concurrency-btn.active {
  background: linear-gradient(135deg, #f36ca2 0%, #e14d87 100%);
  color: #fff;
  box-shadow: 0 2px 6px rgba(225, 77, 135, 0.28);
}

.mail-concurrency-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>
