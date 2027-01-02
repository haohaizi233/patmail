// Phase 14.8-R Batch A/C permanent regression tests: authoritative pre-start revalidation gate.
// Covers R03 and all stale/corrupt/archived/digest-mismatch/policy-drift/double-click cases.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { getTrialPolicySnapshot } from '../../../src/workflow/trials/policy'
import {
  deferred,
  makeControlledTransportFactory,
  makeLoadedOk,
  makeSimpleCsvContent,
  makeSyntheticHeadVersion,
  mountDesignTrialsComposable,
} from './helpers/trial-test-harness'
import type { DesignLoadedRecord } from '../../../src/workflow/designs/repository'
import type { TrialPolicySnapshot } from '../../../src/workflow/trials/contracts'

const DESIGN_ID = 'kd_auth_start_0001'
const cleanups: Array<() => void> = []

const mockStorage = new Map<string, string>()
const mockLocalStorage = {
  getItem: (k: string) => mockStorage.get(k) ?? null,
  setItem: (k: string, v: string) => {
    mockStorage.set(k, String(v))
  },
  removeItem: (k: string) => {
    mockStorage.delete(k)
  },
  clear: () => {
    mockStorage.clear()
  },
}

beforeEach(() => {
  mockStorage.clear()
  vi.stubGlobal('localStorage', mockLocalStorage)
})

afterEach(() => {
  while (cleanups.length) {
    cleanups.pop()!()
  }
  vi.unstubAllGlobals()
})

function mount(
  ...args: Parameters<typeof mountDesignTrialsComposable>
): ReturnType<typeof mountDesignTrialsComposable> {
  const res = mountDesignTrialsComposable(...args)
  cleanups.push(res.unmount)
  return res
}

describe('Phase 14.8-R authoritative pre-start revalidation gate (R03)', () => {
  it('positive control: unmodified valid authoritative record creates 1 transport and succeeds', async () => {
    let transports = 0
    const base = makeControlledTransportFactory()
    const { trials } = mount({
      load: async (_s, id) => makeLoadedOk(id),
      createTransport: args => {
        transports += 1
        return base(args)
      },
    })

    await trials.openTrialForDesign(DESIGN_ID)
    trials.setHumanConfirmed(true)
    await trials.startTrial()

    expect(transports).toBe(1)
    expect(trials.lastSummary.value?.status).toBe('succeeded')
  })

  it('R03: blocks execution (0 transports) when authoritative version is missing_version while head is unchanged', async () => {
    let loads = 0
    let transports = 0
    const { head } = makeSyntheticHeadVersion(makeSimpleCsvContent(DESIGN_ID), DESIGN_ID)
    const base = makeControlledTransportFactory()

    const { trials } = mount({
      load: async (_s, id) => {
        loads += 1
        if (loads === 1) return makeLoadedOk(id)
        return {
          ok: true,
          data: {
            head,
            version: null,
            health: { status: 'missing_version', version: 1, reason: 'synthetic version removed' },
          },
        }
      },
      createTransport: args => {
        transports += 1
        return base(args)
      },
    })

    await trials.openTrialForDesign(DESIGN_ID)
    expect(trials.plan.value?.runnable).toBe(true)
    trials.setHumanConfirmed(true)
    await trials.startTrial()

    expect(loads).toBe(2)
    expect(transports).toBe(0)
    expect(trials.lastSummary.value).toBeNull()
    expect(trials.errorMessage.value).toBeTruthy()
    expect(trials.humanConfirmed.value).toBe(false)
  })

  it.each([
    {
      label: 'missing_head',
      staleRecord: (): { ok: true; data: DesignLoadedRecord } => ({
        ok: true,
        data: { head: null, version: null, health: { status: 'missing_head', reason: 'head missing' } },
      }),
    },
    {
      label: 'corrupted',
      staleRecord: (): { ok: true; data: DesignLoadedRecord } => {
        const hv = makeSyntheticHeadVersion(makeSimpleCsvContent(DESIGN_ID), DESIGN_ID)
        return { ok: true, data: { head: hv.head, version: null, health: { status: 'corrupted', reason: 'corrupt' } } }
      },
    },
    {
      label: 'unsupported_schema',
      staleRecord: (): { ok: true; data: DesignLoadedRecord } => {
        const hv = makeSyntheticHeadVersion(makeSimpleCsvContent(DESIGN_ID), DESIGN_ID)
        return {
          ok: true,
          data: {
            head: hv.head,
            version: null,
            health: { status: 'unsupported_schema', schemaVersion: 99, reason: 'schema v99' },
          },
        }
      },
    },
    {
      label: 'archived head',
      staleRecord: (): { ok: true; data: DesignLoadedRecord } => {
        const hv = makeSyntheticHeadVersion(makeSimpleCsvContent(DESIGN_ID), DESIGN_ID, {
          headOverrides: { lifecycle: 'archived' },
        })
        return { ok: true, data: { head: hv.head, version: hv.version, health: { status: 'ok' } } }
      },
    },
    {
      label: 'needs_review compatibility',
      staleRecord: (): { ok: true; data: DesignLoadedRecord } => {
        const hv = makeSyntheticHeadVersion(makeSimpleCsvContent(DESIGN_ID), DESIGN_ID, {
          headOverrides: { compatibilityStatus: 'needs_review' },
        })
        return { ok: true, data: { head: hv.head, version: hv.version, health: { status: 'ok' } } }
      },
    },
    {
      label: 'version content tampered while head/version digest stayed identical',
      staleRecord: (): { ok: true; data: DesignLoadedRecord } => {
        const hv = makeSyntheticHeadVersion(makeSimpleCsvContent(DESIGN_ID), DESIGN_ID)
        const tamperedVersion = {
          ...hv.version,
          content: { ...hv.version.content, title: 'TAMPERED_TITLE' },
        }
        return { ok: true, data: { head: hv.head, version: tamperedVersion, health: { status: 'ok' } } }
      },
    },
    {
      label: 'head revision bumped',
      staleRecord: (): { ok: true; data: DesignLoadedRecord } => {
        const hv = makeSyntheticHeadVersion(makeSimpleCsvContent(DESIGN_ID), DESIGN_ID, {
          headOverrides: { revision: 2 },
        })
        return { ok: true, data: { head: hv.head, version: hv.version, health: { status: 'ok' } } }
      },
    },
  ])('blocks execution (0 transports) on $label during preflight re-read', async ({ staleRecord }) => {
    let loads = 0
    let transports = 0
    const base = makeControlledTransportFactory()

    const { trials } = mount({
      load: async (_s, id) => {
        loads += 1
        return loads === 1 ? makeLoadedOk(id) : staleRecord()
      },
      createTransport: args => {
        transports += 1
        return base(args)
      },
    })

    await trials.openTrialForDesign(DESIGN_ID)
    trials.setHumanConfirmed(true)
    await trials.startTrial()

    expect(transports).toBe(0)
    expect(trials.lastSummary.value).toBeNull()
    expect(trials.humanConfirmed.value).toBe(false)
    expect(trials.errorMessage.value).toBeTruthy()
  })

  it('blocks execution when repo.load throws, recovers cleanly, and requires explicit re-confirmation', async () => {
    let loads = 0
    let transports = 0
    const base = makeControlledTransportFactory()

    const { trials } = mount({
      load: async (_s, id) => {
        loads += 1
        if (loads === 2) throw new Error('synthetic IDB read error')
        return makeLoadedOk(id)
      },
      createTransport: args => {
        transports += 1
        return base(args)
      },
    })

    await trials.openTrialForDesign(DESIGN_ID)
    trials.setHumanConfirmed(true)
    await trials.startTrial()

    expect(transports).toBe(0)
    expect(trials.submitting.value).toBe(false)
    expect(trials.humanConfirmed.value).toBe(false)
    expect(trials.errorMessage.value).toContain('IDB read error')

    // Retry after explicit re-confirm succeeds
    trials.setHumanConfirmed(true)
    await trials.startTrial()
    expect(transports).toBe(1)
    expect(trials.lastSummary.value?.status).toBe('succeeded')
  })

  it('blocks execution when policy changes after review and prevents double-click duplicate transport', async () => {
    let policyVersion = '2027-01-02.v1'
    const getPolicy = (): TrialPolicySnapshot => getTrialPolicySnapshot(policyVersion)
    let transports = 0
    const base = makeControlledTransportFactory()
    const currentGraphContentId = ref('g-qa148r')

    const { trials } = mount({
      load: async (_s, id) => makeLoadedOk(id),
      getTrialPolicy: getPolicy,
      currentGraphContentId,
      createTransport: args => {
        transports += 1
        return base(args)
      },
    })

    await trials.openTrialForDesign(DESIGN_ID)
    trials.setHumanConfirmed(true)
    policyVersion = '2027-01-02.v2-drift'
    await trials.startTrial()
    expect(transports).toBe(0)
    expect(trials.humanConfirmed.value).toBe(false)

    // Restore policy and test double-click during pending preflight
    policyVersion = '2027-01-02.v1'
    const gate = deferred<{ ok: true; data: DesignLoadedRecord }>()
    let loads = 0
    const { trials: trials2 } = mount({
      load: async (_s, id) => {
        loads += 1
        return loads === 1 ? makeLoadedOk(id) : gate.promise
      },
      createTransport: args => {
        transports += 1
        return base(args)
      },
    })

    await trials2.openTrialForDesign(DESIGN_ID)
    trials2.setHumanConfirmed(true)
    const first = trials2.startTrial()
    const second = trials2.startTrial()
    expect(loads).toBe(2)
    gate.resolve(makeLoadedOk(DESIGN_ID))
    await Promise.all([first, second])
    expect(transports).toBe(1)
    expect(trials2.lastSummary.value?.status).toBe('succeeded')
  })
})
