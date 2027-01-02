// Vue composable wiring Phase 14.9-R Release Candidate (RC) review, freeze, history & revoke.
// Enforces independent monotonic async request fencing (reviewSeq, historySeq, summarySeq,
// commitSeq, revokeSeq, historyOpenGen), live routeGeneration, shallowRef/markRaw evidence handle,
// non-destructive summary merge, and fail-closed graphContentId handling.

import { computed, markRaw, onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue'
import {
  isKnowledgeOceanReleasesEnabled,
  subscribeKnowledgeOceanGateChange,
} from '../../knowledge-ocean/explorer-gate'
import type { DesignHead } from '../../workflow/designs/contracts'
import type { DesignRepository } from '../../workflow/designs/repository'
import { isSessionScopeValid, type TrustedDesignScope } from '../../workflow/designs/scope'
import { subscribeDesignInvalidation } from '../../workflow/designs/sync-channel'
import type {
  EligibilityAssessment,
  QualificationPlan,
  ReleaseEffectiveState,
  ReleaseGraphLocateTarget,
  ReleaseHead,
  ReleaseRevocationReason,
  ReleaseStaleReason,
} from '../../workflow/releases/contracts'
import {
  createIndexedDbReleaseRepository,
} from '../../workflow/releases/indexed-db'
import type {
  ReleaseHeadListItem,
  ReleaseRepository,
} from '../../workflow/releases/repository'
import { subscribeReleaseInvalidation } from '../../workflow/releases/sync-channel'
import type { ReleaseEligibilityPolicySnapshot } from '../../workflow/releases/policy'
import {
  revokeTrialEvidenceHandle,
  type TrustedTrialEvidenceHandle,
} from '../workflow-trials/evidence-registry'
import {
  createReleaseService,
  type DesignReleaseCardSummary,
} from '../workflow-releases/release-service'

export interface UseDesignReleasesOptions {
  readonly trustedScope: Ref<TrustedDesignScope | null>
  readonly scopeEpoch: Ref<number>
  readonly telemetryEpoch: Ref<string>
  readonly activeRoute?: Ref<string>
  readonly designRepo: DesignRepository
  readonly releaseRepo?: ReleaseRepository
  readonly currentGraphContentId?: Ref<string>
  readonly refreshLiveGraphContentId?: () => Promise<string>
  readonly getPolicy?: () => ReleaseEligibilityPolicySnapshot
}

interface ReleaseSessionFence {
  readonly generation: number
  readonly scope: TrustedDesignScope
  readonly scopeEpoch: number
  readonly telemetryEpoch: string
  readonly route: string
  readonly routeGeneration: number
  readonly gateGeneration: number
}

export interface ReleaseHistoryRow {
  readonly item: ReleaseHeadListItem
  readonly effectiveState: ReleaseEffectiveState | 'unknown'
  readonly staleReasons: readonly ReleaseStaleReason[]
  readonly displayLabel: string
}

export function useDesignReleases(options: UseDesignReleasesOptions) {
  const ownsReleaseRepo = !options.releaseRepo
  const releaseRepo = options.releaseRepo ?? createIndexedDbReleaseRepository()
  const releasesEnabled = ref(isKnowledgeOceanReleasesEnabled())
  const reviewOpen = ref(false)
  const historyOpen = ref(false)
  const loading = ref(false)
  const submitting = ref(false)
  const activeHead = ref<DesignHead | null>(null)
  const activePlan = ref<QualificationPlan | null>(null)
  const assessment = ref<EligibilityAssessment | null>(null)
  const humanConfirmed = ref(false)
  const activeTicketId = ref('')
  const activeReleaseId = ref('')
  const activeOperationId = ref('')
  const activeExpectedRevision = ref(0)
  const activeIntent = ref<'create_rc' | 'append_rc'>('create_rc')
  const activeParentCandidateVersion = ref<number | null>(null)
  const activeNonce = ref('')
  const activeEvidenceHandle = shallowRef<TrustedTrialEvidenceHandle | null>(null)
  const lastResultBanner = ref('')
  const errorMessage = ref('')
  const summaryByDesignId = ref<Record<string, DesignReleaseCardSummary>>({})
  const historyRows = ref<ReleaseHistoryRow[]>([])
  const historyTotal = ref(0)
  const historyPage = ref(1)
  const historyHasMore = ref(false)
  const historyFilterDesignId = ref<string | undefined>(undefined)

  let generationCounter = 0
  let routeGeneration = 0
  let gateGeneration = 0
  let reviewSeq = 0
  let historySeq = 0
  let historyOpenGen = 0
  let summarySeq = 0
  let commitSeq = 0
  let revokeSeq = 0
  let lastRequestedDesignIds: string[] = []
  let activeFence: ReleaseSessionFence | null = null
  const hasActiveFence = ref(false)
  let disposed = false
  let gateUnsub: (() => void) | null = null
  let designSyncUnsub: (() => void) | null = null
  let releaseSyncUnsub: (() => void) | null = null

  // Fail-closed: never fall back to placeholder 'graph-current'.
  const getGraphContentId = () => options.currentGraphContentId?.value ?? ''

  const service = createReleaseService({
    designRepo: options.designRepo,
    releaseRepo,
    isGateEnabled: () => isKnowledgeOceanReleasesEnabled(),
    getPolicy: options.getPolicy,
    refreshLiveGraphContentId: options.refreshLiveGraphContentId,
    getLiveContext: () => ({
      gateEnabled: isKnowledgeOceanReleasesEnabled(),
      scope: options.trustedScope.value,
      sessionEpoch: options.scopeEpoch.value,
      routeGeneration,
      gateGeneration,
      graphContentId: getGraphContentId(),
    }),
  })

  const canFreeze = computed(
    () =>
      releasesEnabled.value &&
      Boolean(options.trustedScope.value) &&
      hasActiveFence.value &&
      reviewOpen.value &&
      !loading.value &&
      !submitting.value &&
      Boolean(assessment.value?.canConfirm) &&
      Boolean(activeTicketId.value) &&
      humanConfirmed.value,
  )

  function isFenceCurrent(fence: ReleaseSessionFence | null): fence is ReleaseSessionFence {
    if (disposed || !fence) return false
    if (activeFence !== fence || fence.generation !== generationCounter) return false
    if (fence.gateGeneration !== gateGeneration) return false
    if (fence.routeGeneration !== routeGeneration) return false
    if (!isKnowledgeOceanReleasesEnabled()) return false
    if (!isSessionScopeValid(fence.scope, options.trustedScope.value)) return false
    if (options.scopeEpoch.value !== fence.scopeEpoch) return false
    if (options.telemetryEpoch.value !== fence.telemetryEpoch) return false
    if (options.activeRoute && options.activeRoute.value !== '/workflow') return false
    return true
  }

  function isOwnerTupleCurrent(owner: {
    readonly scope: TrustedDesignScope
    readonly scopeEpoch: number
    readonly telemetryEpoch: string
    readonly routeGeneration: number
    readonly gateGeneration: number
  }): boolean {
    if (disposed || !isKnowledgeOceanReleasesEnabled()) return false
    if (!isSessionScopeValid(owner.scope, options.trustedScope.value)) return false
    if (options.scopeEpoch.value !== owner.scopeEpoch) return false
    if (options.telemetryEpoch.value !== owner.telemetryEpoch) return false
    if (owner.routeGeneration !== routeGeneration) return false
    if (owner.gateGeneration !== gateGeneration) return false
    if (options.activeRoute && options.activeRoute.value !== '/workflow') return false
    return true
  }

  function revokeActiveEvidenceAndTicket(): void {
    service.invalidateAll()
    activeTicketId.value = ''
    activeOperationId.value = ''
    activeReleaseId.value = ''
    activeExpectedRevision.value = 0
    activeIntent.value = 'create_rc'
    activeParentCandidateVersion.value = null
    activeNonce.value = ''
    if (activeEvidenceHandle.value) {
      revokeTrialEvidenceHandle(activeEvidenceHandle.value)
      activeEvidenceHandle.value = null
    }
  }

  function invalidateAll(reason = '', opts?: { keepHistoryOpen?: boolean }): void {
    generationCounter += 1
    reviewSeq += 1
    commitSeq += 1
    revokeSeq += 1
    activeFence = null
    hasActiveFence.value = false
    revokeActiveEvidenceAndTicket()
    reviewOpen.value = false
    if (!opts?.keepHistoryOpen) {
      historyOpenGen += 1
      historySeq += 1
      historyOpen.value = false
      historyRows.value = []
      historyTotal.value = 0
      historyPage.value = 1
      historyHasMore.value = false
      historyFilterDesignId.value = undefined
    }
    loading.value = false
    submitting.value = false
    activeHead.value = null
    activePlan.value = null
    assessment.value = null
    humanConfirmed.value = false
    errorMessage.value = reason
  }

  function startFence(scope: TrustedDesignScope): ReleaseSessionFence {
    generationCounter += 1
    const fence: ReleaseSessionFence = {
      generation: generationCounter,
      scope,
      scopeEpoch: options.scopeEpoch.value,
      telemetryEpoch: options.telemetryEpoch.value,
      route: options.activeRoute?.value ?? '/workflow',
      routeGeneration,
      gateGeneration,
    }
    activeFence = fence
    hasActiveFence.value = true
    return fence
  }

  async function refreshSummaries(
    designIds: readonly string[],
    opts?: { readonly mode?: 'replace' | 'merge' },
  ): Promise<void> {
    const scope = options.trustedScope.value
    if (!scope || !isKnowledgeOceanReleasesEnabled()) {
      summarySeq += 1
      summaryByDesignId.value = {}
      return
    }
    const mode = opts?.mode ?? 'replace'
    if (mode === 'merge') {
      lastRequestedDesignIds = [...new Set([...lastRequestedDesignIds, ...designIds])]
    } else {
      lastRequestedDesignIds = [...new Set(designIds)]
    }
    const mySeq = ++summarySeq
    const owner = {
      scope,
      scopeEpoch: options.scopeEpoch.value,
      telemetryEpoch: options.telemetryEpoch.value,
      routeGeneration,
      gateGeneration,
    }
    const graphIdAtStart = getGraphContentId()
    try {
      const map = await service.loadDesignReleaseSummaries(scope, designIds, graphIdAtStart)
      if (
        disposed ||
        mySeq !== summarySeq ||
        !isOwnerTupleCurrent(owner) ||
        getGraphContentId() !== graphIdAtStart
      ) {
        return
      }
      if (mode === 'merge') {
        summaryByDesignId.value = { ...summaryByDesignId.value, ...map }
      } else {
        summaryByDesignId.value = map
      }
    } catch {
      // Preserve previous valid state on transient summary refresh failure.
    }
  }

  async function openReviewForDesign(
    head: DesignHead,
    opts?: { evidenceHandle?: TrustedTrialEvidenceHandle | null },
  ): Promise<void> {
    const scope = options.trustedScope.value
    if (!isKnowledgeOceanReleasesEnabled()) {
      invalidateAll('发布候选功能开关已关闭。')
      return
    }
    if (!scope) {
      invalidateAll('请先登录有效的知易通账号。')
      return
    }
    revokeActiveEvidenceAndTicket()
    const fence = startFence(scope)
    const myReviewSeq = ++reviewSeq
    reviewOpen.value = true
    historyOpen.value = false
    historyOpenGen += 1
    historySeq += 1
    loading.value = true
    submitting.value = false
    humanConfirmed.value = false
    activeHead.value = head
    activePlan.value = null
    assessment.value = null
    lastResultBanner.value = ''
    errorMessage.value = ''
    activeEvidenceHandle.value = opts?.evidenceHandle ? markRaw(opts.evidenceHandle) : null

    try {
      const res = await service.reviewDesignForRelease({
        scope,
        sessionEpoch: fence.scopeEpoch,
        routeGeneration: fence.routeGeneration,
        gateGeneration: fence.gateGeneration,
        designId: head.designId,
        designVersion: head.headVersion,
        graphContentId: getGraphContentId(),
        evidenceHandle: activeEvidenceHandle.value,
      })
      if (myReviewSeq !== reviewSeq || !isFenceCurrent(fence)) return
      if (!res.ok) {
        errorMessage.value = res.message
        return
      }
      activeHead.value = res.data.head ?? head
      activePlan.value = res.data.plan
      assessment.value = res.data.assessment
      activeTicketId.value = res.data.ticketId
      activeReleaseId.value = res.data.releaseId
      activeExpectedRevision.value = res.data.expectedRevision
      activeIntent.value = res.data.intent
      activeParentCandidateVersion.value = res.data.parentCandidateVersion
      activeOperationId.value = res.data.operationId
      activeNonce.value = res.data.nonce
    } catch (err) {
      if (myReviewSeq !== reviewSeq || !isFenceCurrent(fence)) return
      errorMessage.value = err instanceof Error ? err.message : '加载发布候选审核失败。'
    } finally {
      if (myReviewSeq === reviewSeq && isFenceCurrent(fence)) {
        loading.value = false
      }
    }
  }

  async function freezeAndRegisterCandidate(): Promise<boolean> {
    const fence = activeFence
    if (!canFreeze.value || !isFenceCurrent(fence) || !activeHead.value) return false
    const myCommitSeq = ++commitSeq
    const ticketId = activeTicketId.value
    const releaseId = activeReleaseId.value
    const expectedRevision = activeExpectedRevision.value
    const intent = activeIntent.value
    const parentCandidateVersion = activeParentCandidateVersion.value
    const operationId = activeOperationId.value
    const nonce = activeNonce.value
    const head = activeHead.value
    const evidenceHandle = activeEvidenceHandle.value

    submitting.value = true
    errorMessage.value = ''
    try {
      const res = await service.commitReleaseCandidate({
        scope: fence.scope,
        sessionEpoch: fence.scopeEpoch,
        routeGeneration: fence.routeGeneration,
        gateGeneration: fence.gateGeneration,
        ticketId,
        releaseId,
        expectedRevision,
        intent,
        parentCandidateVersion,
        operationId,
        nonce,
        designId: head.designId,
        designVersion: head.headVersion,
        graphContentId: getGraphContentId(),
        evidenceHandle,
      })
      if (myCommitSeq !== commitSeq || !isFenceCurrent(fence)) return false
      if (!res.ok) {
        errorMessage.value = res.message
        humanConfirmed.value = false
        activeTicketId.value = ''
        return false
      }
      lastResultBanner.value = `已冻结候选 ${res.data.commit.head.releaseId}（v${res.data.commit.head.headCandidateVersion}）：${res.data.displayLabel}`
      revokeActiveEvidenceAndTicket()
      humanConfirmed.value = false
      await refreshSummaries([head.designId], { mode: 'merge' })
      return true
    } catch (err) {
      if (myCommitSeq !== commitSeq || !isFenceCurrent(fence)) return false
      errorMessage.value = err instanceof Error ? err.message : '登记发布候选失败。'
      humanConfirmed.value = false
      return false
    } finally {
      if (myCommitSeq === commitSeq && isFenceCurrent(fence)) {
        submitting.value = false
      }
    }
  }

  async function openHistory(designId?: string, page = 1): Promise<void> {
    const scope = options.trustedScope.value
    if (!isKnowledgeOceanReleasesEnabled() || !scope) return
    const myHistorySeq = ++historySeq
    const myOpenGen = historyOpenGen
    const owner = {
      scope,
      scopeEpoch: options.scopeEpoch.value,
      telemetryEpoch: options.telemetryEpoch.value,
      routeGeneration,
      gateGeneration,
    }
    historyFilterDesignId.value = designId
    historyPage.value = page
    historyOpen.value = true
    loading.value = true
    errorMessage.value = ''
    try {
      const pageRes = await releaseRepo.list(scope, {
        designId,
        page,
        pageSize: 20,
      })
      if (disposed || myHistorySeq !== historySeq || myOpenGen !== historyOpenGen || !isOwnerTupleCurrent(owner)) {
        return
      }
      if (!pageRes.ok) {
        errorMessage.value = pageRes.message
        return
      }
      const rows: ReleaseHistoryRow[] = []
      const graphId = getGraphContentId()
      for (const item of pageRes.data.items) {
        if (!item.head) {
          rows.push({
            item,
            effectiveState: 'unknown',
            staleReasons: [],
            displayLabel: '记录异常（已只读保护）',
          })
          continue
        }
        const live = await service.evaluateCandidateLiveState(scope, item.head, graphId)
        if (disposed || myHistorySeq !== historySeq || myOpenGen !== historyOpenGen || !isOwnerTupleCurrent(owner)) {
          return
        }
        rows.push({
          item,
          effectiveState: live.effectiveState,
          staleReasons: live.staleReasons,
          displayLabel: live.displayLabel,
        })
      }
      historyRows.value = rows
      historyTotal.value = pageRes.data.total
      historyHasMore.value = pageRes.data.hasMore
    } catch (err) {
      if (disposed || myHistorySeq !== historySeq || myOpenGen !== historyOpenGen || !isOwnerTupleCurrent(owner)) {
        return
      }
      errorMessage.value = err instanceof Error ? err.message : '加载发布候选历史失败。'
    } finally {
      if (!disposed && myHistorySeq === historySeq) {
        loading.value = false
      }
    }
  }

  async function revokeCandidate(
    head: ReleaseHead,
    reason: ReleaseRevocationReason,
    note?: string,
  ): Promise<boolean> {
    const scope = options.trustedScope.value
    if (!scope || !isKnowledgeOceanReleasesEnabled()) return false
    const myRevokeSeq = ++revokeSeq
    const owner = {
      scope,
      scopeEpoch: options.scopeEpoch.value,
      telemetryEpoch: options.telemetryEpoch.value,
      routeGeneration,
      gateGeneration,
    }
    submitting.value = true
    errorMessage.value = ''
    try {
      const res = await service.revokeReleaseCandidate({
        scope,
        releaseId: head.releaseId,
        expectedRevision: head.revision,
        reason,
        note,
      })
      if (disposed || myRevokeSeq !== revokeSeq || !isOwnerTupleCurrent(owner)) {
        return false
      }
      if (!res.ok) {
        errorMessage.value = res.message
        return false
      }
      if (historyOpen.value) {
        await openHistory(historyFilterDesignId.value, historyPage.value)
      }
      if (disposed || myRevokeSeq !== revokeSeq || !isOwnerTupleCurrent(owner)) {
        return false
      }
      await refreshSummaries([head.designId], { mode: 'merge' })
      return true
    } catch (err) {
      if (disposed || myRevokeSeq !== revokeSeq || !isOwnerTupleCurrent(owner)) {
        return false
      }
      errorMessage.value = err instanceof Error ? err.message : '撤销发布候选失败。'
      return false
    } finally {
      if (!disposed && myRevokeSeq === revokeSeq) {
        submitting.value = false
      }
    }
  }

  function closeReview(): void {
    invalidateAll('', { keepHistoryOpen: historyOpen.value })
  }

  function closeHistory(): void {
    historyOpenGen += 1
    historySeq += 1
    historyOpen.value = false
    historyRows.value = []
    historyTotal.value = 0
    historyPage.value = 1
    historyHasMore.value = false
    historyFilterDesignId.value = undefined
    if (!reviewOpen.value) {
      loading.value = false
    }
  }

  function buildReleaseGraphLocateTarget(focusStepId?: string): ReleaseGraphLocateTarget | null {
    if (!isFenceCurrent(activeFence) || !activeHead.value || !activePlan.value || !assessment.value) {
      return null
    }
    const stepStatuses: Record<string, 'eligible' | 'blocked'> = {}
    const steps = assessment.value.stepAssessments.map(s => {
      const st: 'eligible' | 'blocked' = s.eligible ? 'eligible' : 'blocked'
      stepStatuses[s.stepId] = st
      return {
        stepId: s.stepId,
        title: s.title,
        capabilityId: s.capabilityId,
        capabilityVersion: s.capabilityVersion,
        status: st,
      }
    })
    return {
      mode: 'release-review',
      designId: activeHead.value.designId,
      designVersion: activeHead.value.headVersion,
      ...(activeReleaseId.value ? { releaseId: activeReleaseId.value } : {}),
      graphContentId: getGraphContentId(),
      catalogSignature: activePlan.value.catalogSignature,
      rulesVersion: activePlan.value.rulesVersion,
      capabilityIds: [...new Set(activePlan.value.steps.map(s => `${s.capabilityId}@v${s.capabilityVersion}`))],
      stepStatuses,
      steps,
      ...(focusStepId ? { focusStepId } : {}),
      label: `候选审核 · ${activeHead.value.title} v${activeHead.value.headVersion}`,
    }
  }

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
      summarySeq += 1
      lastRequestedDesignIds = []
      summaryByDesignId.value = {}
      lastResultBanner.value = ''
      invalidateAll('')
    },
  )

  if (options.activeRoute) {
    watch(options.activeRoute, route => {
      routeGeneration += 1
      if (route !== '/workflow') {
        invalidateAll('已离开工作流页面，发布候选审核已自动撤销并清理。')
      }
    })
  }

  if (options.currentGraphContentId) {
    watch(options.currentGraphContentId, (next, prev) => {
      if (prev && next !== prev) {
        if (reviewOpen.value) {
          invalidateAll('当前知识海洋图谱版本已变更，旧审核确认已作废，请重新审核。', {
            keepHistoryOpen: historyOpen.value,
          })
        }
        if (historyOpen.value) {
          void openHistory(historyFilterDesignId.value, historyPage.value)
        }
        if (lastRequestedDesignIds.length > 0) {
          void refreshSummaries(lastRequestedDesignIds, { mode: 'replace' })
        }
      }
    })
  }

  gateUnsub = subscribeKnowledgeOceanGateChange(() => {
    gateGeneration += 1
    const enabled = isKnowledgeOceanReleasesEnabled()
    releasesEnabled.value = enabled
    if (!enabled) {
      summarySeq += 1
      lastRequestedDesignIds = []
      summaryByDesignId.value = {}
      lastResultBanner.value = ''
      invalidateAll('')
    }
  })

  designSyncUnsub = subscribeDesignInvalidation(() => {
    if (reviewOpen.value) {
      invalidateAll('源设计已在另一标签页更新或归档，旧审核确认已作废，请重新审核。', {
        keepHistoryOpen: historyOpen.value,
      })
    }
    if (historyOpen.value) {
      void openHistory(historyFilterDesignId.value, historyPage.value)
    }
    if (lastRequestedDesignIds.length > 0) {
      void refreshSummaries(lastRequestedDesignIds, { mode: 'replace' })
    }
  })

  releaseSyncUnsub = subscribeReleaseInvalidation(() => {
    if (historyOpen.value) {
      void openHistory(historyFilterDesignId.value, historyPage.value)
    }
    if (lastRequestedDesignIds.length > 0) {
      void refreshSummaries(lastRequestedDesignIds, { mode: 'replace' })
    }
  })

  onBeforeUnmount(() => {
    disposed = true
    summarySeq += 1
    gateUnsub?.()
    gateUnsub = null
    designSyncUnsub?.()
    designSyncUnsub = null
    releaseSyncUnsub?.()
    releaseSyncUnsub = null
    invalidateAll('')
    if (ownsReleaseRepo) {
      releaseRepo.close()
    }
  })

  return {
    releasesEnabled,
    reviewOpen,
    historyOpen,
    loading,
    submitting,
    activeHead,
    activePlan,
    assessment,
    humanConfirmed,
    lastResultBanner,
    errorMessage,
    summaryByDesignId,
    historyRows,
    historyTotal,
    historyPage,
    historyHasMore,
    canFreeze,
    refreshSummaries,
    openReviewForDesign,
    freezeAndRegisterCandidate,
    openHistory,
    revokeCandidate,
    closeReview,
    closeHistory,
    buildReleaseGraphLocateTarget,
    invalidateAll,
  }
}
