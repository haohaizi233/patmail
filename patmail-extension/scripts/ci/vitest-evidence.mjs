#!/usr/bin/env node
/**
 * Vitest 分片证据（P1-05 Phase 2.3）。
 *
 * 三分片必须满足：索引唯一、总数一致、Commit/Run 身份一致、每个分片真实执行测试、
 * 分片之间没有相互覆盖（同一测试文件不得出现在两个分片）。
 * 保留 Vitest 原生覆盖率合并方式（--merge-reports），不计算分片百分比平均值。
 *
 * 子命令：
 *   --shard --index=N --total=3     在分片 Job 内运行：写 shard-N.identity.json 证据
 *   --merged                        在 coverage Job 内运行（merge 之后）：校验分片完整性，
 *                                   写 vitest-full.json 证据记录（checkId=vitest:full）
 *   --coverage-gate                 运行 ci-report --coverage-gate 并写证据记录（checkId=vitest:coverage-gate）
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EXTENSION_ROOT, TEST_RESULTS_ROOT } from '../shared/paths.mjs'
import { buildEvidenceContext } from './evidence/context.mjs'
import { writeEvidenceRecord } from './evidence/writer.mjs'
import { validateEvidence } from './evidence/validator.mjs'

const args = process.argv.slice(2)
const allowPriorAttempts = args.includes('--allow-prior-attempts')
// blob 目录必须纯净（merge-reports 要求目录内全部是 blob reporter 产物，混入其他文件
// 直接 TypeError）；json 报告与身份证据放在独立的 vitest-evidence/ 目录。
const vitestDir = join(TEST_RESULTS_ROOT, 'vitest')
const evidenceJsonDir = join(TEST_RESULTS_ROOT, 'vitest-evidence')
const evidenceDir = join(evidenceJsonDir, 'evidence')
mkdirSync(evidenceJsonDir, { recursive: true })
mkdirSync(evidenceDir, { recursive: true })

const fail = message => {
  console.error(message)
  process.exit(1)
}

const readJson = path => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return { __parseError: error.message }
  }
}

function readTestReport(path) {
  const report = readJson(path)
  if (report?.__parseError) fail(`Vitest 报告读取失败：${path}（${report.__parseError}）`)
  if (report?.success !== true || !Array.isArray(report.testResults)) {
    fail(`Vitest 报告未通过或结构异常：${path}`)
  }
  const files = new Map()
  let discoveredTests = 0
  let executedTests = 0
  for (const file of report.testResults) {
    if (typeof file?.name !== 'string' || !file.name.trim() || !Array.isArray(file.assertionResults)) {
      fail(`Vitest 文件结果结构异常：${path}`)
    }
    const name = file.name.replaceAll('\\', '/')
    if (files.has(name)) fail(`Vitest 报告重复记录同一文件：${name}`)
    const cases = file.assertionResults.map(test => {
      if (typeof test?.fullName !== 'string' ||
          !['passed', 'failed', 'skipped', 'pending', 'todo', 'disabled'].includes(test.status)) {
        fail(`Vitest 用例结果结构异常：${name}`)
      }
      if (test.status === 'failed') fail(`Vitest 用例失败：${name} · ${test.fullName}`)
      if (test.status === 'passed') executedTests += 1
      return [test.fullName, test.status]
    })
    discoveredTests += cases.length
    files.set(name, JSON.stringify(cases.map(test => JSON.stringify(test)).sort()))
  }
  if (!executedTests) fail(`Vitest 未执行任何测试，不得放行：${path}`)
  return { files, counts: { discoveredTests, executedTests, testFiles: files.size } }
}

const context = buildEvidenceContext()
const startedAt = new Date().toISOString()

// ---- 分片证据写入 ----
if (args.includes('--shard')) {
  const indexArg = args.find(a => a.startsWith('--index='))
  const totalArg = args.find(a => a.startsWith('--total='))
  if (!indexArg || !totalArg) fail('vitest-evidence --shard 需要 --index=N --total=3')
  const index = Number(indexArg.split('=')[1])
  const total = Number(totalArg.split('=')[1])
  if (total !== 3 || !Number.isInteger(index) || index < 1 || index > total) {
    fail(`非法分片索引或总数：${indexArg} ${totalArg}`)
  }
  // blob（superjson 内部编码）只作为 merge-reports 的输入，不解析；测试结果来自
  // 同 run 的 json reporter（jest 兼容格式，含 testResults/assertionResults）。
  const blobPath = join(vitestDir, `shard-${index}.json`)
  const evidencePath = join(evidenceJsonDir, `shard-${index}.evidence.json`)
  if (!existsSync(blobPath)) fail(`分片 blob 缺失：${blobPath}`)
  if (!existsSync(evidencePath))
    fail(`分片 json 报告缺失：${evidencePath}（vitest 必须 --reporter=blob --reporter=json 双输出）`)
  const { counts } = readTestReport(evidencePath)
  const record = writeEvidenceRecord(join(evidenceDir, `shard-${index}.identity.json`), {
    checkId: 'vitest:shard',
    context,
    exitCode: 0,
    durationMs: 0,
    startedAt,
    finishedAt: new Date().toISOString(),
    tool: 'vitest-evidence',
    command: `vitest-evidence --shard --index=${index} --total=${total}`,
    scope: { shardIndex: index, shardTotal: total, ...counts },
  })
  console.log(
    `分片 ${index}/${total} 证据已写入：${counts.executedTests}/${counts.discoveredTests} 用例 / ${counts.testFiles} 文件（${record.identity.commitSha.slice(0, 12)}）`,
  )
  process.exit(0)
}

// ---- 合并后校验：分片完整性 + 身份一致性 + 无相互覆盖 ----
if (args.includes('--merged')) {
  const total = 3
  const problems = []
  const shards = []
  const shardAttempts = {}
  const allowedAttempts =
    allowPriorAttempts && context.executionEnvironment === 'github-actions' && context.runAttempt >= 1
      ? new Set(Array.from({ length: context.runAttempt }, (_, i) => i + 1))
      : new Set([context.runAttempt])
  for (let index = 1; index <= total; index += 1) {
    const identityPath = join(evidenceDir, `shard-${index}.identity.json`)
    const blobPath = join(vitestDir, `shard-${index}.json`)
    if (!existsSync(blobPath)) problems.push(`缺少分片 blob：shard-${index}.json`)
    if (!existsSync(identityPath)) {
      problems.push(`缺少分片证据：shard-${index}.identity.json（分片 Job 未写证据或上传被覆盖）`)
      continue
    }
    const record = readJson(identityPath)
    if (record.__parseError) {
      problems.push(`分片 ${index} 证据解析失败：${record.__parseError}`)
      continue
    }
    const expected = {
      environment: context.executionEnvironment,
      repository: context.repository,
      commitSha: context.commitSha,
      runId: context.runId,
      runAttempt: context.runAttempt,
      allowedAttempts,
      checkId: 'vitest:shard',
      requireTests: true,
      ...(context.executionEnvironment === 'github-actions'
        ? { jobInstanceIds: new Set([`vitest-shard-${index}-of-${total}`]) }
        : {}),
    }
    const result = validateEvidence(record, expected)
    for (const violation of result.violations) problems.push(`分片 ${index}：${violation}`)
    shardAttempts[index] = record.identity?.runAttempt ?? null
    const scope = record.scope ?? {}
    if (scope.shardIndex !== index)
      problems.push(`分片 ${index} 证据的 shardIndex=${scope.shardIndex}（身份冒充：重复分片冒充其他分片）`)
    if (scope.shardTotal !== total) problems.push(`分片 ${index} 证据的 shardTotal=${scope.shardTotal}，期望 ${total}`)
    const evidencePath = join(evidenceJsonDir, `shard-${index}.evidence.json`)
    if (!existsSync(evidencePath)) {
      problems.push(`缺少分片 json 报告：shard-${index}.evidence.json（分片 Job 未双 reporter 输出或上传被覆盖）`)
      continue
    }
    const { files, counts } = readTestReport(evidencePath)
    for (const [metric, count] of Object.entries(counts)) {
      if (scope[metric] !== count) problems.push(`分片 ${index} 的 ${metric} 与原始报告不一致`)
    }
    shards.push({ index, files })
  }
  // 分片没有相互覆盖：同一测试文件出现在两个分片 → 覆盖冲突
  const fileOwner = new Map()
  const expectedFiles = new Map()
  for (const shard of shards) {
    for (const [file, cases] of shard.files) {
      if (fileOwner.has(file))
        problems.push(`测试文件 ${file} 同时出现在分片 ${fileOwner.get(file)} 与 ${shard.index}（分片相互覆盖）`)
      else fileOwner.set(file, shard.index)
      expectedFiles.set(file, cases)
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`✗ ${problem}`)
    console.error('Vitest 分片完整性校验失败。')
    process.exit(1)
  }
  // 写 vitest:full 合并证据（测试范围与执行数量来自合并后的 vitest-full.json）
  const { files, counts } = readTestReport(join(TEST_RESULTS_ROOT, 'ci', 'vitest-full.json'))
  for (const [file, cases] of expectedFiles) {
    if (files.get(file) !== cases) fail(`Vitest 合并报告缺少文件或用例结果与分片不一致：${file}`)
  }
  for (const file of files.keys()) {
    if (!expectedFiles.has(file)) fail(`Vitest 合并报告包含分片中不存在的文件：${file}`)
  }
  writeEvidenceRecord(join(TEST_RESULTS_ROOT, 'ci', 'steps', 'vitest-full.json'), {
    checkId: 'vitest:full',
    context,
    exitCode: 0,
    durationMs: 0,
    startedAt,
    finishedAt: new Date().toISOString(),
    tool: 'vitest-evidence',
    command: 'vitest-evidence --merged',
    scope: {
      shardIndexes: shards.map(s => s.index).sort(),
      shardTotal: total,
      shardAttempts,
      ...counts,
    },
  })
  console.log(
    `Vitest 分片完整性通过：分片 ${shards
      .map(s => s.index)
      .sort()
      .join(',')} / 合并 ${counts.executedTests}/${counts.discoveredTests} 用例 / ${counts.testFiles} 文件。`,
  )
  process.exit(0)
}

// ---- Coverage Gate 证据 ----
if (args.includes('--coverage-gate')) {
  const started = Date.now()
  const report = spawnSync(
    process.execPath,
    [join(EXTENSION_ROOT, 'scripts', 'ci', 'ci-report.mjs'), '--coverage-gate'],
    {
      cwd: EXTENSION_ROOT,
      encoding: 'utf8',
      env: { ...process.env },
    },
  )
  const exitCode = report.status ?? 1
  if (report.stdout) process.stdout.write(report.stdout)
  if (report.stderr) process.stderr.write(report.stderr)
  writeEvidenceRecord(join(TEST_RESULTS_ROOT, 'ci', 'steps', 'vitest-coverage-gate.json'), {
    checkId: 'vitest:coverage-gate',
    context,
    exitCode,
    durationMs: Date.now() - started,
    startedAt,
    finishedAt: new Date().toISOString(),
    tool: 'vitest-evidence',
    command: 'vitest-evidence --coverage-gate',
    scope: { gate: 'vitest-coverage' },
  })
  process.exit(exitCode)
}

fail('vitest-evidence 需要子命令：--shard --index=N --total=3 | --merged | --coverage-gate')
