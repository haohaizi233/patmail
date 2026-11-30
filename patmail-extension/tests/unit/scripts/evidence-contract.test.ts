import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildEvidenceRecord, writeEvidenceRecord } from '../../../scripts/ci/evidence/writer.mjs'
import { validateEvidence, validateEvidenceCollection } from '../../../scripts/ci/evidence/validator.mjs'
import { buildManifest, verifyManifest, writeManifest } from '../../../scripts/ci/evidence/manifest.mjs'
import { collectEvidence, validateCollectedEvidence } from '../../../scripts/ci/evidence/collector.mjs'
import type { EvidenceRecord } from '../../../scripts/ci/evidence/writer.mjs'
import type { EvidenceContext } from '../../../scripts/ci/evidence/context.mjs'
import type { ExpectedIdentity } from '../../../scripts/ci/evidence/validator.mjs'

// 深层字段删除助手：JSON 结构层面模拟「证据被篡改/损坏」，绕开 TS 对必选字段的 delete 限制。
const deletePath = (obj: Record<string, unknown>, path: string[]): void => {
  const [head, ...rest] = path
  if (!head) return
  if (rest.length > 0) deletePath(obj[head] as Record<string, unknown>, rest)
  else delete obj[head]
}

// ---- 夹具：隔离临时目录，不依赖真实仓库 ----
const step = (dir: string, name: string) => {
  mkdirSync(join(dir, 'steps'), { recursive: true })
  return join(dir, 'steps', name)
}

const CONTEXT: EvidenceContext = {
  schemaVersion: 1,
  executionEnvironment: 'github-actions',
  repository: 'haohaizi233/patmail',
  commitSha: 'a'.repeat(40),
  gitRef: 'refs/heads/main',
  workflow: 'CI',
  workflowRef: 'haohaizi233/patmail/.github/workflows/ci.yml@refs/heads/main',
  runId: '1234567890',
  runAttempt: 1,
  jobId: 'python-quality',
  jobInstanceId: 'python-quality',
  runnerOs: 'Linux',
  platform: 'linux-x64',
}
const EXPECTED = {
  environment: 'github-actions',
  repository: CONTEXT.repository,
  commitSha: CONTEXT.commitSha,
  runId: CONTEXT.runId,
  runAttempt: CONTEXT.runAttempt,
  checkId: 'python:lint',
  jobInstanceIds: new Set(['python-quality']),
}
const PASS = {
  exitCode: 0,
  durationMs: 1000,
  startedAt: '2026-11-30T00:00:00.000Z',
  finishedAt: '2026-11-30T00:00:01.000Z',
}

describe('Evidence Contract 故障注入（E01-E17）', () => {
  let workspace: string
  let record: EvidenceRecord
  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'evidence-'))
    record = buildEvidenceRecord({
      checkId: 'python:lint',
      context: CONTEXT,
      ...PASS,
      tool: 'python-quality-check',
    }).record
  })
  afterEach(() => rmSync(workspace, { recursive: true, force: true }))

  const validated = (
    mutate: (t: Record<string, unknown>) => void = () => {},
    expected: ExpectedIdentity = EXPECTED,
  ) => {
    const target = JSON.parse(JSON.stringify(record)) as Record<string, unknown>
    mutate(target)
    return validateEvidence(target as unknown as EvidenceRecord, expected)
  }

  it('E01 全部有效证据 → PASS', () => {
    const result = validated()
    expect(result.ok).toBe(true)
    expect(result.violations).toHaveLength(0)
  })

  it('E02 缺少顶层字段 / identity 键 → FAIL（结构损坏阻断）', () => {
    const mutations: Array<(t: Record<string, unknown>) => void> = [
      t => deletePath(t, ['checkId']),
      t => deletePath(t, ['identity']),
      t => deletePath(t, ['execution']),
      t => deletePath(t, ['identity', 'commitSha']),
      t => deletePath(t, ['execution', 'exitCode']),
    ]
    for (const mutate of mutations) {
      expect(validated(mutate).ok).toBe(false)
    }
  })

  it('E03 损坏 JSON 在 collector 层阻断', () => {
    writeFileSync(step(workspace, 'python-lint.json'), '{ "schemaVersion": 1, "checkId": broken')
    const collection = collectEvidence(workspace)
    expect(collection.entries).toHaveLength(0)
    expect(collection.corrupted).toHaveLength(1)
    expect(validateCollectedEvidence(collection).ok).toBe(false)
  })

  it('E04 未知 Schema 版本 → FAIL', () => {
    expect(
      validated(t => {
        t.schemaVersion = 99
      }).ok,
    ).toBe(false)
    expect(
      validated(t => {
        ;(t as { schemaVersion: unknown }).schemaVersion = '1'
      }).ok,
    ).toBe(false)
  })

  it('E05 错误 Commit SHA → FAIL（旧 Commit 报告）', () => {
    const result = validated(t => {
      ;(t.identity as Record<string, unknown>).commitSha = 'b'.repeat(40)
    })
    expect(result.ok).toBe(false)
    expect(result.violations.join()).toContain('commitSha')
  })

  it('E06 错误 Run ID → FAIL', () => {
    const result = validated(t => {
      ;(t.identity as Record<string, unknown>).runId = '999'
    })
    expect(result.ok).toBe(false)
    expect(result.violations.join()).toContain('runId')
  })

  it('E07 错误 Run Attempt → FAIL（旧 attempt 证据不得静默接收）', () => {
    expect(
      validated(t => {
        ;(t.identity as Record<string, unknown>).runAttempt = 2
      }).ok,
    ).toBe(false)
    // rerun-failed-jobs 显式扩权后才允许旧 attempt
    const widened = validated(
      t => {
        ;(t.identity as Record<string, unknown>).runAttempt = 2
      },
      { ...EXPECTED, allowedAttempts: new Set([1, 2]) },
    )
    expect(widened.ok).toBe(true)
    const retry = validated(() => {}, { ...EXPECTED, runAttempt: 2 })
    expect(retry.ok).toBe(false)
    expect(retry.violations.join()).toContain('Re-run all jobs')
  })

  it('E08 错误 Job 身份（matrix 实例不匹配）→ FAIL', () => {
    const result = validated(t => {
      ;(t.identity as Record<string, unknown>).jobInstanceId = 'other-job'
      t.jobInstanceId = 'other-job'
    })
    expect(result.ok).toBe(false)
    expect(result.violations.join()).toContain('jobInstanceId')
  })

  it('E09 同一检查出现重复成功证据 → FAIL', () => {
    const other = buildEvidenceRecord({
      checkId: 'python:lint',
      context: { ...CONTEXT, jobInstanceId: 'python-windows' },
      ...PASS,
    }).record
    const collection = {
      entries: [
        { record, sourcePath: 'ns-a/steps/python-lint.json' },
        { record: other, sourcePath: 'ns-b/steps/python-lint.json' },
      ],
      corrupted: [],
    }
    expect(validateEvidenceCollection(collection.entries).ok).toBe(false)
    // 非 pass 记录不参与重复判定
    const failRecord = buildEvidenceRecord({
      checkId: 'python:lint',
      context: { ...CONTEXT, jobInstanceId: 'python-windows' },
      exitCode: 1,
      durationMs: 10,
      startedAt: PASS.startedAt,
      finishedAt: PASS.finishedAt,
    }).record
    expect(
      validateEvidenceCollection([
        { record, sourcePath: 'a' },
        { record: failRecord, sourcePath: 'b' },
      ]).ok,
    ).toBe(true)
  })

  it('E10 status=pass + exitCode=1 → FAIL（虚假成功证据）', () => {
    const result = validated(t => {
      const execution = t.execution as Record<string, unknown>
      execution.status = 'pass'
      execution.exitCode = 1
      t.status = 'pass'
      t.exitCode = 1
    })
    expect(result.ok).toBe(false)
    expect(result.violations.join()).toContain('虚假成功')
  })

  it('E11 status=pass + 终止信号 → FAIL（工具崩溃不得解释为成功）', () => {
    const result = validated(t => {
      const execution = t.execution as Record<string, unknown>
      execution.status = 'pass'
      execution.exitCode = 0
      execution.signal = 'SIGKILL'
    })
    expect(result.ok).toBe(false)
  })

  it('E12 Artifact SHA-256 不一致 → FAIL', () => {
    const artifactPath = join(workspace, 'report.txt')
    writeFileSync(artifactPath, 'payload')
    const wrongSha = createHash('sha256').update('tampered').digest('hex')
    const result = validated(t => {
      t.artifacts = [{ path: artifactPath, size: 7, sha256: wrongSha }]
    })
    expect(result.ok).toBe(false)
    expect(result.violations.join()).toContain('SHA-256')
    // 摘要与大小一致时通过
    const goodSha = createHash('sha256').update('payload').digest('hex')
    expect(
      validated(t => {
        t.artifacts = [{ path: artifactPath, size: 7, sha256: goodSha }]
      }).ok,
    ).toBe(true)
  })

  it('E13 必需 Artifact 缺失 → FAIL', () => {
    const result = validated(t => {
      t.artifacts = [{ path: join(workspace, 'missing.bin'), size: 1, sha256: '0'.repeat(64) }]
    })
    expect(result.ok).toBe(false)
    expect(result.violations.join()).toContain('缺失')
  })

  it('E14 旧报告混入（commit+run+attempt 全部过期）→ FAIL', () => {
    const stale = buildEvidenceRecord({
      checkId: 'python:lint',
      context: { ...CONTEXT, commitSha: 'c'.repeat(40), runId: '1', runAttempt: 1 },
      ...PASS,
    }).record
    const result = validateEvidence(stale, EXPECTED)
    expect(result.ok).toBe(false)
  })

  it('E15 合法 Profile 不适用项（fail/blocked 不误判为通过；not_run 不在证据层拦截）', () => {
    // fail 证据本身结构合法（是否阻断由 profile 门禁决定）
    const failed = buildEvidenceRecord({
      checkId: 'python:lint',
      context: CONTEXT,
      exitCode: 1,
      durationMs: 10,
      startedAt: PASS.startedAt,
      finishedAt: PASS.finishedAt,
    }).record
    expect(validateEvidence(failed, EXPECTED).ok).toBe(true)
    // blocked（信号终止）结构合法
    const blocked = buildEvidenceRecord({
      checkId: 'python:lint',
      context: CONTEXT,
      exitCode: null,
      signal: 'SIGTERM',
      durationMs: 10,
      startedAt: PASS.startedAt,
      finishedAt: PASS.finishedAt,
    }).record
    expect(validateEvidence(blocked, EXPECTED).ok).toBe(true)
    expect(blocked.execution.status).toBe('blocked')
  })

  it('E16 Flat 与 Nested 布局冲突（同名报告两份）→ collector 判布局冲突阻断', () => {
    mkdirSync(join(workspace, 'report-python', 'steps'), { recursive: true })
    mkdirSync(join(workspace, 'steps'), { recursive: true })
    const ctxA = { ...CONTEXT, jobInstanceId: 'python-full' }
    const ctxB = { ...CONTEXT, jobInstanceId: 'python-quality' }
    writeEvidenceRecord(join(workspace, 'report-python', 'steps', 'python-lint.json'), {
      checkId: 'python:lint',
      context: ctxA,
      ...PASS,
    })
    writeEvidenceRecord(join(workspace, 'steps', 'python-lint.json'), {
      checkId: 'python:lint',
      context: ctxB,
      ...PASS,
    })
    const collection = collectEvidence(workspace)
    expect(collection.entries).toHaveLength(1)
    const result = validateCollectedEvidence(collection)
    expect(result.ok).toBe(false)
    expect(result.violations.join()).toContain('布局冲突')
  })

  it('E17 本地报告冒充 GitHub Actions 报告 → FAIL', () => {
    const local = buildEvidenceRecord({
      checkId: 'python:lint',
      context: { ...CONTEXT, executionEnvironment: 'local', runId: 'local-run', runAttempt: 0 },
      ...PASS,
    }).record
    const result = validateEvidence(local, EXPECTED)
    expect(result.ok).toBe(false)
    expect(result.violations.join()).toContain('冒充')
  })

  it('E18 vitest 夹具残留工作区不进入证据收集（被中断测试的旧身份证据不污染报告）', () => {
    // 模拟被信号终止的测试留下的 mkdtemp 残留：夹具证据身份完整合法，但来自旧 Commit/旧 Run。
    for (const prefix of ['evidence-', 'cov-gate-', 'ruff-ratchet-', 'lint-gate-']) {
      const staleCtx = { ...CONTEXT, commitSha: 'b'.repeat(40), runId: '9999999999', jobInstanceId: 'python-quality' }
      writeEvidenceRecord(
        step(join(workspace, `${prefix}DEADBEEF`, 'patmail-extension', 'test-results'), 'python-lint.json'),
        { checkId: 'python:lint', context: staleCtx, ...PASS },
      )
    }
    // 同根下的真实平铺证据必须照常收集 —— 跳过仅针对夹具前缀，不做全树放行。
    writeEvidenceRecord(step(workspace, 'python-lint.json'), { checkId: 'python:lint', context: CONTEXT, ...PASS })
    const collection = collectEvidence(workspace)
    expect(collection.entries).toHaveLength(1)
    expect(collection.corrupted).toHaveLength(0)
    expect(collection.entries[0].sourcePath).not.toContain('DEADBEEF')
    expect(validateCollectedEvidence(collection, EXPECTED).ok).toBe(true)
  })

  it('写入端 fail-closed：本地上下文与 CI 断言矛盾在写入端即暴露', () => {
    const localContext: EvidenceContext = {
      ...CONTEXT,
      executionEnvironment: 'local',
      runId: 'local-run',
      runAttempt: 0,
      repository: 'local/patmail',
    }
    const built = buildEvidenceRecord({ checkId: 'python:lint', context: localContext, ...PASS })
    expect(built.record.identity.executionEnvironment).toBe('local')
    expect(built.record.identity.repository).toBe('local/patmail')
  })

  it('耗时与时间戳：负数/非法时间戳被 schema 拒绝', () => {
    expect(
      validated(t => {
        ;(t.execution as Record<string, unknown>).durationMs = -1
      }).ok,
    ).toBe(false)
    expect(
      validated(t => {
        ;(t.execution as Record<string, unknown>).durationMs = Number.NaN
      }).ok,
    ).toBe(false)
    expect(
      validated(t => {
        ;(t.execution as Record<string, unknown>).startedAt = 'not-a-date'
      }).ok,
    ).toBe(false)
    expect(
      validated(t => {
        ;(t.execution as Record<string, unknown>).finishedAt = '2020-01-01T00:00:00.000Z'
      }).ok,
    ).toBe(false)
  })
})

describe('Evidence Manifest（P1-05 Phase 2.2）', () => {
  let dir: string
  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), 'manifest-')), 'payload')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'report.json'), '{"ok":true}')
  })
  afterEach(() => rmSync(join(dir, '..'), { recursive: true, force: true }))

  it('生成与校验：摘要/大小一致 → PASS；Manifest 不含自身', () => {
    const manifest = writeManifest(dir, 'python-full')
    expect(manifest.files.some(f => f.path === 'evidence-manifest.json')).toBe(false)
    expect(verifyManifest(dir, manifest).ok).toBe(true)
  })

  it('篡改内容后摘要不一致 → FAIL', () => {
    const manifest = writeManifest(dir, 'python-full')
    writeFileSync(join(dir, 'report.json'), '{"ok":false}')
    const result = verifyManifest(dir, manifest)
    expect(result.ok).toBe(false)
    expect(result.violations.join()).toContain('摘要')
  })

  it('路径穿越 / 绝对路径 → FAIL', () => {
    const malicious = {
      schemaVersion: 1,
      jobInstanceId: 'x',
      files: [{ path: '../outside.txt', size: 1, sha256: '0'.repeat(64) }],
    }
    expect(verifyManifest(dir, malicious).ok).toBe(false)
    const absolute = {
      schemaVersion: 1,
      jobInstanceId: 'x',
      files: [{ path: '/etc/passwd', size: 1, sha256: '0'.repeat(64) }],
    }
    expect(verifyManifest(dir, absolute).ok).toBe(false)
  })

  it('缺失关键文件 / 重复路径 → FAIL', () => {
    const manifest = buildManifest(dir, 'python-full')
    expect(verifyManifest(dir, manifest, { expectedFiles: ['missing.json'] }).ok).toBe(false)
    const dup = { schemaVersion: 1, jobInstanceId: 'x', files: [...manifest.files, ...manifest.files] }
    expect(verifyManifest(dir, dup).ok).toBe(false)
  })

  it('读取端：manifest 校验通过的工作区可完整收集', () => {
    writeManifest(dir, 'python-full')
    const manifest = JSON.parse(readFileSync(join(dir, 'evidence-manifest.json'), 'utf8')) as Parameters<
      typeof verifyManifest
    >[1]
    expect(verifyManifest(dir, manifest).ok).toBe(true)
  })
})
