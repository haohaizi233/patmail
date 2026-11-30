/**
 * Evidence Validator（P0-01 Phase 1.3）。
 *
 * 对每条证据执行身份一致性校验（纯函数，便于故障注入测试直接构造场景）。
 * 校验语义：宁可信其无——任何身份不一致、状态矛盾、结构损坏都必须阻断门禁。
 *
 * 安全边界（如实声明）：SHA-256 与身份校验用于防止报告误用、混入、损坏与非预期覆盖；
 * 不等于抵御拥有 CI 写权限的恶意代码伪造整套证据（那需要 Branch Protection / Rulesets 等仓库级控制）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { EVIDENCE_SCHEMA_VERSION } from './context.mjs'
import { validateSchema } from './schema.mjs'

const sha256 = filePath => createHash('sha256').update(readFileSync(filePath)).digest('hex')

/** 测试类检查（必须证明实际执行了测试）。 */
export const TEST_KIND_CHECKS = new Set(['unit', 'integration', 'regression', 'python:test', 'python:coverage'])

/**
 * 校验单条证据记录。
 * @param {object} record 从磁盘读出的证据（已 JSON.parse；解析失败不得进入本函数）
 * @param {object} expected 期望身份
 *   - repository, commitSha, runId, runAttempt, environment
 *   - checkId 期望的检查身份
 *   - jobInstanceIds 允许的 job 实例集合（matrix 场景为多元素集合）
 *   - requireTests {boolean} 测试类检查必须证明 executedTests>0
 *   - allowedAttempts 允许的 attempt 集合（rerun-failed-jobs 场景可显式扩大）
 * @returns {{ ok: boolean, violations: string[], schemaViolations: string[] }}
 */
export function validateEvidence(record, expected) {
  const violations = []
  const schema = validateSchema(record)
  if (!schema.ok) return { ok: false, violations: schema.violations, schemaViolations: schema.violations }
  const identity = record.identity
  const execution = record.execution

  // 1. 环境身份：本地报告不得冒充 GitHub Actions 报告，反之亦然。
  const expectedEnv = expected.environment ?? 'github-actions'
  if (identity.executionEnvironment !== expectedEnv) {
    violations.push(`executionEnvironment=${identity.executionEnvironment}，期望 ${expectedEnv}（本地报告不得冒充 CI 报告）`)
  }
  // 2. repository
  if (expected.repository && identity.repository !== expected.repository) {
    violations.push(`repository=${identity.repository}，期望 ${expected.repository}（其他仓库的报告）`)
  }
  // 3. commitSha：旧 Commit / 其他提交的报告一律拒绝。
  if (expected.commitSha && identity.commitSha !== expected.commitSha) {
    violations.push(`commitSha=${identity.commitSha.slice(0, 12)}，期望 ${expected.commitSha.slice(0, 12)}（旧 Commit 或其他提交的报告）`)
  }
  // 4. runId
  if (expected.runId && identity.runId !== expected.runId) {
    violations.push(`runId=${identity.runId}，期望 ${expected.runId}（错误 Run ID）`)
  }
  // 5. runAttempt：部分重跑（rerun-failed-jobs）场景由 allowedAttempts 显式扩权，不得静默忽略。
  //    仅在期望显式给出 runAttempt 时校验（collection 内部逐条复检不重复约束）。
  if (expected.runAttempt !== undefined) {
    const allowedAttempts = expected.allowedAttempts ?? new Set([expected.runAttempt])
    if (!allowedAttempts.has(identity.runAttempt)) {
      const recovery = identity.executionEnvironment === 'github-actions' && identity.runAttempt < expected.runAttempt
        ? '。请在 GitHub Actions 选择 Re-run all jobs，重新生成同一 attempt 的全部证据'
        : ''
      violations.push(`runAttempt=${identity.runAttempt} 不在允许集合 ${[...allowedAttempts].sort().join(',')}（旧 attempt 的报告）${recovery}`)
    }
  }
  // 6. jobInstanceId：matrix 实例身份必须命中预期集合。
  if (expected.jobInstanceIds && !expected.jobInstanceIds.has(identity.jobInstanceId)) {
    violations.push(`jobInstanceId=${identity.jobInstanceId} 不属于预期任务 ${[...expected.jobInstanceIds].sort().join(',')}`)
  }
  // 7. checkId 与期望一致（文件名与内容的身份一致性由 collector 负责）。
  if (expected.checkId && record.checkId !== expected.checkId) {
    violations.push(`checkId=${record.checkId}，期望 ${expected.checkId}（报告身份与预期检查不一致）`)
  }
  // 8-9. 状态合法性已由 schema 保证；这里强制「PASS 与退出码一致」。
  if (execution.status === 'pass') {
    if (execution.exitCode !== 0) violations.push(`status=pass 但 exitCode=${execution.exitCode}（虚假成功证据）`)
    if (execution.signal) violations.push(`status=pass 但存在终止信号 ${execution.signal}（工具崩溃不得解释为成功）`)
    if (record.exitCode !== 0 || record.signal) violations.push('平铺旧字段与 execution 块矛盾（status=pass 但 exitCode/signal 不一致）')
    if (record.status !== 'pass') violations.push('顶层 status 与 execution.status 矛盾')
  }
  // 10. blocked/fail 与退出码的一致性：blocked 且 exitCode=0 且无信号 → 矛盾。
  if (execution.status === 'blocked' && execution.exitCode === 0 && !execution.signal) {
    violations.push('status=blocked 但 exitCode=0 且无终止信号')
  }
  // 16. 测试类检查必须证明实际执行了测试（零执行不得放行）。
  if (expected.requireTests && execution.status === 'pass') {
    const executed = record.scope?.executedTests ?? 0
    const discovered = record.scope?.discoveredTests ?? 0
    if (!(discovered > 0) || !(executed > 0)) {
      violations.push(`测试类检查未证明实际执行（discovered=${discovered}, executed=${executed}）`)
    }
  }
  // 13/14. 必需 Artifact 存在且 SHA-256/大小匹配。
  for (const artifact of record.artifacts ?? []) {
    if (!existsSync(artifact.path)) {
      violations.push(`必需 artifact 缺失：${artifact.path}`)
      continue
    }
    const stat = statSync(artifact.path)
    if (artifact.size !== undefined && stat.size !== artifact.size) {
      violations.push(`artifact 大小不匹配：${artifact.path}（声明 ${artifact.size}，实际 ${stat.size}）`)
    }
    if (artifact.sha256 !== undefined && sha256(artifact.path) !== artifact.sha256) {
      violations.push(`artifact SHA-256 不匹配：${artifact.path}`)
    }
  }
  return { ok: violations.length === 0, violations, schemaViolations: [] }
}

/**
 * 校验证据集合：同一检查身份不得出现多个未经授权的成功证据。
 * @param {Array<{ record: object, sourcePath: string }>} entries
 */
export function validateEvidenceCollection(entries) {
  const violations = []
  const seenPass = new Map()
  for (const { record, sourcePath } of entries) {
    const result = validateEvidence(record, { checkId: record.checkId })
    violations.push(...result.violations.map(v => `[${sourcePath}] ${v}`))
  }
  for (const { record, sourcePath } of entries) {
    if (record.execution?.status !== 'pass') continue
    const key = `${record.identity?.commitSha ?? ''}|${record.checkId}`
    if (seenPass.has(key)) {
      violations.push(`同一检查出现多个成功证据：${record.checkId}（${seenPass.get(key)} 与 ${sourcePath}）`)
    } else {
      seenPass.set(key, sourcePath)
    }
  }
  return { ok: violations.length === 0, violations }
}

export { EVIDENCE_SCHEMA_VERSION }
