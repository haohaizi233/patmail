// Read-only adapter linking the single source of truth CAPABILITY_DEFINITIONS
// to the active Knowledge Ocean domain view (without modifying projection or graph).
// Zero DOM, Vue, Three.js, storage, execution, or Chrome API imports.

import { listCapabilities } from '../../workflow/capabilities/registry'
import type { CapabilityDefinition, CapabilityParameterSchema } from '../../workflow/capabilities/types'
import type { OceanDomainView } from '../ocean-domain-view.mjs'
import type {
  CapabilityCatalogEntry,
  CapabilityCatalogIndex,
  CapabilityFilterMode,
  CapabilityPortDescriptor,
  CapabilitySchemaDivergence,
  CapabilityVersionStatus,
  CompositionDiagnostic,
} from './types'

export const COMPOSITION_RULES_VERSION = '14.5.0-composition-v1'

const UNBOUND_LABEL = '当前静态图未发现已声明绑定'
const BOUND_PREFIX = '已声明绑定'

const OPERATION_BLOCKED_TYPES = new Set(['write', 'internal'])

export function normalizeCapabilityGraphId(rawId: string): string {
  const trimmed = String(rawId ?? '').trim()
  if (!trimmed) return ''
  return trimmed.startsWith('capability:') ? trimmed : `capability:${trimmed}`
}

export function bareCapabilityId(rawId: string): string {
  const trimmed = String(rawId ?? '').trim()
  return trimmed.startsWith('capability:') ? trimmed.slice('capability:'.length) : trimmed
}

function compareStable(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function describeConstraints(schema: CapabilityParameterSchema): string | undefined {
  const c = schema.constraints
  if (!c) return undefined
  const parts: string[] = []
  if (c.min !== undefined) parts.push(`最小值 ${c.min}`)
  if (c.max !== undefined) parts.push(`最大值 ${c.max}`)
  if (c.minLength !== undefined) parts.push(`最短 ${c.minLength} 字`)
  if (c.maxLength !== undefined) parts.push(`最长 ${c.maxLength} 字`)
  if (c.pattern) parts.push('含格式约束')
  return parts.length > 0 ? parts.join('，') : undefined
}

function toParamPort(schema: CapabilityParameterSchema): CapabilityPortDescriptor {
  return {
    key: schema.key,
    label: schema.label,
    description: schema.description,
    type: schema.type,
    required: Boolean(schema.required),
    readonly: Boolean(schema.readonly),
    allowOverride: schema.allowOverride !== false,
    hasDefaultValue: schema.defaultValue !== undefined,
    ...(schema.defaultValue !== undefined ? { defaultValueType: Array.isArray(schema.defaultValue) ? 'array' : typeof schema.defaultValue } : {}),
    ...(schema.options ? { optionValues: schema.options.map(o => o.value) } : {}),
    ...(describeConstraints(schema) ? { constraintsSummary: describeConstraints(schema) } : {}),
  }
}

function detectSchemaDivergences(cap: CapabilityDefinition): CapabilitySchemaDivergence[] {
  const out: CapabilitySchemaDivergence[] = []
  const inputKeys = new Set(Object.keys(cap.inputSchema ?? {}))
  const paramByKey = new Map(cap.parameterSchema.map(p => [p.key, p]))
  for (const key of inputKeys) {
    const param = paramByKey.get(key)
    if (!param) {
      out.push({
        kind: 'input_only_key',
        key,
        inputType: cap.inputSchema[key],
        note: `inputSchema 声明了 ${key}（${cap.inputSchema[key]}），但 parameterSchema 未接受该键；绑定时以 parameterSchema 为准。`,
      })
    } else if (cap.inputSchema[key] && cap.inputSchema[key] !== param.type) {
      out.push({
        kind: 'type_mismatch',
        key,
        inputType: cap.inputSchema[key],
        parameterType: param.type,
        note: `${key} 在 inputSchema 为 ${cap.inputSchema[key]}，但在 parameterSchema 为 ${param.type}。`,
      })
    }
  }
  for (const p of cap.parameterSchema) {
    if (!inputKeys.has(p.key) && p.type === 'array') {
      out.push({
        kind: 'parameter_only_key',
        key: p.key,
        parameterType: p.type,
        note: `parameterSchema 接受 ${p.key}（${p.type}），但 inputSchema 未单独列出。`,
      })
    }
  }
  return out
}

function buildBoundaryNotes(cap: CapabilityDefinition, divergences: readonly CapabilitySchemaDivergence[]): string[] {
  const notes: string[] = []
  if (cap.operationType === 'manual') {
    notes.push('人工确认步骤：即使参数存在默认值 true，预演也不会将其视为已完成人工确认。')
  }
  if (cap.operationType === 'readonly') {
    notes.push('只读能力：预演阶段不访问任何业务站点或在线数据；当前实现仅处理传入的记录集。')
  }
  if (OPERATION_BLOCKED_TYPES.has(cap.operationType)) {
    notes.push(`操作类型为 ${cap.operationType}，默认禁止加入可确认预演路径。`)
  }
  if (cap.maturity === 'restricted') {
    notes.push('成熟度为 restricted，禁止加入预演。')
  } else if (cap.maturity === 'adaptable' || cap.maturity === 'coupled') {
    notes.push(`成熟度为 ${cap.maturity}，连接前需人工核对额外适配与耦合约束。`)
  }
  if (Object.values(cap.outputSchema ?? {}).includes('array')) {
    notes.push('输出数组在静态阶段仅证明容器类型，未声明行内对象字段时须人工确认下游所需字段。')
  }
  if (Object.values(cap.outputSchema ?? {}).includes('artifactRef')) {
    notes.push('仅声明产物引用类型（artifactRef），预演不会生成或下载任何文件。')
  }
  for (const d of divergences) {
    notes.push(d.note)
  }
  return notes
}

function computeRegistrySignature(caps: readonly CapabilityDefinition[]): string {
  return caps
    .map(c => `${c.id}@${c.version}:${c.operationType}:${c.maturity}:${Object.keys(c.outputSchema ?? {}).sort().join(',')}`)
    .sort(compareStable)
    .join('|')
}

export interface BuildCapabilityCatalogOptions {
  capabilities?: readonly CapabilityDefinition[]
  domainView?: OceanDomainView | null
}

export function buildCapabilityCatalog(options: BuildCapabilityCatalogOptions = {}): CapabilityCatalogIndex {
  const rawCaps = options.capabilities ?? listCapabilities()
  const domainView = options.domainView ?? null
  const projection = domainView?.projection ?? null
  const diagnostics: CompositionDiagnostic[] = []
  const byCapabilityId = new Map<string, CapabilityCatalogEntry>()
  const byGraphNodeId = new Map<string, CapabilityCatalogEntry>()

  // Collect graph capability nodes & unbound entries without mutating projection
  const visibleNodeById = new Map<string, Record<string, unknown>>()
  for (const n of projection?.visibleNodes ?? []) {
    if (n.kind === 'capability') {
      visibleNodeById.set(n.id, n as unknown as Record<string, unknown>)
    }
  }
  const unboundById = new Map<string, Record<string, unknown>>()
  for (const u of projection?.unboundCapabilities ?? []) {
    const rec = u as unknown as Record<string, unknown>
    const rawId = typeof rec.id === 'string' ? rec.id : typeof rec.capabilityId === 'string' ? rec.capabilityId : ''
    if (rawId) unboundById.set(normalizeCapabilityGraphId(rawId), rec)
  }

  const seenCapIds = new Set<string>()
  const entries: CapabilityCatalogEntry[] = []

  for (const cap of rawCaps) {
    const bareId = bareCapabilityId(cap.id)
    if (seenCapIds.has(bareId)) {
      diagnostics.push({
        code: 'DUPLICATE_CAPABILITY_ID',
        level: 'error',
        message: `注册表中存在重复能力 ID：${bareId}`,
        remedy: '请在 CAPABILITY_DEFINITIONS 中确保每个能力 ID 唯一。',
      })
      continue
    }
    seenCapIds.add(bareId)

    const graphNodeId = normalizeCapabilityGraphId(bareId)
    const graphNode = visibleNodeById.get(graphNodeId) ?? null
    const unboundRec = unboundById.get(graphNodeId) ?? null
    const inProjection = Boolean(graphNode)
    const inGraph = Boolean(graphNode || unboundRec)
    const rawGraphVer =
      typeof graphNode?.version === 'number'
        ? graphNode.version
        : typeof unboundRec?.version === 'number'
          ? unboundRec.version
          : null

    let versionStatus: CapabilityVersionStatus = 'undeclared_in_graph'
    if (rawGraphVer !== null) {
      if (rawGraphVer === cap.version) {
        versionStatus = 'matched'
      } else {
        versionStatus = 'mismatch'
        diagnostics.push({
          code: 'CAPABILITY_VERSION_MISMATCH',
          level: 'warning',
          message: `能力「${cap.title}」（${bareId}）注册表版本 v${cap.version} 与图节点声明版本 v${rawGraphVer} 不一致`,
          remedy: '请重新扫描图谱快照或核对能力契约版本。',
        })
      }
    }

    const assetIndexEntry = projection?.assetIndex?.[graphNodeId]
    const workflowIds = [...(assetIndexEntry?.reverseWorkflowIds ?? [])].sort(compareStable)
    const declaredBindingCount = workflowIds.length
    const bindingStatusLabel =
      declaredBindingCount > 0 ? `${BOUND_PREFIX} ${declaredBindingCount} 个工作流` : UNBOUND_LABEL

    const divergences = detectSchemaDivergences(cap)
    const boundaryNotes = buildBoundaryNotes(cap, divergences)
    const isRestrictedOrBlocked =
      OPERATION_BLOCKED_TYPES.has(cap.operationType) || cap.maturity === 'restricted'
    const needsHumanReview =
      cap.operationType === 'manual' ||
      cap.maturity === 'adaptable' ||
      cap.maturity === 'coupled' ||
      cap.requiredContext.length > 0 ||
      cap.requiredPermissions.length > 0

    const requiredInputs: CapabilityPortDescriptor[] = []
    const optionalParameters: CapabilityPortDescriptor[] = []
    const paramByKey = new Map<string, CapabilityParameterSchema>()
    for (const p of cap.parameterSchema) {
      paramByKey.set(p.key, p)
      if (p.required && p.defaultValue === undefined) {
        requiredInputs.push(toParamPort(p))
      } else {
        optionalParameters.push(toParamPort(p))
      }
    }

    const outputs: CapabilityPortDescriptor[] = []
    const outputTypeByKey = new Map<string, string>()
    for (const [key, type] of Object.entries(cap.outputSchema ?? {})) {
      outputTypeByKey.set(key, type)
      outputs.push({
        key,
        label: key,
        description: `输出端口（${type}）`,
        type,
        required: false,
        readonly: true,
        allowOverride: false,
        hasDefaultValue: false,
      })
    }

    const evidenceIds: string[] = Array.isArray(graphNode?.evidenceIds)
      ? (graphNode.evidenceIds as string[])
      : []

    const entry: CapabilityCatalogEntry = {
      capabilityId: bareId,
      graphNodeId,
      title: cap.title,
      description: cap.description,
      categoryId: cap.categoryId,
      version: cap.version,
      graphVersion: rawGraphVer,
      versionStatus,
      operationType: cap.operationType,
      maturity: cap.maturity,
      inRegistry: true,
      inGraph,
      inProjection,
      connectable: !isRestrictedOrBlocked,
      declaredBindingCount,
      declaredWorkflowIds: workflowIds,
      bindingStatusLabel,
      requiredInputs,
      optionalParameters,
      outputs,
      inputSchemaKeys: Object.keys(cap.inputSchema ?? {}),
      schemaDivergences: divergences,
      requiredContext: [...cap.requiredContext],
      requiredPermissions: [...cap.requiredPermissions],
      supportsDryRun: Boolean(cap.supportsDryRun),
      boundaryNotes,
      needsHumanReview,
      isRestrictedOrBlocked,
      evidenceIds,
      definition: cap,
      parameterByKey: paramByKey,
      outputTypeByKey,
    }
    entries.push(entry)
    byCapabilityId.set(bareId, entry)
    byGraphNodeId.set(graphNodeId, entry)
  }

  // Surface graph capability nodes that lack a registry definition (non-connectable!)
  const graphCapIds = new Set([...visibleNodeById.keys(), ...unboundById.keys()])
  for (const graphNodeId of [...graphCapIds].sort(compareStable)) {
    if (byGraphNodeId.has(graphNodeId)) continue
    const bareId = bareCapabilityId(graphNodeId)
    const graphNode = visibleNodeById.get(graphNodeId) ?? unboundById.get(graphNodeId)
    const rawTitle = typeof graphNode?.label === 'string' && graphNode.label ? graphNode.label : bareId
    const entry: CapabilityCatalogEntry = {
      capabilityId: bareId,
      graphNodeId,
      title: rawTitle,
      description: '图谱中存在该节点，但当前能力注册表缺少对应定义，禁止连线。',
      categoryId: typeof graphNode?.categoryId === 'string' ? graphNode.categoryId : '',
      version: null,
      graphVersion: typeof graphNode?.version === 'number' ? graphNode.version : null,
      versionStatus: 'missing_definition',
      operationType: null,
      maturity: null,
      inRegistry: false,
      inGraph: true,
      inProjection: visibleNodeById.has(graphNodeId),
      connectable: false,
      declaredBindingCount: 0,
      declaredWorkflowIds: [],
      bindingStatusLabel: UNBOUND_LABEL,
      requiredInputs: [],
      optionalParameters: [],
      outputs: [],
      inputSchemaKeys: [],
      schemaDivergences: [],
      requiredContext: [],
      requiredPermissions: [],
      supportsDryRun: false,
      boundaryNotes: ['注册表中未找到该能力定义，仅作只读显示，不能加入预演或建立连线。'],
      needsHumanReview: true,
      isRestrictedOrBlocked: true,
      evidenceIds: Array.isArray(graphNode?.evidenceIds) ? (graphNode.evidenceIds as string[]) : [],
      definition: null,
      parameterByKey: new Map(),
      outputTypeByKey: new Map(),
    }
    diagnostics.push({
      code: 'MISSING_CAPABILITY_DEFINITION',
      level: 'warning',
      message: `图节点 ${graphNodeId} 未在 CAPABILITY_DEFINITIONS 中找到对应定义`,
      remedy: '请在能力注册表中补齐定义或移除过期图节点。',
    })
    entries.push(entry)
    byCapabilityId.set(bareId, entry)
    byGraphNodeId.set(graphNodeId, entry)
  }

  entries.sort((a, b) => compareStable(a.capabilityId, b.capabilityId))

  const sourceDigest = projection?.sourceDigest ?? ''
  const contentId = domainView?.manifest?.contentId ?? ''
  const view = domainView?.manifest?.view ?? 'none'
  const registrySignature = computeRegistrySignature(rawCaps)
  const cacheKey = `${COMPOSITION_RULES_VERSION}|${view}|${contentId}|${sourceDigest}|${registrySignature}`

  return {
    rulesVersion: COMPOSITION_RULES_VERSION,
    registrySignature,
    sourceDigest,
    contentId,
    view,
    cacheKey,
    entries,
    byCapabilityId,
    byGraphNodeId,
    diagnostics,
  }
}

export function searchCapabilityCatalog(
  entries: readonly CapabilityCatalogEntry[],
  options: { query?: string; filter?: CapabilityFilterMode } = {},
): CapabilityCatalogEntry[] {
  const q = String(options.query ?? '').trim().toLowerCase()
  const filter = options.filter ?? 'all'

  return entries
    .filter(entry => {
      if (filter === 'declared' && entry.declaredBindingCount === 0) return false
      if (filter === 'undeclared' && entry.declaredBindingCount > 0) return false
      if (filter === 'manual' && !entry.needsHumanReview) return false
      if (filter === 'restricted' && !entry.isRestrictedOrBlocked) return false
      if (!q) return true
      const haystacks = [
        entry.capabilityId,
        entry.title,
        entry.description,
        entry.categoryId,
        ...entry.requiredInputs.map(p => `${p.key} ${p.label}`),
        ...entry.optionalParameters.map(p => `${p.key} ${p.label}`),
        ...entry.outputs.map(p => p.key),
      ]
      return haystacks.some(h => h.toLowerCase().includes(q))
    })
    .sort((a, b) => compareStable(a.capabilityId, b.capabilityId))
}
