// Targeted unit tests pushing src/workflow/enterprise-control/** >= 90% lines / >= 85% branches.

import { describe, expect, it } from 'vitest'
import { buildApprovalArtifactFromDesign, validateApprovalArtifact } from '../../../src/workflow/enterprise-control/artifact'
import {
  canonicalizeEnterpriseJson,
  computeEnterpriseDomainDigest,
  parseJsonStrict,
} from '../../../src/workflow/enterprise-control/canonical'
import {
  ENTERPRISE_AUTH_KIND,
  ENTERPRISE_DECISION_KIND,
  ENTERPRISE_RECEIPT_KIND,
  ENTERPRISE_SUBMISSION_KIND,
  isEnterpriseControlId,
  isEnterpriseControlPayload,
  PRODUCTION_EXEC_PURPOSE,
  SYNTHETIC_AUTH_PURPOSE,
} from '../../../src/workflow/enterprise-control/contracts'
import {
  decodeAuditEvent,
  decodeAuthorizationReceipt,
  decodeAuthorizationSummary,
  decodeCapabilitiesResponse,
  decodeDecisionSummary,
  decodeSubmissionSummary,
} from '../../../src/workflow/enterprise-control/decoder'
import { createDenyingEnterpriseExecutionAdapter } from '../../../src/workflow/enterprise-control/execution-boundary'
import type { DesignContentV1 } from '../../../src/workflow/designs/contracts'

const BASE_ARTIFACT = {
  schemaVersion: 1,
  kind: 'ocean-approval-artifact',
  artifactId: 'art_cov_001',
  graphContentId: 'graph-content-v2-synthetic',
  catalogSignature: 'cat-sig-synthetic-v1',
  rulesVersion: 'rules-v1',
  inputs: [{ inputId: 'inp_csv', name: 'rawCsv', type: 'string', required: true }],
  steps: [
    {
      stepId: 'step_parse',
      capabilityId: 'file.parse-table',
      capabilityVersion: 1,
      bindings: { rawText: { source: 'input', inputId: 'inp_csv', name: 'rawCsv' } },
    },
    {
      stepId: 'step_filter',
      capabilityId: 'data.filter-records',
      capabilityVersion: 1,
      bindings: {
        records: { source: 'step', stepId: 'step_parse', path: 'records' },
        field: { source: 'const', valueKind: 'field_identifier', token: 'status' },
        equals: { source: 'const', valueKind: 'enum_token', token: 'active' },
      },
    },
  ],
}

describe('enterprise-control full branch coverage', () => {
  it('maps Phase 14.7 di_* input IDs deterministically to inp_* in buildApprovalArtifactFromDesign', () => {
    const design: DesignContentV1 = {
      title: '测试映射设计',
      inputs: [{ inputId: 'di_csv_01', name: 'rawCsv', label: 'CSV', type: 'string', required: true }],
      steps: [
        {
          stepId: 'step_1',
          title: '解析',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          bindings: { rawText: { source: 'input', inputId: 'di_csv_01', name: 'rawCsv' } },
        },
        {
          stepId: 'step_2',
          title: '筛选',
          capabilityId: 'data.filter-records',
          capabilityVersion: 1,
          bindings: {
            records: { source: 'step', stepId: 'step_1', path: 'records' },
            field: { source: 'const', value: 'status' },
            equals: { source: 'const', value: 'active' },
          },
        },
      ],
    }
    const res = buildApprovalArtifactFromDesign(design, {
      artifactId: 'art_mapped_01',
      graphContentId: 'graph-content-v2-synthetic',
      catalogSignature: 'cat-sig-v1',
      rulesVersion: 'rules-v1',
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.artifact.inputs[0]?.inputId).toBe('inp_csv_01')
      expect(res.artifact.steps[0]?.bindings.rawText).toEqual({
        source: 'input',
        inputId: 'inp_csv_01',
        name: 'rawCsv',
      })
    }

    // Rejects unsupported input type & non-token const literal
    const badInput = buildApprovalArtifactFromDesign(
      {
        ...design,
        inputs: [{ inputId: 'di_f', name: 'f', label: 'F', type: 'fileRef', required: true }],
      },
      { artifactId: 'art_bad_1', graphContentId: 'graph-123', catalogSignature: 'sig-123', rulesVersion: 'v1' },
    )
    expect(badInput.ok).toBe(false)

    const badConst = buildApprovalArtifactFromDesign(
      {
        ...design,
        steps: [
          design.steps[0],
          {
            stepId: 'step_2',
            title: '筛选',
            capabilityId: 'data.filter-records',
            capabilityVersion: 1,
            bindings: {
              records: { source: 'step', stepId: 'step_1', path: 'records' },
              field: { source: 'const', value: 'secret@example.com' },
            },
          },
        ],
      },
      { artifactId: 'art_bad_2', graphContentId: 'graph-123', catalogSignature: 'sig-123', rulesVersion: 'v1' },
    )
    expect(badConst.ok).toBe(false)
  })

  it('covers validateApprovalArtifact negative branches', () => {
    expect(validateApprovalArtifact(null).ok).toBe(false)
    expect(validateApprovalArtifact({ ...BASE_ARTIFACT, extra: 1 }).ok).toBe(false)
    expect(validateApprovalArtifact({ ...BASE_ARTIFACT, schemaVersion: 2 }).ok).toBe(false)
    expect(validateApprovalArtifact({ ...BASE_ARTIFACT, artifactId: 'bad_id' }).ok).toBe(false)
    expect(validateApprovalArtifact({ ...BASE_ARTIFACT, graphContentId: 'a' }).ok).toBe(false)
    expect(validateApprovalArtifact({ ...BASE_ARTIFACT, catalogSignature: 'a' }).ok).toBe(false)
    expect(validateApprovalArtifact({ ...BASE_ARTIFACT, rulesVersion: '' }).ok).toBe(false)
    expect(validateApprovalArtifact({ ...BASE_ARTIFACT, inputs: 'bad' }).ok).toBe(false)
    expect(validateApprovalArtifact({ ...BASE_ARTIFACT, steps: [] }).ok).toBe(false)

    expect(
      validateApprovalArtifact({ ...BASE_ARTIFACT, inputs: [{ inputId: 'bad', name: 'x', type: 'string', required: true }] }).ok,
    ).toBe(false)
    expect(
      validateApprovalArtifact({
        ...BASE_ARTIFACT,
        inputs: [
          { inputId: 'inp_1', name: 'x', type: 'string', required: true },
          { inputId: 'inp_1', name: 'y', type: 'string', required: true },
        ],
      }).ok,
    ).toBe(false)
    expect(
      validateApprovalArtifact({
        ...BASE_ARTIFACT,
        steps: [BASE_ARTIFACT.steps[0], BASE_ARTIFACT.steps[0]],
      }).ok,
    ).toBe(false)
    expect(
      validateApprovalArtifact({
        ...BASE_ARTIFACT,
        steps: [
          BASE_ARTIFACT.steps[0],
          {
            stepId: 's_bad_out',
            capabilityId: 'data.filter-records',
            capabilityVersion: 1,
            bindings: { records: { source: 'step', stepId: 'step_parse', path: 'nope' } },
          },
        ],
      }).ok,
    ).toBe(false)
    expect(
      validateApprovalArtifact({
        ...BASE_ARTIFACT,
        steps: [
          {
            stepId: 's_bad_src',
            capabilityId: 'file.parse-table',
            capabilityVersion: 1,
            bindings: { rawText: { source: 'unknown' } },
          },
        ],
      }).ok,
    ).toBe(false)
    expect(
      validateApprovalArtifact({
        ...BASE_ARTIFACT,
        steps: [
          BASE_ARTIFACT.steps[0],
          {
            stepId: 's_bad_const',
            capabilityId: 'data.filter-records',
            capabilityVersion: 1,
            bindings: {
              records: { source: 'step', stepId: 'step_parse', path: 'records' },
              field: { source: 'const', valueKind: 'field_identifier', token: 'constructor' },
            },
          },
        ],
      }).ok,
    ).toBe(false)
  })

  it('covers canonical JSON, strict parser, and digest error/edge branches', () => {
    expect(canonicalizeEnterpriseJson(-0)).toEqual({ ok: true, json: '0', bytes: 1 })
    expect(canonicalizeEnterpriseJson([1, true, null, 'hi'])).toEqual({
      ok: true,
      json: '[1,true,null,"hi"]',
      bytes: 18,
    })
    expect(parseJsonStrict('{"a":1,"b":[true,null,"x"]}').ok).toBe(true)
    expect(parseJsonStrict('{"a":1,"a":2}').ok).toBe(false)
    expect(parseJsonStrict('{"constructor":{}}').ok).toBe(false)
    expect(parseJsonStrict('{bad').ok).toBe(false)
    expect(computeEnterpriseDomainDigest('ec-artifact', { a: 1 }).startsWith('ec-artifact:')).toBe(true)

    expect(canonicalizeEnterpriseJson(Number.POSITIVE_INFINITY).ok).toBe(false)
    expect(canonicalizeEnterpriseJson(Number.MAX_SAFE_INTEGER + 2).ok).toBe(false)
    expect(canonicalizeEnterpriseJson({ constructor: 1 }).ok).toBe(false)
    expect(canonicalizeEnterpriseJson(undefined).ok).toBe(false)
    expect(() => computeEnterpriseDomainDigest('bad:tag', {})).toThrow()

    const cyc: Record<string, unknown> = {}
    cyc.self = cyc
    expect(canonicalizeEnterpriseJson(cyc).ok).toBe(false)
  })

  it('covers contracts helpers and non-enterprise execution boundary branch', async () => {
    expect(isEnterpriseControlId('ers_1234')).toBe(true)
    expect(isEnterpriseControlId(123)).toBe(false)
    expect(isEnterpriseControlPayload('eau_1234')).toBe(true)
    expect(isEnterpriseControlPayload({ kind: ENTERPRISE_SUBMISSION_KIND })).toBe(true)
    expect(isEnterpriseControlPayload({ purpose: PRODUCTION_EXEC_PURPOSE })).toBe(true)
    expect(isEnterpriseControlPayload({ receiptId: 'ear_1234' })).toBe(true)
    expect(isEnterpriseControlPayload({ normal: true })).toBe(false)
    expect(isEnterpriseControlPayload(null)).toBe(false)

    const adapter = createDenyingEnterpriseExecutionAdapter()
    const ecRes = await adapter.execute({ id: 'ers_0001' })
    const nonEcRes = await adapter.execute({ id: 'normal_1' })
    expect(ecRes.ok).toBe(false)
    expect(nonEcRes.ok).toBe(false)
    expect(adapter.getStats()).toEqual({ deniedCount: 2, executorInvocations: 0 })
  })

  it('covers all decoder positive & negative branches', () => {
    // Capabilities
    expect(decodeCapabilitiesResponse(null).ok).toBe(false)
    expect(decodeCapabilitiesResponse({ schemaVersion: 1, productionExecutionEnabled: true }).ok).toBe(false)
    expect(
      decodeCapabilitiesResponse({
        schemaVersion: 1,
        controlEnabled: true,
        syntheticAuthEnabled: true,
        productionExecutionEnabled: false,
        organizationId: 'org-1',
        gateEpoch: 1,
        policyRevision: 1,
        policyDigest: 'ec-policy:1',
        requiredApprovals: 1,
        authTtlSeconds: 90,
        allowedCapabilities: [{ id: 'file.parse-table', version: 1 }],
        permissions: ['ocean_release:submit'],
      }).ok,
    ).toBe(true)
    expect(
      decodeCapabilitiesResponse({
        schemaVersion: 1,
        controlEnabled: true,
        syntheticAuthEnabled: true,
        productionExecutionEnabled: false,
        organizationId: 'org-1',
        gateEpoch: 1,
        policyRevision: 1,
        policyDigest: 'ec-policy:1',
        requiredApprovals: 1,
        authTtlSeconds: 90,
        allowedCapabilities: [{ id: 123, version: 1 }],
        permissions: [],
      }).ok,
    ).toBe(false)

    // Submission
    const validSub = {
      schemaVersion: 1,
      kind: ENTERPRISE_SUBMISSION_KIND,
      submissionId: 'ers_0001',
      organizationId: 'org-1',
      departmentId: 'dept-ip',
      submitterActorId: 'usr_1',
      revision: 1,
      status: 'SUBMITTED',
      validityStatus: 'CURRENT',
      evidenceTier: 'server_verified_artifact',
      executionAllowed: false,
      sourceReleaseId: 'kr_0001',
      sourceCandidateVersion: 1,
      sourceCandidateRevision: 1,
      sourceDesignId: 'kd_0001',
      sourceDesignVersion: 1,
      sourceDesignRevision: 1,
      artifactId: 'art_0001',
      artifactDigest: 'ec-artifact:1',
      policyRevision: 1,
      riskLevel: 'low',
      requiredApprovals: 1,
      blockingCodes: ['CODE_A'],
      createdAt: '2027-01-01T00:00:00Z',
      updatedAt: '2027-01-01T00:00:00Z',
    }
    expect(decodeSubmissionSummary(validSub).ok).toBe(true)
    expect(decodeSubmissionSummary({ ...validSub, executionAllowed: true }).ok).toBe(false)
    expect(decodeSubmissionSummary({ ...validSub, status: 'UNKNOWN' }).ok).toBe(false)
    expect(decodeSubmissionSummary(null).ok).toBe(false)

    // Decision
    const validDec = {
      schemaVersion: 1,
      kind: ENTERPRISE_DECISION_KIND,
      approvalId: 'eap_0001',
      organizationId: 'org-1',
      submissionId: 'ers_0001',
      submissionRevision: 1,
      artifactDigest: 'ec-artifact:1',
      policyRevision: 1,
      reviewerActorId: 'usr_rev',
      decision: 'APPROVED',
      reasonCode: 'VERIFIED_LOW_RISK_PURE_PILOT',
      note: '',
      decisionDigest: 'dig-1',
      executionAllowed: false,
      decidedAt: '2027-01-01T00:00:00Z',
    }
    expect(decodeDecisionSummary(validDec).ok).toBe(true)
    expect(decodeDecisionSummary({ ...validDec, decision: 'MAYBE' }).ok).toBe(false)
    expect(decodeDecisionSummary({ ...validDec, executionAllowed: true }).ok).toBe(false)
    expect(decodeDecisionSummary(null).ok).toBe(false)

    // Authorization
    const validAuth = {
      schemaVersion: 1,
      kind: ENTERPRISE_AUTH_KIND,
      grantId: 'eau_0001',
      organizationId: 'org-1',
      subjectActorId: 'usr_1',
      installationId: 'inst_1',
      submissionId: 'ers_0001',
      submissionRevision: 1,
      sourceReleaseId: 'kr_0001',
      artifactDigest: 'ec-artifact:1',
      policyRevision: 1,
      gateEpoch: 1,
      keyId: 'kid_1',
      purpose: SYNTHETIC_AUTH_PURPOSE,
      maxRedemptions: 1,
      state: 'ISSUED',
      executionAllowed: false,
      issuedAt: '2027-01-01T00:00:00Z',
      expiresAt: '2027-01-01T00:01:30Z',
    }
    expect(decodeAuthorizationSummary(validAuth).ok).toBe(true)
    expect(decodeAuthorizationSummary({ ...validAuth, purpose: PRODUCTION_EXEC_PURPOSE }).ok).toBe(false)
    expect(decodeAuthorizationSummary({ ...validAuth, state: 'BAD' }).ok).toBe(false)
    expect(decodeAuthorizationSummary(null).ok).toBe(false)

    // Receipt
    const validRec = {
      schemaVersion: 1,
      kind: ENTERPRISE_RECEIPT_KIND,
      receiptId: 'ear_0001',
      grantId: 'eau_0001',
      organizationId: 'org-1',
      subjectActorId: 'usr_1',
      installationId: 'inst_1',
      submissionId: 'ers_0001',
      submissionRevision: 1,
      artifactDigest: 'ec-artifact:1',
      purpose: SYNTHETIC_AUTH_PURPOSE,
      receiptKind: 'synthetic_authorization_validation',
      executionOccurred: false,
      executorInvocations: 0,
      operationId: 'op_1',
      receiptDigest: 'dig-1',
      redeemedAt: '2027-01-01T00:00:10Z',
    }
    expect(decodeAuthorizationReceipt(validRec).ok).toBe(true)
    expect(decodeAuthorizationReceipt({ ...validRec, executionOccurred: true }).ok).toBe(false)
    expect(decodeAuthorizationReceipt({ ...validRec, executorInvocations: 1 }).ok).toBe(false)
    expect(decodeAuthorizationReceipt({ ...validRec, receiptId: 'bad' }).ok).toBe(false)
    expect(decodeAuthorizationReceipt(null).ok).toBe(false)

    // Audit event
    const validAud = {
      eventId: 'evt_1',
      eventType: 'SUBMISSION_CREATED',
      organizationId: 'org-1',
      actorId: 'usr_1',
      targetId: 'ers_0001',
      revision: 1,
      status: 'SUBMITTED',
      reasonCode: 'OK',
      digest: 'dig-1',
      createdAt: '2027-01-01T00:00:00Z',
    }
    expect(decodeAuditEvent(validAud).ok).toBe(true)
    expect(decodeAuditEvent({ ...validAud, revision: 'bad' }).ok).toBe(false)
    expect(decodeAuditEvent(null).ok).toBe(false)
  })
})
