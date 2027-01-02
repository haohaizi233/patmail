// Independent Phase 14.7 one-shot in-memory review authority for formal design saves & restores.
// Never reuses Phase 14.6 handoff confirmation tickets.

export type DesignReviewMode = 'create' | 'append' | 'restore' | 'save_as_new'

export interface DesignReviewTicketContext {
  readonly scopeKey: string
  readonly sessionEpoch: number
  readonly mode: DesignReviewMode
  readonly designId: string
  readonly operationId: string
  readonly expectedHeadVersion: number | null
  readonly expectedRevision: number | null
  readonly contentDigest: string
  readonly targetVersion?: number
  readonly targetDigest?: string
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
}

interface StoredTicket extends DesignReviewTicketContext {
  readonly ticketId: string
  consumed: boolean
}

export interface DesignReviewAuthority {
  issueTicket: (context: DesignReviewTicketContext) => string
  verifyTicket: (
    ticketId: string,
    live: {
      scopeKey: string
      sessionEpoch: number
      gateEnabled: boolean
      contentDigest: string
      expectedMode?: DesignReviewMode
      expectedHeadVersion?: number | null
      expectedRevision?: number | null
      targetDigest?: string
      graphContentId?: string
      catalogSignature?: string
      rulesVersion?: string
    },
  ) => { ok: true; context: DesignReviewTicketContext } | { ok: false; reason: string }
  consumeTicket: (ticketId: string) => void
  invalidateAll: () => void
  getActiveTicketId: () => string
}

export function createDesignReviewAuthority(): DesignReviewAuthority {
  let seq = 0
  let activeTicket: StoredTicket | null = null

  return {
    issueTicket(context) {
      seq += 1
      const ticketId = `kd-ticket-${seq}`
      activeTicket = {
        ...context,
        ticketId,
        consumed: false,
      }
      return ticketId
    },
    verifyTicket(ticketId, live) {
      if (!live.gateEnabled) {
        return { ok: false, reason: '个人设计功能开关已关闭，已取消本次保存确认。' }
      }
      if (!activeTicket || !ticketId || activeTicket.ticketId !== ticketId) {
        return { ok: false, reason: '保存审阅凭据不存在或已失效，请重新确认。' }
      }
      if (activeTicket.consumed) {
        return { ok: false, reason: '本次确认已提交，请勿重复点击。' }
      }
      if (activeTicket.scopeKey !== live.scopeKey || activeTicket.sessionEpoch !== live.sessionEpoch) {
        return { ok: false, reason: '账号或会话已切换，旧的保存确认已作废。' }
      }
      if (activeTicket.contentDigest !== live.contentDigest) {
        return { ok: false, reason: '设计已变化，请重新确认。' }
      }
      if (
        live.expectedHeadVersion !== undefined &&
        activeTicket.expectedHeadVersion !== live.expectedHeadVersion
      ) {
        return { ok: false, reason: '设计版本头已变化，请重新审阅。' }
      }
      if (
        live.expectedRevision !== undefined &&
        activeTicket.expectedRevision !== live.expectedRevision
      ) {
        return { ok: false, reason: '设计修订状态已变化，请重新审阅。' }
      }
      if (live.expectedMode !== undefined && activeTicket.mode !== live.expectedMode) {
        return { ok: false, reason: '审阅操作类型不匹配，请重新确认。' }
      }
      if (live.targetDigest !== undefined && activeTicket.targetDigest !== live.targetDigest) {
        return { ok: false, reason: '待恢复版本内容摘要已变化，请重新审阅。' }
      }
      if (live.graphContentId !== undefined && activeTicket.graphContentId !== live.graphContentId) {
        return { ok: false, reason: '知识海洋图谱版本已更新，旧的保存确认已失效，请重新审阅。' }
      }
      if (live.catalogSignature !== undefined && activeTicket.catalogSignature !== live.catalogSignature) {
        return { ok: false, reason: '能力目录签名已更新，旧的保存确认已失效，请重新审阅。' }
      }
      if (live.rulesVersion !== undefined && activeTicket.rulesVersion !== live.rulesVersion) {
        return { ok: false, reason: '校验规则版本已更新，旧的保存确认已失效，请重新审阅。' }
      }
      return {
        ok: true,
        context: {
          scopeKey: activeTicket.scopeKey,
          sessionEpoch: activeTicket.sessionEpoch,
          mode: activeTicket.mode,
          designId: activeTicket.designId,
          operationId: activeTicket.operationId,
          expectedHeadVersion: activeTicket.expectedHeadVersion,
          expectedRevision: activeTicket.expectedRevision,
          contentDigest: activeTicket.contentDigest,
          ...(activeTicket.targetVersion !== undefined ? { targetVersion: activeTicket.targetVersion } : {}),
          ...(activeTicket.targetDigest !== undefined ? { targetDigest: activeTicket.targetDigest } : {}),
          graphContentId: activeTicket.graphContentId,
          catalogSignature: activeTicket.catalogSignature,
          rulesVersion: activeTicket.rulesVersion,
        },
      }
    },
    consumeTicket(ticketId) {
      if (activeTicket && activeTicket.ticketId === ticketId) {
        activeTicket.consumed = true
      }
    },
    invalidateAll() {
      activeTicket = null
    },
    getActiveTicketId() {
      return activeTicket && !activeTicket.consumed ? activeTicket.ticketId : ''
    },
  }
}
