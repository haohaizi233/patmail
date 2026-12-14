import { describe, expect, it } from 'vitest'
import { evaluateArchitecture, scanProjectDependencies } from '../../scripts/architecture/architecture-check.mjs'

describe('domain layer purity', () => {
  // The coverage shard can take longer to scan the full source tree.
  it('ensures core domain modules do not runtime-import Vue, UI, Background, Content or DOM/Chrome APIs', { timeout: 60_000 }, () => {
    const inventory = scanProjectDependencies()
    const domainViolations = evaluateArchitecture(inventory).filter(v => v.rule === 'A-domain-purity')
    expect(domainViolations).toEqual([])
  })
})
