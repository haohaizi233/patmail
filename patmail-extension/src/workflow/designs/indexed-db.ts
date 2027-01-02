// Dedicated Phase 14.7 IndexedDB adapter (`patmail-ocean-designs`).
// Atomic readwrite transactions spanning `heads`, `versions`, and `receipts`.
// NEVER awaits non-IDB promises inside a transaction. Resolves mutations strictly on `tx.oncomplete`.

import {
  computeDesignRequestDigest,
  decodeDesignHead,
  decodeDesignReceipt,
  decodeDesignVersion,
  measureSerializedJsonUtf8Bytes,
} from './codec'
import {
  DESIGN_ID_PREFIX,
  DESIGN_KIND,
  DESIGN_LIMITS,
  DESIGN_OP_ID_PREFIX,
  DESIGN_SCHEMA_VERSION,
  type DesignErrorCode,
  type DesignHead,
  type DesignOperationResult,
  type DesignReceipt,
  type DesignRecordHealth,
  type DesignVersion,
} from './contracts'
import { diffDesignVersions, type DesignDiffResult } from './diff'
import type {
  ArchiveDesignInput,
  AppendDesignVersionInput,
  CreateDesignInput,
  DesignHeadListItem,
  DesignIdbFaultHooks,
  DesignListPage,
  DesignLoadedRecord,
  DesignMutationCommit,
  DesignRepository,
  DesignVersionListPage,
  DesignVersionSummary,
  RestoreDesignVersionInput,
} from './repository'
import type { TrustedDesignScope } from './scope'
import {
  evaluateStoredVersionCompatibility,
  sanitizeAndValidateDesignSource,
  sanitizeAndValidateVerificationBasis,
  validateDesignContent,
} from './validation'

export const DESIGN_DB_NAME = 'patmail-ocean-designs'
export const DESIGN_DB_VERSION = 2
export const STORE_HEADS = 'heads'
export const STORE_VERSIONS = 'versions'
export const STORE_VERSION_SUMMARIES = 'version_summaries'
export const STORE_RECEIPTS = 'receipts'
export const INDEX_HEADS_BY_SCOPE_UPDATED = 'by_scope_updated'
export const INDEX_HEADS_BY_SCOPE_LIFECYCLE_UPDATED = 'by_scope_lifecycle_updated'

const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 100
const MAX_VERSION_RECORD_BYTES = DESIGN_LIMITS.maxContentBytes + DESIGN_LIMITS.maxEnvelopeBytes

interface DesignVersionSummaryRecord extends DesignVersionSummary {
  schemaVersion: number
  scopeKey: string
  designId: string
}

export interface CreateIndexedDbDesignRepositoryOptions {
  factory?: IDBFactory
  dbName?: string
  now?: () => string
  faultHooks?: DesignIdbFaultHooks
  validateScopeStillActive?: (scope: TrustedDesignScope) => boolean
}

function fail<T>(
  code: DesignErrorCode,
  message: string,
  extra?: { currentHead?: DesignHead; operationId?: string },
): DesignOperationResult<T> {
  return {
    ok: false,
    code,
    message,
    ...(extra?.currentHead ? { currentHead: extra.currentHead } : {}),
    ...(extra?.operationId ? { operationId: extra.operationId } : {}),
  }
}

function classifyIdbError(error: unknown): { code: DesignErrorCode; message: string } {
  const errName =
    error && typeof error === 'object' && 'name' in error ? String(error.name) : ''
  const errMsg =
    error && typeof error === 'object' && 'message' in error ? String(error.message) : ''
  if (errName === 'QuotaExceededError' || /quota/i.test(errMsg)) {
    return {
      code: 'DESIGN_STORAGE_QUOTA',
      message: '本地设计库存储空间已满，本次修改未写入（当前编辑仍保留在内存中）。',
    }
  }
  if (errName === 'AbortError') {
    return {
      code: 'DESIGN_STORAGE_ABORTED',
      message: '本地保存事务被中止，三张表已全部回滚，未产生部分写入。',
    }
  }
  if (errName === 'InvalidStateError' || /closing|closed/i.test(errMsg)) {
    return {
      code: 'DESIGN_STORAGE_UNAVAILABLE',
      message: '本地设计库连接已关闭，请刷新页面后先核对历史记录再重试。',
    }
  }
  return {
    code: 'DESIGN_STORAGE_ABORTED',
    message: errMsg ? `本地设计库操作失败：${errMsg}` : '本地设计库操作失败，当前修改仍保留在内存中。',
  }
}

function assertEnvelopeBytes(obj: unknown): DesignOperationResult<true> {
  const size = measureSerializedJsonUtf8Bytes(obj)
  if (!size.ok) return fail('DESIGN_VALIDATION_FAILED', size.reason)
  if (size.bytes > DESIGN_LIMITS.maxEnvelopeBytes) {
    return fail(
      'DESIGN_SIZE_LIMIT_EXCEEDED',
      `设计元数据体积（${size.bytes} bytes）超过上限（${DESIGN_LIMITS.maxEnvelopeBytes} bytes）。`,
    )
  }
  return { ok: true, data: true }
}

function isValidScope(
  scope: TrustedDesignScope | null | undefined,
  validateActive?: (scope: TrustedDesignScope) => boolean,
): scope is TrustedDesignScope {
  if (!scope || !scope.scopeKey || !scope.operatorId || !scope.origin) return false
  if (validateActive && !validateActive(scope)) return false
  return true
}

function normalizePage(options?: { page?: number; pageSize?: number }): { page: number; pageSize: number } {
  const page = Number.isSafeInteger(options?.page) && (options?.page ?? 0) >= 1 ? (options?.page as number) : 1
  const rawSize = options?.pageSize ?? DEFAULT_PAGE_SIZE
  const pageSize =
    Number.isSafeInteger(rawSize) && rawSize >= 1 ? Math.min(MAX_PAGE_SIZE, rawSize) : DEFAULT_PAGE_SIZE
  return { page, pageSize }
}

function assertVersionRecordBytes(record: DesignVersion): DesignOperationResult<true> {
  const size = measureSerializedJsonUtf8Bytes(record)
  if (!size.ok) return fail('DESIGN_VALIDATION_FAILED', size.reason)
  if (size.bytes > MAX_VERSION_RECORD_BYTES) {
    return fail(
      'DESIGN_SIZE_LIMIT_EXCEEDED',
      `设计版本记录体积（${size.bytes} bytes）超过上限（${MAX_VERSION_RECORD_BYTES} bytes）。`,
    )
  }
  return { ok: true, data: true }
}

function makeSummaryRecordFromRaw(raw: unknown): DesignVersionSummaryRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const scopeKey = typeof r.scopeKey === 'string' ? r.scopeKey : ''
  const designId = typeof r.designId === 'string' ? r.designId : ''
  const version = Number(r.version)
  if (!scopeKey || !designId || !Number.isSafeInteger(version) || version < 1) return null
  const decoded = decodeDesignVersion(raw)
  if (decoded.ok) {
    return {
      schemaVersion: DESIGN_SCHEMA_VERSION,
      scopeKey: decoded.value.scopeKey,
      designId: decoded.value.designId,
      version: decoded.value.version,
      parentVersion: decoded.value.parentVersion,
      ...(decoded.value.restoredFromVersion !== undefined
        ? { restoredFromVersion: decoded.value.restoredFromVersion }
        : {}),
      intent: decoded.value.intent,
      createdAt: decoded.value.createdAt,
      contentDigest: decoded.value.contentDigest,
      title: decoded.value.content.title,
      stepCount: decoded.value.content.steps.length,
      health: { status: 'ok' },
    }
  }
  return {
    schemaVersion: DESIGN_SCHEMA_VERSION,
    scopeKey,
    designId,
    version,
    parentVersion: null,
    intent: 'edit',
    createdAt: '',
    contentDigest: '',
    title: '（记录异常，仅保护展示）',
    stepCount: 0,
    health: decoded.health,
  }
}

function makeSummaryRecordFromVersion(version: DesignVersion): DesignVersionSummaryRecord {
  return {
    schemaVersion: DESIGN_SCHEMA_VERSION,
    scopeKey: version.scopeKey,
    designId: version.designId,
    version: version.version,
    parentVersion: version.parentVersion,
    ...(version.restoredFromVersion !== undefined ? { restoredFromVersion: version.restoredFromVersion } : {}),
    intent: version.intent,
    createdAt: version.createdAt,
    contentDigest: version.contentDigest,
    title: version.content.title,
    stepCount: version.content.steps.length,
    health: { status: 'ok' },
  }
}

function toPublicVersionSummary(rec: DesignVersionSummaryRecord): DesignVersionSummary {
  return {
    version: rec.version,
    parentVersion: rec.parentVersion,
    ...(rec.restoredFromVersion !== undefined ? { restoredFromVersion: rec.restoredFromVersion } : {}),
    intent: rec.intent,
    createdAt: rec.createdAt,
    contentDigest: rec.contentDigest,
    title: rec.title,
    stepCount: rec.stepCount,
    health: rec.health,
  }
}

function ensureSchema(db: IDBDatabase, upgradeTx: IDBTransaction | null, oldVersion: number): void {
  if (!db.objectStoreNames.contains(STORE_HEADS)) {
    const heads = db.createObjectStore(STORE_HEADS, { keyPath: ['scopeKey', 'designId'] })
    heads.createIndex(INDEX_HEADS_BY_SCOPE_UPDATED, ['scopeKey', 'updatedAt', 'designId'], { unique: false })
    heads.createIndex(
      INDEX_HEADS_BY_SCOPE_LIFECYCLE_UPDATED,
      ['scopeKey', 'lifecycle', 'updatedAt', 'designId'],
      { unique: false },
    )
  }
  if (!db.objectStoreNames.contains(STORE_VERSIONS)) {
    db.createObjectStore(STORE_VERSIONS, { keyPath: ['scopeKey', 'designId', 'version'] })
  }
  if (!db.objectStoreNames.contains(STORE_VERSION_SUMMARIES)) {
    const summaries = db.createObjectStore(STORE_VERSION_SUMMARIES, { keyPath: ['scopeKey', 'designId', 'version'] })
    // Backfill summaries from existing v1 versions without altering or deleting any version/head record
    if (oldVersion >= 1 && upgradeTx && db.objectStoreNames.contains(STORE_VERSIONS)) {
      const versions = upgradeTx.objectStore(STORE_VERSIONS)
      const cursorReq = versions.openCursor()
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (!cursor) return
        const summary = makeSummaryRecordFromRaw(cursor.value)
        if (summary) {
          summaries.put(summary)
        }
        cursor.continue()
      }
    }
  }
  if (!db.objectStoreNames.contains(STORE_RECEIPTS)) {
    db.createObjectStore(STORE_RECEIPTS, { keyPath: ['scopeKey', 'operationId'] })
  }
}

function healthReason(health: DesignRecordHealth): string {
  return health.status === 'ok' ? '' : health.reason
}

function makeHeadFromVersion(
  version: DesignVersion,
  revision: number,
  lifecycle: DesignHead['lifecycle'],
  createdAt: string,
  updatedAt: string,
  compatibilityStatus: DesignHead['compatibilityStatus'],
): DesignHead {
  const capIds = [...new Set(version.content.steps.map(s => s.capabilityId))]
  return {
    kind: DESIGN_KIND,
    schemaVersion: DESIGN_SCHEMA_VERSION,
    scopeKey: version.scopeKey,
    designId: version.designId,
    headVersion: version.version,
    revision,
    lifecycle,
    title: version.content.title,
    ...(version.content.description ? { description: version.content.description } : {}),
    stepCount: version.content.steps.length,
    inputCount: version.content.inputs.length,
    capabilityIds: capIds,
    contentDigest: version.contentDigest,
    compatibilityStatus,
    createdAt,
    updatedAt,
  }
}

interface InternalTxOutcome {
  result: DesignOperationResult<DesignMutationCommit>
  abort?: boolean
}

export function createIndexedDbDesignRepository(
  options: CreateIndexedDbDesignRepositoryOptions = {},
): DesignRepository {
  const dbName = options.dbName ?? DESIGN_DB_NAME
  const now = options.now ?? (() => new Date().toISOString())
  const faultHooks = options.faultHooks
  const validateScopeStillActive = options.validateScopeStillActive

  let dbPromise: Promise<IDBDatabase> | null = null
  let activeDb: IDBDatabase | null = null
  let closed = false

  function getFactory(): IDBFactory | null {
    if (options.factory) return options.factory
    if (typeof globalThis.indexedDB !== 'undefined') return globalThis.indexedDB
    return null
  }

  function resetConnection(): void {
    dbPromise = null
    if (activeDb) {
      try {
        activeDb.close()
      } catch {
        // Ignore close errors
      }
      activeDb = null
    }
  }

  async function openDb(): Promise<DesignOperationResult<IDBDatabase>> {
    if (closed) return fail('DESIGN_STORAGE_UNAVAILABLE', '本地设计库连接已关闭。')
    const factory = getFactory()
    if (!factory) return fail('DESIGN_STORAGE_UNAVAILABLE', '当前环境不支持 IndexedDB，无法读写个人设计库。')
    if (activeDb) return { ok: true, data: activeDb }
    if (!dbPromise) {
      dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        let settled = false
        let req: IDBOpenDBRequest
        try {
          req = factory.open(dbName, DESIGN_DB_VERSION)
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)))
          return
        }
        req.onupgradeneeded = ev => {
          ensureSchema(req.result, req.transaction, ev.oldVersion)
        }
        req.onblocked = () => {
          faultHooks?.onOpen?.('blocked')
          if (!settled) {
            settled = true
            reject(Object.assign(new Error('数据库升级被其他标签页阻塞，请关闭多余标签页后重试。'), { name: 'BlockedError' }))
          }
        }
        req.onerror = () => {
          faultHooks?.onOpen?.('error')
          if (!settled) {
            settled = true
            reject(req.error ?? new Error('打开本地设计库失败。'))
          }
        }
        req.onsuccess = () => {
          const db = req.result
          db.onversionchange = () => {
            faultHooks?.onOpen?.('versionchange')
            resetConnection()
          }
          db.onclose = () => {
            if (activeDb === db) {
              activeDb = null
              dbPromise = null
            }
          }
          if (!settled) {
            settled = true
            activeDb = db
            resolve(db)
          } else {
            db.close()
          }
        }
      })
    }
    try {
      const db = await dbPromise
      return { ok: true, data: db }
    } catch (err) {
      dbPromise = null
      const name = err && typeof err === 'object' && 'name' in err ? String(err.name) : ''
      if (name === 'BlockedError') {
        return fail('DESIGN_STORAGE_BLOCKED', '本地设计库升级被其他标签页阻塞，请稍后重试。')
      }
      const mapped = classifyIdbError(err)
      return fail(mapped.code, mapped.message)
    }
  }

  function assertScopeOrAbort(
    scope: TrustedDesignScope,
    operationId: string,
    finish: (outcome: InternalTxOutcome) => void,
    message = '账号会话已变化，已中止本次写入。',
  ): boolean {
    if (!isValidScope(scope, validateScopeStillActive)) {
      finish({ abort: true, result: fail('DESIGN_SCOPE_CHANGED', message, { operationId }) })
      return false
    }
    return true
  }

  function runReadWriteTx(
    db: IDBDatabase,
    opName: string,
    operationId: string,
    executor: (
      tx: IDBTransaction,
      heads: IDBObjectStore,
      versions: IDBObjectStore,
      summaries: IDBObjectStore,
      receipts: IDBObjectStore,
      finish: (outcome: InternalTxOutcome) => void,
    ) => void,
  ): Promise<DesignOperationResult<DesignMutationCommit>> {
    return new Promise(resolve => {
      let tx: IDBTransaction
      try {
        tx = db.transaction([STORE_HEADS, STORE_VERSIONS, STORE_VERSION_SUMMARIES, STORE_RECEIPTS], 'readwrite')
      } catch (err) {
        const mapped = faultHooks?.mapError ? faultHooks.mapError(err, opName) : err
        const classified = classifyIdbError(mapped)
        resolve(fail(classified.code, classified.message, { operationId }))
        return
      }

      let outcome: InternalTxOutcome | null = null
      let txError: unknown = null
      let settled = false

      const finish = (next: InternalTxOutcome) => {
        outcome = next
        if (next.abort) {
          try {
            tx.abort()
          } catch {
            // Transaction may already be aborting
          }
        }
      }

      tx.onerror = () => {
        txError = tx.error ?? txError
      }
      tx.onabort = () => {
        if (settled) return
        settled = true
        if (outcome && !outcome.result.ok) {
          resolve(outcome.result)
          return
        }
        const mapped = faultHooks?.mapError ? faultHooks.mapError(tx.error ?? txError, opName) : (tx.error ?? txError)
        const classified = classifyIdbError(mapped ?? Object.assign(new Error('事务已中止'), { name: 'AbortError' }))
        resolve(fail(classified.code, classified.message, { operationId }))
      }
      tx.oncomplete = () => {
        if (settled) return
        settled = true
        if (outcome) {
          resolve(outcome.result)
        } else {
          resolve(fail('DESIGN_COMMIT_UNKNOWN', '事务已结束但未获得明确结果，请先查询原操作回执。', { operationId }))
        }
      }

      try {
        const heads = tx.objectStore(STORE_HEADS)
        const versions = tx.objectStore(STORE_VERSIONS)
        const summaries = tx.objectStore(STORE_VERSION_SUMMARIES)
        const receipts = tx.objectStore(STORE_RECEIPTS)
        executor(tx, heads, versions, summaries, receipts, finish)
      } catch (err) {
        txError = err
        try {
          tx.abort()
        } catch {
          if (!settled) {
            settled = true
            const mapped = faultHooks?.mapError ? faultHooks.mapError(err, opName) : err
            const classified = classifyIdbError(mapped)
            resolve(fail(classified.code, classified.message, { operationId }))
          }
        }
      }
    })
  }

  function handleExistingReceipt(
    rawReceipt: unknown,
    expectedRequestDigest: string,
    operationId: string,
    heads: IDBObjectStore,
    versions: IDBObjectStore,
    finish: (outcome: InternalTxOutcome) => void,
  ): void {
    const decoded = decodeDesignReceipt(rawReceipt)
    if (!decoded.ok) {
      finish({
        abort: true,
        result: fail('DESIGN_CORRUPTED', `操作回执已损坏：${decoded.reason}`, { operationId }),
      })
      return
    }
    const receipt = decoded.value
    if (receipt.requestDigest !== expectedRequestDigest) {
      finish({
        abort: true,
        result: fail(
          'DESIGN_IDEMPOTENCY_CONFLICT',
          '同一 operationId 已用于不同的保存内容，已拒绝覆盖。',
          { operationId },
        ),
      })
      return
    }
    const hReq = heads.get([receipt.scopeKey, receipt.designId])
    hReq.onsuccess = () => {
      const hDecoded = decodeDesignHead(hReq.result)
      if (!hDecoded.ok) {
        finish({
          abort: false,
          result: fail('DESIGN_CORRUPTED', '已提交的回执找不到有效的设计头记录。', { operationId }),
        })
        return
      }
      const liveHead = hDecoded.value
      const staleHead = liveHead.headVersion !== receipt.headVersion || liveHead.revision !== receipt.revision
      const vReq = versions.get([receipt.scopeKey, receipt.designId, receipt.headVersion])
      vReq.onsuccess = () => {
        const vDecoded = vReq.result !== undefined ? decodeDesignVersion(vReq.result) : null
        // R01: Never mix an older committed version/receipt with an advanced live head.
        let coherentHead = liveHead
        if (staleHead && vDecoded && vDecoded.ok) {
          const compat = evaluateStoredVersionCompatibility(vDecoded.value)
          coherentHead = makeHeadFromVersion(
            vDecoded.value,
            receipt.revision,
            liveHead.lifecycle,
            liveHead.createdAt,
            receipt.committedAt,
            compat.status,
          )
        } else if (staleHead) {
          coherentHead = {
            ...liveHead,
            headVersion: receipt.headVersion,
            revision: receipt.revision,
            ...(receipt.contentDigest ? { contentDigest: receipt.contentDigest } : {}),
            updatedAt: receipt.committedAt,
          }
        }
        finish({
          abort: false,
          result: {
            ok: true,
            data: {
              status: receipt.status,
              head: coherentHead,
              currentHead: liveHead,
              staleHead,
              ...(vDecoded && vDecoded.ok ? { version: vDecoded.value } : {}),
              receipt,
              idempotentReplay: true,
            },
          },
        })
      }
      vReq.onerror = () => {
        const coherentHead = staleHead
          ? {
              ...liveHead,
              headVersion: receipt.headVersion,
              revision: receipt.revision,
              ...(receipt.contentDigest ? { contentDigest: receipt.contentDigest } : {}),
              updatedAt: receipt.committedAt,
            }
          : liveHead
        finish({
          abort: false,
          result: {
            ok: true,
            data: {
              status: receipt.status,
              head: coherentHead,
              currentHead: liveHead,
              staleHead,
              receipt,
              idempotentReplay: true,
            },
          },
        })
      }
    }
    hReq.onerror = () => {
      finish({ abort: true, result: fail('DESIGN_STORAGE_ABORTED', '查询已提交设计头失败。', { operationId }) })
    }
  }

  return {
    async list(scope, listOptions): Promise<DesignOperationResult<DesignListPage>> {
      if (!isValidScope(scope, validateScopeStillActive)) {
        return fail('DESIGN_UNAUTHENTICATED', '请先登录有效的知易通账号后再查看个人设计。')
      }
      const opened = await openDb()
      if (!opened.ok) return opened
      const { page, pageSize } = normalizePage(listOptions)
      const lifecycleFilter = listOptions?.lifecycle ?? 'active'
      const searchNorm = (listOptions?.search ?? '').trim().toLowerCase()

      return new Promise(resolve => {
        try {
          const tx = opened.data.transaction([STORE_HEADS], 'readonly')
          const store = tx.objectStore(STORE_HEADS)
          const idx =
            lifecycleFilter === 'all'
              ? store.index(INDEX_HEADS_BY_SCOPE_UPDATED)
              : store.index(INDEX_HEADS_BY_SCOPE_LIFECYCLE_UPDATED)
          const range =
            lifecycleFilter === 'all'
              ? IDBKeyRange.bound([scope.scopeKey, '', ''], [scope.scopeKey, '\uffff', '\uffff'])
              : IDBKeyRange.bound(
                  [scope.scopeKey, lifecycleFilter, '', ''],
                  [scope.scopeKey, lifecycleFilter, '\uffff', '\uffff'],
                )

          const allMatches: DesignHeadListItem[] = []
          const cursorReq = idx.openCursor(range, 'prev')
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result
            if (!cursor) return
            const raw: unknown = cursor.value
            const decoded = decodeDesignHead(raw)
            if (decoded.ok) {
              const matchesSearch =
                !searchNorm ||
                decoded.value.title.toLowerCase().includes(searchNorm) ||
                (decoded.value.description?.toLowerCase().includes(searchNorm) ?? false)
              if (matchesSearch) {
                allMatches.push({
                  designId: decoded.value.designId,
                  head: decoded.value,
                  health: { status: 'ok' },
                })
              }
            } else {
              const rawId =
                raw && typeof raw === 'object' && 'designId' in raw
                  ? String(raw.designId)
                  : 'unknown'
              allMatches.push({ designId: rawId, head: null, health: decoded.health })
            }
            cursor.continue()
          }
          tx.oncomplete = () => {
            if (!isValidScope(scope, validateScopeStillActive)) {
              resolve(fail('DESIGN_SCOPE_CHANGED', '账号会话已变化，已丢弃过期设计列表。'))
              return
            }
            const total = allMatches.length
            const start = (page - 1) * pageSize
            const items = allMatches.slice(start, start + pageSize)
            resolve({
              ok: true,
              data: {
                items,
                total,
                page,
                pageSize,
                hasMore: start + items.length < total,
              },
            })
          }
          tx.onerror = () => {
            const classified = classifyIdbError(tx.error)
            resolve(fail(classified.code, classified.message))
          }
          tx.onabort = () => {
            const classified = classifyIdbError(tx.error)
            resolve(fail(classified.code, classified.message))
          }
        } catch (err) {
          const classified = classifyIdbError(err)
          resolve(fail(classified.code, classified.message))
        }
      })
    },

    async load(scope, designId, versionNumber): Promise<DesignOperationResult<DesignLoadedRecord>> {
      if (!isValidScope(scope, validateScopeStillActive)) {
        return fail('DESIGN_UNAUTHENTICATED', '请先登录有效的知易通账号。')
      }
      if (!designId || !designId.startsWith(DESIGN_ID_PREFIX)) {
        return fail('DESIGN_NOT_FOUND', '未找到对应的个人设计。')
      }
      const opened = await openDb()
      if (!opened.ok) return opened

      return new Promise(resolve => {
        try {
          const tx = opened.data.transaction([STORE_HEADS, STORE_VERSIONS], 'readonly')
          const heads = tx.objectStore(STORE_HEADS)
          const versions = tx.objectStore(STORE_VERSIONS)
          let loaded: DesignLoadedRecord | null = null
          let notFound = false

          const hReq = heads.get([scope.scopeKey, designId])
          hReq.onsuccess = () => {
            if (hReq.result === undefined) {
              // Check if orphaned version exists without head
              const targetV = versionNumber ?? 1
              const orphanReq = versions.get([scope.scopeKey, designId, targetV])
              orphanReq.onsuccess = () => {
                if (orphanReq.result !== undefined) {
                  loaded = {
                    head: null,
                    version: null,
                    health: { status: 'missing_head', reason: '设计头记录缺失，版本历史保持只读保护。' },
                  }
                } else {
                  notFound = true
                }
              }
              return
            }
            const hDecoded = decodeDesignHead(hReq.result)
            if (!hDecoded.ok) {
              loaded = { head: null, version: null, health: hDecoded.health }
              return
            }
            const targetV = versionNumber ?? hDecoded.value.headVersion
            const vReq = versions.get([scope.scopeKey, designId, targetV])
            vReq.onsuccess = () => {
              if (vReq.result === undefined) {
                loaded = {
                  head: hDecoded.value,
                  version: null,
                  health: {
                    status: 'missing_version',
                    version: targetV,
                    reason: `未找到设计版本 v${targetV} 记录，不会自动回退或覆盖。`,
                  },
                }
                return
              }
              const vDecoded = decodeDesignVersion(vReq.result)
              if (!vDecoded.ok) {
                loaded = { head: hDecoded.value, version: null, health: vDecoded.health }
                return
              }
              loaded = { head: hDecoded.value, version: vDecoded.value, health: { status: 'ok' } }
            }
          }
          tx.oncomplete = () => {
            if (!isValidScope(scope, validateScopeStillActive)) {
              resolve(fail('DESIGN_SCOPE_CHANGED', '账号会话已变化，已丢弃过期设计读取。'))
              return
            }
            if (notFound || !loaded) {
              resolve(fail('DESIGN_NOT_FOUND', '未找到对应的个人设计。'))
              return
            }
            resolve({ ok: true, data: loaded })
          }
          tx.onerror = () => resolve(fail(...Object.values(classifyIdbError(tx.error)) as [DesignErrorCode, string]))
          tx.onabort = () => resolve(fail(...Object.values(classifyIdbError(tx.error)) as [DesignErrorCode, string]))
        } catch (err) {
          const classified = classifyIdbError(err)
          resolve(fail(classified.code, classified.message))
        }
      })
    },

    async listVersions(scope, designId, opts): Promise<DesignOperationResult<DesignVersionListPage>> {
      if (!isValidScope(scope, validateScopeStillActive)) {
        return fail('DESIGN_UNAUTHENTICATED', '请先登录有效的知易通账号。')
      }
      if (!designId || !designId.startsWith(DESIGN_ID_PREFIX)) {
        return fail('DESIGN_NOT_FOUND', '未找到对应的个人设计。')
      }
      const opened = await openDb()
      if (!opened.ok) return opened
      const { page, pageSize } = normalizePage(opts)
      const offset = (page - 1) * pageSize

      return new Promise(resolve => {
        try {
          const tx = opened.data.transaction([STORE_VERSION_SUMMARIES, STORE_VERSIONS], 'readonly')
          const summaries = tx.objectStore(STORE_VERSION_SUMMARIES)
          const versions = tx.objectStore(STORE_VERSIONS)
          const range = IDBKeyRange.bound([scope.scopeKey, designId, 0], [scope.scopeKey, designId, Number.MAX_SAFE_INTEGER])
          const pageItems: DesignVersionSummary[] = []
          let total = 0

          const sCountReq = summaries.count(range)
          const vCountReq = versions.count(range)
          let sCount = -1
          let vCount = -1

          const readBoundedPage = (store: IDBObjectStore, isSummaryStore: boolean, expectedTotal: number) => {
            total = expectedTotal
            if (expectedTotal === 0 || offset >= expectedTotal) return
            let skipped = false
            const cursorReq = store.openCursor(range, 'prev')
            cursorReq.onsuccess = () => {
              const cursor = cursorReq.result
              if (!cursor) return
              if (offset > 0 && !skipped) {
                skipped = true
                cursor.advance(offset)
                return
              }
              const raw: unknown = cursor.value
              if (isSummaryStore) {
                const rec = raw as DesignVersionSummaryRecord
                pageItems.push(toPublicVersionSummary(rec))
              } else {
                const summary = makeSummaryRecordFromRaw(raw)
                if (summary) pageItems.push(toPublicVersionSummary(summary))
              }
              if (pageItems.length < pageSize) {
                cursor.continue()
              }
            }
          }

          const maybeStartCursor = () => {
            if (sCount < 0 || vCount < 0) return
            // Fast path: summaries match versions count -> ZERO reads/decodes of full version bodies!
            if (sCount === vCount) {
              readBoundedPage(summaries, true, sCount)
            } else {
              // Consistency fallback (e.g. out-of-band direct store write): still bounded to one page.
              readBoundedPage(versions, false, vCount)
            }
          }

          sCountReq.onsuccess = () => {
            sCount = sCountReq.result
            maybeStartCursor()
          }
          vCountReq.onsuccess = () => {
            vCount = vCountReq.result
            maybeStartCursor()
          }

          tx.oncomplete = () => {
            if (!isValidScope(scope, validateScopeStillActive)) {
              resolve(fail('DESIGN_SCOPE_CHANGED', '账号会话已变化，已丢弃过期历史列表。'))
              return
            }
            resolve({
              ok: true,
              data: { items: pageItems, total, page, pageSize, hasMore: offset + pageItems.length < total },
            })
          }
          tx.onerror = () => {
            const c = classifyIdbError(tx.error)
            resolve(fail(c.code, c.message))
          }
          tx.onabort = () => {
            const c = classifyIdbError(tx.error)
            resolve(fail(c.code, c.message))
          }
        } catch (err) {
          const c = classifyIdbError(err)
          resolve(fail(c.code, c.message))
        }
      })
    },

    async readVersion(scope, designId, versionNumber): Promise<DesignOperationResult<DesignVersion>> {
      if (!isValidScope(scope, validateScopeStillActive)) {
        return fail('DESIGN_UNAUTHENTICATED', '请先登录有效的知易通账号。')
      }
      if (!designId || !designId.startsWith(DESIGN_ID_PREFIX) || !Number.isSafeInteger(versionNumber) || versionNumber < 1) {
        return fail('DESIGN_NOT_FOUND', '未找到对应的设计版本。')
      }
      const opened = await openDb()
      if (!opened.ok) return opened

      return new Promise(resolve => {
        try {
          const tx = opened.data.transaction([STORE_VERSIONS], 'readonly')
          const store = tx.objectStore(STORE_VERSIONS)
          let rawVal: unknown = undefined
          const req = store.get([scope.scopeKey, designId, versionNumber])
          req.onsuccess = () => {
            rawVal = req.result
          }
          tx.oncomplete = () => {
            if (!isValidScope(scope, validateScopeStillActive)) {
              resolve(fail('DESIGN_SCOPE_CHANGED', '账号会话已变化。'))
              return
            }
            if (rawVal === undefined) {
              resolve(fail('DESIGN_NOT_FOUND', `未找到版本 v${versionNumber}。`))
              return
            }
            const decoded = decodeDesignVersion(rawVal)
            if (!decoded.ok) {
              const code: DesignErrorCode =
                decoded.health.status === 'unsupported_schema' ? 'DESIGN_UNSUPPORTED_SCHEMA' : 'DESIGN_CORRUPTED'
              resolve(fail(code, healthReason(decoded.health)))
              return
            }
            resolve({ ok: true, data: decoded.value })
          }
          tx.onerror = () => {
            const c = classifyIdbError(tx.error)
            resolve(fail(c.code, c.message))
          }
        } catch (err) {
          const c = classifyIdbError(err)
          resolve(fail(c.code, c.message))
        }
      })
    },

    async compare(scope, designId, fromVersion, toVersion): Promise<DesignOperationResult<DesignDiffResult>> {
      if (!isValidScope(scope, validateScopeStillActive)) {
        return fail('DESIGN_UNAUTHENTICATED', '请先登录有效的知易通账号。')
      }
      if (!designId || !designId.startsWith(DESIGN_ID_PREFIX)) {
        return fail('DESIGN_NOT_FOUND', '未找到对应的个人设计。')
      }
      const opened = await openDb()
      if (!opened.ok) return opened

      return new Promise(resolve => {
        try {
          const tx = opened.data.transaction([STORE_VERSIONS], 'readonly')
          const store = tx.objectStore(STORE_VERSIONS)
          let rawFrom: unknown
          let rawTo: unknown
          const r1 = store.get([scope.scopeKey, designId, fromVersion])
          r1.onsuccess = () => {
            rawFrom = r1.result
          }
          const r2 = store.get([scope.scopeKey, designId, toVersion])
          r2.onsuccess = () => {
            rawTo = r2.result
          }
          tx.oncomplete = () => {
            if (!isValidScope(scope, validateScopeStillActive)) {
              resolve(fail('DESIGN_SCOPE_CHANGED', '账号会话已变化。'))
              return
            }
            if (rawFrom === undefined || rawTo === undefined) {
              resolve(fail('DESIGN_NOT_FOUND', '比较所需的目标版本不存在。'))
              return
            }
            const dFrom = decodeDesignVersion(rawFrom)
            if (!dFrom.ok) {
              resolve(
                fail(
                  dFrom.health.status === 'unsupported_schema' ? 'DESIGN_UNSUPPORTED_SCHEMA' : 'DESIGN_CORRUPTED',
                  `v${fromVersion}：${healthReason(dFrom.health)}`,
                ),
              )
              return
            }
            const dTo = decodeDesignVersion(rawTo)
            if (!dTo.ok) {
              resolve(
                fail(
                  dTo.health.status === 'unsupported_schema' ? 'DESIGN_UNSUPPORTED_SCHEMA' : 'DESIGN_CORRUPTED',
                  `v${toVersion}：${healthReason(dTo.health)}`,
                ),
              )
              return
            }
            resolve({ ok: true, data: diffDesignVersions(dFrom.value, dTo.value) })
          }
          tx.onerror = () => {
            const c = classifyIdbError(tx.error)
            resolve(fail(c.code, c.message))
          }
        } catch (err) {
          const c = classifyIdbError(err)
          resolve(fail(c.code, c.message))
        }
      })
    },

    async create(input: CreateDesignInput): Promise<DesignOperationResult<DesignMutationCommit>> {
      if (!isValidScope(input.scope, validateScopeStillActive)) {
        return fail('DESIGN_UNAUTHENTICATED', '请先登录有效的知易通账号后再保存设计。', { operationId: input.operationId })
      }
      if (!input.operationId.startsWith(DESIGN_OP_ID_PREFIX) || !input.designId.startsWith(DESIGN_ID_PREFIX)) {
        return fail('DESIGN_VALIDATION_FAILED', '保存操作标识或设计标识无效。', { operationId: input.operationId })
      }

      // 1. Validate & digest OUTSIDE the IDB transaction
      const validated = validateDesignContent(input.content, { requireZeroReview: true })
      if (!validated.ok || !validated.normalizedContent || !validated.contentDigest) {
        return fail(
          validated.blockingItems[0]?.code === 'DESIGN_SIZE_LIMIT_EXCEEDED'
            ? 'DESIGN_SIZE_LIMIT_EXCEEDED'
            : 'DESIGN_VALIDATION_FAILED',
          validated.blockingItems[0]?.message ?? validated.reviewItems[0]?.message ?? '设计校验未通过，无法保存。',
          { operationId: input.operationId },
        )
      }
      const cleanSource = sanitizeAndValidateDesignSource(input.source)
      if (!cleanSource.ok) {
        const opened = await openDb()
        if (!opened.ok) return opened
        return fail('DESIGN_VALIDATION_FAILED', cleanSource.message, { operationId: input.operationId })
      }
      const cleanBasis = sanitizeAndValidateVerificationBasis(input.verificationBasis)
      if (!cleanBasis.ok) {
        const opened = await openDb()
        if (!opened.ok) return opened
        return fail('DESIGN_VALIDATION_FAILED', cleanBasis.message, { operationId: input.operationId })
      }
      const ts = now()
      const versionRecord: DesignVersion = {
        schemaVersion: DESIGN_SCHEMA_VERSION,
        scopeKey: input.scope.scopeKey,
        designId: input.designId,
        version: 1,
        parentVersion: null,
        intent: 'create',
        createdAt: ts,
        contentDigest: validated.contentDigest,
        source: cleanSource.value,
        verificationBasis: cleanBasis.value,
        content: validated.normalizedContent,
      }
      const verByteCheck = assertVersionRecordBytes(versionRecord)
      if (!verByteCheck.ok) return verByteCheck
      const summaryRecord = makeSummaryRecordFromVersion(versionRecord)
      const sumByteCheck = assertEnvelopeBytes(summaryRecord)
      if (!sumByteCheck.ok) return sumByteCheck
      const compat = evaluateStoredVersionCompatibility(versionRecord)
      const headRecord = makeHeadFromVersion(versionRecord, 1, 'active', ts, ts, compat.status)
      const envCheck = assertEnvelopeBytes(headRecord)
      if (!envCheck.ok) return envCheck

      const requestDigest = computeDesignRequestDigest({
        op: 'create',
        scopeKey: input.scope.scopeKey,
        designId: input.designId,
        contentDigest: validated.contentDigest,
      })
      const receiptRecord: DesignReceipt = {
        schemaVersion: DESIGN_SCHEMA_VERSION,
        scopeKey: input.scope.scopeKey,
        operationId: input.operationId,
        operationKind: 'create',
        requestDigest,
        designId: input.designId,
        headVersion: 1,
        revision: 1,
        contentDigest: validated.contentDigest,
        status: 'committed',
        committedAt: ts,
      }
      const rcpByteCheck = assertEnvelopeBytes(receiptRecord)
      if (!rcpByteCheck.ok) return rcpByteCheck

      const opened = await openDb()
      if (!opened.ok) return opened

      return runReadWriteTx(opened.data, 'create', input.operationId, (tx, heads, versions, summaries, receipts, finish) => {
        if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
        const rReq = receipts.get([input.scope.scopeKey, input.operationId])
        rReq.onsuccess = () => {
          if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
          if (rReq.result !== undefined) {
            handleExistingReceipt(rReq.result, requestDigest, input.operationId, heads, versions, finish)
            return
          }
          const hReq = heads.get([input.scope.scopeKey, input.designId])
          hReq.onsuccess = () => {
            if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
            if (hReq.result !== undefined) {
              finish({
                abort: true,
                result: fail('DESIGN_ALREADY_EXISTS', '该设计标识已存在，请刷新后重试或另存为新设计。', {
                  operationId: input.operationId,
                }),
              })
              return
            }
            const countReq = heads.index(INDEX_HEADS_BY_SCOPE_UPDATED).count(
              IDBKeyRange.bound([input.scope.scopeKey, '', ''], [input.scope.scopeKey, '\uffff', '\uffff']),
            )
            countReq.onsuccess = () => {
              if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
              if (countReq.result >= DESIGN_LIMITS.maxDesignsPerScope) {
                finish({
                  abort: true,
                  result: fail(
                    'DESIGN_COUNT_LIMIT_EXCEEDED',
                    `当前账号设计数量已达上限（${DESIGN_LIMITS.maxDesignsPerScope}），请归档旧设计后再试。`,
                    { operationId: input.operationId },
                  ),
                })
                return
              }
              const abortTx = () => {
                tx.abort()
              }
              faultHooks?.beforeVersionAdd?.({ op: 'create', designId: input.designId, version: 1, abort: abortTx })
              if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
              const vAdd = versions.add(versionRecord)
              vAdd.onsuccess = () => {
                faultHooks?.afterVersionAdd?.({ op: 'create', designId: input.designId, version: 1, abort: abortTx })
                if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
                const sPut = summaries.put(summaryRecord)
                sPut.onsuccess = () => {
                  const hPut = heads.put(headRecord)
                  hPut.onsuccess = () => {
                    faultHooks?.afterHeadPut?.({ op: 'create', designId: input.designId, version: 1, abort: abortTx })
                    if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
                    const rAdd = receipts.add(receiptRecord)
                    rAdd.onsuccess = () => {
                      faultHooks?.afterReceiptPut?.({
                        op: 'create',
                        designId: input.designId,
                        operationId: input.operationId,
                        abort: abortTx,
                      })
                      if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
                      finish({
                        abort: false,
                        result: {
                          ok: true,
                          data: {
                            status: 'committed',
                            head: headRecord,
                            version: versionRecord,
                            receipt: receiptRecord,
                            idempotentReplay: false,
                          },
                        },
                      })
                    }
                  }
                }
              }
            }
          }
        }
      })
    },

    async append(input: AppendDesignVersionInput): Promise<DesignOperationResult<DesignMutationCommit>> {
      if (!isValidScope(input.scope, validateScopeStillActive)) {
        return fail('DESIGN_UNAUTHENTICATED', '请先登录有效的知易通账号后再保存新版本。', { operationId: input.operationId })
      }
      if (!input.operationId.startsWith(DESIGN_OP_ID_PREFIX) || !input.designId.startsWith(DESIGN_ID_PREFIX)) {
        return fail('DESIGN_VALIDATION_FAILED', '保存操作标识或设计标识无效。', { operationId: input.operationId })
      }

      const validated = validateDesignContent(input.content, { requireZeroReview: true })
      if (!validated.ok || !validated.normalizedContent || !validated.contentDigest) {
        return fail(
          validated.blockingItems[0]?.code === 'DESIGN_SIZE_LIMIT_EXCEEDED'
            ? 'DESIGN_SIZE_LIMIT_EXCEEDED'
            : 'DESIGN_VALIDATION_FAILED',
          validated.blockingItems[0]?.message ?? validated.reviewItems[0]?.message ?? '设计校验未通过，无法保存新版本。',
          { operationId: input.operationId },
        )
      }
      const cleanSource = sanitizeAndValidateDesignSource(input.source)
      if (!cleanSource.ok) {
        const opened = await openDb()
        if (!opened.ok) return opened
        return fail('DESIGN_VALIDATION_FAILED', cleanSource.message, { operationId: input.operationId })
      }
      const cleanBasis = sanitizeAndValidateVerificationBasis(input.verificationBasis)
      if (!cleanBasis.ok) {
        const opened = await openDb()
        if (!opened.ok) return opened
        return fail('DESIGN_VALIDATION_FAILED', cleanBasis.message, { operationId: input.operationId })
      }
      const nextVersion = input.expectedHeadVersion + 1
      const ts = now()
      const requestDigest = computeDesignRequestDigest({
        op: 'append',
        scopeKey: input.scope.scopeKey,
        designId: input.designId,
        expectedHeadVersion: input.expectedHeadVersion,
        expectedRevision: input.expectedRevision,
        contentDigest: validated.contentDigest,
      })

      const opened = await openDb()
      if (!opened.ok) return opened

      return runReadWriteTx(opened.data, 'append', input.operationId, (tx, heads, versions, summaries, receipts, finish) => {
        if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
        const rReq = receipts.get([input.scope.scopeKey, input.operationId])
        rReq.onsuccess = () => {
          if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
          if (rReq.result !== undefined) {
            handleExistingReceipt(rReq.result, requestDigest, input.operationId, heads, versions, finish)
            return
          }
          const hReq = heads.get([input.scope.scopeKey, input.designId])
          hReq.onsuccess = () => {
            if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
            if (hReq.result === undefined) {
              finish({ abort: true, result: fail('DESIGN_NOT_FOUND', '目标设计不存在或已不在当前账号下。', { operationId: input.operationId }) })
              return
            }
            const hDecoded = decodeDesignHead(hReq.result)
            if (!hDecoded.ok) {
              finish({ abort: true, result: fail('DESIGN_CORRUPTED', healthReason(hDecoded.health), { operationId: input.operationId }) })
              return
            }
            const currentHead = hDecoded.value
            if (currentHead.lifecycle === 'archived') {
              finish({
                abort: true,
                result: fail('DESIGN_ARCHIVED', '该设计已归档为只读，请先取消归档后再保存新版本。', {
                  currentHead,
                  operationId: input.operationId,
                }),
              })
              return
            }
            if (
              currentHead.headVersion !== input.expectedHeadVersion ||
              currentHead.revision !== input.expectedRevision
            ) {
              finish({
                abort: true,
                result: fail(
                  'DESIGN_CONFLICT',
                  `其他标签页已将此设计更新至 v${currentHead.headVersion}，您的修改已保留在内存中。`,
                  { currentHead, operationId: input.operationId },
                ),
              })
              return
            }
            // Identical content returns unchanged without creating an empty version
            if (currentHead.contentDigest === validated.contentDigest) {
              const unchangedReceipt: DesignReceipt = {
                schemaVersion: DESIGN_SCHEMA_VERSION,
                scopeKey: input.scope.scopeKey,
                operationId: input.operationId,
                operationKind: 'append',
                requestDigest,
                designId: input.designId,
                headVersion: currentHead.headVersion,
                revision: currentHead.revision,
                contentDigest: currentHead.contentDigest,
                status: 'unchanged',
                committedAt: ts,
              }
              const rAdd = receipts.add(unchangedReceipt)
              rAdd.onsuccess = () => {
                finish({
                  abort: false,
                  result: {
                    ok: true,
                    data: {
                      status: 'unchanged',
                      head: currentHead,
                      receipt: unchangedReceipt,
                      idempotentReplay: false,
                    },
                  },
                })
              }
              return
            }
            if (currentHead.headVersion >= DESIGN_LIMITS.maxVersionsPerDesign) {
              finish({
                abort: true,
                result: fail(
                  'DESIGN_COUNT_LIMIT_EXCEEDED',
                  `此设计版本数已达上限（${DESIGN_LIMITS.maxVersionsPerDesign}），不会自动删除旧版本。`,
                  { currentHead, operationId: input.operationId },
                ),
              })
              return
            }

            const versionRecord: DesignVersion = {
              schemaVersion: DESIGN_SCHEMA_VERSION,
              scopeKey: input.scope.scopeKey,
              designId: input.designId,
              version: nextVersion,
              parentVersion: currentHead.headVersion,
              intent: 'edit',
              createdAt: ts,
              contentDigest: validated.contentDigest!,
              source: cleanSource.value,
              verificationBasis: cleanBasis.value,
              content: validated.normalizedContent!,
            }
            const verByteCheck = assertVersionRecordBytes(versionRecord)
            if (!verByteCheck.ok) {
              finish({ abort: true, result: verByteCheck })
              return
            }
            const summaryRecord = makeSummaryRecordFromVersion(versionRecord)
            const compat = evaluateStoredVersionCompatibility(versionRecord)
            const nextHead = makeHeadFromVersion(
              versionRecord,
              currentHead.revision + 1,
              'active',
              currentHead.createdAt,
              ts,
              compat.status,
            )
            const receiptRecord: DesignReceipt = {
              schemaVersion: DESIGN_SCHEMA_VERSION,
              scopeKey: input.scope.scopeKey,
              operationId: input.operationId,
              operationKind: 'append',
              requestDigest,
              designId: input.designId,
              headVersion: nextHead.headVersion,
              revision: nextHead.revision,
              contentDigest: versionRecord.contentDigest,
              status: 'committed',
              committedAt: ts,
            }
            const abortTx = () => {
              tx.abort()
            }
            faultHooks?.beforeVersionAdd?.({ op: 'append', designId: input.designId, version: nextVersion, abort: abortTx })
            if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
            const vAdd = versions.add(versionRecord)
            vAdd.onsuccess = () => {
              faultHooks?.afterVersionAdd?.({ op: 'append', designId: input.designId, version: nextVersion, abort: abortTx })
              if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
              const sPut = summaries.put(summaryRecord)
              sPut.onsuccess = () => {
                const hPut = heads.put(nextHead)
                hPut.onsuccess = () => {
                  faultHooks?.afterHeadPut?.({ op: 'append', designId: input.designId, version: nextVersion, abort: abortTx })
                  if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
                  const rAdd = receipts.add(receiptRecord)
                  rAdd.onsuccess = () => {
                    faultHooks?.afterReceiptPut?.({
                      op: 'append',
                      designId: input.designId,
                      operationId: input.operationId,
                      abort: abortTx,
                    })
                    if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止保存。')) return
                    finish({
                      abort: false,
                      result: {
                        ok: true,
                        data: {
                          status: 'committed',
                          head: nextHead,
                          version: versionRecord,
                          receipt: receiptRecord,
                          idempotentReplay: false,
                        },
                      },
                    })
                  }
                }
              }
            }
          }
        }
      })
    },

    async restore(input: RestoreDesignVersionInput): Promise<DesignOperationResult<DesignMutationCommit>> {
      if (!isValidScope(input.scope, validateScopeStillActive)) {
        return fail('DESIGN_UNAUTHENTICATED', '请先登录有效的知易通账号后再恢复版本。', { operationId: input.operationId })
      }
      if (input.targetVersion === input.expectedHeadVersion) {
        return fail('DESIGN_RESTORE_CURRENT_FORBIDDEN', '当前已是该版本，无需恢复。', { operationId: input.operationId })
      }
      const cleanBasis = sanitizeAndValidateVerificationBasis(input.verificationBasis)
      if (!cleanBasis.ok) {
        return fail('DESIGN_VALIDATION_FAILED', cleanBasis.message, { operationId: input.operationId })
      }
      const ts = now()
      const requestDigest = computeDesignRequestDigest({
        op: 'restore',
        scopeKey: input.scope.scopeKey,
        designId: input.designId,
        expectedHeadVersion: input.expectedHeadVersion,
        expectedRevision: input.expectedRevision,
        targetVersion: input.targetVersion,
        expectedTargetDigest: input.expectedTargetDigest,
      })

      const opened = await openDb()
      if (!opened.ok) return opened

      return runReadWriteTx(opened.data, 'restore', input.operationId, (tx, heads, versions, summaries, receipts, finish) => {
        if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止恢复。')) return
        const rReq = receipts.get([input.scope.scopeKey, input.operationId])
        rReq.onsuccess = () => {
          if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止恢复。')) return
          if (rReq.result !== undefined) {
            handleExistingReceipt(rReq.result, requestDigest, input.operationId, heads, versions, finish)
            return
          }
          const hReq = heads.get([input.scope.scopeKey, input.designId])
          hReq.onsuccess = () => {
            if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止恢复。')) return
            if (hReq.result === undefined) {
              finish({ abort: true, result: fail('DESIGN_NOT_FOUND', '目标设计不存在。', { operationId: input.operationId }) })
              return
            }
            const hDecoded = decodeDesignHead(hReq.result)
            if (!hDecoded.ok) {
              finish({ abort: true, result: fail('DESIGN_CORRUPTED', healthReason(hDecoded.health), { operationId: input.operationId }) })
              return
            }
            const currentHead = hDecoded.value
            if (currentHead.lifecycle === 'archived') {
              finish({
                abort: true,
                result: fail('DESIGN_ARCHIVED', '设计已归档，请先取消归档后再恢复旧版本。', {
                  currentHead,
                  operationId: input.operationId,
                }),
              })
              return
            }
            if (
              currentHead.headVersion !== input.expectedHeadVersion ||
              currentHead.revision !== input.expectedRevision
            ) {
              finish({
                abort: true,
                result: fail(
                  'DESIGN_CONFLICT',
                  `其他标签页已将此设计更新至 v${currentHead.headVersion}，请重新审阅后再恢复。`,
                  { currentHead, operationId: input.operationId },
                ),
              })
              return
            }
            if (currentHead.headVersion >= DESIGN_LIMITS.maxVersionsPerDesign) {
              finish({
                abort: true,
                result: fail('DESIGN_COUNT_LIMIT_EXCEEDED', `版本数量已达上限（${DESIGN_LIMITS.maxVersionsPerDesign}）。`, {
                  currentHead,
                  operationId: input.operationId,
                }),
              })
              return
            }
            // Re-read source version INSIDE the transaction and verify exact digest match
            const srcReq = versions.get([input.scope.scopeKey, input.designId, input.targetVersion])
            srcReq.onsuccess = () => {
              if (srcReq.result === undefined) {
                finish({
                  abort: true,
                  result: fail('DESIGN_NOT_FOUND', `待恢复的源版本 v${input.targetVersion} 不存在。`, {
                    currentHead,
                    operationId: input.operationId,
                  }),
                })
                return
              }
              const srcDecoded = decodeDesignVersion(srcReq.result)
              if (!srcDecoded.ok) {
                finish({
                  abort: true,
                  result: fail('DESIGN_CORRUPTED', `源版本 v${input.targetVersion} 已损坏或不支持：${healthReason(srcDecoded.health)}`, {
                    currentHead,
                    operationId: input.operationId,
                  }),
                })
                return
              }
              const srcVersion = srcDecoded.value
              if (srcVersion.contentDigest !== input.expectedTargetDigest) {
                finish({
                  abort: true,
                  result: fail('DESIGN_SOURCE_VERSION_MISMATCH', '源版本摘要与已审阅快照不一致，已拒绝恢复。', {
                    currentHead,
                    operationId: input.operationId,
                  }),
                })
                return
              }
              const restoredValidation = validateDesignContent(srcVersion.content, { requireZeroReview: true })
              if (!restoredValidation.ok || !restoredValidation.normalizedContent || !restoredValidation.contentDigest) {
                finish({
                  abort: true,
                  result: fail(
                    'DESIGN_VALIDATION_FAILED',
                    restoredValidation.blockingItems[0]?.message ??
                      restoredValidation.reviewItems[0]?.message ??
                      `源版本 v${input.targetVersion} 未通过当前校验，已拒绝恢复。`,
                    {
                      currentHead,
                      operationId: input.operationId,
                    },
                  ),
                })
                return
              }
              const cleanSrcSource = sanitizeAndValidateDesignSource(srcVersion.source)
              if (!cleanSrcSource.ok) {
                finish({
                  abort: true,
                  result: fail('DESIGN_CORRUPTED', `源版本来源元数据无效：${cleanSrcSource.message}`, {
                    currentHead,
                    operationId: input.operationId,
                  }),
                })
                return
              }
              const restoredDigest = restoredValidation.contentDigest
              const nextVersion = currentHead.headVersion + 1
              const restoredRecord: DesignVersion = {
                schemaVersion: DESIGN_SCHEMA_VERSION,
                scopeKey: input.scope.scopeKey,
                designId: input.designId,
                version: nextVersion,
                parentVersion: currentHead.headVersion,
                restoredFromVersion: srcVersion.version,
                intent: 'restore',
                createdAt: ts,
                contentDigest: restoredDigest,
                source: cleanSrcSource.value,
                verificationBasis: cleanBasis.value,
                content: restoredValidation.normalizedContent,
              }
              const summaryRecord = makeSummaryRecordFromVersion(restoredRecord)
              const compat = evaluateStoredVersionCompatibility(restoredRecord)
              const nextHead = makeHeadFromVersion(
                restoredRecord,
                currentHead.revision + 1,
                'active',
                currentHead.createdAt,
                ts,
                compat.status,
              )
              const receiptRecord: DesignReceipt = {
                schemaVersion: DESIGN_SCHEMA_VERSION,
                scopeKey: input.scope.scopeKey,
                operationId: input.operationId,
                operationKind: 'restore',
                requestDigest,
                designId: input.designId,
                headVersion: nextHead.headVersion,
                revision: nextHead.revision,
                contentDigest: restoredRecord.contentDigest,
                status: 'committed',
                committedAt: ts,
              }
              const abortTx = () => {
                tx.abort()
              }
              faultHooks?.beforeVersionAdd?.({ op: 'restore', designId: input.designId, version: nextVersion, abort: abortTx })
              if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止恢复。')) return
              const vAdd = versions.add(restoredRecord)
              vAdd.onsuccess = () => {
                faultHooks?.afterVersionAdd?.({ op: 'restore', designId: input.designId, version: nextVersion, abort: abortTx })
                if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止恢复。')) return
                const sPut = summaries.put(summaryRecord)
                sPut.onsuccess = () => {
                  const hPut = heads.put(nextHead)
                  hPut.onsuccess = () => {
                    faultHooks?.afterHeadPut?.({ op: 'restore', designId: input.designId, version: nextVersion, abort: abortTx })
                    if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止恢复。')) return
                    const rAdd = receipts.add(receiptRecord)
                    rAdd.onsuccess = () => {
                      faultHooks?.afterReceiptPut?.({
                        op: 'restore',
                        designId: input.designId,
                        operationId: input.operationId,
                        abort: abortTx,
                      })
                      if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止恢复。')) return
                      finish({
                        abort: false,
                        result: {
                          ok: true,
                          data: {
                            status: 'committed',
                            head: nextHead,
                            version: restoredRecord,
                            receipt: receiptRecord,
                            idempotentReplay: false,
                          },
                        },
                      })
                    }
                  }
                }
              }
            }
          }
        }
      })
    },

    async archive(input: ArchiveDesignInput): Promise<DesignOperationResult<DesignMutationCommit>> {
      if (!isValidScope(input.scope, validateScopeStillActive)) {
        return fail('DESIGN_UNAUTHENTICATED', '请先登录有效的知易通账号。', { operationId: input.operationId })
      }
      const ts = now()
      const requestDigest = computeDesignRequestDigest({
        op: 'archive',
        scopeKey: input.scope.scopeKey,
        designId: input.designId,
        expectedRevision: input.expectedRevision,
      })
      const opened = await openDb()
      if (!opened.ok) return opened

      return runReadWriteTx(opened.data, 'archive', input.operationId, (_tx, heads, versions, _summaries, receipts, finish) => {
        if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止归档。')) return
        const rReq = receipts.get([input.scope.scopeKey, input.operationId])
        rReq.onsuccess = () => {
          if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止归档。')) return
          if (rReq.result !== undefined) {
            handleExistingReceipt(rReq.result, requestDigest, input.operationId, heads, versions, finish)
            return
          }
          const hReq = heads.get([input.scope.scopeKey, input.designId])
          hReq.onsuccess = () => {
            if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止归档。')) return
            if (hReq.result === undefined) {
              finish({ abort: true, result: fail('DESIGN_NOT_FOUND', '未找到对应的个人设计。', { operationId: input.operationId }) })
              return
            }
            const hDecoded = decodeDesignHead(hReq.result)
            if (!hDecoded.ok) {
              finish({ abort: true, result: fail('DESIGN_CORRUPTED', healthReason(hDecoded.health), { operationId: input.operationId }) })
              return
            }
            const currentHead = hDecoded.value
            if (currentHead.revision !== input.expectedRevision) {
              finish({
                abort: true,
                result: fail('DESIGN_CONFLICT', '设计状态已在其他页面变更，请刷新后重试。', {
                  currentHead,
                  operationId: input.operationId,
                }),
              })
              return
            }
            if (currentHead.lifecycle === 'archived') {
              finish({
                abort: true,
                result: fail('DESIGN_ARCHIVED', '该设计已处于归档状态。', {
                  currentHead,
                  operationId: input.operationId,
                }),
              })
              return
            }
            const nextHead: DesignHead = {
              ...currentHead,
              lifecycle: 'archived',
              revision: currentHead.revision + 1,
              updatedAt: ts,
            }
            const receiptRecord: DesignReceipt = {
              schemaVersion: DESIGN_SCHEMA_VERSION,
              scopeKey: input.scope.scopeKey,
              operationId: input.operationId,
              operationKind: 'archive',
              requestDigest,
              designId: input.designId,
              headVersion: nextHead.headVersion,
              revision: nextHead.revision,
              contentDigest: nextHead.contentDigest,
              status: 'committed',
              committedAt: ts,
            }
            const hPut = heads.put(nextHead)
            hPut.onsuccess = () => {
              const rAdd = receipts.add(receiptRecord)
              rAdd.onsuccess = () => {
                finish({
                  abort: false,
                  result: {
                    ok: true,
                    data: {
                      status: 'committed',
                      head: nextHead,
                      receipt: receiptRecord,
                      idempotentReplay: false,
                    },
                  },
                })
              }
            }
          }
        }
      })
    },

    async unarchive(input: ArchiveDesignInput): Promise<DesignOperationResult<DesignMutationCommit>> {
      if (!isValidScope(input.scope, validateScopeStillActive)) {
        return fail('DESIGN_UNAUTHENTICATED', '请先登录有效的知易通账号。', { operationId: input.operationId })
      }
      const ts = now()
      const requestDigest = computeDesignRequestDigest({
        op: 'unarchive',
        scopeKey: input.scope.scopeKey,
        designId: input.designId,
        expectedRevision: input.expectedRevision,
      })
      const opened = await openDb()
      if (!opened.ok) return opened

      return runReadWriteTx(opened.data, 'unarchive', input.operationId, (_tx, heads, versions, _summaries, receipts, finish) => {
        if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止取消归档。')) return
        const rReq = receipts.get([input.scope.scopeKey, input.operationId])
        rReq.onsuccess = () => {
          if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止取消归档。')) return
          if (rReq.result !== undefined) {
            handleExistingReceipt(rReq.result, requestDigest, input.operationId, heads, versions, finish)
            return
          }
          const hReq = heads.get([input.scope.scopeKey, input.designId])
          hReq.onsuccess = () => {
            if (!assertScopeOrAbort(input.scope, input.operationId, finish, '账号会话已变化，已中止取消归档。')) return
            if (hReq.result === undefined) {
              finish({ abort: true, result: fail('DESIGN_NOT_FOUND', '未找到对应的个人设计。', { operationId: input.operationId }) })
              return
            }
            const hDecoded = decodeDesignHead(hReq.result)
            if (!hDecoded.ok) {
              finish({ abort: true, result: fail('DESIGN_CORRUPTED', healthReason(hDecoded.health), { operationId: input.operationId }) })
              return
            }
            const currentHead = hDecoded.value
            if (currentHead.revision !== input.expectedRevision) {
              finish({
                abort: true,
                result: fail('DESIGN_CONFLICT', '设计状态已在其他页面变更，请刷新后重试。', {
                  currentHead,
                  operationId: input.operationId,
                }),
              })
              return
            }
            if (currentHead.lifecycle !== 'archived') {
              finish({
                abort: true,
                result: fail('DESIGN_NOT_ARCHIVED', '该设计当前未归档。', {
                  currentHead,
                  operationId: input.operationId,
                }),
              })
              return
            }
            const nextHead: DesignHead = {
              ...currentHead,
              lifecycle: 'active',
              revision: currentHead.revision + 1,
              updatedAt: ts,
            }
            const receiptRecord: DesignReceipt = {
              schemaVersion: DESIGN_SCHEMA_VERSION,
              scopeKey: input.scope.scopeKey,
              operationId: input.operationId,
              operationKind: 'unarchive',
              requestDigest,
              designId: input.designId,
              headVersion: nextHead.headVersion,
              revision: nextHead.revision,
              contentDigest: nextHead.contentDigest,
              status: 'committed',
              committedAt: ts,
            }
            const hPut = heads.put(nextHead)
            hPut.onsuccess = () => {
              const rAdd = receipts.add(receiptRecord)
              rAdd.onsuccess = () => {
                finish({
                  abort: false,
                  result: {
                    ok: true,
                    data: {
                      status: 'committed',
                      head: nextHead,
                      receipt: receiptRecord,
                      idempotentReplay: false,
                    },
                  },
                })
              }
            }
          }
        }
      })
    },

    async resolveReceipt(scope, operationId): Promise<DesignOperationResult<DesignReceipt | null>> {
      if (!isValidScope(scope, validateScopeStillActive)) {
        return fail('DESIGN_UNAUTHENTICATED', '请先登录有效的知易通账号。')
      }
      if (!operationId || !operationId.startsWith(DESIGN_OP_ID_PREFIX)) {
        return { ok: true, data: null }
      }
      const opened = await openDb()
      if (!opened.ok) return opened

      return new Promise(resolve => {
        try {
          const tx = opened.data.transaction([STORE_RECEIPTS], 'readonly')
          const store = tx.objectStore(STORE_RECEIPTS)
          let rawVal: unknown = undefined
          const req = store.get([scope.scopeKey, operationId])
          req.onsuccess = () => {
            rawVal = req.result
          }
          tx.oncomplete = () => {
            if (!isValidScope(scope, validateScopeStillActive)) {
              resolve(fail('DESIGN_SCOPE_CHANGED', '账号会话已变化。'))
              return
            }
            if (rawVal === undefined) {
              resolve({ ok: true, data: null })
              return
            }
            const decoded = decodeDesignReceipt(rawVal)
            if (!decoded.ok) {
              resolve(fail('DESIGN_CORRUPTED', decoded.reason))
              return
            }
            resolve({ ok: true, data: decoded.value })
          }
          tx.onerror = () => {
            const c = classifyIdbError(tx.error)
            resolve(fail(c.code, c.message))
          }
        } catch (err) {
          const c = classifyIdbError(err)
          resolve(fail(c.code, c.message))
        }
      })
    },

    close(): void {
      closed = true
      resetConnection()
    },
  }
}
