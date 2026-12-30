/**
 * Phase 12.5 TelemetryIdentityManager.
 * - Consumes ONLY confirmed EasyConnectionContext (never lastOperatorId / accountOffer).
 * - Guards stale async updates with connectionVersion.
 * - Maintains local opaque subjectRef per (orgId, sourceSystemId, normalizedGuid).
 * - Queues IdentityObservationPayload records for the independent identity channel.
 * - Provides synchronous, zero-network captureRunIdentitySnapshot() for workflow runs.
 */

import type { EasyConnectionContext } from '../../shared/connection'
import type {
  IdentityObservationPayload,
  LocalIdentityBindingRecord,
  RunIdentitySnapshot,
} from './contracts'
import { DepartmentResolver } from './department-resolver'
import {
  deriveDeterministicSubjectKey,
  generateOpaqueSubjectRef,
  normalizeEasyUserGuid,
  normalizeSourceSystemId,
} from './subject-key'

export interface IdentityStorageAdapter {
  getBinding(key: string): Promise<LocalIdentityBindingRecord | null>
  saveBinding(record: LocalIdentityBindingRecord): Promise<void>
  enqueueObservation(
    payload: IdentityObservationPayload & {
      enrollmentScope?: { organizationId?: string; enrollmentGeneration?: number; switching?: boolean }
    },
  ): Promise<void>
}

export interface TelemetryIdentityManagerOptions {
  getOrganizationId: () => string | null
  storage?: IdentityStorageAdapter
  departmentResolver?: DepartmentResolver
  now?: () => number
  protocolCapabilities?: string[]
}

function genObsId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `obs_${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`
  }
  return `obs_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

function genDeptObsRef(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `dobs_${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
  }
  return `dobs_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

export class TelemetryIdentityManager {
  private readonly getOrganizationId: () => string | null
  private readonly storage?: IdentityStorageAdapter
  private readonly deptResolver: DepartmentResolver
  private readonly now: () => number
  private readonly capabilities: string[]

  private readonly bindingsCache = new Map<string, LocalIdentityBindingRecord>()
  private currentSnapshot: RunIdentitySnapshot | null = null
  private activeConnectionVersion = -1
  private updateSeq = 0
  private activeIdentityFingerprint = ''
  private lastObservedDeptKey = ''
  private lastObservedDisplayAlias = ''
  private hasConflict = false
  private orgIdCache: string | null = null

  constructor(options: TelemetryIdentityManagerOptions) {
    this.getOrganizationId = options.getOrganizationId
    this.storage = options.storage
    this.deptResolver = options.departmentResolver ?? new DepartmentResolver({ now: options.now })
    this.now = options.now ?? (() => Date.now())
    this.capabilities = options.protocolCapabilities ?? ['identity_scope_v1']
  }

  setConflict(conflict: boolean): void {
    this.hasConflict = conflict
    if (conflict) {
      this.currentSnapshot = Object.freeze({
        version: 1,
        state: 'conflict',
        capturedAt: new Date(this.now()).toISOString(),
        evidenceSource: 'none',
      })
    }
  }

  /**
   * Synchronous zero-network snapshot captured at workflow start.
   * Safe to call inside hot path without awaiting network or IDB.
   */
  captureRunIdentitySnapshot(): RunIdentitySnapshot {
    if (this.hasConflict) {
      return Object.freeze({
        version: 1,
        state: 'conflict',
        capturedAt: new Date(this.now()).toISOString(),
        evidenceSource: 'none',
      })
    }
    if (this.currentSnapshot) {
      return Object.freeze({
        ...this.currentSnapshot,
        capturedAt: new Date(this.now()).toISOString(),
      })
    }
    return Object.freeze({
      version: 1,
      state: 'unknown',
      capturedAt: new Date(this.now()).toISOString(),
      evidenceSource: 'none',
    })
  }

  private makeUnknownSnapshot(capturedAt?: string): RunIdentitySnapshot {
    return Object.freeze({
      version: 1,
      state: 'unknown',
      capturedAt: capturedAt ?? new Date(this.now()).toISOString(),
      evidenceSource: 'none',
    })
  }

  /**
   * Handles confirmed EasyConnectionContext transitions.
   * Ignores stale connectionVersion callbacks and never uses lastOperatorId or accountOffer.
   * Uses a monotonic updateSeq so slow async operations can never publish stale default snapshots.
   */
  async onConnectionUpdated(
    ctx: EasyConnectionContext,
    extras?: { directDeptId?: string },
  ): Promise<RunIdentitySnapshot> {
    const incomingVersion = ctx.connectionVersion ?? 0
    if (incomingVersion < this.activeConnectionVersion) {
      // Stale async response protection (T06)
      return this.captureRunIdentitySnapshot()
    }

    const seq = ++this.updateSeq
    this.activeConnectionVersion = incomingVersion

    const orgId = this.getOrganizationId()
    if (this.orgIdCache && orgId && this.orgIdCache !== orgId) {
      this.bindingsCache.clear()
      this.deptResolver.invalidate()
      this.activeIdentityFingerprint = ''
      this.lastObservedDeptKey = ''
      this.lastObservedDisplayAlias = ''
      this.currentSnapshot = null
    }
    this.orgIdCache = orgId

    const isCurrent = (): boolean =>
      this.updateSeq === seq &&
      this.activeConnectionVersion === incomingVersion &&
      this.orgIdCache === orgId &&
      !this.hasConflict

    if (ctx.sessionStatus !== 'authenticated') {
      // Synchronously revoke previous subject as the default for any new runs (including pending/unauth/expired).
      this.activeIdentityFingerprint = ''
      this.lastObservedDeptKey = ''
      this.lastObservedDisplayAlias = ''
      this.currentSnapshot = this.makeUnknownSnapshot()
      return this.captureRunIdentitySnapshot()
    }

    // NEVER fall back to lastOperatorId or accountOffer (T05)
    const normalizedGuid = normalizeEasyUserGuid(ctx.operatorId)
    const sourceSystemId = normalizeSourceSystemId(ctx.easyOrigin)
    if (!normalizedGuid || !sourceSystemId || !orgId) {
      this.activeIdentityFingerprint = ''
      this.lastObservedDeptKey = ''
      this.lastObservedDisplayAlias = ''
      this.currentSnapshot = this.makeUnknownSnapshot()
      return this.captureRunIdentitySnapshot()
    }

    const identityFingerprint = `${orgId}\u0000${sourceSystemId}\u0000${normalizedGuid}`
    const identityChanged = identityFingerprint !== this.activeIdentityFingerprint
    this.hasConflict = false

    // Immediately invalidate prior subject default BEFORE any async work when switching accounts (R1).
    if (identityChanged) {
      this.activeIdentityFingerprint = ''
      this.lastObservedDeptKey = ''
      this.lastObservedDisplayAlias = ''
      this.currentSnapshot = this.makeUnknownSnapshot()
    }

    const subjectKey = await deriveDeterministicSubjectKey({
      organizationId: orgId,
      sourceSystemId,
      normalizedGuid,
      keyVersion: 1,
    })

    // Guard against superseded update during async digest computation (T06 / R1)
    if (!isCurrent()) {
      return this.captureRunIdentitySnapshot()
    }

    const bindingKey = `${orgId}\u0000${sourceSystemId}\u0000${subjectKey}`
    let record = this.bindingsCache.get(bindingKey) ?? (await this.storage?.getBinding(bindingKey)) ?? null
    if (!isCurrent()) {
      return this.captureRunIdentitySnapshot()
    }
    const nowIso = new Date(this.now()).toISOString()

    let isNewBinding = false
    if (!record) {
      isNewBinding = true
      record = {
        key: bindingKey,
        organizationId: orgId,
        sourceSystemId,
        subjectKey,
        subjectRef: generateOpaqueSubjectRef(),
        bindingVersion: 1,
        keyVersion: 1,
        createdAt: nowIso,
        lastObservedAt: nowIso,
        synced: false,
      }
    }

    const deptResult = await this.deptResolver.resolve({
      organizationId: orgId,
      sourceSystemId,
      userId: normalizedGuid,
      directDeptId: extras?.directDeptId,
      deptName: ctx.deptName,
      deptFullName: ctx.deptFullName,
    })

    // Guard again after async dept resolution (T06 / R1)
    if (!isCurrent()) {
      return this.captureRunIdentitySnapshot()
    }

    const displayAlias = ctx.displayName.trim().slice(0, 80)
    const deptKey = [
      deptResult.sourceDepartmentKey ?? '',
      deptResult.method,
      deptResult.state,
      deptResult.deptName ?? '',
      deptResult.deptFullName ?? '',
    ].join('|')
    const prevDeptKey = this.lastObservedDeptKey || record.lastDeptKey || ''
    const prevAlias = this.lastObservedDisplayAlias || record.lastDisplayAlias || ''
    const deptChanged = deptKey !== prevDeptKey
    const displayAliasChanged = Boolean(displayAlias) && displayAlias !== prevAlias
    let deptObsRef = record.departmentObservationRef
    const shouldEmit =
      isNewBinding || !deptObsRef || deptChanged || displayAliasChanged || (identityChanged && !record.synced)

    if (shouldEmit) {
      deptObsRef = genDeptObsRef()
      record = {
        ...record,
        lastObservedAt: nowIso,
        departmentObservationRef: deptObsRef,
        lastDeptKey: deptKey,
        ...(displayAlias ? { lastDisplayAlias: displayAlias } : {}),
      }
      this.bindingsCache.set(bindingKey, record)
      await this.storage?.saveBinding(record)

      if (isCurrent()) {
        const obs: IdentityObservationPayload = {
          schemaVersion: 1,
          observationId: genObsId(),
          sourceSystemId,
          subjectRef: record.subjectRef,
          sourceSubjectKey: record.subjectKey,
          keyVersion: record.keyVersion,
          bindingVersion: record.bindingVersion,
          observedAt: nowIso,
          ...(displayAlias ? { displayAlias } : {}),
          protocolCapabilities: this.capabilities,
          departmentObservation: {
            ref: deptObsRef,
            ...(deptResult.sourceDepartmentKey ? { sourceDepartmentKey: deptResult.sourceDepartmentKey } : {}),
            ...(deptResult.deptName ? { deptName: deptResult.deptName } : {}),
            ...(deptResult.deptFullName ? { deptFullName: deptResult.deptFullName } : {}),
            method: deptResult.method,
            observedAt: nowIso,
          },
        }
        await this.storage?.enqueueObservation({
          ...obs,
          enrollmentScope: { organizationId: orgId },
        })
      }
    }

    const localSnapshot: RunIdentitySnapshot = Object.freeze({
      version: 1,
      sourceSystemId,
      subjectRef: record.subjectRef,
      bindingVersion: record.bindingVersion,
      ...(deptObsRef ? { departmentObservationRef: deptObsRef } : {}),
      state: record.synced ? 'resolved' : 'pending_mapping',
      capturedAt: nowIso,
      evidenceSource: 'easy_session',
    })

    // Only publish as the default snapshot if this call is STILL the latest update sequence (R1).
    if (isCurrent()) {
      this.activeIdentityFingerprint = identityFingerprint
      this.lastObservedDeptKey = deptKey
      this.lastObservedDisplayAlias = displayAlias || prevAlias
      this.currentSnapshot = localSnapshot
    }
    return localSnapshot
  }

  resetForTests(): void {
    this.bindingsCache.clear()
    this.deptResolver.invalidate()
    this.currentSnapshot = null
    this.activeConnectionVersion = -1
    this.updateSeq += 1
    this.activeIdentityFingerprint = ''
    this.lastObservedDeptKey = ''
    this.lastObservedDisplayAlias = ''
    this.hasConflict = false
    this.orgIdCache = null
  }
}
