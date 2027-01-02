// Dedicated Phase 14.9 IndexedDB adapter (`patmail-ocean-releases`, schema v1).
// Atomic readwrite transactions spanning `heads`, `versions`, `receipts`, and `transitions`.
// Uses composite indexes for O(pageSize) pagination & O(k) card summaries with corrupted-head fallback.
// Enforces application-layer commitPermit, assessmentDigest recomputation, and head/version cross-checks.

import { validateDesignTextField } from '../designs/validation'
import {
  computeReleaseAssessmentDigest,
  computeReleaseCandidateDigest,
  computeReleaseRequestDigest,
  decodeReleaseHead,
  decodeReleaseReceipt,
  decodeReleaseTransitionEvent,
  decodeReleaseVersionRecord,
  measureSerializedJsonUtf8Bytes,
  sanitizeReleaseDisplayText,
} from './codec'
import { isValidDesignId } from './digests'
import { consumeTrustedReleaseCommitPermit } from './commit-permit'
import {
  RELEASE_KIND,
  RELEASE_LIMITS,
  RELEASE_SCHEMA_VERSION,
  isValidAuthoritativeGraphContentId,
  isValidReleaseId,
  isValidReleaseOperationId,
  type ReleaseErrorCode,
  type ReleaseHead,
  type ReleaseOperationResult,
  type ReleaseReceipt,
  type ReleaseRecordHealth,
  type ReleaseTransitionEvent,
  type ReleaseVersionRecord,
} from './contracts'
import { validatePersistedEvidenceSummary } from './evidence'
import type {
  CreateReleaseCandidateInput,
  ReleaseHeadListItem,
  ReleaseIdbFaultHooks,
  ReleaseListOptions,
  ReleaseListPage,
  ReleaseLoadedRecord,
  ReleaseMutationCommit,
  ReleaseRepository,
  ReleaseRepositoryLimits,
  ReleaseVersionListOptions,
  ReleaseVersionListPage,
  ReleaseVersionSummary,
  RevokeReleaseCandidateInput,
} from './repository'
import type { TrustedDesignScope } from './scope'
import { publishReleaseInvalidation } from './sync-channel'

export const RELEASE_DB_NAME = 'patmail-ocean-releases'
export const RELEASE_DB_VERSION = 1
export const STORE_RELEASE_HEADS = 'heads'
export const STORE_RELEASE_VERSIONS = 'versions'
export const STORE_RELEASE_RECEIPTS = 'receipts'
export const STORE_RELEASE_TRANSITIONS = 'transitions'
export const INDEX_RELEASE_HEADS_BY_SCOPE_UPDATED = 'by_scope_updated'
export const INDEX_RELEASE_HEADS_BY_SCOPE_DESIGN = 'by_scope_design'
export const INDEX_RELEASE_HEADS_BY_SCOPE_STATE_UPDATED = 'by_scope_state_updated'

export interface CreateIndexedDbReleaseRepositoryOptions {
  readonly factory?: IDBFactory
  readonly dbName?: string
  readonly now?: () => string
  readonly limits?: Partial<ReleaseRepositoryLimits>
  readonly faultHooks?: ReleaseIdbFaultHooks
  readonly validateScopeStillActive?: (scope: TrustedDesignScope) => boolean
  /** Application-layer integrity boundary. Defaults to true. */
  readonly requireCommitPermit?: boolean
}

function fail<T>(
  code: ReleaseErrorCode,
  message: string,
  extra?: { currentHead?: ReleaseHead; operationId?: string },
): ReleaseOperationResult<T> {
  return {
    ok: false,
    code,
    message,
    ...(extra?.currentHead ? { currentHead: extra.currentHead } : {}),
    ...(extra?.operationId ? { operationId: extra.operationId } : {}),
  }
}

function classifyIdbError(error: unknown): { code: ReleaseErrorCode; message: string } {
  const rawName = error && typeof error === 'object' && 'name' in error ? (error as { name?: unknown }).name : undefined
  const rawMsg = error && typeof error === 'object' && 'message' in error ? (error as { message?: unknown }).message : undefined
  const errName = typeof rawName === 'string' ? rawName : ''
  const errMsg = typeof rawMsg === 'string' ? rawMsg : ''
  if (errName === 'QuotaExceededError' || /quota/i.test(errMsg)) {
    return {
      code: 'RELEASE_STORAGE_QUOTA',
      message: '本地发布候选库存储空间已满，本次登记未写入。',
    }
  }
  if (errName === 'AbortError') {
    return {
      code: 'RELEASE_STORAGE_ABORTED',
      message: '本地候选写入事务已中止，四张表均已回滚，未产生部分写入。',
    }
  }
  if (errName === 'InvalidStateError' || /closing|closed/i.test(errMsg)) {
    return {
      code: 'RELEASE_STORAGE_UNAVAILABLE',
      message: '本地发布候选库连接已关闭，请刷新页面后先核对历史再重试。',
    }
  }
  return {
    code: 'RELEASE_STORAGE_ABORTED',
    message: errMsg ? `本地发布候选库操作失败：${errMsg}` : '本地发布候选库操作失败。',
  }
}

function isScopeUsable(
  scope: TrustedDesignScope | null | undefined,
  validateActive?: (s: TrustedDesignScope) => boolean,
): scope is TrustedDesignScope {
  if (!scope || !scope.scopeKey || !scope.operatorId || !scope.origin) return false
  if (validateActive && !validateActive(scope)) return false
  return true
}

function normalizePage(options?: { page?: number; pageSize?: number }): { page: number; pageSize: number } {
  const page = Number.isSafeInteger(options?.page) && (options?.page ?? 0) >= 1 ? (options?.page as number) : 1
  const rawSize = options?.pageSize ?? RELEASE_LIMITS.defaultPageSize
  const pageSize =
    Number.isSafeInteger(rawSize) && rawSize >= 1
      ? Math.min(RELEASE_LIMITS.maxPageSize, rawSize)
      : RELEASE_LIMITS.defaultPageSize
  return { page, pageSize }
}

function ensureReleaseSchema(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(STORE_RELEASE_HEADS)) {
    const heads = db.createObjectStore(STORE_RELEASE_HEADS, { keyPath: ['scopeKey', 'releaseId'] })
    heads.createIndex(INDEX_RELEASE_HEADS_BY_SCOPE_UPDATED, ['scopeKey', 'updatedAt', 'releaseId'], { unique: false })
    heads.createIndex(INDEX_RELEASE_HEADS_BY_SCOPE_DESIGN, ['scopeKey', 'designId', 'updatedAt', 'releaseId'], { unique: false })
    heads.createIndex(INDEX_RELEASE_HEADS_BY_SCOPE_STATE_UPDATED, ['scopeKey', 'state', 'updatedAt', 'releaseId'], { unique: false })
  }
  if (!db.objectStoreNames.contains(STORE_RELEASE_VERSIONS)) {
    db.createObjectStore(STORE_RELEASE_VERSIONS, { keyPath: ['scopeKey', 'releaseId', 'candidateVersion'] })
  }
  if (!db.objectStoreNames.contains(STORE_RELEASE_RECEIPTS)) {
    db.createObjectStore(STORE_RELEASE_RECEIPTS, { keyPath: ['scopeKey', 'operationId'] })
  }
  if (!db.objectStoreNames.contains(STORE_RELEASE_TRANSITIONS)) {
    db.createObjectStore(STORE_RELEASE_TRANSITIONS, { keyPath: ['scopeKey', 'releaseId', 'transitionSeq'] })
  }
}

function compareHeadsDesc(
  a: { updatedAt: string; releaseId: string },
  b: { updatedAt: string; releaseId: string },
): number {
  if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt)
  return b.releaseId.localeCompare(a.releaseId)
}

export function createIndexedDbReleaseRepository(
  options: CreateIndexedDbReleaseRepositoryOptions = {},
): ReleaseRepository {
  const dbName = options.dbName ?? RELEASE_DB_NAME
  const now = options.now ?? (() => new Date().toISOString())
  const requireCommitPermit = options.requireCommitPermit !== false
  const limits: ReleaseRepositoryLimits = {
    maxCandidatesPerScope: options.limits?.maxCandidatesPerScope ?? RELEASE_LIMITS.maxCandidatesPerScope,
    maxVersionsPerCandidate: options.limits?.maxVersionsPerCandidate ?? RELEASE_LIMITS.maxVersionsPerCandidate,
  }
  let dbPromise: Promise<IDBDatabase> | null = null
  let closed = false

  const getDb = (): Promise<IDBDatabase> => {
    if (closed) return Promise.reject(new Error('InvalidStateError: repository closed'))
    if (dbPromise) return dbPromise
    const factory = options.factory ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined)
    if (!factory) {
      return Promise.reject(new Error('InvalidStateError: IndexedDB unavailable'))
    }
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(dbName, RELEASE_DB_VERSION)
      req.onupgradeneeded = () => {
        ensureReleaseSchema(req.result)
      }
      req.onsuccess = () => {
        const db = req.result
        db.onversionchange = () => {
          db.close()
          dbPromise = null
        }
        resolve(db)
      }
      req.onerror = () => {
        dbPromise = null
        reject(req.error instanceof Error ? req.error : new Error('Failed to open patmail-ocean-releases'))
      }
      req.onblocked = () => {
        dbPromise = null
        reject(new Error('InvalidStateError: IndexedDB open blocked'))
      }
    })
    return dbPromise
  }

  return {
    async list(scope, listOptions?: ReleaseListOptions): Promise<ReleaseOperationResult<ReleaseListPage>> {
      if (!isScopeUsable(scope, options.validateScopeStillActive)) {
        return fail('RELEASE_SCOPE_INVALID', '当前账号作用域无效或未登录，无法读取发布候选。')
      }
      const { page, pageSize } = normalizePage(listOptions)
      const start = (page - 1) * pageSize
      const filterDesign = listOptions?.designId
      const filterState = listOptions?.state && listOptions.state !== 'all' ? listOptions.state : undefined

      try {
        const db = await getDb()
        const pageData = await new Promise<{ items: ReleaseHeadListItem[]; total: number }>((resolve, reject) => {
          const tx = db.transaction([STORE_RELEASE_HEADS], 'readonly')
          const store = tx.objectStore(STORE_RELEASE_HEADS)
          const idxAll = store.index(INDEX_RELEASE_HEADS_BY_SCOPE_UPDATED)
          const scopeRange = IDBKeyRange.bound([scope.scopeKey, ''], [scope.scopeKey, '\uffff'])
          const scopeIdxRange = IDBKeyRange.bound(
            [scope.scopeKey, '', ''],
            [scope.scopeKey, '\uffff', '\uffff'],
          )

          let storeCount = -1
          let indexCount = -1
          const runQuery = () => {
            if (storeCount < 0 || indexCount < 0) return
            // Fast indexed path ONLY when every record in scope is indexed (no corrupted unindexed heads).
            if (storeCount === indexCount && !(filterDesign && filterState)) {
              let index: IDBIndex
              let range: IDBKeyRange
              if (filterDesign) {
                index = store.index(INDEX_RELEASE_HEADS_BY_SCOPE_DESIGN)
                range = IDBKeyRange.bound(
                  [scope.scopeKey, filterDesign, '', ''],
                  [scope.scopeKey, filterDesign, '\uffff', '\uffff'],
                )
              } else if (filterState) {
                index = store.index(INDEX_RELEASE_HEADS_BY_SCOPE_STATE_UPDATED)
                range = IDBKeyRange.bound(
                  [scope.scopeKey, filterState, '', ''],
                  [scope.scopeKey, filterState, '\uffff', '\uffff'],
                )
              } else {
                index = idxAll
                range = scopeIdxRange
              }
              const cntReq = index.count(range)
              cntReq.onsuccess = () => {
                const total = cntReq.result
                if (start >= total || total === 0) {
                  resolve({ items: [], total })
                  return
                }
                const items: ReleaseHeadListItem[] = []
                let advanced = start === 0
                const curReq = index.openCursor(range, 'prev')
                curReq.onsuccess = () => {
                  const cursor = curReq.result
                  if (!cursor || items.length >= pageSize) {
                    resolve({ items, total })
                    return
                  }
                  if (!advanced) {
                    advanced = true
                    cursor.advance(start)
                    return
                  }
                  const decoded = decodeReleaseHead(cursor.value)
                  if (decoded.ok) {
                    items.push({ releaseId: decoded.value.releaseId, head: decoded.value, health: decoded.health })
                  } else {
                    const rawRec = cursor.value as { releaseId?: unknown }
                    const rid = typeof rawRec?.releaseId === 'string' ? rawRec.releaseId : 'unknown'
                    items.push({ releaseId: rid, head: null, health: decoded.health })
                  }
                  cursor.continue()
                }
                curReq.onerror = () => reject(curReq.error instanceof Error ? curReq.error : new Error('cursor error'))
              }
              cntReq.onerror = () => reject(cntReq.error instanceof Error ? cntReq.error : new Error('count error'))
              return
            }

            // Fallback full scan preserves corrupted/unindexed records or supports combined filters.
            const items: ReleaseHeadListItem[] = []
            const req = store.openCursor(scopeRange)
            req.onsuccess = () => {
              const cursor = req.result
              if (!cursor) {
                items.sort((a, b) =>
                  compareHeadsDesc(
                    { updatedAt: a.head?.updatedAt ?? '', releaseId: a.releaseId },
                    { updatedAt: b.head?.updatedAt ?? '', releaseId: b.releaseId },
                  ),
                )
                resolve({ items: items.slice(start, start + pageSize), total: items.length })
                return
              }
              const decoded = decodeReleaseHead(cursor.value)
              if (decoded.ok) {
                const h = decoded.value
                const matchDesign = !filterDesign || h.designId === filterDesign
                const matchState = !filterState || h.state === filterState
                if (matchDesign && matchState) {
                  items.push({ releaseId: h.releaseId, head: h, health: decoded.health })
                }
              } else {
                const rawRec = cursor.value as { releaseId?: unknown; designId?: unknown }
                const rid = typeof rawRec?.releaseId === 'string' ? rawRec.releaseId : 'unknown'
                const matchDesign = !filterDesign || rawRec?.designId === filterDesign
                if (matchDesign && !filterState) {
                  items.push({ releaseId: rid, head: null, health: decoded.health })
                }
              }
              cursor.continue()
            }
            req.onerror = () => reject(req.error instanceof Error ? req.error : new Error('cursor error'))
          }

          const c1 = store.count(scopeRange)
          c1.onsuccess = () => {
            storeCount = c1.result
            runQuery()
          }
          c1.onerror = () => reject(c1.error instanceof Error ? c1.error : new Error('store count error'))

          const c2 = idxAll.count(scopeIdxRange)
          c2.onsuccess = () => {
            indexCount = c2.result
            runQuery()
          }
          c2.onerror = () => reject(c2.error instanceof Error ? c2.error : new Error('index count error'))

          tx.onerror = () => reject(tx.error instanceof Error ? tx.error : new Error('tx error'))
        })

        return {
          ok: true,
          data: {
            items: pageData.items,
            total: pageData.total,
            page,
            pageSize,
            hasMore: start + pageSize < pageData.total,
          },
        }
      } catch (err) {
        const mapped = options.faultHooks?.mapError ? options.faultHooks.mapError(err, 'list') : err
        const classified = classifyIdbError(mapped)
        return fail(classified.code, classified.message)
      }
    },

    async listLatestByDesignIds(
      scope,
      designIds,
    ): Promise<ReleaseOperationResult<Readonly<Record<string, ReleaseHeadListItem | null>>>> {
      if (!isScopeUsable(scope, options.validateScopeStillActive)) {
        return fail('RELEASE_SCOPE_INVALID', '当前账号作用域无效或未登录，无法读取候选摘要。')
      }
      const uniqueIds = [...new Set(designIds.filter(d => typeof d === 'string' && d.length > 0))]
      const result: Record<string, ReleaseHeadListItem | null> = {}
      for (const did of uniqueIds) result[did] = null
      if (uniqueIds.length === 0) return { ok: true, data: result }

      try {
        const db = await getDb()
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction([STORE_RELEASE_HEADS], 'readonly')
          const store = tx.objectStore(STORE_RELEASE_HEADS)
          const idxAll = store.index(INDEX_RELEASE_HEADS_BY_SCOPE_UPDATED)
          const idxDesign = store.index(INDEX_RELEASE_HEADS_BY_SCOPE_DESIGN)
          const scopeRange = IDBKeyRange.bound([scope.scopeKey, ''], [scope.scopeKey, '\uffff'])
          const scopeIdxRange = IDBKeyRange.bound(
            [scope.scopeKey, '', ''],
            [scope.scopeKey, '\uffff', '\uffff'],
          )

          let storeCount = -1
          let indexCount = -1
          const startLookup = () => {
            if (storeCount < 0 || indexCount < 0) return
            if (storeCount === indexCount) {
              for (const did of uniqueIds) {
                const range = IDBKeyRange.bound(
                  [scope.scopeKey, did, '', ''],
                  [scope.scopeKey, did, '\uffff', '\uffff'],
                )
                const req = idxDesign.openCursor(range, 'prev')
                req.onsuccess = () => {
                  const cursor = req.result
                  if (!cursor) return
                  const decoded = decodeReleaseHead(cursor.value)
                  if (decoded.ok) {
                    result[did] = {
                      releaseId: decoded.value.releaseId,
                      head: decoded.value,
                      health: decoded.health,
                    }
                  } else {
                    const rawRec = cursor.value as { releaseId?: unknown }
                    const rid = typeof rawRec?.releaseId === 'string' ? rawRec.releaseId : 'unknown'
                    result[did] = { releaseId: rid, head: null, health: decoded.health }
                  }
                }
                req.onerror = () => reject(req.error instanceof Error ? req.error : new Error('design cursor error'))
              }
              return
            }

            // Corrupted/unindexed fallback: scan primary store and never overwrite a corrupted row.
            const wanted = new Set(uniqueIds)
            const req = store.openCursor(scopeRange)
            req.onsuccess = () => {
              const cursor = req.result
              if (!cursor) return
              const decoded = decodeReleaseHead(cursor.value)
              if (decoded.ok) {
                const h = decoded.value
                if (wanted.has(h.designId)) {
                  const existing = result[h.designId]
                  if (!existing || (existing.head !== null && compareHeadsDesc(h, existing.head) < 0)) {
                    result[h.designId] = { releaseId: h.releaseId, head: h, health: decoded.health }
                  }
                }
              } else {
                const rawRec = cursor.value as { releaseId?: unknown; designId?: unknown }
                if (typeof rawRec?.designId === 'string' && wanted.has(rawRec.designId)) {
                  const rid = typeof rawRec.releaseId === 'string' ? rawRec.releaseId : 'unknown'
                  result[rawRec.designId] = { releaseId: rid, head: null, health: decoded.health }
                }
              }
              cursor.continue()
            }
            req.onerror = () => reject(req.error instanceof Error ? req.error : new Error('fallback cursor error'))
          }

          const c1 = store.count(scopeRange)
          c1.onsuccess = () => {
            storeCount = c1.result
            startLookup()
          }
          c1.onerror = () => reject(c1.error instanceof Error ? c1.error : new Error('store count error'))

          const c2 = idxAll.count(scopeIdxRange)
          c2.onsuccess = () => {
            indexCount = c2.result
            startLookup()
          }
          c2.onerror = () => reject(c2.error instanceof Error ? c2.error : new Error('index count error'))

          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error instanceof Error ? tx.error : new Error('tx error'))
          tx.onabort = () => reject(tx.error instanceof Error ? tx.error : new Error('AbortError'))
        })

        return { ok: true, data: result }
      } catch (err) {
        const mapped = options.faultHooks?.mapError ? options.faultHooks.mapError(err, 'listLatestByDesignIds') : err
        const classified = classifyIdbError(mapped)
        return fail(classified.code, classified.message)
      }
    },

    async load(
      scope,
      releaseId,
      candidateVersion?: number,
    ): Promise<ReleaseOperationResult<ReleaseLoadedRecord>> {
      if (!isScopeUsable(scope, options.validateScopeStillActive)) {
        return fail('RELEASE_SCOPE_INVALID', '当前账号作用域无效或未登录，无法读取发布候选。')
      }
      if (!isValidReleaseId(releaseId)) {
        return fail('RELEASE_VALIDATION_FAILED', '发布候选 ID 格式非法。')
      }
      try {
        const db = await getDb()
        const result = await new Promise<ReleaseLoadedRecord>((resolve, reject) => {
          const tx = db.transaction(
            [STORE_RELEASE_HEADS, STORE_RELEASE_VERSIONS, STORE_RELEASE_TRANSITIONS],
            'readonly',
          )
          let head: ReleaseHead | null = null
          let headHealth: ReleaseRecordHealth = { status: 'ok' }
          let version: ReleaseVersionRecord | null = null
          let versionHealth: ReleaseRecordHealth = { status: 'ok' }
          let transitionHealth: ReleaseRecordHealth = { status: 'ok' }
          const transitions: ReleaseTransitionEvent[] = []

          const headReq = tx.objectStore(STORE_RELEASE_HEADS).get([scope.scopeKey, releaseId])
          headReq.onsuccess = () => {
            if (headReq.result === undefined) {
              resolve({ head: null, version: null, transitions: [], health: { status: 'ok' } })
              return
            }
            const decHead = decodeReleaseHead(headReq.result)
            if (!decHead.ok) {
              headHealth = decHead.health
            } else {
              head = decHead.value
            }
            const targetVer = candidateVersion ?? head?.headCandidateVersion
            if (targetVer) {
              const verReq = tx.objectStore(STORE_RELEASE_VERSIONS).get([scope.scopeKey, releaseId, targetVer])
              verReq.onsuccess = () => {
                if (verReq.result === undefined) {
                  versionHealth = {
                    status: 'missing_version',
                    candidateVersion: targetVer,
                    reason: `候选版本 v${targetVer} 缺失。`,
                  }
                } else {
                  const decVer = decodeReleaseVersionRecord(verReq.result)
                  if (!decVer.ok) {
                    versionHealth = decVer.health
                  } else {
                    const v = decVer.value
                    // Cross-check head vs version without falsely rejecting historical versions.
                    if (head) {
                      if (
                        v.scopeKey !== head.scopeKey ||
                        v.releaseId !== head.releaseId ||
                        v.designId !== head.designId ||
                        v.candidateVersion > head.headCandidateVersion
                      ) {
                        versionHealth = {
                          status: 'corrupted',
                          reason: '候选版本与候选头身份或版本范围不一致。',
                        }
                      } else if (
                        v.candidateVersion === head.headCandidateVersion &&
                        (head.latestCandidateDigest !== v.candidateDigest ||
                          head.designVersion !== v.designVersion ||
                          head.designRevision !== v.designRevision ||
                          head.designContentDigest !== v.designContentDigest ||
                          head.frozenPlanDigest !== v.frozenPlanDigest ||
                          head.policyVersion !== v.policyVersion ||
                          head.policyDigest !== v.policyDigest ||
                          head.catalogSignature !== v.catalogSignature ||
                          head.rulesVersion !== v.rulesVersion ||
                          head.graphContentId !== v.graphContentId)
                      ) {
                        versionHealth = {
                          status: 'corrupted',
                          reason: '最新候选版本与候选头摘要或基线不一致。',
                        }
                      } else {
                        version = v
                      }
                    } else {
                      version = v
                    }
                  }
                }
              }
            }
            const trRange = IDBKeyRange.bound(
              [scope.scopeKey, releaseId, 0],
              [scope.scopeKey, releaseId, Number.MAX_SAFE_INTEGER],
            )
            const trReq = tx.objectStore(STORE_RELEASE_TRANSITIONS).openCursor(trRange)
            trReq.onsuccess = () => {
              const cursor = trReq.result
              if (!cursor) return
              const decTr = decodeReleaseTransitionEvent(cursor.value)
              if (decTr.ok) {
                transitions.push(decTr.value)
              } else if (transitionHealth.status === 'ok') {
                transitionHealth = decTr.health
              }
              cursor.continue()
            }
          }
          tx.oncomplete = () => {
            const health: ReleaseRecordHealth =
              headHealth.status !== 'ok'
                ? headHealth
                : versionHealth.status !== 'ok'
                  ? versionHealth
                  : transitionHealth
            resolve({ head, version, transitions, health })
          }
          tx.onerror = () => reject(tx.error instanceof Error ? tx.error : new Error('tx error'))
          tx.onabort = () => reject(tx.error instanceof Error ? tx.error : new Error('AbortError'))
        })
        return { ok: true, data: result }
      } catch (err) {
        const mapped = options.faultHooks?.mapError ? options.faultHooks.mapError(err, 'load') : err
        const classified = classifyIdbError(mapped)
        return fail(classified.code, classified.message)
      }
    },

    async listVersions(
      scope,
      releaseId,
      verOptions?: ReleaseVersionListOptions,
    ): Promise<ReleaseOperationResult<ReleaseVersionListPage>> {
      if (!isScopeUsable(scope, options.validateScopeStillActive)) {
        return fail('RELEASE_SCOPE_INVALID', '当前账号作用域无效或未登录，无法读取候选历史。')
      }
      if (!isValidReleaseId(releaseId)) {
        return fail('RELEASE_VALIDATION_FAILED', '发布候选 ID 格式非法。')
      }
      const { page, pageSize } = normalizePage(verOptions)
      try {
        const db = await getDb()
        const summaries: ReleaseVersionSummary[] = []
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction([STORE_RELEASE_VERSIONS], 'readonly')
          const store = tx.objectStore(STORE_RELEASE_VERSIONS)
          const range = IDBKeyRange.bound(
            [scope.scopeKey, releaseId, 0],
            [scope.scopeKey, releaseId, Number.MAX_SAFE_INTEGER],
          )
          const req = store.openCursor(range)
          req.onsuccess = () => {
            const cursor = req.result
            if (!cursor) {
              resolve()
              return
            }
            const decoded = decodeReleaseVersionRecord(cursor.value)
            if (decoded.ok) {
              const v = decoded.value
              summaries.push({
                candidateVersion: v.candidateVersion,
                revision: v.revision,
                parentCandidateVersion: v.parentCandidateVersion,
                state: v.state,
                designVersion: v.designVersion,
                designRevision: v.designRevision,
                policyVersion: v.policyVersion,
                candidateDigest: v.candidateDigest,
                createdAt: v.createdAt,
                health: decoded.health,
              })
            } else {
              const raw = cursor.value as { candidateVersion?: unknown }
              summaries.push({
                candidateVersion: Number.isSafeInteger(raw?.candidateVersion) ? (raw.candidateVersion as number) : 0,
                revision: 0,
                parentCandidateVersion: null,
                state: 'revoked',
                designVersion: 0,
                designRevision: 0,
                policyVersion: '',
                candidateDigest: '',
                createdAt: '',
                health: decoded.health,
              })
            }
            cursor.continue()
          }
          req.onerror = () => reject(req.error instanceof Error ? req.error : new Error('cursor error'))
        })
        summaries.sort((a, b) => b.candidateVersion - a.candidateVersion)
        const total = summaries.length
        const start = (page - 1) * pageSize
        return {
          ok: true,
          data: {
            items: summaries.slice(start, start + pageSize),
            total,
            page,
            pageSize,
            hasMore: start + pageSize < total,
          },
        }
      } catch (err) {
        const mapped = options.faultHooks?.mapError ? options.faultHooks.mapError(err, 'listVersions') : err
        const classified = classifyIdbError(mapped)
        return fail(classified.code, classified.message)
      }
    },

    async create(input: CreateReleaseCandidateInput): Promise<ReleaseOperationResult<ReleaseMutationCommit>> {
      if (!isScopeUsable(input.scope, options.validateScopeStillActive)) {
        return fail('RELEASE_SCOPE_INVALID', '当前账号作用域无效或已失效，无法登记发布候选。')
      }
      if (!isValidReleaseId(input.releaseId)) {
        return fail('RELEASE_VALIDATION_FAILED', '发布候选 ID 格式非法（必须以 kr_ 开头）。')
      }
      if (!isValidReleaseOperationId(input.operationId)) {
        return fail('RELEASE_VALIDATION_FAILED', '操作幂等 ID 格式非法（必须以 krop_ 开头）。')
      }
      if (!isValidDesignId(input.designId)) {
        return fail('RELEASE_VALIDATION_FAILED', '源设计 ID 格式非法。')
      }
      if (!isValidAuthoritativeGraphContentId(input.graphContentId)) {
        return fail('RELEASE_VALIDATION_FAILED', '图谱内容 ID 不可用或为占位值，禁止写入。')
      }
      const titleCheck = validateDesignTextField(input.title, '候选标题', 120, { required: true })
      if (!titleCheck.ok) {
        return fail('RELEASE_VALIDATION_FAILED', titleCheck.message)
      }
      const title = sanitizeReleaseDisplayText(titleCheck.value, 120) || input.releaseId

      const evCheck = validatePersistedEvidenceSummary(input.evidenceSummary)
      if (!evCheck.ok) {
        return fail('RELEASE_EVIDENCE_INVALID', evCheck.reason)
      }
      const ev = evCheck.summary

      const assessment = input.assessment
      if (
        !assessment ||
        assessment.schemaVersion !== RELEASE_SCHEMA_VERSION ||
        !assessment.canConfirm ||
        assessment.status !== 'eligible_for_confirmation' ||
        assessment.executionAllowed !== false ||
        assessment.evidenceLevel !== 'synthetic_sandbox_only' ||
        assessment.blockingItems.length > 0 ||
        assessment.stepAssessments.length !== ev.stepCount ||
        assessment.stepAssessments.some(s => !s.eligible || s.evidenceStatus !== 'verified')
      ) {
        return fail('RELEASE_VALIDATION_FAILED', '资格审核未通过或评估结构不完整，禁止登记发布候选。')
      }

      const recomputedAssessmentDigest = computeReleaseAssessmentDigest({
        schemaVersion: assessment.schemaVersion,
        status: assessment.status,
        canConfirm: assessment.canConfirm,
        executionAllowed: false,
        evidenceLevel: assessment.evidenceLevel,
        blockingItems: assessment.blockingItems,
        reviewItems: assessment.reviewItems,
        verifiedItems: assessment.verifiedItems,
        uncoveredCapabilities: assessment.uncoveredCapabilities,
        baseline: assessment.baseline,
      })
      if (recomputedAssessmentDigest !== assessment.assessmentDigest) {
        return fail('RELEASE_VALIDATION_FAILED', '资格审核摘要校验失败，可能已被篡改。')
      }

      const b = assessment.baseline
      if (
        b.designId !== input.designId ||
        b.designVersion !== input.designVersion ||
        b.designRevision !== input.designRevision ||
        b.designContentDigest !== input.designContentDigest ||
        b.planDigest !== input.frozenPlanDigest ||
        b.graphContentId !== input.graphContentId ||
        b.catalogSignature !== input.catalogSignature ||
        b.rulesVersion !== input.rulesVersion ||
        b.policyVersion !== input.policyVersion ||
        b.policyDigest !== input.policyDigest ||
        ev.designId !== input.designId ||
        ev.designVersion !== input.designVersion ||
        ev.designRevision !== input.designRevision ||
        ev.designContentDigest !== input.designContentDigest ||
        ev.planDigest !== input.frozenPlanDigest ||
        ev.graphContentId !== input.graphContentId ||
        ev.catalogSignature !== input.catalogSignature ||
        ev.rulesVersion !== input.rulesVersion
      ) {
        return fail('RELEASE_VALIDATION_FAILED', '候选写入参数与评估基线或试运行证据不一致。')
      }

      const expectedRevision = input.expectedRevision ?? 0
      const intent: 'create_rc' | 'append_rc' =
        input.intent ?? (expectedRevision === 0 ? 'create_rc' : 'append_rc')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        return fail('RELEASE_VALIDATION_FAILED', 'expectedRevision 非法。')
      }

      const requestDigest = computeReleaseRequestDigest({
        intent,
        expectedRevision,
        releaseId: input.releaseId,
        title,
        designId: input.designId,
        designVersion: input.designVersion,
        designRevision: input.designRevision,
        designContentDigest: input.designContentDigest,
        frozenPlanDigest: input.frozenPlanDigest,
        policyVersion: input.policyVersion,
        policyDigest: input.policyDigest,
        catalogSignature: input.catalogSignature,
        rulesVersion: input.rulesVersion,
        graphContentId: input.graphContentId,
        evidenceDigest: ev.evidenceDigest,
      })

      if (requireCommitPermit) {
        const permitOk = consumeTrustedReleaseCommitPermit(input.commitPermit, {
          scopeKey: input.scope.scopeKey,
          releaseId: input.releaseId,
          operationId: input.operationId,
          intent,
          expectedRevision,
          requestDigest,
        })
        if (!permitOk) {
          return fail('RELEASE_TICKET_INVALID', '缺少有效的宿主提交凭据，已拒绝直写发布候选仓库。')
        }
      }

      const metaSize = measureSerializedJsonUtf8Bytes(ev)
      if (!metaSize.ok || metaSize.bytes > RELEASE_LIMITS.maxMetadataBytes) {
        return fail('RELEASE_SIZE_LIMIT_EXCEEDED', '审核元数据体积超过上限（16 KiB）。')
      }

      try {
        const db = await getDb()
        let outcome: ReleaseOperationResult<ReleaseMutationCommit> = fail('RELEASE_STORAGE_ABORTED', '事务未完成。')
        let abortedByDomain = false

        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(
            [STORE_RELEASE_HEADS, STORE_RELEASE_VERSIONS, STORE_RELEASE_RECEIPTS, STORE_RELEASE_TRANSITIONS],
            'readwrite',
          )
          const heads = tx.objectStore(STORE_RELEASE_HEADS)
          const versions = tx.objectStore(STORE_RELEASE_VERSIONS)
          const receipts = tx.objectStore(STORE_RELEASE_RECEIPTS)
          const transitions = tx.objectStore(STORE_RELEASE_TRANSITIONS)
          const abortTx = (domainReason = false) => {
            if (domainReason) abortedByDomain = true
            try {
              tx.abort()
            } catch {
              // Ignore already aborted
            }
          }

          const receiptReq = receipts.get([input.scope.scopeKey, input.operationId])
          receiptReq.onsuccess = () => {
            if (receiptReq.result !== undefined) {
              const decRec = decodeReleaseReceipt(receiptReq.result)
              if (!decRec.ok) {
                outcome = fail('RELEASE_STORAGE_ABORTED', '已有幂等回执记录异常。')
                abortTx(true)
                return
              }
              const rec = decRec.value
              if (rec.requestDigest !== requestDigest) {
                outcome = fail(
                  'RELEASE_IDEMPOTENCY_CONFLICT',
                  '相同的 operationId 已用于不同的候选内容请求，已拒绝覆盖。',
                  { operationId: input.operationId },
                )
                abortTx(true)
                return
              }
              const headGet = heads.get([input.scope.scopeKey, rec.releaseId])
              headGet.onsuccess = () => {
                const decH = decodeReleaseHead(headGet.result)
                const verGet = versions.get([input.scope.scopeKey, rec.releaseId, rec.candidateVersion])
                verGet.onsuccess = () => {
                  const decV = decodeReleaseVersionRecord(verGet.result)
                  if (decH.ok && decV.ok) {
                    outcome = {
                      ok: true,
                      data: {
                        status: 'committed',
                        head: decH.value,
                        version: decV.value,
                        receipt: rec,
                        idempotentReplay: true,
                      },
                    }
                  } else {
                    outcome = fail('RELEASE_STORAGE_ABORTED', '幂等回执关联的候选记录已损坏。')
                    abortTx(true)
                  }
                }
              }
              return
            }

            const headReq = heads.get([input.scope.scopeKey, input.releaseId])
            headReq.onsuccess = () => {
              let existingHead: ReleaseHead | null = null
              if (headReq.result !== undefined) {
                const decH = decodeReleaseHead(headReq.result)
                if (!decH.ok) {
                  outcome = fail('RELEASE_STORAGE_ABORTED', '既有候选头记录损坏，已保护不覆盖。')
                  abortTx(true)
                  return
                }
                existingHead = decH.value
                if (existingHead.state === 'revoked') {
                  outcome = fail(
                    'RELEASE_ALREADY_REVOKED',
                    '已撤销的发布候选不可恢复或原位改写，请新建独立发布候选。',
                    { currentHead: existingHead },
                  )
                  abortTx(true)
                  return
                }
                if (existingHead.designId !== input.designId) {
                  outcome = fail('RELEASE_CONFLICT', '发布候选关联的源设计 ID 不一致，拒绝覆盖。', {
                    currentHead: existingHead,
                  })
                  abortTx(true)
                  return
                }
                if (existingHead.revision !== expectedRevision) {
                  outcome = fail(
                    'RELEASE_CONFLICT',
                    '发布候选已被其他标签页更新，请刷新后重试。',
                    { currentHead: existingHead },
                  )
                  abortTx(true)
                  return
                }
                if (intent !== 'append_rc') {
                  outcome = fail('RELEASE_CONFLICT', '候选已存在，需使用 append_rc 追加版本。', {
                    currentHead: existingHead,
                  })
                  abortTx(true)
                  return
                }
                if (existingHead.headCandidateVersion >= limits.maxVersionsPerCandidate) {
                  outcome = fail(
                    'RELEASE_LIMIT_EXCEEDED',
                    `单个候选版本数已达上限（${limits.maxVersionsPerCandidate}）。`,
                  )
                  abortTx(true)
                  return
                }
              } else if (expectedRevision !== 0 || intent !== 'create_rc') {
                outcome = fail('RELEASE_NOT_FOUND', '预期的发布候选不存在。')
                abortTx(true)
                return
              }

              const continueWrite = () => {
                const timestamp = now()
                const nextVersion = existingHead ? existingHead.headCandidateVersion + 1 : 1
                const nextRevision = existingHead ? existingHead.revision + 1 : 1
                const candidateDigest = computeReleaseCandidateDigest({
                  schemaVersion: RELEASE_SCHEMA_VERSION,
                  kind: RELEASE_KIND,
                  releaseId: input.releaseId,
                  candidateVersion: nextVersion,
                  designId: input.designId,
                  designVersion: input.designVersion,
                  designRevision: input.designRevision,
                  designContentDigest: input.designContentDigest,
                  frozenPlanDigest: input.frozenPlanDigest,
                  policyVersion: input.policyVersion,
                  policyDigest: input.policyDigest,
                  catalogSignature: input.catalogSignature,
                  rulesVersion: input.rulesVersion,
                  graphContentId: input.graphContentId,
                  evidenceDigest: ev.evidenceDigest,
                  executionAllowed: false,
                })

                const versionRecord: ReleaseVersionRecord = {
                  schemaVersion: RELEASE_SCHEMA_VERSION,
                  kind: RELEASE_KIND,
                  scopeKey: input.scope.scopeKey,
                  releaseId: input.releaseId,
                  candidateVersion: nextVersion,
                  revision: nextRevision,
                  parentCandidateVersion: existingHead ? existingHead.headCandidateVersion : null,
                  title,
                  designId: input.designId,
                  designVersion: input.designVersion,
                  designRevision: input.designRevision,
                  designContentDigest: input.designContentDigest,
                  frozenPlanDigest: input.frozenPlanDigest,
                  policyVersion: input.policyVersion,
                  policyDigest: input.policyDigest,
                  catalogSignature: input.catalogSignature,
                  rulesVersion: input.rulesVersion,
                  graphContentId: input.graphContentId,
                  candidateDigest,
                  state: 'qualified',
                  executionAllowed: false,
                  createdAt: timestamp,
                  evidenceSummary: ev,
                }

                const headRecord: ReleaseHead = {
                  schemaVersion: RELEASE_SCHEMA_VERSION,
                  kind: RELEASE_KIND,
                  scopeKey: input.scope.scopeKey,
                  releaseId: input.releaseId,
                  title,
                  designId: input.designId,
                  headCandidateVersion: nextVersion,
                  revision: nextRevision,
                  state: 'qualified',
                  executionAllowed: false,
                  designVersion: input.designVersion,
                  designRevision: input.designRevision,
                  designContentDigest: input.designContentDigest,
                  frozenPlanDigest: input.frozenPlanDigest,
                  policyVersion: input.policyVersion,
                  policyDigest: input.policyDigest,
                  catalogSignature: input.catalogSignature,
                  rulesVersion: input.rulesVersion,
                  graphContentId: input.graphContentId,
                  latestCandidateDigest: candidateDigest,
                  evidenceLevel: 'synthetic_sandbox_only',
                  createdAt: existingHead ? existingHead.createdAt : timestamp,
                  updatedAt: timestamp,
                }

                const receiptRecord: ReleaseReceipt = {
                  schemaVersion: RELEASE_SCHEMA_VERSION,
                  scopeKey: input.scope.scopeKey,
                  operationId: input.operationId,
                  intent,
                  releaseId: input.releaseId,
                  candidateVersion: nextVersion,
                  revision: nextRevision,
                  requestDigest,
                  resultState: 'qualified',
                  createdAt: timestamp,
                }

                const transitionRecord: ReleaseTransitionEvent = {
                  schemaVersion: RELEASE_SCHEMA_VERSION,
                  scopeKey: input.scope.scopeKey,
                  releaseId: input.releaseId,
                  transitionSeq: nextRevision,
                  candidateVersion: nextVersion,
                  fromState: existingHead ? existingHead.state : 'none',
                  toState: 'qualified',
                  operationId: input.operationId,
                  createdAt: timestamp,
                }

                const verAdd = versions.add(versionRecord)
                verAdd.onsuccess = () => {
                  options.faultHooks?.afterVersionAdd?.({
                    op: 'create',
                    releaseId: input.releaseId,
                    version: nextVersion,
                    abort: abortTx,
                  })
                  const headPut = heads.put(headRecord)
                  headPut.onsuccess = () => {
                    options.faultHooks?.afterHeadPut?.({
                      op: 'create',
                      releaseId: input.releaseId,
                      version: nextVersion,
                      abort: abortTx,
                    })
                    const trAdd = transitions.add(transitionRecord)
                    trAdd.onsuccess = () => {
                      const recAdd = receipts.add(receiptRecord)
                      recAdd.onsuccess = () => {
                        options.faultHooks?.afterReceiptPut?.({
                          op: 'create',
                          releaseId: input.releaseId,
                          operationId: input.operationId,
                          abort: abortTx,
                        })
                        outcome = {
                          ok: true,
                          data: {
                            status: 'committed',
                            head: headRecord,
                            version: versionRecord,
                            receipt: receiptRecord,
                            idempotentReplay: false,
                          },
                        }
                      }
                    }
                  }
                }
              }

              if (!existingHead) {
                const countRange = IDBKeyRange.bound([input.scope.scopeKey, ''], [input.scope.scopeKey, '\uffff'])
                const countReq = heads.count(countRange)
                countReq.onsuccess = () => {
                  if (countReq.result >= limits.maxCandidatesPerScope) {
                    outcome = fail(
                      'RELEASE_LIMIT_EXCEEDED',
                      `当前账号发布候选数量已达上限（${limits.maxCandidatesPerScope}）。`,
                    )
                    abortTx(true)
                    return
                  }
                  continueWrite()
                }
              } else {
                continueWrite()
              }
            }
          }

          tx.oncomplete = () => resolve()
          tx.onabort = () => {
            if (abortedByDomain) resolve()
            else reject(tx.error instanceof Error ? tx.error : new Error('AbortError'))
          }
          tx.onerror = () => reject(tx.error instanceof Error ? tx.error : new Error('tx error'))
        })

        if (outcome.ok && !outcome.data.idempotentReplay) {
          publishReleaseInvalidation()
        }
        return outcome
      } catch (err) {
        const mapped = options.faultHooks?.mapError ? options.faultHooks.mapError(err, 'create') : err
        const classified = classifyIdbError(mapped)
        return fail(classified.code, classified.message)
      }
    },

    async revoke(input: RevokeReleaseCandidateInput): Promise<ReleaseOperationResult<ReleaseMutationCommit>> {
      if (!isScopeUsable(input.scope, options.validateScopeStillActive)) {
        return fail('RELEASE_SCOPE_INVALID', '当前账号作用域无效，无法撤销发布候选。')
      }
      if (!isValidReleaseId(input.releaseId) || !isValidReleaseOperationId(input.operationId)) {
        return fail('RELEASE_VALIDATION_FAILED', '撤销参数 ID 格式非法。')
      }
      if (input.note !== undefined && input.note.trim().length > 0) {
        const noteCheck = validateDesignTextField(input.note, '撤销备注', 240, { allowEmpty: true })
        if (!noteCheck.ok) {
          return fail('RELEASE_VALIDATION_FAILED', noteCheck.message)
        }
      }
      const note = sanitizeReleaseDisplayText(input.note ?? '', 240)
      const requestDigest = computeReleaseRequestDigest({
        intent: 'revoke_rc',
        releaseId: input.releaseId,
        expectedRevision: input.expectedRevision,
        reason: input.reason,
        note,
      })

      if (requireCommitPermit) {
        const permitOk = consumeTrustedReleaseCommitPermit(input.commitPermit, {
          scopeKey: input.scope.scopeKey,
          releaseId: input.releaseId,
          operationId: input.operationId,
          intent: 'revoke_rc',
          expectedRevision: input.expectedRevision,
          requestDigest,
        })
        if (!permitOk) {
          return fail('RELEASE_TICKET_INVALID', '缺少有效的宿主撤销凭据，已拒绝直写发布候选仓库。')
        }
      }

      try {
        const db = await getDb()
        let outcome: ReleaseOperationResult<ReleaseMutationCommit> = fail('RELEASE_STORAGE_ABORTED', '事务未完成。')
        let abortedByDomain = false

        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(
            [STORE_RELEASE_HEADS, STORE_RELEASE_RECEIPTS, STORE_RELEASE_TRANSITIONS],
            'readwrite',
          )
          const heads = tx.objectStore(STORE_RELEASE_HEADS)
          const receipts = tx.objectStore(STORE_RELEASE_RECEIPTS)
          const transitions = tx.objectStore(STORE_RELEASE_TRANSITIONS)
          const abortTx = (domainReason = false) => {
            if (domainReason) abortedByDomain = true
            try {
              tx.abort()
            } catch {
              // Ignore already aborted
            }
          }

          const receiptReq = receipts.get([input.scope.scopeKey, input.operationId])
          receiptReq.onsuccess = () => {
            if (receiptReq.result !== undefined) {
              const decRec = decodeReleaseReceipt(receiptReq.result)
              if (!decRec.ok || decRec.value.requestDigest !== requestDigest) {
                outcome = fail('RELEASE_IDEMPOTENCY_CONFLICT', '相同的撤销操作 ID 已用于不同请求。')
                abortTx(true)
                return
              }
              const hReq = heads.get([input.scope.scopeKey, input.releaseId])
              hReq.onsuccess = () => {
                const decH = decodeReleaseHead(hReq.result)
                if (decH.ok) {
                  outcome = {
                    ok: true,
                    data: {
                      status: 'committed',
                      head: decH.value,
                      receipt: decRec.value,
                      idempotentReplay: true,
                    },
                  }
                } else {
                  outcome = fail('RELEASE_STORAGE_ABORTED', '撤销回执关联记录异常。')
                  abortTx(true)
                }
              }
              return
            }

            const headReq = heads.get([input.scope.scopeKey, input.releaseId])
            headReq.onsuccess = () => {
              if (headReq.result === undefined) {
                outcome = fail('RELEASE_NOT_FOUND', '要撤销的发布候选不存在。')
                abortTx(true)
                return
              }
              const decH = decodeReleaseHead(headReq.result)
              if (!decH.ok) {
                outcome = fail('RELEASE_STORAGE_ABORTED', '发布候选头记录异常，无法执行撤销。')
                abortTx(true)
                return
              }
              const current = decH.value
              if (current.state === 'revoked') {
                outcome = fail('RELEASE_ALREADY_REVOKED', '该发布候选已被撤销。', { currentHead: current })
                abortTx(true)
                return
              }
              if (current.revision !== input.expectedRevision) {
                outcome = fail('RELEASE_CONFLICT', '候选状态已变更，请刷新后重试撤销。', { currentHead: current })
                abortTx(true)
                return
              }
              const timestamp = now()
              const nextRevision = current.revision + 1
              const updatedHead: ReleaseHead = {
                ...current,
                revision: nextRevision,
                state: 'revoked',
                updatedAt: timestamp,
                revokedAt: timestamp,
                revocationReason: input.reason,
                ...(note ? { revokedNote: note } : {}),
              }
              const receiptRecord: ReleaseReceipt = {
                schemaVersion: RELEASE_SCHEMA_VERSION,
                scopeKey: input.scope.scopeKey,
                operationId: input.operationId,
                intent: 'revoke_rc',
                releaseId: input.releaseId,
                candidateVersion: current.headCandidateVersion,
                revision: nextRevision,
                requestDigest,
                resultState: 'revoked',
                createdAt: timestamp,
              }
              const transitionRecord: ReleaseTransitionEvent = {
                schemaVersion: RELEASE_SCHEMA_VERSION,
                scopeKey: input.scope.scopeKey,
                releaseId: input.releaseId,
                transitionSeq: nextRevision,
                candidateVersion: current.headCandidateVersion,
                fromState: current.state,
                toState: 'revoked',
                reason: input.reason,
                ...(note ? { note } : {}),
                operationId: input.operationId,
                createdAt: timestamp,
              }
              const hPut = heads.put(updatedHead)
              hPut.onsuccess = () => {
                const trAdd = transitions.add(transitionRecord)
                trAdd.onsuccess = () => {
                  const recAdd = receipts.add(receiptRecord)
                  recAdd.onsuccess = () => {
                    outcome = {
                      ok: true,
                      data: {
                        status: 'committed',
                        head: updatedHead,
                        receipt: receiptRecord,
                        idempotentReplay: false,
                      },
                    }
                  }
                }
              }
            }
          }

          tx.oncomplete = () => resolve()
          tx.onabort = () => {
            if (abortedByDomain) resolve()
            else reject(tx.error instanceof Error ? tx.error : new Error('AbortError'))
          }
          tx.onerror = () => reject(tx.error instanceof Error ? tx.error : new Error('tx error'))
        })

        if (outcome.ok && !outcome.data.idempotentReplay) {
          publishReleaseInvalidation()
        }
        return outcome
      } catch (err) {
        const mapped = options.faultHooks?.mapError ? options.faultHooks.mapError(err, 'revoke') : err
        const classified = classifyIdbError(mapped)
        return fail(classified.code, classified.message)
      }
    },

    async resolveReceipt(
      scope,
      operationId,
    ): Promise<ReleaseOperationResult<ReleaseReceipt | null>> {
      if (!isScopeUsable(scope, options.validateScopeStillActive)) {
        return fail('RELEASE_SCOPE_INVALID', '当前账号作用域无效。')
      }
      if (!isValidReleaseOperationId(operationId)) {
        return fail('RELEASE_VALIDATION_FAILED', '操作 ID 格式非法。')
      }
      try {
        const db = await getDb()
        const found = await new Promise<ReleaseReceipt | null>((resolve, reject) => {
          const tx = db.transaction([STORE_RELEASE_RECEIPTS], 'readonly')
          const req = tx.objectStore(STORE_RELEASE_RECEIPTS).get([scope.scopeKey, operationId])
          req.onsuccess = () => {
            if (req.result === undefined) {
              resolve(null)
              return
            }
            const dec = decodeReleaseReceipt(req.result)
            resolve(dec.ok ? dec.value : null)
          }
          req.onerror = () => reject(req.error instanceof Error ? req.error : new Error('get error'))
        })
        return { ok: true, data: found }
      } catch (err) {
        const classified = classifyIdbError(err)
        return fail(classified.code, classified.message)
      }
    },

    close(): void {
      closed = true
      if (dbPromise) {
        void dbPromise.then(db => db.close()).catch(() => undefined)
        dbPromise = null
      }
    },
  }
}
