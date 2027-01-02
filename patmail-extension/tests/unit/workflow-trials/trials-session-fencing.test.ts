// Phase 14.8-R Batch A/B permanent regression tests: trial session fencing & lifecycle.
// Covers R01, R02a, R02b, R04 and the full cross-scope/epoch/gate/route/unmount matrix.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { setKnowledgeOceanTrialsEnabled } from '../../../src/knowledge-ocean/explorer-gate'
import type { DesignLoadedRecord } from '../../../src/workflow/designs/repository'
import {
  deferred,
  makeControlledTransportFactory,
  makeLoadedOk,
  makeTrustedScope,
  mountDesignTrialsComposable,
} from './helpers/trial-test-harness'

const DESIGN_A = 'kd_fence_a_0001'
const DESIGN_B = 'kd_fence_b_0002'
const DESIGN_C = 'kd_fence_c_0003'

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

describe('Phase 14.8-R session fencing & lifecycle (R01, R02, R04)', () => {
  it('R01: closing drawer then switching account erases prior plan, head, version, and rawInputs sentinel', async () => {
    const { trials, trustedScope, scopeEpoch } = mount({
      load: async (_s, id) => makeLoadedOk(id),
    })

    await trials.openTrialForDesign(DESIGN_A)
    expect(trials.plan.value?.designId).toBe(DESIGN_A)
    trials.updateRawInput('rawCsv', 'SYNTHETIC_OLD_SCOPE_SENTINEL')
    trials.setHumanConfirmed(true)
    trials.closeDrawer()

    expect(trials.drawerOpen.value).toBe(false)
    expect(trials.plan.value).toBeNull()
    expect(trials.activeHead.value).toBeNull()
    expect(trials.activeVersion.value).toBeNull()
    expect(trials.rawInputs.value).toEqual({})
    expect(trials.humanConfirmed.value).toBe(false)

    trustedScope.value = makeTrustedScope('op-b')
    scopeEpoch.value += 1
    await nextTick()

    expect(trials.plan.value).toBeNull()
    expect(trials.activeHead.value).toBeNull()
    expect(trials.activeVersion.value).toBeNull()
    expect(trials.rawInputs.value).toEqual({})
    expect(trials.lastSummary.value).toBeNull()
  })

  it('R02a: latest drawer selection wins out-of-order loads (A -> B -> C) and stale finally cannot clear loadingPlan', async () => {
    const defA = deferred<{ ok: true; data: DesignLoadedRecord }>()
    const defB = deferred<{ ok: true; data: DesignLoadedRecord }>()
    const defC = deferred<{ ok: true; data: DesignLoadedRecord }>()

    const { trials } = mount({
      load: async (_s, id) => {
        if (id === DESIGN_A) return defA.promise
        if (id === DESIGN_B) return defB.promise
        return defC.promise
      },
    })

    const pA = trials.openTrialForDesign(DESIGN_A)
    const pB = trials.openTrialForDesign(DESIGN_B)
    const pC = trials.openTrialForDesign(DESIGN_C)

    expect(trials.loadingPlan.value).toBe(true)

    // A resolves first -> must be ignored and keep loadingPlan true for C
    defA.resolve(makeLoadedOk(DESIGN_A))
    await pA
    expect(trials.plan.value).toBeNull()
    expect(trials.loadingPlan.value).toBe(true)

    // B rejects -> must be ignored and keep loadingPlan true for C with no error
    defB.reject(new Error('synthetic stale load failure'))
    await pB
    expect(trials.plan.value).toBeNull()
    expect(trials.loadingPlan.value).toBe(true)
    expect(trials.errorMessage.value).toBe('')

    // C resolves -> C wins
    defC.resolve(makeLoadedOk(DESIGN_C))
    await pC
    expect(trials.loadingPlan.value).toBe(false)
    expect(trials.plan.value?.designId).toBe(DESIGN_C)
  })

  it('R02b: pending load cannot repopulate closed drawer (neither resolve nor reject)', async () => {
    const defA = deferred<{ ok: true; data: DesignLoadedRecord }>()
    const { trials } = mount({
      load: async () => defA.promise,
    })

    const pA = trials.openTrialForDesign(DESIGN_A)
    trials.closeDrawer()
    defA.resolve(makeLoadedOk(DESIGN_A))
    await pA

    expect(trials.drawerOpen.value).toBe(false)
    expect(trials.plan.value).toBeNull()
    expect(trials.activeHead.value).toBeNull()
    expect(trials.loadingPlan.value).toBe(false)

    const defB = deferred<{ ok: true; data: DesignLoadedRecord }>()
    const { trials: trials2 } = mount({
      load: async () => defB.promise,
    })
    const pB = trials2.openTrialForDesign(DESIGN_B)
    trials2.closeDrawer()
    defB.reject(new Error('closed drawer reject'))
    await pB

    expect(trials2.drawerOpen.value).toBe(false)
    expect(trials2.plan.value).toBeNull()
    expect(trials2.errorMessage.value).toBe('')
  })

  it('R04: late cancelled run completion cannot override new design review', async () => {
    const entered = deferred<void>()
    const release = deferred<void>()
    const onDestroy = vi.fn()

    const { trials } = mount({
      load: async (_s, id) => makeLoadedOk(id),
      createTransport: makeControlledTransportFactory({
        onDestroy,
        onExecuteStep: async (_req, runDefault) => {
          entered.resolve()
          await release.promise
          return runDefault()
        },
      }),
    })

    await trials.openTrialForDesign(DESIGN_A)
    trials.setHumanConfirmed(true)
    const oldRun = trials.startTrial()
    await entered.promise

    await trials.openTrialForDesign(DESIGN_B)
    expect(trials.plan.value?.designId).toBe(DESIGN_B)
    expect(trials.phase.value).toBe('review')
    expect(onDestroy).toHaveBeenCalledTimes(1)

    release.resolve()
    await oldRun

    expect(trials.plan.value?.designId).toBe(DESIGN_B)
    expect(trials.phase.value).toBe('review')
    expect(trials.lastSummary.value).toBeNull()
    expect(trials.submitting.value).toBe(false)
  })

  it('clears state on A->B->A, same-operator origin/tenant change, epoch changes, auth loss, gate toggle, and route leave', async () => {
    const { trials, trustedScope, scopeEpoch, telemetryEpoch, activeRoute } = mount({
      load: async (_s, id) => makeLoadedOk(id),
    })

    // A -> B -> A clears previous sentinel
    await trials.openTrialForDesign(DESIGN_A)
    trials.updateRawInput('rawCsv', 'SENTINEL_1')
    trustedScope.value = makeTrustedScope('op-b')
    await nextTick()
    expect(trials.plan.value).toBeNull()
    expect(trials.rawInputs.value).toEqual({})

    trustedScope.value = makeTrustedScope('op-a')
    await nextTick()
    expect(trials.plan.value).toBeNull()

    // Same operator, different origin
    await trials.openTrialForDesign(DESIGN_A, )
    trustedScope.value = makeTrustedScope('op-a', { origin: 'https://other.example.test' })
    await nextTick()
    expect(trials.plan.value).toBeNull()

    // Same scopeKey, connectionVersion change
    trustedScope.value = makeTrustedScope('op-a')
    await nextTick()
    await trials.openTrialForDesign(DESIGN_A)
    trustedScope.value = makeTrustedScope('op-a', { connectionVersion: 2 })
    await nextTick()
    expect(trials.plan.value).toBeNull()

    // Same scopeKey, accountEpoch / authEpoch / scopeEpoch / telemetryEpoch change
    await trials.openTrialForDesign(DESIGN_A)
    trustedScope.value = makeTrustedScope('op-a', { connectionVersion: 2, accountEpoch: 1 })
    await nextTick()
    expect(trials.plan.value).toBeNull()

    await trials.openTrialForDesign(DESIGN_A)
    trustedScope.value = makeTrustedScope('op-a', { connectionVersion: 2, accountEpoch: 1, authEpoch: 1 })
    await nextTick()
    expect(trials.plan.value).toBeNull()

    await trials.openTrialForDesign(DESIGN_A)
    scopeEpoch.value += 1
    await nextTick()
    expect(trials.plan.value).toBeNull()

    await trials.openTrialForDesign(DESIGN_A)
    telemetryEpoch.value = 'te-2'
    await nextTick()
    expect(trials.plan.value).toBeNull()

    // Auth loss -> re-login same account
    await trials.openTrialForDesign(DESIGN_A)
    trustedScope.value = null
    await nextTick()
    expect(trials.plan.value).toBeNull()
    trustedScope.value = makeTrustedScope('op-a', { connectionVersion: 2, accountEpoch: 1, authEpoch: 1 })
    await nextTick()
    expect(trials.plan.value).toBeNull()

    // Gate OFF -> ON
    await trials.openTrialForDesign(DESIGN_A)
    setKnowledgeOceanTrialsEnabled(false)
    await nextTick()
    expect(trials.plan.value).toBeNull()
    setKnowledgeOceanTrialsEnabled(true)
    await nextTick()
    expect(trials.plan.value).toBeNull()

    // Route leave
    await trials.openTrialForDesign(DESIGN_A)
    activeRoute.value = '/workspace'
    await nextTick()
    expect(trials.plan.value).toBeNull()
    expect(trials.drawerOpen.value).toBe(false)
  })

  it('survives 20x open/close cycles with zero retained state and ignores post-unmount async completions', async () => {
    const defLate = deferred<{ ok: true; data: DesignLoadedRecord }>()
    const { trials, unmount } = mount({
      load: async (_s, id) => {
        if (id === 'kd_late_unmount') return defLate.promise
        return makeLoadedOk(id)
      },
    })

    for (let i = 0; i < 20; i += 1) {
      await trials.openTrialForDesign(`kd_cycle_${i}`)
      trials.updateRawInput('rawCsv', `SENTINEL_CYCLE_${i}`)
      trials.closeDrawer()
      expect(trials.drawerOpen.value).toBe(false)
      expect(trials.plan.value).toBeNull()
      expect(trials.rawInputs.value).toEqual({})
      expect(trials.activeHead.value).toBeNull()
    }

    const lateOpen = trials.openTrialForDesign('kd_late_unmount')
    unmount()
    defLate.resolve(makeLoadedOk('kd_late_unmount'))
    await lateOpen
    expect(trials.plan.value).toBeNull()
    expect(trials.drawerOpen.value).toBe(false)
  })
})
