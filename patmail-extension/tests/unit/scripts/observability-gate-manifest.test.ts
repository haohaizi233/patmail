import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  verifyPhase121Artifacts,
  verifyR52fArtifacts,
  type ObservabilityGateManifest,
} from '../../../scripts/ci/verify-observability-gate.mjs'

const extRoot = resolve(__dirname, '../../..')
const repoRoot = resolve(extRoot, '..')
const manifestPath = resolve(extRoot, 'ci/observability-gate-manifest.json')
const catalogPath = resolve(repoRoot, 'patmail-telemetry-server/app/catalog/measurement-catalog.json')
const contractsPath = resolve(extRoot, 'scripts/ci/observability-scenario-contracts.json')
const workflowPath = resolve(repoRoot, '.github/workflows/observability-ci.yml')
const mergeScript = resolve(extRoot, 'scripts/ci/merge-observability-evidence.mjs')

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ObservabilityGateManifest
const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as { workflows: Array<{ workflowId: string }> }
const contracts = JSON.parse(readFileSync(contractsPath, 'utf8')) as {
  scenarios: Array<{ scenarioId: string; workflowId: string; requiredLayer?: string }>
}
const SHA = 'a'.repeat(40)

describe('Observability Gate 声明式 Manifest 与防漂移校验', () => {
  let tmp: string
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'obs-gate-manifest-'))
  })
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  it('manifest 引用的非合成 workflowId 均存在于 measurement-catalog.json', () => {
    const catalogIds = new Set(catalog.workflows.map(w => w.workflowId))
    const synthetic = new Set(manifest.syntheticWorkflowIds)
    for (const wfId of manifest.extraRequiredBrowserWorkflows) {
      if (!synthetic.has(wfId)) {
        expect(catalogIds.has(wfId), `extraRequiredBrowserWorkflows 中的 ${wfId} 不在 catalog 中`).toBe(true)
      }
    }
    for (const sc of contracts.scenarios) {
      if (!synthetic.has(sc.workflowId)) {
        expect(catalogIds.has(sc.workflowId), `scenarioContracts 中的 ${sc.workflowId} 不在 catalog 中`).toBe(true)
      }
    }
    expect(contracts.scenarios.length).toBeGreaterThanOrEqual(manifest.minScenarioContractCount)
  })

  it('observability-ci.yml 使用声明式验证器与共享构建产物（无硬编码列表与重复构建）', () => {
    const yml = readFileSync(workflowPath, 'utf8')
    expect(yml).toContain('verify-observability-gate.mjs')
    expect(yml).toContain('--required-scenarios-from-contracts')
    expect(yml).toContain('--required-browser-workflows-from-manifest')
    expect(yml).toContain('build-extension:')
    expect(yml).toContain('observability-extension-dist')
    expect(yml).toContain('observability-web-dist')
    expect(yml).toContain('./.github/actions/setup-playwright-chromium')
    expect(yml).not.toContain('--required-browser-workflows billing,monthlyReport')
    expect(yml).not.toContain('--required-scenarios E2E-ANNUITY-UI')
    expect(yml).not.toContain('const required = [')
  })

  it('verifyR52fArtifacts 通过完整夹具并拒绝缺失/SHA 不匹配/failed', () => {
    for (const rel of manifest.r52f.requiredArtifacts) {
      const full = join(tmp, rel)
      mkdirSync(resolve(full, '..'), { recursive: true })
      writeFileSync(full, JSON.stringify({ gitSha: SHA, passed: true }))
    }
    expect(verifyR52fArtifacts(tmp, SHA, manifest).ok).toBe(true)

    const badPath = join(tmp, manifest.r52f.requiredArtifacts[0])
    writeFileSync(badPath, JSON.stringify({ gitSha: 'b'.repeat(40), passed: true }))
    expect(verifyR52fArtifacts(tmp, SHA, manifest).ok).toBe(false)

    writeFileSync(badPath, JSON.stringify({ gitSha: SHA, passed: false }))
    expect(verifyR52fArtifacts(tmp, SHA, manifest).ok).toBe(false)
  })

  it('verifyPhase121Artifacts 校验 JSON、RBAC、real-api 断言与截图矩阵', () => {
    const base = join(tmp, manifest.phase12_1.artifactsSubdir)
    const shotDir = join(base, 'screenshots')
    mkdirSync(shotDir, { recursive: true })

    for (const name of manifest.phase12_1.requiredArtifacts) {
      const doc: Record<string, unknown> = {
        gitSha: SHA,
        passed: true,
        skipped: 0,
        assertionCount: 2,
        testType: name === 'real-api-e2e.json' ? 'real_api_e2e' : 'browser_e2e_fixture',
        actual:
          name === 'real-api-e2e.json'
            ? { drilldown1To1Passed: true, negativeControlCaughtMismatch: true }
            : name === 'privacy-and-permissions.json'
              ? { enterpriseManagerRunsStatus: 403, deptManagerCrossDeptRuns: 0 }
              : { ok: true },
      }
      writeFileSync(join(base, name), JSON.stringify(doc))
    }

    const payload = Buffer.alloc(manifest.phase12_1.minScreenshotBytes + 10, 1)
    for (const page of manifest.phase12_1.screenshotPages) {
      for (const vp of manifest.phase12_1.screenshotViewports) {
        writeFileSync(join(shotDir, `${page.slug}-${vp}.png`), payload)
      }
    }
    for (const extra of manifest.phase12_1.extraScreenshots) {
      writeFileSync(join(shotDir, `${extra.slug}-${extra.viewport}.png`), payload)
    }

    const okRes = verifyPhase121Artifacts(tmp, SHA, manifest)
    expect(okRes.ok, okRes.errors.join('; ')).toBe(true)
    expect(okRes.checkedArtifacts).toBe(manifest.phase12_1.requiredArtifacts.length)
    expect(okRes.checkedScreenshots).toBe(27)

    // 破坏 RBAC 断言应阻断
    writeFileSync(
      join(base, 'privacy-and-permissions.json'),
      JSON.stringify({
        gitSha: SHA,
        passed: true,
        skipped: 0,
        assertionCount: 2,
        testType: 'real_api_e2e',
        actual: { enterpriseManagerRunsStatus: 200, deptManagerCrossDeptRuns: 0 },
      }),
    )
    expect(verifyPhase121Artifacts(tmp, SHA, manifest).ok).toBe(false)
  })

  it('merge-observability-evidence CLI 支持从 manifest 和 contracts 动态派生必需列表', () => {
    const outFile = join(tmp, 'merged.json')
    const evidenceFile = join(tmp, 'evidence.json')
    writeFileSync(
      evidenceFile,
      JSON.stringify({
        schemaVersion: 3,
        jobName: 'chromium-observability-e2e',
        workflowRunId: 'run-1',
        runAttempt: 1,
        gitSha: SHA,
        results: [
          {
            workflowId: 'billing',
            testId: 'B1',
            layer: 'browser-e2e',
            gitSha: SHA,
            result: 'passed',
            executionMode: 'real-ui',
          },
        ],
      }),
    )

    // 缺少 contracts 中必需的场景时应失败
    const res = spawnSync(
      process.execPath,
      [
        mergeScript,
        '--sha',
        SHA,
        '--run-id',
        'run-1',
        '--required-browser-workflows-from-manifest',
        manifestPath,
        '--required-scenarios-from-contracts',
        '--scenario-contracts',
        contractsPath,
        '--out',
        outFile,
        evidenceFile,
      ],
      { encoding: 'utf8' },
    )
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('monthlyReport')
    expect(res.stderr).toContain('E2E-ANNUITY-UI')

    // contracts 数量低于 minScenarioContractCount 时应拒绝（防删契约降级）
    const shrunkContractsPath = join(tmp, 'shrunk-contracts.json')
    writeFileSync(
      shrunkContractsPath,
      JSON.stringify({
        schemaVersion: 2,
        scenarios: [contracts.scenarios[0]],
      }),
    )
    const shrunkRes = spawnSync(
      process.execPath,
      [
        mergeScript,
        '--sha',
        SHA,
        '--run-id',
        'run-1',
        '--required-browser-workflows-from-manifest',
        manifestPath,
        '--required-scenarios-from-contracts',
        '--scenario-contracts',
        shrunkContractsPath,
        '--out',
        outFile,
        evidenceFile,
      ],
      { encoding: 'utf8' },
    )
    expect(shrunkRes.status).toBe(1)
    expect(shrunkRes.stderr).toContain('minScenarioContractCount')
  })
})
