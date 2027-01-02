<script setup lang="ts">
import { computed } from 'vue'
import type { DesignHead, DesignLifecycle } from '../../../workflow/designs/contracts'
import type { DesignHeadListItem } from '../../../workflow/designs/repository'
import type { DesignReleaseCardSummary } from '../../workflow-releases/release-service'
import DesignReleaseStatus from './DesignReleaseStatus.vue'

const props = defineProps<{
  authenticated: boolean
  items: readonly DesignHeadListItem[]
  total: number
  trialsEnabled?: boolean
  releasesEnabled?: boolean
  releaseSummaryByDesignId?: Readonly<Record<string, DesignReleaseCardSummary>>
  page: number
  hasMore: boolean
  lifecycle: DesignLifecycle
  search: string
  loading: boolean
  error: string
}>()

const emit = defineEmits<{
  'update:lifecycle': [value: DesignLifecycle]
  'update:search': [value: string]
  'change-page': [page: number]
  trial: [head: DesignHead]
  'release-review': [head: DesignHead]
  'release-history': [head: DesignHead]
  refresh: []
  edit: [head: DesignHead]
  history: [head: DesignHead]
  locate: [head: DesignHead]
  archive: [head: DesignHead]
  unarchive: [head: DesignHead]
  explore: []
}>()

const compatLabelMap: Record<DesignHead['compatibilityStatus'], string> = {
  compatible: '兼容',
  needs_review: '需重新审阅',
  view_only: '仅查看',
}

function formatTime(iso: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', { hour12: false })
}

const emptyText = computed(() => {
  if (props.search.trim()) return '未找到匹配的个人设计。'
  if (props.lifecycle === 'archived') return '当前账号下没有已归档的设计。'
  return '还没有保存的个人设计。可前往知识海洋组合能力并点击「保存为设计」。'
})
</script>

<template>
  <section class="workflow-group wfd-panel" aria-label="我的设计" data-testid="personal-designs-panel">
    <div class="workflow-section-heading">
      <h2>我的设计</h2>
      <span class="workflow-count-pill">{{ total }} 项</span>
      <span class="workflow-hint-line">仅当前知易通账号 · 仅设计 · 暂不可运行</span>
    </div>

    <div v-if="!authenticated" class="workflow-panel" role="status" data-testid="personal-designs-unauthenticated">
      <p>请先登录有效的知易通账号，再查看或管理属于您的个人设计。</p>
    </div>

    <template v-else>
      <div class="workflow-actions wfd-toolbar">
        <div class="wfd-lifecycle-tabs" role="group" aria-label="设计状态筛选">
          <button
            type="button"
            class="workflow-button"
            :aria-pressed="lifecycle === 'active'"
            data-testid="designs-filter-active"
            @click="emit('update:lifecycle', 'active')"
          >活跃设计</button>
          <button
            type="button"
            class="workflow-button"
            :aria-pressed="lifecycle === 'archived'"
            data-testid="designs-filter-archived"
            @click="emit('update:lifecycle', 'archived')"
          >已归档</button>
        </div>
        <input
          type="search"
          class="wfd-search-input"
          aria-label="搜索个人设计"
          placeholder="搜索设计名称或说明…"
          :value="search"
          data-testid="designs-search-input"
          @input="emit('update:search', ($event.target as HTMLInputElement).value)"
        />
        <button type="button" class="workflow-button" :disabled="loading" @click="emit('refresh')">刷新</button>
      </div>

      <p v-if="error" class="workflow-alarm" role="alert" data-testid="personal-designs-error">{{ error }}</p>

      <div v-if="loading && items.length === 0" class="workflow-panel" role="status">正在读取个人设计…</div>

      <div v-else-if="items.length === 0" class="workflow-panel" role="status" data-testid="personal-designs-empty">
        <p>{{ emptyText }}</p>
        <button
          v-if="lifecycle === 'active' && !search.trim()"
          type="button"
          class="workflow-button workflow-button-primary"
          @click="emit('explore')"
        >前往知识海洋</button>
      </div>

      <div v-else class="wfd-card-grid">
        <article
          v-for="item in items"
          :key="item.designId"
          class="card wfd-card"
          :data-testid="`design-card-${item.designId}`"
        >
          <template v-if="item.head && item.health.status === 'ok'">
            <header class="wfd-card-head">
              <strong class="wfd-card-title" :title="item.head.title">{{ item.head.title }}</strong>
              <span class="wfd-badge" data-testid="design-card-badge">仅设计 · v{{ item.head.headVersion }}</span>
            </header>
            <p v-if="item.head.description" class="wfd-card-desc">{{ item.head.description }}</p>
            <div class="wfd-card-meta">
              <span>{{ item.head.stepCount }} 步</span>
              <span>{{ item.head.inputCount }} 输入</span>
              <span class="wfd-compat-tag" :data-compat="item.head.compatibilityStatus">
                {{ compatLabelMap[item.head.compatibilityStatus] }}
              </span>
              <span>{{ formatTime(item.head.updatedAt) }}</span>
              <DesignReleaseStatus
                v-if="props.releasesEnabled"
                :effective-state="props.releaseSummaryByDesignId?.[item.designId]?.effectiveState ?? 'none'"
                :label="props.releaseSummaryByDesignId?.[item.designId]?.displayLabel"
                :candidate-version="props.releaseSummaryByDesignId?.[item.designId]?.candidateVersion"
              />
            </div>
            <div class="wfd-card-actions">
              <button
                type="button"
                class="workflow-button workflow-button-primary"
                data-testid="design-card-edit"
                @click="emit('edit', item.head)"
              >{{ item.head.lifecycle === 'archived' ? '查看设计' : '继续编辑' }}</button>
              <button
                v-if="props.trialsEnabled"
                type="button"
                class="workflow-button"
                data-testid="design-card-trial-btn"
                :disabled="!props.authenticated || props.loading || !item.head || item.head.lifecycle === 'archived' || item.head.compatibilityStatus !== 'compatible'"
                :title="!props.authenticated ? '请先登录知易通账号' : props.loading ? '正在刷新设计列表' : !item.head ? '当前设计记录异常' : item.head.lifecycle === 'archived' ? '已归档设计不可试运行' : item.head.compatibilityStatus !== 'compatible' ? '当前版本与能力目录不兼容' : '在本地隔离沙箱中使用合成数据试运行'"
                @click="item.head && emit('trial', item.head)"
              >试运行</button>
              <button
                v-if="props.releasesEnabled"
                type="button"
                class="workflow-button"
                data-testid="design-card-release-btn"
                :disabled="!props.authenticated || props.loading || !item.head || item.head.lifecycle === 'archived' || item.head.compatibilityStatus !== 'compatible'"
                @click="item.head && emit('release-review', item.head)"
              >发布审核</button>
              <button
                v-if="props.releasesEnabled"
                type="button"
                class="workflow-button"
                data-testid="design-card-release-history-btn"
                @click="item.head && emit('release-history', item.head)"
              >候选历史</button>
              <button
                type="button"
                class="workflow-button"
                data-testid="design-card-history"
                @click="emit('history', item.head)"
              >版本历史</button>
              <button
                type="button"
                class="workflow-button"
                data-testid="design-card-locate"
                @click="emit('locate', item.head)"
              >回到图谱</button>
              <button
                v-if="item.head.lifecycle === 'active'"
                type="button"
                class="workflow-button"
                data-testid="design-card-archive"
                @click="emit('archive', item.head)"
              >归档</button>
              <button
                v-else
                type="button"
                class="workflow-button"
                data-testid="design-card-unarchive"
                @click="emit('unarchive', item.head)"
              >取消归档</button>
            </div>
          </template>
          <template v-else>
            <header class="wfd-card-head">
              <strong class="wfd-card-title">记录暂不可用</strong>
              <span class="wfd-badge wfd-badge-warn">
                {{ item.health.status === 'unsupported_schema' ? '新版本格式' : '数据异常' }}
              </span>
            </header>
            <p class="wfd-card-desc">{{ item.health.status === 'ok' ? '' : item.health.reason }}</p>
            <p class="hint">已保护原记录，不会自动删除或覆盖。</p>
          </template>
        </article>
      </div>

      <div v-if="page > 1 || hasMore" class="workflow-actions wfd-pagination">
        <button
          type="button"
          class="workflow-button"
          :disabled="page <= 1 || loading"
          @click="emit('change-page', page - 1)"
        >上一页</button>
        <span class="workflow-count-pill">第 {{ page }} 页</span>
        <button
          type="button"
          class="workflow-button"
          :disabled="!hasMore || loading"
          @click="emit('change-page', page + 1)"
        >下一页</button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.wfd-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-bottom: 12px;
}
.wfd-lifecycle-tabs {
  display: flex;
  gap: 6px;
}
.wfd-search-input {
  flex: 1;
  min-width: 200px;
}
.wfd-card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 12px;
}
.wfd-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px;
}
.wfd-card-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}
.wfd-card-title {
  font-size: 14px;
  word-break: break-word;
}
.wfd-badge {
  flex-shrink: 0;
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(37, 99, 235, 0.12);
  color: #1d4ed8;
  font-weight: 600;
}
.wfd-badge-warn {
  background: rgba(217, 119, 6, 0.14);
  color: #b45309;
}
.wfd-card-desc {
  margin: 0;
  font-size: 12px;
  opacity: 0.85;
  word-break: break-word;
}
.wfd-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 11px;
  opacity: 0.8;
}
.wfd-card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: auto;
}
.wfd-pagination {
  margin-top: 12px;
  justify-content: flex-end;
}
</style>
