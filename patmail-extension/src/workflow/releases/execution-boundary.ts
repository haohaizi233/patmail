// Phase 14.9 denying-by-default production execution adapter contract.
// Guarantees unauthorized requests ALWAYS fail closed with ZERO executor invocations.

import { isReleaseCandidateRef } from './contracts'

export interface ProductionExecutionResult {
  readonly ok: false
  readonly code: 'RELEASE_EXECUTION_NOT_AUTHORIZED'
  readonly executionAllowed: false
  readonly executorInvocations: 0
  readonly reason: string
}

export interface ProductionExecutionAdapter {
  execute: (candidate: unknown) => Promise<ProductionExecutionResult>
  getStats: () => { readonly deniedCount: number; readonly executorInvocations: number }
}

export function createDenyingProductionExecutionAdapter(): ProductionExecutionAdapter {
  let deniedCount = 0

  return {
    execute(candidate: unknown): Promise<ProductionExecutionResult> {
      deniedCount += 1
      const isRc = isReleaseCandidateRef(candidate)
      return Promise.resolve({
        ok: false,
        code: 'RELEASE_EXECUTION_NOT_AUTHORIZED',
        executionAllowed: false,
        executorInvocations: 0,
        reason: isRc
          ? '发布候选或资格计划仅用于资格审核，尚未授权正式生产执行（Phase 14.9 拒绝型适配器）。'
          : '当前阶段未授权任何正式生产执行请求（executorInvocations = 0）。',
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
