<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import {
  DEFAULT_TELEMETRY_SERVER_URL,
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
  serverBaseUrl: DEFAULT_TELEMETRY_SERVER_URL,
  enrollmentStatus: 'unenrolled',
  enabled: true,
})
const activityStateLabel = ref('未报告')
const remoteSyncSummary = ref<{
  enabled: boolean
  pollIntervalMinutes: number
  lastSuccessfulPollAtMs: number | null
  nextPollAtMs?: number | null
  hasActiveCommand: boolean
  lastCompletedSummary: {
    commandId: string
    status: string
    acceptedCount: number
    duplicateCount: number
    remainingCount: number
    errorCode?: string
  } | null
} | null>(null)
const serverUrlInput = ref(DEFAULT_TELEMETRY_SERVER_URL)
const enrollmentTokenInput = ref('')

const loading = ref(false)
const syncing = ref(false)
const checkingRemote = ref(false)
const enrolling = ref(false)
const testing = ref(false)
const exporting = ref(false)
const message = ref('')
const messageTone = ref<'ok' | 'warn' | 'err'>('ok')

const storageLabel = computed(() => {
  if (!health.value) return '读取中'
  if (health.value.storageStatus === 'healthy') return '存储正常'
  if (health.value.storageStatus === 'degraded') return '容量预警/有缺口'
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
    paused_auth: '认证暂停',
    offline: '离线缓存',
    error: '同步异常',
    window_pending: '待午休上报',
  }
  return map[health.value.syncStatus]
})

const consoleUrl = computed(() => (serverUrlInput.value.trim() || DEFAULT_TELEMETRY_SERVER_URL).replace(/\/+$/, ''))

function setNotice(text: string, tone: 'ok' | 'warn' | 'err' = 'ok'): void {
  message.value = text
  messageTone.value = tone
}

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
    const reply = await sendBg<{
      ok?: boolean
      health?: TelemetryHealthSnapshot
      config?: TelemetryConfigView
      activitySnapshot?: { businessState?: string }
      remoteSyncStatus?: {
        enabled: boolean
        pollIntervalMinutes: number
        lastSuccessfulPollAtMs: number | null
        nextPollAtMs?: number | null
        hasActiveCommand: boolean
        lastCompletedSummary: {
          commandId: string
          status: string
          acceptedCount: number
          duplicateCount: number
          remainingCount: number
          errorCode?: string
        } | null
      }
    }>({ action: 'health' })
    if (reply?.ok && reply.health) {
      health.value = reply.health
      const bMap: Record<string, string> = {
        IDLE: '空闲',
        RUNNING: '工作流运行中',
        BUSY: '操作执行中',
        WAITING_USER: '等待确认',
        RECOVERING: '恢复中',
        UNKNOWN: '状态确认中',
        INITIALIZING: '初始化中',
      }
      const bState = reply.activitySnapshot?.businessState
      activityStateLabel.value = bState ? (bMap[bState] ?? bState) : '未报告'
      remoteSyncSummary.value = reply.remoteSyncStatus ?? null
      if (reply.config) {
        config.value = reply.config
        serverUrlInput.value = reply.config.serverBaseUrl || DEFAULT_TELEMETRY_SERVER_URL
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
    setNotice(reply.config.serverBaseUrl ? '服务器地址已保存～' : '已切换为纯离线缓存模式～', 'ok')
  }
}

async function toggleLocalEnabled(): Promise<void> {
  const nextEnabled = !config.value.enabled
  const reply = await sendBg<{ ok?: boolean; config?: TelemetryConfigView }>({
    action: 'configure',
    serverBaseUrl: serverUrlInput.value.trim(),
    enabled: nextEnabled,
  })
  if (reply?.ok && reply.config) {
    config.value = reply.config
    setNotice(
      nextEnabled
        ? '已开启运行日志本地采集与午休增量上传。'
        : '已关闭运行日志：将停止本地采集与自动外发，不影响日常业务使用。',
      nextEnabled ? 'ok' : 'warn',
    )
  }
}

async function testConnection(): Promise<void> {
  testing.value = true
  try {
    const reply = await sendBg<{ ok?: boolean; latencyMs?: number; error?: string }>({
      action: 'test-connection',
      serverBaseUrl: serverUrlInput.value.trim() || DEFAULT_TELEMETRY_SERVER_URL,
    })
    if (reply?.ok) {
      setNotice(`公网遥测服务连通正常（延迟 ${reply.latencyMs ?? 0} ms）`, 'ok')
    } else {
      setNotice(`连通失败：${reply?.error || '无法访问'}（不影响正常业务）`, 'err')
    }
  } finally {
    testing.value = false
  }
}

async function doEnroll(): Promise<void> {
  const token = enrollmentTokenInput.value.trim()
  if (!token) {
    setNotice('请先在管理后台「终端健康管理」签发一次性注册凭证并粘贴到这里～', 'warn')
    return
  }
  enrolling.value = true
  try {
    const reply = await sendBg<{ ok?: boolean; config?: TelemetryConfigView; error?: string }>({
      action: 'enroll',
      serverBaseUrl: serverUrlInput.value.trim() || DEFAULT_TELEMETRY_SERVER_URL,
      enrollmentToken: token,
    })
    if (reply?.ok && reply.config) {
      config.value = reply.config
      enrollmentTokenInput.value = ''
      setNotice(`终端绑定成功！已归属组织：${reply.config.organizationId ?? '已绑定'}`, 'ok')
    } else {
      setNotice(reply?.error || '注册失败，请检查凭证是否已过期或已使用。', 'err')
    }
    await refreshHealth()
  } finally {
    enrolling.value = false
  }
}

async function triggerManualSync(): Promise<void> {
  if (syncing.value) return
  syncing.value = true
  setNotice('正在增量上传日志…', 'ok')
  try {
    const reply = await sendBg<{ ok?: boolean; status?: string; acceptedCount?: number; duplicateCount?: number; error?: string }>({
      action: 'sync',
    })
    if (reply?.status === 'synced') {
      setNotice(`同步完成：新增接收 ${reply.acceptedCount ?? 0} 条，去重 ${reply.duplicateCount ?? 0} 条`, 'ok')
    } else if (reply?.status === 'empty') {
      setNotice('当前没有待上传的新日志～', 'ok')
    } else if (reply?.status === 'offline') {
      setNotice('当前离线或未配置地址，事件已安全保存在本地 IndexedDB。', 'warn')
    } else if (reply?.status === 'paused_auth') {
      setNotice('认证已暂停，请先完成终端注册后再同步。', 'warn')
    } else {
      setNotice(reply?.error ? `同步未完成：${reply.error}` : '同步暂不可用，事件已保留在本地。', 'err')
    }
    await refreshHealth()
  } finally {
    syncing.value = false
  }
}

async function triggerRemoteTaskCheck(manual: boolean): Promise<void> {
  if (checkingRemote.value) return
  checkingRemote.value = true
  if (manual) setNotice('正在检测后台是否有下发拉取任务…', 'ok')
  try {
    const reply = await sendBg<{
      ok?: boolean
      throttled?: boolean
      result?: { action?: string; status?: string; commandId?: string; errorCode?: string }
      remoteSyncStatus?: NonNullable<typeof remoteSyncSummary.value>
    }>({
      action: 'check-remote-sync',
      manual,
    })
    if (reply?.remoteSyncStatus) {
      remoteSyncSummary.value = reply.remoteSyncStatus
    }
    const action = reply?.result?.action
    if (manual) {
      if (reply?.throttled) {
        setNotice('刚刚已检测过，请稍候再试～', 'ok')
      } else if (action === 'executed') {
        const st = reply?.result?.status ?? 'done'
        const tone = st === 'succeeded' || st === 'empty' ? 'ok' : st === 'paused_busy' || st === 'pending_confirmation' ? 'warn' : 'err'
        setNotice(`已自动领取并执行拉取任务（状态：${st}${reply?.result?.commandId ? ` · ${reply.result.commandId}` : ''}）`, tone)
      } else if (action === 'no_command') {
        setNotice('当前后台没有待执行的拉取任务～', 'ok')
      } else if (action === 'skipped_busy') {
        setNotice('当前有业务操作正在执行或处于午休同步窗口，已延后拉取任务检测。', 'warn')
      } else if (action === 'skipped_disabled') {
        setNotice('后台尚未启用远程同步策略，请在管理端「策略管理」开启远程同步。', 'warn')
      } else if (action === 'skipped_offline') {
        setNotice('当前离线、未注册或权限受限，暂时无法检测后台拉取任务。', 'warn')
      } else if (action === 'skipped_unsupported') {
        setNotice('当前后端版本暂不支持远程拉取任务接口。', 'warn')
      } else {
        setNotice(`检测未完成：${reply?.result?.errorCode || '未知状态'}`, 'err')
      }
    }
    if (manual || action === 'executed') {
      await refreshHealth()
    }
  } finally {
    checkingRemote.value = false
  }
}

async function exportBundle(): Promise<void> {
  if (exporting.value) return
  exporting.value = true
  setNotice('', 'ok')
  try {
    const bundle = await getTelemetryClient('extension').exportSanitizedDiagnostics(200)
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `patmail-diagnostics-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
    setNotice(`已导出脱敏诊断包（${bundle.events.length} 条事件）～`, 'ok')
  } catch {
    setNotice('导出诊断包失败。', 'err')
  } finally {
    exporting.value = false
  }
}

onMounted(() => {
  void refreshHealth().then(() => {
    if (remoteSyncSummary.value?.enabled) {
      void triggerRemoteTaskCheck(false)
    }
  })
})
</script>

<template>
  <section class="card tel-card">
    <div class="tel-head">
      <div class="tel-title-block">
        <div class="tel-title-row">
          <span class="tel-icon-pill" aria-hidden="true">♡</span>
          <h2>运行日志与诊断</h2>
          <span class="tel-pill" :class="config.enrollmentStatus === 'enrolled' ? 'is-ok' : 'is-warn'">
            {{ enrollmentLabel }}
          </span>
          <span class="tel-pill" :class="health?.storageStatus === 'unavailable' ? 'is-err' : health?.storageStatus === 'degraded' ? 'is-warn' : 'is-ok'">
            {{ storageLabel }}
          </span>
        </div>
        <p class="tel-desc">
          离线优先遥测中心：仅采集脱敏的工作流标识、状态、耗时、业务计数与错误指纹，绝不采集 Cookie、密码、API Key、邮件或专利正文。服务离线时完全不影响日常办案～
        </p>
      </div>
      <a class="tel-btn ghost tel-console-link" :href="consoleUrl" target="_blank" rel="noopener noreferrer">
        打开运营看板 ↗
      </a>
    </div>

    <div class="tel-config-box">
      <div class="tel-field-row">
        <label class="tel-field">
          <span>1. 遥测服务地址（正式环境请使用可信 HTTPS）</span>
          <input v-model="serverUrlInput" type="url" placeholder="https://telemetry.your-company.example" />
        </label>
        <label class="tel-field">
          <span>2. 一次性注册凭证（由管理员在管理端签发，仅使用一次）</span>
          <input v-model="enrollmentTokenInput" type="password" autocomplete="off" placeholder="粘贴一次性注册凭证后点击「终端注册」" />
        </label>
      </div>
      <div class="tel-config-actions">
        <button type="button" class="tel-btn ghost" @click="toggleLocalEnabled">
          {{ config.enabled ? '本地停用日志' : '恢复日志采集' }}
        </button>
        <button type="button" class="tel-btn ghost" @click="saveServerConfig">保存地址</button>
        <button type="button" class="tel-btn ghost" :disabled="testing" @click="testConnection">{{ testing ? '测试中…' : '测试连通' }}</button>
        <button type="button" class="tel-btn primary" :disabled="enrolling" @click="doEnroll">{{ enrolling ? '注册中…' : '终端注册' }}</button>
      </div>
      <p v-if="config.enrollmentStatus === 'revoked' || config.enrollmentStatus === 'expired'" class="tel-notice is-warn" role="status">
        当前终端授权已{{ config.enrollmentStatus === 'revoked' ? '被管理员撤销' : '过期' }}，本地日志已安全保留且已停止无效重试；请联系管理员重新签发一次性凭证后重新绑定。
      </p>
      <p v-else-if="!config.enabled" class="tel-notice is-warn" role="status">
        已本地停用日志：当前不会采集新事件，也不会向服务器自动外发；历史本地记录已保留。
      </p>
    </div>

    <div v-if="health" class="tel-stats-grid">
      <div class="tel-stat">
        <span>待上传事件</span>
        <strong>{{ health.pendingCount }}</strong>
      </div>
      <div class="tel-stat">
        <span>已确认事件</span>
        <strong>{{ health.acknowledgedCount }}</strong>
      </div>
      <div class="tel-stat">
        <span>隔离异常</span>
        <strong>{{ health.quarantinedCount }}</strong>
      </div>
      <div class="tel-stat">
        <span>本地占用</span>
        <strong>{{ formatBytes(health.estimatedBytes) }}</strong>
      </div>
      <div class="tel-stat">
        <span>同步状态</span>
        <strong>{{ syncLabel }}</strong>
      </div>
      <div class="tel-stat">
        <span>最近同步</span>
        <strong>{{ formatTime(health.lastSuccessfulSyncAtMs) }}</strong>
      </div>
    </div>

    <div v-if="health" class="tel-meta">
      <span class="tel-chip">实例 <code>{{ health.installationId }}</code></span>
      <span v-if="config.organizationId" class="tel-chip">组织 <code>{{ config.organizationId }}</code></span>
      <span v-if="config.departmentId" class="tel-chip">部门 <code>{{ config.departmentId }}</code></span>
      <span class="tel-chip">午休同步 {{ health.syncPolicy.timezone }} {{ health.syncPolicy.windowStart }}–{{ health.syncPolicy.windowEnd }}</span>
      <span class="tel-chip">插件状态：{{ activityStateLabel }}</span>
      <span v-if="remoteSyncSummary" class="tel-chip">
        远程同步：{{ !remoteSyncSummary.enabled ? '未启用' : remoteSyncSummary.hasActiveCommand ? '执行中' : '空闲待命' }}（每 {{ remoteSyncSummary.pollIntervalMinutes }} 分钟<template v-if="remoteSyncSummary.enabled && remoteSyncSummary.nextPollAtMs"> · 下次自动检测 {{ formatTime(remoteSyncSummary.nextPollAtMs) }}</template>）
        <template v-if="remoteSyncSummary.lastCompletedSummary">
          · 上次 {{ remoteSyncSummary.lastCompletedSummary.status }} · 剩余 {{ remoteSyncSummary.lastCompletedSummary.remainingCount }}<template v-if="remoteSyncSummary.lastCompletedSummary.errorCode"> · {{ remoteSyncSummary.lastCompletedSummary.errorCode }}</template>
        </template>
      </span>
      <span class="tel-chip">{{ health.desktopMirrorAvailable ? `桌面副本已连接（${health.desktopMirroredCount} 条）` : '纯 IndexedDB 离线模式' }}</span>
      <span v-if="health.lastSyncError" class="tel-chip is-err">最近错误：{{ health.lastSyncError }}</span>
      <span v-if="health.dataGapDetected" class="tel-chip is-err">数据缺口：{{ health.dataGapReason || '存储受限' }}</span>
    </div>

    <div class="tel-footer">
      <div class="tel-footer-btns">
        <button type="button" class="tel-btn primary" :disabled="syncing" @click="triggerManualSync">
          {{ syncing ? '同步中…' : '立即增量同步' }}
        </button>
        <button type="button" class="tel-btn ghost" :disabled="checkingRemote" @click="triggerRemoteTaskCheck(true)">
          {{ checkingRemote ? '检测中…' : '检测后台拉取任务' }}
        </button>
        <button type="button" class="tel-btn ghost" :disabled="exporting" @click="exportBundle">
          {{ exporting ? '导出中…' : '导出脱敏诊断包' }}
        </button>
        <button type="button" class="tel-btn ghost" :disabled="loading" @click="refreshHealth">刷新状态</button>
      </div>
      <p v-if="message" class="tel-notice" :class="`is-${messageTone}`" role="status">{{ message }}</p>
    </div>
  </section>
</template>

<style scoped>
.tel-card {
  display: flex;
  flex-direction: column;
  gap: 16px;
  border: 1.5px solid #f7d6e6;
  border-radius: 22px;
  background: linear-gradient(180deg, #fffdfd 0%, #fff6fa 100%);
  box-shadow: 0 10px 26px rgba(244, 143, 184, 0.12);
}
.tel-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
}
.tel-title-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 780px;
}
.tel-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.tel-icon-pill {
  width: 26px;
  height: 26px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  font-weight: 700;
  color: #fff;
  background: linear-gradient(135deg, #ff85b5 0%, #ff5c9e 100%);
  box-shadow: 0 4px 10px rgba(255, 92, 158, 0.28);
}
.tel-title-row h2 {
  margin: 0;
  font-size: 18px;
  color: #4f2c42;
}
.tel-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: #846277;
}
.tel-pill {
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}
.tel-pill.is-ok {
  background: #e9f9f0;
  color: #1f7a4c;
  border: 1px solid #c5edd5;
}
.tel-pill.is-warn {
  background: #fff3e6;
  color: #b4600e;
  border: 1px solid #fad8b4;
}
.tel-pill.is-err {
  background: #ffeef2;
  color: #be3b61;
  border: 1px solid #f7c3d3;
}
.tel-config-box {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.86);
  border: 1px solid #f6dbe8;
}
.tel-field-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}
.tel-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  font-weight: 600;
  color: #7c566d;
}
.tel-field input {
  border: 1.5px solid #f3cde0;
  border-radius: 12px;
  padding: 9px 12px;
  font-size: 13px;
  color: #4b2d40;
  background: #fff;
  outline: none;
  transition: border-color 0.16s ease, box-shadow 0.16s ease;
}
.tel-field input:focus {
  border-color: #ff76ae;
  box-shadow: 0 0 0 3px rgba(255, 118, 174, 0.2);
}
.tel-config-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
}
.tel-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 16px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  transition: transform 0.14s ease, box-shadow 0.14s ease, background 0.14s ease;
}
.tel-btn:hover:not(:disabled) {
  transform: translateY(-1px);
}
.tel-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.tel-btn.primary {
  border: none;
  color: #fff;
  background: linear-gradient(135deg, #ff85b5 0%, #ff5c9e 100%);
  box-shadow: 0 6px 14px rgba(255, 92, 158, 0.26);
}
.tel-btn.primary:hover:not(:disabled) {
  box-shadow: 0 8px 18px rgba(255, 92, 158, 0.34);
}
.tel-btn.ghost {
  border: 1.5px solid #f4c8dc;
  color: #b84276;
  background: #fff6fa;
}
.tel-btn.ghost:hover:not(:disabled) {
  background: #ffebf4;
}
.tel-console-link {
  flex-shrink: 0;
}
.tel-stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(145px, 1fr));
  gap: 10px;
}
.tel-stat {
  border: 1px solid #f5d8e6;
  border-radius: 16px;
  padding: 12px 14px;
  background: linear-gradient(180deg, #fffafd 0%, #fff2f8 100%);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.tel-stat span {
  font-size: 12px;
  color: #8b687c;
}
.tel-stat strong {
  font-size: 16px;
  font-weight: 700;
  color: #4f2c42;
}
.tel-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.tel-chip {
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 11.5px;
  color: #7c566d;
  background: #fff;
  border: 1px solid #f5d8e6;
}
.tel-chip code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: #b84276;
}
.tel-chip.is-err {
  color: #be3b61;
  background: #ffeef2;
  border-color: #f7c3d3;
}
.tel-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.tel-footer-btns {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.tel-notice {
  margin: 0;
  font-size: 12.5px;
  font-weight: 500;
}
.tel-notice.is-ok {
  color: #1f7a4c;
}
.tel-notice.is-warn {
  color: #b4600e;
}
.tel-notice.is-err {
  color: #be3b61;
}
</style>
