// Independent Phase 14.9-R one-shot in-memory review authority for Release Candidates.
// NEVER reuses TrialReviewTicket or DesignReviewAuthority.
// Binds exact target releaseId, intent, expectedRevision, parentCandidateVersion, scope/epoch/route/gate,
// design/graph/catalog/rules/policy/planDigest/evidence/opId/nonce, instance ID & monotonic TTL <= 60s.

import type { DesignCompatibilityStatus, DesignLifecycle, DesignRecordHealth } from '../../workflow/designs/contracts'
import { RELEASE_LIMITS } from '../../workflow/releases/contracts'

export interface ReleaseReviewTicketContext {
  readonly scopeKey: string
  readonly sessionEpoch: number
  readonly accountEpoch: number
  readonly authEpoch: number
  readonly connectionVersion: number
  readonly telemetryScopeEpoch: string
  readonly routeGeneration: number
  readonly gateGeneration: number
  readonly designId: string
  readonly designVersion: number
  readonly designRevision: number
  readonly designContentDigest: string
  readonly designLifecycle: DesignLifecycle
  readonly designHealth: DesignRecordHealth['status']
  readonly designCompatibility: DesignCompatibilityStatus
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly policyVersion: string
  readonly policyDigest: string
  readonly planDigest: string
  readonly evidenceHandleId: string
  readonly evidenceDigest: string
  readonly releaseId: string
  readonly expectedRevision: number
  readonly parentCandidateVersion: number | null
  readonly operationId: string
  readonly intent: 'create_rc' | 'append_rc' | 'revoke_rc'
  readonly nonce: string
}

interface StoredReleaseTicket extends ReleaseReviewTicketContext {
  readonly ticketId: string
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  consumed: boolean
}

export interface ReleaseReviewAuthority {
  issueTicket: (context: ReleaseReviewTicketContext) => string
  verifyAndConsumeTicket: (
    ticketId: string,
    live: ReleaseReviewTicketContext & { readonly gateEnabled: boolean },
  ) => { readonly ok: true; readonly context: ReleaseReviewTicketContext } | { readonly ok: false; readonly reason: string }
  invalidateAll: () => void
  getActiveTicketId: () => string
}

let authorityInstanceSeq = 0

function defaultMonotonicNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

export function createReleaseReviewAuthority(options?: {
  readonly ttlMs?: number
  readonly now?: () => number
}): ReleaseReviewAuthority {
  authorityInstanceSeq += 1
  const instanceId = authorityInstanceSeq
  const rawTtl = options?.ttlMs ?? RELEASE_LIMITS.ticketTtlMs
  const ttlMs = Math.max(1, Math.min(rawTtl, RELEASE_LIMITS.ticketTtlMs))
  const now = options?.now ?? defaultMonotonicNow
  let seq = 0
  let active: StoredReleaseTicket | null = null

  const isExpiredOrRolledBack = (ticket: StoredReleaseTicket): boolean => {
    const current = now()
    const elapsed = current - ticket.issuedAtMs
    return !Number.isFinite(elapsed) || elapsed < 0 || elapsed > ttlMs || current > ticket.expiresAtMs
  }

  return {
    issueTicket(context) {
      seq += 1
      const ticketId = `kr-ticket-${instanceId}-${seq}`
      const issuedAtMs = now()
      active = {
        ...context,
        ticketId,
        issuedAtMs,
        expiresAtMs: issuedAtMs + ttlMs,
        consumed: false,
      }
      return ticketId
    },
    verifyAndConsumeTicket(ticketId, live) {
      if (!live.gateEnabled) {
        return { ok: false, reason: '发布候选开关已关闭，审阅凭据已作废。' }
      }
      if (!active || !ticketId || active.ticketId !== ticketId) {
        return { ok: false, reason: '发布候选审阅凭据不存在或已失效，请重新审阅确认。' }
      }
      if (active.consumed) {
        return { ok: false, reason: '本次候选确认已提交，请勿重复点击。' }
      }
      if (isExpiredOrRolledBack(active)) {
        active.consumed = true
        return { ok: false, reason: '审阅确认凭据已超过有效期（60 秒）或时钟异常，请重新审阅确认。' }
      }
      if (
        active.scopeKey !== live.scopeKey ||
        active.sessionEpoch !== live.sessionEpoch ||
        active.accountEpoch !== live.accountEpoch ||
        active.authEpoch !== live.authEpoch ||
        active.connectionVersion !== live.connectionVersion ||
        active.telemetryScopeEpoch !== live.telemetryScopeEpoch ||
        active.routeGeneration !== live.routeGeneration ||
        active.gateGeneration !== live.gateGeneration
      ) {
        active.consumed = true
        return { ok: false, reason: '账号、会话、路由或功能开关已变化，旧确认已作废。' }
      }
      if (
        active.designId !== live.designId ||
        active.designVersion !== live.designVersion ||
        active.designRevision !== live.designRevision ||
        active.designContentDigest !== live.designContentDigest ||
        active.designLifecycle !== live.designLifecycle ||
        active.designHealth !== live.designHealth ||
        active.designCompatibility !== live.designCompatibility
      ) {
        active.consumed = true
        return { ok: false, reason: '源设计版本或状态已变化，请重新审阅。' }
      }
      if (
        active.graphContentId !== live.graphContentId ||
        active.catalogSignature !== live.catalogSignature ||
        active.rulesVersion !== live.rulesVersion ||
        active.policyVersion !== live.policyVersion ||
        active.policyDigest !== live.policyDigest ||
        active.planDigest !== live.planDigest
      ) {
        active.consumed = true
        return { ok: false, reason: '图谱、目录、规则或策略基线已变更，请重新审阅。' }
      }
      if (
        active.releaseId !== live.releaseId ||
        active.expectedRevision !== live.expectedRevision ||
        active.parentCandidateVersion !== live.parentCandidateVersion ||
        active.evidenceHandleId !== live.evidenceHandleId ||
        active.evidenceDigest !== live.evidenceDigest ||
        active.operationId !== live.operationId ||
        active.intent !== live.intent ||
        active.nonce !== live.nonce
      ) {
        active.consumed = true
        return { ok: false, reason: '目标候选、修订号、试运行证据或操作意图不一致，已拒绝提交。' }
      }
      // Synchronous atomic consume before returning
      active.consumed = true
      const { ticketId: _t, issuedAtMs: _i, expiresAtMs: _e, consumed: _c, ...rest } = active
      return { ok: true, context: rest }
    },
    invalidateAll() {
      if (active) active.consumed = true
      active = null
    },
    getActiveTicketId() {
      if (!active || active.consumed || isExpiredOrRolledBack(active)) return ''
      return active.ticketId
    },
  }
}
