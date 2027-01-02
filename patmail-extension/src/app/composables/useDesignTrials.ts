// Vue composable wiring Phase 14.8 controlled sandbox trials to trusted scope & personal designs.
// Strictly ZERO writes to IndexedDB, localStorage, chrome.storage, telemetry, recovery, or catalog-store.
// Enforces immutable TrialSessionFence ownership for every async continuation (R01, R02, R04).

import { computed, markRaw, onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue'
import type { CapabilityCatalogIndex } from '../../knowledge-ocean/composition/types'
import {
  isKnowledgeOceanTrialsEnabled,
  subscribeKnowledgeOceanGateChange,
} from '../../knowledge-ocean/explorer-gate'
import { computeDesignContentDigest } from '../../workflow/designs/codec'
import type {
  DesignHead,
  DesignRecordHealth,
  DesignVersion,
} from '../../workflow/designs/contracts'
import type { DesignRepository } from '../../workflow/designs/repository'
import { isSessionScopeValid, type TrustedDesignScope } from '../../workflow/designs/scope'
import { subscribeDesignInvalidation } from '../../workflow/designs/sync-channel'
import { getAuthoritativeDesignCatalog } from '../../workflow/designs/validation'
import { compileDesignVersionToTrialPlan } from '../../workflow/trials/compiler'
import type {
  TrialGraphLocateTarget,
  TrialManualPrompt,
  TrialPlan,
  TrialPolicySnapshot,
  TrialRunSummary,
} from '../../workflow/trials/contracts'
import {
  checkTrialInputPrivacyWarnings,
  computeCanonicalDigest,
  computeTrialInputDigest,
  getTrialFixtureById,
  SYNTHETIC_CSV_BASIC_VALUE,
  type TrialPrivacyWarning,
} from '../../workflow/trials/fixtures'
import {
  validateTrialRuntimeInputs,
} from '../../workflow/trials/limits'
import { sanitizeTrialErrorMessage } from '../../workflow/trials/sandbox-protocol'
import { createTrialReviewAuthority } from '../workflow-trials/review-authority'
import { startControlledTrial, type ActiveTrialHandle, type TrialRunSnapshot } from '../workflow-trials/runner'
import { createTrialNonce, type TrialSandboxTransport } from '../workflow-trials/sandbox-host'
import {
  bindHostTrialEvidenceHandle,
  revokeTrialEvidenceHandle,
  type TrustedTrialEvidenceHandle,
} from '../workflow-trials/evidence-registry'
import { buildQualificationPlan } from '../../workflow/releases/candidate-plan'
import { isValidAuthoritativeGraphContentId } from '../../workflow/releases/contracts'

export interface UseDesignTrialsOptions {
  readonly trustedScope: Ref<TrustedDesignScope | null>
  readonly scopeEpoch: Ref<number>
  readonly telemetryEpoch: Ref<string>
  readonly activeRoute?: Ref<string>
  readonly repo: DesignRepository
  readonly createTransport?: (args: { runId: string; channelNonce: string }) => TrialSandboxTransport
  readonly getCatalog?: () => CapabilityCatalogIndex
  readonly getTrialPolicy?: () => TrialPolicySnapshot
  readonly currentGraphContentId?: Ref<string>
  readonly refreshLiveGraphContentId?: () => Promise<string>
}

interface TrialSessionFence {
  readonly generation: number
  readonly attemptId: string
  readonly scope: TrustedDesignScope
  readonly scopeEpoch: number
  readonly telemetryEpoch: string
  readonly route: string
  readonly designId: string
  readonly openedAt: number
  readonly abortController: AbortController
}

interface TrialRunOwner {
  readonly generation: number
  readonly attemptId: string
  runId: string | null
  handle: ActiveTrialHandle | null
}

function describeHealthError(health: DesignRecordHealth): string {
  switch (health.status) {
    case 'missing_head':
      return `设计头记录缺失，无法启动试运行：${health.reason}`
    case 'missing_version':
      return `设计版本 v${health.version} 记录缺失，无法启动试运行：${health.reason}`
    case 'unsupported_schema':
      return `设计版本格式不受支持（schemaVersion=${String(health.schemaVersion)}），已阻断试运行。`
    case 'corrupted':
      return `设计记录损坏，已阻断试运行：${health.reason}`
    case 'ok':
      return ''
  }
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
  const activeEvidenceHandle = shallowRef<TrustedTrialEvidenceHandle | null>(null)

  let generationCounter = 0
  let routeGeneration = 0
  let gateGeneration = 0
  let activeFence: TrialSessionFence | null = null
  const hasActiveFence = ref(false)
  let activeRunOwner: TrialRunOwner | null = null
  let disposed = false
  let designInvalidationSeq = 0
  let gateUnsub: (() => void) | null = null
  let syncUnsub: (() => void) | null = null
  let coordChannel: BroadcastChannel | null = null
  const tabId = createTrialNonce().slice(0, 12)

  const parsedRuntimeInputs = computed<{
    ok: boolean
    values: Record<string, unknown>
    fieldErrors: Record<string, string>
    globalError: string
    totalBytes: number
  }>(() => {
    const p = plan.value
    if (!p) return { ok: false, values: {}, fieldErrors: {}, globalError: '', totalBytes: 0 }
    const validated = validateTrialRuntimeInputs(p, rawInputs.value, { parseStrings: true })
    return {
      ok: validated.ok,
      values: validated.values,
      fieldErrors: validated.fieldErrors,
      globalError: validated.globalError,
      totalBytes: validated.totalBytes,
    }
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
      hasActiveFence.value &&
      drawerOpen.value &&
      phase.value === 'review' &&
      !loadingPlan.value &&
      Boolean(plan.value?.runnable) &&
      parsedRuntimeInputs.value.ok &&
      humanConfirmed.value &&
      !submitting.value &&
      !isRunning.value,
  )

  function isFenceCurrent(
    fence: TrialSessionFence | null,
    opts?: { requireDrawerOpen?: boolean },
  ): fence is TrialSessionFence {
    if (disposed || !fence) return false
    if (activeFence !== fence || fence.generation !== generationCounter) return false
    if (fence.abortController.signal.aborted) return false
    if (!isKnowledgeOceanTrialsEnabled()) return false
    if (!isSessionScopeValid(fence.scope, options.trustedScope.value)) return false
    if (options.scopeEpoch.value !== fence.scopeEpoch) return false
    if (options.telemetryEpoch.value !== fence.telemetryEpoch) return false
    if (options.activeRoute && options.activeRoute.value !== '/workflow') return false
    if (opts?.requireDrawerOpen !== false && !drawerOpen.value) return false
    return true
  }

  function invalidateReviewTicket(): void {
    authority.invalidateAll()
    activeTicketId.value = ''
    activeRunNonce.value = ''
  }

  function invalidateSession(
    reason = '',
    opts?: { mode?: 'revoke' | 'cancel'; keepDrawerOpen?: boolean },
  ): void {
    // 1. Advance generation & detach owners FIRST so synchronous cancel/revoke callbacks cannot mutate state.
    generationCounter += 1
    const prevFence = activeFence
    const prevRunOwner = activeRunOwner
    activeFence = null
    hasActiveFence.value = false
    activeRunOwner = null
    if (prevFence && !prevFence.abortController.signal.aborted) {
      prevFence.abortController.abort(reason || 'session-invalidated')
    }

    // 2. Revoke any issued review ticket & un-transferred evidence handle immediately.
    invalidateReviewTicket()
    if (activeEvidenceHandle.value) {
      revokeTrialEvidenceHandle(activeEvidenceHandle.value)
      activeEvidenceHandle.value = null
    }

    // 3. Terminate any active handle (idempotent) & dispose any unconsumed runner token.
    if (prevRunOwner?.handle) {
      prevRunOwner.handle.disposeEvidenceToken()
      if (opts?.mode === 'cancel') {
        prevRunOwner.handle.cancel(reason || '试运行已取消并清理。')
      } else {
        prevRunOwner.handle.revoke(reason || '会话或开关变化，试运行已撤销并清理。')
      }
    }

    // 4. Unconditionally erase all reactive projections and inputs.
    if (!opts?.keepDrawerOpen) {
      drawerOpen.value = false
    }
    loadingPlan.value = false
    submitting.value = false
    phase.value = 'review'
    activeHead.value = null
    activeVersion.value = null
    plan.value = null
    rawInputs.value = {}
    selectedFixtureId.value = 'synthetic-csv-basic-v1'
    humanConfirmed.value = false
    snapshot.value = null
    manualPrompt.value = null
    lastSummary.value = null
    errorMessage.value = reason
  }

  function clearAllTrialState(reason = ''): void {
    invalidateSession(reason, { mode: 'revoke', keepDrawerOpen: false })
  }

  function reissueTicketIfReady(): void {
    invalidateReviewTicket()
    const fence = activeFence
    if (!isFenceCurrent(fence) || phase.value !== 'review' || loadingPlan.value || submitting.value || isRunning.value) {
      return
    }
    const p = plan.value
    const h = activeHead.value
    if (!p || !h || !p.runnable || !parsedRuntimeInputs.value.ok || !humanConfirmed.value) return
    const cat = getAuthoritativeDesignCatalog(options.getCatalog?.())
    const runNonce = createTrialNonce()
    const ticketId = authority.issueTicket({
      scopeKey: fence.scope.scopeKey,
      sessionEpoch: fence.scopeEpoch,
      connectionVersion: fence.scope.connectionVersion,
      accountEpoch: fence.scope.accountEpoch,
      authEpoch: fence.scope.authEpoch,
      telemetryEpoch: fence.telemetryEpoch,
      designId: p.designId,
      designVersion: p.designVersion,
      designRevision: p.designRevision,
      contentDigest: p.contentDigest,
      planDigest: p.planDigest,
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
    if (disposed) return
    if (!isKnowledgeOceanTrialsEnabled()) {
      invalidateSession('试运行功能当前未开启。', { mode: 'revoke' })
      return
    }
    const scope = options.trustedScope.value
    if (!scope) {
      invalidateSession('请先登录有效的知易通账号后再发起试运行。', { mode: 'revoke' })
      return
    }
    if (options.activeRoute && options.activeRoute.value !== '/workflow') {
      invalidateSession('仅支持在工作流页面发起试运行。', { mode: 'revoke' })
      return
    }

    invalidateSession('启动新的试运行审阅，已取消上一个任务。', { mode: 'cancel', keepDrawerOpen: true })
    const fence: TrialSessionFence = {
      generation: ++generationCounter,
      attemptId: `att_${generationCounter}_${createTrialNonce().slice(0, 8)}`,
      scope: { ...scope },
      scopeEpoch: options.scopeEpoch.value,
      telemetryEpoch: options.telemetryEpoch.value,
      route: options.activeRoute?.value ?? '/workflow',
      designId,
      openedAt: performance.now(),
      abortController: new AbortController(),
    }
    activeFence = fence
    hasActiveFence.value = true
    drawerOpen.value = true
    loadingPlan.value = true
    phase.value = 'review'
    errorMessage.value = ''

    try {
      const loaded = await options.repo.load(fence.scope, designId)
      if (!isFenceCurrent(fence)) return
      if (!loaded.ok) {
        plan.value = null
        activeHead.value = null
        activeVersion.value = null
        errorMessage.value = loaded.message
        return
      }
      if (loaded.data.health.status !== 'ok') {
        plan.value = null
        activeHead.value = null
        activeVersion.value = null
        errorMessage.value = describeHealthError(loaded.data.health)
        return
      }
      if (!loaded.data.head || !loaded.data.version) {
        plan.value = null
        activeHead.value = null
        activeVersion.value = null
        errorMessage.value = '当前设计头或版本记录缺失或损坏，无法编译试运行计划。'
        return
      }
      const cat = getAuthoritativeDesignCatalog(options.getCatalog?.())
      const compiled = compileDesignVersionToTrialPlan({
        head: loaded.data.head,
        version: loaded.data.version,
        ...(options.getTrialPolicy ? { policy: options.getTrialPolicy() } : {}),
        expectedCatalogSignature: cat.registrySignature,
        expectedRulesVersion: cat.rulesVersion,
      })
      if (!isFenceCurrent(fence)) return
      activeHead.value = loaded.data.head
      activeVersion.value = loaded.data.version
      plan.value = compiled
      populateDefaultSyntheticInputs(compiled)
    } catch (err) {
      if (!isFenceCurrent(fence)) return
      plan.value = null
      activeHead.value = null
      activeVersion.value = null
      errorMessage.value = sanitizeTrialErrorMessage(err)
    } finally {
      if (activeFence === fence) {
        loadingPlan.value = false
      }
    }
  }

  function applyFixture(fixtureId: string): void {
    const fx = getTrialFixtureById(fixtureId)
    const p = plan.value
    if (!fx || !p || loadingPlan.value || submitting.value || isRunning.value || !isFenceCurrent(activeFence)) {
      return
    }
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
    invalidateReviewTicket()
  }

  function updateRawInput(name: string, value: string): void {
    if (loadingPlan.value || submitting.value || isRunning.value || !isFenceCurrent(activeFence)) return
    rawInputs.value = { ...rawInputs.value, [name]: value }
    humanConfirmed.value = false
    invalidateReviewTicket()
  }

  function setHumanConfirmed(confirmed: boolean): void {
    if (loadingPlan.value || submitting.value || isRunning.value || !isFenceCurrent(activeFence)) return
    humanConfirmed.value = confirmed
    reissueTicketIfReady()
  }

  async function startTrial(): Promise<void> {
    const fence = activeFence
    if (
      !isFenceCurrent(fence) ||
      phase.value !== 'review' ||
      loadingPlan.value ||
      submitting.value ||
      isRunning.value
    ) {
      return
    }
    const p = plan.value
    const h = activeHead.value
    if (!p || !h || !p.runnable) return
    if (!humanConfirmed.value) {
      errorMessage.value = '请先勾选确认仅使用合成数据在本地沙箱试运行。'
      return
    }
    if (!parsedRuntimeInputs.value.ok) {
      errorMessage.value = parsedRuntimeInputs.value.globalError || '请先修正输入字段错误后再开始试运行。'
      return
    }
    if (!activeTicketId.value || !activeRunNonce.value) {
      errorMessage.value = '试运行审阅凭据已失效，请重新勾选确认。'
      humanConfirmed.value = false
      invalidateReviewTicket()
      return
    }

    const ticketId = activeTicketId.value
    const runNonce = activeRunNonce.value
    const frozenInputs = structuredClone(parsedRuntimeInputs.value.values)
    const frozenInputDigest = computeTrialInputDigest(frozenInputs)
    const invalidationSeqAtStart = designInvalidationSeq
    submitting.value = true
    errorMessage.value = ''

    try {
      // Async re-read authoritative head + version + health to block stale ticket / concurrent update
      const freshLoaded = await options.repo.load(fence.scope, p.designId)
      if (!isFenceCurrent(fence)) return
      if (designInvalidationSeq !== invalidationSeqAtStart) {
        errorMessage.value = '审阅提交期间检测到设计变更，请重新审阅后再试运行。'
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }
      if (!freshLoaded.ok) {
        errorMessage.value = freshLoaded.message
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }
      if (freshLoaded.data.health.status !== 'ok') {
        errorMessage.value = describeHealthError(freshLoaded.data.health)
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }
      const freshHeadData = freshLoaded.data.head
      const freshVersionData = freshLoaded.data.version
      if (!freshHeadData || !freshVersionData) {
        errorMessage.value = '当前设计头或权威版本记录缺失，已阻断试运行。'
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }
      if (freshHeadData.lifecycle !== 'active') {
        errorMessage.value = '已归档的设计不允许启动试运行，请先恢复归档。'
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }
      if (freshHeadData.compatibilityStatus !== 'compatible') {
        errorMessage.value = '当前设计版本兼容性需重新审阅，已阻断试运行。'
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }
      if (
        freshHeadData.scopeKey !== fence.scope.scopeKey ||
        freshVersionData.scopeKey !== fence.scope.scopeKey ||
        freshHeadData.designId !== p.designId ||
        freshVersionData.designId !== p.designId ||
        freshHeadData.headVersion !== freshVersionData.version ||
        freshHeadData.headVersion !== p.designVersion ||
        freshHeadData.revision !== p.designRevision
      ) {
        errorMessage.value = '设计作用域、标识、版本或修订号已发生变化，请重新审阅后再试运行。'
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }
      if (
        !freshVersionData.verificationBasis ||
        freshVersionData.source.graphContentId !== freshVersionData.verificationBasis.graphContentId
      ) {
        errorMessage.value = '设计来源图谱与验证依据不一致，已阻断试运行。'
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }
      if (
        options.currentGraphContentId !== undefined &&
        !isValidAuthoritativeGraphContentId(options.currentGraphContentId.value) &&
        options.refreshLiveGraphContentId
      ) {
        await options.refreshLiveGraphContentId()
        if (!isFenceCurrent(fence)) return
      }
      if (
        options.currentGraphContentId !== undefined &&
        (!isValidAuthoritativeGraphContentId(options.currentGraphContentId.value) ||
          freshVersionData.source.graphContentId !== options.currentGraphContentId.value)
      ) {
        errorMessage.value = '当前知识海洋图谱快照不可用或已变化，请重新审阅后再试运行。'
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }
      const recomputedDigest = computeDesignContentDigest(freshVersionData.content)
      if (
        recomputedDigest !== freshVersionData.contentDigest ||
        recomputedDigest !== freshHeadData.contentDigest ||
        recomputedDigest !== p.contentDigest
      ) {
        errorMessage.value = '设计内容摘要与权威版本不一致，请刷新并重新审阅。'
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }

      const cat = getAuthoritativeDesignCatalog(options.getCatalog?.())
      const freshPlan = compileDesignVersionToTrialPlan({
        head: freshHeadData,
        version: freshVersionData,
        ...(options.getTrialPolicy ? { policy: options.getTrialPolicy() } : {}),
        expectedCatalogSignature: cat.registrySignature,
        expectedRulesVersion: cat.rulesVersion,
      })
      if (
        !freshPlan.runnable ||
        freshPlan.planDigest !== p.planDigest ||
        freshPlan.policyVersion !== p.policyVersion
      ) {
        errorMessage.value = '权威设计版本、能力目录或准入策略已变更，请重新审阅后再试运行。'
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }
      const freshInputCheck = validateTrialRuntimeInputs(freshPlan, frozenInputs, { parseStrings: false })
      if (!freshInputCheck.ok) {
        errorMessage.value =
          freshInputCheck.globalError ||
          Object.values(freshInputCheck.fieldErrors)[0] ||
          '试运行输入未通过权威重验，请重新审阅。'
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }

      const verify = authority.verifyTicket(ticketId, {
        gateEnabled: isKnowledgeOceanTrialsEnabled(),
        scopeKey: fence.scope.scopeKey,
        sessionEpoch: fence.scopeEpoch,
        connectionVersion: fence.scope.connectionVersion,
        accountEpoch: fence.scope.accountEpoch,
        authEpoch: fence.scope.authEpoch,
        telemetryEpoch: fence.telemetryEpoch,
        designId: freshHeadData.designId,
        designVersion: freshHeadData.headVersion,
        designRevision: freshHeadData.revision,
        contentDigest: freshHeadData.contentDigest,
        planDigest: freshPlan.planDigest,
        graphContentId: freshVersionData.source.graphContentId,
        catalogSignature: cat.registrySignature,
        rulesVersion: cat.rulesVersion,
        policyVersion: freshPlan.policyVersion,
        inputDigest: frozenInputDigest,
        runNonce,
      })
      if (!verify.ok) {
        errorMessage.value = verify.reason
        humanConfirmed.value = false
        invalidateReviewTicket()
        return
      }
      if (!isFenceCurrent(fence)) return

      authority.consumeTicket(ticketId)
      activeTicketId.value = ''
      activeRunNonce.value = ''

      const runOwner: TrialRunOwner = {
        generation: fence.generation,
        attemptId: fence.attemptId,
        runId: null,
        handle: null,
      }
      activeRunOwner = runOwner
      phase.value = 'running'

      const frozenRouteGen = routeGeneration
      const frozenGateGen = gateGeneration
      const frozenGraphContentId =
        options.currentGraphContentId !== undefined
          ? options.currentGraphContentId.value
          : freshPlan.source.graphContentId
      let frozenQualPlanDigest = ''
      if (isValidAuthoritativeGraphContentId(frozenGraphContentId)) {
        const qp = buildQualificationPlan({
          content: freshVersionData.content,
          catalogSignature: cat.registrySignature,
          rulesVersion: cat.rulesVersion,
          graphContentId: frozenGraphContentId,
        })
        if (qp.ok && qp.plan) frozenQualPlanDigest = qp.plan.planDigest
      }

      const handle = startControlledTrial({
        plan: freshPlan,
        runtimeInputs: frozenInputs,
        evidenceOwner: {
          scopeKey: fence.scope.scopeKey,
          connectionVersion: fence.scope.connectionVersion,
          accountEpoch: fence.scope.accountEpoch,
          authEpoch: fence.scope.authEpoch,
          telemetryScopeEpoch: fence.telemetryEpoch,
          sessionEpoch: fence.scopeEpoch,
          trialPlanDigest: freshPlan.planDigest,
          runNonce,
          routeGeneration: frozenRouteGen,
          gateGeneration: frozenGateGen,
        },
        isScopeStillValid: () => activeRunOwner === runOwner && isFenceCurrent(fence),
        createTransport: options.createTransport,
        callbacks: {
          onUpdate: snap => {
            if (activeRunOwner !== runOwner || !isFenceCurrent(fence)) return
            snapshot.value = snap
          },
          onManualPrompt: prompt => {
            if (activeRunOwner !== runOwner || !isFenceCurrent(fence)) return
            manualPrompt.value = prompt
          },
        },
      })
      runOwner.runId = handle.runId
      runOwner.handle = handle

      try {
        const scopeHash = computeCanonicalDigest({ scope: fence.scope.scopeKey }, 'ts')
        coordChannel?.postMessage({ type: 'trial:started', tabId, scopeHash, runId: handle.runId })
      } catch {
        // Ignore broadcast errors
      }

      const summary = await handle.done
      if (activeRunOwner !== runOwner || !isFenceCurrent(fence)) {
        handle.disposeEvidenceToken()
        return
      }
      activeRunOwner = null
      lastSummary.value = summary
      phase.value = 'result'
      if (summary.status === 'succeeded' && frozenQualPlanDigest) {
        const runnerTok = handle.getVerifiedEvidenceToken()
        const boundHandle = runnerTok
          ? bindHostTrialEvidenceHandle(runnerTok, {
              scope: fence.scope,
              sessionEpoch: fence.scopeEpoch,
              planDigest: frozenQualPlanDigest,
              trialPlanDigest: freshPlan.planDigest,
              runNonce,
              routeGeneration: frozenRouteGen,
              gateGeneration: frozenGateGen,
            })
          : null
        activeEvidenceHandle.value = boundHandle ? markRaw(boundHandle) : null
      } else {
        handle.disposeEvidenceToken()
        if (activeEvidenceHandle.value) {
          revokeTrialEvidenceHandle(activeEvidenceHandle.value)
          activeEvidenceHandle.value = null
        }
      }
      if (summary.status === 'cancelled' || summary.status === 'timed_out' || summary.status === 'revoked') {
        rawInputs.value = {}
        humanConfirmed.value = false
        manualPrompt.value = null
      }
    } catch (err) {
      if (activeFence !== fence || !isFenceCurrent(fence)) return
      errorMessage.value = sanitizeTrialErrorMessage(err)
      humanConfirmed.value = false
      invalidateReviewTicket()
      if (activeRunOwner?.generation === fence.generation) {
        activeRunOwner = null
      }
      phase.value = 'review'
    } finally {
      if (activeFence === fence) {
        submitting.value = false
      }
    }
  }

  function cancelTrial(): void {
    const owner = activeRunOwner
    if (owner?.handle) {
      owner.handle.cancel('用户已取消试运行。')
    }
  }

  function resolveManualConfirm(approved: boolean, note?: string): boolean {
    const owner = activeRunOwner
    if (!owner?.handle || !manualPrompt.value || !isFenceCurrent(activeFence)) return false
    return owner.handle.resolveManualConfirm({
      runId: owner.handle.runId,
      stepId: manualPrompt.value.stepId,
      promptToken: manualPrompt.value.promptToken,
      approved,
      note,
    })
  }

  function retryReview(): void {
    if (isRunning.value || !isFenceCurrent(activeFence)) return
    phase.value = 'review'
    humanConfirmed.value = false
    snapshot.value = null
    manualPrompt.value = null
    lastSummary.value = null
    errorMessage.value = ''
    invalidateReviewTicket()
    if (plan.value && Object.keys(rawInputs.value).length === 0) {
      populateDefaultSyntheticInputs(plan.value)
    }
  }

  function closeDrawer(): void {
    invalidateSession('', { mode: 'cancel', keepDrawerOpen: false })
  }

  function buildGraphLocateTarget(): TrialGraphLocateTarget | null {
    if (!isFenceCurrent(activeFence)) return null
    const p = plan.value
    const s = snapshot.value
    if (!p || !s) return null
    if (phase.value !== 'result' || (s.status !== 'succeeded' && s.status !== 'failed')) {
      return null
    }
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
      steps: s.steps.map(st => ({
        stepId: st.stepId,
        title: st.title,
        capabilityId: st.capabilityId,
        capabilityVersion: st.capabilityVersion,
        status: st.status,
      })),
      ...(failedStepId ? { failedStepId } : {}),
      label: `试运行路径 · ${p.title} v${p.designVersion}`,
    }
  }

  // Always clean up on any scope/epoch change — even when drawer is already closed (R01).
  watch(
    () => [
      options.trustedScope.value?.scopeKey ?? '',
      options.trustedScope.value?.origin ?? '',
      options.trustedScope.value?.tenantId ?? '',
      options.trustedScope.value?.operatorId ?? '',
      options.trustedScope.value?.connectionVersion ?? 0,
      options.trustedScope.value?.accountEpoch ?? 0,
      options.trustedScope.value?.authEpoch ?? 0,
      options.trustedScope.value?.telemetryScopeEpoch ?? '',
      options.scopeEpoch.value,
      options.telemetryEpoch.value,
    ],
    () => {
      invalidateSession('', { mode: 'revoke', keepDrawerOpen: false })
    },
  )

  if (options.activeRoute) {
    watch(options.activeRoute, route => {
      routeGeneration += 1
      if (route !== '/workflow') {
        invalidateSession('已离开工作流页面，试运行已自动撤销并清理。', { mode: 'revoke', keepDrawerOpen: false })
      }
    })
  }

  if (options.currentGraphContentId) {
    watch(options.currentGraphContentId, (next, prev) => {
      if (prev && next !== prev && (drawerOpen.value || activeEvidenceHandle.value)) {
        invalidateSession('当前知识海洋图谱版本已变更，旧试运行会话与证据已自动作废。', {
          mode: 'revoke',
          keepDrawerOpen: false,
        })
      }
    })
  }

  syncUnsub = subscribeDesignInvalidation(() => {
    designInvalidationSeq += 1
    if (activeRunOwner) {
      invalidateSession('另一标签页已更新或归档设计，本次试运行已停止，不会混用新版本。', {
        mode: 'revoke',
        keepDrawerOpen: false,
      })
    }
  })

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      coordChannel = new BroadcastChannel('patmail-ocean-trial-coord-v1')
      coordChannel.onmessage = (ev: MessageEvent<unknown>) => {
        const data = ev.data as { type?: unknown; tabId?: unknown; scopeHash?: unknown } | null
        if (data?.type !== 'trial:started' || typeof data.tabId !== 'string' || data.tabId === tabId) {
          return
        }
        const currentFence = activeFence
        if (!activeRunOwner || !currentFence) return
        const currentScopeHash = computeCanonicalDigest({ scope: currentFence.scope.scopeKey }, 'ts')
        if (typeof data.scopeHash === 'string' && data.scopeHash === currentScopeHash) {
          invalidateSession('另一标签页已启动新的试运行，当前页试运行已自动停止。', {
            mode: 'revoke',
            keepDrawerOpen: false,
          })
        }
      }
    } catch {
      coordChannel = null
    }
  }

  gateUnsub = subscribeKnowledgeOceanGateChange(() => {
    gateGeneration += 1
    const enabled = isKnowledgeOceanTrialsEnabled()
    trialsEnabled.value = enabled
    if (!enabled) {
      invalidateSession('', { mode: 'revoke', keepDrawerOpen: false })
    }
  })

  onBeforeUnmount(() => {
    disposed = true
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
    invalidateSession('', { mode: 'revoke', keepDrawerOpen: false })
  })

  function transferEvidenceToReleaseReview(): {
    head: DesignHead
    evidenceHandle: TrustedTrialEvidenceHandle
  } | null {
    if (!isFenceCurrent(activeFence)) return null
    const h = activeHead.value
    const ev = activeEvidenceHandle.value
    if (!h || !ev || phase.value !== 'result' || lastSummary.value?.status !== 'succeeded') {
      return null
    }
    // Detach from trial drawer BEFORE closing so invalidateSession() does not revoke the transferred handle.
    activeEvidenceHandle.value = null
    return { head: h, evidenceHandle: ev }
  }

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
    activeEvidenceHandle,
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
    transferEvidenceToReleaseReview,
    clearAllTrialState,
  }
}
