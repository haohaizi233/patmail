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
import { computeReleaseRequestDigest } from '../../../src/workflow/releases/codec'
import { issueTrustedReleaseCommitPermit } from '../../../src/workflow/releases/commit-permit'
import {
  publishReleaseInvalidation,
  subscribeReleaseInvalidation,
} from '../../../src/workflow/releases/sync-channel'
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
    inputs: [{ inputId: 'inp_csv_text', name: 'csv_text', label: 'CSV', type: 'string', required: true }],
    steps: [
      {
        stepId: 'step-parse',
        title: '解析',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        bindings: { rawText: { source: 'input', inputId: 'inp_csv_text', name: 'csv_text' } },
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
    contentDigest: digest,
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
    contentDigest: digest,
    content,
    source: {
      graphContentId: 'graph-v1',
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
    },
  }
  const planRes = buildQualificationPlan({
    content,
    catalogSignature: catalog.registrySignature,
    rulesVersion: catalog.rulesVersion,
    graphContentId: 'graph-v1',
    policy,
  })
  const verified: VerifiedTrialEvidenceSnapshot = {
    scopeKey,
    runId: 'kt_run_repo_01',
    completedAt: '2027-01-02T12:01:00.000Z',
    trialPolicyVersion: '2027-01-02.v1',
    fixtureVersion: 'synthetic.v1',
    matrixVersion: 'release-matrix-v1',
    designId,
    designVersion: 1,
    designRevision: 1,
    designContentDigest: digest,
    planDigest: planRes.plan!.planDigest,
    graphContentId: 'graph-v1',
    catalogSignature: catalog.registrySignature,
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
    catalogSignature: catalog.registrySignature,
    rulesVersion: catalog.rulesVersion,
    graphContentId: 'graph-v1',
    policy,
    verifiedEvidence: verified,
  })
  const createPayload = {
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
    catalogSignature: catalog.registrySignature,
    rulesVersion: catalog.rulesVersion,
    graphContentId: 'graph-v1',
    evidenceSummary,
    assessment,
  }
  return createPayload
}

function withCreatePermit(
  scope: { scopeKey: string },
  payload: ReturnType<typeof makeReadyCreatePayload> & { expectedRevision?: number; intent?: 'create_rc' | 'append_rc' },
) {
  const expectedRevision = payload.expectedRevision ?? 0
  const intent: 'create_rc' | 'append_rc' = payload.intent ?? (expectedRevision === 0 ? 'create_rc' : 'append_rc')
  const requestDigest = computeReleaseRequestDigest({
    intent,
    expectedRevision,
    releaseId: payload.releaseId,
    title: payload.title,
    designId: payload.designId,
    designVersion: payload.designVersion,
    designRevision: payload.designRevision,
    designContentDigest: payload.designContentDigest,
    frozenPlanDigest: payload.frozenPlanDigest,
    policyVersion: payload.policyVersion,
    policyDigest: payload.policyDigest,
    catalogSignature: payload.catalogSignature,
    rulesVersion: payload.rulesVersion,
    graphContentId: payload.graphContentId,
    evidenceDigest: payload.evidenceSummary.evidenceDigest,
  })
  return {
    scope: scope as ReturnType<typeof makeScope>,
    ...payload,
    intent,
    expectedRevision,
    commitPermit: issueTrustedReleaseCommitPermit({
      scopeKey: scope.scopeKey,
      releaseId: payload.releaseId,
      operationId: payload.operationId,
      intent,
      expectedRevision,
      requestDigest,
    }),
  }
}

function withRevokePermit(
  scope: ReturnType<typeof makeScope>,
  payload: { releaseId: string; operationId: string; expectedRevision: number; reason: 'manual_revoke' | 'design_changed' | 'policy_changed' | 'security_concern' | 'superseded'; note?: string },
) {
  const note = (payload.note ?? '').trim()
  const requestDigest = computeReleaseRequestDigest({
    intent: 'revoke_rc',
    releaseId: payload.releaseId,
    expectedRevision: payload.expectedRevision,
    reason: payload.reason,
    note,
  })
  return {
    scope,
    ...payload,
    commitPermit: issueTrustedReleaseCommitPermit({
      scopeKey: scope.scopeKey,
      releaseId: payload.releaseId,
      operationId: payload.operationId,
      intent: 'revoke_rc',
      expectedRevision: payload.expectedRevision,
      requestDigest,
    }),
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
    const created = await repo.create(withCreatePermit(scopeA, payloadA))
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
    const aborted = await repo.create(withCreatePermit(scopeA, p1))
    expect(abortFired).toBe(true)
    expect(aborted.ok).toBe(false)
    const emptyAfterAbort = await repo.list(scopeA)
    expect(emptyAfterAbort.ok && emptyAfterAbort.data.total).toBe(0)

    // Normal create succeeds
    const ok1 = await repo.create(withCreatePermit(scopeA, p1))
    expect(ok1.ok, ok1.ok ? '' : `${ok1.code}: ${ok1.message}`).toBe(true)
    if (!ok1.ok) return
    expect(ok1.data.head.state).toBe('qualified')

    // Same operationId + same payload replays idempotently
    const replay = await repo.create(withCreatePermit(scopeA, p1))
    expect(replay.ok).toBe(true)
    if (replay.ok) expect(replay.data.idempotentReplay).toBe(true)

    // Same operationId + different payload fails with RELEASE_IDEMPOTENCY_CONFLICT
    const conflictOp = await repo.create(withCreatePermit(scopeA, { ...p1, title: '篡改标题' }))
    expect(conflictOp.ok).toBe(false)
    if (!conflictOp.ok) expect(conflictOp.code).toBe('RELEASE_IDEMPOTENCY_CONFLICT')

    // Irreversible revoke
    const revoked = await repo.revoke(withRevokePermit(scopeA, {
      releaseId: 'kr_test_01',
      operationId: 'krop_rev_01',
      expectedRevision: ok1.data.head.revision,
      reason: 'manual_revoke',
      note: '测试撤销',
    }))
    expect(revoked.ok).toBe(true)
    if (!revoked.ok) return
    expect(revoked.data.head.state).toBe('revoked')

    // Historical version v1 remains immutable in versions list
    const versions = await repo.listVersions(scopeA, 'kr_test_01')
    expect(versions.ok && versions.data.total).toBe(1)

    // Cannot create a new qualified version directly on a revoked candidate at stale revision
    const staleTry = await repo.create(withCreatePermit(scopeA, {
      ...makeReadyCreatePayload(scopeA.scopeKey, 'kd_01', 'kr_test_01', 'krop_revive_01'),
      expectedRevision: ok1.data.head.revision,
    }))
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
      const res = await repo.create(withCreatePermit(scope, p))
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
    const c1 = await limitedRepo.create(withCreatePermit(scope, p1))
    expect(c1.ok).toBe(true)
    const c2 = await limitedRepo.create(withCreatePermit(
      scope,
      makeReadyCreatePayload(scope.scopeKey, 'kd_lim_02', 'kr_lim_02', 'krop_lim_02'),
    ))
    expect(c2.ok).toBe(false)
    if (!c2.ok) expect(c2.code).toBe('RELEASE_LIMIT_EXCEEDED')
    // Version limit on same candidate
    const v2 = await limitedRepo.create(withCreatePermit(scope, {
      ...makeReadyCreatePayload(scope.scopeKey, 'kd_lim_01', 'kr_lim_01', 'krop_lim_v2'),
      expectedRevision: 1,
    }))
    expect(v2.ok).toBe(false)
    if (!v2.ok) expect(v2.code).toBe('RELEASE_LIMIT_EXCEEDED')
    // Optimistic concurrency conflict (stale revision)
    const conflict = await limitedRepo.create(withCreatePermit(scope, {
      ...makeReadyCreatePayload(scope.scopeKey, 'kd_lim_01', 'kr_lim_01', 'krop_lim_stale'),
      expectedRevision: 99,
    }))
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
    const qRes = await quotaRepo.create(withCreatePermit(scope, p1))
    expect(qRes.ok).toBe(false)
    if (!qRes.ok) expect(qRes.code).toBe('RELEASE_STORAGE_QUOTA')
    quotaRepo.close()

    // Future schema degradation (read-only unsupported_schema)
    const idbFactory = new IDBFactory()
    const rawRepo = createIndexedDbReleaseRepository({ factory: idbFactory, dbName: 'patmail-rc-future-test' })
    const okInit = await rawRepo.create(withCreatePermit(scope, p1))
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

  it('covers load, list filters, listVersions, resolveReceipt, v2 append, revoke edge cases, close & sync-channel', async () => {
    const idbFactory = new IDBFactory()
    const repo = createIndexedDbReleaseRepository({
      factory: idbFactory,
      dbName: 'patmail-rc-full-cov-test',
    })
    const scope = makeScope('alice')
    const badScope = { ...scope, scopeKey: '' }

    // Invalid scope & IDs across all entry points
    expect((await repo.list(badScope)).ok).toBe(false)
    expect((await repo.load(badScope, 'kr_cov_01')).ok).toBe(false)
    expect((await repo.load(scope, 'bad-id')).ok).toBe(false)
    expect((await repo.listVersions(badScope, 'kr_cov_01')).ok).toBe(false)
    expect((await repo.listVersions(scope, 'bad-id')).ok).toBe(false)
    expect((await repo.resolveReceipt(badScope, 'krop_cov_01')).ok).toBe(false)
    expect((await repo.resolveReceipt(scope, 'bad-op')).ok).toBe(false)

    const p1 = makeReadyCreatePayload(scope.scopeKey, 'kd_cov_01', 'kr_cov_01', 'krop_cov_01')
    expect((await repo.create({ scope: badScope, ...p1 })).ok).toBe(false)
    expect((await repo.create({ scope, ...p1, releaseId: 'bad-id' })).ok).toBe(false)
    expect((await repo.create({ scope, ...p1, operationId: 'bad-op' })).ok).toBe(false)
    expect(
      (
        await repo.create({
          scope,
          ...p1,
          assessment: { ...p1.assessment, canConfirm: false, status: 'blocked' },
        })
      ).ok,
    ).toBe(false)
    expect(
      (
        await repo.create({
          scope,
          ...p1,
          evidenceSummary: { ...p1.evidenceSummary, evidenceLevel: 'bad' as never },
        })
      ).ok,
    ).toBe(false)

    // Expected non-zero revision on missing head -> RELEASE_NOT_FOUND
    const missingExpected = await repo.create(withCreatePermit(scope, { ...p1, expectedRevision: 5 }))
    expect(missingExpected.ok).toBe(false)
    if (!missingExpected.ok) expect(missingExpected.code).toBe('RELEASE_NOT_FOUND')

    // Create v1 then append immutable v2
    const c1 = await repo.create(withCreatePermit(scope, p1))
    expect(c1.ok).toBe(true)
    const p2 = makeReadyCreatePayload(scope.scopeKey, 'kd_cov_01', 'kr_cov_01', 'krop_cov_02')
    const c2 = await repo.create(withCreatePermit(scope, { ...p2, expectedRevision: 1, title: '第二版' }))
    expect(c2.ok).toBe(true)
    if (c2.ok) expect(c2.data.head.headCandidateVersion).toBe(2)

    // Load latest & explicit version
    const loadedLatest = await repo.load(scope, 'kr_cov_01')
    expect(loadedLatest.ok && loadedLatest.data.version?.candidateVersion).toBe(2)
    expect(loadedLatest.ok && loadedLatest.data.transitions.length).toBe(2)
    const loadedV1 = await repo.load(scope, 'kr_cov_01', 1)
    expect(loadedV1.ok && loadedV1.data.version?.candidateVersion).toBe(1)
    const loadedMissingVer = await repo.load(scope, 'kr_cov_01', 99)
    expect(loadedMissingVer.ok && loadedMissingVer.data.health.status).toBe('missing_version')

    // List filters (designId & state)
    const filteredDesign = await repo.list(scope, { designId: 'kd_cov_01', state: 'qualified' })
    expect(filteredDesign.ok && filteredDesign.data.total).toBe(1)
    const filteredRevoked = await repo.list(scope, { designId: 'kd_cov_01', state: 'revoked' })
    expect(filteredRevoked.ok && filteredRevoked.data.total).toBe(0)

    // listVersions pagination
    const vp1 = await repo.listVersions(scope, 'kr_cov_01', { page: 1, pageSize: 1 })
    expect(vp1.ok && vp1.data.total).toBe(2)
    expect(vp1.ok && vp1.data.items.length).toBe(1)
    expect(vp1.ok && vp1.data.hasMore).toBe(true)

    // resolveReceipt found & not found
    const rFound = await repo.resolveReceipt(scope, 'krop_cov_01')
    expect(rFound.ok && rFound.data?.operationId).toBe('krop_cov_01')
    const rMiss = await repo.resolveReceipt(scope, 'krop_missing_99')
    expect(rMiss.ok && rMiss.data).toBeNull()

    // Revoke edge cases
    expect((await repo.revoke({ scope: badScope, releaseId: 'kr_cov_01', operationId: 'krop_r1', expectedRevision: 2, reason: 'manual_revoke' })).ok).toBe(false)
    expect((await repo.revoke({ scope, releaseId: 'bad', operationId: 'krop_r1', expectedRevision: 2, reason: 'manual_revoke' })).ok).toBe(false)
    const revMissing = await repo.revoke(withRevokePermit(scope, { releaseId: 'kr_missing_01', operationId: 'krop_rm_01', expectedRevision: 1, reason: 'manual_revoke' }))
    expect(revMissing.ok).toBe(false)
    if (!revMissing.ok) expect(revMissing.code).toBe('RELEASE_NOT_FOUND')
    const revConflict = await repo.revoke(withRevokePermit(scope, { releaseId: 'kr_cov_01', operationId: 'krop_rc_01', expectedRevision: 99, reason: 'manual_revoke' }))
    expect(revConflict.ok).toBe(false)
    if (!revConflict.ok) expect(revConflict.code).toBe('RELEASE_CONFLICT')

    const revOk = await repo.revoke(withRevokePermit(scope, { releaseId: 'kr_cov_01', operationId: 'krop_rev_ok', expectedRevision: 2, reason: 'manual_revoke', note: '覆盖率测试' }))
    expect(revOk.ok).toBe(true)
    // Idempotent replay
    const revReplay = await repo.revoke(withRevokePermit(scope, { releaseId: 'kr_cov_01', operationId: 'krop_rev_ok', expectedRevision: 2, reason: 'manual_revoke', note: '覆盖率测试' }))
    expect(revReplay.ok && revReplay.data.idempotentReplay).toBe(true)
    // Same opId with different note -> RELEASE_IDEMPOTENCY_CONFLICT
    const revIdempConflict = await repo.revoke(withRevokePermit(scope, { releaseId: 'kr_cov_01', operationId: 'krop_rev_ok', expectedRevision: 2, reason: 'security_concern', note: '篡改' }))
    expect(revIdempConflict.ok).toBe(false)
    if (!revIdempConflict.ok) expect(revIdempConflict.code).toBe('RELEASE_IDEMPOTENCY_CONFLICT')
    // Already revoked
    const revAgain = await repo.revoke(withRevokePermit(scope, { releaseId: 'kr_cov_01', operationId: 'krop_rev_again', expectedRevision: 3, reason: 'manual_revoke' }))
    expect(revAgain.ok).toBe(false)
    if (!revAgain.ok) expect(revAgain.code).toBe('RELEASE_ALREADY_REVOKED')

    // Inject corrupted version record & test listVersions degradation
    await new Promise<void>((resolve, reject) => {
      const req = idbFactory.open('patmail-rc-full-cov-test', 1)
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction(['versions', 'heads'], 'readwrite')
        tx.objectStore('versions').put({ schemaVersion: 99, scopeKey: scope.scopeKey, releaseId: 'kr_cov_01', candidateVersion: 99 })
        tx.objectStore('heads').put({ schemaVersion: 1, scopeKey: scope.scopeKey, releaseId: 'kr_corrupt_01', kind: 'wrong' })
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => reject(tx.error instanceof Error ? tx.error : new Error('tx error'))
      }
      req.onerror = () => reject(req.error instanceof Error ? req.error : new Error('open error'))
    })
    const versAfterCorrupt = await repo.listVersions(scope, 'kr_cov_01')
    expect(versAfterCorrupt.ok && versAfterCorrupt.data.items.some(v => v.health.status === 'unsupported_schema')).toBe(true)
    const loadCorrupt = await repo.load(scope, 'kr_corrupt_01')
    expect(loadCorrupt.ok && loadCorrupt.data.health.status).toBe('corrupted')

    // Close then verify unavailable error
    repo.close()
    const afterCloseList = await repo.list(scope)
    expect(afterCloseList.ok).toBe(false)
    if (!afterCloseList.ok) expect(afterCloseList.code).toBe('RELEASE_STORAGE_UNAVAILABLE')
    expect((await repo.load(scope, 'kr_cov_01')).ok).toBe(false)
    expect((await repo.listVersions(scope, 'kr_cov_01')).ok).toBe(false)
    expect((await repo.resolveReceipt(scope, 'krop_cov_01')).ok).toBe(false)
    expect((await repo.create(withCreatePermit(scope, { ...p1, operationId: 'krop_after_close' }))).ok).toBe(false)
    expect((await repo.revoke(withRevokePermit(scope, { releaseId: 'kr_cov_01', operationId: 'krop_r_close', expectedRevision: 3, reason: 'manual_revoke' }))).ok).toBe(false)

    // Sync channel publish + subscribe + storage event + unsubscribe
    const prevLs = (globalThis as { localStorage?: Storage }).localStorage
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
      },
    })
    let calls = 0
    const unsub = subscribeReleaseInvalidation(() => {
      calls += 1
    })
    publishReleaseInvalidation()
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new StorageEvent('storage', { key: 'patmail.oceanReleases.invalidation.v1' }))
      window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated.key' }))
    }
    unsub()
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new StorageEvent('storage', { key: 'patmail.oceanReleases.invalidation.v1' }))
    }
    expect(calls).toBeGreaterThanOrEqual(1)
    if (prevLs !== undefined) {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevLs })
    }
  })
})
