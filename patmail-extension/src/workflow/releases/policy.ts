// Independent, versioned, default-deny ReleaseEligibilityPolicy for Phase 14.9.
// Keyed strictly by exact (capabilityId, capabilityVersion).
// Never admits by display name, workflow ID, graph color, supportsDryRun, or operationType alone.

import type { CapabilityDefinition } from '../capabilities/types'
import { computeReleasePolicyDigest } from './codec'
import {
  RELEASE_MATRIX_VERSION,
  RELEASE_POLICY_VERSION,
  type EffectVerificationLevel,
  type ReleaseEffectKind,
  type ReleaseSandboxMode,
} from './contracts'

export type ReleaseCapabilityPolicyDecision =
  | 'eligible'
  | 'eligible_with_manual_semantics'
  | 'blocked'

export interface ReleasePolicyEntry {
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly mode: ReleaseSandboxMode
  readonly decision: ReleaseCapabilityPolicyDecision
  readonly blockCode?: string
  readonly effectSet: readonly ReleaseEffectKind[]
  readonly verificationLevel: EffectVerificationLevel
  readonly requiredPermissionCategories: readonly string[]
  readonly requiresExtraAudit: boolean
  readonly rejectsDefaultTrueConfirmed?: boolean
  readonly evidenceRef: string
  readonly reason: string
}

export interface ReleaseEligibilityPolicySnapshot {
  readonly policyVersion: string
  readonly matrixVersion: string
  readonly defaultDecision: 'deny'
  readonly policyDigest: string
  readonly entries: readonly ReleasePolicyEntry[]
}

export const DEFAULT_RELEASE_POLICY_ENTRIES: readonly ReleasePolicyEntry[] = [
  {
    capabilityId: 'file.parse-table',
    capabilityVersion: 1,
    mode: 'pure-local',
    decision: 'eligible',
    effectSet: ['pure-computation'],
    verificationLevel: 'verified_by_code_and_test',
    requiredPermissionCategories: [],
    requiresExtraAudit: false,
    evidenceRef: 'tests/unit/workflow-releases/releases-policy-eligibility.test.ts#A03',
    reason: '纯本地表格/CSV 解析，已验证输入边界、危险表头拒绝与输出结构。',
  },
  {
    capabilityId: 'data.filter-records',
    capabilityVersion: 1,
    mode: 'pure-local',
    decision: 'eligible',
    effectSet: ['pure-computation'],
    verificationLevel: 'verified_by_code_and_test',
    requiredPermissionCategories: [],
    requiresExtraAudit: false,
    evidenceRef: 'tests/unit/workflow-releases/releases-policy-eligibility.test.ts#A03',
    reason: '纯本地记录过滤，区分缺失与 0/false/空串，无外部副作用。',
  },
  {
    capabilityId: 'data.deduplicate-records',
    capabilityVersion: 1,
    mode: 'pure-local',
    decision: 'eligible',
    effectSet: ['pure-computation'],
    verificationLevel: 'verified_by_code_and_test',
    requiredPermissionCategories: [],
    requiresExtraAudit: false,
    evidenceRef: 'tests/unit/workflow-releases/releases-policy-eligibility.test.ts#A03',
    reason: '纯本地记录去重，稳定保序，受资源预算约束。',
  },
  {
    capabilityId: 'manual.confirm',
    capabilityVersion: 1,
    mode: 'manual-pause',
    decision: 'eligible_with_manual_semantics',
    effectSet: ['manual-confirmation'],
    verificationLevel: 'verified_by_code_and_test',
    requiredPermissionCategories: ['human:confirm'],
    requiresExtraAudit: false,
    rejectsDefaultTrueConfirmed: true,
    evidenceRef: 'tests/unit/workflow-releases/releases-policy-eligibility.test.ts#A08',
    reason: '需呈现真实人工确认语义；严禁采纳注册表默认 confirmed=true 充当生产确认。',
  },
  {
    capabilityId: 'easy.query-records',
    capabilityVersion: 1,
    mode: 'fixture',
    decision: 'blocked',
    blockCode: 'RELEASE_FIXTURE_ONLY_BLOCKED',
    effectSet: ['fixture-read', 'business-read', 'network', 'credential-access'],
    verificationLevel: 'declared_only',
    requiredPermissionCategories: ['easy:read'],
    requiresExtraAudit: true,
    evidenceRef: 'tests/unit/workflow-releases/releases-policy-eligibility.test.ts#A07',
    reason: '合成夹具仅能证明结构，无真实知易通接口行为证据；需额外业务审计，本期阻断。',
  },
  {
    capabilityId: 'excel.export-sheet',
    capabilityVersion: 1,
    mode: 'artifact-preview',
    decision: 'blocked',
    blockCode: 'RELEASE_ARTIFACT_PREVIEW_BLOCKED',
    effectSet: ['artifact-preview', 'artifact-bytes', 'download'],
    verificationLevel: 'verified_by_code_and_test',
    requiredPermissionCategories: ['artifact:export'],
    requiresExtraAudit: true,
    evidenceRef: 'tests/unit/workflow-releases/releases-policy-eligibility.test.ts#A07',
    reason: '虽声明为 pure，实际运行生成 XLSX 字节；预览不等价真实产物与下载，本期阻断。',
  },
  {
    capabilityId: 'file.extract-wenhao',
    capabilityVersion: 1,
    mode: 'disabled',
    decision: 'blocked',
    blockCode: 'RELEASE_CAPABILITY_UNCOVERED',
    effectSet: ['unknown'],
    verificationLevel: 'unverified',
    requiredPermissionCategories: [],
    requiresExtraAudit: true,
    evidenceRef: 'docs/knowledge-ocean/contracts/phase14-9-releases.md#4',
    reason: '尚未纳入受控试运行与资格审核覆盖，默认阻断。',
  },
  {
    capabilityId: 'proposal.parse-geely',
    capabilityVersion: 1,
    mode: 'disabled',
    decision: 'blocked',
    blockCode: 'RELEASE_CAPABILITY_UNCOVERED',
    effectSet: ['unknown'],
    verificationLevel: 'unverified',
    requiredPermissionCategories: [],
    requiresExtraAudit: true,
    evidenceRef: 'docs/knowledge-ocean/contracts/phase14-9-releases.md#4',
    reason: '尚未纳入受控试运行与资格审核覆盖，默认阻断。',
  },
]

const FORBIDDEN_OPERATION_TYPES = new Set(['write', 'internal', 'coupled', 'restricted'])
const BLOCKING_EFFECTS = new Set<ReleaseEffectKind>([
  'unknown',
  'business-write',
  'filesystem',
  'download',
  'external-notify',
  'artifact-bytes',
  'credential-access',
  'network',
  'fixture-read',
  'artifact-preview',
])

export function getReleaseEligibilityPolicy(options?: {
  policyVersion?: string
  matrixVersion?: string
  entries?: readonly ReleasePolicyEntry[]
}): ReleaseEligibilityPolicySnapshot {
  const policyVersion = options?.policyVersion ?? RELEASE_POLICY_VERSION
  const matrixVersion = options?.matrixVersion ?? RELEASE_MATRIX_VERSION
  const entries = (options?.entries ?? DEFAULT_RELEASE_POLICY_ENTRIES).map(entry => ({
    ...entry,
    effectSet: [...entry.effectSet],
    requiredPermissionCategories: [...entry.requiredPermissionCategories],
  }))
  const policyDigest = computeReleasePolicyDigest({
    policyVersion,
    matrixVersion,
    defaultDecision: 'deny',
    entries,
  })
  return {
    policyVersion,
    matrixVersion,
    defaultDecision: 'deny',
    policyDigest,
    entries,
  }
}

export type EvaluateReleaseCapabilityResult =
  | {
      readonly eligible: true
      readonly entry: ReleasePolicyEntry
    }
  | {
      readonly eligible: false
      readonly code: string
      readonly mode: ReleaseSandboxMode
      readonly effectSet: readonly ReleaseEffectKind[]
      readonly verificationLevel: EffectVerificationLevel
      readonly requiresExtraAudit: boolean
      readonly evidenceRef: string
      readonly reason: string
    }

/**
 * Default-deny evaluation requiring EXACT version equality:
 * stepVersion === entry.capabilityVersion === registryCap.version
 */
export function evaluateReleaseCapability(
  capabilityId: string,
  capabilityVersion: number,
  registryCap: CapabilityDefinition | undefined,
  policy: ReleaseEligibilityPolicySnapshot = getReleaseEligibilityPolicy(),
): EvaluateReleaseCapabilityResult {
  if (!registryCap) {
    return {
      eligible: false,
      code: 'RELEASE_CAPABILITY_UNKNOWN',
      mode: 'disabled',
      effectSet: ['unknown'],
      verificationLevel: 'unverified',
      requiresExtraAudit: true,
      evidenceRef: 'policy:default-deny',
      reason: `能力 ${capabilityId}@v${capabilityVersion} 不在权威能力注册表中，默认拒绝。`,
    }
  }
  if (capabilityVersion !== registryCap.version) {
    return {
      eligible: false,
      code: 'RELEASE_CAPABILITY_VERSION_MISMATCH',
      mode: 'disabled',
      effectSet: ['unknown'],
      verificationLevel: 'unverified',
      requiresExtraAudit: true,
      evidenceRef: 'policy:exact-version',
      reason: `能力 ${capabilityId} 要求精确版本匹配（设计为 v${capabilityVersion}，权威注册表为 v${registryCap.version}），已阻断。`,
    }
  }
  if (FORBIDDEN_OPERATION_TYPES.has(String(registryCap.operationType))) {
    return {
      eligible: false,
      code: 'RELEASE_FORBIDDEN_OPERATION_TYPE',
      mode: 'disabled',
      effectSet: ['unknown'],
      verificationLevel: 'unverified',
      requiresExtraAudit: true,
      evidenceRef: 'policy:op-type-guard',
      reason: `能力 ${capabilityId}@v${capabilityVersion} 的操作类型（${String(registryCap.operationType)}）不允许进入候选审核。`,
    }
  }

  const entry = policy.entries.find(
    item => item.capabilityId === capabilityId && item.capabilityVersion === capabilityVersion,
  )
  if (!entry) {
    return {
      eligible: false,
      code: 'RELEASE_CAPABILITY_UNAUDITED',
      mode: 'disabled',
      effectSet: ['unknown'],
      verificationLevel: 'unverified',
      requiresExtraAudit: true,
      evidenceRef: 'policy:default-deny',
      reason: `能力 ${capabilityId}@v${capabilityVersion} 未在生产资格策略（${policy.policyVersion}）中登记，默认拒绝。`,
    }
  }
  if (entry.decision === 'blocked') {
    return {
      eligible: false,
      code: entry.blockCode ?? 'RELEASE_CAPABILITY_BLOCKED',
      mode: entry.mode,
      effectSet: entry.effectSet,
      verificationLevel: entry.verificationLevel,
      requiresExtraAudit: entry.requiresExtraAudit,
      evidenceRef: entry.evidenceRef,
      reason: entry.reason,
    }
  }
  if (entry.verificationLevel !== 'verified_by_code_and_test') {
    return {
      eligible: false,
      code: 'RELEASE_EFFECT_UNVERIFIED',
      mode: entry.mode,
      effectSet: entry.effectSet,
      verificationLevel: entry.verificationLevel,
      requiresExtraAudit: true,
      evidenceRef: entry.evidenceRef,
      reason: `能力 ${capabilityId}@v${capabilityVersion} 的副作用尚未经代码及测试核验，默认阻断。`,
    }
  }
  if (entry.effectSet.some(eff => BLOCKING_EFFECTS.has(eff))) {
    return {
      eligible: false,
      code: 'RELEASE_EFFECT_BLOCKED',
      mode: entry.mode,
      effectSet: entry.effectSet,
      verificationLevel: entry.verificationLevel,
      requiresExtraAudit: true,
      evidenceRef: entry.evidenceRef,
      reason: `能力 ${capabilityId}@v${capabilityVersion} 存在受阻副作用，无法通过候选资格审核。`,
    }
  }
  return { eligible: true, entry }
}

export interface PolicyReconciliationEntry {
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly capabilityName: string
  readonly operationType: string
  readonly auditStatus: 'eligible' | 'eligible_with_manual_semantics' | 'blocked' | 'unaudited'
  readonly mode: ReleaseSandboxMode
  readonly effectSet: readonly ReleaseEffectKind[]
  readonly verificationLevel: EffectVerificationLevel
  readonly requiresExtraAudit: boolean
  readonly reason: string
  readonly evidenceRef: string
}

export interface PolicyReconciliationReport {
  readonly policyVersion: string
  readonly policyDigest: string
  readonly matrixVersion: string
  readonly totalCatalogCapabilities: number
  readonly eligibleCount: number
  readonly blockedCount: number
  readonly unauditedCount: number
  readonly entries: readonly PolicyReconciliationEntry[]
}

/** Dynamic catalog reconciliation flagging any unregistered/new capability as unaudited. */
export function reconcileReleasePolicyWithCatalog(
  catalogCapabilities: readonly CapabilityDefinition[],
  policy: ReleaseEligibilityPolicySnapshot = getReleaseEligibilityPolicy(),
): PolicyReconciliationReport {
  let eligibleCount = 0
  let blockedCount = 0
  let unauditedCount = 0

  const entries: PolicyReconciliationEntry[] = catalogCapabilities.map(cap => {
    const policyEntry = policy.entries.find(
      item => item.capabilityId === cap.id && item.capabilityVersion === cap.version,
    )
    if (!policyEntry) {
      unauditedCount += 1
      return {
        capabilityId: cap.id,
        capabilityVersion: cap.version,
        capabilityName: cap.title,
        operationType: String(cap.operationType),
        auditStatus: 'unaudited',
        mode: 'disabled',
        effectSet: ['unknown'],
        verificationLevel: 'unverified',
        requiresExtraAudit: true,
        reason: '未经审核（默认拒绝）',
        evidenceRef: 'policy:default-deny',
      }
    }
    if (policyEntry.decision === 'blocked') blockedCount += 1
    else eligibleCount += 1
    return {
      capabilityId: cap.id,
      capabilityVersion: cap.version,
      capabilityName: cap.title,
      operationType: String(cap.operationType),
      auditStatus: policyEntry.decision,
      mode: policyEntry.mode,
      effectSet: policyEntry.effectSet,
      verificationLevel: policyEntry.verificationLevel,
      requiresExtraAudit: policyEntry.requiresExtraAudit,
      reason: policyEntry.reason,
      evidenceRef: policyEntry.evidenceRef,
    }
  })

  return {
    policyVersion: policy.policyVersion,
    policyDigest: policy.policyDigest,
    matrixVersion: policy.matrixVersion,
    totalCatalogCapabilities: catalogCapabilities.length,
    eligibleCount,
    blockedCount,
    unauditedCount,
    entries,
  }
}
