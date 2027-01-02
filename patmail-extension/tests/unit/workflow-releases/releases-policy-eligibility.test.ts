// Fail-first tests for Phase 14.9 pure release policy, qualification plan, codec, evidence & eligibility.
// Covers A03, A05, A06, A07, A08, A09, A11, A16, A17.

import { describe, expect, it } from 'vitest'
import { computeDesignContentDigest } from '../../../src/workflow/designs/codec'
import type { DesignContentV1, DesignHead, DesignVersion } from '../../../src/workflow/designs/contracts'
import { getAuthoritativeDesignCatalog } from '../../../src/workflow/designs/validation'
import { CAPABILITY_DEFINITIONS } from '../../../src/workflow/capabilities/registry'
import {
  buildQualificationPlan,
} from '../../../src/workflow/releases/candidate-plan'
import {
  canonicalizeReleaseJson,
  computeQualificationPlanDigest,
  computeReleaseCandidateDigest,
  decodeReleaseHead,
  decodeReleaseReceipt,
  decodeReleaseTransitionEvent,
  decodeReleaseVersionRecord,
  sanitizeReleaseDisplayText,
} from '../../../src/workflow/releases/codec'
import {
  RELEASE_LIMITS,
  RELEASE_POLICY_VERSION,
  RELEASE_SCHEMA_VERSION,
  canTransitionReleaseState,
  isValidReleaseId,
  isValidReleaseOperationId,
} from '../../../src/workflow/releases/contracts'
import {
  assessReleaseEligibility,
  computeLiveReleaseEffectiveState,
} from '../../../src/workflow/releases/eligibility'
import {
  buildPersistedTrialEvidenceSummary,
  validatePersistedEvidenceSummary,
  type VerifiedTrialEvidenceSnapshot,
} from '../../../src/workflow/releases/evidence'
import {
  evaluateReleaseCapability,
  getReleaseEligibilityPolicy,
  reconcileReleasePolicyWithCatalog,
} from '../../../src/workflow/releases/policy'

function makePureThreeStepContent(overrides: Partial<DesignContentV1> = {}): DesignContentV1 {
  return {
    title: '纯本地三步清洗链',
    description: 'parse -> filter -> dedupe',
    inputs: [
      {
        inputId: 'inp_csv_text',
        name: 'csv_text',
        label: 'CSV 文本',
        type: 'string',
        required: true,
      },
    ],
    steps: [
      {
        stepId: 'step-parse',
        title: '解析表格',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        bindings: {
          rawText: { source: 'input', inputId: 'inp_csv_text', name: 'csv_text' },
        },
        declaredOutputItemFields: {
          records: ['caseNo', 'status'],
        },
      },
      {
        stepId: 'step-filter',
        title: '过滤记录',
        capabilityId: 'data.filter-records',
        capabilityVersion: 1,
        bindings: {
          records: { source: 'step', stepId: 'step-parse', path: 'records' },
          field: { source: 'const', value: 'status' },
          equals: { source: 'const', value: 'open' },
        },
      },
      {
        stepId: 'step-dedupe',
        title: '去重记录',
        capabilityId: 'data.deduplicate-records',
        capabilityVersion: 1,
        bindings: {
          records: { source: 'step', stepId: 'step-filter', path: 'records' },
          keyField: { source: 'const', value: 'caseNo' },
        },
      },
    ],
    ...overrides,
  }
}

function makeDesignFixture(content: DesignContentV1 = makePureThreeStepContent()) {
  const catalog = getAuthoritativeDesignCatalog()
  const contentDigest = computeDesignContentDigest(content)
  const head: DesignHead = {
    schemaVersion: 1,
    kind: 'ocean-design',
    scopeKey: 'kd-scope:v1:https%3A%2F%2Feasy.test:default:op-a',
    designId: 'kd_rc_test_01',
    title: content.title,
    description: content.description ?? '',
    lifecycle: 'active',
    headVersion: 1,
    revision: 1,
    contentDigest,
    stepCount: content.steps.length,
    inputCount: content.inputs.length,
    capabilityIds: content.steps.map(s => s.capabilityId),
    compatibilityStatus: 'compatible',
    createdAt: '2027-01-02T12:00:00.000Z',
    updatedAt: '2027-01-02T12:00:00.000Z',
  }
  const version: DesignVersion = {
    schemaVersion: 1,
    scopeKey: head.scopeKey,
    designId: head.designId,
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
    verificationBasis: {
      verifiedAt: '2027-01-02T12:00:00.000Z',
      graphContentId: 'graph-v1',
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
    },
  }
  return { head, version, catalog }
}

function makeVerifiedEvidence(
  head: DesignHead,
  version: DesignVersion,
  planDigest: string,
  catalogSignature: string,
  rulesVersion: string,
  overrides: Partial<VerifiedTrialEvidenceSnapshot> = {},
): VerifiedTrialEvidenceSnapshot {
  return {
    scopeKey: head.scopeKey,
    runId: 'kt_run_001',
    completedAt: '2027-01-02T12:05:00.000Z',
    trialPolicyVersion: '2027-01-02.v1',
    fixtureVersion: 'synthetic.v1',
    matrixVersion: 'release-matrix-v1',
    designId: head.designId,
    designVersion: version.version,
    designRevision: head.revision,
    designContentDigest: version.contentDigest,
    planDigest,
    graphContentId: 'graph-v1',
    catalogSignature,
    rulesVersion,
    terminalStatus: 'succeeded',
    manualConfirmedStepIds: [],
    stepCapabilities: version.content.steps.map(s => ({
      stepId: s.stepId,
      capabilityId: s.capabilityId,
      capabilityVersion: s.capabilityVersion,
      mode: s.capabilityId === 'manual.confirm'
        ? 'manual-pause'
        : s.capabilityId === 'easy.query-records'
          ? 'fixture'
          : s.capabilityId === 'excel.export-sheet'
            ? 'artifact-preview'
            : 'pure-local',
      status: 'succeeded',
    })),
    ...overrides,
  }
}

describe('Phase 14.9 pure release policy, qualification plan & eligibility', () => {
  it('validates release IDs and forbids revoked -> qualified transition', () => {
    expect(isValidReleaseId('kr_abc123')).toBe(true)
    expect(isValidReleaseId('kd_abc123')).toBe(false)
    expect(isValidReleaseId('ko-temp-123')).toBe(false)
    expect(isValidReleaseOperationId('krop_abc123')).toBe(true)
    expect(isValidReleaseOperationId('kdop_abc123')).toBe(false)

    expect(canTransitionReleaseState('qualified', 'revoked')).toBe(true)
    expect(canTransitionReleaseState('qualified', 'stale')).toBe(true)
    expect(canTransitionReleaseState('revoked', 'qualified')).toBe(false)
    expect(canTransitionReleaseState('revoked', 'stale')).toBe(false)
  })

  it('A03: qualifies pure 3-step chain parse -> filter -> dedupe with verified evidence', () => {
    const { head, version, catalog } = makeDesignFixture()
    const policy = getReleaseEligibilityPolicy()
    const planRes = buildQualificationPlan({
      content: version.content,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: 'graph-v1',
      policy,
    })
    expect(planRes.ok).toBe(true)
    expect(planRes.plan?.kind).toBe('ocean-release-qualification-plan')
    expect(planRes.plan?.executionAllowed).toBe(false)

    const evidence = makeVerifiedEvidence(
      head,
      version,
      planRes.plan!.planDigest,
      catalog.registrySignature,
      catalog.rulesVersion,
    )
    const assessment = assessReleaseEligibility({
      head,
      version,
      catalogCapabilities: CAPABILITY_DEFINITIONS,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: 'graph-v1',
      policy,
      verifiedEvidence: evidence,
    })
    expect(assessment.status).toBe('eligible_for_confirmation')
    expect(assessment.canConfirm).toBe(true)
    expect(assessment.executionAllowed).toBe(false)
    expect(assessment.blockingItems).toHaveLength(0)
    expect(assessment.evidenceLevel).toBe('synthetic_sandbox_only')
  })

  it('A06: enforces default-deny exact version match and flags unknown catalog capabilities', () => {
    const policy = getReleaseEligibilityPolicy()
    const parseCap = CAPABILITY_DEFINITIONS.find(c => c.id === 'file.parse-table')!

    expect(evaluateReleaseCapability('file.parse-table', 1, parseCap, policy).eligible).toBe(true)
    // Strict exact version: version 2 or 0 MUST fail closed
    expect(evaluateReleaseCapability('file.parse-table', 2, parseCap, policy).eligible).toBe(false)
    expect(evaluateReleaseCapability('file.parse-table', 0, parseCap, policy).eligible).toBe(false)
    // Unknown capability
    expect(evaluateReleaseCapability('custom.evil-write', 1, undefined, policy).eligible).toBe(false)

    const reconciled = reconcileReleasePolicyWithCatalog(
      [...CAPABILITY_DEFINITIONS, { ...parseCap, id: 'future.unreviewed-cap', title: '未审核能力' }],
      policy,
    )
    expect(reconciled.entries.some(e => e.capabilityId === 'future.unreviewed-cap' && e.auditStatus === 'unaudited')).toBe(true)
  })

  it('A07: blocks easy.query-records (fixture) and excel.export-sheet (artifact-preview)', () => {
    const policy = getReleaseEligibilityPolicy()
    const easyContent: DesignContentV1 = {
      title: '包含夹具查询',
      inputs: [],
      steps: [
        {
          stepId: 'step-q',
          title: '查询',
          capabilityId: 'easy.query-records',
          capabilityVersion: 1,
          bindings: {},
        },
      ],
    }
    const easyFix = makeDesignFixture(easyContent)
    const easyAssessment = assessReleaseEligibility({
      head: easyFix.head,
      version: easyFix.version,
      catalogCapabilities: CAPABILITY_DEFINITIONS,
      catalogSignature: easyFix.catalog.registrySignature,
      rulesVersion: easyFix.catalog.rulesVersion,
      graphContentId: 'graph-v1',
      policy,
      verifiedEvidence: null,
    })
    expect(easyAssessment.status).toBe('blocked')
    expect(easyAssessment.blockingItems.some(i => i.code === 'RELEASE_FIXTURE_ONLY_BLOCKED')).toBe(true)

    const excelContent: DesignContentV1 = {
      title: '包含表格导出预览',
      inputs: [{ inputId: 'inp_rows', name: 'rows', label: '行数据', type: 'array', required: true }],
      steps: [
        {
          stepId: 'step-x',
          title: '导出',
          capabilityId: 'excel.export-sheet',
          capabilityVersion: 1,
          bindings: {
            records: { source: 'input', inputId: 'inp_rows', name: 'rows' },
            filename: { source: 'const', value: 'preview.xlsx' },
          },
        },
      ],
    }
    const excelFix = makeDesignFixture(excelContent)
    const excelAssessment = assessReleaseEligibility({
      head: excelFix.head,
      version: excelFix.version,
      catalogCapabilities: CAPABILITY_DEFINITIONS,
      catalogSignature: excelFix.catalog.registrySignature,
      rulesVersion: excelFix.catalog.rulesVersion,
      graphContentId: 'graph-v1',
      policy,
      verifiedEvidence: null,
    })
    expect(excelAssessment.status).toBe('blocked')
    expect(excelAssessment.blockingItems.some(i => i.code === 'RELEASE_ARTIFACT_PREVIEW_BLOCKED')).toBe(true)
  })

  it('A08: manual.confirm rejects default confirmed=true and requires genuine manual pause evidence', () => {
    const policy = getReleaseEligibilityPolicy()
    const manualContent: DesignContentV1 = {
      title: '人工确认流程',
      inputs: [],
      steps: [
        {
          stepId: 'step-m',
          title: '人工确认',
          capabilityId: 'manual.confirm',
          capabilityVersion: 1,
          bindings: {
            confirmed: { source: 'const', value: true },
          },
        },
      ],
    }
    const fix = makeDesignFixture(manualContent)
    const assessment = assessReleaseEligibility({
      head: fix.head,
      version: fix.version,
      catalogCapabilities: CAPABILITY_DEFINITIONS,
      catalogSignature: fix.catalog.registrySignature,
      rulesVersion: fix.catalog.rulesVersion,
      graphContentId: 'graph-v1',
      policy,
      verifiedEvidence: null,
    })
    expect(assessment.status).toBe('blocked')
    expect(assessment.blockingItems.some(i => i.code === 'RELEASE_MANUAL_CONFIRM_DEFAULT_TRUE')).toBe(true)
  })

  it('A09: rejects zero steps, duplicate stepId, unknown param, cycle/forward refs', () => {
    const policy = getReleaseEligibilityPolicy()
    const zero = buildQualificationPlan({
      content: { title: '空', inputs: [], steps: [] },
      catalogSignature: 'sig',
      rulesVersion: 'r1',
      graphContentId: 'g1',
      policy,
    })
    expect(zero.ok).toBe(false)

    const dup = buildQualificationPlan({
      content: makePureThreeStepContent({
        steps: [
          { stepId: 'dup', title: 'A', capabilityId: 'file.parse-table', capabilityVersion: 1, bindings: {} },
          { stepId: 'dup', title: 'B', capabilityId: 'file.parse-table', capabilityVersion: 1, bindings: {} },
        ],
      }),
      catalogSignature: 'sig',
      rulesVersion: 'r1',
      graphContentId: 'g1',
      policy,
    })
    expect(dup.ok).toBe(false)

    const fwd = buildQualificationPlan({
      content: {
        title: '前向引用',
        inputs: [],
        steps: [
          {
            stepId: 's1',
            title: '过滤',
            capabilityId: 'data.filter-records',
            capabilityVersion: 1,
            bindings: {
              records: { source: 'step', stepId: 's2', path: 'records' },
              field: { source: 'const', value: 'status' },
              equals: { source: 'const', value: 'open' },
            },
          },
          {
            stepId: 's2',
            title: '解析',
            capabilityId: 'file.parse-table',
            capabilityVersion: 1,
            bindings: {},
          },
        ],
      },
      catalogSignature: 'sig',
      rulesVersion: 'r1',
      graphContentId: 'g1',
      policy,
    })
    expect(fwd.ok).toBe(false)
  })

  it('A05 & A11: rejects mismatched evidence and marks drifted qualified RC as stale', () => {
    const { head, version, catalog } = makeDesignFixture()
    const policy = getReleaseEligibilityPolicy()
    const planRes = buildQualificationPlan({
      content: version.content,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: 'graph-v1',
      policy,
    })
    const staleEv = makeVerifiedEvidence(
      head,
      version,
      planRes.plan!.planDigest,
      catalog.registrySignature,
      catalog.rulesVersion,
      { designVersion: 99 },
    )
    const assessment = assessReleaseEligibility({
      head,
      version,
      catalogCapabilities: CAPABILITY_DEFINITIONS,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: 'graph-v1',
      policy,
      verifiedEvidence: staleEv,
    })
    expect(assessment.status).toBe('blocked')
    expect(assessment.blockingItems.some(i => i.code === 'RELEASE_EVIDENCE_MISMATCH')).toBe(true)

    const live = computeLiveReleaseEffectiveState(
      {
        state: 'qualified',
        designId: head.designId,
        designVersion: 1,
        designRevision: 1,
        designContentDigest: version.contentDigest,
        graphContentId: 'graph-v1',
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        policyVersion: RELEASE_POLICY_VERSION,
        policyDigest: policy.policyDigest,
      },
      {
        designHead: { ...head, revision: 2 },
        designHealth: { status: 'ok' },
        graphContentId: 'graph-v2',
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        policyVersion: 'release-eligibility-policy-v2',
        policyDigest: 'different-policy-digest',
      },
    )
    expect(live.effectiveState).toBe('stale')
    expect(live.displayLabel).toContain('已失效')
    expect(live.staleReasons.length).toBeGreaterThanOrEqual(3)
  })

  it('A16 & A17: rejects prototype pollution, getters, circular refs, unknown evidence fields & sanitizes text', () => {
    const protoObj = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as Record<string, unknown>
    expect(canonicalizeReleaseJson(protoObj).ok).toBe(false)

    const getterObj: Record<string, unknown> = {}
    Object.defineProperty(getterObj, 'secret', {
      enumerable: true,
      get() {
        return 'boom'
      },
    })
    expect(canonicalizeReleaseJson(getterObj).ok).toBe(false)

    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(canonicalizeReleaseJson(circular).ok).toBe(false)

    const forgedSummary = validatePersistedEvidenceSummary({
      schemaVersion: RELEASE_SCHEMA_VERSION,
      evidenceLevel: 'synthetic_sandbox_only',
      succeeded: true,
      zeroBusinessWrites: true,
      rawRows: [{ secret: 'x' }],
    })
    expect(forgedSummary.ok).toBe(false)

    expect(sanitizeReleaseDisplayText('=CMD|"/C calc"!A0')).not.toMatch(/^=/)
    expect(RELEASE_LIMITS.maxMetadataBytes).toBe(16_384)
    expect(computeQualificationPlanDigest({ a: 1, b: 2 })).toBe(computeQualificationPlanDigest({ b: 2, a: 1 }))
    expect(computeReleaseCandidateDigest({ a: 1, b: 2 })).toBe(computeReleaseCandidateDigest({ b: 2, a: 1 }))

    const decodedFuture = decodeReleaseVersionRecord({ schemaVersion: 999 })
    expect(decodedFuture.ok).toBe(false)

    const validEv = buildPersistedTrialEvidenceSummary(
      makeVerifiedEvidence(
        makeDesignFixture().head,
        makeDesignFixture().version,
        '0123456789abcdef0123456789abcdef',
        'cat',
        'r1',
      ),
    )
    expect(validatePersistedEvidenceSummary(validEv).ok).toBe(true)
  })

  it('covers edge/error branches across codec, evidence, candidate-plan, policy & eligibility', () => {
    // Codec edge cases
    expect(canonicalizeReleaseJson({ n: Number.NaN }).ok).toBe(false)
    expect(canonicalizeReleaseJson({ n: Number.POSITIVE_INFINITY }).ok).toBe(false)
    expect(canonicalizeReleaseJson({ n: Number.MAX_SAFE_INTEGER + 1 }).ok).toBe(false)
    expect(canonicalizeReleaseJson({ d: new Date() }).ok).toBe(false)
    expect(canonicalizeReleaseJson({ fn: () => 1 }).ok).toBe(false)
    expect(canonicalizeReleaseJson(null).ok).toBe(true)
    expect(canonicalizeReleaseJson({ negZero: -0 }).ok).toBe(true)
    let deep: unknown = 'leaf'
    for (let i = 0; i < 15; i += 1) deep = { child: deep }
    expect(canonicalizeReleaseJson(deep).ok).toBe(false)

    // Strict decoders
    expect(decodeReleaseHead(null).ok).toBe(false)
    expect(decodeReleaseHead({ schemaVersion: 2 }).ok).toBe(false)
    expect(decodeReleaseHead({ schemaVersion: 1, kind: 'wrong', executionAllowed: false }).ok).toBe(false)
    expect(decodeReleaseReceipt({ schemaVersion: 2 }).ok).toBe(false)
    expect(decodeReleaseReceipt(null).ok).toBe(false)
    expect(decodeReleaseTransitionEvent({ schemaVersion: 2 }).ok).toBe(false)
    expect(decodeReleaseTransitionEvent(null).ok).toBe(false)
    expect(decodeReleaseVersionRecord(null).ok).toBe(false)
    expect(decodeReleaseVersionRecord({ schemaVersion: 1, kind: 'ocean-release-candidate', executionAllowed: true }).ok).toBe(false)

    // Evidence invalid shapes
    expect(validatePersistedEvidenceSummary(null).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ schemaVersion: 2 }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ schemaVersion: 1, evidenceLevel: 'bad' }).ok).toBe(false)
    expect(validatePersistedEvidenceSummary({ schemaVersion: 1, evidenceLevel: 'synthetic_sandbox_only', honestDisclaimer: 'missing' }).ok).toBe(false)

    // Policy write/internal & unverified/blocking effect checks
    const parseCap = CAPABILITY_DEFINITIONS.find(c => c.id === 'file.parse-table')!
    expect(evaluateReleaseCapability('file.parse-table', 1, { ...parseCap, operationType: 'write' }).eligible).toBe(false)
    const unverifiedPolicy = getReleaseEligibilityPolicy({
      entries: [
        {
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          mode: 'pure-local',
          decision: 'eligible',
          effectSet: ['pure-computation'],
          verificationLevel: 'declared_only',
          requiredPermissionCategories: [],
          requiresExtraAudit: false,
          evidenceRef: 'test',
          reason: 'unverified',
        },
      ],
    })
    expect(evaluateReleaseCapability('file.parse-table', 1, parseCap, unverifiedPolicy).eligible).toBe(false)
    const badEffectPolicy = getReleaseEligibilityPolicy({
      entries: [
        {
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          mode: 'pure-local',
          decision: 'eligible',
          effectSet: ['network'],
          verificationLevel: 'verified_by_code_and_test',
          requiredPermissionCategories: [],
          requiresExtraAudit: false,
          evidenceRef: 'test',
          reason: 'bad effect',
        },
      ],
    })
    expect(evaluateReleaseCapability('file.parse-table', 1, parseCap, badEffectPolicy).eligible).toBe(false)

    // Candidate plan structural limits & errors
    const policy = getReleaseEligibilityPolicy()
    const tooManySteps = buildQualificationPlan({
      content: {
        title: '超多步骤',
        inputs: [],
        steps: Array.from({ length: 33 }, (_, i) => ({
          stepId: `s${i}`,
          title: `S${i}`,
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          bindings: {},
        })),
      },
      catalogSignature: 'sig',
      rulesVersion: 'r1',
      graphContentId: 'g1',
      policy,
    })
    expect(tooManySteps.ok).toBe(false)

    const badRefs = buildQualificationPlan({
      content: {
        title: '坏引用',
        inputs: [
          { inputId: 'i1', name: 'dup', label: 'A', type: 'string', required: true },
          { inputId: 'i2', name: 'dup', label: 'B', type: 'string', required: true },
        ],
        steps: [
          {
            stepId: 's1',
            title: 'S1',
            capabilityId: 'file.parse-table',
            capabilityVersion: 1,
            bindings: {
              unknownParam: { source: 'const', value: 'x' },
              rawText: { source: 'input', inputId: 'i99', name: 'missing' },
            },
          },
          {
            stepId: 's2',
            title: 'S2',
            capabilityId: 'data.filter-records',
            capabilityVersion: 1,
            bindings: {
              records: { source: 'step', stepId: 'no-such-step', path: 'records' },
            },
          },
        ],
      },
      catalogSignature: 'sig',
      rulesVersion: 'r1',
      graphContentId: 'g1',
      policy,
    })
    expect(badRefs.ok).toBe(false)

    // Eligibility archived/incompatible/unhealthy/digest-mismatch/uncovered
    const fix = makeDesignFixture()
    expect(
      assessReleaseEligibility({
        head: { ...fix.head, lifecycle: 'archived' },
        version: fix.version,
        designHealth: { status: 'corrupted', reason: 'bad' },
        catalogSignature: fix.catalog.registrySignature,
        rulesVersion: fix.catalog.rulesVersion,
        graphContentId: 'graph-v1',
        verifiedEvidence: null,
      }).status,
    ).toBe('blocked')
    expect(
      assessReleaseEligibility({
        head: { ...fix.head, compatibilityStatus: 'view_only', contentDigest: 'mismatch' },
        version: fix.version,
        catalogSignature: fix.catalog.registrySignature,
        rulesVersion: fix.catalog.rulesVersion,
        graphContentId: 'graph-v1',
        verifiedEvidence: null,
      }).status,
    ).toBe('blocked')

    // Uncovered wenhao & geely blocked
    const wenhaoCap = CAPABILITY_DEFINITIONS.find(c => c.id === 'file.extract-wenhao')!
    const wenhaoKey = wenhaoCap.parameterSchema.find(p => p.required)?.key ?? 'filePath'
    const wenhaoFix = makeDesignFixture({
      title: '文号提取',
      inputs: [{ inputId: 'inp_txt', name: 'text', label: '文本', type: wenhaoCap.parameterSchema.find(p => p.key === wenhaoKey)?.type ?? 'string', required: true }],
      steps: [
        {
          stepId: 'sw',
          title: '提取',
          capabilityId: 'file.extract-wenhao',
          capabilityVersion: 1,
          bindings: { [wenhaoKey]: { source: 'input', inputId: 'inp_txt', name: 'text' } },
        },
      ],
    })
    const wenhaoRes = assessReleaseEligibility({
      head: wenhaoFix.head,
      version: wenhaoFix.version,
      catalogSignature: wenhaoFix.catalog.registrySignature,
      rulesVersion: wenhaoFix.catalog.rulesVersion,
      graphContentId: 'graph-v1',
      verifiedEvidence: null,
    })
    expect(wenhaoRes.uncoveredCapabilities).toContain('file.extract-wenhao@v1')

    // Live effective state: missing, archived, incompatible, digest changed
    const liveMissing = computeLiveReleaseEffectiveState(
      {
        state: 'qualified',
        designId: fix.head.designId,
        designVersion: 1,
        designRevision: 1,
        designContentDigest: fix.version.contentDigest,
        graphContentId: 'graph-v1',
        catalogSignature: fix.catalog.registrySignature,
        rulesVersion: fix.catalog.rulesVersion,
        policyVersion: RELEASE_POLICY_VERSION,
        policyDigest: policy.policyDigest,
      },
      {
        designHead: null,
        designHealth: { status: 'missing_head', reason: 'gone' },
        graphContentId: 'graph-v1',
        catalogSignature: fix.catalog.registrySignature,
        rulesVersion: fix.catalog.rulesVersion,
        policyVersion: RELEASE_POLICY_VERSION,
        policyDigest: policy.policyDigest,
      },
    )
    expect(liveMissing.effectiveState).toBe('stale')
    expect(liveMissing.staleReasons).toContain('design_missing')
    expect(liveMissing.staleReasons).toContain('design_unhealthy')
  })
})
