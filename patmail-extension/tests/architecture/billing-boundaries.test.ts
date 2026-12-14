import { describe, expect, it } from 'vitest'
import { evaluateArchitecture, scanProjectDependencies } from '../../scripts/architecture/architecture-check.mjs'

describe('billing presentation boundaries', () => {
  // The coverage shard can take longer to scan the full source tree.
  it('ensures BillingWorkflowPage.vue has zero direct infrastructure or billing engine coupling', { timeout: 60_000 }, () => {
    const inventory = scanProjectDependencies()
    const billingViolations = evaluateArchitecture(inventory).filter(
      v => v.rule === 'D-presentation-no-direct-infra',
    )
    expect(billingViolations).toEqual([])
  })
})
