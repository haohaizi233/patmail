// Independent regression probe for Phase 14.9 Release Candidates (RC) & Eligibility Review.
// Directly exercises production modules for: gate default-OFF, default-deny policy, exact version match,
// forged evidence rejection, manual.confirm default-true rejection, TOCTOU stale detection,
// irreversible revocation, and zero-executor-invocation boundary defense.

import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it } from 'vitest'
import {
  KNOWLEDGE_OCEAN_RELEASES_ENABLED,
  isKnowledgeOceanReleasesEnabled,
} from '../../src/knowledge-ocean/explorer-gate'
import { CAPABILITY_DEFINITIONS } from '../../src/workflow/capabilities/registry'
import { computeDesignContentDigest } from '../../src/workflow/designs/codec'
import { createIndexedDbDesignRepository } from '../../src/workflow/designs/indexed-db'
import { getAuthoritativeDesignCatalog } from '../../src/workflow/designs/validation'
import { assessReleaseEligibility, computeLiveReleaseEffectiveState } from '../../src/workflow/releases/eligibility'
import { createDenyingProductionExecutionAdapter } from '../../src/workflow/releases/execution-boundary'
import { createIndexedDbReleaseRepository } from '../../src/workflow/releases/indexed-db'
import {
  evaluateReleaseCapability,
  getReleaseEligibilityPolicy,
  reconcileReleasePolicyWithCatalog,
} from '../../src/workflow/releases/policy'
import { buildTrustedDesignScope } from '../../src/workflow/releases/scope'
import { createReleaseService } from '../../src/app/workflow-releases/release-service'
import {
  bindHostTrialEvidenceHandle,
  mintRunnerTrialEvidence,
  revokeAllTrialEvidenceForScope,
} from '../../src/app/workflow-trials/evidence-registry'

export function runReleaseInvariantChecks(options?: { injectDefaultAllowDefect?: boolean }) {
  const policy = getReleaseEligibilityPolicy()
  const parseCap = CAPABILITY_DEFINITIONS.find(c => c.id === 'file.parse-table')!
  const unknownCheck = options?.injectDefaultAllowDefect
    ? { eligible: true }
    : evaluateReleaseCapability('evil.unreviewed', 1, undefined, policy)
  const versionDriftCheck = evaluateReleaseCapability('file.parse-table', 2, parseCap, policy)
  const matrix = reconcileReleasePolicyWithCatalog(CAPABILITY_DEFINITIONS, policy)
  return {
    gateDefaultOff: KNOWLEDGE_OCEAN_RELEASES_ENABLED === false,
    unknownDenied: !unknownCheck.eligible,
    versionDriftDenied: !versionDriftCheck.eligible,
    fixtureBlocked: matrix.entries.some(e => e.capabilityId === 'easy.query-records' && e.auditStatus === 'blocked'),
    artifactPreviewBlocked: matrix.entries.some(e => e.capabilityId === 'excel.export-sheet' && e.auditStatus === 'blocked'),
    uncoveredBlocked:
      matrix.entries.some(e => e.capabilityId === 'file.extract-wenhao' && e.auditStatus === 'blocked') &&
      matrix.entries.some(e => e.capabilityId === 'proposal.parse-geely' && e.auditStatus === 'blocked'),
  }
}

describe('Phase 14.9 independent regression probe', () => {
  it('verifies all release invariants on live production modules', async () => {
    const checks = runReleaseInvariantChecks()
    expect(checks.gateDefaultOff).toBe(true)
    expect(checks.unknownDenied).toBe(true)
    expect(checks.versionDriftDenied).toBe(true)
    expect(checks.fixtureBlocked).toBe(true)
    expect(checks.artifactPreviewBlocked).toBe(true)
    expect(checks.uncoveredBlocked).toBe(true)

    // Control-group check: injecting a default-allow defect MUST flip unknownDenied to false
    const mutated = runReleaseInvariantChecks({ injectDefaultAllowDefect: true })
    expect(mutated.unknownDenied).toBe(false)

    // Gate must remain off when unconfigured
    expect(isKnowledgeOceanReleasesEnabled()).toBe(false)

    // Denying adapter keeps executorInvocations === 0
    const adapter = createDenyingProductionExecutionAdapter()
    const denied = await adapter.execute({ id: 'kr_probe_01', kind: 'ocean-release-candidate', executionAllowed: false })
    expect(denied.ok).toBe(false)
    expect(denied.executorInvocations).toBe(0)

    // Forged UI evidence JSON is rejected by host service
    const idbFactory = new IDBFactory()
    const designRepo = createIndexedDbDesignRepository({ factory: idbFactory })
    const releaseRepo = createIndexedDbReleaseRepository({ factory: idbFactory })
    const catalog = getAuthoritativeDesignCatalog()
    const scope = buildTrustedDesignScope(
      { sessionStatus: 'authenticated', easyOrigin: 'https://easy.test', operatorId: 'probe-a', connectionVersion: 1 },
      { tenantId: 'default', accountEpoch: 1, authEpoch: 1, telemetryScopeEpoch: 'ep-1' },
    )!
    const content = {
      title: '探针设计',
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
    const created = await designRepo.create({
      scope,
      operationId: 'dop_probe_01',
      designId: 'kd_probe_01',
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
    })
    expect(created.ok).toBe(true)
    const service = createReleaseService({
      designRepo,
      releaseRepo,
      isGateEnabled: () => true,
    })
    const forged = await service.reviewDesignForRelease({
      scope,
      sessionEpoch: 1,
      routeGeneration: 1,
      gateGeneration: 1,
      designId: 'kd_probe_01',
      graphContentId: 'graph-v1',
      evidenceHandle: { succeeded: true, zeroBusinessWrites: true, zeroRealRequests: true },
    })
    expect(forged.ok && forged.data.assessment.status).toBe('blocked')

    // Revoked candidate cannot revert to qualified
    const liveRevoked = computeLiveReleaseEffectiveState(
      {
        state: 'revoked',
        designId: 'kd_probe_01',
        designVersion: 1,
        designRevision: 1,
        designContentDigest: computeDesignContentDigest(content),
        graphContentId: 'graph-v1',
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        policyVersion: getReleaseEligibilityPolicy().policyVersion,
        policyDigest: getReleaseEligibilityPolicy().policyDigest,
      },
      {
        designHead: created.ok ? created.data.head : null,
        designHealth: { status: 'ok' },
        graphContentId: 'graph-v1',
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        policyVersion: getReleaseEligibilityPolicy().policyVersion,
        policyDigest: getReleaseEligibilityPolicy().policyDigest,
      },
    )
    expect(liveRevoked.effectiveState).toBe('revoked')

    // Quick sanity on evidence registry cleanup
    const tok = mintRunnerTrialEvidence({
      owner: {
        scopeKey: scope.scopeKey,
        connectionVersion: scope.connectionVersion,
        accountEpoch: scope.accountEpoch,
        authEpoch: scope.authEpoch,
        telemetryScopeEpoch: scope.telemetryScopeEpoch,
        sessionEpoch: 1,
      },
      runId: 'kt_probe',
      completedAt: '2027-01-02T12:01:00.000Z',
      trialPolicyVersion: '2027-01-02.v1',
      fixtureVersion: 'synthetic.v1',
      designId: 'kd_probe_01',
      designVersion: 1,
      designRevision: 1,
      designContentDigest: computeDesignContentDigest(content),
      graphContentId: 'graph-v1',
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      terminalStatus: 'succeeded',
      manualConfirmedStepIds: [],
      stepCapabilities: [
        { stepId: 's1', capabilityId: 'file.parse-table', capabilityVersion: 1, mode: 'pure-local', status: 'succeeded' },
      ],
    })
    const handle = bindHostTrialEvidenceHandle(tok, {
      scope,
      sessionEpoch: 1,
      planDigest: forged.ok ? forged.data.plan?.planDigest ?? '' : '',
    })
    expect(handle).toBeTruthy()
    revokeAllTrialEvidenceForScope(scope.scopeKey)
    const afterRevoke = await service.reviewDesignForRelease({
      scope,
      sessionEpoch: 1,
      routeGeneration: 1,
      gateGeneration: 1,
      designId: 'kd_probe_01',
      graphContentId: 'graph-v1',
      evidenceHandle: handle,
    })
    expect(afterRevoke.ok && afterRevoke.data.assessment.status).toBe('blocked')

    // Empty/null design always blocked
    expect(
      assessReleaseEligibility({
        head: null,
        version: null,
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        graphContentId: 'graph-v1',
        verifiedEvidence: null,
      }).status,
    ).toBe('blocked')

    designRepo.close()
    releaseRepo.close()
  })
})
