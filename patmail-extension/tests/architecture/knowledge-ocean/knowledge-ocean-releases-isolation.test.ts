// Architecture isolation test for Phase 14.9 Release Candidates (A02, A26, A28).
// Verifies direct AND transitive forbidden dependencies with non-empty root assertion and negative control.

import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { KNOWLEDGE_OCEAN_RELEASES_ENABLED } from '../../../src/knowledge-ocean/explorer-gate'
import { projectRoot } from '../../helpers/project'

const RELEASES_PURE_DIR = join(projectRoot, 'src/workflow/releases')
const PURE_FILES_EXCLUDE = new Set(['repository.ts', 'indexed-db.ts', 'sync-channel.ts'])

const FORBIDDEN_PATTERNS = [
  /from\s+['"]vue['"]/,
  /from\s+['"]three/,
  /capabilities\/runtime/,
  /capabilities\/compiler/,
  /execution-runtime/,
  /from\s+['"][^'"]*xlsx-table/,
  /src\/telemetry|\.\.\/\.\.\/telemetry/,
  /src\/recovery|\.\.\/\.\.\/recovery/,
  /indexed-db/,
  /\bchrome\./,
  /\bfetch\s*\(/,
  /\bXMLHttpRequest\b/,
  /\bWebSocket\b/,
  /\beval\s*\(/,
  /\bnew\s+Function\b/,
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
]

function extractImports(source: string): string[] {
  const specs: string[] = []
  const re = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g
  let match: RegExpExecArray | null
  while ((match = re.exec(source)) !== null) {
    if (match[1]) specs.push(match[1])
  }
  return specs
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function findTransitiveViolation(
  startFiles: string[],
  readFile: (p: string) => string | null,
  resolveDep: (from: string, spec: string) => string | null,
): string | null {
  const visited = new Set<string>()
  const queue = [...startFiles]
  while (queue.length > 0) {
    const file = queue.shift()!
    if (visited.has(file)) continue
    visited.add(file)
    const raw = readFile(file)
    if (raw === null) continue
    const text = stripComments(raw)
    for (const pat of FORBIDDEN_PATTERNS) {
      if (pat.test(text)) {
        return `${file} matched forbidden pattern ${pat}`
      }
    }
    for (const spec of extractImports(text)) {
      const next = resolveDep(file, spec)
      if (next && !visited.has(next)) {
        queue.push(next)
      }
    }
  }
  return null
}

describe('Phase 14.9 releases domain isolation', () => {
  it('defaults KNOWLEDGE_OCEAN_RELEASES_ENABLED to false', () => {
    expect(KNOWLEDGE_OCEAN_RELEASES_ENABLED).toBe(false)
  })

  it('negative control: transitive detector catches a 2-hop forbidden import', () => {
    const fakeFs = new Map<string, string>([
      ['/fake/entry.ts', "import { helper } from './mid'"],
      ['/fake/mid.ts', "import { boom } from '../../telemetry/store'"],
    ])
    const violation = findTransitiveViolation(
      ['/fake/entry.ts'],
      p => fakeFs.get(p) ?? null,
      (from, spec) => {
        if (spec === './mid') return '/fake/mid.ts'
        return null
      },
    )
    expect(violation).not.toBeNull()
    expect(violation).toContain('/fake/mid.ts')
  })

  it('keeps src/workflow/releases/* pure modules free of direct & transitive forbidden dependencies', () => {
    expect(existsSync(RELEASES_PURE_DIR)).toBe(true)
    const files = readdirSync(RELEASES_PURE_DIR)
      .filter(f => f.endsWith('.ts') && !PURE_FILES_EXCLUDE.has(f))
      .map(f => join(RELEASES_PURE_DIR, f))
    expect(files.length).toBeGreaterThanOrEqual(7)

    const violation = findTransitiveViolation(
      files,
      p => (existsSync(p) ? readFileSync(p, 'utf8') : null),
      (from, spec) => {
        if (!spec.startsWith('.')) return null
        const base = resolve(dirname(from), spec)
        for (const cand of [base, `${base}.ts`, join(base, 'index.ts')]) {
          if (existsSync(cand) && cand.includes('src')) return cand
        }
        return null
      },
    )
    expect(violation).toBeNull()
  })

  it('keeps repository modules free of UI, trial transport, runtime, compiler, catalog-store, recovery & telemetry', () => {
    const repoFiles = ['repository.ts', 'indexed-db.ts', 'sync-channel.ts'].map(f => join(RELEASES_PURE_DIR, f))
    const repoForbidden = [
      /from\s+['"]vue['"]/,
      /app\/pages\//,
      /app\/components\//,
      /workflow-trials\//,
      /capabilities\/runtime/,
      /capabilities\/compiler/,
      /catalog-store/,
      /src\/recovery|\.\.\/\.\.\/recovery/,
      /src\/telemetry|\.\.\/\.\.\/telemetry/,
    ]
    for (const file of repoFiles) {
      expect(existsSync(file)).toBe(true)
      const text = readFileSync(file, 'utf8')
      for (const pat of repoForbidden) {
        expect(pat.test(text), `${file} must not match ${pat}`).toBe(false)
      }
    }
  })

  it('does not expand manifest permissions or host_permissions', () => {
    const manifest = JSON.parse(readFileSync(join(projectRoot, 'manifest.json'), 'utf8')) as {
      permissions: string[]
      host_permissions: string[]
    }
    expect(manifest.permissions).not.toContain('cookies')
    expect(manifest.permissions).not.toContain('file://')
    expect(manifest.host_permissions.some(p => p === '<all_urls>' || p === '*://*/*')).toBe(false)
  })
})
