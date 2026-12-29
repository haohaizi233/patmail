<script setup lang="ts">
export interface PolicyCollectionDraft {
  enabled: boolean
  workflowLifecycle: boolean
  stepLifecycle: boolean
  businessOutcomes: boolean
  errors: boolean
  wal: boolean
  sampleRate: number
  slowThresholdMs: number
  networkEnabled: boolean
  networkSampleRate: number
  networkRecordUnscoped: boolean
  networkSlowThresholdMs: number
  networkExcludeHosts: string
}

const model = defineModel<PolicyCollectionDraft>({ required: true })

defineProps<{
  readonly?: boolean
}>()
</script>

<template>
  <div class="card pc-section">
    <div class="card-head" style="margin-bottom: 0">
      <div class="card-title-group">
        <h3 class="card-title">采集策略</h3>
        <span class="card-sub">控制终端采集范围与采样阈值</span>
      </div>
    </div>

    <label class="pc-switch pc-switch-master" :class="{ disabled: readonly }">
      <span class="pc-switch-text">
        <strong>全局普通业务日志采集开关</strong>
        <small>关闭后所有工作流停止写入普通业务日志</small>
      </span>
      <input v-model="model.enabled" type="checkbox" class="pc-switch-input" :disabled="readonly" />
      <span class="pc-switch-track" aria-hidden="true" />
    </label>

    <div class="pc-switch-grid">
      <label class="pc-switch pc-switch-compact" :class="{ disabled: readonly }">
        <span>工作流生命周期</span>
        <input v-model="model.workflowLifecycle" type="checkbox" class="pc-switch-input" :disabled="readonly" />
        <span class="pc-switch-track" aria-hidden="true" />
      </label>
      <label class="pc-switch pc-switch-compact" :class="{ disabled: readonly }">
        <span>业务确认结果</span>
        <input v-model="model.businessOutcomes" type="checkbox" class="pc-switch-input" :disabled="readonly" />
        <span class="pc-switch-track" aria-hidden="true" />
      </label>
      <label class="pc-switch pc-switch-compact" :class="{ disabled: readonly }">
        <span>错误与异常</span>
        <input v-model="model.errors" type="checkbox" class="pc-switch-input" :disabled="readonly" />
        <span class="pc-switch-track" aria-hidden="true" />
      </label>
      <label class="pc-switch pc-switch-compact" :class="{ disabled: readonly }">
        <span>WAL 与恢复</span>
        <input v-model="model.wal" type="checkbox" class="pc-switch-input" :disabled="readonly" />
        <span class="pc-switch-track" aria-hidden="true" />
      </label>
    </div>

    <div class="pc-form-grid">
      <label class="field-label">
        <span>性能采样 (0-1)</span>
        <input v-model.number="model.sampleRate" type="number" step="0.05" min="0" max="1" class="field-input" :disabled="readonly" />
      </label>
      <label class="field-label">
        <span>慢请求阈值 (ms)</span>
        <input v-model.number="model.slowThresholdMs" type="number" min="100" class="field-input" :disabled="readonly" />
      </label>
    </div>

    <div class="pc-subhead">
      <strong>网络接口自动观测（热加载，无需硬编码清单）</strong>
    </div>
    <div class="pc-switch-grid">
      <label class="pc-switch pc-switch-compact" :class="{ disabled: readonly }">
        <span>网络接口采集</span>
        <input v-model="model.networkEnabled" type="checkbox" class="pc-switch-input" :disabled="readonly" />
        <span class="pc-switch-track" aria-hidden="true" />
      </label>
      <label class="pc-switch pc-switch-compact" :class="{ disabled: readonly }">
        <span>含未绑定工作流请求</span>
        <input v-model="model.networkRecordUnscoped" type="checkbox" class="pc-switch-input" :disabled="readonly" />
        <span class="pc-switch-track" aria-hidden="true" />
      </label>
    </div>
    <div class="pc-form-grid">
      <label class="field-label">
        <span>接口终态采样 (0-1)</span>
        <input v-model.number="model.networkSampleRate" type="number" step="0.05" min="0" max="1" class="field-input" :disabled="readonly" />
      </label>
      <label class="field-label">
        <span>慢接口强采阈值 (ms)</span>
        <input v-model.number="model.networkSlowThresholdMs" type="number" min="100" class="field-input" :disabled="readonly" />
      </label>
    </div>
    <label class="field-label">
      <span>排除域名（逗号分隔，支持 *.suffix）</span>
      <input
        v-model="model.networkExcludeHosts"
        type="text"
        class="field-input mono"
        placeholder="例如: static.example.com, *.cdn.local"
        :disabled="readonly"
      />
    </label>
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
  transition: border-color var(--motion-fast) var(--ease-standard), background var(--motion-fast) var(--ease-standard);
}

.pc-switch.disabled {
  opacity: 0.7;
  cursor: not-allowed;
}

.pc-switch:not(.disabled):hover {
  border-color: var(--border-strong);
  background: var(--bg-hover);
}

.pc-switch-master {
  padding: 12px 14px;
  background: var(--brand-soft);
  border-color: var(--brand-border);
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

.pc-switch-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

@media (max-width: 520px) {
  .pc-switch-grid {
    grid-template-columns: 1fr;
  }
}

.pc-switch-compact {
  padding: 9px 12px;
  font-size: 13px;
  color: var(--text-primary);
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

.pc-switch-input:focus-visible + .pc-switch-track {
  outline: 2px solid var(--brand-primary);
  outline-offset: 2px;
}

.pc-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
</style>
