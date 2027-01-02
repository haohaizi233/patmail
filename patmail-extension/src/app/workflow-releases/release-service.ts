// Host service orchestrating authoritative reads, eligibility review, one-shot ticket
// consumption, cross-DB TOCTOU re-validation, and independent release repository writes.
// UI-supplied JSON evidence flags are NEVER trusted.

import { CAPABILITY_DEFINITIONS } from '../../workflow/capabilities/registry'
import type { CapabilityDefinition } from '../../workflow/capabilities/types'
import type { DesignRepository } from '../../workflow/designs/repository'
import { getAuthoritativeDesignCatalog } from '../../workflow/designs/validation'
import { buildQualificationPlan } from '../../workflow/releases/candidate-plan'
import type {
  EligibilityAssessment,
  QualificationPlan,
  ReleaseEffectiveState,
  ReleaseHead,
  ReleaseOperationResult,
  ReleaseRevocationReason,
  ReleaseStaleReason,
} from '../../workflow/releases/contracts'
import {
  assessReleaseEligibility,
  computeLiveReleaseEffectiveState,
} from '../../workflow/releases/eligibility'
import {
  buildPersistedTrialEvidenceSummary,
  type VerifiedTrialEvidenceSnapshot,
} from '../../workflow/releases/evidence'
import {
  getReleaseEligibilityPolicy,
  type ReleaseEligibilityPolicySnapshot,
} from '../../workflow/releases/policy'
import type {
  ReleaseMutationCommit,
  ReleaseRepository,
} from '../../workflow/releases/repository'
import type { TrustedDesignScope } from '../../workflow/releases/scope'
import {
  resolveTrustedTrialEvidenceHandle,
  type TrustedTrialEvidenceHandle,
} from '../workflow-trials/evidence-registry'
import {
  createReleaseReviewAuthority,
  type ReleaseReviewAuthority,
} from './review-authority'

export interface CreateReleaseServiceOptions {
  readonly designRepo: DesignRepository
  readonly releaseRepo: ReleaseRepository
  readonly isGateEnabled: () => boolean
  readonly getPolicy?: () => ReleaseEligibilityPolicySnapshot
  readonly getCatalogCapabilities?: () => readonly CapabilityDefinition[]
  readonly getCatalogSignature?: () => string
  readonly getRulesVersion?: () => string
  readonly authority?: ReleaseReviewAuthority
}

export interface ReviewDesignForReleaseInput {
  readonly scope: TrustedDesignScope
  readonly sessionEpoch: number
  readonly routeGeneration: number
  readonly gateGeneration: number
  readonly designId: string
  readonly designVersion?: number
  readonly graphContentId: string
  readonly evidenceHandle: unknown
  readonly operationId?: string
  readonly releaseId?: string
}

export interface ReviewDesignForReleaseResult {
  readonly head: import('../../workflow/designs/contracts').DesignHead | null
  readonly version: import('../../workflow/designs/contracts').DesignVersion | null
  readonly plan: QualificationPlan | null
  readonly assessment: EligibilityAssessment
  readonly ticketId: string
  readonly operationId: string
  readonly releaseId: string
  readonly nonce: string
  readonly evidenceHandleId: string
  readonly evidenceDigest: string
}

export interface CommitReleaseCandidateInput {
  readonly scope: TrustedDesignScope
  readonly sessionEpoch: number
  readonly routeGeneration: number
  readonly gateGeneration: number
  readonly ticketId: string
  readonly releaseId: string
  readonly operationId: string
  readonly nonce: string
  readonly designId: string
  readonly designVersion?: number
  readonly graphContentId: string
  readonly evidenceHandle: unknown
  readonly expectedRevision?: number
}

export interface CommitReleaseCandidateResult {
  readonly commit: ReleaseMutationCommit
  readonly effectiveState: ReleaseEffectiveState
  readonly staleReasons: readonly ReleaseStaleReason[]
  readonly displayLabel: string
}

export interface DesignReleaseCardSummary {
  readonly designId: string
  readonly latestReleaseId: string | null
  readonly candidateVersion: number
  readonly persistedState: 'qualified' | 'revoked' | null
  readonly effectiveState: 'none' | ReleaseEffectiveState
  readonly displayLabel: string
  readonly staleReasons: readonly ReleaseStaleReason[]
  readonly updatedAt: string
}

function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10)
  return `${prefix}_${Date.now().toString(36)}_${rand}`
}

export function createReleaseService(options: CreateReleaseServiceOptions) {
  const authority = options.authority ?? createReleaseReviewAuthority()
  const getPolicy = options.getPolicy ?? (() => getReleaseEligibilityPolicy())
  const getCatalogCaps = options.getCatalogCapabilities ?? (() => CAPABILITY_DEFINITIONS)
  const getCatalogSig = options.getCatalogSignature ?? (() => getAuthoritativeDesignCatalog().registrySignature)
  const getRulesVer = options.getRulesVersion ?? (() => getAuthoritativeDesignCatalog().rulesVersion)

  async function reviewDesignForRelease(
    input: ReviewDesignForReleaseInput,
  ): Promise<ReleaseOperationResult<ReviewDesignForReleaseResult>> {
    if (!options.isGateEnabled()) {
      return { ok: false, code: 'RELEASE_GATE_DISABLED', message: '发布候选功能开关未开启。' }
    }
    const loaded = await options.designRepo.load(input.scope, input.designId, input.designVersion)
    if (!loaded.ok) {
      return { ok: false, code: 'RELEASE_NOT_FOUND', message: loaded.message }
    }
    const head = loaded.data.head
    const version = loaded.data.version
    const effectiveGraphContentId =
      options.isGateEnabled() && input.graphContentId && input.graphContentId !== 'graph-current'
        ? input.graphContentId
        : (version?.source?.graphContentId || input.graphContentId)
    const policy = getPolicy()
    const catalogCapabilities = getCatalogCaps()
    const catalogSignature = getCatalogSig()
    const rulesVersion = getRulesVer()

    // ONLY resolve genuine host-minted evidence handles; arbitrary UI JSON resolves to null.
    const verifiedEvidence: VerifiedTrialEvidenceSnapshot | null = resolveTrustedTrialEvidenceHandle(
      input.evidenceHandle,
      { scope: input.scope, sessionEpoch: input.sessionEpoch },
    )

    const planRes = version
      ? buildQualificationPlan({
          content: version.content,
          catalogCapabilities,
          catalogSignature,
          rulesVersion,
          graphContentId: effectiveGraphContentId,
          policy,
        })
      : { ok: false as const, plan: null, diagnostics: [] }

    const assessment = assessReleaseEligibility({
      head,
      version,
      designHealth: loaded.data.health,
      catalogCapabilities,
      catalogSignature,
      rulesVersion,
      graphContentId: effectiveGraphContentId,
      policy,
      verifiedEvidence,
      planOverride: planRes.plan,
    })

    const releaseId = input.releaseId ?? makeId('kr')
    const operationId = input.operationId ?? makeId('krop')
    const nonce = makeId('nonce')
    let ticketId = ''
    let evidenceHandleId = ''
    let evidenceDigest = ''

    if (
      assessment.canConfirm &&
      head &&
      version &&
      planRes.plan &&
      verifiedEvidence &&
      input.evidenceHandle &&
      typeof input.evidenceHandle === 'object'
    ) {
      const evSummary = buildPersistedTrialEvidenceSummary(verifiedEvidence)
      evidenceHandleId = (input.evidenceHandle as TrustedTrialEvidenceHandle).handleId
      evidenceDigest = evSummary.evidenceDigest
      ticketId = authority.issueTicket({
        scopeKey: input.scope.scopeKey,
        sessionEpoch: input.sessionEpoch,
        accountEpoch: input.scope.accountEpoch,
        authEpoch: input.scope.authEpoch,
        connectionVersion: input.scope.connectionVersion,
        telemetryScopeEpoch: input.scope.telemetryScopeEpoch,
        routeGeneration: input.routeGeneration,
        gateGeneration: input.gateGeneration,
        designId: head.designId,
        designVersion: version.version,
        designRevision: head.revision,
        designContentDigest: version.contentDigest,
        designLifecycle: head.lifecycle,
        designHealth: loaded.data.health.status,
        designCompatibility: head.compatibilityStatus,
        graphContentId: effectiveGraphContentId,
        catalogSignature,
        rulesVersion,
        policyVersion: policy.policyVersion,
        policyDigest: policy.policyDigest,
        planDigest: planRes.plan.planDigest,
        evidenceHandleId,
        evidenceDigest,
        operationId,
        intent: 'create_rc',
        nonce,
      })
    }

    return {
      ok: true,
      data: {
        head,
        version,
        plan: planRes.plan,
        assessment,
        ticketId,
        operationId,
        releaseId,
        nonce,
        evidenceHandleId,
        evidenceDigest,
      },
    }
  }

  async function commitReleaseCandidate(
    input: CommitReleaseCandidateInput,
  ): Promise<ReleaseOperationResult<CommitReleaseCandidateResult>> {
    if (!options.isGateEnabled()) {
      return { ok: false, code: 'RELEASE_GATE_DISABLED', message: '发布候选功能开关已关闭，提交已拒绝。' }
    }

    // 1. Pre-commit authoritative re-read of design head/version
    const preRead = await options.designRepo.load(input.scope, input.designId, input.designVersion)
    if (!preRead.ok || !preRead.data.head || !preRead.data.version) {
      return { ok: false, code: 'RELEASE_NOT_FOUND', message: '源设计版本已不存在或不可读取，已阻断提交。' }
    }
    const policy = getPolicy()
    const catalogCapabilities = getCatalogCaps()
    const catalogSignature = getCatalogSig()
    const rulesVersion = getRulesVer()
    const effectiveGraphContentId =
      input.graphContentId && input.graphContentId !== 'graph-current'
        ? input.graphContentId
        : (preRead.data.version.source?.graphContentId || input.graphContentId)

    const verifiedEvidence = resolveTrustedTrialEvidenceHandle(input.evidenceHandle, {
      scope: input.scope,
      sessionEpoch: input.sessionEpoch,
    })
    if (!verifiedEvidence) {
      return { ok: false, code: 'RELEASE_EVIDENCE_INVALID', message: '当前会话受控试运行证据已失效或伪造，请重新运行试运行。' }
    }

    const planRes = buildQualificationPlan({
      content: preRead.data.version.content,
      catalogCapabilities,
      catalogSignature,
      rulesVersion,
      graphContentId: effectiveGraphContentId,
      policy,
    })
    const assessment = assessReleaseEligibility({
      head: preRead.data.head,
      version: preRead.data.version,
      designHealth: preRead.data.health,
      catalogCapabilities,
      catalogSignature,
      rulesVersion,
      graphContentId: effectiveGraphContentId,
      policy,
      verifiedEvidence,
      planOverride: planRes.plan,
    })
    if (!assessment.canConfirm || !planRes.plan) {
      return {
        ok: false,
        code: 'RELEASE_VALIDATION_FAILED',
        message: assessment.blockingItems[0]?.message ?? '资格审核未通过，无法冻结候选。',
      }
    }

    const evSummary = buildPersistedTrialEvidenceSummary(verifiedEvidence)
    const evidenceHandleId = (input.evidenceHandle as TrustedTrialEvidenceHandle).handleId

    // 2. Synchronous one-shot ticket verify & consume
    const ticketCheck = authority.verifyAndConsumeTicket(input.ticketId, {
      gateEnabled: options.isGateEnabled(),
      scopeKey: input.scope.scopeKey,
      sessionEpoch: input.sessionEpoch,
      accountEpoch: input.scope.accountEpoch,
      authEpoch: input.scope.authEpoch,
      connectionVersion: input.scope.connectionVersion,
      telemetryScopeEpoch: input.scope.telemetryScopeEpoch,
      routeGeneration: input.routeGeneration,
      gateGeneration: input.gateGeneration,
      designId: preRead.data.head.designId,
      designVersion: preRead.data.version.version,
      designRevision: preRead.data.head.revision,
      designContentDigest: preRead.data.version.contentDigest,
      designLifecycle: preRead.data.head.lifecycle,
      designHealth: preRead.data.health.status,
      designCompatibility: preRead.data.head.compatibilityStatus,
      graphContentId: effectiveGraphContentId,
      catalogSignature,
      rulesVersion,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      planDigest: planRes.plan.planDigest,
      evidenceHandleId,
      evidenceDigest: evSummary.evidenceDigest,
      operationId: input.operationId,
      intent: 'create_rc',
      nonce: input.nonce,
    })
    if (!ticketCheck.ok) {
      return { ok: false, code: 'RELEASE_TICKET_INVALID', message: ticketCheck.reason }
    }

    // 3. Atomic write into independent `patmail-ocean-releases`
    const commitRes = await options.releaseRepo.create({
      scope: input.scope,
      releaseId: input.releaseId,
      operationId: input.operationId,
      expectedRevision: input.expectedRevision,
      title: preRead.data.head.title,
      designId: preRead.data.head.designId,
      designVersion: preRead.data.version.version,
      designRevision: preRead.data.head.revision,
      designContentDigest: preRead.data.version.contentDigest,
      frozenPlanDigest: planRes.plan.planDigest,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      catalogSignature,
      rulesVersion,
      graphContentId: effectiveGraphContentId,
      evidenceSummary: evSummary,
      assessment,
    })
    if (!commitRes.ok) return commitRes

    // 4. Post-commit authoritative re-read (honest cross-DB TOCTOU defense)
    const postRead = await options.designRepo.load(input.scope, input.designId)
    const live = computeLiveReleaseEffectiveState(commitRes.data.head, {
      designHead: postRead.ok ? postRead.data.head : null,
      designHealth: postRead.ok ? postRead.data.health : { status: 'missing_head', reason: '无法复读源设计' },
      graphContentId: effectiveGraphContentId,
      catalogSignature: getCatalogSig(),
      rulesVersion: getRulesVer(),
      policyVersion: getPolicy().policyVersion,
      policyDigest: getPolicy().policyDigest,
    })

    return {
      ok: true,
      data: {
        commit: commitRes.data,
        effectiveState: live.effectiveState,
        staleReasons: live.staleReasons,
        displayLabel: live.displayLabel,
      },
    }
  }

  async function evaluateCandidateLiveState(
    scope: TrustedDesignScope,
    head: ReleaseHead,
    graphContentId: string,
  ) {
    const designRead = await options.designRepo.load(scope, head.designId)
    const policy = getPolicy()
    const effectiveGraphContentId =
      graphContentId && graphContentId !== 'graph-current'
        ? graphContentId
        : (designRead.ok && designRead.data.version?.source?.graphContentId) || head.graphContentId
    return computeLiveReleaseEffectiveState(head, {
      designHead: designRead.ok ? designRead.data.head : null,
      designHealth: designRead.ok ? designRead.data.health : { status: 'missing_head', reason: '源设计不可读取' },
      graphContentId: effectiveGraphContentId,
      catalogSignature: getCatalogSig(),
      rulesVersion: getRulesVer(),
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
    })
  }

  async function loadDesignReleaseSummaries(
    scope: TrustedDesignScope,
    designIds: readonly string[],
    graphContentId: string,
  ): Promise<Record<string, DesignReleaseCardSummary>> {
    const result: Record<string, DesignReleaseCardSummary> = {}
    if (!options.isGateEnabled()) return result
    const listRes = await options.releaseRepo.list(scope, { page: 1, pageSize: 100 })
    if (!listRes.ok) return result
    const latestByDesign = new Map<string, ReleaseHead>()
    for (const item of listRes.data.items) {
      if (!item.head) continue
      if (!latestByDesign.has(item.head.designId)) {
        latestByDesign.set(item.head.designId, item.head)
      }
    }
    for (const did of designIds) {
      const head = latestByDesign.get(did)
      if (!head) {
        result[did] = {
          designId: did,
          latestReleaseId: null,
          candidateVersion: 0,
          persistedState: null,
          effectiveState: 'none',
          displayLabel: '尚无候选',
          staleReasons: [],
          updatedAt: '',
        }
        continue
      }
      const live = await evaluateCandidateLiveState(scope, head, graphContentId)
      result[did] = {
        designId: did,
        latestReleaseId: head.releaseId,
        candidateVersion: head.headCandidateVersion,
        persistedState: head.state,
        effectiveState: live.effectiveState,
        displayLabel: live.displayLabel,
        staleReasons: live.staleReasons,
        updatedAt: head.updatedAt,
      }
    }
    return result
  }

  async function revokeReleaseCandidate(input: {
    readonly scope: TrustedDesignScope
    readonly releaseId: string
    readonly operationId?: string
    readonly expectedRevision: number
    readonly reason: ReleaseRevocationReason
    readonly note?: string
  }): Promise<ReleaseOperationResult<ReleaseMutationCommit>> {
    if (!options.isGateEnabled()) {
      return { ok: false, code: 'RELEASE_GATE_DISABLED', message: '发布候选开关已关闭。' }
    }
    return await options.releaseRepo.revoke({
      scope: input.scope,
      releaseId: input.releaseId,
      operationId: input.operationId ?? makeId('krop'),
      expectedRevision: input.expectedRevision,
      reason: input.reason,
      note: input.note,
    })
  }

  return {
    authority,
    reviewDesignForRelease,
    commitReleaseCandidate,
    evaluateCandidateLiveState,
    loadDesignReleaseSummaries,
    revokeReleaseCandidate,
    invalidateAll() {
      authority.invalidateAll()
    },
  }
}
