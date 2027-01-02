// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { useEnterpriseReleaseControl } from '../../../src/app/enterprise-control/useEnterpriseReleaseControl'
import {
  setKnowledgeOceanDesignsEnabled,
  setKnowledgeOceanEnterpriseApprovalEnabled,
  setKnowledgeOceanExplorerEnabled,
  setKnowledgeOceanReleasesEnabled,
  setKnowledgeOceanSyntheticAuthEnabled,
  setKnowledgeOceanTrialsEnabled,
} from '../../../src/knowledge-ocean/explorer-gate'
import type { TrustedDesignScope } from '../../../src/workflow/designs/scope'
import { SYNTHETIC_AUTH_PURPOSE } from '../../../src/workflow/enterprise-control/contracts'

const SCOPE_A: TrustedDesignScope = {
  scopeKey: 'easy:test:actor_a',
  tenantId: 'test',
  origin: 'http://127.0.0.1:8888',
  operatorId: 'actor_a',
  accountEpoch: 1,
  authEpoch: 1,
  telemetryScopeEpoch: '',
  connectionVersion: 1,
}

const SCOPE_B: TrustedDesignScope = {
  scopeKey: 'easy:test:actor_b',
  tenantId: 'test',
  origin: 'http://127.0.0.1:8888',
  operatorId: 'actor_b',
  accountEpoch: 2,
  authEpoch: 2,
  telemetryScopeEpoch: '',
  connectionVersion: 2,
}

function makeCaps(orgId = 'org-alpha') {
  return {
    schemaVersion: 1,
    controlEnabled: true,
    syntheticAuthEnabled: true,
    productionExecutionEnabled: false,
    organizationId: orgId,
    gateEpoch: 1,
    policyRevision: 1,
    policyDigest: `ec-policy:${'a'.repeat(64)}`,
    requiredApprovals: 1,
    authTtlSeconds: 120,
    allowedCapabilities: [{ id: 'file.parse-table', version: 1 }],
    permissions: ['ocean_release:read', 'ocean_release:submit'],
  }
}

const memStore = new Map<string, string>()
const fakeLocalStorage = {
  getItem: (k: string) => memStore.get(k) ?? null,
  setItem: (k: string, v: string) => { memStore.set(k, String(v)) },
  removeItem: (k: string) => { memStore.delete(k) },
  clear: () => { memStore.clear() },
  key: (i: number) => [...memStore.keys()][i] ?? null,
  get length() { return memStore.size },
}
Object.defineProperty(globalThis, 'localStorage', { value: fakeLocalStorage, configurable: true, writable: true })

describe('useEnterpriseReleaseControl async fencing & memory-only token isolation', () => {
  beforeEach(() => {
    memStore.clear()
    vi.restoreAllMocks()
  })

  afterEach(() => {
    memStore.clear()
  })

  it('makes zero network calls when gate is default OFF and keeps productionExecutionEnabled false', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const ctrl = useEnterpriseReleaseControl({
      trustedScope: ref<TrustedDesignScope | null>(SCOPE_A),
      scopeEpoch: ref(1),
      telemetryEpoch: ref('t1'),
      activeRoute: ref('/workflow'),
    })
    expect(ctrl.enterpriseApprovalEnabled.value).toBe(false)
    expect(ctrl.productionExecutionEnabled.value).toBe(false)
    ctrl.configureSession({ baseUrl: 'http://127.0.0.1:8790', clientToken: 'pocs_secret_1' })
    await ctrl.refreshStatus()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('discards stale slow response when superseded by fast request and clears token on A->B switch', async () => {
    setKnowledgeOceanExplorerEnabled(true)
    setKnowledgeOceanDesignsEnabled(true)
    setKnowledgeOceanTrialsEnabled(true)
    setKnowledgeOceanReleasesEnabled(true)
    setKnowledgeOceanEnterpriseApprovalEnabled(true)
    setKnowledgeOceanSyntheticAuthEnabled(true)

    const scopeRef = ref<TrustedDesignScope | null>(SCOPE_A)
    const scopeEpoch = ref(1)
    const telemetryEpoch = ref('t1')
    const activeRoute = ref('/workflow')

    let resolveSlow!: (r: Response) => void
    let callNum = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      callNum += 1
      const sUrl = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
      if (callNum === 1 && sUrl.includes('/capabilities')) {
        return new Promise<Response>(res => {
          resolveSlow = res
        })
      }
      if (sUrl.includes('/capabilities')) {
        return new Response(JSON.stringify(makeCaps('org-fast')), { status: 200 })
      }
      if (sUrl.includes('/submissions')) {
        return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 })
      }
      if (sUrl.includes('/authorizations/redeem')) {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            kind: 'ocean-authorization-receipt',
            receiptId: 'ear_test_001',
            grantId: 'eau_test_001',
            organizationId: 'org-fast',
            subjectActorId: 'usr_a',
            installationId: 'inst_01',
            submissionId: 'ers_test_001',
            submissionRevision: 1,
            artifactDigest: `ec-artifact:${'b'.repeat(64)}`,
            purpose: SYNTHETIC_AUTH_PURPOSE,
            receiptKind: 'synthetic_authorization_validation',
            executionOccurred: false,
            executorInvocations: 0,
            operationId: 'op_01',
            receiptDigest: `ec-receipt:${'c'.repeat(64)}`,
            redeemedAt: '2027-01-03T00:00:00Z',
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    })

    const ctrl = useEnterpriseReleaseControl({ trustedScope: scopeRef, scopeEpoch, telemetryEpoch, activeRoute })
    ctrl.configureSession({ baseUrl: 'http://127.0.0.1:8790', clientToken: 'pocs_mem_only_tok' })

    const pSlow = ctrl.refreshStatus()
    const pFast = ctrl.refreshStatus()
    await pFast
    expect(ctrl.capabilities.value?.organizationId).toBe('org-fast')

    resolveSlow(new Response(JSON.stringify(makeCaps('org-slow')), { status: 200 }))
    await pSlow
    // Slow A response MUST NOT overwrite fast B response
    expect(ctrl.capabilities.value?.organizationId).toBe('org-fast')

    // Synthetic redemption never stores token in localStorage
    const rec = await ctrl.redeemSyntheticToken({
      token: 'eyJhbGciOiJFUzI1NiJ9.e30.sig',
      installationId: 'inst_01',
      operationId: 'op_01',
    })
    expect(rec?.executionOccurred).toBe(false)
    expect(rec?.executorInvocations).toBe(0)
    expect(JSON.stringify(localStorage)).not.toContain('pocs_mem_only_tok')
    expect(JSON.stringify(localStorage)).not.toContain('eyJhbGciOiJFUzI1NiJ9')

    // Account A -> B clears all enterprise state synchronously
    scopeRef.value = SCOPE_B
    scopeEpoch.value = 2
    await Promise.resolve()
    expect(ctrl.capabilities.value).toBeNull()
    expect(ctrl.lastReceipt.value).toBeNull()
    expect(ctrl.drawerOpen.value).toBe(false)
  })
})
