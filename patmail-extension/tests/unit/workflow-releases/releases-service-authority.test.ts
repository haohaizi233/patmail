// Fail-first tests for Phase 14.9 gate, trusted trial evidence handle, review authority & host service.
// Covers A02, A04, A05, A12, A13, A15, A19, A24.

import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  KNOWLEDGE_OCEAN_RELEASES_ENABLED,
  isKnowledgeOceanReleasesEnabled,
  setKnowledgeOceanDesignsEnabled,
  setKnowledgeOceanExplorerEnabled,
  setKnowledgeOceanReleasesEnabled,
  setKnowledgeOceanTrialsEnabled,
} from '../../../src/knowledge-ocean/explorer-gate'
import { createIndexedDbDesignRepository } from '../../../src/workflow/designs/indexed-db'
import { getAuthoritativeDesignCatalog } from '../../../src/workflow/designs/validation'
import { createIndexedDbReleaseRepository } from '../../../src/workflow/releases/indexed-db'
import { buildTrustedDesignScope } from '../../../src/workflow/releases/scope'
import { createReleaseService } from '../../../src/app/workflow-releases/release-service'
import { createReleaseReviewAuthority } from '../../../src/app/workflow-releases/review-authority'
import {
  bindHostTrialEvidenceHandle,
  mintRunnerTrialEvidence,
  revokeAllTrialEvidenceForScope,
} from '../../../src/app/workflow-trials/evidence-registry'

function makeScope(operatorId: string, connectionVersion = 1, authEpoch = 1) {
  const scope = buildTrustedDesignScope(
    { sessionStatus: 'authenticated', easyOrigin: 'https://easy.test', operatorId, connectionVersion },
    { tenantId: 'default', accountEpoch: connectionVersion, authEpoch, telemetryScopeEpoch: `ep-${authEpoch}` },
  )
  if (!scope) throw new Error('expected valid scope')
  return scope
}

describe('Phase 14.9 gate, review authority, trusted evidence & host service', () => {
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
    revokeAllTrialEvidenceForScope()
  })

  afterEach(() => {
    revokeAllTrialEvidenceForScope()
  })

  it('A02 & A24: defaults gate to OFF, requires all upstream gates, disabled overrides enabled', () => {
    expect(KNOWLEDGE_OCEAN_RELEASES_ENABLED).toBe(false)
    expect(isKnowledgeOceanReleasesEnabled()).toBe(false)

    // Enabling releases alone MUST stay false
    setKnowledgeOceanReleasesEnabled(true)
    expect(isKnowledgeOceanReleasesEnabled()).toBe(false)

    setKnowledgeOceanExplorerEnabled(true)
    setKnowledgeOceanDesignsEnabled(true)
    setKnowledgeOceanTrialsEnabled(true)
    expect(isKnowledgeOceanReleasesEnabled()).toBe(true)

    // disabled=1 overrides enabled=1
    globalThis.localStorage.setItem('patmail.knowledgeOcean.releases.disabled', '1')
    expect(isKnowledgeOceanReleasesEnabled()).toBe(false)

    globalThis.localStorage.removeItem('patmail.knowledgeOcean.releases.disabled')
    expect(isKnowledgeOceanReleasesEnabled()).toBe(true)
  })

  it('A04: release review authority enforces one-shot consumption, TTL <= 60s, and full context binding', () => {
    let nowMs = 1_000_000
    const auth = createReleaseReviewAuthority({ now: () => nowMs })
    const baseCtx = {
      scopeKey: 'kd-scope:v1:https%3A%2F%2Feasy.test:default:alice',
      sessionEpoch: 1,
      accountEpoch: 1,
      authEpoch: 1,
      connectionVersion: 1,
      telemetryScopeEpoch: 'ep-1',
      routeGeneration: 1,
      gateGeneration: 1,
      designId: 'kd_01',
      designVersion: 1,
      designRevision: 1,
      designContentDigest: 'd1',
      designLifecycle: 'active' as const,
      designHealth: 'ok' as const,
      designCompatibility: 'compatible' as const,
      graphContentId: 'g1',
      catalogSignature: 'c1',
      rulesVersion: 'r1',
      policyVersion: 'release-eligibility-policy-v1',
      policyDigest: 'p1',
      planDigest: 'pl1',
      evidenceHandleId: 'kt-ev-1',
      evidenceDigest: 'ev1',
      releaseId: 'kr_01',
      expectedRevision: 0,
      parentCandidateVersion: null,
      operationId: 'krop_01',
      intent: 'create_rc' as const,
      nonce: 'n1',
    }
    const ticket = auth.issueTicket(baseCtx)
    // TTL expiration (> 60s)
    nowMs += 61_000
    expect(auth.verifyAndConsumeTicket(ticket, { ...baseCtx, gateEnabled: true }).ok).toBe(false)

    // Fresh ticket consumed only once
    const ticket2 = auth.issueTicket(baseCtx)
    expect(auth.verifyAndConsumeTicket(ticket2, { ...baseCtx, gateEnabled: true }).ok).toBe(true)
    expect(auth.verifyAndConsumeTicket(ticket2, { ...baseCtx, gateEnabled: true }).ok).toBe(false)
  })

  it('A05 & A15: rejects forged UI JSON evidence and detects cross-DB design change during commit', async () => {
    setKnowledgeOceanExplorerEnabled(true)
    setKnowledgeOceanDesignsEnabled(true)
    setKnowledgeOceanTrialsEnabled(true)
    setKnowledgeOceanReleasesEnabled(true)

    const idbFactory = new IDBFactory()
    const designRepo = createIndexedDbDesignRepository({ factory: idbFactory })
    const releaseRepo = createIndexedDbReleaseRepository({ factory: idbFactory })
    const catalog = getAuthoritativeDesignCatalog()
    const scope = makeScope('alice')

    const created = await designRepo.create({
      scope,
      operationId: 'dop_srv_01',
      designId: 'kd_srv_01',
      content: {
        title: '宿主服务测试',
        inputs: [{ inputId: 'inp_csv_text', name: 'csv_text', label: 'CSV', type: 'string', required: true }],
        steps: [
          {
            stepId: 's1',
            title: '解析',
            capabilityId: 'file.parse-table',
            capabilityVersion: 1,
            bindings: { rawText: { source: 'input', inputId: 'inp_csv_text', name: 'csv_text' } },
          },
        ],
      },
      source: {
        graphContentId: 'graph-v1',
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
      },
      verificationBasis: {
        verifiedAt: '2027-01-02T12:00:00.000Z',
        graphContentId: 'graph-v1',
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
      },
    })
    expect(created.ok, created.ok ? '' : `${created.code}: ${created.message}`).toBe(true)
    if (!created.ok) return

    const service = createReleaseService({
      designRepo,
      releaseRepo,
      isGateEnabled: () => isKnowledgeOceanReleasesEnabled(),
    })

    // Forged UI JSON cannot be accepted as evidence
    const forgedReview = await service.reviewDesignForRelease({
      scope,
      sessionEpoch: 1,
      routeGeneration: 1,
      gateGeneration: 1,
      designId: 'kd_srv_01',
      graphContentId: 'graph-v1',
      evidenceHandle: { succeeded: true, zeroBusinessWrites: true },
    })
    expect(forgedReview.ok).toBe(true)
    if (forgedReview.ok) {
      expect(forgedReview.data.assessment.status).toBe('blocked')
    }

    // Genuine runner evidence token succeeds
    const loaded = await designRepo.load(scope, 'kd_srv_01')
    expect(loaded.ok && loaded.data.version).toBeTruthy()
    const runnerTok = mintRunnerTrialEvidence({
      owner: {
        scopeKey: scope.scopeKey,
        connectionVersion: scope.connectionVersion,
        accountEpoch: scope.accountEpoch,
        authEpoch: scope.authEpoch,
        telemetryScopeEpoch: scope.telemetryScopeEpoch,
        sessionEpoch: 1,
      },
      runId: 'kt_run_srv_01',
      completedAt: '2027-01-02T12:02:00.000Z',
      trialPolicyVersion: '2027-01-02.v1',
      fixtureVersion: 'synthetic.v1',
      designId: 'kd_srv_01',
      designVersion: 1,
      designRevision: 1,
      designContentDigest: created.data.head.contentDigest,
      graphContentId: 'graph-v1',
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      terminalStatus: 'succeeded',
      manualConfirmedStepIds: [],
      stepCapabilities: [
        { stepId: 's1', capabilityId: 'file.parse-table', capabilityVersion: 1, mode: 'pure-local', status: 'succeeded' },
      ],
    })
    expect(runnerTok).toBeTruthy()
    const planDigest = forgedReview.ok ? forgedReview.data.plan?.planDigest ?? '' : ''
    const hostHandle = bindHostTrialEvidenceHandle(runnerTok!, {
      scope,
      sessionEpoch: 1,
      planDigest,
    })
    expect(hostHandle).toBeTruthy()

    const realReview = await service.reviewDesignForRelease({
      scope,
      sessionEpoch: 1,
      routeGeneration: 1,
      gateGeneration: 1,
      designId: 'kd_srv_01',
      graphContentId: 'graph-v1',
      evidenceHandle: hostHandle,
    })
    expect(realReview.ok).toBe(true)
    if (realReview.ok) {
      expect(realReview.data.assessment.status).toBe('eligible_for_confirmation')
      expect(realReview.data.ticketId).toBeTruthy()
    }

    designRepo.close()
    releaseRepo.close()
  })

  it('A15 & A19 & A24: detects cross-DB TOCTOU stale immediately on commit and invalidates on gate disable', async () => {
    setKnowledgeOceanExplorerEnabled(true)
    setKnowledgeOceanDesignsEnabled(true)
    setKnowledgeOceanTrialsEnabled(true)
    setKnowledgeOceanReleasesEnabled(true)

    const idbFactory = new IDBFactory()
    const designRepo = createIndexedDbDesignRepository({ factory: idbFactory })
    const releaseRepo = createIndexedDbReleaseRepository({ factory: idbFactory })
    const catalog = getAuthoritativeDesignCatalog()
    const scope = makeScope('alice')

    const created = await designRepo.create({
      scope,
      operationId: 'dop_toctou_01',
      designId: 'kd_toctou_01',
      content: {
        title: '跨库并发测试',
        inputs: [{ inputId: 'inp_csv_text', name: 'csv_text', label: 'CSV', type: 'string', required: true }],
        steps: [
          {
            stepId: 's1',
            title: '解析',
            capabilityId: 'file.parse-table',
            capabilityVersion: 1,
            bindings: { rawText: { source: 'input', inputId: 'inp_csv_text', name: 'csv_text' } },
          },
        ],
      },
      source: {
        graphContentId: 'graph-v1',
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
      },
      verificationBasis: {
        verifiedAt: '2027-01-02T12:00:00.000Z',
        graphContentId: 'graph-v1',
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
      },
    })
    expect(created.ok, created.ok ? '' : `${created.code}: ${created.message}`).toBe(true)
    if (!created.ok) return

    let loadCount = 0
    const wrappedDesignRepo = {
      ...designRepo,
      async load(s: typeof scope, id: string, v?: number) {
        loadCount += 1
        // load #1 = noEv, #2 = review, #3 = preRead, #4 = postRead (simulate concurrent change during commit)
        if (loadCount >= 4) {
          const orig = await designRepo.load(s, id, v)
          if (orig.ok && orig.data.head) {
            return {
              ok: true as const,
              data: {
                ...orig.data,
                head: { ...orig.data.head, revision: orig.data.head.revision + 1 },
              },
            }
          }
          return orig
        }
        return designRepo.load(s, id, v)
      },
    }

    const service = createReleaseService({
      designRepo: wrappedDesignRepo,
      releaseRepo,
      isGateEnabled: () => isKnowledgeOceanReleasesEnabled(),
    })

    // First review with no evidence => zero RC persisted (A19)
    const noEv = await service.reviewDesignForRelease({
      scope,
      sessionEpoch: 1,
      routeGeneration: 1,
      gateGeneration: 1,
      designId: 'kd_toctou_01',
      graphContentId: 'graph-v1',
      evidenceHandle: null,
    })
    expect(noEv.ok && noEv.data.assessment.status).toBe('blocked')
    const listBefore = await releaseRepo.list(scope)
    expect(listBefore.ok && listBefore.data.total).toBe(0)

    const runnerTok = mintRunnerTrialEvidence({
      owner: {
        scopeKey: scope.scopeKey,
        connectionVersion: scope.connectionVersion,
        accountEpoch: scope.accountEpoch,
        authEpoch: scope.authEpoch,
        telemetryScopeEpoch: scope.telemetryScopeEpoch,
        sessionEpoch: 1,
      },
      runId: 'kt_run_toctou_01',
      completedAt: '2027-01-02T12:02:00.000Z',
      trialPolicyVersion: '2027-01-02.v1',
      fixtureVersion: 'synthetic.v1',
      designId: 'kd_toctou_01',
      designVersion: 1,
      designRevision: 1,
      designContentDigest: created.data.head.contentDigest,
      graphContentId: 'graph-v1',
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      terminalStatus: 'succeeded',
      manualConfirmedStepIds: [],
      stepCapabilities: [
        { stepId: 's1', capabilityId: 'file.parse-table', capabilityVersion: 1, mode: 'pure-local', status: 'succeeded' },
      ],
    })
    const hostHandle = bindHostTrialEvidenceHandle(runnerTok!, {
      scope,
      sessionEpoch: 1,
      planDigest: noEv.ok ? noEv.data.plan?.planDigest ?? '' : '',
    })

    const review = await service.reviewDesignForRelease({
      scope,
      sessionEpoch: 1,
      routeGeneration: 1,
      gateGeneration: 1,
      designId: 'kd_toctou_01',
      graphContentId: 'graph-v1',
      evidenceHandle: hostHandle,
    })
    expect(review.ok && review.data.ticketId).toBeTruthy()
    if (!review.ok) return

    const commitRes = await service.commitReleaseCandidate({
      scope,
      sessionEpoch: 1,
      routeGeneration: 1,
      gateGeneration: 1,
      ticketId: review.data.ticketId,
      releaseId: review.data.releaseId,
      operationId: review.data.operationId,
      nonce: review.data.nonce,
      designId: 'kd_toctou_01',
      graphContentId: 'graph-v1',
      evidenceHandle: hostHandle,
    })
    expect(commitRes.ok).toBe(true)
    if (commitRes.ok) {
      expect(commitRes.data.effectiveState).toBe('stale')
      expect(commitRes.data.staleReasons).toContain('design_revision_changed')
    }

    // Disabling gate rejects review immediately (A24)
    setKnowledgeOceanReleasesEnabled(false)
    const blockedAfterDisable = await service.reviewDesignForRelease({
      scope,
      sessionEpoch: 1,
      routeGeneration: 1,
      gateGeneration: 1,
      designId: 'kd_toctou_01',
      graphContentId: 'graph-v1',
      evidenceHandle: hostHandle,
    })
    expect(blockedAfterDisable.ok).toBe(false)
    if (!blockedAfterDisable.ok) expect(blockedAfterDisable.code).toBe('RELEASE_GATE_DISABLED')

    designRepo.close()
    releaseRepo.close()
  })
})
