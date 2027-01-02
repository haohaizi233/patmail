// Vue composable wiring Phase 14.9 Release Candidate (RC) review, freeze, history & revoke.
// Enforces immutable ReleaseSessionFence ownership on EVERY async continuation (A12, A13, A15, A24).

import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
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
  readonly getPolicy?: () => ReleaseEligibilityPolicySnapshot
}

interface ReleaseSessionFence {
  readonly generation: number
  readonly scope: TrustedDesignScope
  readonly scopeEpoch: number
  readonly telemetryEpoch: string
  readonly route: string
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
  const activeNonce = ref('')
  const activeEvidenceHandle = ref<TrustedTrialEvidenceHandle | null>(null)
  const lastResultBanner = ref('')
  const errorMessage = ref('')
  const summaryByDesignId = ref<Record<string, DesignReleaseCardSummary>>({})
  const historyRows = ref<ReleaseHistoryRow[]>([])
  const historyTotal = ref(0)
  const historyPage = ref(1)
  const historyHasMore = ref(false)
  const historyFilterDesignId = ref<string | undefined>(undefined)

  let generationCounter = 0
  let gateGeneration = 0
  let activeFence: ReleaseSessionFence | null = null
  const hasActiveFence = ref(false)
  let disposed = false
  let gateUnsub: (() => void) | null = null
  let designSyncUnsub: (() => void) | null = null
  let releaseSyncUnsub: (() => void) | null = null

  const getGraphContentId = () => options.currentGraphContentId?.value || 'graph-current'

  const service = createReleaseService({
    designRepo: options.designRepo,
    releaseRepo,
    isGateEnabled: () => isKnowledgeOceanReleasesEnabled(),
    getPolicy: options.getPolicy,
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
    if (!isKnowledgeOceanReleasesEnabled()) return false
    if (!isSessionScopeValid(fence.scope, options.trustedScope.value)) return false
    if (options.scopeEpoch.value !== fence.scopeEpoch) return false
    if (options.telemetryEpoch.value !== fence.telemetryEpoch) return false
    if (options.activeRoute && options.activeRoute.value !== '/workflow') return false
    return true
  }

  function revokeActiveEvidenceAndTicket(): void {
    service.invalidateAll()
    activeTicketId.value = ''
    activeOperationId.value = ''
    activeReleaseId.value = ''
    activeNonce.value = ''
    if (activeEvidenceHandle.value) {
      revokeTrialEvidenceHandle(activeEvidenceHandle.value)
      activeEvidenceHandle.value = null
    }
  }

  function invalidateAll(reason = '', opts?: { keepHistoryOpen?: boolean }): void {
    generationCounter += 1
    activeFence = null
    hasActiveFence.value = false
    revokeActiveEvidenceAndTicket()
    reviewOpen.value = false
    if (!opts?.keepHistoryOpen) {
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
      gateGeneration,
    }
    activeFence = fence
    hasActiveFence.value = true
    return fence
  }

  async function refreshSummaries(designIds: readonly string[]): Promise<void> {
    const scope = options.trustedScope.value
    if (!scope || !isKnowledgeOceanReleasesEnabled()) {
      summaryByDesignId.value = {}
      return
    }
    const gen = generationCounter
    const map = await service.loadDesignReleaseSummaries(scope, designIds, getGraphContentId())
    if (disposed || gen !== generationCounter || !isSessionScopeValid(scope, options.trustedScope.value)) {
      return
    }
    summaryByDesignId.value = map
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
    reviewOpen.value = true
    historyOpen.value = false
    loading.value = true
    submitting.value = false
    humanConfirmed.value = false
    activeHead.value = head
    activePlan.value = null
    assessment.value = null
    lastResultBanner.value = ''
    errorMessage.value = ''
    activeEvidenceHandle.value = opts?.evidenceHandle ?? null

    try {
      const res = await service.reviewDesignForRelease({
        scope,
        sessionEpoch: fence.scopeEpoch,
        routeGeneration: 1,
        gateGeneration: fence.gateGeneration,
        designId: head.designId,
        designVersion: head.headVersion,
        graphContentId: getGraphContentId(),
        evidenceHandle: activeEvidenceHandle.value,
      })
      if (!isFenceCurrent(fence)) return
      if (!res.ok) {
        errorMessage.value = res.message
        return
      }
      activeHead.value = res.data.head ?? head
      activePlan.value = res.data.plan
      assessment.value = res.data.assessment
      activeTicketId.value = res.data.ticketId
      activeReleaseId.value = res.data.releaseId
      activeOperationId.value = res.data.operationId
      activeNonce.value = res.data.nonce
    } catch (err) {
      if (!isFenceCurrent(fence)) return
      errorMessage.value = err instanceof Error ? err.message : '加载发布候选审核失败。'
    } finally {
      if (isFenceCurrent(fence)) {
        loading.value = false
      }
    }
  }

  async function freezeAndRegisterCandidate(): Promise<boolean> {
    const fence = activeFence
    if (!canFreeze.value || !isFenceCurrent(fence) || !activeHead.value) return false
    const ticketId = activeTicketId.value
    const releaseId = activeReleaseId.value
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
        routeGeneration: 1,
        gateGeneration: fence.gateGeneration,
        ticketId,
        releaseId,
        operationId,
        nonce,
        designId: head.designId,
        designVersion: head.headVersion,
        graphContentId: getGraphContentId(),
        evidenceHandle,
      })
      if (!isFenceCurrent(fence)) return false
      if (!res.ok) {
        errorMessage.value = res.message
        humanConfirmed.value = false
        activeTicketId.value = ''
        return false
      }
      lastResultBanner.value = `已冻结候选 ${res.data.commit.head.releaseId}（v${res.data.commit.head.headCandidateVersion}）：${res.data.displayLabel}`
      revokeActiveEvidenceAndTicket()
      humanConfirmed.value = false
      await refreshSummaries([head.designId])
      return true
    } catch (err) {
      if (!isFenceCurrent(fence)) return false
      errorMessage.value = err instanceof Error ? err.message : '登记发布候选失败。'
      humanConfirmed.value = false
      return false
    } finally {
      if (isFenceCurrent(fence)) {
        submitting.value = false
      }
    }
  }

  async function openHistory(designId?: string, page = 1): Promise<void> {
    const scope = options.trustedScope.value
    if (!isKnowledgeOceanReleasesEnabled() || !scope) return
    historyFilterDesignId.value = designId
    historyPage.value = page
    historyOpen.value = true
    loading.value = true
    errorMessage.value = ''
    const gen = generationCounter
    try {
      const pageRes = await releaseRepo.list(scope, {
        designId,
        page,
        pageSize: 20,
      })
      if (disposed || gen !== generationCounter || !isSessionScopeValid(scope, options.trustedScope.value)) {
        return
      }
      if (!pageRes.ok) {
        errorMessage.value = pageRes.message
        return
      }
      const rows: ReleaseHistoryRow[] = []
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
        const live = await service.evaluateCandidateLiveState(scope, item.head, getGraphContentId())
        rows.push({
          item,
          effectiveState: live.effectiveState,
          staleReasons: live.staleReasons,
          displayLabel: live.displayLabel,
        })
      }
      if (disposed || gen !== generationCounter || !isSessionScopeValid(scope, options.trustedScope.value)) {
        return
      }
      historyRows.value = rows
      historyTotal.value = pageRes.data.total
      historyHasMore.value = pageRes.data.hasMore
    } finally {
      if (gen === generationCounter) {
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
      if (!res.ok) {
        errorMessage.value = res.message
        return false
      }
      await openHistory(historyFilterDesignId.value, historyPage.value)
      await refreshSummaries([head.designId])
      return true
    } finally {
      submitting.value = false
    }
  }

  function closeReview(): void {
    invalidateAll('', { keepHistoryOpen: historyOpen.value })
  }

  function closeHistory(): void {
    historyOpen.value = false
    historyRows.value = []
    historyFilterDesignId.value = undefined
  }

  function buildReleaseGraphLocateTarget(focusStepId?: string): ReleaseGraphLocateTarget | null {
    if (!isFenceCurrent(activeFence) || !activeHead.value || !activePlan.value || !assessment.value) {
      return null
    }
    const stepStatuses: Record<string, 'eligible' | 'blocked'> = {}
    const steps = assessment.value.stepAssessments.map(s => {
      const st = s.eligible ? 'eligible' : 'blocked'
      stepStatuses[s.stepId] = st
      return {
        stepId: s.stepId,
        title: s.title,
        capabilityId: s.capabilityId,
        capabilityVersion: s.capabilityVersion,
        status: st as 'eligible' | 'blocked',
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
      summaryByDesignId.value = {}
      lastResultBanner.value = ''
      invalidateAll('')
    },
  )

  if (options.activeRoute) {
    watch(options.activeRoute, route => {
      if (route !== '/workflow') {
        invalidateAll('已离开工作流页面，发布候选审核已自动撤销并清理。')
      }
    })
  }

  gateUnsub = subscribeKnowledgeOceanGateChange(() => {
    gateGeneration += 1
    const enabled = isKnowledgeOceanReleasesEnabled()
    releasesEnabled.value = enabled
    if (!enabled) {
      summaryByDesignId.value = {}
      lastResultBanner.value = ''
      invalidateAll('')
    }
  })

  designSyncUnsub = subscribeDesignInvalidation(() => {
    if (reviewOpen.value) {
      invalidateAll('源设计已在另一标签页更新或归档，旧审核确认已作废，请重新审核。')
    }
  })

  releaseSyncUnsub = subscribeReleaseInvalidation(() => {
    if (historyOpen.value) {
      void openHistory(historyFilterDesignId.value, historyPage.value)
    }
  })

  onBeforeUnmount(() => {
    disposed = true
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
