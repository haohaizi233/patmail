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

const context = buildEvidenceContext()
const startedAt = new Date().toISOString()

// ---- 分片证据写入 ----
if (args.includes('--shard')) {
  const indexArg = args.find(a => a.startsWith('--index='))
  const totalArg = args.find(a => a.startsWith('--total='))
  if (!indexArg || !totalArg) fail('vitest-evidence --shard 需要 --index=N --total=3')
  const index = Number(indexArg.split('=')[1])
  const total = Number(totalArg.split('=')[1])
  if (!Number.isInteger(index) || index < 1 || index > total) fail(`非法分片索引：${indexArg}`)
  // blob（superjson 内部编码）只作为 merge-reports 的输入，不解析；测试结果来自
  // 同 run 的 json reporter（jest 兼容格式，含 testResults/assertionResults）。
  const blobPath = join(vitestDir, `shard-${index}.json`)
  const evidencePath = join(evidenceJsonDir, `shard-${index}.evidence.json`)
  if (!existsSync(blobPath)) fail(`分片 blob 缺失：${blobPath}`)
  if (!existsSync(evidencePath))
    fail(`分片 json 报告缺失：${evidencePath}（vitest 必须 --reporter=blob --reporter=json 双输出）`)
  const report = readJson(evidencePath)
  if (report.__parseError) fail(`分片 json 报告解析失败：${report.__parseError}`)
  const testResults = Array.isArray(report.testResults) ? report.testResults : null
  if (!testResults) fail(`分片 ${index} json 报告结构异常（缺少 testResults）`)
  const executed = testResults.reduce(
    (sum, file) => sum + (Array.isArray(file.assertionResults) ? file.assertionResults.length : 0),
    0,
  )
  if (executed === 0) fail(`分片 ${index} 未执行任何测试，不得放行`)
  const record = writeEvidenceRecord(join(evidenceDir, `shard-${index}.identity.json`), {
    checkId: 'vitest:shard',
    context,
    exitCode: 0,
    durationMs: 0,
    startedAt,
    finishedAt: new Date().toISOString(),
    tool: 'vitest-evidence',
    command: `vitest-evidence --shard --index=${index} --total=${total}`,
    // P1-06：测试类证据必须证明实际执行。json 报告的 assertionResults 即「发现即执行」
    // 的断言集（vitest run 不存在只发现不执行的用例），两者相等。
    scope: {
      shardIndex: index,
      shardTotal: total,
      discoveredTests: executed,
      executedTests: executed,
      testFiles: testResults.length,
    },
  })
  console.log(
    `分片 ${index}/${total} 证据已写入：${executed} 断言 / ${testResults.length} 文件（${record.identity.commitSha.slice(0, 12)}）`,
  )
  process.exit(0)
}

// ---- 合并后校验：分片完整性 + 身份一致性 + 无相互覆盖 ----
if (args.includes('--merged')) {
  const total = 3
  const problems = []
  const shards = []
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
      checkId: 'vitest:shard',
      requireTests: true,
    }
    const result = validateEvidence(record, expected)
    for (const violation of result.violations) problems.push(`分片 ${index}：${violation}`)
    const scope = record.scope ?? {}
    if (scope.shardIndex !== index)
      problems.push(`分片 ${index} 证据的 shardIndex=${scope.shardIndex}（身份冒充：重复分片冒充其他分片）`)
    if (scope.shardTotal !== total) problems.push(`分片 ${index} 证据的 shardTotal=${scope.shardTotal}，期望 ${total}`)
    const evidencePath = join(evidenceJsonDir, `shard-${index}.evidence.json`)
    if (!existsSync(evidencePath)) {
      problems.push(`缺少分片 json 报告：shard-${index}.evidence.json（分片 Job 未双 reporter 输出或上传被覆盖）`)
      continue
    }
    const report = readJson(evidencePath)
    if (report.__parseError) {
      problems.push(`分片 ${index} json 报告解析失败：${report.__parseError}`)
      continue
    }
    shards.push({
      index,
      files: (Array.isArray(report.testResults) ? report.testResults : [])
        .map(file => String(file.name ?? '').replaceAll('\\', '/'))
        .filter(Boolean),
    })
  }
  // 分片没有相互覆盖：同一测试文件出现在两个分片 → 覆盖冲突
  const fileOwner = new Map()
  for (const shard of shards) {
    for (const file of shard.files) {
      if (fileOwner.has(file))
        problems.push(`测试文件 ${file} 同时出现在分片 ${fileOwner.get(file)} 与 ${shard.index}（分片相互覆盖）`)
      else fileOwner.set(file, shard.index)
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`✗ ${problem}`)
    console.error('Vitest 分片完整性校验失败。')
    process.exit(1)
  }
  // 写 vitest:full 合并证据（测试范围与执行数量来自合并后的 vitest-full.json）
  const fullJson = readJson(join(TEST_RESULTS_ROOT, 'ci', 'vitest-full.json'))
  const assertionCount = Array.isArray(fullJson?.testResults)
    ? fullJson.testResults.reduce(
        (sum, file) => sum + (Array.isArray(file.assertionResults) ? file.assertionResults.length : 0),
        0,
      )
    : 0
  if (!Array.isArray(fullJson?.testResults) || assertionCount === 0) {
    fail('vitest-full.json 缺失或未包含任何测试结果，合并失败')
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
      discoveredTests: assertionCount,
      executedTests: assertionCount,
      testFiles: fullJson.testResults.length,
    },
  })
  console.log(
    `Vitest 分片完整性通过：分片 ${shards
      .map(s => s.index)
      .sort()
      .join(',')} / 合并 ${assertionCount} 断言 / ${fullJson.testResults.length} 文件。`,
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
