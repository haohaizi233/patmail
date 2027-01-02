// Phase 14.7 IndexedDB repository integration tests using fake-indexeddb.
// Covers T09 (idempotency), T10 (two-connection race), T11 (fault-injected rollback),
// T12 (quota/blocked/closed), T13/T14 (strict scope isolation), T15 (restore v3), T18 (archive race).

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { computeDesignContentDigest, generateDesignId, generateOperationId } from '../../../src/workflow/designs/codec'
import type { DesignContentV1 } from '../../../src/workflow/designs/contracts'
import { createIndexedDbDesignRepository } from '../../../src/workflow/designs/indexed-db'
import { buildTrustedDesignScope } from '../../../src/workflow/designs/scope'

function makeContent(title: string, upstreamId = 'ds_b'): DesignContentV1 {
  return {
    title,
    inputs: [
      { inputId: 'di_a', name: 'rawA', label: 'A', type: 'string', required: true },
      { inputId: 'di_b', name: 'rawB', label: 'B', type: 'string', required: true },
    ],
    steps: [
      {
        stepId: 'ds_a',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: '解析 A',
        bindings: { rawText: { source: 'input', inputId: 'di_a', name: 'rawA' } },
        declaredOutputItemFields: { records: ['status'] },
      },
      {
        stepId: 'ds_b',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: '解析 B',
        bindings: { rawText: { source: 'input', inputId: 'di_b', name: 'rawB' } },
        declaredOutputItemFields: { records: ['status'] },
      },
      {
        stepId: 'ds_f',
        capabilityId: 'data.filter-records',
        capabilityVersion: 1,
        title: '筛选',
        bindings: {
          records: { source: 'step', stepId: upstreamId, path: 'records' },
          field: { source: 'const', value: 'status' },
        },
      },
    ],
  }
}

const SOURCE = { graphContentId: 'g1', catalogSignature: 'sig1', rulesVersion: 'r1' }
const BASIS = { verifiedAt: '2027-01-02T10:00:00.000Z', ...SOURCE }

describe('Phase 14.7 IndexedDB design repository', () => {
  let factory: IDBFactory
  const scopeA = buildTrustedDesignScope({
    sessionStatus: 'authenticated',
    easyOrigin: 'https://easy-a.example.test',
    operatorId: 'op-a',
    connectionVersion: 1,
  })!
  const scopeB = buildTrustedDesignScope({
    sessionStatus: 'authenticated',
    easyOrigin: 'https://easy-a.example.test',
    operatorId: 'op-b',
    connectionVersion: 1,
  })!
  const scopeASite2 = buildTrustedDesignScope({
    sessionStatus: 'authenticated',
    easyOrigin: 'https://easy-b.example.test',
    operatorId: 'op-a',
    connectionVersion: 1,
  })!

  beforeAll(() => {
    if (typeof globalThis.IDBKeyRange === 'undefined') {
      ;(globalThis as { IDBKeyRange?: typeof IDBKeyRange }).IDBKeyRange = IDBKeyRange
    }
  })

  beforeEach(() => {
    factory = new IDBFactory()
  })

  it('T09: supports idempotent retry and rejects same operationId with different payload', async () => {
    const repo = createIndexedDbDesignRepository({ factory, dbName: 'test-t09' })
    const designId = generateDesignId()
    const opId = generateOperationId()
    const content = makeContent('幂等设计')

    const r1 = await repo.create({ scope: scopeA, operationId: opId, designId, content, source: SOURCE, verificationBasis: BASIS })
    expect(r1.ok).toBe(true)
    if (!r1.ok) return
    expect(r1.data.idempotentReplay).toBe(false)

    // Exact same request replays original committed result without creating duplicate version
    const r2 = await repo.create({ scope: scopeA, operationId: opId, designId, content, source: SOURCE, verificationBasis: BASIS })
    expect(r2.ok).toBe(true)
    if (!r2.ok) return
    expect(r2.data.idempotentReplay).toBe(true)
    expect(r2.data.head.headVersion).toBe(1)

    // Different content reusing same operationId is rejected
    const r3 = await repo.create({
      scope: scopeA,
      operationId: opId,
      designId,
      content: makeContent('篡改内容'),
      source: SOURCE,
      verificationBasis: BASIS,
    })
    expect(r3.ok).toBe(false)
    if (!r3.ok) expect(r3.code).toBe('DESIGN_IDEMPOTENCY_CONFLICT')

    // Same content append returns unchanged without creating v2
    const r4 = await repo.append({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 1,
      expectedRevision: 1,
      content,
      source: SOURCE,
      verificationBasis: BASIS,
    })
    expect(r4.ok).toBe(true)
    if (r4.ok) {
      expect(r4.data.status).toBe('unchanged')
      expect(r4.data.head.headVersion).toBe(1)
    }
    repo.close()
  })

  it('T10: two independent connections racing on v1 allow exactly one v2', async () => {
    const repo1 = createIndexedDbDesignRepository({ factory, dbName: 'test-t10' })
    const repo2 = createIndexedDbDesignRepository({ factory, dbName: 'test-t10' })
    const designId = generateDesignId()

    await repo1.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      content: makeContent('v1'),
      source: SOURCE,
      verificationBasis: BASIS,
    })

    const [a, b] = await Promise.all([
      repo1.append({
        scope: scopeA,
        operationId: generateOperationId(),
        designId,
        expectedHeadVersion: 1,
        expectedRevision: 1,
        content: makeContent('标签页1修改'),
        source: SOURCE,
        verificationBasis: BASIS,
      }),
      repo2.append({
        scope: scopeA,
        operationId: generateOperationId(),
        designId,
        expectedHeadVersion: 1,
        expectedRevision: 1,
        content: makeContent('标签页2修改'),
        source: SOURCE,
        verificationBasis: BASIS,
      }),
    ])

    const okCount = [a, b].filter(r => r.ok).length
    const conflictCount = [a, b].filter(r => !r.ok && r.code === 'DESIGN_CONFLICT').length
    expect(okCount).toBe(1)
    expect(conflictCount).toBe(1)

    const versions = await repo1.listVersions(scopeA, designId)
    expect(versions.ok).toBe(true)
    if (versions.ok) expect(versions.data.total).toBe(2)

    repo1.close()
    repo2.close()
  })

  it('T11: rolls back all three stores when tx aborts after versionAdd, headPut, or receiptPut', async () => {
    for (const hookName of ['afterVersionAdd', 'afterHeadPut', 'afterReceiptPut'] as const) {
      const localFactory = new IDBFactory()
      const designId = generateDesignId()
      const opId = generateOperationId()
      const faultyRepo = createIndexedDbDesignRepository({
        factory: localFactory,
        dbName: `test-t11-${hookName}`,
        faultHooks: {
          [hookName]: (ctx: { abort: () => void }) => {
            ctx.abort()
          },
        },
      })
      const failed = await faultyRepo.create({
        scope: scopeA,
        operationId: opId,
        designId,
        content: makeContent('回滚测试'),
        source: SOURCE,
        verificationBasis: BASIS,
      })
      expect(failed.ok).toBe(false)
      faultyRepo.close()

      const cleanRepo = createIndexedDbDesignRepository({
        factory: localFactory,
        dbName: `test-t11-${hookName}`,
      })
      const list = await cleanRepo.list(scopeA)
      expect(list.ok).toBe(true)
      if (list.ok) expect(list.data.total).toBe(0)
      const receipt = await cleanRepo.resolveReceipt(scopeA, opId)
      expect(receipt.ok).toBe(true)
      if (receipt.ok) expect(receipt.data).toBeNull()

      // Retrying with the exact same operationId now cleanly succeeds
      const retried = await cleanRepo.create({
        scope: scopeA,
        operationId: opId,
        designId,
        content: makeContent('回滚测试'),
        source: SOURCE,
        verificationBasis: BASIS,
      })
      expect(retried.ok).toBe(true)
      cleanRepo.close()
    }
  })

  it('T13 & T14: enforces strict scope isolation across accounts, origins, and unauthenticated state', async () => {
    expect(
      buildTrustedDesignScope({
        sessionStatus: 'unauthenticated',
        easyOrigin: 'https://easy-a.example.test',
        operatorId: 'op-a',
        connectionVersion: 1,
      }),
    ).toBeNull()
    expect(
      buildTrustedDesignScope({
        sessionStatus: 'authenticated',
        easyOrigin: 'https://easy-a.example.test',
        operatorId: '',
        connectionVersion: 1,
      }),
    ).toBeNull()

    const repo = createIndexedDbDesignRepository({ factory, dbName: 'test-t14' })
    const designId = generateDesignId()
    await repo.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      content: makeContent('A的私密设计'),
      source: SOURCE,
      verificationBasis: BASIS,
    })

    // Account B sees empty list and cannot load A's design by known ID
    const listB = await repo.list(scopeB)
    expect(listB.ok && listB.data.total).toBe(0)
    const loadB = await repo.load(scopeB, designId)
    expect(loadB.ok).toBe(false)
    if (!loadB.ok) expect(loadB.code).toBe('DESIGN_NOT_FOUND')

    // Same operator on a different origin is isolated
    const listSite2 = await repo.list(scopeASite2)
    expect(listSite2.ok && listSite2.data.total).toBe(0)

    // Returning to A still finds A's design
    const listA = await repo.list(scopeA)
    expect(listA.ok && listA.data.total).toBe(1)
    repo.close()
  })

  it('T15 & T18: v1 -> v2 -> restore v1 as v3 preserves history and blocks archive/edit races', async () => {
    const repo = createIndexedDbDesignRepository({ factory, dbName: 'test-t15' })
    const designId = generateDesignId()
    const v1Content = makeContent('版本1', 'ds_b')
    const v2Content = makeContent('版本2', 'ds_a')

    const c1 = await repo.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      content: v1Content,
      source: SOURCE,
      verificationBasis: BASIS,
    })
    expect(c1.ok).toBe(true)

    const c2 = await repo.append({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 1,
      expectedRevision: 1,
      content: v2Content,
      source: SOURCE,
      verificationBasis: BASIS,
    })
    expect(c2.ok).toBe(true)

    const c3 = await repo.restore({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 2,
      expectedRevision: 2,
      targetVersion: 1,
      expectedTargetDigest: computeDesignContentDigest(v1Content),
      verificationBasis: BASIS,
    })
    expect(c3.ok).toBe(true)
    if (!c3.ok) return
    expect(c3.data.head.headVersion).toBe(3)
    expect(c3.data.version?.parentVersion).toBe(2)
    expect(c3.data.version?.restoredFromVersion).toBe(1)
    expect(c3.data.version?.intent).toBe('restore')
    expect(c3.data.version?.contentDigest).toBe(computeDesignContentDigest(v1Content))

    // Archive succeeds, then editing while archived is blocked
    const arch = await repo.archive({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedRevision: 3,
    })
    expect(arch.ok).toBe(true)
    const editArchived = await repo.append({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 3,
      expectedRevision: 4,
      content: makeContent('归档后编辑'),
      source: SOURCE,
      verificationBasis: BASIS,
    })
    expect(editArchived.ok).toBe(false)
    if (!editArchived.ok) expect(editArchived.code).toBe('DESIGN_ARCHIVED')

    // Unarchive restores editing
    const unarch = await repo.unarchive({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedRevision: 4,
    })
    expect(unarch.ok).toBe(true)

    const hist = await repo.listVersions(scopeA, designId)
    expect(hist.ok && hist.data.total).toBe(3)
    repo.close()
  })

  it('T12: maps QuotaExceededError cleanly and never leaves fake success', async () => {
    const repo = createIndexedDbDesignRepository({
      factory,
      dbName: 'test-t12',
      faultHooks: {
        beforeVersionAdd: ctx => {
          ctx.abort()
        },
        mapError: () => Object.assign(new Error('quota full'), { name: 'QuotaExceededError' }),
      },
    })
    const res = await repo.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId: generateDesignId(),
      content: makeContent('配额测试'),
      source: SOURCE,
      verificationBasis: BASIS,
    })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('DESIGN_STORAGE_QUOTA')

    // Closed repository rejects subsequent calls cleanly
    repo.close()
    const afterClose = await repo.list(scopeA)
    expect(afterClose.ok).toBe(false)
    if (!afterClose.ok) expect(afterClose.code).toBe('DESIGN_STORAGE_UNAVAILABLE')

    const receiptAfterClose = await repo.resolveReceipt(scopeA, generateOperationId())
    expect(receiptAfterClose.ok).toBe(false)
    if (!receiptAfterClose.ok) expect(receiptAfterClose.code).toBe('DESIGN_STORAGE_UNAVAILABLE')
  })

  it('T12: maps open() onblocked event cleanly to DESIGN_STORAGE_BLOCKED', async () => {
    const blockedFactory = {
      open() {
        const req = {
          onupgradeneeded: null as ((ev: Event) => void) | null,
          onblocked: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onsuccess: null as ((ev: Event) => void) | null,
          error: null,
          result: null,
        }
        queueMicrotask(() => {
          req.onblocked?.(new Event('blocked'))
        })
        return req as unknown as IDBOpenDBRequest
      },
    } as unknown as IDBFactory

    const repo = createIndexedDbDesignRepository({ factory: blockedFactory, dbName: 'test-t12-blocked' })
    const res = await repo.list(scopeA)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('DESIGN_STORAGE_BLOCKED')
    repo.close()
  })

  it('T17: isolates single corrupt head, missing_version, and missing_head without crashing list/load', async () => {
    const dbName = 'test-t17-corrupt'
    const repo = createIndexedDbDesignRepository({ factory, dbName })
    const goodId = generateDesignId()
    const missingVerId = generateDesignId()
    await repo.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId: goodId,
      content: makeContent('正常设计'),
      source: SOURCE,
      verificationBasis: BASIS,
    })
    await repo.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId: missingVerId,
      content: makeContent('缺版本设计'),
      source: SOURCE,
      verificationBasis: BASIS,
    })

    // Directly inject a corrupt head, delete version 1 of missingVerId, and add an orphan version (missing_head)
    const orphanId = generateDesignId()
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(dbName, 1)
      req.onerror = () => reject(req.error ?? new Error('open failed'))
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction(['heads', 'versions'], 'readwrite')
        tx.objectStore('heads').put({
          kind: 'ocean-design',
          schemaVersion: 1,
          scopeKey: scopeA.scopeKey,
          designId: 'kd_corrupt_head',
          lifecycle: 'active',
          updatedAt: '2027-01-02T12:00:00.000Z',
          title: '损坏记录',
          // missing required fields -> corrupted
        })
        tx.objectStore('versions').delete([scopeA.scopeKey, missingVerId, 1])
        tx.objectStore('versions').put({
          schemaVersion: 1,
          scopeKey: scopeA.scopeKey,
          designId: orphanId,
          version: 1,
          parentVersion: null,
          intent: 'create',
          createdAt: '2027-01-02T12:00:00.000Z',
          contentDigest: computeDesignContentDigest(makeContent('孤儿版本')),
          source: SOURCE,
          content: makeContent('孤儿版本'),
        })
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => reject(tx.error ?? new Error('tx failed'))
      }
    })

    const list = await repo.list(scopeA)
    expect(list.ok).toBe(true)
    if (list.ok) {
      expect(list.data.items.some(i => i.designId === goodId && i.health.status === 'ok')).toBe(true)
      expect(list.data.items.some(i => i.designId === 'kd_corrupt_head' && i.health.status !== 'ok')).toBe(true)
    }

    const mv = await repo.load(scopeA, missingVerId)
    expect(mv.ok).toBe(true)
    if (mv.ok) expect(mv.data.health.status).toBe('missing_version')

    const mh = await repo.load(scopeA, orphanId)
    expect(mh.ok).toBe(true)
    if (mh.ok) expect(mh.data.health.status).toBe('missing_head')

    repo.close()
  })

  it('T18: rejects restore-vs-edit race, unarchive stale revision, and restore of invalid capability', async () => {
    const dbName = 'test-t18-races'
    const repo1 = createIndexedDbDesignRepository({ factory, dbName })
    const repo2 = createIndexedDbDesignRepository({ factory, dbName })
    const designId = generateDesignId()
    const v1 = makeContent('初始 v1', 'ds_b')
    const v2 = makeContent('编辑 v2', 'ds_a')

    await repo1.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      content: v1,
      source: SOURCE,
      verificationBasis: BASIS,
    })
    await repo1.append({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 1,
      expectedRevision: 1,
      content: v2,
      source: SOURCE,
      verificationBasis: BASIS,
    })

    // Restore v1 racing against edit v3 on the same expectedHeadVersion=2, expectedRevision=2
    const [rRestore, rEdit] = await Promise.all([
      repo1.restore({
        scope: scopeA,
        operationId: generateOperationId(),
        designId,
        expectedHeadVersion: 2,
        expectedRevision: 2,
        targetVersion: 1,
        expectedTargetDigest: computeDesignContentDigest(v1),
        verificationBasis: BASIS,
      }),
      repo2.append({
        scope: scopeA,
        operationId: generateOperationId(),
        designId,
        expectedHeadVersion: 2,
        expectedRevision: 2,
        content: makeContent('并发编辑 v3', 'ds_b'),
        source: SOURCE,
        verificationBasis: BASIS,
      }),
    ])
    expect([rRestore, rEdit].filter(r => r.ok)).toHaveLength(1)
    expect([rRestore, rEdit].filter(r => !r.ok && r.code === 'DESIGN_CONFLICT')).toHaveLength(1)

    // Archive and attempt unarchive with stale revision
    const arch = await repo1.archive({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedRevision: 3,
    })
    expect(arch.ok).toBe(true)
    const staleUnarch = await repo2.unarchive({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedRevision: 3, // stale; should be 4
    })
    expect(staleUnarch.ok).toBe(false)
    if (!staleUnarch.ok) expect(staleUnarch.code).toBe('DESIGN_CONFLICT')

    // Inject a version referencing an unknown capability and verify restore rejects it inside tx
    const badCapContent: DesignContentV1 = {
      title: '旧版未知能力',
      inputs: [],
      steps: [
        {
          stepId: 'ds_dead',
          capabilityId: 'removed.capability',
          capabilityVersion: 1,
          title: '已下线',
          bindings: {},
        },
      ],
    }
    const badDigest = computeDesignContentDigest(badCapContent)
    await repo1.unarchive({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedRevision: 4,
    })
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(dbName, 1)
      req.onerror = () => reject(req.error ?? new Error('open failed'))
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction(['versions'], 'readwrite')
        tx.objectStore('versions').put({
          schemaVersion: 1,
          scopeKey: scopeA.scopeKey,
          designId,
          version: 99,
          parentVersion: 1,
          intent: 'edit',
          createdAt: '2027-01-02T12:00:00.000Z',
          contentDigest: badDigest,
          source: SOURCE,
          content: badCapContent,
        })
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => reject(tx.error ?? new Error('tx failed'))
      }
    })
    const restoreBad = await repo1.restore({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 3,
      expectedRevision: 5,
      targetVersion: 99,
      expectedTargetDigest: badDigest,
      verificationBasis: BASIS,
    })
    expect(restoreBad.ok).toBe(false)
    if (!restoreBad.ok) expect(restoreBad.code).toBe('DESIGN_VALIDATION_FAILED')

    repo1.close()
    repo2.close()
  })

  it('covers readVersion, compare, list filters/search/pagination, and edge error branches', async () => {
    const dbName = 'test-edge-branches'
    let scopeActive = true
    const repo = createIndexedDbDesignRepository({
      factory,
      dbName,
      validateScopeStillActive: () => scopeActive,
    })
    const designId = generateDesignId()
    const designId2 = generateDesignId()
    const v1 = makeContent('Alpha 报告', 'ds_b')
    const v2 = makeContent('Beta 更新', 'ds_a')

    await repo.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      content: v1,
      source: SOURCE,
      verificationBasis: BASIS,
    })
    await repo.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId: designId2,
      content: { ...makeContent('Gamma 描述项'), description: '唯一搜索词XYZ' },
      source: SOURCE,
      verificationBasis: BASIS,
    })
    await repo.append({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 1,
      expectedRevision: 1,
      content: v2,
      source: SOURCE,
      verificationBasis: BASIS,
    })

    // readVersion ok + missing
    const rv1 = await repo.readVersion(scopeA, designId, 1)
    expect(rv1.ok && rv1.data.content.title).toBe('Alpha 报告')
    const rvMissing = await repo.readVersion(scopeA, designId, 99)
    expect(!rvMissing.ok && rvMissing.code === 'DESIGN_NOT_FOUND').toBe(true)

    // compare ok + missing
    const cmpOk = await repo.compare(scopeA, designId, 1, 2)
    expect(cmpOk.ok && cmpOk.data.hasSemanticChanges).toBe(true)
    const cmpMissing = await repo.compare(scopeA, designId, 1, 99)
    expect(!cmpMissing.ok && cmpMissing.code === 'DESIGN_NOT_FOUND').toBe(true)

    // list lifecycle='all', search by description, and pagination
    const allPage1 = await repo.list(scopeA, { lifecycle: 'all', page: 1, pageSize: 1 })
    expect(allPage1.ok && allPage1.data.total === 2 && allPage1.data.hasMore).toBe(true)
    const allPage2 = await repo.list(scopeA, { lifecycle: 'all', page: 2, pageSize: 1 })
    expect(allPage2.ok && allPage2.data.items.length === 1).toBe(true)
    const searched = await repo.list(scopeA, { search: 'xyz' })
    expect(searched.ok && searched.data.total === 1 && searched.data.items[0].designId === designId2).toBe(true)

    // Duplicate create, restore current forbidden, restore digest mismatch, unarchive non-archived
    const dup = await repo.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      content: v1,
      source: SOURCE,
      verificationBasis: BASIS,
    })
    expect(!dup.ok && dup.code === 'DESIGN_ALREADY_EXISTS').toBe(true)

    const restoreSame = await repo.restore({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 2,
      expectedRevision: 2,
      targetVersion: 2,
      expectedTargetDigest: computeDesignContentDigest(v2),
      verificationBasis: BASIS,
    })
    expect(!restoreSame.ok && restoreSame.code === 'DESIGN_RESTORE_CURRENT_FORBIDDEN').toBe(true)

    const restoreMismatch = await repo.restore({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 2,
      expectedRevision: 2,
      targetVersion: 1,
      expectedTargetDigest: `sha256_${'0'.repeat(64)}`,
      verificationBasis: BASIS,
    })
    expect(!restoreMismatch.ok && restoreMismatch.code === 'DESIGN_SOURCE_VERSION_MISMATCH').toBe(true)

    const unarchActive = await repo.unarchive({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedRevision: 2,
    })
    expect(!unarchActive.ok && unarchActive.code === 'DESIGN_NOT_ARCHIVED').toBe(true)

    // Invalid IDs
    const badIds = await repo.create({
      scope: scopeA,
      operationId: 'bad_op',
      designId: 'bad_id',
      content: v1,
      source: SOURCE,
      verificationBasis: BASIS,
    })
    expect(!badIds.ok && badIds.code === 'DESIGN_VALIDATION_FAILED').toBe(true)

    // Corrupt & unsupported schema in readVersion / compare
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(dbName, 1)
      req.onerror = () => reject(req.error ?? new Error('open failed'))
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction(['versions'], 'readwrite')
        tx.objectStore('versions').put({ schemaVersion: 99, scopeKey: scopeA.scopeKey, designId, version: 50 })
        tx.objectStore('versions').put({ schemaVersion: 1, scopeKey: scopeA.scopeKey, designId, version: 51, bad: true })
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => reject(tx.error ?? new Error('tx failed'))
      }
    })
    expect((await repo.readVersion(scopeA, designId, 50)).ok).toBe(false)
    expect((await repo.readVersion(scopeA, designId, 51)).ok).toBe(false)
    expect((await repo.compare(scopeA, designId, 50, 1)).ok).toBe(false)
    expect((await repo.compare(scopeA, designId, 1, 51)).ok).toBe(false)

    // Invalidated scope blocks all operations
    scopeActive = false
    expect((await repo.readVersion(scopeA, designId, 1)).ok).toBe(false)
    expect((await repo.compare(scopeA, designId, 1, 2)).ok).toBe(false)
    expect((await repo.list(scopeA)).ok).toBe(false)
    expect((await repo.archive({ scope: scopeA, operationId: generateOperationId(), designId, expectedRevision: 2 })).ok).toBe(false)
    expect((await repo.unarchive({ scope: scopeA, operationId: generateOperationId(), designId, expectedRevision: 2 })).ok).toBe(false)
    repo.close()
  })

  it('covers openDb/tx error paths, corrupt/missing mutations, idempotent replays, and scope-flip inside tx', async () => {
    // 1. openDb throws synchronously, fires onerror, and db.transaction throws InvalidStateError/Error
    const throwOpenFactory = {
      open() {
        throw new Error('open exploded')
      },
    } as unknown as IDBFactory
    const rThrow = createIndexedDbDesignRepository({ factory: throwOpenFactory, dbName: 't-open-throw' })
    expect((await rThrow.list(scopeA)).ok).toBe(false)
    rThrow.close()

    const errorOpenFactory = {
      open() {
        const req = {
          onupgradeneeded: null as ((ev: Event) => void) | null,
          onblocked: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onsuccess: null as ((ev: Event) => void) | null,
          error: Object.assign(new Error('open failed'), { name: 'InvalidStateError' }),
          result: null,
        }
        queueMicrotask(() => req.onerror?.(new Event('error')))
        return req as unknown as IDBOpenDBRequest
      },
    } as unknown as IDBFactory
    const rErrOpen = createIndexedDbDesignRepository({ factory: errorOpenFactory, dbName: 't-open-err' })
    const errOpenRes = await rErrOpen.list(scopeA)
    expect(!errOpenRes.ok && errOpenRes.code === 'DESIGN_STORAGE_UNAVAILABLE').toBe(true)
    rErrOpen.close()

    const txThrowFactory = {
      open() {
        const fakeDb = {
          onversionchange: null as (() => void) | null,
          onclose: null as (() => void) | null,
          close() {
            this.onclose?.()
          },
          transaction() {
            throw Object.assign(new Error('closing'), { name: 'InvalidStateError' })
          },
        }
        const req = {
          onupgradeneeded: null as ((ev: Event) => void) | null,
          onblocked: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onsuccess: null as ((ev: Event) => void) | null,
          result: fakeDb,
        }
        queueMicrotask(() => {
          req.onsuccess?.(new Event('success'))
          fakeDb.onversionchange?.()
        })
        return req as unknown as IDBOpenDBRequest
      },
    } as unknown as IDBFactory
    const rTxThrow = createIndexedDbDesignRepository({ factory: txThrowFactory, dbName: 't-tx-throw' })
    expect((await rTxThrow.list(scopeA)).ok).toBe(false)
    expect((await rTxThrow.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId: generateDesignId(),
      content: makeContent('tx throw'),
      source: SOURCE,
      verificationBasis: BASIS,
    })).ok).toBe(false)
    rTxThrow.close()

    // 2. Mutations: missing/corrupt/replay/invalid content/oversize/resolveReceipt
    const dbName = 'test-deep-branches'
    const repo = createIndexedDbDesignRepository({ factory, dbName })
    const designId = generateDesignId()
    const corruptId = generateDesignId()
    const v1 = makeContent('正常 v1')

    expect((await repo.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId: generateDesignId(),
      content: { title: '', inputs: [], steps: [] },
      source: SOURCE,
      verificationBasis: BASIS,
    })).ok).toBe(false)

    expect((await repo.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId: generateDesignId(),
      content: { ...v1, description: 'a'.repeat(270000) },
      source: SOURCE,
      verificationBasis: BASIS,
    })).ok).toBe(false)

    await repo.create({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      content: v1,
      source: SOURCE,
      verificationBasis: BASIS,
    })

    // append missing / invalid / corrupt
    const missingId = generateDesignId()
    expect((await repo.append({
      scope: scopeA,
      operationId: generateOperationId(),
      designId: missingId,
      expectedHeadVersion: 1,
      expectedRevision: 1,
      content: makeContent('missing'),
      source: SOURCE,
      verificationBasis: BASIS,
    })).ok).toBe(false)
    expect((await repo.append({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 1,
      expectedRevision: 1,
      content: { title: '', inputs: [], steps: [] },
      source: SOURCE,
      verificationBasis: BASIS,
    })).ok).toBe(false)

    // restore missing design / missing src version / archived
    expect((await repo.restore({
      scope: scopeA,
      operationId: generateOperationId(),
      designId: missingId,
      expectedHeadVersion: 2,
      expectedRevision: 2,
      targetVersion: 1,
      expectedTargetDigest: computeDesignContentDigest(v1),
      verificationBasis: BASIS,
    })).ok).toBe(false)
    expect((await repo.restore({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 1,
      expectedRevision: 1,
      targetVersion: 99,
      expectedTargetDigest: computeDesignContentDigest(v1),
      verificationBasis: BASIS,
    })).ok).toBe(false)

    // archive missing / stale / replay / already archived
    expect((await repo.archive({ scope: scopeA, operationId: generateOperationId(), designId: missingId, expectedRevision: 1 })).ok).toBe(false)
    expect((await repo.archive({ scope: scopeA, operationId: generateOperationId(), designId, expectedRevision: 99 })).ok).toBe(false)
    const archOp = generateOperationId()
    const arch1 = await repo.archive({ scope: scopeA, operationId: archOp, designId, expectedRevision: 1 })
    expect(arch1.ok).toBe(true)
    const archReplay = await repo.archive({ scope: scopeA, operationId: archOp, designId, expectedRevision: 1 })
    expect(archReplay.ok && archReplay.data.idempotentReplay).toBe(true)
    const archAgain = await repo.archive({ scope: scopeA, operationId: generateOperationId(), designId, expectedRevision: 2 })
    expect(!archAgain.ok && archAgain.code === 'DESIGN_ARCHIVED').toBe(true)

    // restore while archived
    const restArch = await repo.restore({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 2,
      expectedRevision: 2,
      targetVersion: 1,
      expectedTargetDigest: computeDesignContentDigest(v1),
      verificationBasis: BASIS,
    })
    expect(!restArch.ok && restArch.code === 'DESIGN_ARCHIVED').toBe(true)

    // unarchive missing / ok / replay
    expect((await repo.unarchive({ scope: scopeA, operationId: generateOperationId(), designId: missingId, expectedRevision: 1 })).ok).toBe(false)
    const unarchOp = generateOperationId()
    const ua1 = await repo.unarchive({ scope: scopeA, operationId: unarchOp, designId, expectedRevision: 2 })
    expect(ua1.ok).toBe(true)
    const uaReplay = await repo.unarchive({ scope: scopeA, operationId: unarchOp, designId, expectedRevision: 2 })
    expect(uaReplay.ok && uaReplay.data.idempotentReplay).toBe(true)

    // Corrupt head, corrupt version, corrupt receipt
    const badReceiptOp = generateOperationId()
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(dbName, 1)
      req.onerror = () => reject(req.error ?? new Error('open failed'))
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction(['heads', 'versions', 'receipts'], 'readwrite')
        tx.objectStore('heads').put({ kind: 'ocean-design', schemaVersion: 1, scopeKey: scopeA.scopeKey, designId: corruptId, bad: true })
        tx.objectStore('versions').put({ schemaVersion: 1, scopeKey: scopeA.scopeKey, designId, version: 77, bad: true })
        tx.objectStore('receipts').put({ schemaVersion: 1, scopeKey: scopeA.scopeKey, operationId: badReceiptOp, bad: true })
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => reject(tx.error ?? new Error('tx failed'))
      }
    })
    expect((await repo.append({
      scope: scopeA,
      operationId: generateOperationId(),
      designId: corruptId,
      expectedHeadVersion: 1,
      expectedRevision: 1,
      content: v1,
      source: SOURCE,
      verificationBasis: BASIS,
    })).ok).toBe(false)
    expect((await repo.restore({
      scope: scopeA,
      operationId: generateOperationId(),
      designId: corruptId,
      expectedHeadVersion: 2,
      expectedRevision: 2,
      targetVersion: 1,
      expectedTargetDigest: computeDesignContentDigest(v1),
      verificationBasis: BASIS,
    })).ok).toBe(false)
    expect((await repo.restore({
      scope: scopeA,
      operationId: generateOperationId(),
      designId,
      expectedHeadVersion: 1,
      expectedRevision: 3,
      targetVersion: 77,
      expectedTargetDigest: computeDesignContentDigest(v1),
      verificationBasis: BASIS,
    })).ok).toBe(false)
    expect((await repo.archive({ scope: scopeA, operationId: generateOperationId(), designId: corruptId, expectedRevision: 1 })).ok).toBe(false)
    expect((await repo.unarchive({ scope: scopeA, operationId: generateOperationId(), designId: corruptId, expectedRevision: 1 })).ok).toBe(false)
    expect((await repo.create({ scope: scopeA, operationId: badReceiptOp, designId: generateDesignId(), content: v1, source: SOURCE, verificationBasis: BASIS })).ok).toBe(false)

    // load/listVersions bad designId, listVersions with corrupt version, resolveReceipt non-dop & corrupt
    expect((await repo.load(scopeA, 'bad_id')).ok).toBe(false)
    expect((await repo.listVersions(scopeA, 'bad_id')).ok).toBe(false)
    const lv = await repo.listVersions(scopeA, designId)
    expect(lv.ok && lv.data.items.some(i => i.health.status !== 'ok')).toBe(true)
    const rNull = await repo.resolveReceipt(scopeA, 'not-a-dop')
    expect(rNull.ok && rNull.data === null).toBe(true)
    expect((await repo.resolveReceipt(scopeA, badReceiptOp)).ok).toBe(false)
    repo.close()

    // 3. validateScopeStillActive flips false on the 2nd check (inside tx)
    const makeFlipRepo = () => {
      let calls = 0
      return createIndexedDbDesignRepository({
        factory,
        dbName,
        validateScopeStillActive: () => {
          calls += 1
          return calls <= 1
        },
      })
    }
    const r1 = makeFlipRepo()
    expect((await r1.create({ scope: scopeA, operationId: generateOperationId(), designId: generateDesignId(), content: v1, source: SOURCE, verificationBasis: BASIS })).ok).toBe(false)
    r1.close()
    const r2 = makeFlipRepo()
    expect((await r2.append({ scope: scopeA, operationId: generateOperationId(), designId, expectedHeadVersion: 1, expectedRevision: 3, content: makeContent('flip'), source: SOURCE, verificationBasis: BASIS })).ok).toBe(false)
    r2.close()
    const r3 = makeFlipRepo()
    expect((await r3.restore({ scope: scopeA, operationId: generateOperationId(), designId, expectedHeadVersion: 2, expectedRevision: 3, targetVersion: 1, expectedTargetDigest: computeDesignContentDigest(v1), verificationBasis: BASIS })).ok).toBe(false)
    r3.close()
    const r4 = makeFlipRepo()
    expect((await r4.archive({ scope: scopeA, operationId: generateOperationId(), designId, expectedRevision: 3 })).ok).toBe(false)
    r4.close()
    const r5 = makeFlipRepo()
    expect((await r5.unarchive({ scope: scopeA, operationId: generateOperationId(), designId, expectedRevision: 3 })).ok).toBe(false)
    r5.close()
  })
})
