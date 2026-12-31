// Node-only atomic IO helpers for Knowledge Ocean Phase 14.1 layout artifacts.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, isAbsolute } from 'node:path'
import { canonicalJson, scanTextForSensitivePatterns } from '../ocean-privacy.mjs'
import { validateLayoutBundle } from './ocean-layout-check.mjs'

export function isOverlappingDir(dirA, dirB) {
  const a = resolve(dirA)
  const b = resolve(dirB)
  if (a === b) return true
  const relAB = relative(a, b)
  const relBA = relative(b, a)
  return (!relAB.startsWith('..') && !isAbsolute(relAB)) || (!relBA.startsWith('..') && !isAbsolute(relBA))
}

export function readSnapshotBundle(snapshotDir) {
  const abs = resolve(snapshotDir)
  for (const required of ['manifest.json', 'graph.json', 'evidence.json']) {
    if (!existsSync(join(abs, required))) {
      throw new Error(`Missing required snapshot file: ${required} in ${abs}`)
    }
  }
  return {
    manifest: JSON.parse(readFileSync(join(abs, 'manifest.json'), 'utf8')),
    graph: JSON.parse(readFileSync(join(abs, 'graph.json'), 'utf8')),
    evidence: JSON.parse(readFileSync(join(abs, 'evidence.json'), 'utf8')),
    diagnostics: existsSync(join(abs, 'diagnostics.json'))
      ? JSON.parse(readFileSync(join(abs, 'diagnostics.json'), 'utf8'))
      : [],
  }
}

export function readLayoutBundle(layoutDir) {
  const abs = resolve(layoutDir)
  for (const required of ['layout-manifest.json', 'projection.json', 'layout.json']) {
    if (!existsSync(join(abs, required))) {
      throw new Error(`Missing required layout file: ${required} in ${abs}`)
    }
  }
  return {
    manifest: JSON.parse(readFileSync(join(abs, 'layout-manifest.json'), 'utf8')),
    projection: JSON.parse(readFileSync(join(abs, 'projection.json'), 'utf8')),
    layout: JSON.parse(readFileSync(join(abs, 'layout.json'), 'utf8')),
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function renderStaticSummaryHtml(bundle) {
  const rows = bundle.projection.workflowSummaries
    .map(
      w =>
        `<tr><td>${escapeHtml(w.workflowId)}</td><td>${escapeHtml(w.title)}</td><td>${escapeHtml(w.categoryId)}</td><td>${w.visibleTargetCount}</td><td>${w.validPathTargets}</td><td>${w.conditionalPathCount}</td><td>${w.visitLimitTruncated ? '截断' : '未截断'}</td></tr>`,
    )
    .join('\n')
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>PatMail 知识海洋 · 静态离线摘要</title>
<style>body{font-family:system-ui,sans-serif;background:#0d1424;color:#e8eefc;padding:24px;}table{border-collapse:collapse;width:100%;font-size:13px;}th,td{border:1px solid #283a61;padding:6px 10px;text-align:left;}th{background:#16223c;}</style>
</head>
<body>
<h1>PatMail 知识海洋 · Phase 14.1 静态离线摘要（无 WebGL / 兜底）</h1>
<p>算法：${escapeHtml(bundle.manifest.algorithmVersion)} · 几何摘要：${escapeHtml(bundle.manifest.geometryDigest)}</p>
<table><thead><tr><th>工作流 ID</th><th>名称</th><th>分类</th><th>可见目标</th><th>有效路径</th><th>条件路径</th><th>访问预算</th></tr></thead><tbody>${rows}</tbody></table>
</body></html>\n`
}

export function publishValidatedLayoutBundle(bundle, outDir, options = {}) {
  const absOut = resolve(outDir)
  if (options.snapshotDir && isOverlappingDir(options.snapshotDir, absOut)) {
    return {
      ok: false,
      errors: [
        {
          code: 'OUTPUT_DIR_COLLISION',
          reason: 'Output layout directory must not equal or overlap the input snapshot directory',
          safeLocation: 'outDir',
        },
      ],
    }
  }

  const check = validateLayoutBundle(bundle, options.snapshot)
  const errors = [...check.errors]

  const manifestText = canonicalJson(bundle.manifest, 2)
  const projectionText = canonicalJson(bundle.projection, 2)
  const layoutText = canonicalJson(bundle.layout, 2)
  const checkText = canonicalJson(check, 2)
  const staticHtml = renderStaticSummaryHtml(bundle)

  for (const hit of scanTextForSensitivePatterns(`${manifestText}\n${projectionText}\n${layoutText}`)) {
    errors.push({
      code: 'SENSITIVE_CONTENT_DETECTED',
      reason: `Detected sensitive pattern in layout output: ${hit.code}`,
      safeLocation: 'layout-output',
    })
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  mkdirSync(absOut, { recursive: true })
  mkdirSync(join(absOut, 'preview'), { recursive: true })

  const files = [
    ['layout-manifest.json', manifestText],
    ['projection.json', projectionText],
    ['layout.json', layoutText],
    ['layout-check.json', checkText],
    ['preview/static-summary.html', staticHtml],
  ]

  const backups = new Map()
  const tmpPaths = []
  const committed = []
  try {
    for (const [rel, content] of files) {
      const destPath = join(absOut, rel)
      backups.set(destPath, existsSync(destPath) ? readFileSync(destPath) : null)
      const tmpPath = `${destPath}.tmp.${process.pid}`
      writeFileSync(tmpPath, content, 'utf8')
      tmpPaths.push([tmpPath, destPath])
    }
    for (const [tmpPath, destPath] of tmpPaths) {
      renameSync(tmpPath, destPath)
      committed.push(destPath)
    }
  } catch (err) {
    for (const [tmpPath] of tmpPaths) {
      rmSync(tmpPath, { force: true })
    }
    // Transactional rollback of any files already renamed into place
    for (let i = committed.length - 1; i >= 0; i -= 1) {
      const destPath = committed[i]
      const prevBytes = backups.get(destPath)
      if (prevBytes === null || prevBytes === undefined) {
        rmSync(destPath, { force: true })
        continue
      }
      const rbPath = `${destPath}.rollback.${process.pid}`
      try {
        writeFileSync(rbPath, prevBytes)
        renameSync(rbPath, destPath)
      } catch {
        rmSync(rbPath, { force: true })
        writeFileSync(destPath, prevBytes)
      }
    }
    throw err
  }

  return { ok: true, errors: [] }
}
