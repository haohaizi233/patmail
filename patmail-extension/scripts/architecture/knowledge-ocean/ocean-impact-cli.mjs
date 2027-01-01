#!/usr/bin/env node
// Standalone CLI for Phase 14.4-A asset impact analysis, dual-snapshot comparison, and verification.
// Exit codes: 0 = ok, 2 = argument/input/ref error, 3 = verify failure, 4 = strict-complete coverage miss.

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { REPO_ROOT } from '../../shared/paths.mjs'
import { assertAllowedPath, extractGitFileChanges, loadValidatedChangesManifest } from './ocean-impact-changes.mjs'
import {
  analyzeSingleAssetImpact,
  compareImpactBetweenSnapshots,
  hasPartialOrUnavailableCoverage,
  verifyImpactReportIntegrity,
  writeImpactArtifacts,
} from './ocean-impact.mjs'

function getFlag(args, name, fallback = '') {
  const idx = args.indexOf(name)
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1]
  return fallback
}

function readSnapshotDir(dir, allowedRoots) {
  const safeDir = assertAllowedPath(dir, allowedRoots)
  const manifestPath = join(safeDir, 'manifest.json')
  const graphPath = join(safeDir, 'graph.json')
  const evPath = join(safeDir, 'evidence.json')
  const diagPath = join(safeDir, 'diagnostics.json')
  if (!existsSync(manifestPath) || !existsSync(graphPath) || !existsSync(evPath)) {
    const err = new Error(`MISSING_SNAPSHOT_FILES: expected manifest.json, graph.json, evidence.json in ${dir}`)
    err.code = 'MISSING_SNAPSHOT_FILES'
    throw err
  }
  return {
    manifest: JSON.parse(readFileSync(manifestPath, 'utf8')),
    graph: JSON.parse(readFileSync(graphPath, 'utf8')),
    evidence: JSON.parse(readFileSync(evPath, 'utf8')),
    diagnostics: existsSync(diagPath) ? JSON.parse(readFileSync(diagPath, 'utf8')) : [],
  }
}

function printHelp() {
  process.stdout.write(
    [
      'Knowledge Ocean Phase 14.4 Impact Analysis CLI',
      'Usage:',
      '  ocean-impact-cli.mjs asset <assetId> --in <snapshotDir> [--include-types] [--max-depth <n>] [--strict-complete] [--json]',
      '  ocean-impact-cli.mjs compare --head <headDir> [--base <baseDir>] [--base-ref <ref>] [--head-ref <ref>] [--changes <file>] [--no-git] [--out <outDir>] [--strict-complete] [--json]',
      '  ocean-impact-cli.mjs verify --in <reportOrDir> [--base <baseDir>] [--head <headDir>] [--json]',
      '',
      'Exit codes: 0=ok, 2=input/arg error, 3=verify failed, 4=partial/unavailable under --strict-complete',
      '',
    ].join('\n'),
  )
}

function main() {
  const args = process.argv.slice(2)
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    printHelp()
    return
  }

  const cmd = args[0]
  const asJson = args.includes('--json')
  const strictComplete = args.includes('--strict-complete')
  const includeTypeOnly = args.includes('--include-types')
  const allowedRoots = [REPO_ROOT, os.tmpdir()]

  try {
    if (cmd === 'asset') {
      const assetId = args[1]
      const inDir = getFlag(args, '--in')
      if (!assetId || !inDir) {
        process.stderr.write('[ocean:impact asset] <assetId> and --in <dir> are required\n')
        process.exitCode = 2
        return
      }
      const maxDepthRaw = getFlag(args, '--max-depth', '')
      const maxVisitedRaw = getFlag(args, '--max-visited', '')
      const maxEdgesRaw = getFlag(args, '--max-edges', '')
      const snapshot = readSnapshotDir(inDir, allowedRoots)
      const report = analyzeSingleAssetImpact(snapshot, assetId, {
        includeTypeOnly,
        ...(maxDepthRaw ? { maxDepth: Number(maxDepthRaw) } : {}),
        ...(maxVisitedRaw ? { maxVisitedNodes: Number(maxVisitedRaw) } : {}),
        ...(maxEdgesRaw ? { maxInspectedEdges: Number(maxEdgesRaw) } : {}),
      })
      if (asJson) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
      } else {
        const s = report.scope
        process.stdout.write(
          `[ocean:impact asset] ${s.targetId} status=${s.targetStatus} coverage=${s.coverage} direct=${s.directReferrerCount} credible=${s.allCredibleWorkflowIds.length} unverified=${s.unverifiedWorkflowIds.length}\n`,
        )
      }
      if (strictComplete && hasPartialOrUnavailableCoverage(report)) {
        process.exitCode = 4
      }
      return
    }

    if (cmd === 'compare') {
      const headDir = getFlag(args, '--head')
      const baseDir = getFlag(args, '--base')
      const baseRef = getFlag(args, '--base-ref')
      const headRef = getFlag(args, '--head-ref')
      const changesFile = getFlag(args, '--changes')
      const noGit = args.includes('--no-git')
      const outDir = getFlag(args, '--out')
      if (!headDir) {
        process.stderr.write('[ocean:impact compare] --head <dir> is required\n')
        process.exitCode = 2
        return
      }
      const headSnapshot = readSnapshotDir(headDir, allowedRoots)
      const baseSnapshot = baseDir ? readSnapshotDir(baseDir, allowedRoots) : null

      let fileChanges = []
      let fileAnalysisMode = 'graph_only'
      let baseSha = null
      let headSha = null

      if (changesFile) {
        const loaded = loadValidatedChangesManifest(changesFile, allowedRoots)
        fileChanges = loaded.fileChanges
        fileAnalysisMode = loaded.mode
      } else if (!noGit && baseRef && headRef) {
        const gitRes = extractGitFileChanges({ repoRoot: REPO_ROOT, baseRef, headRef })
        baseSha = gitRes.baseSha
        headSha = gitRes.headSha
        fileChanges = gitRes.fileChanges
        fileAnalysisMode = 'git'
      }

      const maxDepthRaw = getFlag(args, '--max-depth', '')
      const maxVisitedRaw = getFlag(args, '--max-visited', '')
      const maxEdgesRaw = getFlag(args, '--max-edges', '')
      const report = compareImpactBetweenSnapshots(baseSnapshot, headSnapshot, {
        includeTypeOnly,
        baseRef: baseRef || null,
        headRef: headRef || null,
        baseSha,
        headSha,
        requireRefMatch: !args.includes('--allow-ref-mismatch'),
        fileChanges,
        fileAnalysisMode,
        repoRoot: REPO_ROOT,
        ...(maxDepthRaw ? { maxDepth: Number(maxDepthRaw) } : {}),
        ...(maxVisitedRaw ? { maxVisitedNodes: Number(maxVisitedRaw) } : {}),
        ...(maxEdgesRaw ? { maxInspectedEdges: Number(maxEdgesRaw) } : {}),
      })

      const selfCheck = verifyImpactReportIntegrity(report, { baseSnapshot, headSnapshot })
      if (!selfCheck.ok) {
        process.stderr.write(
          `[ocean:impact compare] internal consistency check failed: ${JSON.stringify(selfCheck.errors.slice(0, 5))}\n`,
        )
        process.exitCode = 3
        return
      }

      if (outDir) {
        const safeOut = assertAllowedPath(outDir, allowedRoots)
        writeImpactArtifacts(report, safeOut, { mode: 'compare', fileAnalysisMode })
      }
      if (asJson || !outDir) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
      } else {
        process.stdout.write(
          `[ocean:impact compare] files=${report.fileSummary.totalChangedFiles} seeds=${report.seeds.length} workflows=${report.byWorkflow.length} digest=${report.reportDigest.slice(0, 12)}\n`,
        )
      }
      if (strictComplete && hasPartialOrUnavailableCoverage(report)) {
        process.exitCode = 4
      }
      return
    }

    if (cmd === 'verify') {
      const inPath = getFlag(args, '--in')
      if (!inPath) {
        process.stderr.write('[ocean:impact verify] --in <reportOrDir> is required\n')
        process.exitCode = 2
        return
      }
      const safeIn = assertAllowedPath(inPath, allowedRoots)
      const reportFile = safeIn.endsWith('.json') ? safeIn : join(safeIn, 'impact-report.json')
      if (!existsSync(reportFile)) {
        process.stderr.write(`[ocean:impact verify] missing report file: ${inPath}\n`)
        process.exitCode = 2
        return
      }
      const report = JSON.parse(readFileSync(reportFile, 'utf8'))
      const baseDir = getFlag(args, '--base')
      const headDir = getFlag(args, '--head')
      const baseSnapshot = baseDir ? readSnapshotDir(baseDir, allowedRoots) : null
      const headSnapshot = headDir ? readSnapshotDir(headDir, allowedRoots) : null
      const res = verifyImpactReportIntegrity(report, { baseSnapshot, headSnapshot })
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
      if (!res.ok) process.exitCode = 3
      return
    }

    printHelp()
    process.exitCode = 2
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[ocean:impact] ${msg}\n`)
    process.exitCode = 2
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
