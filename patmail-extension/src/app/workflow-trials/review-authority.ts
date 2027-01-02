// Independent Phase 14.8 one-shot in-memory review authority for controlled sandbox trials.
// Binds scope, full session epoch, gate, saved design identity/revision/digest,
// graph/catalog/rules/policy versions, input digest, and one-shot runNonce.

export interface TrialReviewTicketContext {
  readonly scopeKey: string
  readonly sessionEpoch: number
  readonly connectionVersion: number
  readonly accountEpoch?: number
  readonly authEpoch?: number
  readonly telemetryEpoch: string
  readonly designId: string
  readonly designVersion: number
  readonly designRevision: number
  readonly contentDigest: string
  readonly planDigest?: string
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly policyVersion: string
  readonly inputDigest: string
  readonly runNonce: string
}

interface StoredTrialTicket extends TrialReviewTicketContext {
  readonly ticketId: string
  consumed: boolean
}

export interface TrialReviewAuthority {
  issueTicket: (context: TrialReviewTicketContext) => string
  verifyTicket: (
    ticketId: string,
    live: TrialReviewTicketContext & { gateEnabled: boolean },
  ) => { ok: true; context: TrialReviewTicketContext } | { ok: false; reason: string }
  consumeTicket: (ticketId: string) => void
  invalidateAll: () => void
  getActiveTicketId: () => string
}

export function createTrialReviewAuthority(): TrialReviewAuthority {
  let seq = 0
  let active: StoredTrialTicket | null = null

  return {
    issueTicket(context) {
      seq += 1
      const ticketId = `kt-ticket-${seq}`
      active = { ...context, ticketId, consumed: false }
      return ticketId
    },
    verifyTicket(ticketId, live) {
      if (!live.gateEnabled) {
        return { ok: false, reason: '试运行功能开关已关闭，审阅凭据已作废。' }
      }
      if (!active || !ticketId || active.ticketId !== ticketId) {
        return { ok: false, reason: '试运行审阅凭据不存在或已失效，请重新确认。' }
      }
      if (active.consumed) {
        return { ok: false, reason: '本次试运行确认已提交，请勿重复启动。' }
      }
      if (
        active.scopeKey !== live.scopeKey ||
        active.sessionEpoch !== live.sessionEpoch ||
        active.connectionVersion !== live.connectionVersion ||
        (active.accountEpoch ?? 0) !== (live.accountEpoch ?? 0) ||
        (active.authEpoch ?? 0) !== (live.authEpoch ?? 0) ||
        active.telemetryEpoch !== live.telemetryEpoch
      ) {
        return { ok: false, reason: '账号或会话已切换，旧的试运行确认已作废。' }
      }
      if (
        active.designId !== live.designId ||
        active.designVersion !== live.designVersion ||
        active.designRevision !== live.designRevision ||
        active.contentDigest !== live.contentDigest ||
        (active.planDigest ?? '') !== (live.planDigest ?? '')
      ) {
        return { ok: false, reason: '设计版本或内容摘要已变化，请重新审阅后再试运行。' }
      }
      if (
        active.graphContentId !== live.graphContentId ||
        active.catalogSignature !== live.catalogSignature ||
        active.rulesVersion !== live.rulesVersion ||
        active.policyVersion !== live.policyVersion
      ) {
        return { ok: false, reason: '图谱、能力目录、规则或准入策略已更新，旧确认已失效。' }
      }
      if (active.inputDigest !== live.inputDigest || active.runNonce !== live.runNonce) {
        return { ok: false, reason: '试运行合成输入已变化，请重新确认。' }
      }
      const { ticketId: _t, consumed: _c, ...rest } = active
      return { ok: true, context: rest }
    },
    consumeTicket(ticketId) {
      if (active && active.ticketId === ticketId) {
        active.consumed = true
      }
    },
    invalidateAll() {
      active = null
    },
    getActiveTicketId() {
      return active && !active.consumed ? active.ticketId : ''
    },
  }
}
