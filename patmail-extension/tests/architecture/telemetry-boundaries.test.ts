import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse } from '@babel/parser'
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

function extractScriptContent(file: string, raw: string): string {
  if (!file.endsWith('.vue')) return raw
  const matches = [...raw.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
  return matches.map(m => m[1]).join('\n')
}

function walkAst(node: unknown, visit: (n: Record<string, unknown>) => void): void {
  if (!node || typeof node !== 'object') return
  const rec = node as Record<string, unknown>
  if (typeof rec.type === 'string') visit(rec)
  for (const val of Object.values(rec)) {
    if (Array.isArray(val)) {
      for (const child of val) walkAst(child, visit)
    } else if (val && typeof val === 'object') {
      walkAst(val, visit)
    }
  }
}

describe('Phase 10.3 AST telemetry architecture boundaries', () => {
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

  it('uses AST checks to forbid business pages from importing telemetry internals or passing free-form { unit }', () => {
    const files = collectFiles(resolve(root, 'src/app/pages'), ['.vue', '.ts'])
    const forbiddenImports = [
      /telemetry\/sync/,
      /telemetry\/persistence/,
      /telemetry\/enrollment/,
      /telemetry\/core\/sdk/,
    ]
    for (const file of files) {
      const raw = readFileSync(file, 'utf8')
      const script = extractScriptContent(file, raw)
      if (!script.trim()) continue
      const ast = parse(script, {
        sourceType: 'module',
        plugins: ['typescript'],
      })
      walkAst(ast, node => {
        if (node.type === 'ImportDeclaration') {
          const src = String((node.source as { value?: string } | undefined)?.value ?? '')
          for (const pat of forbiddenImports) {
            expect(src, `${file} imports forbidden telemetry module ${src}`).not.toMatch(pat)
          }
        }
        if (node.type === 'CallExpression') {
          const callee = node.callee as { type?: string; name?: string; property?: { name?: string } } | undefined
          const isRecordResult =
            (callee?.type === 'Identifier' && callee.name === 'recordResult') ||
            (callee?.type === 'MemberExpression' && callee.property?.name === 'recordResult')
          const args = node.arguments as Array<Record<string, unknown>> | undefined
          if (isRecordResult && args && args.length >= 2 && args[1]?.type === 'ObjectExpression') {
            const props = (args[1].properties as Array<{ key?: { name?: string; value?: string } }> | undefined) ?? []
            const hasUnit = props.some(p => (p.key?.name ?? p.key?.value) === 'unit')
            expect(hasUnit, `${file} must not pass free-form { unit } override to recordResult()`).toBe(false)
          }
        }
      })
      expect(raw, file).not.toContain('createWorkflowTelemetrySession')
    }
  })

  it('forbids business Vue pages from embedding telemetry protocol strings (R605.8)', () => {
    const files = collectFiles(resolve(root, 'src/app/pages'), ['.vue'])
    for (const file of files) {
      const raw = readFileSync(file, 'utf8')
      expect(raw, `${file} must not reference patmail-telemetry channel directly`).not.toContain('patmail-telemetry')
      expect(raw, `${file} must not reference track-download-receipt action directly`).not.toContain('track-download-receipt')
    }
  })

  it('confirms legacy hardcoded WORKFLOW_TELEMETRY_SPECS map is completely removed', () => {
    const files = collectFiles(resolve(root, 'src/telemetry'))
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      expect(text, file).not.toContain('WORKFLOW_TELEMETRY_SPECS =')
    }
  })
})
