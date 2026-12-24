<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import {
  TELEMETRY_CHANNEL,
  getTelemetryClient,
  type TelemetryHealthSnapshot,
} from '../../telemetry'

interface TelemetryConfigView {
  serverBaseUrl: string
  enrollmentStatus: string
  organizationId?: string
  departmentId?: string
  enabled: boolean
}

const health = ref<TelemetryHealthSnapshot | null>(null)
const config = ref<TelemetryConfigView>({
  serverBaseUrl: '',
  enrollmentStatus: 'unenrolled',
  enabled: true,
})
const serverUrlInput = ref('')
const enrollmentTokenInput = ref('')

const loading = ref(false)
const syncing = ref(false)
const enrolling = ref(false)
const testing = ref(false)
const exporting = ref(false)
const message = ref('')

const storageLabel = computed(() => {
  if (!health.value) return '读取中'
  if (health.value.storageStatus === 'healthy') return '存储正常'
  if (health.value.storageStatus === 'degraded') return '容量预警/存在缺口'
  return '不可用'
})

const enrollmentLabel = computed(() => {
  const map: Record<string, string> = {
    unenrolled: '未注册',
    enrolling: '注册中',
    enrolled: '已注册',
    expired: '凭证过期',
    revoked: '已撤销',
    blocked: '已拦截',
  }
  return map[config.value.enrollmentStatus] ?? config.value.enrollmentStatus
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

function sendBg<T>(payload: Record<string, unknown>): Promise<T | undefined> {
  return new Promise(resolve => {
    try {
      chrome.runtime.sendMessage({ channel: TELEMETRY_CHANNEL, ...payload }, (resp: unknown) => {
        void chrome.runtime.lastError
        resolve(resp as T | undefined)
      })
    } catch {
      resolve(undefined)
    }
  })
}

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
    const reply = await sendBg<{ ok?: boolean; health?: TelemetryHealthSnapshot; config?: TelemetryConfigView }>({ action: 'health' })
    if (reply?.ok && reply.health) {
      health.value = reply.health
      if (reply.config) {
        config.value = reply.config
        if (!serverUrlInput.value) serverUrlInput.value = reply.config.serverBaseUrl
      }
    } else {
      health.value = await getTelemetryClient('extension').getHealth()
    }
  } finally {
    loading.value = false
  }
}

async function saveServerConfig(): Promise<void> {
  const reply = await sendBg<{ ok?: boolean; config?: TelemetryConfigView }>({
    action: 'configure',
    serverBaseUrl: serverUrlInput.value.trim(),
    enabled: config.value.enabled,
  })
  if (reply?.ok && reply.config) {
    config.value = reply.config
    message.value = reply.config.serverBaseUrl ? '服务器地址已保存。' : '已切换为纯离线模式。'
  }
}

async function testConnection(): Promise<void> {
  testing.value = true
  try {
    const reply = await sendBg<{ ok?: boolean; latencyMs?: number; error?: string }>({
      action: 'test-connection',
      serverBaseUrl: serverUrlInput.value.trim(),
    })
    message.value = reply?.ok
      ? `服务器连通正常（延迟 ${reply.latencyMs ?? 0} ms）。`
      : `连通测试失败：${reply?.error || '无法访问'}（不影响本地业务运行）`
  } finally {
    testing.value = false
  }
}

async function doEnroll(): Promise<void> {
  if (!enrollmentTokenInput.value.trim()) {
    message.value = '请先输入管理员签发的一次性注册凭证。'
    return
  }
  enrolling.value = true
  try {
    const reply = await sendBg<{ ok?: boolean; config?: TelemetryConfigView; error?: string }>({
      action: 'enroll',
      serverBaseUrl: serverUrlInput.value.trim(),
      enrollmentToken: enrollmentTokenInput.value.trim(),
    })
    if (reply?.ok && reply.config) {
      config.value = reply.config
      enrollmentTokenInput.value = ''
      message.value = `终端注册成功（组织：${reply.config.organizationId ?? '已绑定'}）。`
    } else {
      message.value = reply?.error || '注册失败，请检查凭证是否有效。'
    }
    await refreshHealth()
  } finally {
    enrolling.value = false
  }
}

async function triggerManualSync(): Promise<void> {
  if (syncing.value) return
  syncing.value = true
  message.value = '正在触发增量同步…'
  try {
    const reply = await sendBg<{ ok?: boolean; status?: string; acceptedCount?: number; duplicateCount?: number; error?: string }>({
      action: 'sync',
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
      <div class="telemetry-badges">
        <span class="telemetry-badge" :class="config.enrollmentStatus === 'enrolled' ? 'healthy' : 'degraded'">
          {{ enrollmentLabel }}
        </span>
        <span class="telemetry-badge" :class="health?.storageStatus ?? 'healthy'">{{ storageLabel }}</span>
      </div>
    </div>

    <div class="telemetry-config-row">
      <label class="telemetry-field">
        <span>遥测服务地址</span>
        <input v-model="serverUrlInput" type="url" placeholder="https://telemetry.example.com" />
      </label>
      <label class="telemetry-field">
        <span>一次性注册凭证（仅首次绑定）</span>
        <input v-model="enrollmentTokenInput" type="password" autocomplete="off" placeholder="留空表示不重新注册" />
      </label>
      <div class="telemetry-inline-actions">
        <button type="button" class="probe" @click="saveServerConfig">保存地址</button>
        <button type="button" class="probe" :disabled="testing" @click="testConnection">{{ testing ? '测试中…' : '测试连通' }}</button>
        <button type="button" class="probe" :disabled="enrolling" @click="doEnroll">{{ enrolling ? '注册中…' : '终端注册' }}</button>
      </div>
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
      <span v-if="config.organizationId">组织绑定：<code>{{ config.organizationId }}</code></span>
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
.telemetry-badges {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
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
.telemetry-config-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: flex-end;
}
.telemetry-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1 1 220px;
  font-size: 12px;
  color: #6f5a75;
}
.telemetry-field input {
  border: 1px solid #e6d7e8;
  border-radius: 8px;
  padding: 7px 10px;
  font-size: 13px;
  background: #fff;
}
.telemetry-inline-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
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
