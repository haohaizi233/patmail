// Phase 14.9-R fail-first remediation tests covering R01–R09.
// Written against baseline 636d0882 BEFORE production fixes so every defect reproduces cleanly.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it, vi } from 'vitest'
import { ref, nextTick } from 'vue'
import { useDesignReleases } from '../../../src/app/composables/useDesignReleases'
import { createReleaseReviewAuthority } from '../../../src/app/workflow-releases/review-authority'
import { createReleaseService } from '../../../src/app/workflow-releases/release-service'
import {
  bindHostTrialEvidenceHandle,
  mintRunnerTrialEvidence,
  resolveTrustedTrialEvidenceHandle,
  revokeAllTrialEvidenceForScope,
} from '../../../src/app/workflow-trials/evidence-registry'
import { setKnowledgeOceanReleasesEnabled, setKnowledgeOceanDesignsEnabled, setKnowledgeOceanTrialsEnabled } from '../../../src/knowledge-ocean/explorer-gate'
import { computeDesignContentDigest } from '../../../src/workflow/designs/codec'
import type { DesignContentV1, DesignHead, DesignVersion } from '../../../src/workflow/designs/contracts'
import type { DesignRepository } from '../../../src/workflow/designs/repository'
import { getAuthoritativeDesignCatalog } from '../../../src/workflow/designs/validation'
import { buildQualificationPlan } from '../../../src/workflow/releases/candidate-plan'
import {
  decodeReleaseHead,
  decodeReleaseReceipt,
  decodeReleaseTransitionEvent,
  decodeReleaseVersionRecord,
} from '../../../src/workflow/releases/codec'
import {
  RELEASE_MATRIX_VERSION,
  type ReleaseHead,
} from '../../../src/workflow/releases/contracts'
import {
  assessReleaseEligibility,
  computeLiveReleaseEffectiveState,
} from '../../../src/workflow/releases/eligibility'
import {
  buildPersistedTrialEvidenceSummary,
  validatePersistedEvidenceSummary,
} from '../../../src/workflow/releases/evidence'
import { createIndexedDbReleaseRepository } from '../../../src/workflow/releases/indexed-db'
import { getReleaseEligibilityPolicy } from '../../../src/workflow/releases/policy'
import type { ReleaseRepository } from '../../../src/workflow/releases/repository'
import { buildTrustedDesignScope } from '../../../src/workflow/releases/scope'
import { TRIAL_FIXTURE_VERSION, TRIAL_POLICY_VERSION } from '../../../src/workflow/trials/contracts'

const scopeA = buildTrustedDesignScope(
  { sessionStatus: 'authenticated', easyOrigin: 'https://easy.test', operatorId: 'op-a', connectionVersion: 1 },
  { tenantId: 'default', accountEpoch: 1, authEpoch: 1, telemetryScopeEpoch: 't1' },
)!
const scopeB = buildTrustedDesignScope(
  { sessionStatus: 'authenticated', easyOrigin: 'https://easy.test', operatorId: 'op-b', connectionVersion: 2 },
  { tenantId: 'default', accountEpoch: 2, authEpoch: 2, telemetryScopeEpoch: 't2' },
)!

const catalog = getAuthoritativeDesignCatalog()
const policy = getReleaseEligibilityPolicy()
const graphContentId = 'ko-graph-r01-v1'

const validContent: DesignContentV1 = {
  title: 'R149 测试纯链',
  inputs: [{ inputId: 'inp_csv', name: 'csv', label: 'CSV', type: 'string', required: true }],
  steps: [
    {
      stepId: 's1',
      title: '解析 CSV',
      capabilityId: 'file.parse-table',
      capabilityVersion: 1,
      bindings: { rawText: { source: 'input', inputId: 'inp_csv', name: 'csv' } },
    },
  ],
}
const validDigest = computeDesignContentDigest(validContent)
const validHead: DesignHead = {
  schemaVersion: 1,
  kind: 'ocean-design',
  scopeKey: scopeA.scopeKey,
  designId: 'kd_r149_a',
  title: validContent.title,
  description: '',
  lifecycle: 'active',
  headVersion: 1,
  revision: 1,
  contentDigest: validDigest,
  stepCount: 1,
  inputCount: 1,
  capabilityIds: ['file.parse-table'],
  compatibilityStatus: 'compatible',
  createdAt: '2027-01-02T12:00:00.000Z',
  updatedAt: '2027-01-02T12:00:00.000Z',
}
const validVersion: DesignVersion = {
  schemaVersion: 1,
  scopeKey: scopeA.scopeKey,
  designId: validHead.designId,
  version: 1,
  parentVersion: null,
  intent: 'create',
  createdAt: validHead.createdAt,
  contentDigest: validDigest,
  content: validContent,
  source: {
    graphContentId,
    catalogSignature: catalog.registrySignature,
    rulesVersion: catalog.rulesVersion,
  },
}

function getValidPlan() {
  const res = buildQualificationPlan({
    content: validContent,
    catalogSignature: catalog.registrySignature,
    rulesVersion: catalog.rulesVersion,
    graphContentId,
    policy,
  })
  expect(res.ok && res.plan).toBeTruthy()
  return res.plan!
}

function makeValidEvidence(planDigest: string) {
  return {
    scopeKey: scopeA.scopeKey,
    runId: 'kt_r149_01',
    completedAt: '2027-01-02T12:01:00.000Z',
    trialPolicyVersion: TRIAL_POLICY_VERSION,
    fixtureVersion: TRIAL_FIXTURE_VERSION,
    matrixVersion: RELEASE_MATRIX_VERSION,
    designId: validHead.designId,
    designVersion: 1,
    designRevision: 1,
    designContentDigest: validDigest,
    planDigest,
    graphContentId,
    catalogSignature: catalog.registrySignature,
    rulesVersion: catalog.rulesVersion,
    terminalStatus: 'succeeded' as const,
    manualConfirmedStepIds: [],
    stepCapabilities: [
      {
        stepId: 's1',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        mode: 'pure-local' as const,
        status: 'succeeded' as const,
      },
    ],
  }
}

function makeDesignRepo(head: DesignHead = validHead, version: DesignVersion = validVersion): DesignRepository {
  return {
    load: vi.fn(() =>
      Promise.resolve({ ok: true as const, data: { head, version, health: { status: 'ok' as const } } }),
    ),
    list: vi.fn(() => Promise.resolve({ ok: true as const, data: { items: [], total: 0, page: 1, pageSize: 20, hasMore: false } })),
    listVersions: vi.fn(() => Promise.resolve({ ok: true as const, data: { items: [], total: 0, page: 1, pageSize: 20, hasMore: false } })),
    create: vi.fn(),
    update: vi.fn(),
    archive: vi.fn(),
    unarchive: vi.fn(),
    restore: vi.fn(),
    resolveReceipt: vi.fn(),
    close: vi.fn(),
  } as unknown as DesignRepository
}

describe('Phase 14.9-R fail-first remediation tests (R01–R09)', () => {
  it('R01: rejects single-field version/mode/manual mismatches in trial evidence', () => {
    const plan = getValidPlan()
    const baseEv = makeValidEvidence(plan.planDigest)
    const baseInput = {
      head: validHead,
      version: validVersion,
      designHealth: { status: 'ok' as const },
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId,
      policy,
    }
    expect(assessReleaseEligibility({ ...baseInput, verifiedEvidence: baseEv }).canConfirm).toBe(true)

    expect(
      assessReleaseEligibility({
        ...baseInput,
        verifiedEvidence: { ...baseEv, trialPolicyVersion: 'old-policy' },
      }).canConfirm,
    ).toBe(false)
    expect(
      assessReleaseEligibility({
        ...baseInput,
        verifiedEvidence: { ...baseEv, fixtureVersion: 'trial-fixtures-v1' },
      }).canConfirm,
    ).toBe(false)
    expect(
      assessReleaseEligibility({
        ...baseInput,
        verifiedEvidence: { ...baseEv, matrixVersion: 'release-matrix-v0' },
      }).canConfirm,
    ).toBe(false)
    expect(
      assessReleaseEligibility({
        ...baseInput,
        verifiedEvidence: {
          ...baseEv,
          stepCapabilities: [{ ...baseEv.stepCapabilities[0], mode: 'fixture' }],
        },
      }).canConfirm,
    ).toBe(false)
    expect(
      assessReleaseEligibility({
        ...baseInput,
        verifiedEvidence: {
          ...baseEv,
          manualConfirmedStepIds: ['s1'],
        },
      }).canConfirm,
    ).toBe(false)
  })

  it('R02: rejects tampered evidence digest, counts, version, bad timestamp, sparse array and incomplete codecs', () => {
    const plan = getValidPlan()
    const validSummary = buildPersistedTrialEvidenceSummary(makeValidEvidence(plan.planDigest))
    expect(validatePersistedEvidenceSummary(validSummary).ok).toBe(true)
    expect(validatePersistedEvidenceSummary({ ...validSummary, evidenceDigest: 'kr-ev:bad' }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...validSummary, stepCount: 999 }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...validSummary, succeededStepCount: 0 }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...validSummary, designVersion: -1 }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...validSummary, completedAt: 'not-a-date' }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...validSummary, designId: 'bad_id' }).ok).toBe(false)

    const incompleteVer = {
      schemaVersion: 1,
      kind: 'ocean-release-candidate',
      scopeKey: scopeA.scopeKey,
      releaseId: 'kr_incomplete',
      executionAllowed: false,
      evidenceSummary: { schemaVersion: 1, evidenceLevel: 'synthetic_sandbox_only' },
    }
    expect(decodeReleaseVersionRecord(incompleteVer).ok).toBe(false)
    expect(
      decodeReleaseHead({
        schemaVersion: 1,
        kind: 'ocean-release-candidate',
        scopeKey: scopeA.scopeKey,
        releaseId: 'kr_incomplete',
        state: 'qualified',
        executionAllowed: false,
        headCandidateVersion: 1,
        revision: 1,
      }).ok,
    ).toBe(false)
    expect(
      decodeReleaseReceipt({
        schemaVersion: 1,
        scopeKey: scopeA.scopeKey,
        operationId: 'krop_incomplete',
      }).ok,
    ).toBe(false)
    expect(
      decodeReleaseTransitionEvent({
        schemaVersion: 1,
        scopeKey: scopeA.scopeKey,
      }).ok,
    ).toBe(false)
  })

  it('R03: fails closed when graphContentId is graph-current, empty, or unknown', async () => {
    const plan = getValidPlan()
    const baseEv = makeValidEvidence(plan.planDigest)
    const service = createReleaseService({
      designRepo: makeDesignRepo(),
      releaseRepo: {} as ReleaseRepository,
      isGateEnabled: () => true,
    })
    const headRecord: ReleaseHead = {
      schemaVersion: 1,
      kind: 'ocean-release-candidate',
      scopeKey: scopeA.scopeKey,
      releaseId: 'kr_r03_01',
      title: 'R03',
      designId: validHead.designId,
      headCandidateVersion: 1,
      revision: 1,
      state: 'qualified',
      executionAllowed: false,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: validDigest,
      frozenPlanDigest: plan.planDigest,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId,
      latestCandidateDigest: 'kr-cand:abc',
      evidenceLevel: 'synthetic_sandbox_only',
      createdAt: validHead.createdAt,
      updatedAt: validHead.updatedAt,
    }

    for (const badGraph of ['graph-current', '', 'unknown', 'default']) {
      const live = await service.evaluateCandidateLiveState(scopeA, headRecord, badGraph)
      expect(live.effectiveState).toBe('stale')
      expect(live.staleReasons).toContain('graph_unavailable')

      const direct = computeLiveReleaseEffectiveState(headRecord, {
        designHead: validHead,
        designHealth: { status: 'ok' },
        graphContentId: badGraph,
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        policyVersion: policy.policyVersion,
        policyDigest: policy.policyDigest,
      })
      expect(direct.effectiveState).toBe('stale')
      expect(direct.staleReasons).toContain('graph_unavailable')

      const assessed = assessReleaseEligibility({
        head: validHead,
        version: validVersion,
        designHealth: { status: 'ok' },
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        graphContentId: badGraph,
        policy,
        verifiedEvidence: baseEv,
      })
      expect(assessed.canConfirm).toBe(false)
    }
  })

  it('R04: binds review ticket to exact releaseId, expectedRevision, intent and monotonic TTL', async () => {
    const plan = getValidPlan()
    const createSpy = vi.fn(() =>
      Promise.resolve({ ok: false as const, code: 'RELEASE_STORAGE_ABORTED' as const, message: 'stop' }),
    )
    const service = createReleaseService({
      designRepo: makeDesignRepo(),
      releaseRepo: { create: createSpy } as unknown as ReleaseRepository,
      isGateEnabled: () => true,
    })
    const tok = mintRunnerTrialEvidence({
      owner: {
        scopeKey: scopeA.scopeKey,
        connectionVersion: scopeA.connectionVersion,
        accountEpoch: scopeA.accountEpoch,
        authEpoch: scopeA.authEpoch,
        telemetryScopeEpoch: scopeA.telemetryScopeEpoch,
        sessionEpoch: 1,
      },
      runId: 'kt_r04',
      completedAt: '2027-01-02T12:01:00.000Z',
      trialPolicyVersion: TRIAL_POLICY_VERSION,
      fixtureVersion: TRIAL_FIXTURE_VERSION,
      designId: validHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: validDigest,
      graphContentId,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      terminalStatus: 'succeeded',
      manualConfirmedStepIds: [],
      stepCapabilities: [
        { stepId: 's1', capabilityId: 'file.parse-table', capabilityVersion: 1, mode: 'pure-local', status: 'succeeded' },
      ],
    } as never)
    expect(tok).not.toBeNull()
    const handle = bindHostTrialEvidenceHandle(tok, {
      scope: scopeA,
      sessionEpoch: 1,
      planDigest: plan.planDigest,
    })
    expect(handle).not.toBeNull()

    const rev = await service.reviewDesignForRelease({
      scope: scopeA,
      sessionEpoch: 1,
      routeGeneration: 1,
      gateGeneration: 1,
      designId: validHead.designId,
      designVersion: 1,
      graphContentId,
      evidenceHandle: handle,
      releaseId: 'kr_reviewed_01',
      operationId: 'krop_r04_01',
    })
    expect(rev.ok).toBe(true)
    if (!rev.ok) return

    const badCommit = await service.commitReleaseCandidate({
      scope: scopeA,
      sessionEpoch: 1,
      routeGeneration: 1,
      gateGeneration: 1,
      ticketId: rev.data.ticketId,
      releaseId: 'kr_substituted_02',
      operationId: rev.data.operationId,
      nonce: rev.data.nonce,
      designId: validHead.designId,
      designVersion: 1,
      graphContentId,
      evidenceHandle: handle,
      expectedRevision: 2,
    })
    expect(badCommit.ok).toBe(false)
    expect(createSpy).toHaveBeenCalledTimes(0)

    // Monotonic clock negative elapsed check
    let nowMs = 1000
    const auth = createReleaseReviewAuthority({ ttlMs: 60_000, now: () => nowMs })
    const tid = auth.issueTicket({
      scopeKey: scopeA.scopeKey,
      sessionEpoch: 1,
      accountEpoch: 1,
      authEpoch: 1,
      connectionVersion: 1,
      telemetryScopeEpoch: 't1',
      routeGeneration: 1,
      gateGeneration: 1,
      designId: validHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: validDigest,
      designLifecycle: 'active',
      designHealth: 'ok',
      designCompatibility: 'compatible',
      graphContentId,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      planDigest: plan.planDigest,
      evidenceHandleId: 'eh1',
      evidenceDigest: 'ed1',
      operationId: 'krop_t1',
      intent: 'create_rc',
      releaseId: 'kr_t1',
      expectedRevision: 0,
      parentCandidateVersion: null,
      nonce: 'n1',
    } as never)
    nowMs = 500 // simulated clock rollback
    const rollbackCheck = auth.verifyAndConsumeTicket(tid, {
      gateEnabled: true,
      scopeKey: scopeA.scopeKey,
      sessionEpoch: 1,
      accountEpoch: 1,
      authEpoch: 1,
      connectionVersion: 1,
      telemetryScopeEpoch: 't1',
      routeGeneration: 1,
      gateGeneration: 1,
      designId: validHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: validDigest,
      designLifecycle: 'active',
      designHealth: 'ok',
      designCompatibility: 'compatible',
      graphContentId,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      planDigest: plan.planDigest,
      evidenceHandleId: 'eh1',
      evidenceDigest: 'ed1',
      operationId: 'krop_t1',
      intent: 'create_rc',
      releaseId: 'kr_t1',
      expectedRevision: 0,
      parentCandidateVersion: null,
      nonce: 'n1',
    } as never)
    expect(rollbackCheck.ok).toBe(false)
  })

  it('R05: paginates summaries beyond row 100 and finds row 101', async () => {
    const plan = getValidPlan()
    const baseHead: ReleaseHead = {
      schemaVersion: 1,
      kind: 'ocean-release-candidate',
      scopeKey: scopeA.scopeKey,
      releaseId: 'kr_row_101',
      title: 'Row 101',
      designId: validHead.designId,
      headCandidateVersion: 1,
      revision: 1,
      state: 'qualified',
      executionAllowed: false,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: validDigest,
      frozenPlanDigest: plan.planDigest,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId,
      latestCandidateDigest: 'kr-cand:101',
      evidenceLevel: 'synthetic_sandbox_only',
      createdAt: validHead.createdAt,
      updatedAt: validHead.updatedAt,
    }
    const others = Array.from({ length: 100 }, (_, i) => ({
      releaseId: `kr_other_${i}`,
      head: { ...baseHead, releaseId: `kr_other_${i}`, designId: `kd_other_${i}` },
      health: { status: 'ok' as const },
    }))
    const rows = [...others, { releaseId: baseHead.releaseId, head: baseHead, health: { status: 'ok' as const } }]
    const releaseRepo = {
      list: vi.fn((_scope, opts: { page?: number; pageSize?: number }) => {
        const page = opts.page ?? 1
        const pageSize = opts.pageSize ?? 20
        const offset = (page - 1) * pageSize
        return Promise.resolve({
          ok: true as const,
          data: {
            items: rows.slice(offset, offset + pageSize),
            total: rows.length,
            page,
            pageSize,
            hasMore: rows.length > offset + pageSize,
          },
        })
      }),
    } as unknown as ReleaseRepository

    const service = createReleaseService({
      designRepo: makeDesignRepo(),
      releaseRepo,
      isGateEnabled: () => true,
    })
    const summaries = await service.loadDesignReleaseSummaries(scopeA, [validHead.designId], graphContentId)
    expect(summaries[validHead.designId]?.effectiveState).toBe('qualified')
  })

  it('R06: rejects ownerless/cross-scope token binding and clones snapshot defensively', () => {
    revokeAllTrialEvidenceForScope()
    const plan = getValidPlan()
    const ownerlessTok = mintRunnerTrialEvidence({
      runId: 'kt_ownerless',
      completedAt: '2027-01-02T12:01:00.000Z',
      trialPolicyVersion: TRIAL_POLICY_VERSION,
      fixtureVersion: TRIAL_FIXTURE_VERSION,
      designId: validHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: validDigest,
      graphContentId,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      terminalStatus: 'succeeded',
      manualConfirmedStepIds: [],
      stepCapabilities: [
        { stepId: 's1', capabilityId: 'file.parse-table', capabilityVersion: 1, mode: 'pure-local', status: 'succeeded' },
      ],
    } as never)
    expect(ownerlessTok).toBeNull()

    const ownedTok = mintRunnerTrialEvidence({
      owner: {
        scopeKey: scopeA.scopeKey,
        connectionVersion: scopeA.connectionVersion,
        accountEpoch: scopeA.accountEpoch,
        authEpoch: scopeA.authEpoch,
        telemetryScopeEpoch: scopeA.telemetryScopeEpoch,
        sessionEpoch: 1,
      },
      runId: 'kt_owned',
      completedAt: '2027-01-02T12:01:00.000Z',
      trialPolicyVersion: TRIAL_POLICY_VERSION,
      fixtureVersion: TRIAL_FIXTURE_VERSION,
      designId: validHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: validDigest,
      graphContentId,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      terminalStatus: 'succeeded',
      manualConfirmedStepIds: [],
      stepCapabilities: [
        { stepId: 's1', capabilityId: 'file.parse-table', capabilityVersion: 1, mode: 'pure-local', status: 'succeeded' },
      ],
    } as never)
    expect(ownedTok).not.toBeNull()
    expect(
      bindHostTrialEvidenceHandle(ownedTok, {
        scope: scopeB,
        sessionEpoch: 1,
        planDigest: plan.planDigest,
      }),
    ).toBeNull()

    const validTok = mintRunnerTrialEvidence({
      owner: {
        scopeKey: scopeA.scopeKey,
        connectionVersion: scopeA.connectionVersion,
        accountEpoch: scopeA.accountEpoch,
        authEpoch: scopeA.authEpoch,
        telemetryScopeEpoch: scopeA.telemetryScopeEpoch,
        sessionEpoch: 1,
      },
      runId: 'kt_immutable',
      completedAt: '2027-01-02T12:01:00.000Z',
      trialPolicyVersion: TRIAL_POLICY_VERSION,
      fixtureVersion: TRIAL_FIXTURE_VERSION,
      designId: validHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: validDigest,
      graphContentId,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      terminalStatus: 'succeeded',
      manualConfirmedStepIds: [],
      stepCapabilities: [
        { stepId: 's1', capabilityId: 'file.parse-table', capabilityVersion: 1, mode: 'pure-local', status: 'succeeded' },
      ],
    } as never)
    const handle = bindHostTrialEvidenceHandle(validTok, {
      scope: scopeA,
      sessionEpoch: 1,
      planDigest: plan.planDigest,
    })
    expect(handle).not.toBeNull()
    const clonedHandle = Object.freeze({ ...(handle as object) })
    expect(resolveTrustedTrialEvidenceHandle(clonedHandle, { scope: scopeA, sessionEpoch: 1 })).toBeNull()

    const snap = resolveTrustedTrialEvidenceHandle(handle, { scope: scopeA, sessionEpoch: 1 })
    expect(snap).not.toBeNull()
    ;(snap!.stepCapabilities[0] as { mode: string }).mode = 'fixture'
    const again = resolveTrustedTrialEvidenceHandle(handle, { scope: scopeA, sessionEpoch: 1 })
    expect(again?.stepCapabilities[0].mode).toBe('pure-local')
  })

  it('R07: rejects mismatched inputId/name, missing required param, invalid const and design version mismatch', () => {
    const mismatchContent: DesignContentV1 = {
      ...validContent,
      steps: [
        {
          ...validContent.steps[0],
          bindings: { rawText: { source: 'input', inputId: 'inp_wrong', name: 'csv' } },
        },
      ],
    }
    expect(
      buildQualificationPlan({
        content: mismatchContent,
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        graphContentId,
        policy,
      }).ok,
    ).toBe(false)

    const missingReqContent: DesignContentV1 = {
      ...validContent,
      steps: [{ ...validContent.steps[0], bindings: {} }],
    }
    expect(
      buildQualificationPlan({
        content: missingReqContent,
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        graphContentId,
        policy,
      }).ok,
    ).toBe(false)

    const badConstContent: DesignContentV1 = {
      ...validContent,
      steps: [{ ...validContent.steps[0], bindings: { rawText: { source: 'const', value: 12345 as never } } }],
    }
    expect(
      buildQualificationPlan({
        content: badConstContent,
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        graphContentId,
        policy,
      }).ok,
    ).toBe(false)

    const plan = getValidPlan()
    const restoredHead: DesignHead = { ...validHead, headVersion: 2, revision: 2 }
    const restoredCheck = assessReleaseEligibility({
      head: restoredHead,
      version: validVersion,
      designHealth: { status: 'ok' },
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId,
      policy,
      verifiedEvidence: makeValidEvidence(plan.planDigest),
    })
    expect(restoredCheck.canConfirm).toBe(false)
  })

  it('R08: rejects direct repo.create without trusted commitPermit', async () => {
    const plan = getValidPlan()
    const ev = makeValidEvidence(plan.planDigest)
    const evSummary = buildPersistedTrialEvidenceSummary(ev)
    const assessment = assessReleaseEligibility({
      head: validHead,
      version: validVersion,
      designHealth: { status: 'ok' },
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId,
      policy,
      verifiedEvidence: ev,
    })
    const repo = createIndexedDbReleaseRepository({ factory: new IDBFactory() })
    const res = await repo.create({
      scope: scopeA,
      releaseId: 'kr_nopermit_01',
      operationId: 'krop_nopermit_01',
      title: '无凭据直写',
      designId: validHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: validDigest,
      frozenPlanDigest: plan.planDigest,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId,
      evidenceSummary: evSummary,
      assessment,
    })
    repo.close()
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('RELEASE_TICKET_INVALID')
  })

  it('R09: fences openHistory pagination race, closeHistory, rejected list, and revokeCandidate late settle', async () => {
    // R09 uses in-memory storage fallback under Node if localStorage is unavailable
    const lsStore = new Map<string, string>()
    const prevLs = (globalThis as { localStorage?: Storage }).localStorage
    if (!prevLs) {
      const fakeStore = {
        getItem: (k: string) => lsStore.get(k) ?? null,
        setItem: (k: string, v: string) => { lsStore.set(k, v) },
        removeItem: (k: string) => { lsStore.delete(k) },
        clear: () => { lsStore.clear() },
        key: (i: number) => [...lsStore.keys()][i] ?? null,
        get length() { return lsStore.size },
      }
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: fakeStore })
      if (typeof window !== 'undefined') {
        Object.defineProperty(window, 'localStorage', { configurable: true, value: fakeStore })
      }
    }
    try {
      setKnowledgeOceanDesignsEnabled(true)
      setKnowledgeOceanTrialsEnabled(true)
      setKnowledgeOceanReleasesEnabled(true)

    const plan = getValidPlan()
    const makeRow = (id: string): ReleaseHead => ({
      schemaVersion: 1,
      kind: 'ocean-release-candidate',
      scopeKey: scopeA.scopeKey,
      releaseId: id,
      title: id,
      designId: validHead.designId,
      headCandidateVersion: 1,
      revision: 1,
      state: 'qualified',
      executionAllowed: false,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: validDigest,
      frozenPlanDigest: plan.planDigest,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId,
      latestCandidateDigest: 'kr-cand:' + id,
      evidenceLevel: 'synthetic_sandbox_only',
      createdAt: validHead.createdAt,
      updatedAt: validHead.updatedAt,
    })

    let resolvePage1!: (v: unknown) => void
    let resolvePage2!: (v: unknown) => void
    let resolveCloseRace!: (v: unknown) => void
    let rejectRevoke!: (e: Error) => void
    let callIdx = 0

    const mockRepo: ReleaseRepository = {
      list: vi.fn((_scope, opts: { page?: number }) => {
        callIdx += 1
        if (callIdx === 1 && opts.page === 1) {
          return new Promise(res => { resolvePage1 = res })
        }
        if (callIdx === 2 && opts.page === 2) {
          return new Promise(res => { resolvePage2 = res })
        }
        if (callIdx === 3) {
          return new Promise(res => { resolveCloseRace = res })
        }
        return Promise.reject(new Error('simulated list error'))
      }) as ReleaseRepository['list'],
      load: vi.fn(),
      listVersions: vi.fn(),
      create: vi.fn(),
      revoke: vi.fn(() => new Promise((_res, rej) => { rejectRevoke = rej })) as ReleaseRepository['revoke'],
      resolveReceipt: vi.fn(),
      close: vi.fn(),
    }

    const trustedScope = ref(scopeA)
    const scopeEpoch = ref(1)
    const telemetryEpoch = ref('t1')
    const activeRoute = ref('/workflow')
    const currentGraph = ref(graphContentId)

    const releases = useDesignReleases({
      trustedScope,
      scopeEpoch,
      telemetryEpoch,
      activeRoute,
      designRepo: makeDesignRepo(),
      releaseRepo: mockRepo,
      currentGraphContentId: currentGraph,
    })

    // 1. Slow page 1 vs fast page 2
    const p1 = releases.openHistory(validHead.designId, 1)
    const p2 = releases.openHistory(validHead.designId, 2)
    resolvePage2({
      ok: true,
      data: { items: [{ releaseId: 'kr_page2', head: makeRow('kr_page2'), health: { status: 'ok' } }], total: 2, page: 2, pageSize: 20, hasMore: false },
    })
    await p2
    resolvePage1({
      ok: true,
      data: { items: [{ releaseId: 'kr_page1', head: makeRow('kr_page1'), health: { status: 'ok' } }], total: 2, page: 1, pageSize: 20, hasMore: true },
    })
    await p1
    expect(releases.historyRows.value.map(r => r.item.releaseId)).toEqual(['kr_page2'])

    // 2. closeHistory while in-flight
    const p3 = releases.openHistory(validHead.designId, 1)
    releases.closeHistory()
    resolveCloseRace({
      ok: true,
      data: { items: [{ releaseId: 'kr_stale_close', head: makeRow('kr_stale_close'), health: { status: 'ok' } }], total: 1, page: 1, pageSize: 20, hasMore: false },
    })
    await p3
    expect(releases.historyOpen.value).toBe(false)
    expect(releases.historyRows.value).toEqual([])
    expect(releases.loading.value).toBe(false)

    // 3. Rejected list handled gracefully without throwing
    await expect(releases.openHistory(validHead.designId, 1)).resolves.toBeUndefined()
    expect(releases.loading.value).toBe(false)
    expect(releases.errorMessage.value).toContain('simulated list error')

    // 4. revokeCandidate late rejection after route change does not throw or overwrite error
    const revP = releases.revokeCandidate(makeRow('kr_rev_01'), 'manual_revoke')
    activeRoute.value = '/settings'
    await nextTick()
    rejectRevoke(new Error('late revoke failure'))
    await expect(revP).resolves.toBe(false)
    expect(releases.submitting.value).toBe(false)

      setKnowledgeOceanReleasesEnabled(false)
    } finally {
      if (!prevLs) {
        delete (globalThis as { localStorage?: Storage }).localStorage
      }
    }
  })
})
