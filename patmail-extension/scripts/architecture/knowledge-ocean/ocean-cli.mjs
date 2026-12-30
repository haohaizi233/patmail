#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXTENSION_ROOT, REPO_ROOT } from '../../shared/paths.mjs'
import { buildKnowledgeOceanSnapshot, writeKnowledgeOceanSnapshot } from './ocean-graph-builder.mjs'
import { validateKnowledgeOceanSnapshot } from './ocean-validator.mjs'
import { createOceanSelectors } from './ocean-selectors.mjs'
import { diffKnowledgeOceanSnapshots } from './ocean-diff.mjs'
import { renderInventoryCsv, renderMarkdownReport } from './ocean-report.mjs'
import { scanTextForSensitivePatterns } from './ocean-privacy.mjs'

const DEFAULT_OUT_DIR = join(REPO_ROOT, 'artifacts', 'knowledge-ocean')

export function resolveWorkflowQueryId(graph, query) {
  const trimmed = String(query ?? '').trim()
  if (!trimmed) return { ok: false, code: 'EMPTY_QUERY', candidates: [] }
  const exactId = trimmed.startsWith('workflow:') ? trimmed : `workflow:${trimmed}`
  const workflows = graph.nodes.filter(n => n.kind === 'workflow')
  const exact = workflows.find(w => w.id === exactId)
  if (exact) return { ok: true, id: exact.id }

  const migrationMatches = []
  for (const wf of workflows) {
    for (const mig of Array.isArray(wf.legacyMigrations) ? wf.legacyMigrations : []) {
      if (mig && mig.legacyWorkflowId === trimmed) {
        migrationMatches.push({
          id: wf.id,
          legacyWorkflowId: mig.legacyWorkflowId,
          canonicalMetricId: mig.canonicalMetricId,
          unit: mig.unit,
        })
      }
    }
  }
  if (migrationMatches.length === 1) {
    const hit = migrationMatches[0]
    return {
      ok: true,
      id: hit.id,
      matchKind: 'legacyMigration',
      legacyWorkflowId: hit.legacyWorkflowId,
      canonicalMetricId: hit.canonicalMetricId,
      unit: hit.unit,
    }
  }
  if (migrationMatches.length > 1) {
    return {
      ok: false,
      code: 'AMBIGUOUS_QUERY',
      candidates: [...new Set(migrationMatches.map(m => m.id))].sort(),
    }
  }

  const aliasMatches = workflows.filter(w => Array.isArray(w.aliases) && w.aliases.includes(trimmed))
  if (aliasMatches.length === 1) return { ok: true, id: aliasMatches[0].id }
  if (aliasMatches.length > 1) {
    return { ok: false, code: 'AMBIGUOUS_QUERY', candidates: aliasMatches.map(m => m.id).sort() }
  }

  const labelMatches = workflows.filter(w => w.label === trimmed)
  if (labelMatches.length === 1) return { ok: true, id: labelMatches[0].id }
  if (labelMatches.length > 1) {
    return { ok: false, code: 'AMBIGUOUS_QUERY', candidates: labelMatches.map(m => m.id).sort() }
  }

  return { ok: false, code: 'NOT_FOUND', candidates: [] }
}

export function resolveAssetQueryId(graph, query) {
  const trimmed = String(query ?? '').trim()
  if (!trimmed) return { ok: false, code: 'EMPTY_QUERY', candidates: [] }
  const nodes = graph.nodes ?? []
  const exact = nodes.find(n => n.id === trimmed)
  if (exact) return { ok: true, id: exact.id }

  const prefixes = [
    'external:',
    'workflow:',
    'capability:',
    'module:',
    'entry:',
    'parser:',
    'rule:',
    'symbol:',
    'bridge:',
    'http:',
  ]
  const prefixedMatches = []
  const seen = new Set()
  for (const prefix of prefixes) {
    const candidate = `${prefix}${trimmed}`
    const match = nodes.find(n => n.id === candidate)
    if (match && !seen.has(match.id)) {
      seen.add(match.id)
      prefixedMatches.push(match.id)
    }
  }
  if (prefixedMatches.length === 1) return { ok: true, id: prefixedMatches[0] }
  if (prefixedMatches.length > 1) {
    return { ok: false, code: 'AMBIGUOUS_QUERY', candidates: prefixedMatches.sort() }
  }

  const suffixMatches = nodes.filter(n => n.id.endsWith(`/${trimmed}`) || n.id.endsWith(`#${trimmed}`) || n.id.endsWith(`:${trimmed}`))
  if (suffixMatches.length === 1) return { ok: true, id: suffixMatches[0].id }
  if (suffixMatches.length > 1) {
    return { ok: false, code: 'AMBIGUOUS_QUERY', candidates: suffixMatches.map(m => m.id).sort() }
  }

  return { ok: false, code: 'NOT_FOUND', candidates: [] }
}

function readSnapshotFromDir(dir) {
  const abs = resolve(dir)
  return {
    manifest: JSON.parse(readFileSync(join(abs, 'manifest.json'), 'utf8')),
    graph: JSON.parse(readFileSync(join(abs, 'graph.json'), 'utf8')),
    evidence: JSON.parse(readFileSync(join(abs, 'evidence.json'), 'utf8')),
    diagnostics: JSON.parse(readFileSync(join(abs, 'diagnostics.json'), 'utf8')),
    reconciliation: existsSync(join(abs, 'reconciliation.json'))
      ? JSON.parse(readFileSync(join(abs, 'reconciliation.json'), 'utf8'))
      : {},
  }
}

function getFlag(args, name, fallback) {
  const idx = args.indexOf(name)
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1]
  return fallback
}

function printHelp() {
  process.stdout.write(
    [
      'Knowledge Ocean Phase 14.0 CLI',
      'Usage:',
      '  ocean-cli.mjs scan [--out <dir>] [--json]',
      '  ocean-cli.mjs check [--in <dir>] [--repo-root <dir>] [--json]',
      '  ocean-cli.mjs query workflow <idOrAlias> [--depth <n>] [--view business|engineering] [--in <dir>] [--json]',
      '  ocean-cli.mjs query impact <assetId> [--include-types] [--in <dir>] [--json]',
      '  ocean-cli.mjs query path <fromId> <toId> [--max-depth <n>] [--max-paths <n>] [--in <dir>] [--json]',
      '  ocean-cli.mjs diff --base <dir> --head <dir> [--json]',
      '',
    ].join('\n'),
  )
}

export function publishValidatedSnapshot(snapshot, outDir, options = {}) {
  const validation = validateKnowledgeOceanSnapshot(snapshot, options)
  const errors = [...validation.errors]
  const csvText = renderInventoryCsv(snapshot)
  const mdText = renderMarkdownReport(snapshot)
  const renderedHits = scanTextForSensitivePatterns(`${csvText}\n${mdText}`, options.extraSentinels ?? [])
  for (const hit of renderedHits) {
    errors.push({
      code: 'SENSITIVE_CONTENT_DETECTED',
      reason: `Detected sensitive pattern in rendered report: ${hit.code}`,
      safeLocation: 'rendered-output',
    })
  }
  if (errors.length > 0) {
    return { ok: false, errors }
  }
  writeKnowledgeOceanSnapshot(snapshot, outDir)
  return { ok: true, errors: [] }
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    printHelp()
    return
  }
  const cmd = args[0]
  const asJson = args.includes('--json')

  if (cmd === 'scan') {
    const outDir = resolve(getFlag(args, '--out', DEFAULT_OUT_DIR))
    const snapshot = await buildKnowledgeOceanSnapshot({ repoRoot: REPO_ROOT, extensionRoot: EXTENSION_ROOT })
    const publish = publishValidatedSnapshot(snapshot, outDir, { repoRoot: REPO_ROOT })
    if (!publish.ok) {
      process.stderr.write(`Validation failed with ${publish.errors.length} error(s); snapshot was not published.\n`)
      process.stdout.write(`${JSON.stringify({ ok: false, errors: publish.errors }, null, 2)}\n`)
      process.exitCode = 1
      return
    }
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ ok: true, outDir, manifest: snapshot.manifest }, null, 2)}\n`)
    } else {
      process.stderr.write(`[ocean:scan] wrote snapshot to ${outDir} (${snapshot.runReport.durationMs}ms)\n`)
      process.stdout.write(
        `${JSON.stringify(
          {
            schemaVersion: snapshot.manifest.schemaVersion,
            contentDigest: snapshot.manifest.contentDigest,
            counts: snapshot.manifest.counts,
            coverage: snapshot.manifest.coverage,
          },
          null,
          2,
        )}\n`,
      )
    }
    return
  }

  if (cmd === 'check') {
    const inDir = resolve(getFlag(args, '--in', DEFAULT_OUT_DIR))
    if (!existsSync(join(inDir, 'manifest.json'))) {
      process.stderr.write(`[ocean:check] missing snapshot in ${inDir}; run ocean:scan first\n`)
      process.exitCode = 1
      return
    }
    const snapshot = readSnapshotFromDir(inDir)
    const repoRootFlag = getFlag(args, '--repo-root', '')
    const validation = validateKnowledgeOceanSnapshot(
      snapshot,
      repoRootFlag ? { repoRoot: resolve(repoRootFlag) } : undefined,
    )
    process.stdout.write(`${JSON.stringify(validation, null, 2)}\n`)
    if (!validation.ok) process.exitCode = 1
    return
  }

  if (cmd === 'query') {
    const sub = args[1]
    const inDir = resolve(getFlag(args, '--in', DEFAULT_OUT_DIR))
    const snapshot = existsSync(join(inDir, 'manifest.json'))
      ? readSnapshotFromDir(inDir)
      : await buildKnowledgeOceanSnapshot({ repoRoot: REPO_ROOT, extensionRoot: EXTENSION_ROOT })
    const selectors = createOceanSelectors(snapshot.graph, snapshot.evidence)

    if (sub === 'workflow') {
      const raw = args[2]
      const depth = Number(getFlag(args, '--depth', '4'))
      const view = getFlag(args, '--view', 'engineering') === 'business' ? 'business' : 'engineering'
      const resolved = resolveWorkflowQueryId(snapshot.graph, raw)
      if (!resolved.ok) {
        process.stderr.write(`[ocean:query] ${resolved.code}: ${raw}\n`)
        process.stdout.write(`${JSON.stringify(resolved, null, 2)}\n`)
        process.exitCode = 2
        return
      }
      const focus = selectors.getWorkflowFocus(resolved.id, { depth, view, limit: 300 })
      const payload =
        resolved.matchKind === 'legacyMigration'
          ? {
              ...focus,
              resolvedMigration: {
                legacyWorkflowId: resolved.legacyWorkflowId,
                canonicalWorkflowId: resolved.id.replace(/^workflow:/, ''),
                canonicalMetricId: resolved.canonicalMetricId,
                unit: resolved.unit,
              },
            }
          : focus
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      return
    }

    if (sub === 'impact') {
      const asset = args[2]
      const includeTypeOnly = args.includes('--include-types')
      const resolved = resolveAssetQueryId(snapshot.graph, asset)
      if (!resolved.ok) {
        process.stderr.write(`[ocean:query] ${resolved.code}: ${asset}\n`)
        process.stdout.write(`${JSON.stringify(resolved, null, 2)}\n`)
        process.exitCode = 2
        return
      }
      const res = selectors.getImpact(resolved.id, { includeTypeOnly })
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
      return
    }

    if (sub === 'path') {
      const fromRaw = args[2]
      const toRaw = args[3]
      const maxDepth = Number(getFlag(args, '--max-depth', '6'))
      const maxPaths = Number(getFlag(args, '--max-paths', '5'))
      const fromResolved = resolveAssetQueryId(snapshot.graph, fromRaw)
      if (!fromResolved.ok) {
        process.stderr.write(`[ocean:query] ${fromResolved.code}: ${fromRaw}\n`)
        process.stdout.write(`${JSON.stringify(fromResolved, null, 2)}\n`)
        process.exitCode = 2
        return
      }
      const toResolved = resolveAssetQueryId(snapshot.graph, toRaw)
      if (!toResolved.ok) {
        process.stderr.write(`[ocean:query] ${toResolved.code}: ${toRaw}\n`)
        process.stdout.write(`${JSON.stringify(toResolved, null, 2)}\n`)
        process.exitCode = 2
        return
      }
      const res = selectors.explainPath(fromResolved.id, toResolved.id, { maxDepth, maxPaths })
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
      return
    }

    printHelp()
    process.exitCode = 1
    return
  }

  if (cmd === 'diff') {
    const baseDir = getFlag(args, '--base', '')
    const headDir = getFlag(args, '--head', '')
    if (!baseDir || !headDir) {
      process.stderr.write('[ocean:diff] --base and --head are required\n')
      process.exitCode = 1
      return
    }
    const diff = diffKnowledgeOceanSnapshots(readSnapshotFromDir(baseDir), readSnapshotFromDir(headDir))
    process.stdout.write(`${JSON.stringify(diff, null, 2)}\n`)
    return
  }

  printHelp()
  process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main()
}
