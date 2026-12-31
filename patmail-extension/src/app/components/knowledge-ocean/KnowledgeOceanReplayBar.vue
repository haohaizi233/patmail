<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ReplayRunSummary } from '../../../telemetry/persistence/indexed-db'
import type { ReplayAccessState } from '../../../knowledge-ocean/ocean-runtime-reader'
import type { RuntimeStep, RuntimeTimeline } from '../../../knowledge-ocean/ocean-runtime-timeline.mjs'

const props = defineProps<{
  workflowId: string
  accessState: ReplayAccessState
  accessReason: string
  loading: boolean
  runs: readonly ReplayRunSummary[]
  runsDone: boolean
  runsTruncated: boolean
  selectedRunKey: string
  compareRunKey: string
  timeline: RuntimeTimeline | null
  stepIndex: number
  currentStep: RuntimeStep | null
  playing: boolean
  speed: number
}>()

const emit = defineEmits<{
  'select-run': [runKey: string]
  'select-compare': [runKey: string]
  'load-more-runs': []
  'toggle-play': []
  prev: []
  next: []
  scrub: [index: number]
  'set-speed': [speed: number]
  'jump-failure': []
  exit: []
}>()

const collapsed = ref(false)

const STATUS_LABEL: Record<string, string> = {
  success: '成功',
  partial_success: '部分成功',
  failed: '失败',
  cancelled: '已取消',
  blocked: '已阻塞',
  interrupted: '已中断',
  unknown: '未知',
  incomplete: '记录不完整',
  no_op: '无变更',
}

function runKey(r: ReplayRunSummary): string {
  return `${r.runId}\u0000${r.installationId}`
}

function formatRunOption(r: ReplayRunSummary): string {
  const shortRun = r.runId.length > 14 ? `${r.runId.slice(0, 12)}…` : r.runId
  const shortTerm = r.installationId.slice(0, 8)
  const st = STATUS_LABEL[r.status] ?? r.status
  const ts = r.latestAt ? r.latestAt.replace('T', ' ').slice(0, 19) : ''
  const ver = r.extensionVersion ? `v${r.extensionVersion}` : '无版本'
  return `[${st}] ${shortRun} · 终端:${shortTerm} · ${ver} · ${r.eventCount}事件 · ${ts}`
}

const compareOptions = computed(() => props.runs.filter(r => runKey(r) !== props.selectedRunKey))
const maxStepIndex = computed(() => Math.max(0, (props.timeline?.steps.length ?? 1) - 1))
const hasFailure = computed(() => Boolean(props.timeline && props.timeline.firstFailureStepIndex >= 0))

const stepMappingText = computed(() => {
  const s = props.currentStep
  if (!s) return ''
  if (s.mappingStatus === 'mapped') return '本次已观测'
  if (s.mappingStatus === 'ambiguous') return `候选歧义（${s.unmappedReason || 'ambiguous'}）`
  if (s.unmappedReason === 'skipped_step') return '已跳过（未执行）'
  return `无法映射（${s.unmappedReason || 'no_exact_node_id'}）`
})
</script>

<template>
  <section
    class="ko-replay-bar"
    :class="{ 'is-collapsed': collapsed }"
    data-testid="ko-replay-bar"
    aria-label="运行回放时间轴"
  >
    <div class="ko-replay-header">
      <div class="ko-replay-title-group">
        <strong class="ko-replay-title">运行回放</strong>
        <span class="ko-mono">{{ workflowId }}</span>
        <span v-if="timeline?.missingTerminal" class="ko-badge-cond" data-testid="ko-replay-incomplete-badge">
          记录不完整（缺少终态）
        </span>
        <span v-if="timeline?.truncated || runsTruncated" class="ko-badge-cond" data-testid="ko-replay-truncated-badge">
          事件已截断
        </span>
        <span v-if="timeline?.isCrossDevice" class="ko-badge-ok">
          跨终端 ({{ timeline.terminalIds.length }})
        </span>
      </div>
      <div class="ko-replay-header-actions">
        <button
          type="button"
          class="ko-btn ko-btn-sm"
          data-testid="ko-replay-collapse"
          @click="collapsed = !collapsed"
        >{{ collapsed ? '展开时间轴' : '收起时间轴' }}</button>
        <button
          type="button"
          class="ko-btn ko-btn-sm ko-btn-back"
          data-testid="ko-replay-exit"
          @click="emit('exit')"
        >返回静态探索</button>
      </div>
    </div>

    <div v-show="!collapsed" class="ko-replay-body">
      <!-- Non-authorized / conflict / empty states -->
      <div
        v-if="accessState !== 'authorized'"
        class="ko-error-banner"
        data-testid="ko-replay-auth-error"
        role="alert"
      >
        {{ accessReason || '当前账号未授权或未登录，无法读取本地回放记录。' }}
      </div>
      <div
        v-else-if="!loading && runs.length === 0"
        class="ko-notice-banner"
        data-testid="ko-replay-empty"
      >
        暂无可回放记录（当前工作流在当前账号本机尚无已落库的执行事件）。
      </div>

      <template v-else>
        <div class="ko-replay-row">
          <label class="ko-replay-label">
            <span>运行</span>
            <select
              class="ko-select ko-replay-select"
              data-testid="ko-replay-run-select"
              :value="selectedRunKey"
              @change="emit('select-run', ($event.target as HTMLSelectElement).value)"
            >
              <option v-for="r in runs" :key="runKey(r)" :value="runKey(r)">
                {{ formatRunOption(r) }}
              </option>
            </select>
          </label>
          <button
            v-if="!runsDone"
            type="button"
            class="ko-btn ko-btn-sm"
            data-testid="ko-replay-load-more"
            :disabled="loading"
            @click="emit('load-more-runs')"
          >加载更多</button>
          <label class="ko-replay-label">
            <span>对比</span>
            <select
              class="ko-select ko-replay-select-sm"
              data-testid="ko-replay-compare-select"
              :value="compareRunKey"
              @change="emit('select-compare', ($event.target as HTMLSelectElement).value)"
            >
              <option value="">不对比</option>
              <option v-for="r in compareOptions" :key="runKey(r)" :value="runKey(r)">
                {{ formatRunOption(r) }}
              </option>
            </select>
          </label>
        </div>

        <div class="ko-replay-row">
          <button
            type="button"
            class="ko-btn ko-btn-sm"
            data-testid="ko-replay-prev"
            :disabled="!timeline || stepIndex <= 0"
            @click="emit('prev')"
          >上一步</button>
          <button
            type="button"
            class="ko-btn ko-btn-sm"
            :class="{ 'is-active': playing }"
            data-testid="ko-replay-play"
            :disabled="!timeline || !timeline.playable"
            @click="emit('toggle-play')"
          >{{ playing ? '暂停' : '播放' }}</button>
          <button
            type="button"
            class="ko-btn ko-btn-sm"
            data-testid="ko-replay-next"
            :disabled="!timeline || stepIndex >= maxStepIndex"
            @click="emit('next')"
          >下一步</button>
          <input
            type="range"
            class="ko-replay-scrubber"
            data-testid="ko-replay-scrubber"
            aria-label="回放进度"
            :min="0"
            :max="maxStepIndex"
            :value="stepIndex"
            :disabled="!timeline || !timeline.playable"
            @input="emit('scrub', Number(($event.target as HTMLInputElement).value))"
          />
          <span class="ko-replay-counter" data-testid="ko-replay-counter">
            {{ timeline && timeline.steps.length ? `${stepIndex + 1} / ${timeline.steps.length}` : '0 / 0' }}
          </span>
          <select
            class="ko-select ko-replay-speed"
            data-testid="ko-replay-speed"
            aria-label="倍速"
            :value="speed"
            @change="emit('set-speed', Number(($event.target as HTMLSelectElement).value))"
          >
            <option :value="0.5">0.5x</option>
            <option :value="1">1x</option>
            <option :value="2">2x</option>
            <option :value="4">4x</option>
          </select>
          <button
            type="button"
            class="ko-btn ko-btn-sm"
            data-testid="ko-replay-jump-failure"
            :disabled="!hasFailure"
            @click="emit('jump-failure')"
          >跳到首次失败</button>
        </div>

        <div v-if="currentStep" class="ko-replay-step-summary" data-testid="ko-replay-current-step">
          <span
            :class="currentStep.phaseKind === 'failed'
              ? 'ko-badge-err'
              : currentStep.phaseKind === 'pending' || currentStep.phaseKind === 'skipped'
                ? 'ko-badge-cond'
                : 'ko-badge-ok'"
          >
            {{ currentStep.phaseKind === 'failed' ? '✕ ' : currentStep.phaseKind === 'pending' ? '? ' : '' }}{{ currentStep.phaseLabel }}
          </span>
          <span class="ko-mono">{{ currentStep.occurredAt.replace('T', ' ').slice(0, 23) }}</span>
          <span>{{ currentStep.eventType }}</span>
          <span v-if="currentStep.errorCategory" class="ko-badge-err">{{ currentStep.errorCategory }}</span>
          <span class="ko-badge-unv">{{ stepMappingText }}</span>
          <span class="ko-replay-meta">终端:{{ currentStep.installationId.slice(0, 8) }} · {{ currentStep.attemptId }}</span>
        </div>
      </template>
    </div>
  </section>
</template>
