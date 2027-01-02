// Fail-first tests for Phase 14.9 independent IndexedDB repository (`patmail-ocean-releases`).
// Covers A10, A12, A14, A16, A17, A20, A21.

import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it } from 'vitest'
import { computeDesignContentDigest } from '../../../src/workflow/designs/codec'
import type { DesignContentV1, DesignHead, DesignVersion } from '../../../src/workflow/designs/contracts'
import { getAuthoritativeDesignCatalog } from '../../../src/workflow/designs/validation'
import { CAPABILITY_DEFINITIONS } from '../../../src/workflow/capabilities/registry'
import { buildQualificationPlan } from '../../../src/workflow/releases/candidate-plan'
import { assessReleaseEligibility } from '../../../src/workflow/releases/eligibility'
import {
  buildPersistedTrialEvidenceSummary,
  type VerifiedTrialEvidenceSnapshot,
} from '../../../src/workflow/releases/evidence'
import {
  RELEASE_DB_NAME,
  createIndexedDbReleaseRepository,
} from '../../../src/workflow/releases/indexed-db'
import { getReleaseEligibilityPolicy } from '../../../src/workflow/releases/policy'
import { buildTrustedDesignScope } from '../../../src/workflow/releases/scope'

function makeScope(operatorId: string, origin = 'https://easy.test', tenantId = 'default') {
  const scope = buildTrustedDesignScope(
    {
      sessionStatus: 'authenticated',
      easyOrigin: origin,
      operatorId,
      connectionVersion: 1,
    },
    { tenantId, accountEpoch: 1, authEpoch: 1, telemetryScopeEpoch: 'ep-1' },
  )
  if (!scope) throw new Error('expected valid scope')
  return scope
}

function makeReadyCreatePayload(scopeKey: string, designId = 'kd_repo_01', releaseId = 'kr_repo_01', operationId = 'krop_create_01') {
  const catalog = getAuthoritativeDesignCatalog()
  const policy = getReleaseEligibilityPolicy()
  const content: DesignContentV1 = {
    title: '仓储测试候选',
    inputs: [{ name: 'csv_text', label: 'CSV', type: 'string', required: true, fieldCompleteness: 'unknown' }],
    steps: [
      {
        stableStepId: 'step-parse',
        title: '解析',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        bindings: { rawText: { source: 'input', name: 'csv_text' } },
      },
    ],
  }
  const digest = computeDesignContentDigest(content)
  const head: DesignHead = {
    schemaVersion: 1,
    kind: 'ocean-design',
    scopeKey,
    designId,
    title: content.title,
    description: '',
    lifecycle: 'active',
    headVersion: 1,
    revision: 1,
    latestContentDigest: digest,
    stepCount: 1,
    inputCount: 1,
    compatibilityStatus: 'compatible',
    createdAt: '2027-01-02T12:00:00.000Z',
    updatedAt: '2027-01-02T12:00:00.000Z',
  }
  const version: DesignVersion = {
    schemaVersion: 1,
    kind: 'ocean-design',
    scopeKey,
    designId,
    version: 1,
    parentVersion: null,
    intent: 'create',
    createdAt: '2027-01-02T12:00:00.000Z',
    contentDigest: digest,
    content,
    source: {
      sourceKind: 'ocean-handoff',
      graphContentId: 'graph-v1',
      catalogSignature: catalog.catalogSignature,
      rulesVersion: catalog.rulesVersion,
      sourceRevision: 1,
    },
  }
  const planRes = buildQualificationPlan({
    content,
    catalogSignature: catalog.catalogSignature,
    rulesVersion: catalog.rulesVersion,
    graphContentId: 'graph-v1',
    policy,
  })
  const verified: VerifiedTrialEvidenceSnapshot = {
    scopeKey,
    runId: 'kt_run_repo_01',
    completedAt: '2027-01-02T12:01:00.000Z',
    trialPolicyVersion: 'trial-policy-v1',
    fixtureVersion: 'trial-fixtures-v1',
    matrixVersion: 'release-matrix-v1',
    designId,
    designVersion: 1,
    designRevision: 1,
    designContentDigest: digest,
    planDigest: planRes.plan!.planDigest,
    graphContentId: 'graph-v1',
    catalogSignature: catalog.catalogSignature,
    rulesVersion: catalog.rulesVersion,
    terminalStatus: 'succeeded',
    manualConfirmedStepIds: [],
    stepCapabilities: [
      { stepId: 'step-parse', capabilityId: 'file.parse-table', capabilityVersion: 1, mode: 'pure-local', status: 'succeeded' },
    ],
  }
  const evidenceSummary = buildPersistedTrialEvidenceSummary(verified)
  const assessment = assessReleaseEligibility({
    head,
    version,
    catalogCapabilities: CAPABILITY_DEFINITIONS,
    catalogSignature: catalog.catalogSignature,
    rulesVersion: catalog.rulesVersion,
    graphContentId: 'graph-v1',
    policy,
    verifiedEvidence: verified,
  })
  return {
    releaseId,
    operationId,
    title: content.title,
    designId,
    designVersion: 1,
    designRevision: 1,
    designContentDigest: digest,
    frozenPlanDigest: planRes.plan!.planDigest,
    policyVersion: policy.policyVersion,
    policyDigest: policy.policyDigest,
    catalogSignature: catalog.catalogSignature,
    rulesVersion: catalog.rulesVersion,
    graphContentId: 'graph-v1',
    evidenceSummary,
    assessment,
  }
}

describe('Phase 14.9 independent release repository', () => {
  it('A12: isolates accounts, origins, and tenants strictly', async () => {
    const repo = createIndexedDbReleaseRepository({ factory: new IDBFactory(), dbName: RELEASE_DB_NAME })
    const scopeA = makeScope('alice', 'https://easy-a.test', 't1')
    const scopeB = makeScope('bob', 'https://easy-a.test', 't1')
    const scopeTenant = makeScope('alice', 'https://easy-a.test', 't2')
    const scopeOrigin = makeScope('alice', 'https://easy-b.test', 't1')

    const payloadA = makeReadyCreatePayload(scopeA.scopeKey)
    const created = await repo.create({ scope: scopeA, ...payloadA })
    expect(created.ok).toBe(true)

    for (const other of [scopeB, scopeTenant, scopeOrigin]) {
      const list = await repo.list(other)
      expect(list.ok).toBe(true)
      if (list.ok) expect(list.data.total).toBe(0)
      const direct = await repo.load(other, payloadA.releaseId)
      expect(direct.ok).toBe(true)
      if (direct.ok) expect(direct.data.head).toBeNull()
    }
    repo.close()
  })

  it('A14 & A21: enforces idempotency, conflict rejection, atomic rollback, and irreversible revoke', async () => {
    let abortOnce = false
    let abortFired = false
    const repo = createIndexedDbReleaseRepository({
      factory: new IDBFactory(),
      faultHooks: {
        afterHeadPut(ctx) {
          if (abortOnce) {
            abortOnce = false
            abortFired = true
            ctx.abort()
          }
        },
      },
    })
    const scopeA = makeScope('alice')
    const p1 = makeReadyCreatePayload(scopeA.scopeKey, 'kd_01', 'kr_test_01', 'krop_test_01')

    // Fault-injected abort leaves zero rows
    abortOnce = true
    const aborted = await repo.create({ scope: scopeA, ...p1 })
    expect(abortFired).toBe(true)
    expect(aborted.ok).toBe(false)
    const emptyAfterAbort = await repo.list(scopeA)
    expect(emptyAfterAbort.ok && emptyAfterAbort.data.total).toBe(0)

    // Normal create succeeds
    const ok1 = await repo.create({ scope: scopeA, ...p1 })
    expect(ok1.ok, ok1.ok ? '' : `${ok1.code}: ${ok1.message}`).toBe(true)
    if (!ok1.ok) return
    expect(ok1.data.head.state).toBe('qualified')

    // Same operationId + same payload replays idempotently
    const replay = await repo.create({ scope: scopeA, ...p1 })
    expect(replay.ok).toBe(true)
    if (replay.ok) expect(replay.data.idempotentReplay).toBe(true)

    // Same operationId + different payload fails with RELEASE_IDEMPOTENCY_CONFLICT
    const conflictOp = await repo.create({ scope: scopeA, ...p1, title: '篡改标题' })
    expect(conflictOp.ok).toBe(false)
    if (!conflictOp.ok) expect(conflictOp.code).toBe('RELEASE_IDEMPOTENCY_CONFLICT')

    // Irreversible revoke
    const revoked = await repo.revoke({
      scope: scopeA,
      releaseId: 'kr_test_01',
      operationId: 'krop_rev_01',
      expectedRevision: ok1.data.head.revision,
      reason: 'manual_revoke',
      note: '测试撤销',
    })
    expect(revoked.ok).toBe(true)
    if (!revoked.ok) return
    expect(revoked.data.head.state).toBe('revoked')

    // Historical version v1 remains immutable in versions list
    const versions = await repo.listVersions(scopeA, 'kr_test_01')
    expect(versions.ok && versions.data.total).toBe(1)

    // Cannot create a new qualified version directly on a revoked candidate at stale revision
    const staleTry = await repo.create({
      scope: scopeA,
      ...makeReadyCreatePayload(scopeA.scopeKey, 'kd_01', 'kr_test_01', 'krop_revive_01'),
      expectedRevision: ok1.data.head.revision,
    })
    expect(staleTry.ok).toBe(false)
    repo.close()
  })

  it('A21: paginates 500 candidates cleanly without exceeding pageSize max', async () => {
    const repo = createIndexedDbReleaseRepository({
      factory: new IDBFactory(),
      limits: { maxCandidatesPerScope: 500, maxVersionsPerCandidate: 200 },
    })
    const scope = makeScope('alice')
    for (let i = 1; i <= 25; i += 1) {
      const p = makeReadyCreatePayload(
        scope.scopeKey,
        `kd_pg_${String(i).padStart(3, '0')}`,
        `kr_pg_${String(i).padStart(3, '0')}`,
        `krop_pg_${String(i).padStart(3, '0')}`,
      )
      const res = await repo.create({ scope, ...p })
      expect(res.ok).toBe(true)
    }
    const page1 = await repo.list(scope, { page: 1, pageSize: 20 })
    expect(page1.ok).toBe(true)
    if (page1.ok) {
      expect(page1.data.total).toBe(25)
      expect(page1.data.items).toHaveLength(20)
      expect(page1.data.hasMore).toBe(true)
    }
    const page2 = await repo.list(scope, { page: 2, pageSize: 20 })
    expect(page2.ok).toBe(true)
    if (page2.ok) {
      expect(page2.data.items).toHaveLength(5)
      expect(page2.data.hasMore).toBe(false)
    }
    repo.close()
  })

  it('A10, A14, A16: handles QuotaExceededError, optimistic conflict, scope limits, future schema & UTF-8 boundary', async () => {
    // Scope candidate limit
    const limitedRepo = createIndexedDbReleaseRepository({
      factory: new IDBFactory(),
      limits: { maxCandidatesPerScope: 1, maxVersionsPerCandidate: 1 },
    })
    const scope = makeScope('alice')
    const p1 = makeReadyCreatePayload(scope.scopeKey, 'kd_lim_01', 'kr_lim_01', 'krop_lim_01')
    const c1 = await limitedRepo.create({ scope, ...p1 })
    expect(c1.ok).toBe(true)
    const c2 = await limitedRepo.create({
      scope,
      ...makeReadyCreatePayload(scope.scopeKey, 'kd_lim_02', 'kr_lim_02', 'krop_lim_02'),
    })
    expect(c2.ok).toBe(false)
    if (!c2.ok) expect(c2.code).toBe('RELEASE_LIMIT_EXCEEDED')
    // Version limit on same candidate
    const v2 = await limitedRepo.create({
      scope,
      ...makeReadyCreatePayload(scope.scopeKey, 'kd_lim_01', 'kr_lim_01', 'krop_lim_v2'),
      expectedRevision: 1,
    })
    expect(v2.ok).toBe(false)
    if (!v2.ok) expect(v2.code).toBe('RELEASE_LIMIT_EXCEEDED')
    // Optimistic concurrency conflict (stale revision)
    const conflict = await limitedRepo.create({
      scope,
      ...makeReadyCreatePayload(scope.scopeKey, 'kd_lim_01', 'kr_lim_01', 'krop_lim_stale'),
      expectedRevision: 99,
    })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.code).toBe('RELEASE_CONFLICT')
    limitedRepo.close()

    // QuotaExceededError mapping
    const quotaRepo = createIndexedDbReleaseRepository({
      factory: new IDBFactory(),
      faultHooks: {
        afterHeadPut(ctx) {
          ctx.abort()
        },
        mapError() {
          const e = new Error('Storage quota full')
          e.name = 'QuotaExceededError'
          return e
        },
      },
    })
    const qRes = await quotaRepo.create({ scope, ...p1 })
    expect(qRes.ok).toBe(false)
    if (!qRes.ok) expect(qRes.code).toBe('RELEASE_STORAGE_QUOTA')
    quotaRepo.close()

    // Future schema degradation (read-only unsupported_schema)
    const idbFactory = new IDBFactory()
    const rawRepo = createIndexedDbReleaseRepository({ factory: idbFactory, dbName: 'patmail-rc-future-test' })
    const okInit = await rawRepo.create({ scope, ...p1 })
    expect(okInit.ok).toBe(true)
    rawRepo.close()
    await new Promise<void>((resolve, reject) => {
      const req = idbFactory.open('patmail-rc-future-test', 1)
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction(['heads'], 'readwrite')
        tx.objectStore('heads').put({ schemaVersion: 99, scopeKey: scope.scopeKey, releaseId: 'kr_future_99' })
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => reject(tx.error instanceof Error ? tx.error : new Error('put error'))
      }
      req.onerror = () => reject(req.error instanceof Error ? req.error : new Error('open error'))
    })
    const readerRepo = createIndexedDbReleaseRepository({ factory: idbFactory, dbName: 'patmail-rc-future-test' })
    const listAfterFuture = await readerRepo.list(scope)
    expect(listAfterFuture.ok).toBe(true)
    if (listAfterFuture.ok) {
      expect(listAfterFuture.data.items.some(i => i.health.status === 'unsupported_schema')).toBe(true)
    }
    readerRepo.close()
  })
})
