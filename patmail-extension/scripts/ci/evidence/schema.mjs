/**
 * Evidence Schema（P0-01 Phase 1.1）。
 *
 * 版本化证据契约的结构定义与结构校验。与建议的 QualityEvidence 接口同构，
 * 但为兼容现有报告体系，步骤报告保留平铺的旧字段（status/exitCode/durationMs/command），
 * 新增身份（identity）与执行（execution）块。结构校验是「格式合法性」，身份一致性校验在 validator.mjs。
 */
import { EVIDENCE_SCHEMA_VERSION, EVIDENCE_STATUSES } from './context.mjs'

/** 顶层结构必须存在的键。 */
export const REQUIRED_TOP_LEVEL_KEYS = ['schemaVersion', 'checkId', 'jobInstanceId', 'identity', 'execution']
/** identity 块必须存在的键。 */
export const REQUIRED_IDENTITY_KEYS = [
  'executionEnvironment',
  'repository',
  'commitSha',
  'gitRef',
  'workflow',
  'runId',
  'runAttempt',
  'jobInstanceId',
]
/** execution 块必须存在的键。 */
export const REQUIRED_EXECUTION_KEYS = ['tool', 'startedAt', 'finishedAt', 'durationMs', 'exitCode', 'signal', 'status']

const isIsoDate = value => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}T/.test(value)

/**
 * 结构校验（schema 层，不含身份比对）。
 * @returns {{ ok: boolean, violations: string[] }}
 */
export function validateSchema(record) {
  const violations = []
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, violations: ['证据记录不是 JSON 对象'] }
  }
  for (const key of REQUIRED_TOP_LEVEL_KEYS) {
    if (record[key] === undefined) violations.push(`缺少顶层字段 ${key}`)
  }
  if (violations.length) return { ok: false, violations }
  if (record.schemaVersion !== EVIDENCE_SCHEMA_VERSION) {
    violations.push(`schemaVersion=${record.schemaVersion} 不受支持（当前 ${EVIDENCE_SCHEMA_VERSION}）`)
  }
  for (const key of REQUIRED_IDENTITY_KEYS) {
    if (record.identity?.[key] === undefined) violations.push(`identity 缺少 ${key}`)
  }
  for (const key of REQUIRED_EXECUTION_KEYS) {
    if (record.execution?.[key] === undefined) violations.push(`execution 缺少 ${key}`)
  }
  if (violations.length) return { ok: false, violations }
  if (!EVIDENCE_STATUSES.includes(record.execution.status)) {
    violations.push(`execution.status=${record.execution.status} 非法（允许：${EVIDENCE_STATUSES.join('/')}）`)
  }
  if (typeof record.execution.exitCode !== 'number' && record.execution.exitCode !== null) {
    violations.push('execution.exitCode 必须是数字或 null')
  }
  if (typeof record.execution.durationMs !== 'number' || !Number.isFinite(record.execution.durationMs) || record.execution.durationMs < 0) {
    violations.push('execution.durationMs 必须是有限且非负的数值')
  }
  if (!isIsoDate(record.execution.startedAt) || !isIsoDate(record.execution.finishedAt)) {
    violations.push('execution.startedAt/finishedAt 必须是合法 ISO 时间戳')
  } else if (Date.parse(record.execution.finishedAt) < Date.parse(record.execution.startedAt)) {
    violations.push('execution.finishedAt 早于 startedAt')
  }
  return { ok: violations.length === 0, violations }
}
