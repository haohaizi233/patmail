import { isRecord } from '../../shared/guards'
import { isWorkflowRoleId, normalizeRoleId, roleLabel, type WorkflowRoleId } from '../registry/taxonomy'
import type { WorkflowOperationType, WorkflowRegistry, WorkflowSource } from '../registry/types'
import type { WorkflowOceanIconId, WorkflowOceanTone } from '../registry/presentation-types'
import {
  WORKSPACE_TEMPLATE_SCHEMA_VERSION,
  WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2,
  type DefaultPinPolicy,
  type PinUpdatePolicy,
  type TemplateDynamicRules,
  type TemplateLandingView,
  type TemplateLayout,
  type TemplateMode,
  type TemplateReferenceReport,
  type TemplateSortMode,
  type TemplateSource,
  type TemplateUpdatePolicy,
  type TemplateValidationIssue,
  type WorkspaceTemplate,
} from './types'

export const TEMPLATE_MAX_IMPORT_BYTES = 2 * 1024 * 1024
export const SAFE_TEMPLATE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,63}$/

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const FORBIDDEN_SECRET_KEYS = new Set([
  'cookie',
  'cookies',
  'token',
  'accessToken',
  'refreshToken',
  'apiKey',
  'authorization',
  'password',
  'secret',
  'usageStatistics',
  'recentWorkflowIds',
  'userScope',
])

const VALID_ICONS = new Set<WorkflowOceanIconId>([
  'pct-bell',
  'pct-layers',
  'file-folder',
  'filing-export',
  'hague-globe',
  'jihua-flask',
  'billing-coins',
  'pct-cloud',
  'fee-shield',
  'custom-crystal',
])

const VALID_TONES = new Set<WorkflowOceanTone>([
  'rose',
  'sky',
  'lilac',
  'peach',
  'lavender',
  'champagne',
  'sakura',
  'glacier',
  'starlight',
  'prism',
])

const VALID_LANDING_VIEWS = new Set<TemplateLandingView>(['workspace', 'classic', 'all', 'favorites'])
const VALID_MODES = new Set<TemplateMode>(['snapshot', 'dynamic'])
const VALID_SOURCES = new Set<TemplateSource>(['system', 'custom', 'imported'])
const VALID_SORT_MODES = new Set<TemplateSortMode>(['personal', 'name', 'default'])
const VALID_UPDATE_POLICIES = new Set<TemplateUpdatePolicy>(['follow', 'manual', 'frozen'])
const VALID_DEFAULT_PIN_POLICIES = new Set<DefaultPinPolicy>(['ranked', 'explicit-only', 'none'])
const VALID_PIN_UPDATE_POLICIES = new Set<PinUpdatePolicy>(['preserve-and-fill', 'recalculate', 'manual'])
const VALID_OP_TYPES = new Set<WorkflowOperationType>(['readonly', 'write', 'hybrid', 'unknown'])
const VALID_WF_SOURCES = new Set<WorkflowSource>(['system', 'custom'])

export function isSafeTemplateId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_TEMPLATE_ID_RE.test(value) && !FORBIDDEN_PROTO_KEYS.has(value)
}

export function defaultTemplateLayout(): TemplateLayout {
  return {
    preferredLandingView: 'workspace',
    categoryOrder: [],
    hiddenCategoryIds: [],
    workflowOrderByCategory: {},
    flatWorkflowOrder: [],
    pinnedWorkflowIds: [],
    favoriteWorkflowIds: [],
    favoriteOrder: [],
    hiddenWorkflowIds: [],
    showRecent: false,
    showRecommendations: false,
  }
}

export function defaultDynamicRules(): TemplateDynamicRules {
  return {
    categoryIds: [],
    customerIds: [],
    applicableRoles: [],
    platforms: [],
    tags: [],
    patentTypes: [],
    operationTypes: [],
    sources: [],
    includeWorkflowIds: [],
    excludeWorkflowIds: [],
    pinnedWorkflowIds: [],
    defaultSort: 'personal',
  }
}

export function scanForbiddenKeys(value: unknown, path = '$', issues: TemplateValidationIssue[] = []): TemplateValidationIssue[] {
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanForbiddenKeys(item, `${path}[${index}]`, issues))
    return issues
  }
  if (!isRecord(value)) return issues
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_SECRET_KEYS.has(key)) {
      issues.push({
        path: `${path}.${key}`,
        code: 'FORBIDDEN_KEY',
        message: `检测到禁止导入的敏感或保留字段：${key}`,
      })
    }
    scanForbiddenKeys(value[key], `${path}.${key}`, issues)
  }
  return issues
}

function cleanStringList(value: unknown, maxLen = 100, limit = 512): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim().slice(0, maxLen)
    if (!trimmed || FORBIDDEN_PROTO_KEYS.has(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= limit) break
  }
  return out
}

function cleanSafeIdList(value: unknown, limit = 512): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!isSafeTemplateId(item) || seen.has(item)) continue
    seen.add(item)
    out.push(item)
    if (out.length >= limit) break
  }
  return out
}

export function normalizeTemplateLayout(value: unknown): TemplateLayout {
  const base = defaultTemplateLayout()
  if (!isRecord(value)) return base
  const landing = typeof value.preferredLandingView === 'string' && VALID_LANDING_VIEWS.has(value.preferredLandingView as TemplateLandingView)
    ? (value.preferredLandingView as TemplateLandingView)
    : 'workspace'
  const workflowOrderByCategory: Record<string, string[]> = {}
  if (isRecord(value.workflowOrderByCategory)) {
    for (const [catId, ids] of Object.entries(value.workflowOrderByCategory)) {
      if (isSafeTemplateId(catId)) workflowOrderByCategory[catId] = cleanSafeIdList(ids)
    }
  }
  return {
    preferredLandingView: landing,
    categoryOrder: cleanSafeIdList(value.categoryOrder),
    hiddenCategoryIds: cleanSafeIdList(value.hiddenCategoryIds),
    workflowOrderByCategory,
    flatWorkflowOrder: cleanSafeIdList(value.flatWorkflowOrder),
    pinnedWorkflowIds: cleanSafeIdList(value.pinnedWorkflowIds),
    favoriteWorkflowIds: cleanSafeIdList(value.favoriteWorkflowIds),
    favoriteOrder: cleanSafeIdList(value.favoriteOrder),
    hiddenWorkflowIds: cleanSafeIdList(value.hiddenWorkflowIds),
    showRecent: value.showRecent === true,
    showRecommendations: value.showRecommendations === true,
  }
}

export function normalizeDynamicRules(value: unknown): TemplateDynamicRules {
  const base = defaultDynamicRules()
  if (!isRecord(value)) return base
  const opTypes = cleanStringList(value.operationTypes, 20, 10).filter(item =>
    VALID_OP_TYPES.has(item as WorkflowOperationType)
  ) as WorkflowOperationType[]
  const sources = cleanStringList(value.sources, 20, 10).filter(item =>
    VALID_WF_SOURCES.has(item as WorkflowSource)
  ) as WorkflowSource[]
  const defaultSort = typeof value.defaultSort === 'string' && VALID_SORT_MODES.has(value.defaultSort as TemplateSortMode)
    ? (value.defaultSort as TemplateSortMode)
    : 'personal'
  const rawRoleIds = cleanStringList(value.roleIds, 60, 32).filter(isWorkflowRoleId)
  const applicableRoles = cleanStringList(value.applicableRoles, 60, 64)
  const inferredRoleIds = rawRoleIds.length > 0
    ? rawRoleIds
    : [...new Set(applicableRoles.map(normalizeRoleId).filter((r): r is WorkflowRoleId => r !== null))]
  const maxDefaultPins = typeof value.maxDefaultPins === 'number' && Number.isSafeInteger(value.maxDefaultPins) && value.maxDefaultPins >= 0
    ? Math.min(value.maxDefaultPins, 24)
    : undefined
  return {
    categoryIds: cleanSafeIdList(value.categoryIds),
    customerIds: cleanSafeIdList(value.customerIds),
    ...(inferredRoleIds.length > 0 ? { roleIds: inferredRoleIds } : {}),
    applicableRoles: applicableRoles.length > 0 ? applicableRoles : inferredRoleIds.map(roleLabel),
    platforms: cleanStringList(value.platforms, 60, 64),
    tags: cleanStringList(value.tags, 60, 64),
    patentTypes: cleanStringList(value.patentTypes, 60, 64),
    operationTypes: opTypes,
    sources,
    includeWorkflowIds: cleanSafeIdList(value.includeWorkflowIds),
    excludeWorkflowIds: cleanSafeIdList(value.excludeWorkflowIds),
    pinnedWorkflowIds: cleanSafeIdList(value.pinnedWorkflowIds),
    defaultSort,
    ...(value.matchAll === true ? { matchAll: true } : {}),
    ...(typeof value.includeCustomWorkflows === 'boolean' ? { includeCustomWorkflows: value.includeCustomWorkflows } : {}),
    ...(maxDefaultPins !== undefined ? { maxDefaultPins } : {}),
    ...(typeof value.defaultPinPolicy === 'string' && VALID_DEFAULT_PIN_POLICIES.has(value.defaultPinPolicy as DefaultPinPolicy)
      ? { defaultPinPolicy: value.defaultPinPolicy as DefaultPinPolicy }
      : {}),
    ...(typeof value.pinUpdatePolicy === 'string' && VALID_PIN_UPDATE_POLICIES.has(value.pinUpdatePolicy as PinUpdatePolicy)
      ? { pinUpdatePolicy: value.pinUpdatePolicy as PinUpdatePolicy }
      : {}),
  }
}

export function validateRawTemplate(value: unknown, path = '$.template'): TemplateValidationIssue[] {
  const issues: TemplateValidationIssue[] = []
  if (!isRecord(value)) {
    issues.push({ path, code: 'INVALID_FIELD', message: '模板对象必须是 JSON Object。' })
    return issues
  }
  issues.push(...scanForbiddenKeys(value, path))
  if (!isSafeTemplateId(value.id)) {
    issues.push({ path: `${path}.id`, code: 'INVALID_ID', message: '模板 id 不合法，仅允许字母数字及 . _ : -（长度 2-64）。' })
  }
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 80) {
    issues.push({ path: `${path}.name`, code: 'INVALID_FIELD', message: '模板 name 必须为 1-80 字符的非空字符串。' })
  }
  if (value.description !== undefined && typeof value.description !== 'string') {
    issues.push({ path: `${path}.description`, code: 'INVALID_FIELD', message: '模板 description 必须为字符串。' })
  }
  if (value.mode !== undefined && !VALID_MODES.has(value.mode as TemplateMode)) {
    issues.push({ path: `${path}.mode`, code: 'INVALID_FIELD', message: '模板 mode 仅支持 snapshot 或 dynamic。' })
  }
  if (value.schemaVersion !== undefined && value.schemaVersion !== WORKSPACE_TEMPLATE_SCHEMA_VERSION && value.schemaVersion !== WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2) {
    issues.push({
      path: `${path}.schemaVersion`,
      code: 'UNSUPPORTED_SCHEMA_VERSION',
      message: `不支持的模板 schemaVersion: ${JSON.stringify(value.schemaVersion)}`,
    })
  }
  if (value.layout !== undefined && !isRecord(value.layout)) {
    issues.push({ path: `${path}.layout`, code: 'INVALID_FIELD', message: '模板 layout 必须为对象。' })
  }
  if (value.mode === 'dynamic' && value.rules !== undefined && !isRecord(value.rules)) {
    issues.push({ path: `${path}.rules`, code: 'INVALID_FIELD', message: '动态模板 rules 必须为对象。' })
  }
  return issues
}

export function normalizeWorkspaceTemplate(
  value: unknown,
  fallbackSource: TemplateSource = 'custom'
): WorkspaceTemplate | null {
  if (!isRecord(value) || !isSafeTemplateId(value.id)) return null
  const name = typeof value.name === 'string' ? value.name.trim().slice(0, 80) : ''
  if (!name) return null
  const mode: TemplateMode = value.mode === 'dynamic' ? 'dynamic' : 'snapshot'
  const source: TemplateSource = typeof value.source === 'string' && VALID_SOURCES.has(value.source as TemplateSource)
    ? (value.source as TemplateSource)
    : fallbackSource
  const icon: WorkflowOceanIconId = typeof value.icon === 'string' && VALID_ICONS.has(value.icon as WorkflowOceanIconId)
    ? (value.icon as WorkflowOceanIconId)
    : 'custom-crystal'
  const tone: WorkflowOceanTone = typeof value.tone === 'string' && VALID_TONES.has(value.tone as WorkflowOceanTone)
    ? (value.tone as WorkflowOceanTone)
    : 'prism'
  const now = new Date().toISOString()
  const version = typeof value.version === 'number' && Number.isSafeInteger(value.version) && value.version > 0
    ? value.version
    : 1
  const schemaVersion: 1 | 2 = value.schemaVersion === WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2
    ? WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2
    : WORKSPACE_TEMPLATE_SCHEMA_VERSION
  const rawRoleIds = cleanStringList(value.roleIds, 60, 32).filter(isWorkflowRoleId)
  const applicableRoles = cleanStringList(value.applicableRoles, 60, 32)
  const roleIds = rawRoleIds.length > 0
    ? rawRoleIds
    : [...new Set(applicableRoles.map(normalizeRoleId).filter((r): r is WorkflowRoleId => r !== null))]
  const defaultUpdateMode = typeof value.defaultUpdateMode === 'string' && VALID_UPDATE_POLICIES.has(value.defaultUpdateMode as TemplateUpdatePolicy)
    ? (value.defaultUpdateMode as TemplateUpdatePolicy)
    : undefined
  return {
    id: value.id,
    name,
    description: typeof value.description === 'string' ? value.description.trim().slice(0, 300) : '',
    domain: typeof value.domain === 'string' ? value.domain.trim().slice(0, 60) : '通用工作台',
    ...(roleIds.length > 0 ? { roleIds } : {}),
    applicableRoles: applicableRoles.length > 0 ? applicableRoles : roleIds.map(roleLabel),
    customerIds: cleanSafeIdList(value.customerIds, 64),
    tags: cleanStringList(value.tags, 40, 32),
    icon,
    tone,
    source,
    mode,
    version,
    schemaVersion,
    readonly: source === 'system' || value.readonly === true,
    createdAt: typeof value.createdAt === 'string' && value.createdAt ? value.createdAt : now,
    updatedAt: typeof value.updatedAt === 'string' && value.updatedAt ? value.updatedAt : now,
    layout: normalizeTemplateLayout(value.layout),
    ...(mode === 'dynamic' ? { rules: normalizeDynamicRules(value.rules) } : {}),
    ...(defaultUpdateMode ? { defaultUpdateMode } : {}),
    ...(typeof value.rulesFingerprint === 'string' && value.rulesFingerprint ? { rulesFingerprint: value.rulesFingerprint.slice(0, 80) } : {}),
    ...(value.generatedBy === 'system-role' || value.generatedBy === 'customer-factory' ? { generatedBy: value.generatedBy } : {}),
  }
}

export function inspectTemplateReferences(
  template: WorkspaceTemplate,
  registry: WorkflowRegistry,
  existingIds: ReadonlySet<string> = new Set()
): TemplateReferenceReport {
  const categoryIds = new Set(registry.categories.map(item => item.id))
  const referencedWorkflowIds = new Set<string>([
    ...template.layout.pinnedWorkflowIds,
    ...template.layout.favoriteWorkflowIds,
    ...template.layout.favoriteOrder,
    ...template.layout.hiddenWorkflowIds,
    ...template.layout.flatWorkflowOrder,
    ...Object.values(template.layout.workflowOrderByCategory).flat(),
    ...(template.rules?.includeWorkflowIds ?? []),
    ...(template.rules?.excludeWorkflowIds ?? []),
    ...(template.rules?.pinnedWorkflowIds ?? []),
  ])
  const matchedWorkflowIds: string[] = []
  const missingWorkflowIds: string[] = []
  for (const id of referencedWorkflowIds) {
    if (registry.get(id)) matchedWorkflowIds.push(id)
    else missingWorkflowIds.push(id)
  }

  const referencedCategories = new Set<string>([
    ...template.layout.categoryOrder,
    ...template.layout.hiddenCategoryIds,
    ...Object.keys(template.layout.workflowOrderByCategory),
    ...(template.rules?.categoryIds ?? []),
  ])
  const unknownCategoryIds = [...referencedCategories].filter(id => !categoryIds.has(id))
  const conflictIds = existingIds.has(template.id) ? [template.id] : []

  return { matchedWorkflowIds, missingWorkflowIds, unknownCategoryIds, conflictIds }
}
