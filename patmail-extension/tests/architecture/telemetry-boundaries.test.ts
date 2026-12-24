import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

function collectFiles(dir: string, exts = ['.ts', '.js', '.vue']): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) {
      out.push(...collectFiles(full, exts))
    } else if (exts.some(e => name.endsWith(e))) {
      out.push(full)
    }
  }
  return out
}

describe('Phase 10 telemetry architecture boundaries', () => {
  const root = resolve(__dirname, '../..')

  it('prevents circular dependency: workflow/registry and workflow/runtime must never import telemetry', () => {
    for (const rel of ['src/workflow/registry', 'src/workflow/runtime']) {
      const files = collectFiles(resolve(root, rel))
      for (const file of files) {
        const text = readFileSync(file, 'utf8')
        expect(text, file).not.toMatch(/from\s+['"][^'"]*telemetry/)
      }
    }
  })

  it('prevents telemetry/sync from importing UI pages or workflow metadata', () => {
    const files = collectFiles(resolve(root, 'src/telemetry/sync'))
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      expect(text, file).not.toMatch(/from\s+['"][^'"]*app\/pages/)
      expect(text, file).not.toMatch(/from\s+['"][^'"]*workflow\/registry\/metadata/)
    }
  })

  it('forbids eval / new Function / dynamic remote code execution in telemetry/policy', () => {
    const files = collectFiles(resolve(root, 'src/telemetry/policy'))
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      expect(text, file).not.toMatch(/\beval\s*\(/)
      expect(text, file).not.toMatch(/\bnew\s+Function\s*\(/)
    }
  })

  it('forbids business workflow pages from importing telemetry session, client, sync, persistence, or enrollment directly', () => {
    const files = collectFiles(resolve(root, 'src/app/pages'), ['.vue', '.ts'])
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      expect(text, file).not.toContain('createWorkflowTelemetrySession')
      expect(text, file).not.toMatch(/from\s+['"][^'"]*telemetry\/sync/)
      expect(text, file).not.toMatch(/from\s+['"][^'"]*telemetry\/persistence/)
      expect(text, file).not.toMatch(/from\s+['"][^'"]*telemetry\/enrollment/)
    }
  })

  it('confirms legacy hardcoded WORKFLOW_TELEMETRY_SPECS map is completely removed from src/', () => {
    const files = collectFiles(resolve(root, 'src/telemetry'))
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      expect(text, file).not.toContain('WORKFLOW_TELEMETRY_SPECS =')
    }
  })
})
