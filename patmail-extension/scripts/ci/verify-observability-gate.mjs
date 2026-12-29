#!/usr/bin/env node
/**
 * 声明式 Observability Gate 产物校验器（SSOT：ci/observability-gate-manifest.json）。
 *
 * 替代 observability-ci.yml 中内联的两段 node -e 硬编码脚本，统一校验：
 *   1. R5.2F 证据 JSON 列表（存在、gitSha 匹配、passed === true）；
 *   2. Phase 12.1 看板证据 JSON 列表（存在、gitSha 匹配、passed === true、skipped === 0、
 *      assertionCount > 0、testType 非空、actual 为对象）+ real-api-e2e 与 RBAC 关键断言；
 *   3. Phase 12.1 截图矩阵（screenshotPages × screenshotViewports + extraScreenshots，大小 >= minScreenshotBytes）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

function getArgValue(args, flag) {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

function readJsonStrict(filePath, errors, label) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    errors.push(`Invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

export function verifyR52fArtifacts(artifactsDir, expectedSha, manifest) {
  const errors = []
  const required = manifest?.r52f?.requiredArtifacts ?? []
  if (!Array.isArray(required) || required.length === 0) {
    return { ok: false, checked: 0, errors: ['manifest.r52f.requiredArtifacts is missing or empty'] }
  }
  let checked = 0
  for (const relPath of required) {
    const full = join(artifactsDir, relPath)
    if (!existsSync(full)) {
      errors.push(`Missing R5.2F artifact: ${full}`)
      continue
    }
    const doc = readJsonStrict(full, errors, relPath)
    if (!doc) continue
    if (doc.gitSha !== expectedSha) {
      errors.push(`SHA mismatch in ${relPath}: got=${String(doc.gitSha)} expected=${expectedSha}`)
    }
    if (doc.passed !== true) {
      errors.push(`Artifact did not pass: ${relPath}`)
    }
    checked += 1
  }
  return { ok: errors.length === 0, checked, errors }
}

export function verifyPhase121Artifacts(artifactsDir, expectedSha, manifest) {
  const errors = []
  const cfg = manifest?.phase12_1
  if (!cfg || !Array.isArray(cfg.requiredArtifacts) || cfg.requiredArtifacts.length === 0) {
    return {
      ok: false,
      checkedArtifacts: 0,
      checkedScreenshots: 0,
      errors: ['manifest.phase12_1.requiredArtifacts is missing or empty'],
    }
  }
  const baseDir = join(artifactsDir, cfg.artifactsSubdir || 'e2e/phase12-1')
  const minBytes = Number(cfg.minScreenshotBytes ?? 5000)
  let checkedArtifacts = 0

  for (const name of cfg.requiredArtifacts) {
    const full = join(baseDir, name)
    if (!existsSync(full)) {
      errors.push(`Missing Phase 12.1 artifact: ${full}`)
      continue
    }
    const doc = readJsonStrict(full, errors, name)
    if (!doc) continue
    if (doc.gitSha !== expectedSha) {
      errors.push(`SHA mismatch in ${name}: got=${String(doc.gitSha)} expected=${expectedSha}`)
    }
    if (doc.passed !== true) {
      errors.push(`Artifact did not pass: ${name}`)
    }
    if (doc.skipped !== 0) {
      errors.push(`Artifact has skipped checks in ${name}: ${String(doc.skipped)}`)
    }
    if (typeof doc.assertionCount !== 'number' || doc.assertionCount <= 0) {
      errors.push(`Artifact missing positive assertionCount in ${name}`)
    }
    if (!doc.testType || !doc.actual || typeof doc.actual !== 'object' || Array.isArray(doc.actual)) {
      errors.push(`Artifact missing testType or actual object in ${name}`)
    }
    if (name === 'real-api-e2e.json') {
      if (doc.testType !== 'real_api_e2e') {
        errors.push('real-api-e2e must have testType real_api_e2e')
      }
      if (doc.actual?.drilldown1To1Passed !== true) {
        errors.push('real-api-e2e missing drilldown1To1Passed')
      }
      if (doc.actual?.negativeControlCaughtMismatch !== true) {
        errors.push('real-api-e2e negative control did not catch mismatch')
      }
    }
    if (name === 'privacy-and-permissions.json') {
      if (doc.actual?.enterpriseManagerRunsStatus !== 403) {
        errors.push('RBAC check failed: enterprise_manager runs != 403')
      }
      if (doc.actual?.deptManagerCrossDeptRuns !== 0) {
        errors.push('RBAC check failed: cross-dept runs != 0')
      }
    }
    checkedArtifacts += 1
  }

  let checkedScreenshots = 0
  const pages = Array.isArray(cfg.screenshotPages) ? cfg.screenshotPages : []
  const viewports = Array.isArray(cfg.screenshotViewports) ? cfg.screenshotViewports : []
  const expectedShots = []
  for (const page of pages) {
    for (const vp of viewports) {
      expectedShots.push(`${page.slug}-${vp}.png`)
    }
  }
  for (const extra of cfg.extraScreenshots ?? []) {
    expectedShots.push(`${extra.slug}-${extra.viewport}.png`)
  }
  for (const filename of expectedShots) {
    const sf = join(baseDir, 'screenshots', filename)
    if (!existsSync(sf) || statSync(sf).size < minBytes) {
      errors.push(`Missing or empty screenshot: ${sf}`)
    } else {
      checkedScreenshots += 1
    }
  }

  return { ok: errors.length === 0, checkedArtifacts, checkedScreenshots, errors }
}

export function verifyObservabilityGate({ artifactsDir, expectedSha, manifest }) {
  const r52f = verifyR52fArtifacts(artifactsDir, expectedSha, manifest)
  const phase121 = verifyPhase121Artifacts(artifactsDir, expectedSha, manifest)
  const errors = [...r52f.errors, ...phase121.errors]
  return { ok: errors.length === 0, r52f, phase121, errors }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const manifestPath = resolve(
    getArgValue(args, '--manifest') || 'patmail-extension/ci/observability-gate-manifest.json',
  )
  const artifactsDir = resolve(getArgValue(args, '--artifacts-dir') || 'ci-artifacts')
  const expectedSha = (getArgValue(args, '--sha') || process.env.EXPECTED_SHA || process.env.GITHUB_SHA || '').trim()

  if (!expectedSha) {
    console.error('Observability gate verifier FAILED: missing --sha / EXPECTED_SHA / GITHUB_SHA')
    process.exit(2)
  }
  if (!existsSync(manifestPath)) {
    console.error(`Observability gate verifier FAILED: missing manifest ${manifestPath}`)
    process.exit(2)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const result = verifyObservabilityGate({ artifactsDir, expectedSha, manifest })
  if (!result.ok) {
    console.error('Observability gate verifier FAILED:\n- ' + result.errors.join('\n- '))
    process.exit(1)
  }
  console.log(
    `All ${result.r52f.checked} R5.2F artifacts, ${result.phase121.checkedArtifacts} Phase 12.1 artifacts, and ${result.phase121.checkedScreenshots} screenshots verified for SHA ${expectedSha.slice(0, 8)}`,
  )
}
