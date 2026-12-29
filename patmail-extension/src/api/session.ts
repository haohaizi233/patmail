import { businessMessage, isRecord, readClientInfo, safeResponseKeys } from './response-guards'
import { apiError, type ApiResult } from './types'
import type { EasyTransport } from './transport'

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface SessionIdentity {
  displayName?: string
  userId?: string
  loginName?: string
  deptId?: string
  deptName?: string
  deptFullName?: string
  roleNames?: string[]
}

/** 只提取已在现场响应中确认的展示字段，不保留 SessionId、菜单或完整用户模型。 */
function sessionIdentity(data: Record<string, unknown>): SessionIdentity {
  if (!isRecord(data.UserModel)) return {}
  const model = data.UserModel
  const name = typeof model.Name === 'string' ? model.Name.trim() : ''
  const account = typeof model.user_name === 'string' ? model.user_name.trim() : ''
  const userId = typeof model.user_id === 'string' && USER_ID.test(model.user_id.trim()) ? model.user_id.trim() : ''
  const deptId = typeof model.dept_id === 'string' && USER_ID.test(model.dept_id.trim()) ? model.dept_id.trim() : ''
  const deptName = typeof model.dept_name === 'string' ? model.dept_name.trim().slice(0, 120) : ''
  const deptFullName = typeof model.dept_full_name === 'string' ? model.dept_full_name.trim().slice(0, 240) : ''
  const roleNames = Array.isArray(model.UserRole)
    ? [...new Set(
        model.UserRole
          .map(r => (isRecord(r) && typeof r.role_name === 'string' ? r.role_name.trim().slice(0, 60) : ''))
          .filter(Boolean)
      )].slice(0, 20)
    : []
  return {
    ...(name || account ? { displayName: (name || account).slice(0, 80) } : {}),
    ...(account && account.length <= 80 ? { loginName: account } : {}),
    ...(userId ? { userId } : {}),
    ...(deptId ? { deptId } : {}),
    ...(deptName ? { deptName } : {}),
    ...(deptFullName ? { deptFullName } : {}),
    ...(roleNames.length ? { roleNames } : {})
  }
}

export type SessionStatus =
  | 'unknown' | 'checking' | 'authenticated' | 'unauthenticated' | 'expired' | 'error'

export interface SessionSummary {
  status: SessionStatus
  displayName?: string
  userId?: string
  loginName?: string
  deptId?: string
  deptName?: string
  deptFullName?: string
  roleNames?: string[]
  checkedAt: string
  message?: string
}

export class SessionService {
  status: SessionStatus = 'unknown'
  private wasAuthenticated = false
  private generation = 0

  constructor(private readonly transport: EasyTransport) {}

  clear(): void {
    this.generation++
    this.status = 'unknown'
    this.wasAuthenticated = false
  }

  expire(): void {
    this.generation++
    this.status = 'expired'
  }

  /**
   * 检测失败但不是“明确没登录”的结论时，已登录过就保持登录：
   * 命名、批量拉页把连接打满时 GetUserModel 会超时，超时只代表这次检测没做成，不能报成掉登录。
   */
  private transientStatus(): SessionStatus {
    return this.wasAuthenticated ? 'authenticated' : 'error'
  }

  /** 最近一次明确结论仍是登录；瞬时检测失败不改变这个答案。 */
  isAuthenticated(): boolean {
    return this.status === 'authenticated'
  }

  async check(signal?: AbortSignal): Promise<ApiResult<SessionSummary>> {
    const current = ++this.generation
    // 已经登录时，后台复查不能把状态改成“检测中”，否则并行的模板请求会当成未登录。
    if (this.status !== 'authenticated') this.status = 'checking'
    const response = await this.transport.postImmediately('session', new URLSearchParams({
      Call: 'GetUserModel', log_pagename: ''
    }), signal)
    if (current !== this.generation || signal?.aborted) {
      return apiError('REQUEST_ABORTED', '请求已取消。')
    }
    if (!response.ok) {
      this.status = response.error.code === 'SESSION_EXPIRED'
        ? this.wasAuthenticated ? 'expired' : 'unauthenticated' : this.transientStatus()
      if (response.error.code === 'SESSION_EXPIRED') {
        if (!this.wasAuthenticated) {
          return { ok: true, data: { status: 'unauthenticated', checkedAt: new Date().toISOString() } }
        }
      }
      return response
    }
    if (!isRecord(response.data)) {
      this.status = this.transientStatus()
      return apiError('INVALID_RESPONSE', 'GetUserModel 响应不是对象。')
    }
    const client = readClientInfo(response.data.ClientInfo)
    if (!client.ok) {
      this.status = this.transientStatus()
      if (response.data.ClientInfo === undefined) {
        return { ok: false, error: {
          code: 'AUTH_UNKNOWN', message: '无法确认当前登录状态。',
          responseKeys: safeResponseKeys(response.data)
        } }
      }
      return client
    }
    const info = client.data
    if (info.IsLogin === false) {
      this.status = this.wasAuthenticated ? 'expired' : 'unauthenticated'
      return { ok: true, data: { status: this.status, checkedAt: new Date().toISOString() } }
    }
    if (info.Status === false) {
      this.status = this.transientStatus()
      return apiError('BUSINESS_ERROR', businessMessage(info))
    }
    // 现场 GetUserModel 在已登录时 Result 仍为 false，不能把它当成登录失败。
    if (info.IsLogin !== true) {
      this.status = this.transientStatus()
      return { ok: false, error: {
        code: 'AUTH_UNKNOWN', message: '无法确认当前登录状态。',
        responseKeys: safeResponseKeys(response.data)
      } }
    }
    this.status = 'authenticated'
    this.wasAuthenticated = true
    return { ok: true, data: {
      status: 'authenticated', checkedAt: new Date().toISOString(), ...sessionIdentity(response.data)
    } }
  }
}
