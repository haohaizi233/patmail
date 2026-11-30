/**
 * Evidence Writer（P0-01）。
 *
 * 把一次检查的执行结果写成版本化证据记录。防伪规则在写入端即强制：
 *   - status='pass' 必须 exitCode=0 且无终止信号；
 *   - 工具被信号终止（崩溃/被杀）→ status='blocked'，绝不可解释为成功；
 *   - exitCode 为 null（进程未退出）→ blocked。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { EVIDENCE_SCHEMA_VERSION } from './context.mjs'
import { validateSchema } from './schema.mjs'

/**
 * @param {object} params
 * @param {string} params.checkId 检查身份（如 'python:lint'、'typecheck'）
 * @param {object} params.context buildEvidenceContext() 的输出
 * @param {number|null} params.exitCode
 * @param {string|null} [params.signal]
 * @param {number} params.durationMs
 * @param {string} params.startedAt ISO
 * @param {string} params.finishedAt ISO
 * @param {string} [params.tool]
 * @param {string} [params.command]
 * @param {object} [params.scope] 范围摘要（scopeDigest/checkedFiles/executedTests 等）
 * @param {Array} [params.artifacts]
 * @param {object} [params.extra] 附加诊断字段（合并到顶层，如 diagnostics/totals）
 * @returns {{ record: object, schemaValid: boolean, violations: string[] }}
 */
export function buildEvidenceRecord(params) {
  const {
    checkId, context, exitCode, signal = null, durationMs, startedAt, finishedAt,
    tool = 'unknown', command = '', scope = {}, artifacts = [], extra = {},
  } = params
  const crashed = signal !== null && signal !== undefined
  const notExited = exitCode === null || exitCode === undefined
  const status = crashed || notExited ? 'blocked' : exitCode === 0 ? 'pass' : 'fail'
  const record = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    checkId,
    jobInstanceId: context.jobInstanceId,
    command,
    // 旧字段平铺保留（渲染层与既有测试兼容）；真值以 execution 块为准。
    status,
    exitCode: crashed || notExited ? exitCode ?? null : exitCode,
    signal: crashed ? signal : null,
    durationMs,
    startedAt,
    finishedAt,
    identity: {
      executionEnvironment: context.executionEnvironment,
      repository: context.repository,
      commitSha: context.commitSha,
      gitRef: context.gitRef,
      workflow: context.workflow,
      workflowRef: context.workflowRef,
      runId: context.runId,
      runAttempt: context.runAttempt,
      jobId: context.jobId,
      jobInstanceId: context.jobInstanceId,
      runnerOs: context.runnerOs,
      platform: context.platform,
    },
    execution: {
      tool,
      startedAt,
      finishedAt,
      durationMs,
      exitCode: crashed || notExited ? exitCode ?? null : exitCode,
      signal: crashed ? signal : null,
      status,
    },
    scope,
    artifacts,
    ...extra,
  }
  const schema = validateSchema(record)
  return { record, schemaValid: schema.ok, violations: schema.violations }
}

/** 写入证据记录；写入端 schema 非法即抛错（fail-closed，不允许生成坏证据）。 */
export function writeEvidenceRecord(filePath, params) {
  const { record, schemaValid, violations } = buildEvidenceRecord(params)
  if (!schemaValid) throw new Error(`证据记录结构非法（${params.checkId}）：${violations.join('；')}`)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`)
  return record
}
