/**
 * Evidence 夹具助手：在隔离工作区内写版本化证据记录（真实 writer + 真实 context）。
 *
 * 身份一致性约定：夹具写证据与被测 ci-report 进程计算 buildEvidenceContext() 时，
 * 只要 git 环境与 GITHUB_* 环境变量一致，二者得到的身份相同（同一仓库工作树内运行）。
 * CI 语义场景通过 GH_ENV 模拟 GitHub Actions 环境变量。
 */
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { EVIDENCE_SCHEMA_VERSION } from '../../scripts/ci/evidence/context.mjs'
import { buildEvidenceRecord } from '../../scripts/ci/evidence/writer.mjs'

/** 模拟 GitHub Actions 运行环境（ci-report 子进程与夹具共用，保证身份一致）。 */
export const GH_ENV = {
  GITHUB_ACTIONS: 'true',
  GITHUB_REPOSITORY: 'haohaizi233/patmail',
  GITHUB_SHA: 'a'.repeat(40),
  GITHUB_REF: 'refs/heads/main',
  GITHUB_WORKFLOW: 'CI',
  GITHUB_RUN_ID: '1234567890',
  GITHUB_RUN_ATTEMPT: '1',
  RUNNER_OS: 'Linux',
}

/** 与 GH_ENV 对应的进程内身份上下文（子进程 spawn 时传 env: { ...process.env, ...GH_ENV }）。 */
export const ghContext = overrides => buildContextFromEnv({ ...process.env, ...GH_ENV }, overrides)

/**
 * 按夹具工作区 cwd 解析身份上下文——与被测 ci-report 子进程的解析方式完全一致：
 * 实际检出 Commit（git rev-parse HEAD，失败回退 GITHUB_SHA）优先于声明值。
 * @param {string} cwd 夹具 patmail-extension 根
 * @param {object} [overrides] jobInstanceId 等显式覆盖
 */
export const contextFor = (cwd, overrides = {}) => buildContextFromEnv({ ...process.env, ...GH_ENV }, overrides, cwd)

function buildContextFromEnv(env, overrides = {}, cwd = null) {
  const gh = env.GITHUB_ACTIONS === 'true'
  const resolveGit = args => {
    const r = spawnSync('git', args, { cwd: cwd ?? env.PATMAIL_FIXTURE_GIT_ROOT ?? process.cwd(), encoding: 'utf8', env })
    return r.status === 0 ? (r.stdout || '').trim() : ''
  }
  const commitSha = overrides.commitSha || resolveGit(['rev-parse', 'HEAD']) || env.GITHUB_SHA || 'unknown-commit'
  const jobInstanceId = overrides.jobInstanceId || env.EVIDENCE_JOB_INSTANCE || env.GITHUB_JOB || 'local-job'
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    executionEnvironment: gh ? 'github-actions' : 'local',
    repository: env.GITHUB_REPOSITORY || 'local/patmail',
    commitSha,
    gitRef: env.GITHUB_REF || 'unknown-ref',
    workflow: env.GITHUB_WORKFLOW || 'local',
    workflowRef: '',
    runId: gh ? String(env.GITHUB_RUN_ID ?? '') : 'local-run',
    runAttempt: gh ? Number(env.GITHUB_RUN_ATTEMPT ?? 1) || 1 : 0,
    jobId: env.GITHUB_JOB ?? 'local-job',
    jobInstanceId,
    runnerOs: env.RUNNER_OS || (gh ? 'unknown' : process.platform),
    platform: `${process.platform}-${process.arch}`,
  }
}

/**
 * 复制 ci-report 及其依赖模块到夹具工作区。
 * @param {string} projectRoot patmail-extension 真实根
 * @param {string} root 夹具 patmail-extension 根
 */
export const copyCiReportRuntime = (projectRoot, root) => {
  for (const file of ['scripts/ci/ci-report.mjs', 'scripts/shared/paths.mjs']) {
    mkdirSync(join(root, file, '..'), { recursive: true })
    copyFileSync(join(projectRoot, file), join(root, file))
  }
  for (const file of ['context.mjs', 'schema.mjs', 'writer.mjs', 'validator.mjs', 'collector.mjs']) {
    mkdirSync(join(root, 'scripts/ci/evidence'), { recursive: true })
    copyFileSync(join(projectRoot, 'scripts/ci/evidence', file), join(root, 'scripts/ci/evidence', file))
  }
  mkdirSync(join(root, 'ci'), { recursive: true })
  copyFileSync(join(projectRoot, 'ci/gate-profiles.json'), join(root, 'ci/gate-profiles.json'))
}

/**
 * 写一条 pass 证据记录。
 * @param {object} params
 * @param {string} params.root 夹具根
 * @param {string} params.relPath 相对 root 的证据文件路径（如 test-results/ci/steps/typecheck.json）
 * @param {string} params.checkId
 * @param {object} params.context ghContext()/localContext()
 * @param {number} [params.exitCode]
 * @param {object} [params.scope]
 * @param {object} [params.extra]
 */
export const writePassEvidence = ({ root, relPath, checkId, context, exitCode = 0, scope = {}, extra = {} }) => {
  const now = new Date().toISOString()
  const { record } = buildEvidenceRecord({
    checkId,
    context,
    exitCode,
    durationMs: 100,
    startedAt: now,
    finishedAt: now,
    tool: 'fixture',
    command: `fixture ${checkId}`,
    scope,
    extra,
  })
  mkdirSync(dirname(join(root, relPath)), { recursive: true })
  writeFileSync(join(root, relPath), `${JSON.stringify(record, null, 2)}\n`)
  return record
}

/**
 * 写带身份块的 E2E 组报告。
 */
export const writeE2EReport = ({ root, relPath, group, status = 'pass', suites = [{ name: 'workspace', status: 'pass' }], context }) => {
  mkdirSync(dirname(join(root, relPath)), { recursive: true })
  const report = {
    generatedAt: new Date().toISOString(),
    group,
    status,
    scenarios: suites.length,
    passed: suites.filter(s => s.status === 'pass').length,
    failed: suites.filter(s => s.status === 'fail').length,
    suites,
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    identity: {
      executionEnvironment: context.executionEnvironment,
      repository: context.repository,
      commitSha: context.commitSha,
      gitRef: context.gitRef,
      workflow: context.workflow,
      runId: context.runId,
      runAttempt: context.runAttempt,
      jobId: context.jobId,
      jobInstanceId: context.jobInstanceId,
      runnerOs: context.runnerOs,
    },
  }
  writeFileSync(join(root, relPath), `${JSON.stringify(report, null, 2)}\n`)
  return report
}
