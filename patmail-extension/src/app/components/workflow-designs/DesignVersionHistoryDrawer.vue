<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, watch } from 'vue'
import ThemeSelect from '../../../shell/components/ThemeSelect.vue'
import type { DesignHead } from '../../../workflow/designs/contracts'
import type { DesignDiffLocateTarget, DesignDiffResult } from '../../../workflow/designs/diff'
import type { DesignVersionSummary } from '../../../workflow/designs/repository'
import type { RestorePreviewState } from '../../composables/usePersonalDesigns'

const props = defineProps<{
  open: boolean
  head: DesignHead | null
  versions: readonly DesignVersionSummary[]
  total: number
  page?: number
  hasMore?: boolean
  loading: boolean
  error: string
  compareFrom: number | null
  compareTo: number | null
  diff: DesignDiffResult | null
  compareLoading: boolean
  compareError: string
  restorePreview: RestorePreviewState
}>()

const emit = defineEmits<{
  close: []
  compare: [fromVersion: number, toVersion: number]
  'change-page': [page: number]
  'prepare-restore': [version: number]
  'confirm-restore': []
  'cancel-restore': []
  'update:restoreConfirmed': [value: boolean]
  locate: [target: DesignDiffLocateTarget]
}>()

const versionOptions = computed(() =>
  props.versions
    .filter(v => v.health.status === 'ok' && v.version > 0)
    .map(v => ({
      value: String(v.version),
      label: `v${v.version}${v.version === props.head?.headVersion ? '（当前）' : ''}`,
    })),
)

const intentLabel = (v: DesignVersionSummary): string => {
  if (v.intent === 'create') return '新建'
  if (v.intent === 'restore') return `从 v${v.restoredFromVersion ?? '?'} 恢复`
  return '编辑'
}

function formatTime(iso: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('zh-CN', { hour12: false })
}

function onSelectFrom(val: string | number): void {
  const from = Number(val)
  const to = props.compareTo ?? from
  if (from > 0 && to > 0) emit('compare', from, to)
}

function onSelectTo(val: string | number): void {
  const to = Number(val)
  const from = props.compareFrom ?? to
  if (from > 0 && to > 0) emit('compare', from, to)
}

function onKeyDown(ev: KeyboardEvent): void {
  if (!props.open) return
  if (ev.key === 'Escape') {
    ev.preventDefault()
    if (props.restorePreview.open && !props.restorePreview.submitting) {
      emit('cancel-restore')
    } else {
      emit('close')
    }
  }
}

let previouslyFocusedEl: HTMLElement | null = null

watch(
  () => props.open,
  open => {
    if (open) {
      previouslyFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
    } else if (previouslyFocusedEl) {
      const target = previouslyFocusedEl
      previouslyFocusedEl = null
      void nextTick(() => {
        if (target.isConnected) target.focus()
      })
    }
  },
)

onMounted(() => window.addEventListener('keydown', onKeyDown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeyDown))
</script>

<template>
  <div
    v-if="open"
    class="wfd-drawer-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label="设计版本历史与比较"
    data-testid="design-history-drawer"
  >
    <div class="card wfd-drawer-card">
      <header class="wfd-drawer-head">
        <div>
          <h3>{{ head?.title ?? '版本历史' }}</h3>
          <span class="hint">共 {{ total }} 个版本 · 仅设计 · 不可直接运行</span>
        </div>
        <button type="button" class="ghost" data-testid="design-history-close" @click="emit('close')">关闭</button>
      </header>

      <p v-if="error" class="workflow-alarm" role="alert">{{ error }}</p>
      <div v-if="loading" class="hint">正在读取版本历史…</div>

      <template v-else>
        <section class="wfd-compare-box" data-testid="design-compare-section">
          <div class="wfd-compare-controls">
            <label class="workflow-inline-select">
              <span>基准版本</span>
              <ThemeSelect
                :model-value="compareFrom !== null ? String(compareFrom) : ''"
                :options="versionOptions"
                aria-label="基准版本"
                @update:model-value="onSelectFrom"
              />
            </label>
            <span aria-hidden="true">→</span>
            <label class="workflow-inline-select">
              <span>对比版本</span>
              <ThemeSelect
                :model-value="compareTo !== null ? String(compareTo) : ''"
                :options="versionOptions"
                aria-label="对比版本"
                @update:model-value="onSelectTo"
              />
            </label>
          </div>
          <p v-if="compareLoading" class="hint">正在比较版本差异…</p>
          <p v-else-if="compareError" class="workflow-alarm" role="alert">{{ compareError }}</p>
          <div v-else-if="diff" class="wfd-diff-result" data-testid="design-diff-result">
            <p class="hint" v-if="!diff.hasSemanticChanges">
              {{ diff.fromLabel }} 与 {{ diff.toLabel }} 的规范化业务结构完全一致，无语义变化。
            </p>
            <ul v-else class="wfd-diff-list">
              <li v-for="item in diff.items" :key="item.id">
                <span>{{ item.summaryZh }}</span>
                <button
                  v-if="item.locateTarget?.stepId"
                  type="button"
                  class="flow-text"
                  data-testid="design-diff-locate"
                  @click="emit('locate', item.locateTarget)"
                >定位</button>
              </li>
            </ul>
          </div>
        </section>

        <section
          v-if="restorePreview.open"
          class="card wfd-restore-preview"
          role="alertdialog"
          aria-label="恢复版本预览"
          data-testid="design-restore-preview"
        >
          <h4>
            将把 v{{ restorePreview.targetVersion }} 的内容恢复为 v{{ restorePreview.currentHeadVersion + 1 }}，v{{ restorePreview.currentHeadVersion }} 会保留
          </h4>
          <p class="hint">恢复操作只会追加新版本（不会改写或删除历史版本），当前仍是仅设计态。</p>
          <ul v-if="restorePreview.diff && restorePreview.diff.items.length > 0" class="wfd-diff-list">
            <li v-for="item in restorePreview.diff.items" :key="item.id">{{ item.summaryZh }}</li>
          </ul>
          <label class="wfd-confirm-check">
            <input
              type="checkbox"
              data-testid="design-restore-confirm-checkbox"
              :checked="restorePreview.humanConfirmed"
              :disabled="!restorePreview.validation?.canSave || restorePreview.submitting"
              @change="emit('update:restoreConfirmed', ($event.target as HTMLInputElement).checked)"
            />
            <span>确认将 v{{ restorePreview.targetVersion }} 恢复为新版本 v{{ restorePreview.currentHeadVersion + 1 }}</span>
          </label>
          <p v-if="restorePreview.error" class="workflow-alarm" role="alert">{{ restorePreview.error }}</p>
          <div class="flow-actions">
            <button type="button" class="ghost" :disabled="restorePreview.submitting" @click="emit('cancel-restore')">取消</button>
            <button
              type="button"
              class="workflow-button workflow-button-primary"
              :disabled="!restorePreview.humanConfirmed || !restorePreview.validation?.canSave || restorePreview.submitting"
              data-testid="design-restore-confirm-btn"
              @click="emit('confirm-restore')"
            >{{ restorePreview.submitting ? '正在恢复…' : `确认恢复为 v${restorePreview.currentHeadVersion + 1}` }}</button>
          </div>
        </section>

        <ul class="wfd-version-list" data-testid="design-version-list">
          <li
            v-for="ver in versions"
            :key="ver.version"
            class="wfd-version-row"
            :data-testid="`design-version-row-v${ver.version}`"
          >
            <div>
              <strong>v{{ ver.version }}</strong>
              <span class="wfd-intent-tag">{{ intentLabel(ver) }}</span>
              <span v-if="ver.version === head?.headVersion" class="wfd-current-tag">当前版本</span>
              <div class="hint">{{ ver.title }} · {{ ver.stepCount }} 步 · {{ formatTime(ver.createdAt) }}</div>
              <div v-if="ver.health.status !== 'ok'" class="workflow-alarm">{{ ver.health.reason }}</div>
            </div>
            <div class="flow-actions">
              <button
                v-if="ver.health.status === 'ok' && ver.version !== head?.headVersion && head?.lifecycle === 'active'"
                type="button"
                class="workflow-button"
                :data-testid="`design-restore-btn-v${ver.version}`"
                @click="emit('prepare-restore', ver.version)"
              >恢复此版本</button>
            </div>
          </li>
        </ul>
        <div v-if="(page ?? 1) > 1 || hasMore" class="workflow-actions wfd-history-pagination" data-testid="design-history-pagination">
          <button
            type="button"
            class="workflow-button"
            :disabled="(page ?? 1) <= 1 || loading"
            data-testid="design-history-prev-page"
            @click="emit('change-page', (page ?? 1) - 1)"
          >上一页</button>
          <span class="workflow-count-pill">第 {{ page ?? 1 }} 页</span>
          <button
            type="button"
            class="workflow-button"
            :disabled="!hasMore || loading"
            data-testid="design-history-next-page"
            @click="emit('change-page', (page ?? 1) + 1)"
          >下一页</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.wfd-drawer-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  justify-content: flex-end;
  z-index: 1180;
}
.wfd-drawer-card {
  width: min(560px, 100%);
  height: 100%;
  overflow-y: auto;
  border-radius: 0;
  padding: 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.wfd-drawer-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
.wfd-drawer-head h3 {
  margin: 0;
  font-size: 16px;
}
.wfd-compare-box {
  border: 1px solid var(--border-subtle, rgba(15, 23, 42, 0.12));
  border-radius: 8px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.wfd-compare-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.wfd-diff-list {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.wfd-restore-preview {
  border-color: #d97706;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wfd-restore-preview h4 {
  margin: 0;
  font-size: 14px;
}
.wfd-version-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wfd-version-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle, rgba(15, 23, 42, 0.12));
  font-size: 12px;
}
.wfd-intent-tag,
.wfd-current-tag {
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  background: rgba(15, 23, 42, 0.08);
}
.wfd-current-tag {
  background: rgba(37, 99, 235, 0.14);
  color: #1d4ed8;
}
.wfd-confirm-check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.wfd-history-pagination {
  justify-content: flex-end;
  padding-top: 8px;
}
</style>
