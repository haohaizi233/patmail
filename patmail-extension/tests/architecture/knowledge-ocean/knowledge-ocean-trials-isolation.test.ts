// Architecture isolation test for Phase 14.8 Controlled Trials.
// Enforces: pure domain modules never import UI/runtime/network/storage/telemetry,
// manifest.json adds zero permissions/host_permissions, and gate defaults to OFF.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { KNOWLEDGE_OCEAN_TRIALS_ENABLED } from '../../../src/knowledge-ocean/explorer-gate'
import { projectRoot } from '../../helpers/project'

const TRIALS_DOMAIN_DIR = join(projectRoot, 'src/workflow/trials')
const FORBIDDEN_PATTERNS = [
  /from\s+['"]vue['"]/,
  /from\s+['"]three/,
  /capabilities\/runtime/,
  /capabilities\/compiler/,
  /execution-runtime/,
  /xlsx-table/,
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

describe('Phase 14.8 trials domain isolation', () => {
  it('defaults KNOWLEDGE_OCEAN_TRIALS_ENABLED to false', () => {
    expect(KNOWLEDGE_OCEAN_TRIALS_ENABLED).toBe(false)
  })

  it('keeps src/workflow/trials/* pure and free of runtime/UI/network/storage dependencies', () => {
    const files = readdirSync(TRIALS_DOMAIN_DIR).filter(f => f.endsWith('.ts'))
    expect(files.length).toBeGreaterThanOrEqual(7)
    for (const file of files) {
      const text = readFileSync(join(TRIALS_DOMAIN_DIR, file), 'utf8')
      for (const pat of FORBIDDEN_PATTERNS) {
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
