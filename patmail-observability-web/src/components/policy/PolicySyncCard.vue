<script setup lang="ts">
import { ref } from 'vue'

export interface PolicySyncDraft {
  syncEnabled: boolean
  timezone: string
  windowStart: string
  windowEnd: string
  jitterMinutes: number
  maxBatchEvents: number
  maxBatchBytes: number
  compression: 'gzip' | 'none'
  catchUpMissedWindow: boolean
  acknowledgedDays: number
  diagnosticDays: number
  retryInitialDelayMs: number
  retryMaxDelayMs: number
  retryMultiplier: number
  retryJitterRatio: number
  remoteSyncEnabled: boolean
  remoteSyncPollMinutes: number
  remoteSyncIdleGraceSeconds: number
}

const model = defineModel<PolicySyncDraft>({ required: true })

defineProps<{
  readonly?: boolean
}>()

const advancedOpen = ref(false)
</script>

<template>
  <div class="card pc-section">
    <div class="card-head" style="margin-bottom: 0">
      <div class="card-title-group">
        <h3 class="card-title">增量上传策略</h3>
        <span class="card-sub">午休窗口错峰批量上报、远程同步与保留策略</span>
      </div>
    </div>

    <label class="pc-switch pc-switch-master" :class="{ disabled: readonly }">
      <span class="pc-switch-text">
        <strong>启用上传</strong>
        <small>允许终端在指定窗口内自动同步本地日志</small>
      </span>
      <input v-model="model.syncEnabled" type="checkbox" class="pc-switch-input" :disabled="readonly" />
      <span class="pc-switch-track" aria-hidden="true" />
    </label>

    <div class="pc-form-grid">
      <label class="field-label">
        <span>开始时间</span>
        <input v-model="model.windowStart" type="text" placeholder="12:00" class="field-input" :disabled="readonly" />
      </label>
      <label class="field-label">
        <span>结束时间</span>
        <input v-model="model.windowEnd" type="text" placeholder="14:00" class="field-input" :disabled="readonly" />
      </label>
      <label class="field-label">
        <span>错峰分钟</span>
        <input v-model.number="model.jitterMinutes" type="number" min="0" class="field-input" :disabled="readonly" />
      </label>
      <label class="field-label">
        <span>每批事件数</span>
        <input v-model.number="model.maxBatchEvents" type="number" min="1" max="1000" class="field-input" :disabled="readonly" />
      </label>
      <label class="field-label">
        <span>保留天数</span>
        <input v-model.number="model.acknowledgedDays" type="number" min="1" max="365" class="field-input" :disabled="readonly" />
      </label>
      <label class="field-label">
        <span>统计时区</span>
        <input v-model="model.timezone" type="text" placeholder="Asia/Shanghai" class="field-input" :disabled="readonly" />
      </label>
    </div>

    <button type="button" class="btn sm ghost pc-adv-toggle" @click="advancedOpen = !advancedOpen">
      {{ advancedOpen ? '▾ 收起高级重试与远程同步参数' : '▸ 展开高级重试与远程同步参数' }}
    </button>

    <div v-if="advancedOpen" class="pc-adv-box">
      <label class="pc-switch pc-switch-compact" :class="{ disabled: readonly }">
        <span>启用远程强制获取（免员工点击）</span>
        <input v-model="model.remoteSyncEnabled" type="checkbox" class="pc-switch-input" :disabled="readonly" />
        <span class="pc-switch-track" aria-hidden="true" />
      </label>
      <div class="pc-form-grid">
        <label class="field-label">
          <span>远程轮询间隔 (分钟)</span>
          <input v-model.number="model.remoteSyncPollMinutes" type="number" min="1" class="field-input compact" :disabled="readonly" />
        </label>
        <label class="field-label">
          <span>空闲静默宽限 (秒)</span>
          <input v-model.number="model.remoteSyncIdleGraceSeconds" type="number" min="10" class="field-input compact" :disabled="readonly" />
        </label>
        <label class="field-label">
          <span>重试初始延迟 (ms)</span>
          <input v-model.number="model.retryInitialDelayMs" type="number" min="1000" class="field-input compact" :disabled="readonly" />
        </label>
        <label class="field-label">
          <span>重试最大延迟 (ms)</span>
          <input v-model.number="model.retryMaxDelayMs" type="number" min="1000" class="field-input compact" :disabled="readonly" />
        </label>
        <label class="field-label">
          <span>退避倍率</span>
          <input v-model.number="model.retryMultiplier" type="number" step="0.1" min="1" class="field-input compact" :disabled="readonly" />
        </label>
        <label class="field-label">
          <span>压缩方式</span>
          <select v-model="model.compression" class="field-select compact" :disabled="readonly">
            <option value="gzip">gzip</option>
            <option value="none">不压缩</option>
          </select>
        </label>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pc-section {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.pc-switch {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  cursor: pointer;
  user-select: none;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background: var(--bg-subtle);
}

.pc-switch.disabled {
  opacity: 0.7;
  cursor: not-allowed;
}

.pc-switch-master {
  padding: 12px 14px;
  background: var(--brand-soft);
  border-color: var(--brand-border);
}

.pc-switch-compact {
  padding: 9px 12px;
  font-size: 13px;
  color: var(--text-primary);
}

.pc-switch-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.pc-switch-text strong {
  font-size: 13px;
  color: var(--text-primary);
}

.pc-switch-text small {
  font-size: 11px;
  color: var(--text-secondary);
}

.pc-switch-input {
  position: absolute;
  opacity: 0;
  width: 0;
  height: 0;
  pointer-events: none;
}

.pc-switch-track {
  position: relative;
  flex-shrink: 0;
  width: 36px;
  height: 20px;
  border-radius: var(--radius-pill);
  background: var(--border-strong);
  transition: background var(--motion-fast) var(--ease-standard);
}

.pc-switch-track::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--bg-card);
  box-shadow: var(--shadow-xs);
  transition: transform var(--motion-fast) var(--ease-standard);
}

.pc-switch-input:checked + .pc-switch-track {
  background: var(--brand-primary);
}

.pc-switch-input:checked + .pc-switch-track::after {
  transform: translateX(16px);
}

.pc-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.pc-adv-toggle {
  align-self: flex-start;
}

.pc-adv-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-default);
  background: var(--bg-subtle);
}
</style>
