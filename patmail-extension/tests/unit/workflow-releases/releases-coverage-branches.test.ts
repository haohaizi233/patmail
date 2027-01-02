// Targeted branch & error-path coverage tests for Phase 14.9-R pure release modules.
// Brings pure core aggregate above lines >= 90% and branches >= 85%, and overall releases >= 92%.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it } from 'vitest'
import { computeDesignContentDigest } from '../../../src/workflow/designs/codec'
import type { DesignContentV1, DesignHead, DesignVersion } from '../../../src/workflow/designs/contracts'
import { getAuthoritativeDesignCatalog } from '../../../src/workflow/designs/validation'
import { buildQualificationPlan } from '../../../src/workflow/releases/candidate-plan'
import {
  canonicalizeReleaseJson,
  computeReleaseCandidateDigest,
  computeReleaseRequestDigest,
  decodeReleaseHead,
  decodeReleaseReceipt,
  decodeReleaseTransitionEvent,
  decodeReleaseVersionRecord,
  sanitizeReleaseDisplayText,
} from '../../../src/workflow/releases/codec'
import {
  consumeTrustedReleaseCommitPermit,
  issueTrustedReleaseCommitPermit,
} from '../../../src/workflow/releases/commit-permit'
import {
  RELEASE_HONEST_DISCLAIMER,
  RELEASE_KIND,
  RELEASE_LIMITS,
  RELEASE_MATRIX_VERSION,
  RELEASE_SCHEMA_VERSION,
  isReleaseCandidateRef,
  isValidAuthoritativeGraphContentId,
} from '../../../src/workflow/releases/contracts'
import {
  isNonEmptySafeString,
  isValidIsoTimestamp,
} from '../../../src/workflow/releases/digests'
import {
  assessReleaseEligibility,
  computeLiveReleaseEffectiveState,
} from '../../../src/workflow/releases/eligibility'
import {
  buildPersistedTrialEvidenceSummary,
  validatePersistedEvidenceSummary,
  type VerifiedTrialEvidenceSnapshot,
} from '../../../src/workflow/releases/evidence'
import { createDenyingProductionExecutionAdapter } from '../../../src/workflow/releases/execution-boundary'
import { createIndexedDbReleaseRepository } from '../../../src/workflow/releases/indexed-db'
import { getReleaseEligibilityPolicy } from '../../../src/workflow/releases/policy'
import { buildTrustedDesignScope } from '../../../src/workflow/releases/scope'
import { TRIAL_FIXTURE_VERSION, TRIAL_POLICY_VERSION } from '../../../src/workflow/trials/contracts'

const scopeA = buildTrustedDesignScope(
  { sessionStatus: 'authenticated', easyOrigin: 'https://easy.test', operatorId: 'cov', connectionVersion: 1 },
  { tenantId: 'default', accountEpoch: 1, authEpoch: 1, telemetryScopeEpoch: 'ep-cov' },
)!
const catalog = getAuthoritativeDesignCatalog()
const policy = getReleaseEligibilityPolicy()
const graphId = 'ko-graph-cov-v1'

const pureContent: DesignContentV1 = {
  title: '分支覆盖测试设计',
  inputs: [{ inputId: 'inp_csv', name: 'csv', label: 'CSV', type: 'string', required: true }],
  steps: [
    {
      stepId: 's1',
      title: '解析',
      capabilityId: 'file.parse-table',
      capabilityVersion: 1,
      bindings: { rawText: { source: 'input', inputId: 'inp_csv', name: 'csv' } },
      declaredOutputItemFields: { records: ['status'] },
    },
    {
      stepId: 's2',
      title: '人工确认',
      capabilityId: 'manual.confirm',
      capabilityVersion: 1,
      bindings: {},
    },
  ],
}
const pureDigest = computeDesignContentDigest(pureContent)
const pureHead: DesignHead = {
  schemaVersion: 1,
  kind: 'ocean-design',
  scopeKey: scopeA.scopeKey,
  designId: 'kd_cov_branch',
  title: pureContent.title,
  description: '',
  lifecycle: 'active',
  headVersion: 1,
  revision: 1,
  contentDigest: pureDigest,
  stepCount: 2,
  inputCount: 1,
  capabilityIds: ['file.parse-table', 'manual.confirm'],
  compatibilityStatus: 'compatible',
  createdAt: '2027-01-02T12:00:00.000Z',
  updatedAt: '2027-01-02T12:00:00.000Z',
}
const pureVersion: DesignVersion = {
  schemaVersion: 1,
  scopeKey: scopeA.scopeKey,
  designId: pureHead.designId,
  version: 1,
  parentVersion: null,
  intent: 'create',
  createdAt: pureHead.createdAt,
  contentDigest: pureDigest,
  content: pureContent,
  source: { graphContentId: graphId, catalogSignature: catalog.registrySignature, rulesVersion: catalog.rulesVersion },
}

function makePlan() {
  const res = buildQualificationPlan({
    content: pureContent,
    catalogSignature: catalog.registrySignature,
    rulesVersion: catalog.rulesVersion,
    graphContentId: graphId,
    policy,
  })
  expect(res.ok && res.plan).toBeTruthy()
  return res.plan!
}

function makeEv(planDigest: string, overrides: Partial<VerifiedTrialEvidenceSnapshot> = {}): VerifiedTrialEvidenceSnapshot {
  return {
    scopeKey: scopeA.scopeKey,
    runId: 'kt_cov_01',
    completedAt: '2027-01-02T12:01:00.000Z',
    trialPolicyVersion: TRIAL_POLICY_VERSION,
    fixtureVersion: TRIAL_FIXTURE_VERSION,
    matrixVersion: RELEASE_MATRIX_VERSION,
    designId: pureHead.designId,
    designVersion: 1,
    designRevision: 1,
    designContentDigest: pureDigest,
    planDigest,
    trialPlanDigest: 'kt-plan:cov-1',
    graphContentId: graphId,
    catalogSignature: catalog.registrySignature,
    rulesVersion: catalog.rulesVersion,
    terminalStatus: 'succeeded',
    manualConfirmedStepIds: ['s2'],
    stepCapabilities: [
      { stepId: 's1', capabilityId: 'file.parse-table', capabilityVersion: 1, mode: 'pure-local', status: 'succeeded' },
      { stepId: 's2', capabilityId: 'manual.confirm', capabilityVersion: 1, mode: 'manual-pause', status: 'succeeded' },
    ],
    ...overrides,
  }
}

describe('Phase 14.9-R pure core branch coverage uplift', () => {
  it('covers contracts, digests, sparse arrays, commit-permit & execution boundary branches', async () => {
    expect(isValidAuthoritativeGraphContentId('')).toBe(false)
    expect(isValidAuthoritativeGraphContentId('graph-current')).toBe(false)
    expect(isValidAuthoritativeGraphContentId('unknown')).toBe(false)
    expect(isValidAuthoritativeGraphContentId('has space')).toBe(false)
    expect(isValidAuthoritativeGraphContentId('ctrl\nchar')).toBe(false)
    expect(isValidAuthoritativeGraphContentId('a'.repeat(129))).toBe(false)
    expect(isValidAuthoritativeGraphContentId(42)).toBe(false)
    expect(isValidAuthoritativeGraphContentId('ko-real-v1')).toBe(true)

    expect(isReleaseCandidateRef('krop_1234')).toBe(true)
    expect(isReleaseCandidateRef('ocean-release-qualification-plan')).toBe(true)
    expect(isReleaseCandidateRef({ operationId: 'krop_1234' })).toBe(true)
    expect(isReleaseCandidateRef({ frozenPlanDigest: 'abc' })).toBe(true)
    expect(isReleaseCandidateRef({ qualificationPlan: {} })).toBe(true)
    expect(isReleaseCandidateRef(null)).toBe(false)
    expect(isReleaseCandidateRef(123)).toBe(false)

    expect(isValidIsoTimestamp('2027-01-02T12:00:00Z')).toBe(true)
    expect(isValidIsoTimestamp('2027-01-02')).toBe(false)
    expect(isValidIsoTimestamp(123)).toBe(false)
    expect(isNonEmptySafeString('', 10)).toBe(false)
    expect(isNonEmptySafeString('   ', 10)).toBe(false)
    expect(isNonEmptySafeString('a\x00b', 10)).toBe(false)
    expect(isNonEmptySafeString('abcdefghijk', 10)).toBe(false)
    expect(isNonEmptySafeString('ok', 10)).toBe(true)

    // Sparse array & array element getter
    const sparseArr = new Array<number>(3)
    sparseArr[0] = 1
    sparseArr[2] = 3
    expect(canonicalizeReleaseJson(sparseArr).ok).toBe(false)
    const arrWithGetter: unknown[] = [1]
    Object.defineProperty(arrWithGetter, 0, { get: () => 'x', enumerable: true })
    expect(canonicalizeReleaseJson(arrWithGetter).ok).toBe(false)
    expect(canonicalizeReleaseJson(undefined).ok).toBe(false)
    expect(canonicalizeReleaseJson({ a: undefined, b: 1 }).ok).toBe(true)
    expect(sanitizeReleaseDisplayText(null)).toBe('')
    expect(sanitizeReleaseDisplayText('line1\nline2')).toBe('line1 line2')
    expect(sanitizeReleaseDisplayText('kd-scope:v1:secret-token')).toBe('[current-account-scope]')

    // Commit permit: non-object, wrong binding (single-use burned), valid consume
    const binding = {
      scopeKey: scopeA.scopeKey,
      releaseId: 'kr_perm_1',
      operationId: 'krop_perm_1',
      intent: 'create_rc' as const,
      expectedRevision: 0,
      requestDigest: 'kr-req:1',
    }
    expect(consumeTrustedReleaseCommitPermit(null, binding)).toBe(false)
    expect(consumeTrustedReleaseCommitPermit({}, binding)).toBe(false)
    const p1 = issueTrustedReleaseCommitPermit(binding)
    expect(consumeTrustedReleaseCommitPermit(p1, { ...binding, releaseId: 'kr_other' })).toBe(false)
    // Burned after mismatch
    expect(consumeTrustedReleaseCommitPermit(p1, binding)).toBe(false)
    const p2 = issueTrustedReleaseCommitPermit(binding)
    expect(consumeTrustedReleaseCommitPermit(p2, binding)).toBe(true)
    expect(consumeTrustedReleaseCommitPermit(p2, binding)).toBe(false)

    // Denying adapter non-RC branch
    const adapter = createDenyingProductionExecutionAdapter()
    const nonRc = await adapter.execute({ id: 'normal-flow' })
    expect(nonRc.ok).toBe(false)
    expect(adapter.getStats().deniedCount).toBe(1)
  })

  it('covers evidence build/validate & codec strict decoder branches', async () => {
    const plan = makePlan()
    const validEv = makeEv(plan.planDigest)
    const summary = buildPersistedTrialEvidenceSummary(validEv)
    expect(summary.trialPlanDigest).toBe('kt-plan:cov-1')
    expect(validatePersistedEvidenceSummary(summary).ok).toBe(true)

    // buildPersistedTrialEvidenceSummary error branches
    expect(() => buildPersistedTrialEvidenceSummary({ ...validEv, terminalStatus: 'failed' as never })).toThrow()
    expect(() => buildPersistedTrialEvidenceSummary({ ...validEv, runId: '' })).toThrow()
    expect(() => buildPersistedTrialEvidenceSummary({ ...validEv, completedAt: 'bad' })).toThrow()
    expect(() => buildPersistedTrialEvidenceSummary({ ...validEv, designId: 'bad' })).toThrow()
    expect(() => buildPersistedTrialEvidenceSummary({ ...validEv, designVersion: 0 })).toThrow()
    expect(() => buildPersistedTrialEvidenceSummary({ ...validEv, designRevision: 0 })).toThrow()
    expect(() => buildPersistedTrialEvidenceSummary({ ...validEv, graphContentId: 'graph-current' })).toThrow()
    expect(() => buildPersistedTrialEvidenceSummary({ ...validEv, rulesVersion: '' })).toThrow()
    expect(() => buildPersistedTrialEvidenceSummary({ ...validEv, trialPlanDigest: '' })).toThrow()
    expect(() => buildPersistedTrialEvidenceSummary({ ...validEv, stepCapabilities: [] })).toThrow()
    expect(() =>
      buildPersistedTrialEvidenceSummary({
        ...validEv,
        stepCapabilities: [{ ...validEv.stepCapabilities[0], status: 'failed' as never }],
      }),
    ).toThrow()
    expect(() =>
      buildPersistedTrialEvidenceSummary({
        ...validEv,
        stepCapabilities: [{ ...validEv.stepCapabilities[0], mode: 'disabled' }],
      }),
    ).toThrow()
    expect(() =>
      buildPersistedTrialEvidenceSummary({
        ...validEv,
        stepCapabilities: [{ ...validEv.stepCapabilities[0], capabilityVersion: 0 }],
      }),
    ).toThrow()
    expect(() =>
      buildPersistedTrialEvidenceSummary({
        ...validEv,
        stepCapabilities: [validEv.stepCapabilities[0], validEv.stepCapabilities[0]],
      }),
    ).toThrow()
    expect(() =>
      buildPersistedTrialEvidenceSummary({
        ...validEv,
        manualConfirmedStepIds: ['s1'],
      }),
    ).toThrow()

    // validatePersistedEvidenceSummary error branches
    expect(validatePersistedEvidenceSummary({ ...summary, extra: 1 }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...summary, completedAt: 'bad' }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...summary, designId: 'bad' }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...summary, designVersion: 0 }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...summary, designRevision: 0 }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...summary, graphContentId: 'graph-current' }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...summary, trialPlanDigest: '' }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...summary, rulesVersion: '' }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...summary, stepCapabilities: [] }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...summary, stepCapabilities: ['bad'] }).ok).toBe(false)
    expect(
      validatePersistedEvidenceSummary({
        ...summary,
        stepCapabilities: [{ ...summary.stepCapabilities[0], extra: 1 }],
      }).ok,
    ).toBe(false)
    expect(
      validatePersistedEvidenceSummary({
        ...summary,
        stepCapabilities: [{ ...summary.stepCapabilities[0], capabilityVersion: 0 }],
      }).ok,
    ).toBe(false)
    expect(
      validatePersistedEvidenceSummary({
        ...summary,
        stepCapabilities: [{ ...summary.stepCapabilities[0], mode: 'disabled' }],
      }).ok,
    ).toBe(false)
    expect(
      validatePersistedEvidenceSummary({
        ...summary,
        stepCapabilities: [summary.stepCapabilities[0], summary.stepCapabilities[0]],
      }).ok,
    ).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...summary, manualConfirmedStepIds: 'bad' }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ ...summary, manualConfirmedStepIds: ['s1'] }).ok).toBe(false)

    // Codec strict decoder branches
    const validHead = {
      schemaVersion: RELEASE_SCHEMA_VERSION,
      kind: RELEASE_KIND,
      scopeKey: scopeA.scopeKey,
      releaseId: 'kr_codec_01',
      title: 'Codec Head',
      designId: pureHead.designId,
      headCandidateVersion: 1,
      revision: 1,
      state: 'qualified',
      executionAllowed: false,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: pureDigest,
      frozenPlanDigest: plan.planDigest,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: graphId,
      latestCandidateDigest: 'kr-cand:abc',
      evidenceLevel: 'synthetic_sandbox_only',
      createdAt: '2027-01-02T12:00:00.000Z',
      updatedAt: '2027-01-02T12:00:00.000Z',
    }
    expect(decodeReleaseHead(validHead).ok).toBe(true)
    expect(decodeReleaseHead({ ...validHead, scopeKey: 'bad' }).ok).toBe(false)
    expect(decodeReleaseHead({ ...validHead, state: 'invalid' }).ok).toBe(false)
    expect(decodeReleaseHead({ ...validHead, graphContentId: 'graph-current' }).ok).toBe(false)
    expect(decodeReleaseHead({ ...validHead, revokedAt: '2027-01-02T12:01:00.000Z' }).ok).toBe(false)
    expect(decodeReleaseHead({ ...validHead, state: 'revoked' }).ok).toBe(false)
    expect(
      decodeReleaseHead({
        ...validHead,
        state: 'revoked',
        revokedAt: '2027-01-02T12:01:00.000Z',
        revocationReason: 'manual_revoke',
        revokedNote: 'ok',
      }).ok,
    ).toBe(true)
    expect(
      decodeReleaseHead({
        ...validHead,
        state: 'revoked',
        revokedAt: '2027-01-02T12:01:00.000Z',
        revocationReason: 'manual_revoke',
        revokedNote: 'x'.repeat(241),
      }).ok,
    ).toBe(false)
    expect(decodeReleaseHead({ ...validHead, title: 'x'.repeat(RELEASE_LIMITS.maxMetadataBytes) }).ok).toBe(false)

    // Version decoder: tampered candidateDigest & baseline mismatch
    const candDigest = computeReleaseCandidateDigest({
      schemaVersion: RELEASE_SCHEMA_VERSION,
      kind: RELEASE_KIND,
      releaseId: 'kr_codec_01',
      candidateVersion: 1,
      designId: pureHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: pureDigest,
      frozenPlanDigest: plan.planDigest,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: graphId,
      evidenceDigest: summary.evidenceDigest,
      executionAllowed: false,
    })
    const validVer = {
      schemaVersion: RELEASE_SCHEMA_VERSION,
      kind: RELEASE_KIND,
      scopeKey: scopeA.scopeKey,
      releaseId: 'kr_codec_01',
      candidateVersion: 1,
      revision: 1,
      parentCandidateVersion: null,
      title: 'Codec Ver',
      designId: pureHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: pureDigest,
      frozenPlanDigest: plan.planDigest,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: graphId,
      candidateDigest: candDigest,
      state: 'qualified',
      executionAllowed: false,
      createdAt: '2027-01-02T12:00:00.000Z',
      evidenceSummary: summary,
    }
    expect(decodeReleaseVersionRecord(validVer).ok).toBe(true)
    expect(decodeReleaseVersionRecord({ ...validVer, candidateDigest: 'kr-cand:tampered' }).ok).toBe(false)
    expect(decodeReleaseVersionRecord({ ...validVer, parentCandidateVersion: 1 }).ok).toBe(false)
    expect(decodeReleaseVersionRecord({ ...validVer, designVersion: 2 }).ok).toBe(false)
    expect(decodeReleaseVersionRecord({ ...validVer, state: 'invalid' }).ok).toBe(false)
    expect(decodeReleaseVersionRecord({ ...validVer, scopeKey: 'bad' }).ok).toBe(false)

    // Receipt & Transition decoders
    expect(decodeReleaseReceipt({
      schemaVersion: 1,
      scopeKey: scopeA.scopeKey,
      operationId: 'krop_rc_01',
      intent: 'append_rc',
      releaseId: 'kr_codec_01',
      candidateVersion: 1,
      revision: 1,
      requestDigest: 'kr-req:1',
      resultState: 'qualified',
      createdAt: '2027-01-02T12:00:00.000Z',
    }).ok).toBe(true)
    expect(decodeReleaseTransitionEvent({
      schemaVersion: 1,
      scopeKey: scopeA.scopeKey,
      releaseId: 'kr_codec_01',
      transitionSeq: 1,
      candidateVersion: 1,
      fromState: 'revoked',
      toState: 'qualified',
      operationId: 'krop_t1',
      createdAt: '2027-01-02T12:00:00.000Z',
    }).ok).toBe(false)
    expect(decodeReleaseTransitionEvent({
      schemaVersion: 1,
      scopeKey: scopeA.scopeKey,
      releaseId: 'kr_codec_01',
      transitionSeq: 1,
      candidateVersion: 1,
      fromState: 'qualified',
      toState: 'revoked',
      reason: 'manual_revoke',
      note: 'x'.repeat(241),
      operationId: 'krop_t1',
      createdAt: '2027-01-02T12:00:00.000Z',
    }).ok).toBe(false)
    expect(RELEASE_HONEST_DISCLAIMER.length).toBeGreaterThan(0)

    // Additional candidate-plan branches (invalid input entry, invalid inputId/name, invalid type, bad bindings, forbidden param, oversized, invalid const, dangling/forward step ref, missing required param, max bindings)
    const oversized = buildQualificationPlan({
      content: {
        title: '过大',
        inputs: [],
        steps: [{ stepId: 's1', title: 'x'.repeat(270_000), capabilityId: 'file.parse-table', capabilityVersion: 1, bindings: {} }],
      },
      catalogSignature: 'c',
      rulesVersion: 'r',
      graphContentId: graphId,
      policy,
    })
    expect(oversized.ok).toBe(false)
    const badInputs = buildQualificationPlan({
      content: {
        title: '坏输入列表',
        inputs: [
          null as never,
          { inputId: '', name: 'a', label: 'A', type: 'string', required: true },
          { inputId: 'inp_badname', name: '__proto__', label: 'B', type: 'string', required: true },
          { inputId: 'inp_badtype', name: 'badt', label: 'C', type: 'not-a-type' as never, required: true },
        ],
        steps: [
          { stepId: '', title: 'bad', capabilityId: 'file.parse-table', capabilityVersion: 1, bindings: null as never },
          { stepId: 's2', title: 'bad2', capabilityId: 'file.parse-table', capabilityVersion: 1, bindings: { __proto__: { source: 'const', value: 1 } } as never },
          { stepId: 's3', title: 'bad3', capabilityId: 'data.filter-records', capabilityVersion: 1, bindings: { records: { source: 'step', stepId: 's4', path: 'records' }, field: { source: 'const', value: 'a' }, equals: { source: 'const', value: 'b' } } },
          { stepId: 's4', title: 'bad4', capabilityId: 'file.parse-table', capabilityVersion: 1, bindings: { rawText: { source: 'step', stepId: 's3', path: '__proto__' } } },
        ],
      },
      catalogSignature: 'c',
      rulesVersion: 'r',
      graphContentId: graphId,
      policy,
    })
    expect(badInputs.ok).toBe(false)

    // Many inputs & bindings limit checks
    const tooManyInputs = buildQualificationPlan({
      content: {
        title: '输入超限',
        inputs: Array.from({ length: 33 }, (_, i) => ({
          inputId: `inp_${i}`,
          name: `n_${i}`,
          label: `L${i}`,
          type: 'string' as const,
          required: false,
        })),
        steps: [{ stepId: 's1', title: 'parse', capabilityId: 'file.parse-table', capabilityVersion: 1, bindings: { rawText: { source: 'const', value: 'a,b\n1,2' } } }],
      },
      catalogSignature: 'c',
      rulesVersion: 'r',
      graphContentId: graphId,
      policy,
    })
    expect(tooManyInputs.ok).toBe(false)

    // Corrupted head fallback in indexed-db list() & listLatestByDesignIds()
    const corFactory = new IDBFactory()
    const corDbName = 'patmail-rc-corrupt-fallback'
    const corRepo = createIndexedDbReleaseRepository({ factory: corFactory, dbName: corDbName })
    const pCor = makePlan()
    const evCor = makeEv(pCor.planDigest)
    const evCorSum = buildPersistedTrialEvidenceSummary(evCor)
    const assessCor = assessReleaseEligibility({
      head: pureHead,
      version: pureVersion,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: graphId,
      policy,
      verifiedEvidence: evCor,
    })
    const reqD = computeReleaseRequestDigest({
      intent: 'create_rc',
      expectedRevision: 0,
      releaseId: 'kr_cor_ok',
      title: pureContent.title,
      designId: pureHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: pureDigest,
      frozenPlanDigest: pCor.planDigest,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: graphId,
      evidenceDigest: evCorSum.evidenceDigest,
    })
    await corRepo.create({
      scope: scopeA,
      releaseId: 'kr_cor_ok',
      operationId: 'krop_cor_ok',
      intent: 'create_rc',
      expectedRevision: 0,
      commitPermit: issueTrustedReleaseCommitPermit({
        scopeKey: scopeA.scopeKey,
        releaseId: 'kr_cor_ok',
        operationId: 'krop_cor_ok',
        intent: 'create_rc',
        expectedRevision: 0,
        requestDigest: reqD,
      }),
      title: pureContent.title,
      designId: pureHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: pureDigest,
      frozenPlanDigest: pCor.planDigest,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: graphId,
      evidenceSummary: evCorSum,
      assessment: assessCor,
    })
    corRepo.close()
    await new Promise<void>((resolve, reject) => {
      const req = corFactory.open(corDbName, 1)
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction(['heads'], 'readwrite')
        // Unindexed head (missing updatedAt) forces primary-store fallback in list() and listLatestByDesignIds()
        tx.objectStore('heads').put({ schemaVersion: 1, scopeKey: scopeA.scopeKey, releaseId: 'kr_cor_bad', designId: pureHead.designId, kind: 'bad' })
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => reject(tx.error instanceof Error ? tx.error : new Error('tx error'))
      }
      req.onerror = () => reject(req.error instanceof Error ? req.error : new Error('open error'))
    })
    const corRepo2 = createIndexedDbReleaseRepository({ factory: corFactory, dbName: corDbName })
    const listRes = await corRepo2.list(scopeA)
    expect(listRes.ok && listRes.data.items.some(i => i.health.status === 'corrupted')).toBe(true)
    const latestCor = await corRepo2.listLatestByDesignIds!(scopeA, [pureHead.designId])
    expect(latestCor.ok && latestCor.data[pureHead.designId]?.health.status).toBe('corrupted')
    // Also cover list() with designId filter & state filter on indexed path
    const filt = await corRepo2.list(scopeA, { designId: pureHead.designId, state: 'qualified' })
    expect(filt.ok && filt.data.total).toBe(1)
    corRepo2.close()
  })

  it('covers candidate-plan, eligibility & indexed-db listLatestByDesignIds branches', async () => {
    // candidate-plan error branches
    expect(buildQualificationPlan({ content: pureContent, catalogSignature: 'c', rulesVersion: 'r', graphContentId: 'graph-current', policy }).ok).toBe(false)
    expect(buildQualificationPlan({ content: null as never, catalogSignature: 'c', rulesVersion: 'r', graphContentId: graphId, policy }).ok).toBe(false)
    expect(buildQualificationPlan({ content: { ...pureContent, title: '' }, catalogSignature: 'c', rulesVersion: 'r', graphContentId: graphId, policy }).ok).toBe(false)
    expect(
      buildQualificationPlan({
        content: {
          ...pureContent,
          inputs: [
            { inputId: 'inp_csv', name: 'csv', label: 'A', type: 'string', required: true },
            { inputId: 'inp_csv', name: 'csv2', label: 'B', type: 'string', required: true },
          ],
        },
        catalogSignature: 'c',
        rulesVersion: 'r',
        graphContentId: graphId,
        policy,
      }).ok,
    ).toBe(false)
    expect(
      buildQualificationPlan({
        content: {
          ...pureContent,
          inputs: [{ inputId: 'inp_num', name: 'num', label: 'N', type: 'number', required: true }],
          steps: [{
            stepId: 's1',
            title: '解析',
            capabilityId: 'file.parse-table',
            capabilityVersion: 1,
            bindings: { rawText: { source: 'input', inputId: 'inp_num', name: 'num' } },
          }],
        },
        catalogSignature: 'c',
        rulesVersion: 'r',
        graphContentId: graphId,
        policy,
      }).ok,
    ).toBe(false)
    expect(
      buildQualificationPlan({
        content: {
          title: '坏输出路径',
          inputs: [{ inputId: 'inp_csv', name: 'csv', label: 'CSV', type: 'string', required: true }],
          steps: [
            { stepId: 's1', title: '解析', capabilityId: 'file.parse-table', capabilityVersion: 1, bindings: { rawText: { source: 'input', inputId: 'inp_csv', name: 'csv' } } },
            { stepId: 's2', title: '过滤', capabilityId: 'data.filter-records', capabilityVersion: 1, bindings: { records: { source: 'step', stepId: 's1', path: 'noSuchField' }, field: { source: 'const', value: 'a' }, equals: { source: 'const', value: 'b' } } },
          ],
        },
        catalogSignature: 'c',
        rulesVersion: 'r',
        graphContentId: graphId,
        policy,
      }).ok,
    ).toBe(false)
    expect(
      buildQualificationPlan({
        content: {
          title: '不支持源',
          inputs: [],
          steps: [
            { stepId: 's1', title: '解析', capabilityId: 'file.parse-table', capabilityVersion: 1, bindings: { rawText: { source: 'variable', name: 'x' } as never } },
          ],
        },
        catalogSignature: 'c',
        rulesVersion: 'r',
        graphContentId: graphId,
        policy,
      }).ok,
    ).toBe(false)

    // eligibility: manual confirm missing evidence & expectedTrialPlanDigest mismatch
    const plan = makePlan()
    const okAssess = assessReleaseEligibility({
      head: pureHead,
      version: pureVersion,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: graphId,
      policy,
      verifiedEvidence: makeEv(plan.planDigest),
      expectedTrialPlanDigest: 'kt-plan:cov-1',
    })
    expect(okAssess.canConfirm).toBe(true)

    const missingManual = assessReleaseEligibility({
      head: pureHead,
      version: pureVersion,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: graphId,
      policy,
      verifiedEvidence: makeEv(plan.planDigest, { manualConfirmedStepIds: [] }),
    })
    expect(missingManual.canConfirm).toBe(false)

    const wrongTrialPlan = assessReleaseEligibility({
      head: pureHead,
      version: pureVersion,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: graphId,
      policy,
      verifiedEvidence: makeEv(plan.planDigest, { trialPlanDigest: 'kt-plan:different' }),
      expectedTrialPlanDigest: 'kt-plan:cov-1',
    })
    expect(wrongTrialPlan.canConfirm).toBe(false)

    expect(
      computeLiveReleaseEffectiveState(
        {
          state: 'revoked',
          designId: pureHead.designId,
          designVersion: 1,
          designRevision: 1,
          designContentDigest: pureDigest,
          graphContentId: graphId,
          catalogSignature: catalog.registrySignature,
          rulesVersion: catalog.rulesVersion,
          policyVersion: policy.policyVersion,
          policyDigest: policy.policyDigest,
        },
        {
          designHead: pureHead,
          designHealth: { status: 'ok' },
          graphContentId: graphId,
          catalogSignature: catalog.registrySignature,
          rulesVersion: catalog.rulesVersion,
          policyVersion: policy.policyVersion,
          policyDigest: policy.policyDigest,
        },
      ).effectiveState,
    ).toBe('revoked')

    // indexed-db listLatestByDesignIds happy path + corrupted fallback
    const idbFactory = new IDBFactory()
    const repo = createIndexedDbReleaseRepository({ factory: idbFactory, dbName: 'patmail-rc-idx-cov' })
    const ev = makeEv(plan.planDigest)
    const evSummary = buildPersistedTrialEvidenceSummary(ev)
    const reqDigest = computeReleaseRequestDigest({
      intent: 'create_rc',
      expectedRevision: 0,
      releaseId: 'kr_idx_01',
      title: pureContent.title,
      designId: pureHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: pureDigest,
      frozenPlanDigest: plan.planDigest,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: graphId,
      evidenceDigest: evSummary.evidenceDigest,
    })
    const permit = issueTrustedReleaseCommitPermit({
      scopeKey: scopeA.scopeKey,
      releaseId: 'kr_idx_01',
      operationId: 'krop_idx_01',
      intent: 'create_rc',
      expectedRevision: 0,
      requestDigest: reqDigest,
    })
    const created = await repo.create({
      scope: scopeA,
      releaseId: 'kr_idx_01',
      operationId: 'krop_idx_01',
      intent: 'create_rc',
      expectedRevision: 0,
      commitPermit: permit,
      title: pureContent.title,
      designId: pureHead.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: pureDigest,
      frozenPlanDigest: plan.planDigest,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: graphId,
      evidenceSummary: evSummary,
      assessment: okAssess,
    })
    expect(created.ok).toBe(true)
    const latest = await repo.listLatestByDesignIds!(scopeA, [pureHead.designId, 'kd_missing'])
    expect(latest.ok).toBe(true)
    if (latest.ok) {
      expect(latest.data[pureHead.designId]?.head?.releaseId).toBe('kr_idx_01')
      expect(latest.data['kd_missing']).toBeNull()
    }
    repo.close()
  })
})
