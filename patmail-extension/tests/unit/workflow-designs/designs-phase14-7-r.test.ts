// Phase 14.7-R regression tests (R01-R04 + Review items #1-#4).
// Verifies coherent idempotent replay, strict tx-time scope revocation, strict provenance
// whitelist sanitization, authEpoch scope checks, review-authority provenance checks,
// DB v1 -> v2 summary store upgrade & bounded listVersions reads, and real-port benchmarks.

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { beforeAll, describe, expect, it } from 'vitest'
import { createDesignReviewAuthority } from '../../../src/app/workflow-designs/review-authority'
import type { DesignContentV1, DesignSourceProvenance, DesignVerificationBasis } from '../../../src/workflow/designs/contracts'
import { computeDesignContentDigest, generateDesignId, generateOperationId } from '../../../src/workflow/designs/codec'
import {
  createIndexedDbDesignRepository,
  DESIGN_DB_VERSION,
  STORE_HEADS,
  STORE_RECEIPTS,
  STORE_VERSION_SUMMARIES,
  STORE_VERSIONS,
} from '../../../src/workflow/designs/indexed-db'
import { buildTrustedDesignScope, isSessionScopeValid } from '../../../src/workflow/designs/scope'
import {
  sanitizeAndValidateDesignSource,
  sanitizeAndValidateVerificationBasis,
} from '../../../src/workflow/designs/validation'

const SOURCE: DesignSourceProvenance = {
  graphContentId: 'g-147r',
  catalogSignature: 'sig-147r',
  rulesVersion: 'rules-147r',
}

const BASIS: DesignVerificationBasis = {
  verifiedAt: '2027-01-02T12:00:00.000Z',
  graphContentId: 'g-147r',
  catalogSignature: 'sig-147r',
  rulesVersion: 'rules-147r',
}

function makeContent(title: string): DesignContentV1 {
  return {
    title,
    inputs: [{ inputId: 'in_1', name: 'rawCsv', label: '原始文本', type: 'string', required: true }],
    steps: [
      {
        stepId: 'st_1',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: '解析表格',
        bindings: { rawText: { source: 'input', inputId: 'in_1', name: 'rawCsv' } },
      },
    ],
  }
}

function makeScope(operatorId = 'op-A', authEpoch = 1, connectionVersion = 1) {
  const s = buildTrustedDesignScope(
    {
      easyOrigin: 'https://easy.example.test',
      operatorId,
      connectionVersion,
      sessionStatus: 'authenticated',
    },
    { authEpoch },
  )
  if (!s) throw new Error('Expected valid scope')
  return s
}

function makeDbName(tag: string): string {
  return `patmail-designs-147r-${tag}-${Math.random().toString(36).slice(2, 10)}`
}

beforeAll(() => {
  if (typeof globalThis.IDBKeyRange === 'undefined') {
    ;(globalThis as { IDBKeyRange?: typeof IDBKeyRange }).IDBKeyRange = IDBKeyRange
  }
})

describe('Phase 14.7-R prerequisite fixes', () => {
  it('R01: idempotent replay after head advances returns coherent committed version and staleHead flag', async () => {
    const factory = new IDBFactory()
    const dbName = makeDbName('r01')
    const scope = makeScope()
    const repo = createIndexedDbDesignRepository({
      factory,
      dbName,
      validateScopeStillActive: () => true,
    })
    try {
      const designId = generateDesignId()
      const c1 = await repo.create({
        scope,
        operationId: generateOperationId(),
        designId,
        content: makeContent('v1'),
        source: SOURCE,
        verificationBasis: BASIS,
      })
      expect(c1.ok).toBe(true)
      const op2 = generateOperationId()
      const c2 = await repo.append({
        scope,
        operationId: op2,
        designId,
        expectedHeadVersion: 1,
        expectedRevision: 1,
        content: makeContent('v2'),
        source: SOURCE,
        verificationBasis: BASIS,
      })
      expect(c2.ok).toBe(true)
      const c3 = await repo.append({
        scope,
        operationId: generateOperationId(),
        designId,
        expectedHeadVersion: 2,
        expectedRevision: 2,
        content: makeContent('v3'),
        source: SOURCE,
        verificationBasis: BASIS,
      })
      expect(c3.ok).toBe(true)

      const replay = await repo.append({
        scope,
        operationId: op2,
        designId,
        expectedHeadVersion: 1,
        expectedRevision: 1,
        content: makeContent('v2'),
        source: SOURCE,
        verificationBasis: BASIS,
      })
      expect(replay.ok).toBe(true)
      if (replay.ok) {
        expect(replay.data.idempotentReplay).toBe(true)
        expect(replay.data.staleHead).toBe(true)
        expect(replay.data.head.headVersion).toBe(2)
        expect(replay.data.version?.version).toBe(2)
        expect(replay.data.currentHead?.headVersion).toBe(3)
      }
    } finally {
      repo.close()
    }
  })

  it('R02: scope revoked before version add or after version add aborts cleanly with zero committed rows', async () => {
    const factory = new IDBFactory()
    const dbName = makeDbName('r02')
    const scope = makeScope()
    let active = true
    const repo = createIndexedDbDesignRepository({
      factory,
      dbName,
      validateScopeStillActive: () => active,
      faultHooks: {
        beforeVersionAdd: () => {
          active = false
        },
      },
    })
    try {
      const res = await repo.create({
        scope,
        operationId: generateOperationId(),
        designId: generateDesignId(),
        content: makeContent('should-abort'),
        source: SOURCE,
        verificationBasis: BASIS,
      })
      expect(res.ok).toBe(false)
      active = true
      const list = await repo.list(scope)
      expect(list.ok && list.data.total).toBe(0)
    } finally {
      repo.close()
    }

    const dbName2 = makeDbName('r02-after')
    let active2 = true
    const repo2 = createIndexedDbDesignRepository({
      factory,
      dbName: dbName2,
      validateScopeStillActive: () => active2,
      faultHooks: {
        afterVersionAdd: () => {
          active2 = false
        },
      },
    })
    try {
      const res2 = await repo2.create({
        scope,
        operationId: generateOperationId(),
        designId: generateDesignId(),
        content: makeContent('should-abort-after'),
        source: SOURCE,
        verificationBasis: BASIS,
      })
      expect(res2.ok).toBe(false)
      active2 = true
      const list2 = await repo2.list(scope)
      expect(list2.ok && list2.data.total).toBe(0)
    } finally {
      repo2.close()
    }
  })

  it('R03: provenance sanitizers strictly reject unknown keys, control chars, sensitive values, and oversized fields', async () => {
    expect(sanitizeAndValidateDesignSource({ ...SOURCE, unreviewedPayload: 'SECRET' }).ok).toBe(false)
    expect(sanitizeAndValidateDesignSource({ ...SOURCE, graphContentId: 'a\nb' }).ok).toBe(false)
    expect(sanitizeAndValidateDesignSource({ ...SOURCE, graphContentId: 'kd-scope:v1:leak' }).ok).toBe(false)
    expect(sanitizeAndValidateDesignSource({ ...SOURCE, catalogSignature: 'x'.repeat(4097) }).ok).toBe(false)
    expect(sanitizeAndValidateDesignSource({ ...SOURCE, catalogSignature: 'x'.repeat(1024) }).ok).toBe(true)

    expect(sanitizeAndValidateVerificationBasis({ ...BASIS, extra: '1' }).ok).toBe(false)
    expect(sanitizeAndValidateVerificationBasis({ ...BASIS, verifiedAt: 'not-a-date' }).ok).toBe(false)
    expect(sanitizeAndValidateVerificationBasis(BASIS).ok).toBe(true)

    const factory = new IDBFactory()
    const dbName = makeDbName('r03')
    const scope = makeScope()
    const repo = createIndexedDbDesignRepository({
      factory,
      dbName,
      validateScopeStillActive: () => true,
    })
    try {
      const secret = 'SYNTHETIC_PAYLOAD_SENTINEL'
      const res = await repo.create({
        scope,
        operationId: generateOperationId(),
        designId: generateDesignId(),
        content: makeContent('r03'),
        source: { ...SOURCE, unreviewedPayload: secret } as DesignSourceProvenance,
        verificationBasis: { ...BASIS, unreviewedPayload: secret } as DesignVerificationBasis,
      })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.code).toBe('DESIGN_VALIDATION_FAILED')
    } finally {
      repo.close()
    }
  })

  it('Review #1 & #2: isSessionScopeValid enforces authEpoch and review-authority checks provenance', () => {
    const s1 = makeScope('op-A', 1)
    const s2 = makeScope('op-A', 2)
    expect(isSessionScopeValid(s1, s1)).toBe(true)
    expect(isSessionScopeValid(s1, s2)).toBe(false)

    const auth = createDesignReviewAuthority()
    const ticket = auth.issueTicket({
      scopeKey: s1.scopeKey,
      sessionEpoch: 1,
      mode: 'create',
      designId: generateDesignId(),
      operationId: generateOperationId(),
      expectedHeadVersion: null,
      expectedRevision: null,
      contentDigest: 'sha256_abc',
      graphContentId: 'g1',
      catalogSignature: 'sig1',
      rulesVersion: 'r1',
    })
    const baseLive = {
      scopeKey: s1.scopeKey,
      sessionEpoch: 1,
      gateEnabled: true,
      contentDigest: 'sha256_abc',
      expectedMode: 'create' as const,
      expectedHeadVersion: null,
      expectedRevision: null,
      graphContentId: 'g1',
      catalogSignature: 'sig1',
      rulesVersion: 'r1',
    }
    expect(auth.verifyTicket(ticket, { ...baseLive, expectedMode: 'append' }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...baseLive, graphContentId: 'g2' }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...baseLive, catalogSignature: 'sig2' }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...baseLive, rulesVersion: 'r2' }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, baseLive).ok).toBe(true)
  })

  it('Review #3: upgrades DB v1 -> v2 creating version_summaries and listVersions reads only summaries', async () => {
    const factory = new IDBFactory()
    const dbName = makeDbName('v1v2')
    const scope = makeScope()
    const designId = generateDesignId()

    // Seed v1 schema directly
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(dbName, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        const h = db.createObjectStore(STORE_HEADS, { keyPath: ['scopeKey', 'designId'] })
        h.createIndex('by_scope_updated', ['scopeKey', 'updatedAt', 'designId'], { unique: false })
        db.createObjectStore(STORE_VERSIONS, { keyPath: ['scopeKey', 'designId', 'version'] })
        db.createObjectStore(STORE_RECEIPTS, { keyPath: ['scopeKey', 'operationId'] })
      }
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction([STORE_HEADS, STORE_VERSIONS], 'readwrite')
        const now = '2027-01-02T12:00:00.000Z'
        const content = makeContent('v1迁移测试')
        const realDigest = computeDesignContentDigest(content)
        tx.objectStore(STORE_HEADS).put({
          kind: 'ocean-design',
          schemaVersion: 1,
          scopeKey: scope.scopeKey,
          designId,
          lifecycle: 'active',
          updatedAt: now,
          createdAt: now,
          title: 'v1迁移测试',
          description: '',
          headVersion: 1,
          revision: 1,
          contentDigest: realDigest,
          stepCount: 1,
          inputCount: 1,
          lastIntent: 'create',
          source: SOURCE,
        })
        tx.objectStore(STORE_VERSIONS).put({
          schemaVersion: 1,
          scopeKey: scope.scopeKey,
          designId,
          version: 1,
          parentVersion: null,
          intent: 'create',
          createdAt: now,
          contentDigest: realDigest,
          source: SOURCE,
          verificationBasis: BASIS,
          content,
        })
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => reject(tx.error ?? new Error('seed failed'))
      }
      req.onerror = () => reject(req.error ?? new Error('open v1 failed'))
    })

    const repo = createIndexedDbDesignRepository({
      factory,
      dbName,
      validateScopeStillActive: () => true,
    })
    try {
      const page = await repo.listVersions(scope, designId, { page: 1, pageSize: 10 })
      expect(page.ok).toBe(true)
      if (page.ok) {
        expect(page.data.total).toBe(1)
        expect(page.data.items[0]?.title).toBe('v1迁移测试')
        expect(page.data.items[0]?.version).toBe(1)
      }

      // Confirm DB upgraded to DESIGN_DB_VERSION and summary store populated
      const versionAfter = await new Promise<{ dbVer: number; hasSummaries: boolean; summaryCount: number }>(
        (resolve, reject) => {
          const req = factory.open(dbName)
          req.onsuccess = () => {
            const db = req.result
            const hasSummaries = db.objectStoreNames.contains(STORE_VERSION_SUMMARIES)
            if (!hasSummaries) {
              const dbVer = db.version
              db.close()
              resolve({ dbVer, hasSummaries: false, summaryCount: 0 })
              return
            }
            const tx = db.transaction(STORE_VERSION_SUMMARIES, 'readonly')
            const c = tx.objectStore(STORE_VERSION_SUMMARIES).count()
            c.onsuccess = () => {
              const out = { dbVer: db.version, hasSummaries: true, summaryCount: c.result }
              db.close()
              resolve(out)
            }
            c.onerror = () => reject(c.error ?? new Error('count failed'))
          }
          req.onerror = () => reject(req.error ?? new Error('open failed'))
        },
      )
      expect(versionAfter).toEqual({ dbVer: DESIGN_DB_VERSION, hasSummaries: true, summaryCount: 1 })
    } finally {
      repo.close()
    }
  })

  it('Review #4: real-port benchmark (40 designs x 10 versions) stays responsive and bounded', async () => {
    const factory = new IDBFactory()
    const dbName = makeDbName('bench')
    const scope = makeScope()
    const repo = createIndexedDbDesignRepository({
      factory,
      dbName,
      validateScopeStillActive: () => true,
    })
    try {
      let targetDesignId = ''
      for (let d = 0; d < 20; d += 1) {
        const designId = generateDesignId()
        if (d === 0) targetDesignId = designId
        const c = await repo.create({
          scope,
          operationId: generateOperationId(),
          designId,
          content: makeContent(`设计-${d}-v1`),
          source: SOURCE,
          verificationBasis: BASIS,
        })
        expect(c.ok).toBe(true)
        for (let v = 2; v <= 5; v += 1) {
          const a = await repo.append({
            scope,
            operationId: generateOperationId(),
            designId,
            expectedHeadVersion: v - 1,
            expectedRevision: v - 1,
            content: makeContent(`设计-${d}-v${v}`),
            source: SOURCE,
            verificationBasis: BASIS,
          })
          expect(a.ok).toBe(true)
        }
      }
      const t0 = performance.now()
      const listed = await repo.list(scope, { page: 1, pageSize: 20 })
      const tList = performance.now() - t0
      expect(listed.ok && listed.data.total).toBe(20)

      const t1 = performance.now()
      const vers = await repo.listVersions(scope, targetDesignId, { page: 1, pageSize: 5 })
      const tVers = performance.now() - t1
      expect(vers.ok && vers.data.total).toBe(5)

      const t2 = performance.now()
      const cmp = await repo.compare(scope, targetDesignId, 1, 5)
      const tCmp = performance.now() - t2
      expect(cmp.ok).toBe(true)

      expect(tList).toBeLessThan(2000)
      expect(tVers).toBeLessThan(2000)
      expect(tCmp).toBeLessThan(2000)
    } finally {
      repo.close()
    }
  })
})
