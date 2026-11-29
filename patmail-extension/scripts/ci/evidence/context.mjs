/**
 * Evidence Context（P0-01 Phase 1.2）。
 *
 * 构建当前证据的「身份上下文」：谁在哪个仓库的哪个 Commit、哪个工作流/Run/Attempt/Job 上产生证据。
 *
 * 设计约束：
 *   - GitHub Actions 环境变量是真值来源；本地执行建立独立的 local-run 身份，
 *     绝不冒充 GitHub Actions 报告（executionEnvironment='local'）。
 *   - Commit 身份以「实际检出的 Git Commit」为准：PR 场景 GITHUB_SHA 可能是合并测试提交，
 *     因此总是以 git rev-parse HEAD 的实际结果为准（工作流内 checkout 的就是被验证提交）。
 *   - matrix Job 必须显式传入 matrix group（EVIDENCE_JOB_INSTANCE），不得假定 GITHUB_JOB
 *     能唯一标识全部 matrix 实例（如 vitest-shard-1-of-3 三个实例共享同一 GITHUB_JOB 值）。
 */
import { spawnSync } from 'node:child_process'
import { REPO_ROOT } from '../../shared/paths.mjs'

export const EVIDENCE_SCHEMA_VERSION = 1
export const EVIDENCE_STATUSES = ['pass', 'fail', 'blocked', 'not_run', 'not_applicable']

const git = args => {
  const r = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' })
  return r.status === 0 ? (r.stdout || '').trim() : ''
}

/** 是否运行在 GitHub Actions。 */
export const isGitHubActions = () => process.env.GITHUB_ACTIONS === 'true'

/**
 * 构建证据身份上下文。
 * @param {object} [overrides] 测试与特殊场景的显式覆盖（matrix group 等）。
 * @returns {{
 *   schemaVersion: number,
 *   executionEnvironment: 'github-actions'|'local',
 *   repository: string, commitSha: string, gitRef: string,
 *   workflow: string, workflowRef: string,
 *   runId: string, runAttempt: number,
 *   jobId: string, jobInstanceId: string,
 *   runnerOs: string, platform: string,
 * }}
 */
export function buildEvidenceContext(overrides = {}) {
  const gh = isGitHubActions()
  // 实际检出提交优先：GITHUB_SHA 在 PR 上是 merge commit，checkout 后 rev-parse HEAD 与之一致；
  // 本地/rebase 等场景一律以工作树真实 HEAD 为准。
  const commitSha = overrides.commitSha || git(['rev-parse', 'HEAD']) || process.env.GITHUB_SHA || 'unknown-commit'
  const runId = gh ? String(process.env.GITHUB_RUN_ID ?? '') : 'local-run'
  const runAttempt = gh ? Number(process.env.GITHUB_RUN_ATTEMPT ?? 1) || 1 : 0
  const jobId = process.env.GITHUB_JOB ?? 'local-job'
  // matrix 实例显式命名：工作流通过 EVIDENCE_JOB_INSTANCE 传入（如 vitest-shard-1-of-3），
  // 缺省回退 GITHUB_JOB；本地回退 'local-job'。绝不自动拼接猜测。
  const jobInstanceId = overrides.jobInstanceId || process.env.EVIDENCE_JOB_INSTANCE || jobId
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    executionEnvironment: gh ? 'github-actions' : 'local',
    repository: overrides.repository || process.env.GITHUB_REPOSITORY || 'local/patmail',
    commitSha,
    gitRef: overrides.gitRef || process.env.GITHUB_REF || git(['rev-parse', '--abbrev-ref', 'HEAD']) || 'unknown-ref',
    workflow: overrides.workflow || process.env.GITHUB_WORKFLOW || 'local',
    workflowRef: process.env.GITHUB_WORKFLOW_REF || '',
    runId,
    runAttempt,
    jobId,
    jobInstanceId,
    runnerOs: process.env.RUNNER_OS || (gh ? 'unknown' : process.platform),
    platform: `${process.platform}-${process.arch}`,
  }
}
