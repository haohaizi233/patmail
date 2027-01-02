// Unit tests for Phase 14.9 composable deferred race fencing (A13) and release graph locate ownership (A22).

import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { effectScope, ref, nextTick } from 'vue'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  setKnowledgeOceanDesignsEnabled,
  setKnowledgeOceanExplorerEnabled,
  setKnowledgeOceanReleasesEnabled,
  setKnowledgeOceanTrialsEnabled,
} from '../../../src/knowledge-ocean/explorer-gate'
import { computeDesignContentDigest } from '../../../src/workflow/designs/codec'
import type { DesignHead, DesignVersion } from '../../../src/workflow/designs/contracts'
import type { DesignRepository } from '../../../src/workflow/designs/repository'
import { getAuthoritativeDesignCatalog } from '../../../src/workflow/designs/validation'
import { createIndexedDbReleaseRepository } from '../../../src/workflow/releases/indexed-db'
import { buildTrustedDesignScope } from '../../../src/workflow/releases/scope'
import { useDesignReleases } from '../../../src/app/composables/useDesignReleases'

function makeScope(operatorId: string, connVer = 1) {
  const s = buildTrustedDesignScope(
    { sessionStatus: 'authenticated', easyOrigin: 'https://easy.test', operatorId, connectionVersion: connVer },
    { tenantId: 'default', accountEpoch: connVer, authEpoch: connVer, telemetryScopeEpoch: `ep-${connVer}` },
  )
  if (!s) throw new Error('expected valid scope')
  return s
}

function makeHeadAndVersion(scopeKey: string, designId: string, title: string) {
  const catalog = getAuthoritativeDesignCatalog()
  const content = {
    title,
    inputs: [{ inputId: 'inp_csv', name: 'csv', label: 'CSV', type: 'string' as const, required: true }],
    steps: [
      {
        stepId: 's1',
        title: '解析',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        bindings: { rawText: { source: 'input' as const, inputId: 'inp_csv', name: 'csv' } },
      },
    ],
  }
  const contentDigest = computeDesignContentDigest(content)
  const head: DesignHead = {
    schemaVersion: 1,
    kind: 'ocean-design',
    scopeKey,
    designId,
    title,
    description: '',
    lifecycle: 'active',
    headVersion: 1,
    revision: 1,
    contentDigest,
    stepCount: 1,
    inputCount: 1,
    capabilityIds: ['file.parse-table'],
    compatibilityStatus: 'compatible',
    createdAt: '2027-01-02T12:00:00.000Z',
    updatedAt: '2027-01-02T12:00:00.000Z',
  }
  const version: DesignVersion = {
    schemaVersion: 1,
    scopeKey,
    designId,
    version: 1,
    parentVersion: null,
    intent: 'create',
    createdAt: '2027-01-02T12:00:00.000Z',
    contentDigest,
    content,
    source: {
      graphContentId: 'graph-v1',
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
    },
  }
  return { head, version }
}

describe('Phase 14.9 composable deferred fencing (A13) & graph locate target (A22)', () => {
  beforeEach(() => {
    const store = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v))
        },
        removeItem: (k: string) => {
          store.delete(k)
        },
        clear: () => {
          store.clear()
        },
      },
    })
    setKnowledgeOceanExplorerEnabled(true)
    setKnowledgeOceanDesignsEnabled(true)
    setKnowledgeOceanTrialsEnabled(true)
    setKnowledgeOceanReleasesEnabled(true)
  })

  it('A13: slow load A cannot overwrite fast load B, and switching A -> B clears all review & locate state', async () => {
    const scopeA = makeScope('alice', 1)
    const scopeB = makeScope('bob', 2)
    const dataA = makeHeadAndVersion(scopeA.scopeKey, 'kd_slow_a', '慢速设计 A')
    const dataB = makeHeadAndVersion(scopeA.scopeKey, 'kd_fast_b', '快速设计 B')

    let resolveA!: (v: Awaited<ReturnType<DesignRepository['load']>>) => void
    const deferredA = new Promise<Awaited<ReturnType<DesignRepository['load']>>>(r => {
      resolveA = r
    })

    const fakeDesignRepo: Partial<DesignRepository> = {
      load(_s, id) {
        if (id === 'kd_slow_a') return deferredA
        return Promise.resolve({ ok: true, data: { head: dataB.head, version: dataB.version, health: { status: 'ok' } } })
      },
    }
    const releaseRepo = createIndexedDbReleaseRepository({ factory: new IDBFactory() })
    const trustedScope = ref(scopeA)
    const scopeEpoch = ref(1)
    const telemetryEpoch = ref('ep-1')
    const activeRoute = ref('/workflow')

    const eff = effectScope()
    const releases = eff.run(() =>
      useDesignReleases({
        trustedScope,
        scopeEpoch,
        telemetryEpoch,
        activeRoute,
        designRepo: fakeDesignRepo as DesignRepository,
        releaseRepo,
        currentGraphContentId: ref('graph-v1'),
      }),
    )!

    // Start slow load A, then fast load B
    const pA = releases.openReviewForDesign(dataA.head)
    const pB = releases.openReviewForDesign(dataB.head)
    await pB
    expect(releases.activeHead.value?.designId).toBe('kd_fast_b')

    // Late resolve of A MUST NOT overwrite B
    resolveA({ ok: true, data: { head: dataA.head, version: dataA.version, health: { status: 'ok' } } })
    await pA
    expect(releases.activeHead.value?.designId).toBe('kd_fast_b')

    // A22: buildReleaseGraphLocateTarget yields independent release-review target
    const locateTarget = releases.buildReleaseGraphLocateTarget('s1')
    expect(locateTarget?.mode).toBe('release-review')
    expect(locateTarget?.designId).toBe('kd_fast_b')
    expect(locateTarget?.focusStepId).toBe('s1')

    // Account switch A -> B immediately clears review state & closes drawer
    trustedScope.value = scopeB
    await nextTick()
    expect(releases.reviewOpen.value).toBe(false)
    expect(releases.activeHead.value).toBeNull()
    expect(releases.assessment.value).toBeNull()

    eff.stop()
    releaseRepo.close()
  })
})
