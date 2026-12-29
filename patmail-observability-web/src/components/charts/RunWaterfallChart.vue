<script setup lang="ts">
import { computed, ref } from 'vue'
import type { SpanRecord, WaterfallNode } from '../../models/diagnostics'
import { buildWaterfallLayout } from '../../utils/waterfall-layout'
import { formatDuration } from '../../utils/duration-format'
import CopyButton from '../common/CopyButton.vue'
import StatusBadge from '../common/StatusBadge.vue'

const props = defineProps<{
  spans: readonly SpanRecord[]
}>()

const onlyErrors = ref(false)
const onlyNetwork = ref(false)
const zoom = ref(1)
const collapsedKeys = ref<Set<string>>(new Set())
const selectedNode = ref<WaterfallNode | null>(null)

const layout = computed(() => buildWaterfallLayout(props.spans))

const visibleNodes = computed(() => {
  const all = layout.value.nodes
  const result: WaterfallNode[] = []
  let skipBelowDepth: number | null = null

  for (const node of all) {
    if (skipBelowDepth !== null) {
      if (node.depth > skipBelowDepth) continue
      skipBelowDepth = null
    }
    if (onlyErrors.value && !node.isError && !node.isRetry && !node.isWalEvent) continue
    if (onlyNetwork.value && !node.isNetworkEvent) continue
    result.push(node)
    if (collapsedKeys.value.has(node.key)) {
      skipBelowDepth = node.depth
    }
  }
  return result
})

const axisTicks = computed(() => {
  const total = layout.value.totalDurationMs
  if (total <= 0) return ['0 ms']
  return [0, 0.25, 0.5, 0.75, 1].map(f => formatDuration(Math.round(total * f)))
})

function toggleCollapse(key: string): void {
  const next = new Set(collapsedKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  collapsedKeys.value = next
}

function focusFirstFailure(): void {
  if (!layout.value.firstFailureKey) return
  const target = layout.value.nodes.find(n => n.key === layout.value.firstFailureKey)
  if (target) selectedNode.value = target
}

function focusSlowest(): void {
  if (!layout.value.slowestKey) return
  const target = layout.value.nodes.find(n => n.key === layout.value.slowestKey)
  if (target) selectedNode.value = target
}

function barColorClass(node: WaterfallNode): string {
  if (node.isError) return 'bar-error'
  if (node.isRetry) return 'bar-retry'
  if (node.isWalEvent) return 'bar-wal'
  if (node.isMissingEnd) return 'bar-pending'
  if (node.isNetworkEvent) return 'bar-net'
  return 'bar-ok'
}
</script>

<template>
  <div class="wf-container" data-testid="run-waterfall">
    <div class="wf-toolbar">
      <div class="wf-flags">
        <span class="badge neutral">
          {{ layout.mode === 'spans' ? '真实 Span 瀑布图' : '事件时间线（无 Span 层级）' }}
        </span>
        <span v-if="layout.hasClockSkew" class="badge warn">检测到时钟漂移（已保护性对齐）</span>
        <span v-if="layout.missingParentCount > 0" class="badge warn">
          缺父节点 {{ layout.missingParentCount }}
        </span>
        <span v-if="layout.missingEndCount > 0" class="badge warn">
          缺结束事件 {{ layout.missingEndCount }}
        </span>
        <span v-if="layout.duplicateEventsDropped > 0" class="badge neutral">
          已去重 {{ layout.duplicateEventsDropped }}
        </span>
      </div>
      <div class="wf-actions">
        <button
          v-if="layout.firstFailureKey"
          type="button"
          class="btn sm danger"
          @click="focusFirstFailure"
        >
          定位首个失败
        </button>
        <button
          v-if="layout.slowestKey"
          type="button"
          class="btn sm"
          @click="focusSlowest"
        >
          定位最慢步骤
        </button>
        <button
          type="button"
          class="btn sm"
          :class="{ primary: onlyNetwork }"
          @click="onlyNetwork = !onlyNetwork"
        >
          {{ onlyNetwork ? '全部事件' : '仅看网络接口' }}
        </button>
        <button
          type="button"
          class="btn sm"
          :class="{ primary: onlyErrors }"
          @click="onlyErrors = !onlyErrors"
        >
          {{ onlyErrors ? '显示全部' : '仅看异常/重试' }}
        </button>
        <select v-model.number="zoom" class="field-select compact" aria-label="时间轴缩放">
          <option :value="1">100%</option>
          <option :value="1.5">150%</option>
          <option :value="2">200%</option>
          <option :value="3">300%</option>
        </select>
      </div>
    </div>

    <div class="wf-scroll">
      <div class="wf-inner" :style="{ minWidth: `${Math.round(760 * zoom)}px` }">
        <div class="wf-header">
          <div class="wf-col-label">步骤 / 层级</div>
          <div class="wf-col-dur">耗时</div>
          <div class="wf-col-axis">
            <span v-for="(tick, idx) in axisTicks" :key="idx" class="tabular">{{ tick }}</span>
          </div>
        </div>

        <div
          v-for="node in visibleNodes"
          :key="node.key"
          class="wf-row"
          :class="{
            selected: selectedNode?.key === node.key,
            'is-error': node.isError,
          }"
          :data-testid="`waterfall-row-${node.eventId}`"
          @click="selectedNode = node"
        >
          <div class="wf-col-label" :style="{ paddingLeft: `${10 + Math.min(node.depth, 6) * 14}px` }">
            <button
              v-if="node.hasChildren"
              type="button"
              class="wf-toggle"
              :aria-label="collapsedKeys.has(node.key) ? '展开子步骤' : '收起子步骤'"
              @click.stop="toggleCollapse(node.key)"
            >
              {{ collapsedKeys.has(node.key) ? '▸' : '▾' }}
            </button>
            <span v-else class="wf-toggle-spacer" />
            <span v-if="node.depth > 6" class="badge neutral mini">L{{ node.depth }}</span>
            <span class="wf-step-name" :title="node.label">{{ node.label }}</span>
            <span v-if="node.isMissingParent" class="badge warn mini">孤立</span>
            <span v-if="node.isRetry" class="badge warn mini">重试</span>
            <span v-if="node.isWalEvent" class="badge info mini">WAL</span>
            <span v-if="node.isMissingEnd" class="badge warn mini">无终态</span>
            <span v-if="node.isClockSkewed" class="badge warn mini">漂移</span>
          </div>

          <div class="wf-col-dur tabular mono">
            <template v-if="node.durationMs !== null">{{ formatDuration(node.durationMs) }}</template>
            <span v-else-if="node.isPointEvent" class="muted">瞬时</span>
            <span v-else class="text-warn">未知</span>
          </div>

          <div class="wf-col-track">
            <div
              v-if="node.isPointEvent"
              class="wf-point"
              :class="barColorClass(node)"
              :style="{ left: `${node.startPct}%` }"
              :title="`${node.eventType} @ +${formatDuration(node.startMs)}`"
            />
            <div
              v-else
              class="wf-bar"
              :class="barColorClass(node)"
              :style="{
                left: `${Math.min(99, Math.max(0, node.startPct))}%`,
                width: `${Math.min(100 - Math.min(99, Math.max(0, node.startPct)), Math.max(node.widthPct, 0.8))}%`,
              }"
              :title="`${node.label}: ${node.durationMs !== null ? formatDuration(node.durationMs) : '未结束'} (+${formatDuration(node.startMs)})`"
            />
          </div>
        </div>

        <div v-if="!visibleNodes.length" class="empty">当前过滤条件下无匹配步骤或事件</div>
      </div>
    </div>

    <div v-if="selectedNode" class="wf-inspector">
      <div class="wf-insp-head">
        <div class="wf-insp-title">
          <strong>{{ selectedNode.label }}</strong>
          <StatusBadge :status="selectedNode.outcomeStatus || (selectedNode.isError ? 'failed' : 'completed')" />
          <span class="mono muted">{{ selectedNode.eventType }}</span>
        </div>
        <div class="wf-actions">
          <CopyButton :value="JSON.stringify(selectedNode.raw, null, 2)" label="复制脱敏诊断 JSON" />
          <button type="button" class="btn sm ghost" @click="selectedNode = null">收起</button>
        </div>
      </div>
      <div class="wf-insp-grid">
        <div><span class="muted">事件时间：</span><span class="mono">{{ selectedNode.occurredAt }}</span></div>
        <div><span class="muted">相对偏移：</span><span class="mono tabular">+{{ formatDuration(selectedNode.startMs) }}</span></div>
        <div>
          <span class="muted">持续耗时：</span>
          <span class="mono tabular">
            {{ selectedNode.durationMs !== null ? formatDuration(selectedNode.durationMs) : (selectedNode.isPointEvent ? '瞬时事件（无时长）' : '缺失结束事件') }}
          </span>
        </div>
        <div><span class="muted">Span ID：</span><span class="mono">{{ selectedNode.spanId || '—' }}</span></div>
        <div><span class="muted">父 Span：</span><span class="mono">{{ selectedNode.parentSpanId || '—' }}</span></div>
        <div><span class="muted">副作用状态：</span><span class="mono">{{ selectedNode.sideEffectState || '—' }}</span></div>
        <div v-if="selectedNode.apiHost">
          <span class="muted">目标域名：</span><span class="mono">{{ selectedNode.apiHost }}</span>
        </div>
        <div v-if="selectedNode.apiPath">
          <span class="muted">接口路径：</span><span class="mono">{{ selectedNode.httpMethod ? `${selectedNode.httpMethod} ` : '' }}{{ selectedNode.apiPath }}</span>
        </div>
        <div v-if="selectedNode.apiAction">
          <span class="muted">动作/Call：</span><span class="mono">{{ selectedNode.apiAction }}</span>
        </div>
        <div v-if="selectedNode.httpStatus !== null">
          <span class="muted">HTTP 状态：</span><span class="badge mini mono" :class="selectedNode.httpStatus >= 400 ? 'err' : 'ok'">{{ selectedNode.httpStatus }}</span>
        </div>
        <div v-if="selectedNode.transport">
          <span class="muted">传输通道：</span><span class="mono">{{ selectedNode.transport }}</span>
        </div>
        <div v-if="selectedNode.errorCode">
          <span class="muted">错误码：</span><span class="badge err mono">{{ selectedNode.errorCode }}</span>
        </div>
        <div v-if="selectedNode.duplicateCount > 0">
          <span class="muted">重复上报：</span><span>{{ selectedNode.duplicateCount }} 次</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.wf-container {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.wf-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.wf-flags,
.wf-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.wf-scroll {
  overflow-x: auto;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background: var(--bg-card);
}

.wf-header,
.wf-row {
  display: grid;
  grid-template-columns: minmax(260px, 34%) 90px minmax(300px, 1fr);
  align-items: center;
  border-bottom: 1px solid var(--border-subtle);
}

.wf-header {
  background: var(--bg-subtle);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  padding: 8px 0;
}

.wf-row {
  min-height: 36px;
  font-size: 12px;
  cursor: pointer;
  transition: background var(--motion-fast) var(--ease-standard);
}

.wf-row:last-child {
  border-bottom: 0;
}

.wf-row:hover {
  background: var(--bg-hover);
}

.wf-row.selected {
  background: var(--brand-soft);
}

.wf-row.is-error .wf-step-name {
  color: var(--status-error-text);
  font-weight: 600;
}

.wf-col-label {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  min-width: 0;
  position: sticky;
  left: 0;
  z-index: 2;
  background: var(--bg-card);
  box-shadow: 1px 0 0 var(--border-subtle);
}

.wf-header .wf-col-label {
  background: var(--bg-subtle);
  z-index: 3;
}

.wf-row:hover .wf-col-label {
  background: var(--bg-hover);
}

.wf-row.selected .wf-col-label {
  background: var(--brand-soft);
}

.wf-step-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wf-toggle {
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  width: 16px;
  padding: 0;
  flex-shrink: 0;
}

.wf-toggle-spacer {
  width: 16px;
  flex-shrink: 0;
}

.wf-col-dur {
  padding: 0 8px;
  text-align: right;
  font-size: 11px;
  color: var(--text-secondary);
}

.wf-col-axis {
  display: flex;
  justify-content: space-between;
  padding: 0 12px;
  font-size: 11px;
  color: var(--text-muted);
}

.wf-col-track {
  position: relative;
  height: 22px;
  margin: 0 12px;
  overflow: hidden;
  background: linear-gradient(90deg, var(--border-subtle) 1px, transparent 1px);
  background-size: 25% 100%;
}

.wf-bar {
  position: absolute;
  top: 5px;
  height: 12px;
  border-radius: 3px;
  min-width: 4px;
}

.wf-point {
  position: absolute;
  top: 6px;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  transform: translateX(-50%) rotate(45deg);
}

.bar-ok { background: var(--data-blue); }
.bar-net { background: var(--data-teal, #0ea5e9); }
.bar-error { background: var(--status-error); }
.bar-retry { background: var(--status-warn); }
.bar-wal { background: var(--data-purple); }
.bar-pending { background: repeating-linear-gradient(45deg, #e79822, #e79822 4px, #f8dda8 4px, #f8dda8 8px); }

.badge.mini {
  padding: 0 5px;
  font-size: 10px;
  line-height: 1.5;
}

.wf-inspector {
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  padding: 14px 16px;
  background: var(--bg-subtle);
}

.wf-insp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}

.wf-insp-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.wf-insp-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 8px 16px;
  font-size: 12px;
}
</style>
