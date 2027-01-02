#!/usr/bin/env node
import { EXTENSION_ROOT, SCRIPTS_ROOT } from '../shared/paths.mjs'
/**
 * E2E 分组执行器（PR Smoke / Full E2E / Legacy Compatibility）。
 *
 * 每个 *.e2e.mjs 都是独立进程、独立扩展副本（tests/e2e/support/paths.mjs 用 mkdtemp 隔离
 * dist 与下载目录），端口全部走 listen(0) 动态分配。CI 的 full 四片在独立 runner 并行，片内串行。
 *
 * 分组（详见 docs/ci/e2e-matrix.md）：
 *   smoke  = 扩展启动 + Service Worker + EASY 绑定 + 文件查询 + 期限查询（PR 快速门禁）
 *   full   = smoke + 全页工作台场景（workspace）
 *            + 原生下载 / ZIP / 取消 / 续传 / 分页 / 故障注入等完整场景
 *   legacy = 旧 Python 桥接下载协议兼容（127.0.0.1:42843）+ 桥接单元测试
 *
 * 用法：node scripts/ci/run-e2e.mjs [smoke|full|full-functional|full-functional-1|full-functional-2|full-functional-3|full-lifetime|legacy|all|<suite 名>] [--bail]
 * 产出：test-results/ci/e2e-<group>.json
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { buildEvidenceContext } from './evidence/context.mjs'
import { writeEvidenceRecord } from './evidence/writer.mjs'

const root = EXTENSION_ROOT
const reportDir = join(root, 'test-results', 'ci')
// 证据身份（P0-01）：E2E 组报告携带 Commit/Run/Attempt 身份，供 CI 汇总门禁校验。
const evidenceContext = buildEvidenceContext()
const identityBlock = {
  schemaVersion: evidenceContext.schemaVersion,
  identity: {
    executionEnvironment: evidenceContext.executionEnvironment,
    repository: evidenceContext.repository,
    commitSha: evidenceContext.commitSha,
    gitRef: evidenceContext.gitRef,
    workflow: evidenceContext.workflow,
    runId: evidenceContext.runId,
    runAttempt: evidenceContext.runAttempt,
    jobId: evidenceContext.jobId,
    jobInstanceId: evidenceContext.jobInstanceId,
    runnerOs: evidenceContext.runnerOs,
  },
}

// needs：python = 需要 python 命令（ZIP 校验 / 桥接）；bridge = 需要 scripts/download/bridge/stream-download-bridge.py。
const SUITES = {
  extension: { file: 'tests/e2e/extension.e2e.mjs', needs: [] },
  workspace: { file: 'tests/e2e/workspace.e2e.mjs', needs: [] },
  limits: { file: 'tests/e2e/limit-query.e2e.mjs', needs: [] },
  download: { file: 'tests/e2e/download.e2e.mjs', needs: [] },
  'browser-download': { file: 'tests/e2e/native-browser-download.e2e.mjs', needs: [] },
  'file-pages': { file: 'tests/e2e/file-pages.e2e.mjs', needs: [] },
  'download-editor': { file: 'tests/e2e/download-editor.e2e.mjs', needs: [] },
  'prewarm-pagination': { file: 'tests/e2e/prewarm-pagination.e2e.mjs', needs: [] },
  'jihua-upload': { file: 'tests/e2e/jihua-upload.e2e.mjs', needs: [] },
  billing: { file: 'tests/e2e/billing.e2e.mjs', needs: [] },
  'browser-download-store': { file: 'tests/e2e/browser-download-store.e2e.mjs', needs: [] },
  'native-stream-lifetime': { file: 'tests/e2e/native-stream-lifetime.e2e.mjs', needs: [] },
  'native-pipeline-fault': { file: 'tests/e2e/native-pipeline-fault.e2e.mjs', needs: [] },
  'resume-protocol': { file: 'tests/e2e/resume-protocol.e2e.mjs', needs: [] },
  docs: { file: 'tests/e2e/docs.e2e.mjs', needs: [] },
  'workflow-ocean': { file: 'tests/e2e/workflow-ocean.e2e.mjs', needs: [] },
  'knowledge-ocean-explorer': { file: 'tests/e2e/knowledge-ocean-explorer.e2e.mjs', needs: [] },
  'knowledge-ocean-impact': { file: 'tests/e2e/knowledge-ocean-impact.e2e.mjs', needs: [] },
  'knowledge-ocean-composition': { file: 'tests/e2e/knowledge-ocean-composition.e2e.mjs', needs: [] },
  'knowledge-ocean-handoff': { file: 'tests/e2e/knowledge-ocean-handoff.e2e.mjs', needs: [] },
  'knowledge-ocean-designs': { file: 'tests/e2e/knowledge-ocean-designs.e2e.mjs', needs: [] },
  'knowledge-ocean-trials': {
    file: 'tests/e2e/knowledge-ocean-trials.e2e.mjs',
    needs: [],
    needsTestHooks: true,
  },
  'knowledge-ocean-releases': {
    file: 'tests/e2e/knowledge-ocean-releases.e2e.mjs',
    needs: [],
    needsTestHooks: true,
  },
  'knowledge-ocean-runtime-replay': {
    file: 'tests/e2e/knowledge-ocean-runtime-replay.e2e.mjs',
    needs: [],
    needsTestHooks: true,
  },
  'enterprise-ocean-approvals': {
    file: 'tests/e2e/enterprise-ocean-approvals.e2e.mjs',
    needs: ['python'],
    needsTestHooks: true,
  },
  'workflow-scroll': { file: 'tests/e2e/workflow-scroll.e2e.mjs', needs: [] },
  'workflow-center-v3': { file: 'tests/e2e/workflow-center-v3.e2e.mjs', needs: [] },
  'workflow-center-performance': { file: 'tests/e2e/workflow-center-performance.e2e.mjs', needs: [] },
  'workflow-drag-realtime': { file: 'tests/e2e/workflow-drag-realtime.e2e.mjs', needs: [] },
  'workflow-nav-flicker': { file: 'tests/e2e/workflow-nav-flicker.e2e.mjs', needs: [] },
  'workflow-custom-capabilities': { file: 'tests/e2e/workflow-custom-capabilities.e2e.mjs', needs: [] },
  'law-remarks': { file: 'tests/e2e/law-remarks.e2e.mjs', needs: [] },
  'qihu360-pdf-compat': { file: 'tests/e2e/qihu360-pdf-compat.e2e.mjs', needs: [] },
  'workspace-template-v21': { file: 'tests/e2e/workspace-template-v21.e2e.mjs', needs: [] },
  'dedupe-selection': { file: 'tests/e2e/dedupe-selection.e2e.mjs', needs: [] },
  'diy-dedupe': { file: 'tests/e2e/diy-dedupe.e2e.mjs', needs: [] },
  'document-export': { file: 'tests/e2e/document-export.e2e.mjs', needs: [] },
  'hague-draft-ui': { file: 'tests/e2e/hague-draft-ui.e2e.mjs', needs: [] },
  'hague-diagnostics-ui': { file: 'tests/e2e/hague-diagnostics-ui.e2e.mjs', needs: [] },
  'limit-mail-fallback': { file: 'tests/e2e/limit-mail-fallback.e2e.mjs', needs: [] },
  'stream-download': { file: 'tests/e2e/stream-download.e2e.mjs', needs: ['python', 'bridge'] },
  'durable-download': { file: 'tests/e2e/durable-download.e2e.mjs', needs: ['python', 'bridge'] },
  'stream-bridge-unittest': {
    command: 'python -m unittest discover -s tests -p *bridge_test.py',
    needs: ['python'],
    description: 'Python 桥接协议单元测试',
  },
}
const GROUPS = {
  smoke: ['extension', 'limits', 'workflow-center-v3', 'workflow-drag-realtime', 'knowledge-ocean-explorer'],
  chrome108: [
    'extension',
    'limits',
    'workflow-center-v3',
    'qihu360-pdf-compat',
    'knowledge-ocean-explorer',
    'knowledge-ocean-impact',
    'knowledge-ocean-composition',
    'knowledge-ocean-handoff',
    'knowledge-ocean-designs',
    'knowledge-ocean-trials',
    'knowledge-ocean-releases',
    'knowledge-ocean-runtime-replay',
  ],
  full: [
    'extension',
    'limits',
    'workspace',
    'download',
    'browser-download',
    'file-pages',
    'download-editor',
    'prewarm-pagination',
    'browser-download-store',
    'billing',
    'jihua-upload',
    'native-stream-lifetime',
    'native-pipeline-fault',
    'resume-protocol',
    'docs',
    'workflow-scroll',
    'workflow-ocean',
    'knowledge-ocean-explorer',
    'knowledge-ocean-impact',
    'knowledge-ocean-composition',
    'knowledge-ocean-handoff',
    'knowledge-ocean-designs',
    'knowledge-ocean-trials',
    'knowledge-ocean-releases',
    'knowledge-ocean-runtime-replay',
    'workflow-center-v3',
    'workflow-drag-realtime',
    'workflow-nav-flicker',
    'workflow-custom-capabilities',
    'law-remarks',
    'qihu360-pdf-compat',
    'workspace-template-v21',
    'dedupe-selection',
    'diy-dedupe',
    'document-export',
    'hague-draft-ui',
    'hague-diagnostics-ui',
    'limit-mail-fallback',
  ],
  legacy: ['stream-download', 'durable-download', 'stream-bridge-unittest'],
}
// 长测需要真实等待六分钟；单独一片，其余从 full 派生，新增场景自动进入功能片。
GROUPS['full-lifetime'] = ['native-stream-lifetime']
GROUPS['full-functional'] = GROUPS.full.filter(name => !GROUPS['full-lifetime'].includes(name))
const FUNCTIONAL_SHARD_COUNT = 3
for (let i = 0; i < FUNCTIONAL_SHARD_COUNT; i += 1) {
  GROUPS[`full-functional-${i + 1}`] = GROUPS['full-functional'].filter((_, idx) => idx % FUNCTIONAL_SHARD_COUNT === i)
}

const args = process.argv.slice(2)
const bail = args.includes('--bail')
const reportNameArg = args.find(item => item.startsWith('--report-name='))
const checkIdArg = args.find(item => item.startsWith('--check-id='))
const requested = args.filter(item => !item.startsWith('--'))[0] ?? 'smoke'

let selection
let group
if (GROUPS[requested]) {
  group = requested
  selection = GROUPS[requested]
} else if (SUITES[requested]) {
  group = requested
  selection = [requested]
} else if (requested === 'all') {
  group = 'all'
  selection = [...new Set(Object.values(GROUPS).flat())]
} else {
  console.error(
    `未知分组或场景：${requested}（可选：${[...Object.keys(GROUPS), 'all', ...Object.keys(SUITES)].join(' / ')}）`,
  )
  process.exit(2)
}

const reportName = reportNameArg ? reportNameArg.slice('--report-name='.length).trim() : group
const checkId = checkIdArg ? checkIdArg.slice('--check-id='.length).trim() : ''
const effectiveBuildTarget = process.env.PATMAIL_BUILD_TARGET || (group === 'chrome108' ? 'chrome108' : '')
const effectiveDistDir = process.env.PATMAIL_TEST_DIST
  ? resolve(process.env.PATMAIL_TEST_DIST)
  : resolve(
      root,
      process.env.PATMAIL_TEST_DIST_SOURCE || (effectiveBuildTarget === 'chrome108' ? 'dist-chrome108' : 'dist'),
    )
const effectiveDistLabel =
  effectiveBuildTarget === 'chrome108' ? 'dist-chrome108（pnpm build:chrome108）' : 'dist（pnpm build）'

const writeStepEvidence = ({ exitCode, durationMs, startedAt, finishedAt, status }) => {
  if (!checkId) return
  const slug = checkId.replaceAll(':', '-')
  writeEvidenceRecord(join(reportDir, 'steps', `${slug}.json`), {
    checkId,
    context: evidenceContext,
    exitCode,
    durationMs,
    startedAt,
    finishedAt,
    tool: 'run-e2e',
    command: `node scripts/ci/run-e2e.mjs ${args.join(' ')}`,
    scope: {
      group,
      reportName,
      buildTarget: effectiveBuildTarget || 'default',
      status,
      scenarios: selection.length,
    },
  })
}

// ---- 前置条件 ----
const runStartedAt = new Date().toISOString()
const runStartedMs = Date.now()
const problems = []
if (!existsSync(join(effectiveDistDir, 'manifest.json'))) {
  problems.push(`${effectiveDistDir}/manifest.json 不存在，先构建 ${effectiveDistLabel}。`)
}
const needsPython = selection.some(name => SUITES[name].needs.includes('python'))
if (needsPython) {
  const probe = spawnSync('python', ['--version'], { encoding: 'utf8' })
  if (probe.status !== 0) problems.push('本组用例需要 python 命令（ZIP 校验 / 旧桥接协议），当前环境没有。')
}
for (const name of selection) {
  if (
    SUITES[name].needs.includes('bridge') &&
    !existsSync(join(SCRIPTS_ROOT, 'download', 'bridge', 'stream-download-bridge.py'))
  ) {
    problems.push(`${name} 需要 scripts/download/bridge/stream-download-bridge.py，文件缺失。`)
  }
  if (SUITES[name].file && !existsSync(join(root, SUITES[name].file))) {
    problems.push(`${name} 的脚本缺失：${SUITES[name].file}`)
  }
}
if (problems.length > 0) {
  for (const message of problems) console.error(`✗ ${message}`)
  mkdirSync(reportDir, { recursive: true })
  writeFileSync(
    join(reportDir, `e2e-${reportName}.json`),
    `${JSON.stringify({ generatedAt: new Date().toISOString(), group, reportName, status: 'blocked', problems, suites: [], ...identityBlock }, null, 2)}\n`,
  )
  writeStepEvidence({
    exitCode: 1,
    durationMs: Date.now() - runStartedMs,
    startedAt: runStartedAt,
    finishedAt: new Date().toISOString(),
    status: 'blocked',
  })
  console.error('E2E 前置条件不满足，记为 BLOCKED，不能当作通过。')
  process.exit(1)
}

// ---- 串行执行 ----
const childEnv = {
  ...process.env,
  ...(group === 'chrome108'
    ? {
        PATMAIL_BUILD_TARGET: process.env.PATMAIL_BUILD_TARGET || 'chrome108',
        PATMAIL_CHROME108_COMPAT_SHIM: process.env.PATMAIL_CHROME108_COMPAT_SHIM || '1',
      }
    : {}),
}
const results = []
for (const name of selection) {
  const suite = SUITES[name]
  const command = suite.command ?? `node ${suite.file}`
  const suiteEnv = { ...childEnv }
  if (suite.needsTestHooks && !process.env.PATMAIL_TEST_DIST && !process.env.PATMAIL_TEST_DIST_SOURCE) {
    const e2eSource = effectiveBuildTarget === 'chrome108' ? 'dist-e2e-chrome108' : 'dist-e2e'
    if (existsSync(join(root, e2eSource, 'manifest.json'))) {
      suiteEnv.PATMAIL_TEST_DIST_SOURCE = e2eSource
    }
  }
  console.log(`\n=== [E2E:${reportName}] ${name} ===`)
  const startedAt = new Date().toISOString()
  const started = Date.now()
  const run = spawnSync(command, { cwd: root, shell: true, env: suiteEnv, stdio: 'inherit' })
  const durationMs = Date.now() - started
  const status = run.status === 0 ? 'pass' : 'fail'
  results.push({
    name,
    command,
    status,
    exitCode: run.status ?? 1,
    durationMs,
    startedAt,
    finishedAt: new Date().toISOString(),
  })
  console.log(`=== [E2E:${reportName}] ${name} ${status.toUpperCase()}（${(durationMs / 1000).toFixed(1)}s）===`)
  if (status === 'fail' && bail) break
}

const failed = results.filter(item => item.status === 'fail')
const report = {
  generatedAt: new Date().toISOString(),
  group,
  reportName,
  status: failed.length === 0 ? 'pass' : 'fail',
  scenarios: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  suites: results,
  ...identityBlock,
}
mkdirSync(reportDir, { recursive: true })
writeFileSync(join(reportDir, `e2e-${reportName}.json`), `${JSON.stringify(report, null, 2)}\n`)
writeStepEvidence({
  exitCode: failed.length === 0 ? 0 : 1,
  durationMs: Date.now() - runStartedMs,
  startedAt: runStartedAt,
  finishedAt: new Date().toISOString(),
  status: report.status,
})

console.log(`\nE2E 分组 ${reportName}：${report.passed}/${report.scenarios} 通过。`)
if (failed.length > 0) {
  console.error(`失败场景：${failed.map(item => item.name).join(', ')}`)
  process.exit(1)
}
