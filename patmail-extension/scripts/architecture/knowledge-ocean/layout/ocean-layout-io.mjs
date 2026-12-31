// Node-only atomic immutable generation publisher & generation-pinned reader
// for Knowledge Ocean Phase 14.2 v2 layout artifacts.

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { canonicalJson, scanTextForSensitivePatterns } from '../ocean-privacy.mjs'
import {
  validateGenerationPointer,
  validatePointerBundleConsistency,
} from '../../../../src/knowledge-ocean/ocean-bundle-validator.mjs'
import { validateLayoutBundle } from './ocean-layout-check.mjs'

const CONTENT_ID_RE = /^v2-[a-f0-9]{24}$/
const GEN_DIR_RE = /^gens\/(v2-[a-f0-9]{24})$/
const LOCK_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES'])
const STALE_LOCK_MS = 30_000

function errorCode(err) {
  return err && typeof err === 'object' && 'code' in err ? String(err.code) : ''
}

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(buf), 0, 0, ms)
}

function retryRenameSync(src, dest, maxAttempts = 5) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      renameSync(src, dest)
      return
    } catch (err) {
      if (!LOCK_ERRORS.has(errorCode(err)) || attempt === maxAttempts - 1) throw err
      sleepSync(Math.min(50 * 2 ** attempt, 400))
    }
  }
}

function writeFileSynced(filePath, content) {
  const fd = openSync(filePath, 'w')
  try {
    writeFileSync(fd, content, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function assertNotSymlink(targetPath, label) {
  if (!existsSync(targetPath)) return
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`[OCEAN_SYMLINK_REJECTED] Refusing to use symlinked ${label}: ${targetPath}`)
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('OCEAN_SYMLINK_REJECTED')) throw err
    if (errorCode(err) !== 'ENOENT') throw err
  }
}

export function isOverlappingDir(dirA, dirB) {
  const a = resolve(dirA)
  const b = resolve(dirB)
  if (a === b) return true
  const relAB = relative(a, b)
  const relBA = relative(b, a)
  return (!relAB.startsWith('..') && !isAbsolute(relAB)) || (!relBA.startsWith('..') && !isAbsolute(relBA))
}

function acquirePublishLock(outDir, timeoutMs = 5000) {
  mkdirSync(outDir, { recursive: true })
  const lockPath = join(outDir, '.publish.lock')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx')
      writeFileSync(fd, `${process.pid}\n`, 'utf8')
      closeSync(fd)
      return lockPath
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          rmSync(lockPath, { force: true })
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) {
        const lockErr = new Error(`[OCEAN_PUBLISH_LOCK_TIMEOUT] Could not acquire publish lock in ${outDir}`)
        lockErr.code = 'EBUSY'
        throw lockErr
      }
      sleepSync(40)
    }
  }
}

function releasePublishLock(lockPath) {
  try {
    rmSync(lockPath, { force: true })
  } catch {
    // best-effort cleanup
  }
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

function readBundleFilesFromDir(genDir) {
  for (const required of ['layout-manifest.json', 'projection.json', 'layout.json']) {
    const filePath = join(genDir, required)
    assertNotSymlink(filePath, required)
    if (!existsSync(filePath)) {
      throw new Error(`Missing required layout file: ${required} in ${genDir}`)
    }
  }
  return {
    manifest: JSON.parse(readFileSync(join(genDir, 'layout-manifest.json'), 'utf8')),
    projection: JSON.parse(readFileSync(join(genDir, 'projection.json'), 'utf8')),
    layout: JSON.parse(readFileSync(join(genDir, 'layout.json'), 'utf8')),
  }
}

export function readLayoutBundle(layoutDir, options = {}) {
  const expectedView = options?.expectedView ?? null
  const abs = resolve(layoutDir)
  assertNotSymlink(abs, 'layoutDir')
  const pointerPath = join(abs, 'current.json')
  if (existsSync(pointerPath)) {
    assertNotSymlink(pointerPath, 'current.json')
    const pointer = JSON.parse(readFileSync(pointerPath, 'utf8'))
    const ptrCheck = validateGenerationPointer(pointer, expectedView)
    if (!ptrCheck.ok) {
      const first = ptrCheck.errors[0]
      throw new Error(`[OCEAN_${first?.code ?? 'INVALID_POINTER'}] ${first?.message ?? `Invalid current.json pointer in ${abs}`}`)
    }
    const gensRoot = join(abs, 'gens')
    assertNotSymlink(gensRoot, 'gens')
    const genDir = resolve(abs, pointer.generationDir)
    const rel = relative(gensRoot, genDir)
    if (rel.startsWith('..') || isAbsolute(rel) || !CONTENT_ID_RE.test(rel)) {
      throw new Error(`[OCEAN_PATH_TRAVERSAL] Invalid generationDir in pointer: ${pointer.generationDir}`)
    }
    assertNotSymlink(genDir, 'generationDir')
    const bundle = readBundleFilesFromDir(genDir)
    const consistency = validatePointerBundleConsistency({
      pointer,
      bundle,
      expectedView,
      generationDirName: rel,
    })
    if (!consistency.ok) {
      const first = consistency.errors[0]
      throw new Error(`[OCEAN_${first?.code ?? 'POINTER_DIGEST_MISMATCH'}] ${first?.message ?? 'Pointer/bundle consistency check failed'}`)
    }
    return {
      ...bundle,
      pointer,
      generationDir: genDir,
    }
  }
  // Direct generation directory read (e.g., passing outDir/gens/<contentId> directly)
  const bundle = readBundleFilesFromDir(abs)
  if (expectedView && bundle.manifest?.view !== expectedView) {
    throw new Error(`[OCEAN_VIEW_MISMATCH] Bundle view (${String(bundle.manifest?.view)}) does not match expectedView (${expectedView})`)
  }
  return {
    ...bundle,
    pointer: null,
    generationDir: abs,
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
  const rows = (bundle.projection.workflowSummaries ?? [])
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
<h1>PatMail 知识海洋 · Phase 14.2 静态离线摘要（无 WebGL / 兜底）</h1>
<p>算法：${escapeHtml(bundle.manifest.algorithmVersion)} · 几何摘要：${escapeHtml(bundle.manifest.geometryDigest)}</p>
<table><thead><tr><th>工作流 ID</th><th>名称</th><th>分类</th><th>可见目标</th><th>有效路径</th><th>条件路径</th><th>访问预算</th></tr></thead><tbody>${rows}</tbody></table>
</body></html>\n`
}

function pruneOldGenerations(gensDir, currentContentId, retainGenerations, pinnedContentIds) {
  if (!Number.isInteger(retainGenerations) || retainGenerations < 1) return []
  const warnings = []
  try {
    const pinned = new Set([currentContentId, ...(pinnedContentIds ?? [])])
    const entries = readdirSync(gensDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && CONTENT_ID_RE.test(e.name))
      .map(e => ({
        name: e.name,
        abs: join(gensDir, e.name),
        mtimeMs: statSync(join(gensDir, e.name)).mtimeMs,
      }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    const keep = new Set([...pinned, ...entries.slice(0, retainGenerations).map(e => e.name)])
    for (const entry of entries) {
      if (keep.has(entry.name)) continue
      try {
        rmSync(entry.abs, { recursive: true, force: true })
      } catch (err) {
        warnings.push(`GC skipped ${entry.name}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  } catch (err) {
    warnings.push(`GC scan skipped: ${err instanceof Error ? err.message : String(err)}`)
  }
  return warnings
}

export function publishValidatedLayoutBundle(bundle, outDir, options = {}) {
  const absOut = resolve(outDir)
  assertNotSymlink(absOut, 'outDir')
  if (options.snapshotDir && isOverlappingDir(options.snapshotDir, absOut)) {
    return {
      ok: false,
      errors: [
        {
          code: 'OUTPUT_DIR_COLLISION',
          layer: 'shape',
          path: 'outDir',
          message: 'Output layout directory must not equal or overlap the input snapshot directory',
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
      layer: 'semantics',
      path: 'layout-output',
      message: `Detected sensitive pattern in layout output: ${hit.code}`,
      reason: `Detected sensitive pattern in layout output: ${hit.code}`,
      safeLocation: 'layout-output',
    })
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  const contentId = bundle.manifest.contentId ?? `v2-${bundle.manifest.layoutDigest.slice(0, 24)}`
  if (!CONTENT_ID_RE.test(contentId)) {
    return {
      ok: false,
      errors: [
        {
          code: 'INVALID_CONTENT_ID',
          layer: 'shape',
          path: 'manifest.contentId',
          message: `Invalid contentId format: ${contentId}`,
          reason: `Invalid contentId format: ${contentId}`,
          safeLocation: 'manifest.contentId',
        },
      ],
    }
  }

  const faultHooks = options._faultHooks ?? null
  const lockPath = acquirePublishLock(absOut, options.lockTimeoutMs ?? 5000)
  const gensDir = join(absOut, 'gens')
  const genDir = join(gensDir, contentId)
  const stagingDir = join(absOut, `.staging-${process.pid}-${randomUUID()}`)
  const pointerTmp = join(absOut, `.current-${process.pid}-${randomUUID()}.tmp`)
  const pointerPath = join(absOut, 'current.json')

  try {
    assertNotSymlink(gensDir, 'gens')
    assertNotSymlink(pointerPath, 'current.json')
    mkdirSync(gensDir, { recursive: true })

    if (existsSync(genDir)) {
      assertNotSymlink(genDir, `gens/${contentId}`)
      const existing = readBundleFilesFromDir(genDir)
      const existingCheck = validateLayoutBundle(existing)
      if (!existingCheck.ok || existing.manifest.layoutDigest !== bundle.manifest.layoutDigest) {
        return {
          ok: false,
          errors: [
            {
              code: 'EXISTING_GENERATION_CORRUPT',
              layer: 'digest',
              path: `gens/${contentId}`,
              message: `Existing immutable generation ${contentId} failed integrity verification`,
              reason: `Existing immutable generation ${contentId} failed integrity verification`,
              safeLocation: `gens/${contentId}`,
            },
          ],
        }
      }
    } else {
      mkdirSync(join(stagingDir, 'preview'), { recursive: true })
      const files = [
        ['layout-manifest.json', manifestText],
        ['projection.json', projectionText],
        ['layout.json', layoutText],
        ['layout-check.json', checkText],
        ['preview/static-summary.html', staticHtml],
      ]
      for (const [rel, content] of files) {
        faultHooks?.onWriteFile?.(rel)
        writeFileSynced(join(stagingDir, rel), content)
      }
      // Verify staged files before committing the immutable generation directory
      const stagedBundle = readBundleFilesFromDir(stagingDir)
      const stagedCheck = validateLayoutBundle(stagedBundle)
      if (!stagedCheck.ok) {
        return { ok: false, errors: stagedCheck.errors }
      }
      faultHooks?.onRenameGeneration?.(stagingDir, genDir)
      retryRenameSync(stagingDir, genDir)
    }

    // Write deterministic pointer without wall-clock timestamp (reproducible builds)
    const pointer = {
      schemaVersion: 2,
      contentId,
      layoutDigest: bundle.manifest.layoutDigest,
      projectionDigest: bundle.manifest.projectionDigest,
      geometryDigest: bundle.manifest.geometryDigest,
      view: bundle.manifest.view,
      generationDir: `gens/${contentId}`,
    }
    writeFileSynced(pointerTmp, canonicalJson(pointer, 2))
    faultHooks?.onSwapPointer?.(pointerTmp, pointerPath)
    retryRenameSync(pointerTmp, pointerPath)

    const warnings = pruneOldGenerations(
      gensDir,
      contentId,
      options.retainGenerations ?? 3,
      options.pinnedContentIds,
    )
    return { ok: true, errors: [], contentId, generationDir: genDir, pointer, warnings }
  } finally {
    try {
      rmSync(stagingDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup error
    }
    try {
      rmSync(pointerTmp, { force: true })
    } catch {
      // ignore cleanup error
    }
    releasePublishLock(lockPath)
  }
}
