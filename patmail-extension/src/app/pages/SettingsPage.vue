<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue'
import PageHead from '../../shell/components/PageHead.vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import type { ThemeSelectOption } from '../../shell/components/theme-select'
import { bg } from '../../shell/assets'
import { AVATAR_PRESET_IDS, presetAvatarUrl } from '../../settings/avatar'
import { useAccountAvatar } from '../../settings/use-account-avatar'
import { useAgentConfig } from '../../settings/use-agent-config'
import {
  AGENT_FAILOVER_STATUS_KEY,
  BUILT_IN_MODEL,
  BUILT_IN_VISION_MODEL,
  FALLBACK_AGENT_CONFIG_DEFAULT,
  agentConnectionIssue,
  isBuiltInAgentModel,
  isBuiltInEndpoint,
  isBuiltInFallbackEndpoint,
  isBuiltInPrimaryEndpoint,
  parseAgentEndpoint,
  type AgentConfig,
  type AgentFailoverEvent,
} from '../../agent/config'
import { confirmDialog } from '../dialog'
import { useWriteSwitch } from '../../settings/use-write-switch'
import TelemetrySettingsSection from '../components/TelemetrySettingsSection.vue'
import { sendToBackground } from '../../utils/runtime'
import { MessageType } from '../../shared/message'

const { open, ready, setOpen } = useWriteSwitch()
const { src, presetId, uploadId, uploads, custom, note, signedIn, choosePreset, chooseUpload, upload, removeUpload, clear, openZoom } = useAccountAvatar()
const { config: agentConfig, ready: agentReady, setThinking, save: saveAgent } = useAgentConfig()
const agentEndpoint = ref('')
const agentModel = ref('')
const builtInModel = computed(() => isBuiltInAgentModel({
  baseUrl: agentEndpoint.value.trim().replace(/\/+$/, ''),
  model: agentModel.value.trim(),
}))
const personalKey = ref('')

const fallbackEnabled = ref(FALLBACK_AGENT_CONFIG_DEFAULT.enabled)
const fallbackEndpoint = ref(FALLBACK_AGENT_CONFIG_DEFAULT.baseUrl)
const fallbackModel = ref(FALLBACK_AGENT_CONFIG_DEFAULT.model)
const fallbackKey = ref('')
const builtInFallback = computed(() => isBuiltInFallbackEndpoint(fallbackEndpoint.value))
const builtInFallbackBadge = computed(() => builtInFallback.value ? '内置小米容灾' : '自定义备用')

const primaryModels = ref<string[]>([])
const primaryModelsLoading = ref(false)
const primaryModelsNote = ref('')
const primaryManualModel = ref(false)

const fallbackModels = ref<string[]>([])
const fallbackModelsLoading = ref(false)
const fallbackModelsNote = ref('')
const fallbackManualModel = ref(false)

const lastFailover = ref<AgentFailoverEvent | null>(null)
const modelsInitialized = ref(false)

watch(() => agentConfig.value?.baseUrl, (next, previous) => {
  agentEndpoint.value = next ?? ''
  if (previous !== undefined) personalKey.value = ''
}, { immediate: true })
watch(() => agentConfig.value?.model, next => { agentModel.value = next ?? '' }, { immediate: true })
watch(() => agentConfig.value?.fallback, (next, previous) => {
  const fb = next ?? FALLBACK_AGENT_CONFIG_DEFAULT
  fallbackEnabled.value = fb.enabled
  fallbackEndpoint.value = fb.baseUrl
  fallbackModel.value = fb.model
  if (previous !== undefined && previous?.baseUrl !== fb.baseUrl) fallbackKey.value = ''
}, { immediate: true, deep: true })

function buildModelOptions(
  loaded: string[],
  current: string,
  defaultModel: string,
  isDefaultEndpoint: boolean
): Array<ThemeSelectOption & { value: string }> {
  const options: Array<ThemeSelectOption & { value: string }> = []
  const seen = new Set<string>()
  const push = (id: string, badge?: string, tone?: 'site' | 'diy') => {
    const trimmed = id.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    options.push({ value: trimmed, label: trimmed, ...(badge ? { badge } : {}), ...(tone ? { tone } : {}) })
  }
  for (const id of loaded) {
    const isDefault = isDefaultEndpoint && id === defaultModel
    push(id, isDefault ? '默认兜底' : undefined, isDefault ? 'site' : undefined)
  }
  if (isDefaultEndpoint && !seen.has(defaultModel)) {
    push(defaultModel, '默认兜底', 'site')
  }
  if (current.trim() && !seen.has(current.trim())) {
    push(current.trim(), '当前', 'diy')
  }
  return options
}

const primaryModelOptions = computed(() =>
  buildModelOptions(
    primaryModels.value,
    agentModel.value,
    BUILT_IN_MODEL,
    isBuiltInPrimaryEndpoint(agentEndpoint.value)
  )
)

const fallbackModelOptions = computed(() =>
  buildModelOptions(
    fallbackModels.value,
    fallbackModel.value,
    BUILT_IN_VISION_MODEL,
    isBuiltInFallbackEndpoint(fallbackEndpoint.value)
  )
)

async function refreshModels(target: 'primary' | 'fallback', silent = false): Promise<void> {
  const isFallback = target === 'fallback'
  const loading = isFallback ? fallbackModelsLoading : primaryModelsLoading
  const noteRef = isFallback ? fallbackModelsNote : primaryModelsNote
  const listRef = isFallback ? fallbackModels : primaryModels
  const baseUrl = (isFallback ? fallbackEndpoint.value : agentEndpoint.value).trim().replace(/\/+$/, '')
  const apiKey = (isFallback ? fallbackKey.value : personalKey.value).trim()
  if (!parseAgentEndpoint(baseUrl)) {
    if (!silent) noteRef.value = '请先填写合法的模型地址。'
    return
  }
  if (loading.value) return
  loading.value = true
  if (!silent) noteRef.value = ''
  try {
    const response = await sendToBackground({
      type: MessageType.AgentChat,
      payload: {
        action: 'models',
        target,
        baseUrl,
        ...(apiKey ? { apiKey } : {}),
      }
    }, 15_000)
    if (!response || response.type !== MessageType.AgentChatResult) {
      noteRef.value = '模型列表拉取失败，已使用默认兜底。'
      return
    }
    if (!response.payload.ok) {
      noteRef.value = isFallback
        ? `备用模型列表拉取失败，已使用默认兜底（${response.payload.error.message}）`
        : `模型列表拉取失败，已使用默认兜底（${response.payload.error.message}）`
      return
    }
    const fetched = response.payload.data.models ?? []
    listRef.value = fetched
    if (fetched.length === 0) {
      noteRef.value = '接口未返回模型列表，已保留默认兜底。'
    } else {
      noteRef.value = `已热载 ${fetched.length} 个模型`
    }
  } catch {
    noteRef.value = '模型列表拉取失败，已使用默认兜底。'
  } finally {
    loading.value = false
  }
}

watch(agentConfig, config => {
  if (!config || modelsInitialized.value) return
  modelsInitialized.value = true
  void refreshModels('primary', true)
  void refreshModels('fallback', true)
}, { immediate: true })
const file = ref<HTMLInputElement | null>(null)
const presets = AVATAR_PRESET_IDS.map(id => ({ id, src: presetAvatarUrl(id) }))
/** 右侧大图预览：鼠标停在某张上就先看这张，移开回到当前头像。 */
const previewSrc = ref('')
const bigSrc = computed(() => previewSrc.value || src.value)
const previewCaption = computed(() => {
  if (previewSrc.value) return '鼠标停的这张 · 点一下放大，单击选用'
  if (uploadId.value) return '当前头像 · 上传的图 · 点一下放大'
  if (presetId.value) return '当前头像 · 系统预存的 · 点一下放大'
  return '当前头像 · 这台浏览器抽到的默认 · 点一下放大'
})

const PROBE_KEY = 'patmail.agent.probe.v1'
const FALLBACK_PROBE_KEY = 'patmail.agent.probe.fallback.v1'

interface ProbeMark { ok: boolean; at: string; detail: string }

const agentNote = ref('')
const agentBusy = ref(false)
const fallbackBusy = ref(false)
const probe = ref<ProbeMark | null>(null)
const fallbackProbe = ref<ProbeMark | null>(null)

function readFailoverEvent(value: unknown): AgentFailoverEvent | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (
    typeof record.at !== 'string' ||
    typeof record.fromModel !== 'string' ||
    typeof record.toModel !== 'string'
  ) return null
  const at = record.at.slice(0, 40)
  if (Number.isNaN(Date.parse(at))) return null
  return {
    at,
    fromModel: record.fromModel.slice(0, 200),
    fromBaseUrl: typeof record.fromBaseUrl === 'string' ? record.fromBaseUrl.slice(0, 300) : '',
    toModel: record.toModel.slice(0, 200),
    toBaseUrl: typeof record.toBaseUrl === 'string' ? record.toBaseUrl.slice(0, 300) : '',
    reason: typeof record.reason === 'string' ? record.reason.slice(0, 200) : '',
  }
}

async function onSaveAgent(): Promise<void> {
  const stored = agentConfig.value
  if (!stored || agentBusy.value || fallbackBusy.value) return
  const baseUrl = agentEndpoint.value.trim().replace(/\/+$/, '')
  const model = agentModel.value.trim()
  const apiKey = personalKey.value.trim() || (baseUrl === stored.baseUrl ? stored.apiKey : '')

  const storedFb = stored.fallback ?? FALLBACK_AGENT_CONFIG_DEFAULT
  const fbBaseUrl = fallbackEndpoint.value.trim().replace(/\/+$/, '')
  const fbModel = fallbackModel.value.trim()
  const fbApiKey = fallbackKey.value.trim() || (fbBaseUrl === storedFb.baseUrl ? storedFb.apiKey : '')
  const fbConfig = {
    enabled: fallbackEnabled.value,
    baseUrl: fbBaseUrl,
    model: fbModel,
    apiKey: fbApiKey,
    ...(fbBaseUrl ? { approvedEndpoint: fbBaseUrl } : {}),
  }

  const next: AgentConfig = {
    ...stored,
    baseUrl,
    model,
    apiKey,
    approvedEndpoint: baseUrl,
    fallback: fbConfig,
  }
  const issue = agentConnectionIssue(next)
  if (issue || !model) {
    agentNote.value = issue || '请填写主模型名称。'
    return
  }

  if (fbConfig.enabled) {
    const fbAsAgent: AgentConfig = {
      baseUrl: fbBaseUrl,
      model: fbModel,
      apiKey: fbApiKey,
      maxTokens: stored.maxTokens,
      thinking: stored.thinking,
      approvedEndpoint: fbBaseUrl,
    }
    const fbIssue = agentConnectionIssue(fbAsAgent)
    if (fbIssue || !fbModel) {
      agentNote.value = `备用模型：${fbIssue || '请填写备用模型名称。'}`
      return
    }
  }

  const customEndpoints: string[] = []
  if (!isBuiltInEndpoint(baseUrl)) customEndpoints.push(baseUrl)
  if (fbConfig.enabled && !isBuiltInEndpoint(fbBaseUrl) && fbBaseUrl !== baseUrl) customEndpoints.push(fbBaseUrl)

  agentBusy.value = true
  try {
    if (customEndpoints.length > 0 && !await confirmDialog({
      title: '确认模型数据接收方',
      message: `助手会将对话和所选业务工具结果发送至 ${customEndpoints.join('、')}。请确认这些地址获准处理数据。`,
      confirmLabel: '确认并保存',
    })) return
    const primaryChanged = baseUrl !== stored.baseUrl || model !== stored.model
    const fallbackChanged = fbBaseUrl !== storedFb.baseUrl || fbModel !== storedFb.model || fbConfig.enabled !== storedFb.enabled
    await saveAgent(next)
    personalKey.value = ''
    fallbackKey.value = ''
    if (primaryChanged) probe.value = null
    if (fallbackChanged) fallbackProbe.value = null
    agentNote.value = '已保存主备模型配置。'
  } catch {
    agentNote.value = '模型配置保存失败。'
  } finally {
    agentBusy.value = false
  }
}

function readProbe(value: unknown): ProbeMark | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (typeof record.ok !== 'boolean' || typeof record.at !== 'string') return null
  const at = record.at.slice(0, 40)
  if (Number.isNaN(Date.parse(at))) return null
  return { ok: record.ok, at, detail: typeof record.detail === 'string' ? record.detail.slice(0, 200) : '' }
}

function formatProbeTime(iso: string): string {
  const date = new Date(iso)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

if (typeof chrome !== 'undefined' && chrome.storage?.local) {
  void chrome.storage.local.get([PROBE_KEY, FALLBACK_PROBE_KEY, AGENT_FAILOVER_STATUS_KEY]).then(stored => {
    probe.value = readProbe(stored[PROBE_KEY])
    fallbackProbe.value = readProbe(stored[FALLBACK_PROBE_KEY])
    lastFailover.value = readFailoverEvent(stored[AGENT_FAILOVER_STATUS_KEY])
  }).catch(() => {})
  if (chrome.storage.onChanged) {
    const onFailoverChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'local' || !(AGENT_FAILOVER_STATUS_KEY in changes)) return
      lastFailover.value = readFailoverEvent(changes[AGENT_FAILOVER_STATUS_KEY]?.newValue)
    }
    chrome.storage.onChanged.addListener(onFailoverChanged)
    onScopeDispose(() => chrome.storage.onChanged.removeListener(onFailoverChanged))
  }
}

const probeText = computed(() => {
  if (agentBusy.value) return '正在检测…'
  if (!probe.value) return '还没检测过'
  const when = `上次检测 ${formatProbeTime(probe.value.at)}`
  return probe.value.detail ? `${when}，${probe.value.detail}` : when
})

const lampKind = computed(() => {
  if (agentBusy.value) return 'busy'
  if (!probe.value) return 'idle'
  return probe.value.ok ? 'ok' : 'bad'
})

const fallbackProbeText = computed(() => {
  if (fallbackBusy.value) return '正在检测备用…'
  if (!fallbackProbe.value) return '还没检测过'
  const when = `上次检测 ${formatProbeTime(fallbackProbe.value.at)}`
  return fallbackProbe.value.detail ? `${when}，${fallbackProbe.value.detail}` : when
})

const fallbackLampKind = computed(() => {
  if (!fallbackEnabled.value) return 'idle'
  if (fallbackBusy.value) return 'busy'
  if (!fallbackProbe.value) return 'idle'
  return fallbackProbe.value.ok ? 'ok' : 'bad'
})

function lampLabel(kind: string): string {
  if (kind === 'ok') return '连通'
  if (kind === 'bad') return '异常'
  if (kind === 'busy') return '检测中'
  return '待检测'
}

async function rememberProbe(mark: ProbeMark, key = PROBE_KEY): Promise<void> {
  if (key === FALLBACK_PROBE_KEY) fallbackProbe.value = mark
  else probe.value = mark
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return
  await chrome.storage.local.set({ [key]: mark })
}

function onThinking(event: Event): void {
  const thinking = (event.target as HTMLInputElement).checked
  void setThinking(thinking).catch(() => {
    agentNote.value = '思考模式没有保存。'
  })
}

async function onAgentTest(): Promise<void> {
  if (agentBusy.value) return
  agentBusy.value = true
  const at = new Date().toISOString()
  try {
    const response = await sendToBackground({ type: MessageType.AgentChat, payload: { action: 'probe', message: '你好', target: 'primary' } }, 120_000)
    if (!response || response.type !== MessageType.AgentChatResult) {
      await rememberProbe({ ok: false, at, detail: response?.type === MessageType.Error ? response.payload.message : '后台没有响应。' })
      return
    }
    if (response.payload.ok) {
      const model = response.payload.data.model.trim()
      await rememberProbe({ ok: true, at, detail: model ? `接通 ${model}` : '' })
    } else await rememberProbe({ ok: false, at, detail: response.payload.error.message })
  } catch (error) {
    await rememberProbe({ ok: false, at, detail: error instanceof Error ? error.message : '检测没有完成。' })
  } finally {
    agentBusy.value = false
  }
}

async function onFallbackTest(): Promise<void> {
  if (fallbackBusy.value) return
  fallbackBusy.value = true
  const at = new Date().toISOString()
  try {
    const response = await sendToBackground({ type: MessageType.AgentChat, payload: { action: 'probe', message: '你好', target: 'fallback' } }, 120_000)
    if (!response || response.type !== MessageType.AgentChatResult) {
      await rememberProbe({ ok: false, at, detail: response?.type === MessageType.Error ? response.payload.message : '后台没有响应。' }, FALLBACK_PROBE_KEY)
      return
    }
    if (response.payload.ok) {
      const model = response.payload.data.model.trim()
      await rememberProbe({ ok: true, at, detail: model ? `接通 ${model}` : '' }, FALLBACK_PROBE_KEY)
    } else await rememberProbe({ ok: false, at, detail: response.payload.error.message }, FALLBACK_PROBE_KEY)
  } catch (error) {
    await rememberProbe({ ok: false, at, detail: error instanceof Error ? error.message : '检测没有完成。' }, FALLBACK_PROBE_KEY)
  } finally {
    fallbackBusy.value = false
  }
}

function onToggle(event: Event): void {
  void setOpen((event.target as HTMLInputElement).checked)
}

async function onFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const picked = input.files?.[0]
  input.value = ''
  if (!picked) return
  try {
    await upload(picked)
  } catch (error) {
    note.value = error instanceof Error ? error.message : '头像没有保存。'
  }
}

async function onRemove(id: string): Promise<void> {
  const ok = await confirmDialog({
    title: '删除上传的头像',
    message: '删掉之后不能再选用这张。系统预存的头像不会被删。',
    confirmLabel: '删除'
  })
  if (!ok) return
  await removeUpload(id)
}

async function run(action: () => Promise<void>): Promise<void> {
  try {
    await action()
  } catch (error) {
    note.value = error instanceof Error ? error.message : '头像没有保存。'
  }
}
</script>

<template>
  <PageHead title="系统设置" desc="头像和写开关都在这里。" :art="bg('今天也要高效发文.png')" />
  <section class="card avatar-panel">
    <h2>头像</h2>
    <p class="hint">还没单独设过头像时，用这台浏览器从 20 张里抽到的一张。上传的图片会按画面自动居中裁成正方形，留在这台浏览器里，出现在下面，之后还能再选。单击选用，双击放大。上传的可以删，系统预存的 20 张不能删。</p>
    <div class="avatar-layout">
      <div class="avatar-main">
        <div class="avatar-actions">
          <button type="button" class="primary" :disabled="!signedIn" @click="file?.click()">上传图片</button>
          <button type="button" :disabled="!signedIn || !uploadId" @click="run(() => onRemove(uploadId))">删除</button>
          <button type="button" :disabled="!signedIn || !custom" @click="run(clear)">恢复默认</button>
          <input ref="file" type="file" accept="image/jpeg,image/png,image/webp,image/gif" hidden @change="onFile" />
          <p>{{ signedIn ? (note || '可以从下面挑一张，也可以上传自己的图片。当前是上传的图时，可以点「删除」。单击选用，点右边大图放大。') : '先连上 EASY 并确认登录人，才能换成这个账号自己的头像。右边大图仍可以点开放大。' }}</p>
        </div>
        <div class="avatar-grid" @mouseleave="previewSrc = ''">
          <div v-for="item in uploads" :key="item.id" class="upload-slot">
            <button type="button" class="uploaded" :class="{ on: uploadId === item.id }" :aria-label="`上传的头像 ${item.id}`" @mouseenter="previewSrc = item.image" @click="signedIn && run(() => chooseUpload(item.id))" @dblclick.stop="openZoom(item.image)">
              <img :src="item.image" alt="" />
            </button>
            <button type="button" class="upload-remove" :disabled="!signedIn" aria-label="删除这张上传的头像" @click.stop="run(() => onRemove(item.id))" @dblclick.stop>×</button>
          </div>
          <button v-for="(item, index) in presets" :key="item.id" type="button" :class="{ on: presetId === item.id }" :aria-label="`头像 ${index + 1}`" @mouseenter="previewSrc = item.src" @click="signedIn && run(() => choosePreset(item.id))" @dblclick.stop="openZoom(item.src)">
            <img :src="item.src" alt="" />
          </button>
        </div>
      </div>
      <aside class="avatar-preview">
        <button type="button" class="avatar-preview-open" :disabled="!bigSrc" aria-label="放大头像" @click="openZoom(previewSrc || undefined)">
          <img v-if="bigSrc" class="avatar-face" :src="bigSrc" alt="" />
        </button>
        <p class="hint">{{ previewCaption }}</p>
      </aside>
    </div>
  </section>
  <section class="card write-switch-card">
    <div class="write-switch-head">
      <div class="write-switch-title">
        <h2>全局写开关</h2>
        <span class="write-switch-badge" :class="!ready ? 'loading' : open ? 'on' : 'off'">
          {{ !ready ? '读取中' : open ? '已开启' : '已关闭' }}
        </span>
      </div>
      <p class="write-switch-sub">全插件共用的写入总闸，控制所有工作流向 EASY 及外部系统执行写入；发文并发数已移至「PCT 提醒」与「文件管理」页面。</p>
    </div>
    <div class="write-switch-bar" :class="{ 'is-open': ready && open }">
      <div class="write-switch-copy">
        <strong v-if="!ready">正在读取全局写开关状态…</strong>
        <strong v-else-if="open">允许执行写入操作</strong>
        <strong v-else>当前为只读保护模式</strong>
        <p v-if="!ready" class="hint">请稍候，状态同步完成后即可切换。</p>
        <p v-else-if="open" class="hint">已开启全局写入权限。允许各工作流向 EASY 及外部系统执行写入（创建发文、保存草稿、提交审核、保存查询模板等）。</p>
        <p v-else class="hint">已关闭全局写入权限。所有工作流仅允许只读查询与预览，写入操作将被后台安全拦截。</p>
      </div>
      <label class="write-switch-toggle">
        <input type="checkbox" role="switch" aria-label="全局写开关" :checked="open" :disabled="!ready" @change="onToggle" />
        <span class="write-switch-track" aria-hidden="true">
          <span class="write-switch-thumb"></span>
        </span>
        <span class="write-switch-state">{{ open ? '开启' : '关闭' }}</span>
      </label>
    </div>
  </section>
  <section class="card agent-settings">
    <div class="agent-settings-head">
      <div class="agent-settings-title">
        <h2>AI 助手</h2>
        <span class="agent-badge" :class="{ custom: !builtInModel }">{{ builtInModel ? '内置默认模型' : '自定义端点' }}</span>
        <span class="agent-badge fallback-badge" :class="{ off: !fallbackEnabled }">{{ fallbackEnabled ? '容灾已开启' : '容灾已关闭' }}</span>
      </div>
      <p>内置 Qwen 模型已默认批准，通过明文 HTTP 连接；主模型失效时自动避退至右侧备用模型（默认内置小米 MiMo）。模型名称支持热载下拉并保留默认兜底，自定义端点需单独确认。</p>
    </div>
    <form v-if="agentConfig" class="agent-settings-form-wrap" @submit.prevent="onSaveAgent">
      <div class="agent-cards-stage">
        <div class="agent-model-card primary">
          <div class="agent-card-head">
            <div class="agent-card-title">
              <span class="agent-role-pill primary">主</span>
              <h3>主模型</h3>
              <span class="agent-badge" :class="{ custom: !builtInModel }">{{ builtInModel ? '内置默认' : '自定义端点' }}</span>
            </div>
            <span class="agent-card-state" :class="lampKind">
              <span class="agent-lamp" :class="lampKind" aria-hidden="true"></span>
              <span>{{ lampLabel(lampKind) }}</span>
            </span>
          </div>
          <div class="agent-fields">
            <label class="agent-field agent-field-wide">
              <span>模型地址</span>
              <input v-model="agentEndpoint" type="url" maxlength="300" placeholder="https://model.example/v1" @blur="refreshModels('primary', true)" />
            </label>
            <div class="agent-field">
              <div class="agent-model-head">
                <span>模型名称</span>
                <span class="agent-model-tools">
                  <button type="button" class="agent-mini-btn" :disabled="primaryModelsLoading" @click="refreshModels('primary')">{{ primaryModelsLoading ? '拉取中…' : '刷新' }}</button>
                  <button type="button" class="agent-mini-btn" @click="primaryManualModel = !primaryManualModel">{{ primaryManualModel ? '选列表' : '手动' }}</button>
                </span>
              </div>
              <input v-if="primaryManualModel" v-model="agentModel" maxlength="200" :placeholder="BUILT_IN_MODEL" />
              <ThemeSelect
                v-else
                v-model="agentModel"
                :options="primaryModelOptions"
                :value-label="agentModel"
                :disabled="primaryModelOptions.length === 0"
                placeholder="选择主模型"
                aria-label="主模型名称"
              />
              <small v-if="primaryModelsNote" class="agent-model-note">{{ primaryModelsNote }}</small>
            </div>
            <label class="agent-field">
              <span>个人 API Key</span>
              <input v-model="personalKey" type="password" maxlength="200" autocomplete="off" :placeholder="builtInModel ? '留空则使用内置默认 Key' : '留空则沿用已保存的 Key'" />
            </label>
          </div>
          <div class="agent-card-footer">
            <button type="button" class="probe" :disabled="agentBusy" @click="onAgentTest">{{ agentBusy ? '正在检测…' : '检测连通' }}</button>
            <div class="agent-probe-status" :class="lampKind">
              <span class="agent-lamp" :class="lampKind" aria-hidden="true"></span>
              <p class="agent-probe-meta" v-hint.clip="probeText">{{ probeText }}</p>
            </div>
          </div>
        </div>

        <div class="agent-route-bridge" :class="{ off: !fallbackEnabled }" v-hint="fallbackEnabled ? '主模型不可用时（网络故障、超时、5xx、429 等）自动避退至右侧备用模型。' : '自动避退已关闭，仅使用左侧主模型。'">
          <span class="agent-route-line" aria-hidden="true"></span>
          <span class="agent-route-pill">
            <svg class="agent-route-arrow" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.5 8h10M9 4.5 12.5 8 9 11.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>{{ fallbackEnabled ? '失效避退' : '已关闭' }}</span>
          </span>
          <span class="agent-route-line" aria-hidden="true"></span>
        </div>

        <div class="agent-model-card fallback" :class="{ off: !fallbackEnabled }">
          <div class="agent-card-head">
            <div class="agent-card-title">
              <span class="agent-role-pill fallback">备</span>
              <h3>备用模型</h3>
              <span class="agent-badge" :class="{ custom: !builtInFallback }">{{ builtInFallbackBadge }}</span>
            </div>
            <label class="agent-failover-toggle">
              <input v-model="fallbackEnabled" type="checkbox" />
              <span>启用自动避退</span>
            </label>
          </div>
          <div class="agent-fields">
            <label class="agent-field agent-field-wide">
              <span>备用模型地址</span>
              <input v-model="fallbackEndpoint" :disabled="!fallbackEnabled" type="url" maxlength="300" placeholder="https://api.xiaomimimo.com/v1" @blur="refreshModels('fallback', true)" />
            </label>
            <div class="agent-field">
              <div class="agent-model-head">
                <span>备用模型名称</span>
                <span class="agent-model-tools">
                  <button type="button" class="agent-mini-btn" :disabled="!fallbackEnabled || fallbackModelsLoading" @click="refreshModels('fallback')">{{ fallbackModelsLoading ? '拉取中…' : '刷新' }}</button>
                  <button type="button" class="agent-mini-btn" :disabled="!fallbackEnabled" @click="fallbackManualModel = !fallbackManualModel">{{ fallbackManualModel ? '选列表' : '手动' }}</button>
                </span>
              </div>
              <input v-if="fallbackManualModel" v-model="fallbackModel" :disabled="!fallbackEnabled" maxlength="200" :placeholder="BUILT_IN_VISION_MODEL" />
              <ThemeSelect
                v-else
                v-model="fallbackModel"
                :options="fallbackModelOptions"
                :value-label="fallbackModel"
                :disabled="!fallbackEnabled || fallbackModelOptions.length === 0"
                placeholder="选择备用模型"
                aria-label="备用模型名称"
              />
              <small v-if="fallbackModelsNote" class="agent-model-note">{{ fallbackModelsNote }}</small>
            </div>
            <label class="agent-field">
              <span>备用 API Key</span>
              <input v-model="fallbackKey" :disabled="!fallbackEnabled" type="password" maxlength="200" autocomplete="off" :placeholder="builtInFallback ? '留空则使用内置默认 Key' : '留空则沿用已保存的 Key'" />
            </label>
          </div>
          <div class="agent-card-footer">
            <button type="button" class="probe" :disabled="!fallbackEnabled || fallbackBusy" @click="onFallbackTest">{{ fallbackBusy ? '检测中…' : '检测备用' }}</button>
            <div class="agent-probe-status" :class="fallbackLampKind">
              <span class="agent-lamp" :class="fallbackLampKind" aria-hidden="true"></span>
              <p class="agent-probe-meta" v-hint.clip="fallbackProbeText">{{ fallbackProbeText }}</p>
            </div>
          </div>
        </div>
      </div>

      <div class="agent-settings-footer">
        <div class="agent-settings-actions">
          <button type="submit" class="agent-save" :disabled="agentBusy || fallbackBusy">{{ builtInModel && (!fallbackEnabled || builtInFallback) ? '保存模型配置' : '保存并批准端点' }}</button>
          <label class="agent-think" v-hint="'打开后模型先思考再回答，等待时显示「正在思考」，勾选立即生效。关掉则直接回答，显示「正在回复」。'">
            <input :checked="agentConfig.thinking" :disabled="agentBusy" type="checkbox" @change="onThinking" />
            <span>思考模式</span>
          </label>
        </div>
        <div class="agent-footer-notes">
          <span v-if="lastFailover" class="agent-failover-event" v-hint.clip="lastFailover.reason">
            最近避退 {{ formatProbeTime(lastFailover.at) }}：{{ lastFailover.fromModel }} → {{ lastFailover.toModel }}
          </span>
          <p v-if="agentNote" class="hint agent-note">{{ agentNote }}</p>
        </div>
      </div>
    </form>
    <p v-else-if="!agentReady" class="hint">正在读取 AI 助手配置。</p>
    <p v-else class="hint">AI 助手配置没有读到。重新打开这一页再试。</p>
  </section>

  <TelemetrySettingsSection />
</template>
