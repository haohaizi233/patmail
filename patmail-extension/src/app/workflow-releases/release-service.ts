// Host service orchestrating authoritative reads, eligibility review, one-shot ticket
// consumption, commit permit issuance, cross-DB TOCTOU re-validation, and release repository writes.
// UI-supplied JSON evidence flags & placeholder graphContentIds are NEVER trusted.

import { CAPABILITY_DEFINITIONS } from '../../workflow/capabilities/registry'
import type { CapabilityDefinition } from '../../workflow/capabilities/types'
import type { DesignRepository } from '../../workflow/designs/repository'
import { getAuthoritativeDesignCatalog } from '../../workflow/designs/validation'
import { buildQualificationPlan } from '../../workflow/releases/candidate-plan'
import {
  computeReleaseRequestDigest,
  sanitizeReleaseDisplayText,
} from '../../workflow/releases/codec'
import { issueTrustedReleaseCommitPermit } from '../../workflow/releases/commit-permit'
import {
  isValidAuthoritativeGraphContentId,
  type EligibilityAssessment,
  type QualificationPlan,
  type ReleaseEffectiveState,
  type ReleaseHead,
  type ReleaseOperationResult,
  type ReleaseRevocationReason,
  type ReleaseStaleReason,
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
  ReleaseHeadListItem,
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

const MAX_SUMMARY_FALLBACK_PAGES = 20

export interface ReleaseLiveHostContext {
  readonly gateEnabled: boolean
  readonly scope: TrustedDesignScope | null
  readonly sessionEpoch: number
  readonly routeGeneration: number
  readonly gateGeneration: number
  readonly graphContentId: string
}

export interface CreateReleaseServiceOptions {
  readonly designRepo: DesignRepository
  readonly releaseRepo: ReleaseRepository
  readonly isGateEnabled: () => boolean
  readonly getPolicy?: () => ReleaseEligibilityPolicySnapshot
  readonly getCatalogCapabilities?: () => readonly CapabilityDefinition[]
  readonly getCatalogSignature?: () => string
  readonly getRulesVersion?: () => string
  readonly authority?: ReleaseReviewAuthority
  readonly refreshLiveGraphContentId?: () => Promise<string>
  readonly getLiveContext?: () => ReleaseLiveHostContext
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
  readonly intent: 'create_rc' | 'append_rc'
  readonly expectedRevision: number
  readonly parentCandidateVersion: number | null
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
  readonly intent?: 'create_rc' | 'append_rc'
  readonly parentCandidateVersion?: number | null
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

function isLiveContextMatching(
  expected: {
    readonly scope: TrustedDesignScope
    readonly sessionEpoch: number
    readonly routeGeneration: number
    readonly gateGeneration: number
    readonly graphContentId: string
  },
  getLive?: () => ReleaseLiveHostContext,
): boolean {
  if (!getLive) return true
  const live = getLive()
  if (!live.gateEnabled || !live.scope) return false
  return (
    live.scope.scopeKey === expected.scope.scopeKey &&
    live.scope.connectionVersion === expected.scope.connectionVersion &&
    live.scope.accountEpoch === expected.scope.accountEpoch &&
    live.scope.authEpoch === expected.scope.authEpoch &&
    live.scope.telemetryScopeEpoch === expected.scope.telemetryScopeEpoch &&
    live.sessionEpoch === expected.sessionEpoch &&
    live.routeGeneration === expected.routeGeneration &&
    live.gateGeneration === expected.gateGeneration &&
    live.graphContentId === expected.graphContentId
  )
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

    const effectiveGraphContentId = options.refreshLiveGraphContentId
      ? await options.refreshLiveGraphContentId()
      : input.graphContentId

    const loaded = await options.designRepo.load(input.scope, input.designId, input.designVersion)
    if (!loaded.ok) {
      return { ok: false, code: 'RELEASE_NOT_FOUND', message: loaded.message }
    }
    if (
      !isLiveContextMatching(
        {
          scope: input.scope,
          sessionEpoch: input.sessionEpoch,
          routeGeneration: input.routeGeneration,
          gateGeneration: input.gateGeneration,
          graphContentId: effectiveGraphContentId,
        },
        options.getLiveContext,
      )
    ) {
      return { ok: false, code: 'RELEASE_TICKET_INVALID', message: '审核期间会话、路由、开关或图谱已变化，请重试。' }
    }

    const head = loaded.data.head
    const version = loaded.data.version
    const policy = getPolicy()
    const catalogCapabilities = getCatalogCaps()
    const catalogSignature = getCatalogSig()
    const rulesVersion = getRulesVer()

    const releaseId = input.releaseId ?? makeId('kr')
    let intent: 'create_rc' | 'append_rc' = 'create_rc'
    let expectedRevision = 0
    let parentCandidateVersion: number | null = null

    if (input.releaseId && typeof options.releaseRepo?.load === 'function') {
      const existingRes = await options.releaseRepo.load(input.scope, input.releaseId)
      if (!existingRes.ok) {
        return { ok: false, code: existingRes.code, message: existingRes.message }
      }
      if (existingRes.data.health.status !== 'ok') {
        return { ok: false, code: 'RELEASE_STORAGE_ABORTED', message: '目标候选记录异常，已保护不覆盖。' }
      }
      const existingHead = existingRes.data.head
      if (existingHead) {
        if (existingHead.state === 'revoked') {
          return { ok: false, code: 'RELEASE_ALREADY_REVOKED', message: '已撤销的发布候选不可追加或恢复。', currentHead: existingHead }
        }
        if (head && existingHead.designId !== head.designId) {
          return { ok: false, code: 'RELEASE_CONFLICT', message: '目标候选关联的源设计 ID 不一致。', currentHead: existingHead }
        }
        intent = 'append_rc'
        expectedRevision = existingHead.revision
        parentCandidateVersion = existingHead.headCandidateVersion
      }
    }

    // ONLY resolve genuine host-minted evidence handles; arbitrary UI JSON resolves to null.
    const verifiedEvidence: VerifiedTrialEvidenceSnapshot | null = resolveTrustedTrialEvidenceHandle(
      input.evidenceHandle,
      { scope: input.scope, sessionEpoch: input.sessionEpoch },
    )

    const planRes = version && isValidAuthoritativeGraphContentId(effectiveGraphContentId)
      ? buildQualificationPlan({
          content: version.content,
          catalogCapabilities,
          catalogSignature,
          rulesVersion,
          graphContentId: effectiveGraphContentId,
          policy,
        })
      : { ok: false as const, plan: null, diagnostics: [] }

    // Always let assessReleaseEligibility rebuild authoritatively from version.content (no planOverride bypass).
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
    })

    const operationId = input.operationId ?? makeId('krop')
    const nonce = makeId('nonce')
    let ticketId = ''
    let evidenceHandleId = ''
    let evidenceDigest = ''

    if (
      assessment.canConfirm &&
      isValidAuthoritativeGraphContentId(effectiveGraphContentId) &&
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
        releaseId,
        expectedRevision,
        parentCandidateVersion,
        operationId,
        intent,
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
        intent,
        expectedRevision,
        parentCandidateVersion,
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

    const effectiveGraphContentId = options.refreshLiveGraphContentId
      ? await options.refreshLiveGraphContentId()
      : input.graphContentId

    if (!isValidAuthoritativeGraphContentId(effectiveGraphContentId)) {
      return { ok: false, code: 'RELEASE_VALIDATION_FAILED', message: '当前知识海洋图谱无法核验，已阻断候选冻结。' }
    }

    // 1. Pre-commit authoritative re-read of design head/version
    const preRead = await options.designRepo.load(input.scope, input.designId, input.designVersion)
    if (!preRead.ok || !preRead.data.head || !preRead.data.version) {
      return { ok: false, code: 'RELEASE_NOT_FOUND', message: '源设计版本已不存在或不可读取，已阻断提交。' }
    }

    if (
      !isLiveContextMatching(
        {
          scope: input.scope,
          sessionEpoch: input.sessionEpoch,
          routeGeneration: input.routeGeneration,
          gateGeneration: input.gateGeneration,
          graphContentId: effectiveGraphContentId,
        },
        options.getLiveContext,
      )
    ) {
      return { ok: false, code: 'RELEASE_TICKET_INVALID', message: '提交前会话、路由、开关或图谱已变化，请重新审阅。' }
    }

    const expectedRevision = input.expectedRevision ?? 0
    const intent: 'create_rc' | 'append_rc' =
      input.intent ?? (expectedRevision === 0 ? 'create_rc' : 'append_rc')
    let parentCandidateVersion: number | null =
      input.parentCandidateVersion !== undefined ? input.parentCandidateVersion : null

    if (typeof options.releaseRepo?.load === 'function') {
      const existingRes = await options.releaseRepo.load(input.scope, input.releaseId)
      if (!existingRes.ok) return existingRes
      if (existingRes.data.head && parentCandidateVersion === null) {
        parentCandidateVersion = existingRes.data.head.headCandidateVersion
      }
    }

    const policy = getPolicy()
    const catalogCapabilities = getCatalogCaps()
    const catalogSignature = getCatalogSig()
    const rulesVersion = getRulesVer()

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

    // 2. Synchronous one-shot ticket verify & consume BEFORE touching releaseRepo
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
      releaseId: input.releaseId,
      expectedRevision,
      parentCandidateVersion,
      operationId: input.operationId,
      intent,
      nonce: input.nonce,
    })
    if (!ticketCheck.ok) {
      return { ok: false, code: 'RELEASE_TICKET_INVALID', message: ticketCheck.reason }
    }

    // 3. Issue single-use application-layer commitPermit & write into independent repository
    const title = sanitizeReleaseDisplayText(preRead.data.head.title, 120) || input.releaseId
    const requestDigest = computeReleaseRequestDigest({
      intent,
      expectedRevision,
      releaseId: input.releaseId,
      title,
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
      evidenceDigest: evSummary.evidenceDigest,
    })
    const commitPermit = issueTrustedReleaseCommitPermit({
      scopeKey: input.scope.scopeKey,
      releaseId: input.releaseId,
      operationId: input.operationId,
      intent,
      expectedRevision,
      requestDigest,
    })

    const commitRes = await options.releaseRepo.create({
      scope: input.scope,
      releaseId: input.releaseId,
      operationId: input.operationId,
      intent,
      expectedRevision,
      commitPermit,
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
    const postGraphId = options.refreshLiveGraphContentId
      ? await options.refreshLiveGraphContentId()
      : effectiveGraphContentId
    const live = computeLiveReleaseEffectiveState(commitRes.data.head, {
      designHead: postRead.ok ? postRead.data.head : null,
      designHealth: postRead.ok ? postRead.data.health : { status: 'missing_head', reason: '无法复读源设计' },
      graphContentId: postGraphId,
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
    return computeLiveReleaseEffectiveState(head, {
      designHead: designRead.ok ? designRead.data.head : null,
      designHealth: designRead.ok ? designRead.data.health : { status: 'missing_head', reason: '源设计不可读取' },
      graphContentId,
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
    if (!options.isGateEnabled() || designIds.length === 0) return result

    const uniqueIds = [...new Set(designIds)]
    const latestByDesign = new Map<string, ReleaseHeadListItem>()

    if (typeof options.releaseRepo.listLatestByDesignIds === 'function') {
      const idxRes = await options.releaseRepo.listLatestByDesignIds(scope, uniqueIds)
      if (!idxRes.ok) return result
      for (const did of uniqueIds) {
        const entry = idxRes.data[did]
        if (entry) latestByDesign.set(did, entry)
      }
    } else {
      const unresolved = new Set(uniqueIds)
      for (let page = 1; page <= MAX_SUMMARY_FALLBACK_PAGES && unresolved.size > 0; page += 1) {
        const listRes = await options.releaseRepo.list(scope, { page, pageSize: 100 })
        if (!listRes.ok) break
        for (const item of listRes.data.items) {
          if (item.head) {
            if (!latestByDesign.has(item.head.designId)) {
              latestByDesign.set(item.head.designId, item)
              unresolved.delete(item.head.designId)
            }
          } else if (item.health.status !== 'ok') {
            const rawDesignId = (item as { designId?: unknown }).designId
            if (typeof rawDesignId === 'string' && !latestByDesign.has(rawDesignId)) {
              latestByDesign.set(rawDesignId, item)
              unresolved.delete(rawDesignId)
            }
          }
        }
        if (!listRes.data.hasMore) break
      }
    }

    for (const did of uniqueIds) {
      const entry = latestByDesign.get(did)
      if (!entry) {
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
      if (!entry.head || (entry.health && entry.health.status !== 'ok')) {
        result[did] = {
          designId: did,
          latestReleaseId: entry.releaseId,
          candidateVersion: 0,
          persistedState: null,
          effectiveState: 'blocked',
          displayLabel: '候选记录异常（已只读保护）',
          staleReasons: [],
          updatedAt: '',
        }
        continue
      }
      const live = await evaluateCandidateLiveState(scope, entry.head, graphContentId)
      result[did] = {
        designId: did,
        latestReleaseId: entry.head.releaseId,
        candidateVersion: entry.head.headCandidateVersion,
        persistedState: entry.head.state,
        effectiveState: live.effectiveState,
        displayLabel: live.displayLabel,
        staleReasons: live.staleReasons,
        updatedAt: entry.head.updatedAt,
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
    const operationId = input.operationId ?? makeId('krop')
    const note = sanitizeReleaseDisplayText(input.note ?? '', 240)
    const requestDigest = computeReleaseRequestDigest({
      intent: 'revoke_rc',
      releaseId: input.releaseId,
      expectedRevision: input.expectedRevision,
      reason: input.reason,
      note,
    })
    const commitPermit = issueTrustedReleaseCommitPermit({
      scopeKey: input.scope.scopeKey,
      releaseId: input.releaseId,
      operationId,
      intent: 'revoke_rc',
      expectedRevision: input.expectedRevision,
      requestDigest,
    })
    return await options.releaseRepo.revoke({
      scope: input.scope,
      releaseId: input.releaseId,
      operationId,
      expectedRevision: input.expectedRevision,
      reason: input.reason,
      note: input.note,
      commitPermit,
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
