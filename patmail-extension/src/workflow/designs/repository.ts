// Pure Phase 14.7 Personal Workflow Design repository port & fault-injection contract.

import type {
  DesignContentV1,
  DesignHead,
  DesignLifecycle,
  DesignOperationResult,
  DesignReceipt,
  DesignRecordHealth,
  DesignSourceProvenance,
  DesignVerificationBasis,
  DesignVersion,
} from './contracts'
import type { DesignDiffResult } from './diff'
import type { TrustedDesignScope } from './scope'

export interface DesignListOptions {
  lifecycle?: DesignLifecycle | 'all'
  search?: string
  page?: number
  pageSize?: number
}

export interface DesignHeadListItem {
  designId: string
  head: DesignHead | null
  health: DesignRecordHealth
}

export interface DesignListPage {
  items: readonly DesignHeadListItem[]
  total: number
  page: number
  pageSize: number
  hasMore: boolean
}

export interface DesignVersionListOptions {
  page?: number
  pageSize?: number
}

export interface DesignVersionSummary {
  version: number
  parentVersion: number | null
  restoredFromVersion?: number
  intent: DesignVersion['intent']
  createdAt: string
  contentDigest: string
  title: string
  stepCount: number
  health: DesignRecordHealth
}

export interface DesignVersionListPage {
  items: readonly DesignVersionSummary[]
  total: number
  page: number
  pageSize: number
  hasMore: boolean
}

export interface DesignLoadedRecord {
  head: DesignHead | null
  version: DesignVersion | null
  health: DesignRecordHealth
}

export interface DesignMutationCommit {
  status: 'committed' | 'unchanged'
  /** Coherent head matching the committed version/receipt snapshot (never mixes old version with newer head). */
  head: DesignHead
  /** Live latest head when an idempotent replay discovers the design has advanced past the original commit. */
  currentHead?: DesignHead
  /** True when replaying an older receipt whose version/revision lags behind live currentHead. */
  staleHead?: boolean
  version?: DesignVersion
  receipt: DesignReceipt
  idempotentReplay: boolean
}

export interface CreateDesignInput {
  scope: TrustedDesignScope
  operationId: string
  designId: string
  content: DesignContentV1
  source: DesignSourceProvenance
  verificationBasis: DesignVerificationBasis
}

export interface AppendDesignVersionInput {
  scope: TrustedDesignScope
  operationId: string
  designId: string
  expectedHeadVersion: number
  expectedRevision: number
  content: DesignContentV1
  source: DesignSourceProvenance
  verificationBasis: DesignVerificationBasis
}

export interface RestoreDesignVersionInput {
  scope: TrustedDesignScope
  operationId: string
  designId: string
  expectedHeadVersion: number
  expectedRevision: number
  targetVersion: number
  expectedTargetDigest: string
  verificationBasis: DesignVerificationBasis
}

export interface ArchiveDesignInput {
  scope: TrustedDesignScope
  operationId: string
  designId: string
  expectedRevision: number
}

export interface DesignIdbFaultHooks {
  onOpen?: (phase: 'blocked' | 'versionchange' | 'error') => void
  beforeVersionAdd?: (ctx: { op: string; designId: string; version: number; abort: () => void }) => void
  afterVersionAdd?: (ctx: { op: string; designId: string; version: number; abort: () => void }) => void
  afterHeadPut?: (ctx: { op: string; designId: string; version: number; abort: () => void }) => void
  afterReceiptPut?: (ctx: { op: string; designId: string; operationId: string; abort: () => void }) => void
  mapError?: (error: unknown, op: string) => unknown
}

export interface DesignRepository {
  list(scope: TrustedDesignScope, options?: DesignListOptions): Promise<DesignOperationResult<DesignListPage>>
  load(
    scope: TrustedDesignScope,
    designId: string,
    version?: number,
  ): Promise<DesignOperationResult<DesignLoadedRecord>>
  listVersions(
    scope: TrustedDesignScope,
    designId: string,
    options?: DesignVersionListOptions,
  ): Promise<DesignOperationResult<DesignVersionListPage>>
  readVersion(
    scope: TrustedDesignScope,
    designId: string,
    version: number,
  ): Promise<DesignOperationResult<DesignVersion>>
  compare(
    scope: TrustedDesignScope,
    designId: string,
    fromVersion: number,
    toVersion: number,
  ): Promise<DesignOperationResult<DesignDiffResult>>
  create(input: CreateDesignInput): Promise<DesignOperationResult<DesignMutationCommit>>
  append(input: AppendDesignVersionInput): Promise<DesignOperationResult<DesignMutationCommit>>
  restore(input: RestoreDesignVersionInput): Promise<DesignOperationResult<DesignMutationCommit>>
  archive(input: ArchiveDesignInput): Promise<DesignOperationResult<DesignMutationCommit>>
  unarchive(input: ArchiveDesignInput): Promise<DesignOperationResult<DesignMutationCommit>>
  resolveReceipt(
    scope: TrustedDesignScope,
    operationId: string,
  ): Promise<DesignOperationResult<DesignReceipt | null>>
  close(): void
}
