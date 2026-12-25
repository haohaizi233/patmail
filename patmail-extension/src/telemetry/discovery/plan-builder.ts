import { getRuntimeWorkflowRegistry } from '../../workflow/registry/runtime-registry'
import type {
  LegacyWorkflowDeclaration,
  MeasurementDefinition,
  WorkflowMeasurementDescriptor,
  WorkflowRecord,
  WorkflowRegistry,
} from '../../workflow/registry/types'
import { getMeasurementProfile, hasMeasurementProfile } from '../profiles/registry'

export type ResolutionSource = 'workflow' | 'capability' | 'category' | 'default'

export interface TelemetryDiscoveryInput {
  workflowId: string
  categoryId: string
  runtimeType?: 'capability' | 'bridge' | 'standalone'
  operationType?: 'readonly' | 'write' | 'hybrid' | 'unknown'
  capabilities: readonly string[]
  measurement?: WorkflowMeasurementDescriptor
}

export interface ResolvedTelemetryPlan {
  readonly workflowId: string
  readonly categoryId: string
  readonly runtimeType: 'capability' | 'bridge' | 'standalone'
  readonly operationType: 'readonly' | 'write' | 'hybrid' | 'unknown'
  readonly profileId: string
  readonly profileVersion: number
  readonly measurementVersion: number
  readonly lifecycleEnabled: boolean
  readonly stepObservationEnabled: boolean
  readonly apiObservationEnabled: boolean
  readonly businessMeasurementEnabled: boolean
  readonly businessUnit: string
  readonly businessUnitLabel: string
  readonly primaryMetric: string
  readonly metrics: readonly MeasurementDefinition[]
  readonly legacyWorkflowIds: readonly LegacyWorkflowDeclaration[]
  readonly supportedEvents: readonly string[]
  readonly resolutionSource: ResolutionSource
  readonly warnings: readonly string[]
}

export interface WorkflowCatalogSummaryEntry {
  workflowId: string
  displayName: string
  categoryId: string
  measurementProfile: string
  businessUnit: string
  businessUnitLabel: string
  operationType: string
  measurementVersion: number
  source: 'system' | 'custom'
  status: 'active' | 'deprecated' | 'disabled'
}

export interface WorkflowCatalogSummary {
  catalogRevision: string
  extensionVersion: string
  workflows: WorkflowCatalogSummaryEntry[]
}

/** Deterministic capability -> measurement profile mapping (reuses existing & standard capability IDs). */
const CAPABILITY_PROFILE_MAP: Readonly<Record<string, string>> = {
  'cap.easy-query': 'query',
  'records.query': 'query',
  'cap.excel-export': 'report-export',
  'report.export': 'report-export',
  'cap.mismatch-screen': 'validation',
  'cap.proposal-geely': 'business-submit',
  'cap.file-parse-table': 'document-recognition',
  'document.parse': 'document-recognition',
  'file.upload': 'file-upload',
  'file.download': 'file-download',
  'receipt.verify': 'business-submit',
  'mail.draft': 'mail-draft',
  'transfer.plan': 'transfer',
}

/** Deterministic category -> measurement profile fallback. */
const CATEGORY_PROFILE_MAP: Readonly<Record<string, string>> = {
  'official-transfer': 'transfer',
  'mail-processing': 'mail-draft',
  'finance-billing': 'validation',
  'quality-inspection': 'validation',
  'data-analytics': 'report-export',
  'proposal-management': 'business-submit',
  'customer-collaboration': 'file-upload',
  'patent-application': 'business-submit',
  'official-sync': 'composite',
}

const DEFAULT_SUPPORTED_EVENTS: readonly string[] = Object.freeze([
  'workflow.opened',
  'workflow.started',
  'workflow.completed',
  'workflow.failed',
  'workflow.cancelled',
  'workflow.blocked',
  'workflow.interrupted',
  'workflow.resumed',
  'workflow.partially_completed',
  'step.started',
  'step.completed',
  'step.failed',
])

const BUSINESS_ITEM_EVENTS: readonly string[] = Object.freeze([
  'business.item.detected',
  'business.item.processed',
  'business.item.verified',
  'business.item.failed',
  'business.item.skipped',
  'business.item.pending',
  'business.item.unknown',
])

function resolveRuntimeType(input: TelemetryDiscoveryInput): 'capability' | 'bridge' | 'standalone' {
  if (input.measurement?.runtimeType) return input.measurement.runtimeType
  if (input.runtimeType) return input.runtimeType
  if (input.capabilities.length > 0) return 'capability'
  return 'bridge'
}

/**
 * Pure, deterministic discovery resolver with strict priority:
 * 1. Explicit workflow.measurement descriptor
 * 2. Capability standard contract mapping
 * 3. Workflow category default
 * 4. Generic safe fallback (businessMeasurementEnabled: false)
 */
export function resolveTelemetryPlan(input: TelemetryDiscoveryInput): ResolvedTelemetryPlan {
  const warnings: string[] = []
  let profileId = 'generic'
  let resolutionSource: ResolutionSource = 'default'
  const measurement = input.measurement

  if (measurement?.profile && hasMeasurementProfile(measurement.profile)) {
    profileId = measurement.profile
    resolutionSource = 'workflow'
  } else {
    if (measurement?.profile && !hasMeasurementProfile(measurement.profile)) {
      warnings.push(`unknown_measurement_profile:${measurement.profile}`)
    }

    const matchedCapProfiles = [...new Set(
      input.capabilities
        .map(cap => (Object.hasOwn(CAPABILITY_PROFILE_MAP, cap) ? CAPABILITY_PROFILE_MAP[cap] : undefined))
        .filter((p): p is string => Boolean(p))
    )]

    if (matchedCapProfiles.length > 0) {
      // Deterministic priority order: document-recognition / transfer / file-upload / mail-draft / business-submit / validation / report-export / query
      const priorityOrder = ['transfer', 'file-upload', 'file-download', 'document-recognition', 'mail-draft', 'business-submit', 'validation', 'report-export', 'query']
      matchedCapProfiles.sort((a, b) => {
        const ia = priorityOrder.indexOf(a)
        const ib = priorityOrder.indexOf(b)
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
      })
      profileId = matchedCapProfiles[0]
      resolutionSource = 'capability'
      if (matchedCapProfiles.length > 1) {
        warnings.push(`capability_profile_conflict:${matchedCapProfiles.join(',')}`)
      }
    } else if (Object.hasOwn(CATEGORY_PROFILE_MAP, input.categoryId)) {
      profileId = CATEGORY_PROFILE_MAP[input.categoryId]
      resolutionSource = 'category'
    } else {
      warnings.push('untrusted_business_measurement_fallback_generic')
    }
  }

  const profile = getMeasurementProfile(profileId)
  const businessMeasurementEnabled = profile.businessMeasurementEnabled || Boolean(measurement?.unit)
  const businessUnit = measurement?.unit || profile.defaultUnit
  const businessUnitLabel = measurement?.unitLabel || profile.defaultUnitLabel
  const measurementVersion = measurement?.measurementVersion ?? profile.version
  const synthesizedDefault: MeasurementDefinition = Object.freeze({
    metricId: measurement?.primaryMetric || 'default',
    unit: businessUnit,
    unitLabel: businessUnitLabel,
    measurementVersion,
    aggregation: 'sum',
    confirmation: 'not_applicable',
  })
  const metrics: readonly MeasurementDefinition[] = Object.freeze(
    measurement?.metrics && measurement.metrics.length > 0
      ? measurement.metrics.map(m => Object.freeze({ ...m }))
      : [synthesizedDefault],
  )
  const primaryMetric =
    measurement?.primaryMetric && metrics.some(m => m.metricId === measurement.primaryMetric)
      ? measurement.primaryMetric
      : metrics[0].metricId

  const legacyWorkflowIds: readonly LegacyWorkflowDeclaration[] = Object.freeze(
    measurement?.legacyWorkflowIds ? measurement.legacyWorkflowIds.map(item => Object.freeze({ ...item })) : [],
  )

  return Object.freeze({
    workflowId: input.workflowId,
    categoryId: input.categoryId || 'uncategorized',
    runtimeType: resolveRuntimeType(input),
    operationType: input.operationType ?? 'unknown',
    profileId: profile.id,
    profileVersion: profile.version,
    measurementVersion,
    lifecycleEnabled: true,
    stepObservationEnabled: true,
    apiObservationEnabled: true,
    businessMeasurementEnabled,
    businessUnit,
    businessUnitLabel,
    primaryMetric,
    metrics,
    legacyWorkflowIds,
    supportedEvents: businessMeasurementEnabled
      ? Object.freeze([...DEFAULT_SUPPORTED_EVENTS, ...BUSINESS_ITEM_EVENTS])
      : DEFAULT_SUPPORTED_EVENTS,
    resolutionSource,
    warnings: Object.freeze(warnings),
  })
}

export function workflowRecordToDiscoveryInput(record: WorkflowRecord): TelemetryDiscoveryInput {
  return {
    workflowId: record.metadata.id,
    categoryId: record.metadata.categoryId,
    operationType: record.metadata.operationType,
    capabilities: record.entry.requiredCapabilities,
    measurement: record.metadata.measurement,
  }
}

export interface DiscoverySnapshot {
  readonly cacheKey: string
  readonly revision: number
  readonly plans: ReadonlyMap<string, ResolvedTelemetryPlan>
  readonly list: readonly ResolvedTelemetryPlan[]
  readonly registry: WorkflowRegistry
}

let cachedSnapshot: DiscoverySnapshot | null = null
let cachedPolicyRevision = 0
let cachedRegistryRevision = -1
let snapshotCounter = 0
let registrySubscriptionBound = false

function ensureRegistrySubscription(): void {
  if (registrySubscriptionBound) return
  registrySubscriptionBound = true
  getRuntimeWorkflowRegistry().subscribe(() => {
    cachedSnapshot = null
  })
}

export function resetDiscoveryRegistryBindingForTests(): void {
  cachedSnapshot = null
  cachedRegistryRevision = -1
  registrySubscriptionBound = false
}

export function compileDiscoverySnapshot(
  registry: WorkflowRegistry,
  policyRevision = cachedPolicyRevision
): DiscoverySnapshot {
  snapshotCounter += 1
  const plans = new Map<string, ResolvedTelemetryPlan>()
  const list: ResolvedTelemetryPlan[] = []
  for (const record of registry.workflows) {
    const plan = resolveTelemetryPlan(workflowRecordToDiscoveryInput(record))
    plans.set(plan.workflowId, plan)
    list.push(plan)
  }
  const cacheKey = `${registry.workflows.length}:${list.map(p => `${p.workflowId}@${p.profileVersion}.${p.measurementVersion}`).join('|')}:pol=${policyRevision}`
  return Object.freeze({
    cacheKey,
    revision: snapshotCounter,
    plans,
    list: Object.freeze(list),
    registry,
  })
}

export function getDiscoverySnapshot(forceRebuild = false): DiscoverySnapshot {
  ensureRegistrySubscription()
  const regSnap = getRuntimeWorkflowRegistry().getSnapshot()
  if (!cachedSnapshot || forceRebuild || cachedRegistryRevision !== regSnap.revision) {
    cachedRegistryRevision = regSnap.revision
    cachedSnapshot = compileDiscoverySnapshot(regSnap.registry, cachedPolicyRevision)
  }
  return cachedSnapshot
}

export function invalidateDiscoveryCache(policyRevision?: number): void {
  if (typeof policyRevision === 'number') {
    cachedPolicyRevision = policyRevision
  }
  cachedSnapshot = null
}

function shortStableHash(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).toUpperCase().padStart(8, '0').slice(0, 4)
}

function stableCatalogHash(entries: readonly WorkflowCatalogSummaryEntry[]): string {
  const raw = entries
    .map(e => `${e.workflowId}:${e.displayName}:${e.categoryId}:${e.measurementProfile}:${e.businessUnit}:${e.measurementVersion}:${e.status}`)
    .sort()
    .join('|')
  let hash = 0x811c9dc5
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `catalog-${entries.length}-${(hash >>> 0).toString(16)}`
}

export function buildWorkflowCatalogSummary(
  registry: WorkflowRegistry = getDiscoverySnapshot().registry,
  extensionVersion = '2.0.0',
  options?: { allowCustomDisplayName?: boolean }
): WorkflowCatalogSummary {
  const workflows: WorkflowCatalogSummaryEntry[] = registry.workflows.map(record => {
    const plan = resolveTelemetryPlan(workflowRecordToDiscoveryInput(record))
    const rawName = record.metadata.title || record.metadata.id
    const safeDisplayName =
      record.metadata.source === 'custom' && options?.allowCustomDisplayName !== true
        ? `自定义工作流 ${shortStableHash(record.metadata.id)}`
        : rawName.slice(0, 80)
    return {
      workflowId: record.metadata.id,
      displayName: safeDisplayName,
      categoryId: record.metadata.categoryId,
      measurementProfile: plan.profileId,
      businessUnit: plan.businessUnit,
      businessUnitLabel: plan.businessUnitLabel,
      operationType: record.metadata.operationType,
      measurementVersion: plan.measurementVersion,
      source: record.metadata.source,
      status: record.metadata.recommendation.lifecycle,
    }
  })
  return {
    catalogRevision: stableCatalogHash(workflows),
    extensionVersion,
    workflows,
  }
}
