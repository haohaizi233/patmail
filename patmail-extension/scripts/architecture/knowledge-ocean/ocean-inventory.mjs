import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_EXCLUDED_DIRS,
  SENSITIVE_ROOT_DIRS,
  assertWithinRoot,
  isSensitiveFileName,
  normalizeRelPath,
  toPosixPath,
} from './ocean-privacy.mjs'

function listGitTrackedFiles(repoRoot) {
  if (!existsSync(join(repoRoot, '.git'))) return null
  try {
    const raw = execFileSync('git', ['ls-files', '-z'], {
      cwd: repoRoot,
      encoding: 'buffer',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return raw
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .map(toPosixPath)
  } catch {
    return null
  }
}

function walkDirectorySafe(rootDir, currentDir, out, skipped, rejectedBoundaryPaths, visitedDirs = new Set()) {
  let realCurrent
  try {
    realCurrent = realpathSync(currentDir)
  } catch {
    skipped.push({ reason: 'missing_on_disk', category: 'unreadable' })
    return
  }
  if (visitedDirs.has(realCurrent)) {
    return
  }
  visitedDirs.add(realCurrent)

  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (DEFAULT_EXCLUDED_DIRS.has(entry.name)) {
      skipped.push({ reason: 'excluded_dir', category: entry.name })
      continue
    }
    const abs = join(currentDir, entry.name)
    let st
    try {
      st = lstatSync(abs)
    } catch {
      skipped.push({ reason: 'missing_on_disk', category: 'unreadable' })
      continue
    }
    if (st.isSymbolicLink()) {
      try {
        assertWithinRoot(rootDir, abs)
      } catch {
        skipped.push({ reason: 'symlink_escape', category: 'outside_root' })
        rejectedBoundaryPaths.push({ path: normalizeRelPath(rootDir, abs), reason: 'symlink_escape' })
        continue
      }
      if (!existsSync(abs)) {
        skipped.push({ reason: 'symlink_escape', category: 'broken_symlink' })
        rejectedBoundaryPaths.push({ path: normalizeRelPath(rootDir, abs), reason: 'broken_symlink' })
        continue
      }
    }
    try {
      assertWithinRoot(rootDir, abs)
    } catch {
      skipped.push({ reason: 'symlink_escape', category: 'outside_root' })
      rejectedBoundaryPaths.push({ path: normalizeRelPath(rootDir, abs), reason: 'symlink_escape' })
      continue
    }
    let targetIsDir = false
    if (st.isSymbolicLink()) {
      try {
        targetIsDir = statSync(abs).isDirectory()
      } catch {
        skipped.push({ reason: 'symlink_escape', category: 'broken_symlink' })
        rejectedBoundaryPaths.push({ path: normalizeRelPath(rootDir, abs), reason: 'broken_symlink' })
        continue
      }
    }
    if (entry.isDirectory() || targetIsDir) {
      walkDirectorySafe(rootDir, abs, out, skipped, rejectedBoundaryPaths, visitedDirs)
    } else if (entry.isFile() || st.isSymbolicLink()) {
      const rel = normalizeRelPath(rootDir, abs)
      if (rel) out.push(rel)
    }
  }
}

export function getGitCommit(repoRoot) {
  if (!existsSync(join(repoRoot, '.git'))) return 'fixture'
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return 'unknown'
  }
}

export function scanRepositoryInventory(repoRoot, _options = {}) {
  const startMs = performance.now()
  const skipReasons = {}
  const bumpSkip = reason => {
    skipReasons[reason] = (skipReasons[reason] ?? 0) + 1
  }

  const gitFiles = listGitTrackedFiles(repoRoot)
  const files = []
  let rootMode = 'git-ls-files'
  const rejectedBoundaryPaths = []
  if (gitFiles) {
    for (const rel of gitFiles) {
      const abs = join(repoRoot, rel)
      let st
      try {
        st = lstatSync(abs)
      } catch {
        bumpSkip('missing_on_disk')
        continue
      }
      if (st.isSymbolicLink() && !existsSync(abs)) {
        bumpSkip('symlink_escape')
        rejectedBoundaryPaths.push({ path: rel, reason: 'broken_symlink' })
        continue
      }
      try {
        assertWithinRoot(repoRoot, abs)
      } catch {
        bumpSkip('symlink_escape')
        rejectedBoundaryPaths.push({ path: rel, reason: 'symlink_escape' })
        continue
      }
      files.push(rel)
    }
  } else {
    rootMode = 'fs-walk'
    const skipped = []
    walkDirectorySafe(repoRoot, repoRoot, files, skipped, rejectedBoundaryPaths)
    for (const s of skipped) bumpSkip(s.reason)
  }
  files.sort()

  const topLevel = {}
  const excludedCategoryCounts = {}
  if (rejectedBoundaryPaths.length > 0) {
    excludedCategoryCounts.symlinkEscape = rejectedBoundaryPaths.length
  }
  const extensionSrc = {
    runtimeModules: 0,
    declarationFiles: 0,
    assetFiles: 0,
    excludedFiles: 0,
    caseConflicts: [],
  }
  const seenLower = new Map()
  const acceptedRepoPaths = []
  const runtimeModulePaths = []
  const runtimeModuleRelPaths = []

  for (const rel of files) {
    const lower = rel.toLowerCase()
    const prev = seenLower.get(lower)
    if (prev && prev !== rel) {
      extensionSrc.caseConflicts.push([prev, rel].sort())
    } else {
      seenLower.set(lower, rel)
    }

    const first = rel.includes('/') ? rel.split('/')[0] : rel
    topLevel[first] = (topLevel[first] ?? 0) + 1

    const fileName = rel.split('/').pop() ?? rel
    if (SENSITIVE_ROOT_DIRS.has(first)) {
      excludedCategoryCounts[first] = (excludedCategoryCounts[first] ?? 0) + 1
      bumpSkip('sensitive_root_dir')
      continue
    }
    if (isSensitiveFileName(fileName) && !rel.startsWith('patmail-extension/src/')) {
      excludedCategoryCounts.sensitiveFile = (excludedCategoryCounts.sensitiveFile ?? 0) + 1
      bumpSkip('sensitive_file')
      continue
    }
    acceptedRepoPaths.push(rel)

    if (rel.startsWith('patmail-extension/src/')) {
      if (rel.startsWith('patmail-extension/src/assets/')) {
        extensionSrc.assetFiles += 1
        bumpSkip('extension_asset')
        continue
      }
      if (/\.d\.[cm]?ts$/.test(rel)) {
        extensionSrc.declarationFiles += 1
        bumpSkip('declaration_file')
        continue
      }
      if (/\.(?:[cm]?[tj]s|[tj]sx|vue)$/.test(rel)) {
        extensionSrc.runtimeModules += 1
        runtimeModulePaths.push(rel)
        runtimeModuleRelPaths.push(rel.slice('patmail-extension/src/'.length))
      } else {
        extensionSrc.excludedFiles += 1
        bumpSkip('non_code_src_file')
      }
    }
  }

  const durationMs = Math.round((performance.now() - startMs) * 100) / 100
  const boundaryOnlyRoots = [
    'patmail-telemetry-server',
    'patmail-observability-web',
    'patmail-desktop-manager',
  ].filter(dir => Object.hasOwn(topLevel, dir))

  return {
    rootMode,
    topLevel,
    extensionSrc,
    acceptedRepoPaths,
    runtimeModulePaths,
    runtimeModuleRelPaths,
    rejectedBoundaryPaths,
    boundaryOnlyRoots,
    excludedCategoryCounts,
    stages: [
      {
        stage: 'inventory',
        input: files.length,
        succeeded: runtimeModulePaths.length,
        skipped: Object.values(skipReasons).reduce((a, b) => a + b, 0),
        failed: 0,
        skipReasons,
        durationMs,
      },
    ],
  }
}
