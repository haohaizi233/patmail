// Dedicated Phase 14.9 IndexedDB adapter (`patmail-ocean-releases`, schema v1).
// Atomic readwrite transactions spanning `heads`, `versions`, `receipts`, and `transitions`.
// ZERO external awaits inside IDB transactions; mutations resolve strictly on `tx.oncomplete`.

import {
  computeReleaseCandidateDigest,
  computeReleaseRequestDigest,
  decodeReleaseHead,
  decodeReleaseReceipt,
  decodeReleaseTransitionEvent,
  decodeReleaseVersionRecord,
  measureSerializedJsonUtf8Bytes,
  sanitizeReleaseDisplayText,
} from './codec'
import {
  RELEASE_KIND,
  RELEASE_LIMITS,
  RELEASE_SCHEMA_VERSION,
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

export function createIndexedDbReleaseRepository(
  options: CreateIndexedDbReleaseRepositoryOptions = {},
): ReleaseRepository {
  const dbName = options.dbName ?? RELEASE_DB_NAME
  const now = options.now ?? (() => new Date().toISOString())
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
      try {
        const db = await getDb()
        const items: ReleaseHeadListItem[] = []
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction([STORE_RELEASE_HEADS], 'readonly')
          const store = tx.objectStore(STORE_RELEASE_HEADS)
          const range = IDBKeyRange.bound([scope.scopeKey, ''], [scope.scopeKey, '\uffff'])
          const req = store.openCursor(range)
          req.onsuccess = () => {
            const cursor = req.result
            if (!cursor) {
              resolve()
              return
            }
            const decoded = decodeReleaseHead(cursor.value)
            if (decoded.ok) {
              const h = decoded.value
              const matchDesign = !listOptions?.designId || h.designId === listOptions.designId
              const matchState = !listOptions?.state || listOptions.state === 'all' || h.state === listOptions.state
              if (matchDesign && matchState) {
                items.push({ releaseId: h.releaseId, head: h, health: decoded.health })
              }
            } else {
              const rawRec = cursor.value as { releaseId?: unknown }
              const rid = typeof rawRec?.releaseId === 'string' ? rawRec.releaseId : 'unknown'
              if (!listOptions?.designId && (!listOptions?.state || listOptions.state === 'all')) {
                items.push({ releaseId: rid, head: null, health: decoded.health })
              }
            }
            cursor.continue()
          }
          req.onerror = () => reject(req.error instanceof Error ? req.error : new Error('cursor error'))
          tx.onerror = () => reject(tx.error instanceof Error ? tx.error : new Error('tx error'))
        })
        items.sort((a, b) => {
          const ua = a.head?.updatedAt ?? ''
          const ub = b.head?.updatedAt ?? ''
          if (ua !== ub) return ub.localeCompare(ua)
          return b.releaseId.localeCompare(a.releaseId)
        })
        const total = items.length
        const start = (page - 1) * pageSize
        const slice = items.slice(start, start + pageSize)
        return {
          ok: true,
          data: {
            items: slice,
            total,
            page,
            pageSize,
            hasMore: start + pageSize < total,
          },
        }
      } catch (err) {
        const mapped = options.faultHooks?.mapError ? options.faultHooks.mapError(err, 'list') : err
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
                  if (!decVer.ok) versionHealth = decVer.health
                  else version = decVer.value
                }
              }
            }
            const trRange = IDBKeyRange.bound([scope.scopeKey, releaseId, 0], [scope.scopeKey, releaseId, Number.MAX_SAFE_INTEGER])
            const trReq = tx.objectStore(STORE_RELEASE_TRANSITIONS).openCursor(trRange)
            trReq.onsuccess = () => {
              const cursor = trReq.result
              if (!cursor) return
              const decTr = decodeReleaseTransitionEvent(cursor.value)
              if (decTr.ok) transitions.push(decTr.value)
              cursor.continue()
            }
          }
          tx.oncomplete = () => {
            const health: ReleaseRecordHealth = headHealth.status !== 'ok' ? headHealth : versionHealth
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
          const range = IDBKeyRange.bound([scope.scopeKey, releaseId, 0], [scope.scopeKey, releaseId, Number.MAX_SAFE_INTEGER])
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
      if (!input.assessment || !input.assessment.canConfirm || input.assessment.status !== 'eligible_for_confirmation') {
        return fail('RELEASE_VALIDATION_FAILED', '资格审核未通过，禁止登记发布候选。')
      }
      const evCheck = validatePersistedEvidenceSummary(input.evidenceSummary)
      if (!evCheck.ok) {
        return fail('RELEASE_EVIDENCE_INVALID', evCheck.reason)
      }
      const title = sanitizeReleaseDisplayText(input.title, 120) || input.releaseId
      const requestDigest = computeReleaseRequestDigest({
        intent: 'create_rc',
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
        evidenceDigest: evCheck.summary.evidenceDigest,
      })

      const metaSize = measureSerializedJsonUtf8Bytes(evCheck.summary)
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
                    abortTx()
                  }
                }
              }
              return
            }

            // Fresh write: check head and limits
            const headReq = heads.get([input.scope.scopeKey, input.releaseId])
            headReq.onsuccess = () => {
              let existingHead: ReleaseHead | null = null
              if (headReq.result !== undefined) {
                const decH = decodeReleaseHead(headReq.result)
                if (!decH.ok) {
                  outcome = fail('RELEASE_STORAGE_ABORTED', '既有候选头记录损坏，已保护不覆盖。')
                  abortTx()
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
                if (
                  input.expectedRevision !== undefined &&
                  existingHead.revision !== input.expectedRevision
                ) {
                  outcome = fail(
                    'RELEASE_CONFLICT',
                    '发布候选已被其他标签页更新，请刷新后重试。',
                    { currentHead: existingHead },
                  )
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
              } else if (input.expectedRevision !== undefined && input.expectedRevision !== 0) {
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
                  evidenceDigest: evCheck.summary.evidenceDigest,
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
                  evidenceSummary: evCheck.summary,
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
                  intent: 'create_rc',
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
      const note = sanitizeReleaseDisplayText(input.note ?? '', 240)
      const requestDigest = computeReleaseRequestDigest({
        intent: 'revoke_rc',
        releaseId: input.releaseId,
        expectedRevision: input.expectedRevision,
        reason: input.reason,
        note,
      })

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
                  abortTx()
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
