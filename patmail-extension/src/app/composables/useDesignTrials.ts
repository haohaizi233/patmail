// Vue composable wiring Phase 14.8 controlled sandbox trials to trusted scope & personal designs.
// Strictly ZERO writes to IndexedDB, localStorage, chrome.storage, telemetry, recovery, or catalog-store.

import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import {
  isKnowledgeOceanTrialsEnabled,
  subscribeKnowledgeOceanGateChange,
} from '../../knowledge-ocean/explorer-gate'
import type { DesignHead, DesignVersion } from '../../workflow/designs/contracts'
import type { DesignRepository } from '../../workflow/designs/repository'
import { isSessionScopeValid, type TrustedDesignScope } from '../../workflow/designs/scope'
import { getAuthoritativeDesignCatalog } from '../../workflow/designs/validation'
import { compileDesignVersionToTrialPlan } from '../../workflow/trials/compiler'
import type {
  TrialGraphLocateTarget,
  TrialManualPrompt,
  TrialPlan,
  TrialRunSummary,
} from '../../workflow/trials/contracts'
import {
  checkTrialInputPrivacyWarnings,
  computeTrialInputDigest,
  getTrialFixtureById,
  SYNTHETIC_CSV_BASIC_VALUE,
  type TrialPrivacyWarning,
} from '../../workflow/trials/fixtures'
import { checkValueBudget, TRIAL_LIMITS, utf8ByteLength } from '../../workflow/trials/limits'
import { subscribeDesignInvalidation } from '../../workflow/designs/sync-channel'
import { createTrialReviewAuthority } from '../workflow-trials/review-authority'
import { startControlledTrial, type ActiveTrialHandle, type TrialRunSnapshot } from '../workflow-trials/runner'
import { createTrialNonce, type TrialSandboxTransport } from '../workflow-trials/sandbox-host'

export interface UseDesignTrialsOptions {
  readonly trustedScope: Ref<TrustedDesignScope | null>
  readonly scopeEpoch: Ref<number>
  readonly telemetryEpoch: Ref<string>
  readonly activeRoute?: Ref<string>
  readonly repo: DesignRepository
  readonly createTransport?: (args: { runId: string; channelNonce: string }) => TrialSandboxTransport
}

export function useDesignTrials(options: UseDesignTrialsOptions) {
  const authority = createTrialReviewAuthority()
  const trialsEnabled = ref(isKnowledgeOceanTrialsEnabled())
  const drawerOpen = ref(false)
  const loadingPlan = ref(false)
  const phase = ref<'review' | 'running' | 'result'>('review')
  const activeHead = ref<DesignHead | null>(null)
  const activeVersion = ref<DesignVersion | null>(null)
  const plan = ref<TrialPlan | null>(null)
  const rawInputs = ref<Record<string, string>>({})
  const selectedFixtureId = ref<string>('synthetic-csv-basic-v1')
  const humanConfirmed = ref(false)
  const activeTicketId = ref('')
  const activeRunNonce = ref('')
  const errorMessage = ref('')
  const submitting = ref(false)
  const snapshot = ref<TrialRunSnapshot | null>(null)
  const manualPrompt = ref<TrialManualPrompt | null>(null)
  const lastSummary = ref<TrialRunSummary | null>(null)

  let activeHandle: ActiveTrialHandle | null = null
  let openedScope: TrustedDesignScope | null = null
  let openedScopeEpoch = 0
  let openedTelemetryEpoch = ''
  let gateUnsub: (() => void) | null = null
  let syncUnsub: (() => void) | null = null
  let coordChannel: BroadcastChannel | null = null
  const tabId = createTrialNonce().slice(0, 12)

  const parsedRuntimeInputs = computed<{
    ok: boolean
    values: Record<string, unknown>
    fieldErrors: Record<string, string>
  }>(() => {
    const p = plan.value
    const values: Record<string, unknown> = {}
    const fieldErrors: Record<string, string> = {}
    if (!p) return { ok: false, values, fieldErrors }
    for (const inp of p.inputs) {
      const text = rawInputs.value[inp.name] ?? ''
      if (!text.trim()) {
        if (inp.required) {
          fieldErrors[inp.name] = `请填写合成输入「${inp.label || inp.name}」。`
        } else {
          values[inp.name] = ''
        }
        continue
      }
      if (inp.type === 'string') {
        if (utf8ByteLength(text) > TRIAL_LIMITS.maxInputBytes) {
          fieldErrors[inp.name] = `「${inp.label || inp.name}」超过大小上限（最大 ${Math.floor(TRIAL_LIMITS.maxInputBytes / 1024)} KiB）。`
        } else {
          values[inp.name] = text
        }
      } else if (inp.type === 'number' || inp.type === 'integer') {
        const num = Number(text)
        if (!Number.isFinite(num) || (inp.type === 'integer' && !Number.isInteger(num))) {
          fieldErrors[inp.name] = `「${inp.label || inp.name}」必须是有效${inp.type === 'integer' ? '整数' : '数字'}。`
        } else {
          values[inp.name] = num
        }
      } else if (inp.type === 'boolean') {
        if (text === 'true' || text === 'false') {
          values[inp.name] = text === 'true'
        } else {
          fieldErrors[inp.name] = `「${inp.label || inp.name}」必须是 true 或 false。`
        }
      } else {
        try {
          const parsed = JSON.parse(text) as unknown
          if (inp.type === 'array' && !Array.isArray(parsed)) {
            fieldErrors[inp.name] = `「${inp.label || inp.name}」必须是 JSON 数组。`
          } else {
            const err = checkValueBudget(parsed, TRIAL_LIMITS.maxInputBytes)
            if (err) fieldErrors[inp.name] = err.message
            else values[inp.name] = parsed
          }
        } catch {
          fieldErrors[inp.name] = `「${inp.label || inp.name}」不是合法 JSON。`
        }
      }
    }
    return { ok: Object.keys(fieldErrors).length === 0, values, fieldErrors }
  })

  const privacyWarnings = computed<TrialPrivacyWarning[]>(() => {
    if (!parsedRuntimeInputs.value.ok) return []
    return checkTrialInputPrivacyWarnings(parsedRuntimeInputs.value.values)
  })

  const isRunning = computed(
    () =>
      snapshot.value?.status === 'running' ||
      snapshot.value?.status === 'waiting_confirmation' ||
      snapshot.value?.status === 'ready',
  )

  const canStart = computed(
    () =>
      trialsEnabled.value &&
      Boolean(options.trustedScope.value) &&
      Boolean(plan.value?.runnable) &&
      parsedRuntimeInputs.value.ok &&
      humanConfirmed.value &&
      !submitting.value &&
      !isRunning.value,
  )

  function isScopeStillActive(expectedScope: TrustedDesignScope, expectedEpoch: number, expectedTelemetryEpoch: string): boolean {
    if (!isKnowledgeOceanTrialsEnabled()) return false
    if (!isSessionScopeValid(expectedScope, options.trustedScope.value)) return false
    if (options.scopeEpoch.value !== expectedEpoch) return false
    if (options.telemetryEpoch.value !== expectedTelemetryEpoch) return false
    return true
  }

  function clearAllTrialState(reason = ''): void {
    if (activeHandle) {
      activeHandle.revoke(reason || '会话或开关变化，试运行已撤销并清理。')
      activeHandle = null
    }
    authority.invalidateAll()
    drawerOpen.value = false
    loadingPlan.value = false
    phase.value = 'review'
    activeHead.value = null
    activeVersion.value = null
    plan.value = null
    rawInputs.value = {}
    humanConfirmed.value = false
    activeTicketId.value = ''
    activeRunNonce.value = ''
    submitting.value = false
    snapshot.value = null
    manualPrompt.value = null
    lastSummary.value = null
    openedScope = null
    errorMessage.value = reason
  }

  function reissueTicketIfReady(): void {
    authority.invalidateAll()
    activeTicketId.value = ''
    activeRunNonce.value = ''
    const scope = options.trustedScope.value
    const p = plan.value
    const h = activeHead.value
    if (!scope || !p || !h || !p.runnable || !parsedRuntimeInputs.value.ok || !humanConfirmed.value) return
    const cat = getAuthoritativeDesignCatalog()
    const runNonce = createTrialNonce()
    const ticketId = authority.issueTicket({
      scopeKey: scope.scopeKey,
      sessionEpoch: options.scopeEpoch.value,
      connectionVersion: scope.connectionVersion,
      telemetryEpoch: options.telemetryEpoch.value,
      designId: p.designId,
      designVersion: p.designVersion,
      designRevision: p.designRevision,
      contentDigest: p.contentDigest,
      graphContentId: p.source.graphContentId,
      catalogSignature: cat.registrySignature,
      rulesVersion: cat.rulesVersion,
      policyVersion: p.policyVersion,
      inputDigest: computeTrialInputDigest(parsedRuntimeInputs.value.values),
      runNonce,
    })
    activeTicketId.value = ticketId
    activeRunNonce.value = runNonce
  }

  function populateDefaultSyntheticInputs(compiled: TrialPlan): void {
    const next: Record<string, string> = {}
    for (const inp of compiled.inputs) {
      if (inp.type === 'string') {
        next[inp.name] = SYNTHETIC_CSV_BASIC_VALUE
      } else if (inp.type === 'array') {
        const fx = getTrialFixtureById('synthetic-easy-records-v1')
        next[inp.name] = JSON.stringify(fx?.sampleValue ?? [], null, 2)
      } else if (inp.type === 'boolean') {
        next[inp.name] = 'false'
      } else if (inp.type === 'number' || inp.type === 'integer') {
        next[inp.name] = '0'
      } else {
        next[inp.name] = '{}'
      }
    }
    rawInputs.value = next
    selectedFixtureId.value = 'synthetic-csv-basic-v1'
  }

  async function openTrialForDesign(designId: string): Promise<void> {
    if (!isKnowledgeOceanTrialsEnabled()) {
      errorMessage.value = '试运行功能当前未开启。'
      return
    }
    const scope = options.trustedScope.value
    if (!scope) {
      errorMessage.value = '请先登录有效的知易通账号后再发起试运行。'
      return
    }
    if (activeHandle) {
      activeHandle.cancel('启动新的试运行审阅，已取消上一个任务。')
      activeHandle = null
    }
    authority.invalidateAll()
    openedScope = scope
    openedScopeEpoch = options.scopeEpoch.value
    openedTelemetryEpoch = options.telemetryEpoch.value
    drawerOpen.value = true
    loadingPlan.value = true
    phase.value = 'review'
    humanConfirmed.value = false
    errorMessage.value = ''
    snapshot.value = null
    manualPrompt.value = null
    lastSummary.value = null

    try {
      const loaded = await options.repo.load(scope, designId)
      if (!isScopeStillActive(scope, openedScopeEpoch, openedTelemetryEpoch)) return
      if (!loaded.ok) {
        plan.value = null
        errorMessage.value = loaded.message
        return
      }
      if (!loaded.data.head || !loaded.data.version) {
        plan.value = null
        errorMessage.value = '当前设计头或版本记录缺失或损坏，无法编译试运行计划。'
        return
      }
      const cat = getAuthoritativeDesignCatalog()
      const compiled = compileDesignVersionToTrialPlan({
        head: loaded.data.head,
        version: loaded.data.version,
        expectedCatalogSignature: cat.registrySignature,
        expectedRulesVersion: cat.rulesVersion,
      })
      activeHead.value = loaded.data.head
      activeVersion.value = loaded.data.version
      plan.value = compiled
      populateDefaultSyntheticInputs(compiled)
    } finally {
      loadingPlan.value = false
    }
  }

  function applyFixture(fixtureId: string): void {
    const fx = getTrialFixtureById(fixtureId)
    const p = plan.value
    if (!fx || !p) return
    selectedFixtureId.value = fixtureId
    const next = { ...rawInputs.value }
    for (const inp of p.inputs) {
      if (fx.inputType === 'string' && inp.type === 'string') {
        next[inp.name] = String(fx.sampleValue)
      } else if (fx.inputType === 'array' && inp.type === 'array') {
        next[inp.name] = JSON.stringify(fx.sampleValue, null, 2)
      }
    }
    rawInputs.value = next
    humanConfirmed.value = false
    authority.invalidateAll()
    activeTicketId.value = ''
    activeRunNonce.value = ''
  }

  function updateRawInput(name: string, value: string): void {
    rawInputs.value = { ...rawInputs.value, [name]: value }
    humanConfirmed.value = false
    authority.invalidateAll()
    activeTicketId.value = ''
    activeRunNonce.value = ''
  }

  function setHumanConfirmed(confirmed: boolean): void {
    humanConfirmed.value = confirmed
    reissueTicketIfReady()
  }

  async function startTrial(): Promise<void> {
    const scope = options.trustedScope.value
    const p = plan.value
    const h = activeHead.value
    if (!scope || !p || !h || !openedScope || submitting.value || isRunning.value) return
    if (!humanConfirmed.value) {
      errorMessage.value = '请先勾选确认仅使用合成数据在本地沙箱试运行。'
      return
    }
    if (!parsedRuntimeInputs.value.ok) {
      errorMessage.value = '请先修正输入字段错误后再开始试运行。'
      return
    }
    if (!activeTicketId.value || !activeRunNonce.value) {
      reissueTicketIfReady()
    }
    const ticketId = activeTicketId.value
    const runNonce = activeRunNonce.value
    submitting.value = true
    errorMessage.value = ''

    try {
      // Async re-read authoritative head to block stale ticket / concurrent update (T04 / T06 / T21)
      const freshLoaded = await options.repo.load(scope, p.designId)
      if (!isScopeStillActive(openedScope, openedScopeEpoch, openedTelemetryEpoch)) {
        clearAllTrialState('账号或开关已变更，旧试运行已取消。')
        return
      }
      if (!freshLoaded.ok || !freshLoaded.data.head) {
        errorMessage.value = freshLoaded.ok ? '设计头记录异常，请刷新后重试。' : freshLoaded.message
        humanConfirmed.value = false
        authority.invalidateAll()
        return
      }
      const freshHeadData = freshLoaded.data.head
      const cat = getAuthoritativeDesignCatalog()
      const verify = authority.verifyTicket(ticketId, {
        gateEnabled: isKnowledgeOceanTrialsEnabled(),
        scopeKey: scope.scopeKey,
        sessionEpoch: options.scopeEpoch.value,
        connectionVersion: scope.connectionVersion,
        telemetryEpoch: options.telemetryEpoch.value,
        designId: freshHeadData.designId,
        designVersion: freshHeadData.headVersion,
        designRevision: freshHeadData.revision,
        contentDigest: freshHeadData.contentDigest,
        graphContentId: p.source.graphContentId,
        catalogSignature: cat.registrySignature,
        rulesVersion: cat.rulesVersion,
        policyVersion: p.policyVersion,
        inputDigest: computeTrialInputDigest(parsedRuntimeInputs.value.values),
        runNonce,
      })
      if (!verify.ok) {
        errorMessage.value = verify.reason
        humanConfirmed.value = false
        authority.invalidateAll()
        return
      }
      authority.consumeTicket(ticketId)
      activeTicketId.value = ''
      activeRunNonce.value = ''

      phase.value = 'running'
      const runScope = openedScope
      const runEpoch = openedScopeEpoch
      const runTelemetry = openedTelemetryEpoch

      const handle = startControlledTrial({
        plan: p,
        runtimeInputs: parsedRuntimeInputs.value.values,
        isScopeStillValid: () => isScopeStillActive(runScope, runEpoch, runTelemetry),
        createTransport: options.createTransport,
        callbacks: {
          onUpdate: snap => {
            if (!isScopeStillActive(runScope, runEpoch, runTelemetry)) return
            snapshot.value = snap
          },
          onManualPrompt: prompt => {
            if (!isScopeStillActive(runScope, runEpoch, runTelemetry)) return
            manualPrompt.value = prompt
          },
        },
      })
      activeHandle = handle
      try {
        coordChannel?.postMessage({ type: 'trial:started', tabId, runId: handle.runId })
      } catch {
        // Ignore broadcast errors
      }
      const summary = await handle.done
      if (!isScopeStillActive(runScope, runEpoch, runTelemetry)) {
        clearAllTrialState('')
        return
      }
      if (activeHandle?.runId === handle.runId) {
        activeHandle = null
      }
      lastSummary.value = summary
      phase.value = 'result'
    } finally {
      submitting.value = false
    }
  }

  function cancelTrial(): void {
    if (activeHandle) {
      activeHandle.cancel('用户已取消试运行。')
    }
  }

  function resolveManualConfirm(approved: boolean, note?: string): boolean {
    if (!activeHandle || !manualPrompt.value) return false
    return activeHandle.resolveManualConfirm({
      runId: activeHandle.runId,
      stepId: manualPrompt.value.stepId,
      promptToken: manualPrompt.value.promptToken,
      approved,
      note,
    })
  }

  function retryReview(): void {
    if (isRunning.value) return
    phase.value = 'review'
    humanConfirmed.value = false
    snapshot.value = null
    manualPrompt.value = null
    lastSummary.value = null
    errorMessage.value = ''
    authority.invalidateAll()
    activeTicketId.value = ''
    activeRunNonce.value = ''
  }

  function closeDrawer(): void {
    if (activeHandle) {
      activeHandle.cancel('用户关闭试运行抽屉。')
      activeHandle = null
    }
    drawerOpen.value = false
    authority.invalidateAll()
    humanConfirmed.value = false
    activeTicketId.value = ''
    activeRunNonce.value = ''
  }

  function buildGraphLocateTarget(): TrialGraphLocateTarget | null {
    const p = plan.value
    const s = snapshot.value
    if (!p || !s) return null
    const stepStatuses: Record<string, TrialRunSummary['steps'][number]['status']> = {}
    let failedStepId: string | undefined
    for (const st of s.steps) {
      stepStatuses[st.stepId] = st.status
      if (!failedStepId && (st.status === 'failed' || st.status === 'timed_out')) {
        failedStepId = st.stepId
      }
    }
    return {
      mode: 'trial-path',
      runId: s.runId,
      designId: p.designId,
      designVersion: p.designVersion,
      graphContentId: p.source.graphContentId,
      catalogSignature: p.source.catalogSignature,
      rulesVersion: p.source.rulesVersion,
      capabilityIds: [...new Set(p.steps.map(st => `${st.capabilityId}@v${st.capabilityVersion}`))],
      stepStatuses,
      ...(failedStepId ? { failedStepId } : {}),
      label: `试运行路径 · ${p.title} v${p.designVersion}`,
    }
  }

  watch(
    () => [
      options.trustedScope.value?.scopeKey ?? '',
      options.trustedScope.value?.connectionVersion ?? 0,
      options.trustedScope.value?.authEpoch ?? 0,
      options.scopeEpoch.value,
      options.telemetryEpoch.value,
    ],
    () => {
      if (drawerOpen.value || activeHandle) {
        clearAllTrialState('')
      }
    },
  )

  if (options.activeRoute) {
    watch(options.activeRoute, route => {
      if (route !== '/workflow' && (drawerOpen.value || activeHandle)) {
        clearAllTrialState('已离开工作流页面，试运行已自动撤销并清理。')
      }
    })
  }

  syncUnsub = subscribeDesignInvalidation(() => {
    if (activeHandle) {
      clearAllTrialState('另一标签页已更新或归档设计，本次试运行已停止，不会混用新版本。')
    }
  })

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      coordChannel = new BroadcastChannel('patmail-ocean-trial-coord-v1')
      coordChannel.onmessage = (ev: MessageEvent<unknown>) => {
        const data = ev.data as { type?: unknown; tabId?: unknown } | null
        if (data?.type === 'trial:started' && typeof data.tabId === 'string' && data.tabId !== tabId) {
          if (activeHandle) {
            clearAllTrialState('另一标签页已启动新的试运行，当前页试运行已自动停止。')
          }
        }
      }
    } catch {
      coordChannel = null
    }
  }

  gateUnsub = subscribeKnowledgeOceanGateChange(() => {
    const enabled = isKnowledgeOceanTrialsEnabled()
    trialsEnabled.value = enabled
    if (!enabled && (drawerOpen.value || activeHandle)) {
      clearAllTrialState('')
    }
  })

  onBeforeUnmount(() => {
    gateUnsub?.()
    gateUnsub = null
    syncUnsub?.()
    syncUnsub = null
    if (coordChannel) {
      try {
        coordChannel.close()
      } catch {
        // Ignore close errors
      }
      coordChannel = null
    }
    clearAllTrialState('')
  })

  return {
    trialsEnabled,
    drawerOpen,
    loadingPlan,
    phase,
    activeHead,
    activeVersion,
    plan,
    rawInputs,
    selectedFixtureId,
    humanConfirmed,
    errorMessage,
    submitting,
    snapshot,
    manualPrompt,
    lastSummary,
    parsedRuntimeInputs,
    privacyWarnings,
    isRunning,
    canStart,
    openTrialForDesign,
    applyFixture,
    updateRawInput,
    setHumanConfirmed,
    startTrial,
    cancelTrial,
    resolveManualConfirm,
    retryReview,
    closeDrawer,
    buildGraphLocateTarget,
    clearAllTrialState,
  }
}
