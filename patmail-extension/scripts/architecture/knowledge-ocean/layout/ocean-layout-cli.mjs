#!/usr/bin/env node
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalJson } from '../ocean-privacy.mjs'
import { validateKnowledgeOceanSnapshot } from '../ocean-validator.mjs'
import { buildProjection } from './ocean-projection.mjs'
import { computeLayout } from './ocean-layout-core.mjs'
import { compareLayouts } from './ocean-layout-diff.mjs'
import { validateLayoutBundle } from './ocean-layout-check.mjs'
import { publishValidatedLayoutBundle, readLayoutBundle, readSnapshotBundle } from './ocean-layout-io.mjs'
import { runLayoutBenchmarks } from './ocean-layout-bench.mjs'
import { startPreviewServer } from './preview/ocean-preview-server.mjs'

function getFlag(args, name, fallback = undefined) {
  const idx = args.indexOf(name)
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1]
  return fallback
}

function failJson(code, reason) {
  process.stdout.write(`${JSON.stringify({ ok: false, errors: [{ code, reason, safeLocation: 'cli' }] }, null, 2)}\n`)
  process.exitCode = 1
}

function printHelp() {
  process.stdout.write(
    [
      'Knowledge Ocean Phase 14.1 Layout CLI',
      'Usage:',
      '  ocean-layout-cli.mjs layout --in <snapshotDir> --out <layoutDir> [--view business|engineering] [--seed patmail-v1] [--mode canonical|incremental] [--previous <prevLayoutDir>] [--depth <n>] [--limit <n>] [--max-alternatives <n>]',
      '  ocean-layout-cli.mjs check --in <layoutDir> [--snapshot <snapshotDir>]',
      '  ocean-layout-cli.mjs diff --base <layoutDirA> --head <layoutDirB> [--out <diffJsonFile>]',
      '  ocean-layout-cli.mjs bench --in <snapshotDir> --out <benchDir> [--rounds 5]',
      '  ocean-layout-cli.mjs preview --in <layoutDir> [--port 4173] [--host 127.0.0.1]',
      '',
    ].join('\n'),
  )
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    printHelp()
    return
  }
  const cmd = args[0]

  try {
    if (cmd === 'layout') {
      const inDir = getFlag(args, '--in')
      const outDir = getFlag(args, '--out')
      if (!inDir || !outDir) {
        failJson('MISSING_ARGS', '--in and --out are required')
        return
      }
      const view = getFlag(args, '--view', 'business')
      if (view !== 'business' && view !== 'engineering') {
        failJson('INVALID_VIEW', '--view must be business or engineering')
        return
      }
      const seed = getFlag(args, '--seed', 'patmail-v1')
      const mode = getFlag(args, '--mode', 'canonical')
      if (mode !== 'canonical' && mode !== 'incremental') {
        failJson('INVALID_MODE', '--mode must be canonical or incremental')
        return
      }
      const prevDir = getFlag(args, '--previous')
      const depth = Number(getFlag(args, '--depth', '5'))
      const visitLimit = Number(getFlag(args, '--limit', '300'))
      const maxAlternatives = Number(getFlag(args, '--max-alternatives', '4'))

      const snap = readSnapshotBundle(inDir)
      const snapCheck = validateKnowledgeOceanSnapshot(snap)
      if (!snapCheck.ok) {
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: false,
              errors: [
                { code: 'INVALID_SOURCE_SNAPSHOT', reason: 'Source snapshot failed validation', safeLocation: 'inDir' },
                ...snapCheck.errors,
              ],
            },
            null,
            2,
          )}\n`,
        )
        process.exitCode = 1
        return
      }
      let previousLayout
      if (mode === 'incremental' && prevDir) {
        try {
          previousLayout = readLayoutBundle(prevDir)
        } catch {
          previousLayout = undefined
        }
      }
      const proj = buildProjection(snap, { view, depth, visitLimit, maxAlternatives })
      const bundle = computeLayout(proj, {
        view,
        seed,
        mode,
        previousLayoutDigest: previousLayout?.manifest?.layoutDigest ?? null,
      }, previousLayout)

      const pub = publishValidatedLayoutBundle(bundle, outDir, { snapshotDir: inDir, snapshot: snap })
      if (!pub.ok) {
        process.stdout.write(`${JSON.stringify({ ok: false, errors: pub.errors }, null, 2)}\n`)
        process.exitCode = 1
        return
      }
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            outDir: resolve(outDir),
            manifest: bundle.manifest,
          },
          null,
          2,
        )}\n`,
      )
      return
    }

    if (cmd === 'check') {
      const inDir = getFlag(args, '--in')
      if (!inDir) {
        failJson('MISSING_ARGS', '--in is required')
        return
      }
      const snapshotDir = getFlag(args, '--snapshot')
      const bundle = readLayoutBundle(inDir)
      const snapshot = snapshotDir ? readSnapshotBundle(snapshotDir) : undefined
      const result = validateLayoutBundle(bundle, snapshot)
      if (snapshot) {
        const snapCheck = validateKnowledgeOceanSnapshot(snapshot)
        if (!snapCheck.ok) {
          result.ok = false
          result.errors.push(...snapCheck.errors)
        }
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      if (!result.ok) process.exitCode = 1
      return
    }

    if (cmd === 'diff') {
      const baseDir = getFlag(args, '--base')
      const headDir = getFlag(args, '--head')
      if (!baseDir || !headDir) {
        failJson('MISSING_ARGS', '--base and --head are required')
        return
      }
      const diff = compareLayouts(readLayoutBundle(baseDir), readLayoutBundle(headDir))
      const outText = canonicalJson(diff, 2)
      const outFile = getFlag(args, '--out')
      if (outFile) {
        const absOutFile = resolve(outFile)
        mkdirSync(dirname(absOutFile), { recursive: true })
        const tmpPath = `${absOutFile}.tmp.${process.pid}`
        try {
          writeFileSync(tmpPath, outText, 'utf8')
          renameSync(tmpPath, absOutFile)
        } catch (err) {
          rmSync(tmpPath, { force: true })
          throw err
        }
      }
      process.stdout.write(outText)
      return
    }

    if (cmd === 'bench') {
      const inDir = getFlag(args, '--in')
      const outDir = getFlag(args, '--out')
      if (!inDir || !outDir) {
        failJson('MISSING_ARGS', '--in and --out are required')
        return
      }
      const rounds = Math.max(1, Number(getFlag(args, '--rounds', '5')))
      const report = runLayoutBenchmarks({ snapshotDir: inDir, outDir, rounds })
      process.stdout.write(canonicalJson(report, 2))
      return
    }

    if (cmd === 'preview') {
      const inDir = getFlag(args, '--in')
      if (!inDir) {
        failJson('MISSING_ARGS', '--in is required')
        return
      }
      const host = getFlag(args, '--host', '127.0.0.1')
      const port = Number(getFlag(args, '--port', '4173'))
      const srv = await startPreviewServer({ layoutDir: inDir, host, port })
      process.stdout.write(`${JSON.stringify({ ok: true, url: srv.url, host: srv.host, port: srv.port })}\n`)
      const stop = () => {
        void srv.close().then(() => process.exit(0))
      }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
      return
    }

    printHelp()
    process.exitCode = 1
  } catch (err) {
    failJson('CLI_ERROR', err instanceof Error ? err.message : String(err))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main()
}
