/**
 * Evidence Manifest（P1-05 Phase 2.2）。
 *
 * 每个 Job 为其产出的证据文件生成独立 Manifest（路径 + 大小 + SHA-256）。
 * Collector 用它检测：缺失文件、多余关键文件、重复路径、路径穿越、大小异常、内容摘要不一致。
 * Manifest 不包含自身的条目（无循环依赖）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

export const MANIFEST_SCHEMA_VERSION = 1
export const MANIFEST_FILENAME = 'evidence-manifest.json'

export const sha256File = filePath => createHash('sha256').update(readFileSync(filePath)).digest('hex')

/**
 * 遍历目录生成文件清单（相对 root 的 POSIX 路径）。
 * @param {string} rootDir
 * @param {{ filter?: (relPath: string) => boolean }} [options]
 */
export function listFiles(rootDir, options = {}) {
  const out = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        // __pycache__ 等噪声目录不入清单
        if (entry.name === '__pycache__' || entry.name === '.git') continue
        walk(abs)
      } else if (entry.isFile()) {
        const rel = relative(rootDir, abs).split(sep).join('/')
        if (!options.filter || options.filter(rel)) out.push(rel)
      }
    }
  }
  if (existsSync(rootDir)) walk(rootDir)
  return out.sort()
}

/**
 * 生成 Manifest 对象（不写盘，便于测试）。
 */
export function buildManifest(rootDir, jobInstanceId, options = {}) {
  const files = listFiles(rootDir, options)
    .filter(rel => rel !== MANIFEST_FILENAME) // 排除自身，避免循环依赖
    .map(rel => {
      const abs = join(rootDir, rel)
      return { path: rel, size: statSync(abs).size, sha256: sha256File(abs) }
    })
  return { schemaVersion: MANIFEST_SCHEMA_VERSION, jobInstanceId, files }
}

/** 写入 Manifest 文件。 */
export function writeManifest(rootDir, jobInstanceId, options = {}) {
  const manifest = buildManifest(rootDir, jobInstanceId, options)
  writeFileSync(join(rootDir, MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

/**
 * 校验 Manifest 与实际文件。
 * @param {string} rootDir Manifest 对应的目录
 * @param {object} manifest Manifest 对象
 * @param {{ expectedFiles?: string[] }} [options] expectedFiles：必须存在的关键文件（缺失即失败）
 * @returns {{ ok: boolean, violations: string[] }}
 */
export function verifyManifest(rootDir, manifest, options = {}) {
  const violations = []
  if (manifest?.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    return { ok: false, violations: [`manifest schemaVersion=${manifest?.schemaVersion} 不受支持`] }
  }
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.files)) {
    return { ok: false, violations: ['manifest 结构损坏（files 缺失）'] }
  }
  const seen = new Set()
  for (const file of manifest.files) {
    if (seen.has(file.path)) {
      violations.push(`manifest 重复路径：${file.path}`)
      continue
    }
    seen.add(file.path)
    // 路径穿越 / 绝对路径 / 目录边界
    const abs = resolve(rootDir, file.path)
    if (file.path.includes('..') || !abs.startsWith(resolve(rootDir) + sep) || /^[a-zA-Z]:|^\/|^\\\\/.test(file.path)) {
      violations.push(`manifest 路径越界：${file.path}`)
      continue
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      violations.push(`manifest 登记的文件缺失：${file.path}`)
      continue
    }
    const stat = statSync(abs)
    if (stat.size !== file.size) violations.push(`文件大小不一致：${file.path}（manifest ${file.size}，实际 ${stat.size}）`)
    if (sha256File(abs) !== file.sha256) violations.push(`文件摘要不一致：${file.path}`)
    if (stat.size > 64 * 1024 * 1024) violations.push(`文件大小异常（>64MiB）：${file.path}`)
  }
  for (const required of options.expectedFiles ?? []) {
    if (!seen.has(required)) violations.push(`manifest 缺少关键文件：${required}`)
  }
  return { ok: violations.length === 0, violations }
}
