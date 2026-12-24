<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import {
  TELEMETRY_CHANNEL,
  getTelemetryClient,
  type TelemetryHealthSnapshot,
} from '../../telemetry'

const health = ref<TelemetryHealthSnapshot | null>(null)
const loading = ref(false)
const syncing = ref(false)
const exporting = ref(false)
const message = ref('')

const storageLabel = computed(() => {
  if (!health.value) return '读取中'
  if (health.value.storageStatus === 'healthy') return '存储正常'
  if (health.value.storageStatus === 'degraded') return '容量预警/存在缺口'
  return '不可用'
})

const syncLabel = computed(() => {
  if (!health.value) return '读取中'
  const map: Record<TelemetryHealthSnapshot['syncStatus'], string> = {
    idle: '已同步',
    syncing: '同步中',
    paused_auth: '认证暂停（待重签）',
    offline: '离线缓存模式',
    error: '同步异常（保留积压）',
    window_pending: '等待午休同步窗口',
  }
  return map[health.value.syncStatus]
})

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatTime(ms?: number): string {
  if (!ms) return '尚未同步'
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

async function refreshHealth(): Promise<void> {
  loading.value = true
  try {
    const reply = await new Promise<{ ok?: boolean; health?: TelemetryHealthSnapshot } | undefined>(resolve => {
      try {
        chrome.runtime.sendMessage({ channel: TELEMETRY_CHANNEL, action: 'health' }, (resp: unknown) => {
          void chrome.runtime.lastError
          resolve(resp as { ok?: boolean; health?: TelemetryHealthSnapshot } | undefined)
        })
      } catch {
        resolve(undefined)
      }
    })
    if (reply?.ok && reply.health) {
      health.value = reply.health
    } else {
      health.value = await getTelemetryClient('extension').getHealth()
    }
  } finally {
    loading.value = false
  }
}

async function triggerManualSync(): Promise<void> {
  if (syncing.value) return
  syncing.value = true
  message.value = '正在触发增量同步…'
  try {
    const reply = await new Promise<{ ok?: boolean; status?: string; acceptedCount?: number; duplicateCount?: number; error?: string } | undefined>(resolve => {
      try {
        chrome.runtime.sendMessage({ channel: TELEMETRY_CHANNEL, action: 'sync' }, (resp: unknown) => {
          void chrome.runtime.lastError
          resolve(resp as { ok?: boolean; status?: string; acceptedCount?: number; duplicateCount?: number; error?: string } | undefined)
        })
      } catch {
        resolve(undefined)
      }
    })
    if (reply?.status === 'synced') {
      message.value = `同步完成：新增接收 ${reply.acceptedCount ?? 0} 条，去重 ${reply.duplicateCount ?? 0} 条。`
    } else if (reply?.status === 'empty') {
      message.value = '当前无待上传的遥测事件。'
    } else if (reply?.status === 'offline') {
      message.value = '当前处于离线模式或未配置中央服务地址，事件已安全保留在本地 IndexedDB。'
    } else if (reply?.status === 'paused_auth') {
      message.value = '认证已暂停，事件继续在本地安全累积。'
    } else {
      message.value = reply?.error ? `同步未完成：${reply.error}` : '同步任务暂不可用，事件已保留在本地。'
    }
    await refreshHealth()
  } finally {
    syncing.value = false
  }
}

async function exportBundle(): Promise<void> {
  if (exporting.value) return
  exporting.value = true
  message.value = ''
  try {
    const bundle = await getTelemetryClient('extension').exportSanitizedDiagnostics(200)
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `patmail-diagnostics-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
    message.value = `已导出脱敏诊断包（${bundle.events.length} 条事件）。`
  } catch {
    message.value = '导出诊断包失败。'
  } finally {
    exporting.value = false
  }
}

onMounted(() => {
  void refreshHealth()
})
</script>

<template>
  <section class="card telemetry-settings-card">
    <div class="telemetry-head">
      <div>
        <h2>运行日志与诊断</h2>
        <p class="hint">
          离线优先遥测引擎：仅采集脱敏的工作流标识、状态、耗时、业务单元计数与错误指纹；绝不采集 Cookie、密码、API Key、邮件正文、附件或专利正文。中央服务不可用时不影响任何业务操作。
        </p>
      </div>
      <span class="telemetry-badge" :class="health?.storageStatus ?? 'healthy'">{{ storageLabel }}</span>
    </div>

    <div v-if="health" class="telemetry-grid">
      <div class="telemetry-stat">
        <span>待上传事件</span>
        <strong>{{ health.pendingCount }}</strong>
      </div>
      <div class="telemetry-stat">
        <span>已确认事件</span>
        <strong>{{ health.acknowledgedCount }}</strong>
      </div>
      <div class="telemetry-stat">
        <span>隔离异常</span>
        <strong>{{ health.quarantinedCount }}</strong>
      </div>
      <div class="telemetry-stat">
        <span>本地占用</span>
        <strong>{{ formatBytes(health.estimatedBytes) }}</strong>
      </div>
      <div class="telemetry-stat">
        <span>同步状态</span>
        <strong>{{ syncLabel }}</strong>
      </div>
      <div class="telemetry-stat">
        <span>最近同步</span>
        <strong>{{ formatTime(health.lastSuccessfulSyncAtMs) }}</strong>
      </div>
    </div>

    <div v-if="health" class="telemetry-meta">
      <span>实例 ID：<code>{{ health.installationId }}</code></span>
      <span>同步窗口：{{ health.syncPolicy.timezone }} {{ health.syncPolicy.windowStart }}–{{ health.syncPolicy.windowEnd }}</span>
      <span>桌面副本：{{ health.desktopMirrorAvailable ? `已连接（${health.desktopMirroredCount} 条）` : '纯 IndexedDB 模式' }}</span>
      <span v-if="health.lastSyncError" class="telemetry-err">最近错误：{{ health.lastSyncError }}</span>
      <span v-if="health.dataGapDetected" class="telemetry-err">数据缺口提示：{{ health.dataGapReason || '存储受限' }}</span>
    </div>

    <div class="telemetry-actions">
      <button type="button" class="probe" :disabled="syncing" @click="triggerManualSync">
        {{ syncing ? '同步中…' : '立即增量同步' }}
      </button>
      <button type="button" class="probe" :disabled="exporting" @click="exportBundle">
        {{ exporting ? '导出中…' : '导出脱敏诊断包' }}
      </button>
      <button type="button" class="probe" :disabled="loading" @click="refreshHealth">刷新状态</button>
      <span v-if="message" class="hint">{{ message }}</span>
    </div>
  </section>
</template>

<style scoped>
.telemetry-settings-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.telemetry-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
.telemetry-badge {
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  background: #eaf8f0;
  color: #1f7a4c;
}
.telemetry-badge.degraded {
  background: #fff4e5;
  color: #b25e09;
}
.telemetry-badge.unavailable {
  background: #fdecec;
  color: #b53a3a;
}
.telemetry-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 10px;
}
.telemetry-stat {
  border: 1px solid #efe4f1;
  border-radius: 12px;
  padding: 10px 12px;
  background: #fffafd;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.telemetry-stat span {
  font-size: 12px;
  color: #7c6782;
}
.telemetry-stat strong {
  font-size: 15px;
  color: #3f2848;
}
.telemetry-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 18px;
  font-size: 12px;
  color: #6f5a75;
}
.telemetry-err {
  color: #b53a3a;
}
.telemetry-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
</style>
