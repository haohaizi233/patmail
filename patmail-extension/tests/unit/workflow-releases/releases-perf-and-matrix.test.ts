// Real performance & policy-matrix measurement test for Phase 14.9-R.
// Run non-coverage via `pnpm bench:ocean-releases` for wall-clock p95 budgets.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import os from 'node:os'
import { describe, expect, it } from 'vitest'
import { CAPABILITY_DEFINITIONS } from '../../../src/workflow/capabilities/registry'
import { computeDesignContentDigest } from '../../../src/workflow/designs/codec'
import type { DesignContentV1, DesignHead, DesignVersion } from '../../../src/workflow/designs/contracts'
import { getAuthoritativeDesignCatalog } from '../../../src/workflow/designs/validation'
import { buildQualificationPlan } from '../../../src/workflow/releases/candidate-plan'
import { computeReleaseRequestDigest } from '../../../src/workflow/releases/codec'
import { issueTrustedReleaseCommitPermit } from '../../../src/workflow/releases/commit-permit'
import { RELEASE_MATRIX_VERSION } from '../../../src/workflow/releases/contracts'
import { assessReleaseEligibility } from '../../../src/workflow/releases/eligibility'
import { buildPersistedTrialEvidenceSummary } from '../../../src/workflow/releases/evidence'
import { createIndexedDbReleaseRepository } from '../../../src/workflow/releases/indexed-db'
import { getReleaseEligibilityPolicy, reconcileReleasePolicyWithCatalog } from '../../../src/workflow/releases/policy'
import { buildTrustedDesignScope } from '../../../src/workflow/releases/scope'
import { TRIAL_FIXTURE_VERSION, TRIAL_POLICY_VERSION } from '../../../src/workflow/trials/contracts'

function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))
  return Number(sorted[idx].toFixed(3))
}

function summarize(samples: number[]) {
  return {
    n: samples.length,
    p50Ms: percentile(samples, 0.5),
    p95Ms: percentile(samples, 0.95),
    maxMs: Number(Math.max(...samples).toFixed(3)),
  }
}

describe('Phase 14.9-R real perf benchmarks & policy matrix export', () => {
  it('generates live policy matrix and measures 32-step review + 500-head pagination & summaries (n=20)', async () => {
    const outDir = resolve(process.cwd(), '..', 'docs', 'knowledge-ocean', 'acceptance')
    const catalog = getAuthoritativeDesignCatalog()
    const policy = getReleaseEligibilityPolicy()
    const matrix = reconcileReleasePolicyWithCatalog(CAPABILITY_DEFINITIONS, policy)
    if (process.env.PATMAIL_WRITE_PHASE149_ACCEPTANCE === '1') {
      writeFileSync(resolve(outDir, 'phase14-9-policy-matrix.json'), `${JSON.stringify(matrix, null, 2)}\n`)
    }

    // 1. 32-step static eligibility review (n=20)
    const steps32 = Array.from({ length: 32 }, (_, idx) => ({
      stepId: `step-${idx + 1}`,
      title: `解析步骤 ${idx + 1}`,
      capabilityId: 'file.parse-table',
      capabilityVersion: 1,
      bindings: { rawText: { source: 'input' as const, inputId: 'inp_csv', name: 'csv' } },
    }))
    const content32: DesignContentV1 = {
      title: '32步性能基准设计',
      inputs: [{ inputId: 'inp_csv', name: 'csv', label: 'CSV', type: 'string', required: true }],
      steps: steps32,
    }
    const digest32 = computeDesignContentDigest(content32)
    const head32: DesignHead = {
      schemaVersion: 1,
      kind: 'ocean-design',
      scopeKey: 'kd-scope:v1:https%3A%2F%2Feasy.test:default:bench',
      designId: 'kd_bench_32',
      title: content32.title,
      description: '',
      lifecycle: 'active',
      headVersion: 1,
      revision: 1,
      contentDigest: digest32,
      stepCount: 32,
      inputCount: 1,
      capabilityIds: ['file.parse-table'],
      compatibilityStatus: 'compatible',
      createdAt: '2027-01-02T12:00:00.000Z',
      updatedAt: '2027-01-02T12:00:00.000Z',
    }
    const ver32: DesignVersion = {
      schemaVersion: 1,
      scopeKey: head32.scopeKey,
      designId: head32.designId,
      version: 1,
      parentVersion: null,
      intent: 'create',
      createdAt: '2027-01-02T12:00:00.000Z',
      contentDigest: digest32,
      content: content32,
      source: { graphContentId: 'graph-v1', catalogSignature: catalog.registrySignature, rulesVersion: catalog.rulesVersion },
    }
    const plan32 = buildQualificationPlan({
      content: content32,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: 'graph-v1',
      policy,
    })
    expect(plan32.ok && plan32.plan).toBeTruthy()
    const ev32 = {
      scopeKey: head32.scopeKey,
      runId: 'kt_bench_32',
      completedAt: '2027-01-02T12:01:00.000Z',
      trialPolicyVersion: TRIAL_POLICY_VERSION,
      fixtureVersion: TRIAL_FIXTURE_VERSION,
      matrixVersion: RELEASE_MATRIX_VERSION,
      designId: head32.designId,
      designVersion: 1,
      designRevision: 1,
      designContentDigest: digest32,
      planDigest: plan32.plan!.planDigest,
      graphContentId: 'graph-v1',
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      terminalStatus: 'succeeded' as const,
      manualConfirmedStepIds: [],
      stepCapabilities: steps32.map(s => ({
        stepId: s.stepId,
        capabilityId: s.capabilityId,
        capabilityVersion: s.capabilityVersion,
        mode: 'pure-local' as const,
        status: 'succeeded' as const,
      })),
    }

    const reviewSamples: number[] = []
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now()
      const res = assessReleaseEligibility({
        head: head32,
        version: ver32,
        catalogCapabilities: CAPABILITY_DEFINITIONS,
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        graphContentId: 'graph-v1',
        policy,
        verifiedEvidence: ev32,
      })
      reviewSamples.push(performance.now() - t0)
      expect(res.status).toBe('eligible_for_confirmation')
    }

    // 2. 500-candidate indexed pagination & listLatestByDesignIds (n=20 warm reads on fake-indexeddb)
    const repo = createIndexedDbReleaseRepository({
      factory: new IDBFactory(),
      limits: { maxCandidatesPerScope: 500, maxVersionsPerCandidate: 200 },
    })
    const scope = buildTrustedDesignScope(
      { sessionStatus: 'authenticated', easyOrigin: 'https://easy.test', operatorId: 'bench', connectionVersion: 1 },
      { tenantId: 'default', accountEpoch: 1, authEpoch: 1, telemetryScopeEpoch: 'ep-1' },
    )!
    const oneStepContent: DesignContentV1 = {
      title: '基准候选',
      inputs: [{ inputId: 'inp_csv', name: 'csv', label: 'CSV', type: 'string', required: true }],
      steps: [
        {
          stepId: 's1',
          title: '解析',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          bindings: { rawText: { source: 'input', inputId: 'inp_csv', name: 'csv' } },
        },
      ],
    }
    const oneDigest = computeDesignContentDigest(oneStepContent)
    const onePlan = buildQualificationPlan({
      content: oneStepContent,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: 'graph-v1',
      policy,
    })

    for (let i = 1; i <= 500; i += 1) {
      const id = String(i).padStart(3, '0')
      const designId = `kd_bench_${String((i % 20) + 1).padStart(2, '0')}`
      const releaseId = `kr_bench_${id}`
      const operationId = `krop_bench_${id}`
      const title = `基准候选 ${id}`
      const oneEv = {
        scopeKey: scope.scopeKey,
        runId: 'kt_bench_1',
        completedAt: '2027-01-02T12:01:00.000Z',
        trialPolicyVersion: TRIAL_POLICY_VERSION,
        fixtureVersion: TRIAL_FIXTURE_VERSION,
        matrixVersion: RELEASE_MATRIX_VERSION,
        designId,
        designVersion: 1,
        designRevision: 1,
        designContentDigest: oneDigest,
        planDigest: onePlan.plan!.planDigest,
        graphContentId: 'graph-v1',
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        terminalStatus: 'succeeded' as const,
        manualConfirmedStepIds: [],
        stepCapabilities: [
          { stepId: 's1', capabilityId: 'file.parse-table', capabilityVersion: 1, mode: 'pure-local' as const, status: 'succeeded' as const },
        ],
      }
      const oneEvSummary = buildPersistedTrialEvidenceSummary(oneEv)
      const oneHead: DesignHead = {
        ...head32,
        scopeKey: scope.scopeKey,
        designId,
        title: oneStepContent.title,
        contentDigest: oneDigest,
        stepCount: 1,
      }
      const oneVer: DesignVersion = {
        ...ver32,
        scopeKey: scope.scopeKey,
        designId,
        contentDigest: oneDigest,
        content: oneStepContent,
      }
      const oneAssessment = assessReleaseEligibility({
        head: oneHead,
        version: oneVer,
        catalogCapabilities: CAPABILITY_DEFINITIONS,
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        graphContentId: 'graph-v1',
        policy,
        verifiedEvidence: oneEv,
      })
      const requestDigest = computeReleaseRequestDigest({
        intent: 'create_rc',
        expectedRevision: 0,
        releaseId,
        title,
        designId,
        designVersion: 1,
        designRevision: 1,
        designContentDigest: oneDigest,
        frozenPlanDigest: onePlan.plan!.planDigest,
        policyVersion: policy.policyVersion,
        policyDigest: policy.policyDigest,
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        graphContentId: 'graph-v1',
        evidenceDigest: oneEvSummary.evidenceDigest,
      })
      const commitPermit = issueTrustedReleaseCommitPermit({
        scopeKey: scope.scopeKey,
        releaseId,
        operationId,
        intent: 'create_rc',
        expectedRevision: 0,
        requestDigest,
      })
      const res = await repo.create({
        scope,
        releaseId,
        operationId,
        intent: 'create_rc',
        expectedRevision: 0,
        commitPermit,
        title,
        designId,
        designVersion: 1,
        designRevision: 1,
        designContentDigest: oneDigest,
        frozenPlanDigest: onePlan.plan!.planDigest,
        policyVersion: policy.policyVersion,
        policyDigest: policy.policyDigest,
        catalogSignature: catalog.registrySignature,
        rulesVersion: catalog.rulesVersion,
        graphContentId: 'graph-v1',
        evidenceSummary: oneEvSummary,
        assessment: oneAssessment,
      })
      if (!res.ok) throw new Error(res.message)
    }

    const pageSamples: number[] = []
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now()
      const page = await repo.list(scope, { page: 1, pageSize: 20 })
      pageSamples.push(performance.now() - t0)
      expect(page.ok && page.data.total).toBe(500)
      expect(page.ok && page.data.items.length).toBe(20)
    }

    const summaryIds = Array.from({ length: 20 }, (_, i) => `kd_bench_${String(i + 1).padStart(2, '0')}`)
    const summarySamples: number[] = []
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now()
      const res = await repo.listLatestByDesignIds!(scope, summaryIds)
      summarySamples.push(performance.now() - t0)
      expect(res.ok && Boolean(res.data['kd_bench_01']?.head)).toBe(true)
    }
    repo.close()

    const report = {
      generatedAt: new Date().toISOString(),
      environment: {
        os: `${os.platform()} ${os.release()}`,
        node: process.version,
        cpus: os.cpus().length,
        memoryGb: Math.round(os.totalmem() / 1024 / 1024 / 1024),
        idbBackend: 'fake-indexeddb (Node non-coverage benchmark)',
      },
      benchmarks: {
        staticEligibility32Steps: {
          budgetP95Ms: 100,
          ...summarize(reviewSamples),
          rawSamplesMs: reviewSamples.map(n => Number(n.toFixed(3))),
        },
        pagination500CandidatesPageSize20: {
          budgetP95Ms: 200,
          ...summarize(pageSamples),
          rawSamplesMs: pageSamples.map(n => Number(n.toFixed(3))),
        },
        listLatestByDesignIds20Of500: {
          budgetP95Ms: 200,
          ...summarize(summarySamples),
          rawSamplesMs: summarySamples.map(n => Number(n.toFixed(3))),
        },
      },
    }
    if (process.env.PATMAIL_WRITE_PHASE149_ACCEPTANCE === '1') {
      writeFileSync(resolve(outDir, 'phase14-9-perf-samples.json'), `${JSON.stringify(report, null, 2)}\n`)
    }
    expect(Number.isFinite(report.benchmarks.staticEligibility32Steps.p95Ms)).toBe(true)
    expect(Number.isFinite(report.benchmarks.pagination500CandidatesPageSize20.p95Ms)).toBe(true)
    expect(Number.isFinite(report.benchmarks.listLatestByDesignIds20Of500.p95Ms)).toBe(true)
    if (!process.env.CI) {
      expect(report.benchmarks.staticEligibility32Steps.p95Ms).toBeLessThanOrEqual(100)
      expect(report.benchmarks.pagination500CandidatesPageSize20.p95Ms).toBeLessThanOrEqual(200)
      expect(report.benchmarks.listLatestByDesignIds20Of500.p95Ms).toBeLessThanOrEqual(200)
    }
  }, 60_000)
})
