// Phase 15.0 denying-by-default enterprise execution boundary adapter.
// Guarantees ALL enterprise submissions, approvals, authorizations, and synthetic receipts
// ALWAYS fail closed with ZERO executor invocations.

import { isEnterpriseControlPayload, OCEAN_ERROR_CODES } from './contracts'

export interface EnterpriseExecutionResult {
  readonly ok: false
  readonly code: typeof OCEAN_ERROR_CODES.OCEAN_PRODUCTION_EXECUTION_FORBIDDEN
  readonly executionAllowed: false
  readonly executorInvocations: 0
  readonly reason: string
}

export interface EnterpriseExecutionAdapter {
  execute: (payload: unknown) => Promise<EnterpriseExecutionResult>
  getStats: () => { readonly deniedCount: number; readonly executorInvocations: 0 }
}

export function createDenyingEnterpriseExecutionAdapter(): EnterpriseExecutionAdapter {
  let deniedCount = 0

  return {
    execute(payload: unknown): Promise<EnterpriseExecutionResult> {
      deniedCount += 1
      const isEc = isEnterpriseControlPayload(payload)
      return Promise.resolve({
        ok: false,
        code: OCEAN_ERROR_CODES.OCEAN_PRODUCTION_EXECUTION_FORBIDDEN,
        executionAllowed: false,
        executorInvocations: 0,
        reason: isEc
          ? 'Phase 15.0 企业审批对象、授权凭据与合成回执均禁止用于真实生产执行（executorInvocations = 0）。'
          : '当前阶段未授权任何真实生产执行请求（executorInvocations = 0）。',
      })
    },
    getStats() {
      return {
        deniedCount,
        executorInvocations: 0,
      }
    },
  }
}
