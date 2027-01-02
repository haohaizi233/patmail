<script setup lang="ts">
import { ref } from 'vue'
import type { ConflictState } from '../../composables/usePersonalDesigns'

defineProps<{
  conflict: ConflictState
}>()

const emit = defineEmits<{
  'load-latest': []
  'save-as-new': []
  dismiss: []
}>()

const showDiff = ref(true)
const confirmDiscard = ref(false)
</script>

<template>
  <section
    class="card wfd-conflict-banner"
    role="alert"
    data-testid="design-conflict-banner"
  >
    <div class="wfd-conflict-head">
      <strong>保存冲突：{{ conflict.message }}</strong>
      <span class="hint">本地未提交修改仍保留在内存中，未覆盖他人版本。</span>
    </div>

    <div class="flow-actions">
      <button type="button" class="ghost" @click="showDiff = !showDiff">
        {{ showDiff ? '收起差异' : '查看差异' }}
      </button>
      <button
        type="button"
        class="workflow-button"
        data-testid="design-conflict-load-latest"
        @click="confirmDiscard = true"
      >加载最新版</button>
      <button
        type="button"
        class="workflow-button workflow-button-primary"
        data-testid="design-conflict-save-as-new"
        @click="emit('save-as-new')"
      >另存为新设计</button>
      <button type="button" class="ghost" @click="emit('dismiss')">暂不处理</button>
    </div>

    <ul v-if="showDiff && conflict.diff && conflict.diff.items.length > 0" class="wfd-conflict-diff">
      <li v-for="item in conflict.diff.items" :key="item.id">{{ item.summaryZh }}</li>
    </ul>

    <div v-if="confirmDiscard" class="wfd-discard-confirm" data-testid="design-conflict-discard-confirm">
      <span>放弃本地未提交改动并加载最新版 v{{ conflict.currentHead.headVersion }}？</span>
      <button type="button" class="ghost" @click="confirmDiscard = false">继续保留本地</button>
      <button
        type="button"
        class="workflow-button workflow-button-primary"
        data-testid="design-conflict-confirm-discard"
        @click="confirmDiscard = false; emit('load-latest')"
      >确认放弃并加载</button>
    </div>
  </section>
</template>

<style scoped>
.wfd-conflict-banner {
  border-color: #dc2626;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 12px;
}
.wfd-conflict-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 13px;
}
.wfd-conflict-diff {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
}
.wfd-discard-confirm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  padding-top: 6px;
  border-top: 1px solid rgba(220, 38, 38, 0.25);
}
</style>
