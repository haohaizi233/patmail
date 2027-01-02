// Architecture isolation test for Phase 15.0 Enterprise Control pure domain.

import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLED,
  KNOWLEDGE_OCEAN_PRODUCTION_EXECUTION_ENABLED,
  KNOWLEDGE_OCEAN_RELEASES_ENABLED,
  KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLED,
  isKnowledgeOceanProductionExecutionEnabled,
} from '../../../src/knowledge-ocean/explorer-gate'
import { projectRoot } from '../../helpers/project'

const ENTERPRISE_PURE_DIR = join(projectRoot, 'src/workflow/enterprise-control')

const FORBIDDEN_PATTERNS = [
  /from\s+['"]vue['"]/,
  /from\s+['"]three/,
  /capabilities\/runtime/,
  /capabilities\/compiler/,
  /execution-runtime/,
  /src\/telemetry|\.\.\/\.\.\/telemetry/,
  /src\/recovery|\.\.\/\.\.\/recovery/,
  /\bchrome\./,
  /\bfetch\s*\(/,
  /\bXMLHttpRequest\b/,
  /\bWebSocket\b/,
  /\beval\s*\(/,
  /\bnew\s+Function\b/,
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
]

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

describe('Phase 15.0 enterprise control domain isolation', () => {
  it('defaults all enterprise control gates to false and hard-locks production execution off', () => {
    expect(KNOWLEDGE_OCEAN_RELEASES_ENABLED).toBe(false)
    expect(KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLED).toBe(false)
    expect(KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLED).toBe(false)
    expect(KNOWLEDGE_OCEAN_PRODUCTION_EXECUTION_ENABLED).toBe(false)
    expect(isKnowledgeOceanProductionExecutionEnabled()).toBe(false)
  })

  it('keeps src/workflow/enterprise-control/* strictly pure', () => {
    expect(existsSync(ENTERPRISE_PURE_DIR)).toBe(true)
    const files = readdirSync(ENTERPRISE_PURE_DIR).filter(f => f.endsWith('.ts'))
    expect(files.length).toBeGreaterThanOrEqual(5)
    for (const f of files) {
      const text = stripComments(readFileSync(join(ENTERPRISE_PURE_DIR, f), 'utf8'))
      for (const pat of FORBIDDEN_PATTERNS) {
        expect(pat.test(text), `${f} must not match ${pat}`).toBe(false)
      }
    }
  })
})
