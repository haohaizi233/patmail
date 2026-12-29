import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

describe('Vitest shard evidence', () => {
  let root: string
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(root, 'scripts/ci/vitest-evidence.mjs'), ...args], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_ACTIONS: 'false' },
    })
  const fileResult = (index: number, statuses = ['passed']) => ({
    name: `tests/unit/${index}.test.ts`,
    assertionResults: statuses.map((status, caseIndex) => ({ fullName: `example ${caseIndex}`, status })),
  })
  const writeReport = (file: string, testResults: ReturnType<typeof fileResult>[]) =>
    writeFileSync(join(root, 'test-results', file), JSON.stringify({ success: true, testResults }))
  const shard = (index: number, file: ReturnType<typeof fileResult>) => {
    writeReport(`vitest-evidence/shard-${index}.evidence.json`, [file])
    return run('--shard', `--index=${index}`, '--total=3')
  }

  beforeEach(() => {
    root = join(mkdtempSync(join(tmpdir(), 'patmail-vitest-evidence-')), 'patmail-extension')
    for (const dir of ['scripts', 'test-results/ci', 'test-results/vitest', 'test-results/vitest-evidence']) {
      mkdirSync(join(root, dir), { recursive: true })
    }
    cpSync('scripts/ci', join(root, 'scripts/ci'), { recursive: true })
    cpSync('scripts/shared', join(root, 'scripts/shared'), { recursive: true })
    for (const index of [1, 2, 3]) writeFileSync(join(root, `test-results/vitest/shard-${index}.json`), '{}')
  })

  afterEach(() => rmSync(join(root, '..'), { recursive: true, force: true }))

  it('rejects a shard consisting solely of skipped and todo tests', () => {
    expect(shard(1, fileResult(1, ['skipped', 'pending', 'todo'])).status).toBe(1)
  })

  it('records discovered and executed tests independently', () => {
    expect(shard(1, fileResult(1, ['passed', 'skipped'])).status).toBe(0)
    const evidence = readFileSync(join(root, 'test-results/vitest-evidence/evidence/shard-1.identity.json'), 'utf8')
    expect(evidence).toContain('"discoveredTests": 2')
    expect(evidence).toContain('"executedTests": 1')
  })

  it('requires the merged report to contain the same files and cases as the shards', () => {
    const files = [fileResult(1), fileResult(2, ['passed', 'skipped']), fileResult(3)]
    for (const [index, file] of files.entries()) expect(shard(index + 1, file).status).toBe(0)
    writeReport('ci/vitest-full.json', files.slice(1))
    expect(run('--merged').status).toBe(1)
    writeReport('ci/vitest-full.json', [files[0], fileResult(2), files[2]])
    expect(run('--merged').status).toBe(1)
    writeReport('ci/vitest-full.json', [...files].reverse())
    expect(run('--merged').status).toBe(0)
  })

  it('supports --allow-prior-attempts for mixed same-run shard attempts in GitHub Actions', () => {
    const files = [fileResult(1), fileResult(2), fileResult(3)]
    const runGh = (args: string[], envOverrides: Record<string, string>) =>
      spawnSync(process.execPath, [join(root, 'scripts/ci/vitest-evidence.mjs'), ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_ACTIONS: 'true',
          GITHUB_REPOSITORY: 'haohaizi233/patmail',
          GITHUB_REF: 'refs/heads/main',
          GITHUB_WORKFLOW: 'E2E Full',
          GITHUB_RUN_ID: '123456',
          ...envOverrides,
        },
      })

    for (const [idx, file] of files.entries()) {
      const shardIndex = idx + 1
      writeReport(`vitest-evidence/shard-${shardIndex}.evidence.json`, [file])
      const attempt = shardIndex === 2 ? '2' : '1'
      const res = runGh(['--shard', `--index=${shardIndex}`, '--total=3'], {
        GITHUB_RUN_ATTEMPT: attempt,
        EVIDENCE_JOB_INSTANCE: `vitest-shard-${shardIndex}-of-3`,
      })
      expect(res.status, res.stderr).toBe(0)
    }
    writeReport('ci/vitest-full.json', files)
    expect(runGh(['--merged'], { GITHUB_RUN_ATTEMPT: '2' }).status).toBe(1)
    const ok = runGh(['--merged', '--allow-prior-attempts'], { GITHUB_RUN_ATTEMPT: '2' })
    expect(ok.status, ok.stderr).toBe(0)
    const merged = JSON.parse(readFileSync(join(root, 'test-results/ci/steps/vitest-full.json'), 'utf8')) as {
      scope: { shardAttempts: Record<string, number> }
    }
    expect(merged.scope.shardAttempts).toEqual({ '1': 1, '2': 2, '3': 1 })
  })
})
