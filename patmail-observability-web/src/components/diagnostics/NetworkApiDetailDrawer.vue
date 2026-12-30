<script setup lang="ts">
import { computed } from 'vue'
import type { NetworkApiEndpointItem } from '../../models/diagnostics'
import { formatDuration } from '../../utils/duration-format'
import { statusCodeClass, transportLabelZh } from '../../utils/network-api-format'
import CopyButton from '../common/CopyButton.vue'
import DetailDrawer from '../common/DetailDrawer.vue'
import StatusBadge from '../common/StatusBadge.vue'

const props = defineProps<{
  endpoint: NetworkApiEndpointItem | null
  wfDisplayName: (id: string) => string
}>()

const emit = defineEmits<{
  close: []
  jumpWorkflow: [workflowId: string]
  jumpTrace: [installationId: string, runId: string]
}>()

const statusBarSegments = computed(() => {
  const ep = props.endpoint
  if (!ep) return []
  const entries = Object.entries(ep.statusCodes).filter(([, cnt]) => Number(cnt) > 0)
  const total = entries.reduce((sum, [, cnt]) => sum + Number(cnt), 0)
  if (total <= 0) return []
  return entries.map(([code, cnt]) => {
    const num = Number(cnt)
    const pct = Math.max((num / total) * 100, 1)
    const cls = statusCodeClass(String(code))
    return { code: String(code), count: num, pct, cls }
  })
})
</script>

<template>
  <DetailDrawer
    :open="Boolean(endpoint)"
    :title="endpoint ? `${endpoint.httpMethod} ${endpoint.apiPath}` : ''"
    @close="emit('close')"
  >
    <div v-if="endpoint" class="na-drawer">
      <div class="na-kv">
        <div><span class="muted">目标域名</span><strong class="mono">{{ endpoint.apiHost }}</strong></div>
        <div><span class="muted">RPC 动作 / Call</span><strong class="mono">{{ endpoint.apiAction || '—' }}</strong></div>
        <div>
          <span class="muted">传输通道</span>
          <span class="badge neutral" :title="endpoint.transport">{{ transportLabelZh(endpoint.transport) }}</span>
        </div>
        <div>
          <span class="muted">调用量 / 失败</span>
          <strong>
            {{ endpoint.totalCount }} /
            <span :class="endpoint.failedCount > 0 ? 'text-error' : ''">{{ endpoint.failedCount }}</span>
          </strong>
        </div>
        <div>
          <span class="muted">P50 / P95 / Max</span>
          <strong class="mono">
            {{ formatDuration(endpoint.p50DurationMs) }} / {{ formatDuration(endpoint.p95DurationMs) }} /
            {{ formatDuration(endpoint.maxDurationMs) }}
          </strong>
        </div>
        <div>
          <span class="muted">最近错误码</span>
          <StatusBadge v-if="endpoint.lastErrorCode" status="failed" :label="endpoint.lastErrorCode" />
          <span v-else class="muted">无</span>
        </div>
      </div>

      <div v-if="statusBarSegments.length" class="na-drawer-sec">
        <h4>状态码分布</h4>
        <div class="na-status-bar" role="img" aria-label="状态码分布条形图">
          <div
            v-for="seg in statusBarSegments"
            :key="seg.code"
            class="na-status-seg"
            :class="`seg-${seg.cls}`"
            :style="{ width: `${seg.pct}%` }"
            :title="`${seg.code}: ${seg.count}`"
          />
        </div>
        <div class="na-status-legend">
          <span
            v-for="seg in statusBarSegments"
            :key="seg.code"
            class="badge mini mono"
            :class="seg.cls"
          >
            {{ seg.code }}: {{ seg.count }}
          </span>
        </div>
      </div>

      <div class="na-drawer-sec">
        <h4>调用工作流分布</h4>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>工作流</th>
                <th class="align-right">调用量</th>
                <th class="align-right">失败量</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="wf in endpoint.workflows"
                :key="wf.workflowId"
                :class="{ 'row-clickable': wf.workflowId !== '__unscoped__' }"
                @click="wf.workflowId !== '__unscoped__' && emit('jumpWorkflow', wf.workflowId)"
              >
                <td>{{ wfDisplayName(wf.workflowId) }}</td>
                <td class="tabular align-right">{{ wf.count }}</td>
                <td class="tabular align-right" :class="wf.errorCount > 0 ? 'text-error' : 'muted'">
                  {{ wf.errorCount }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="na-drawer-actions">
        <button
          v-if="endpoint.sampleRun"
          type="button"
          class="btn primary sm"
          @click="emit('jumpTrace', endpoint.sampleRun.installationId, endpoint.sampleRun.runId)"
        >
          定位最近{{ endpoint.failedCount > 0 ? '失败' : '' }}运行链路
        </button>
        <CopyButton :value="JSON.stringify(endpoint, null, 2)" label="复制脱敏摘要 JSON" />
      </div>
    </div>
  </DetailDrawer>
</template>

<style scoped>
.na-drawer { display: flex; flex-direction: column; gap: 16px; }
.na-kv { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.na-kv > div { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; font-size: 13px; }
.na-kv .muted { font-size: 11px; }
.na-drawer-sec h4 { font-size: 13px; margin: 0 0 8px; color: var(--text-primary); }
.na-status-bar { display: flex; width: 100%; height: 10px; border-radius: 999px; overflow: hidden; background: var(--bg-subtle, #f1f5f9); gap: 1px; }
.na-status-seg { height: 100%; transition: width 0.2s ease; }
.na-status-seg.seg-ok { background: var(--status-success, #16a34a); }
.na-status-seg.seg-warn { background: var(--status-warn, #d97706); }
.na-status-seg.seg-err { background: var(--status-error, #dc2626); }
.na-status-legend { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
.badge.mini { padding: 1px 5px; font-size: 10px; line-height: 1.45; }
.align-right { text-align: right; }
.na-drawer-actions { display: flex; gap: 8px; flex-wrap: wrap; }
</style>
