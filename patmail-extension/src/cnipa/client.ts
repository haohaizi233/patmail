import {
  parseBatchPayableResponse,
  parseCpqueryBasicInfo,
  parseCpqueryFeeDetailResponse,
  parseFeeReductionFilingResponse,
} from './parsers'
import {
  CNIPA_HTTP_CHANNEL,
  CNIPA_SESSION_CHANNEL,
  type CnipaSessionState,
  type CnipaTabInfo,
} from './session-contract'
import type {
  CnipaApplicationFeeOutcome,
  CnipaBatchFeeQueryResult,
  CnipaFeeReductionQueryOutcome,
  CnipaPlatformCapabilities,
} from './types'

interface SessionMessageReply {
  ok: boolean
  tabs?: CnipaTabInfo[]
  sessions?: {
    interactive: CnipaSessionState
    cpquery: CnipaSessionState
  }
  error?: string
}

interface HttpMessageReply {
  ok: boolean
  httpStatus?: number
  body?: unknown
  basicBody?: unknown
  retryAfterMs?: number | null
  error?: string
  code?: string
  observedAt?: string
}

function defaultSendMessage(payload: Record<string, unknown>): Promise<unknown> {
  return chrome.runtime.sendMessage(payload)
}

export class CnipaPlatformClient implements CnipaPlatformCapabilities {
  constructor(
    private readonly sendMessage: (payload: Record<string, unknown>) => Promise<unknown> = defaultSendMessage,
  ) {}

  async listTabs(): Promise<CnipaTabInfo[]> {
    const reply = (await this.sendMessage({
      channel: CNIPA_SESSION_CHANNEL,
      action: 'listTabs',
    })) as SessionMessageReply | undefined
    return reply?.ok && Array.isArray(reply.tabs) ? reply.tabs : []
  }

  async openPortal(
    target: 'interactive' | 'cpquery' = 'interactive',
    options?: { activate?: boolean; reload?: boolean },
  ): Promise<void> {
    await this.sendMessage({
      channel: CNIPA_SESSION_CHANNEL,
      action: 'open',
      target,
      ...(options?.activate === false ? { activate: false } : {}),
      ...(options?.reload ? { reload: true } : {}),
    })
  }

  async checkSession(options?: { force?: boolean }): Promise<{
    interactive: CnipaSessionState
    cpquery: CnipaSessionState
  }> {
    const reply = (await this.sendMessage({
      channel: CNIPA_SESSION_CHANNEL,
      action: 'verify',
      ...(options?.force ? { force: true } : {}),
    })) as SessionMessageReply | undefined
    const now = Date.now()
    if (!reply?.ok || !reply.sessions) {
      const msg = reply?.error || '无法连接 CNIPA 会话，请确认已打开并登录官方页面。'
      return {
        interactive: {
          subsystem: 'interactive',
          authenticated: false,
          tabId: null,
          title: '专利缴费服务',
          status: 'unavailable',
          message: msg,
          verifiedAt: now,
        },
        cpquery: {
          subsystem: 'cpquery',
          authenticated: false,
          tabId: null,
          title: '专利审查信息查询',
          status: 'unavailable',
          message: msg,
          verifiedAt: now,
        },
      }
    }
    return reply.sessions
  }

  async queryBatchPayableFees(
    applicationNumbers: readonly string[],
    options?: { tabId?: number; size?: number; current?: number },
  ): Promise<CnipaBatchFeeQueryResult> {
    const size = Math.min(Math.max(options?.size ?? 10, 1), 50)
    const current = Math.max(options?.current ?? 1, 1)
    const observedAt = new Date().toISOString()
    if (applicationNumbers.length === 0) {
      return {
        ok: true,
        outcomes: [],
        missingApplicationNumbers: [],
        total: 0,
        size,
        current,
        message: '无待查询申请号',
        observedAt,
      }
    }

    const reply = (await this.sendMessage({
      channel: CNIPA_HTTP_CHANNEL,
      operation: 'query_batch_payable_fees',
      tabId: options?.tabId,
      applicationNumbers: [...applicationNumbers],
      size,
      current,
    })) as HttpMessageReply | undefined

    if (!reply || (!reply.ok && reply.httpStatus === undefined)) {
      const message = reply?.error || 'CNIPA 通道未响应或标签页已关闭。'
      return {
        ok: false,
        outcomes: applicationNumbers.map((appNo, idx) => ({
          applicationNumber: appNo,
          outcome: reply?.code === 'AUTH_REQUIRED' ? 'auth_required' : 'error',
          fees: [],
          message,
          errorClass: reply?.code === 'AUTH_REQUIRED' ? 'manual_intervention' : 'retryable',
          observedAt,
          evidenceRef: `cnipa-err-${Date.now()}#${idx}`,
        })),
        missingApplicationNumbers: [],
        total: null,
        size,
        current,
        errorClass: reply?.code === 'AUTH_REQUIRED' ? 'manual_intervention' : 'retryable',
        code: reply?.code ?? 'CHANNEL_ERROR',
        message,
        observedAt,
      }
    }

    return parseBatchPayableResponse({
      requestedApplicationNumbers: applicationNumbers,
      httpStatus: reply.httpStatus ?? 0,
      body: reply.body,
      observedAt: reply.observedAt ?? observedAt,
      size,
      current,
    })
  }

  async queryPayableFees(applicationNumber: string, tabId?: number): Promise<CnipaApplicationFeeOutcome> {
    const batch = await this.queryBatchPayableFees([applicationNumber], { tabId, size: 10, current: 1 })
    const hit = batch.outcomes[0]
    if (hit) return hit
    return {
      applicationNumber,
      outcome: 'error',
      dataSource: 'interactive',
      fees: [],
      message: batch.message || '未返回对应申请号结果。',
      errorClass: batch.errorClass ?? 'unknown',
      observedAt: batch.observedAt,
      evidenceRef: `cnipa-single-miss-${Date.now()}`,
    }
  }

  async queryCpqueryFees(applicationNumber: string, tabId?: number): Promise<CnipaApplicationFeeOutcome> {
    const observedAt = new Date().toISOString()
    const reply = (await this.sendMessage({
      channel: CNIPA_HTTP_CHANNEL,
      operation: 'query_cpquery_fee_detail',
      tabId,
      applicationNumber,
    })) as HttpMessageReply | undefined

    if (!reply || (!reply.ok && reply.httpStatus === undefined)) {
      const message = reply?.error || 'CNIPA 审查信息查询通道未响应或标签页已关闭。'
      return {
        applicationNumber,
        outcome: reply?.code === 'AUTH_REQUIRED' ? 'auth_required' : 'error',
        dataSource: 'cpquery',
        fees: [],
        message,
        errorClass: reply?.code === 'AUTH_REQUIRED' ? 'manual_intervention' : 'retryable',
        observedAt,
        evidenceRef: `cnipa-cpq-err-${Date.now()}`,
      }
    }

    const parsed = parseCpqueryFeeDetailResponse({
      applicationNumber,
      httpStatus: reply.httpStatus ?? 0,
      body: reply.body,
      basicBody: reply.basicBody,
      observedAt: reply.observedAt ?? observedAt,
      evidenceRef: `cnipa-cpq-fyxx-${Date.now()}`,
    })
    return {
      ...parsed,
      ...(reply.retryAfterMs ? { retryAfterMs: reply.retryAfterMs } : {}),
    }
  }

  async queryCpqueryBasicInfo(
    applicationNumber: string,
    tabId?: number,
  ): Promise<{
    ok: boolean
    rateLimited?: boolean
    authRequired?: boolean
    permissionDenied?: boolean
    basicInfo?: ReturnType<typeof parseCpqueryBasicInfo>
    retryAfterMs?: number | null
  }> {
    const reply = (await this.sendMessage({
      channel: CNIPA_HTTP_CHANNEL,
      operation: 'query_cpquery_basic_info',
      tabId,
      applicationNumber,
    })) as HttpMessageReply | undefined

    if (!reply) return { ok: false }
    const bodyCode =
      reply.body && typeof reply.body === 'object' && 'code' in reply.body
        ? (reply.body as { code?: unknown }).code
        : undefined
    if (reply.httpStatus === 401 || reply.code === 'AUTH_REQUIRED' || bodyCode === 401 || bodyCode === '401') {
      return { ok: false, authRequired: true, retryAfterMs: reply.retryAfterMs ?? null }
    }
    if (bodyCode === 999998 || bodyCode === '999998' || reply.httpStatus === 403) {
      return { ok: false, permissionDenied: true, retryAfterMs: reply.retryAfterMs ?? null }
    }
    if ((reply.httpStatus === 400 && !reply.body) || reply.httpStatus === 429 || reply.httpStatus === 412) {
      return { ok: false, rateLimited: true, retryAfterMs: reply.retryAfterMs ?? null }
    }
    if (!reply.ok || !reply.body) return { ok: false, retryAfterMs: reply.retryAfterMs ?? null }
    const basicInfo = parseCpqueryBasicInfo(applicationNumber, reply.body)
    return { ok: Boolean(basicInfo), ...(basicInfo ? { basicInfo } : {}), retryAfterMs: reply.retryAfterMs ?? null }
  }

  async queryFeeReductionFiling(
    filerName: string,
    idNumber: string,
    options?: { tabId?: number; size?: number; current?: number },
  ): Promise<CnipaFeeReductionQueryOutcome> {
    const observedAt = new Date().toISOString()
    const reply = (await this.sendMessage({
      channel: CNIPA_HTTP_CHANNEL,
      operation: 'query_fee_reduction_filing',
      tabId: options?.tabId,
      filerName,
      idNumber,
      size: options?.size ?? 20,
      current: options?.current ?? 1,
    })) as HttpMessageReply | undefined

    if (!reply || (!reply.ok && reply.httpStatus === undefined)) {
      const message = reply?.error || 'CNIPA 费减备案查询通道未响应或标签页已关闭。'
      return {
        filerName,
        idNumber,
        outcome: reply?.code === 'AUTH_REQUIRED' ? 'auth_required' : 'error',
        records: [],
        total: null,
        message,
        errorClass: reply?.code === 'AUTH_REQUIRED' ? 'manual_intervention' : 'retryable',
        observedAt,
        evidenceRef: `cnipa-fjba-err-${Date.now()}`,
      }
    }

    const parsed = parseFeeReductionFilingResponse({
      filerName,
      idNumber,
      httpStatus: reply.httpStatus ?? 0,
      body: reply.body,
      observedAt: reply.observedAt ?? observedAt,
      evidenceRef: `cnipa-fjba-${Date.now()}`,
    })
    return {
      ...parsed,
      ...(reply.retryAfterMs ? { retryAfterMs: reply.retryAfterMs } : {}),
    }
  }
}

export function createCnipaClient(): CnipaPlatformClient {
  return new CnipaPlatformClient()
}
