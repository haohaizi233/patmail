import { isRecord } from '../../shared/guards'
import type { UserWorkspacePreferences } from '../preferences/types'
import type { WorkflowRegistry } from '../registry/types'
import { templateLayoutFromPreferences } from './apply'
import { migrateWorkspaceTemplate } from './migration'
import {
  defaultTemplateLayout,
  inspectTemplateReferences,
  scanForbiddenKeys,
  TEMPLATE_MAX_IMPORT_BYTES,
  validateRawTemplate,
} from './schema'
import { upsertWorkspaceTemplate } from './store'
import {
  WORKSPACE_TEMPLATE_BUNDLE_FORMAT,
  WORKSPACE_TEMPLATE_FORMAT,
  WORKSPACE_TEMPLATE_SCHEMA_VERSION,
  WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2,
  type ImportConflictPolicy,
  type MissingReferencePolicy,
  type TemplateLayout,
  type TemplateReferenceReport,
  type TemplateValidationIssue,
  type WorkspaceTemplate,
  type WorkspaceTemplateBundle,
  type WorkspaceTemplateDocument,
} from './types'
import { computeTemplateRulesFingerprint } from './version'

export function serializeTemplateDocument(
  template: WorkspaceTemplate,
  options: { includeSnapshot?: boolean; snapshotLayout?: TemplateLayout; schemaVersion?: 1 | 2 } = {}
): string {
  const cloned = structuredClone(template)
  if (cloned.mode === 'dynamic' && !cloned.rulesFingerprint) {
    cloned.rulesFingerprint = computeTemplateRulesFingerprint(cloned)
  }
  const schemaVersion = options.schemaVersion ?? (cloned.schemaVersion === 2 ? WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2 : WORKSPACE_TEMPLATE_SCHEMA_VERSION)
  const doc: WorkspaceTemplateDocument = {
    format: WORKSPACE_TEMPLATE_FORMAT,
    schemaVersion,
    exportedAt: new Date().toISOString(),
    template: {
      ...cloned,
      schemaVersion,
      ...(cloned.mode === 'dynamic' && options.includeSnapshot === false ? { layout: defaultTemplateLayout() } : {}),
    },
    ...(options.includeSnapshot && options.snapshotLayout ? { snapshotLayout: structuredClone(options.snapshotLayout) } : {}),
  }
  return `${JSON.stringify(doc, null, 2)}\n`
}

export function serializeWorkspaceConfigExport(
  preferences: UserWorkspacePreferences,
  boundTemplateId: string | null = null
): string {
  const now = new Date().toISOString()
  const tpl: WorkspaceTemplate = {
    id: `tpl-personal-${Date.now()}`,
    name: '个人工作台配置导出',
    description: boundTemplateId ? `基于模板 ${boundTemplateId} 的个人工作台快照` : '个人工作台布局快照',
    domain: '通用工作台',
    applicableRoles: [],
    customerIds: [],
    tags: ['个人配置', '快照'],
    icon: 'custom-crystal',
    tone: 'prism',
    source: 'custom',
    mode: 'snapshot',
    version: 1,
    schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2,
    readonly: false,
    createdAt: now,
    updatedAt: now,
    layout: templateLayoutFromPreferences(preferences),
  }
  return serializeTemplateDocument(tpl, { schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2 })
}

export function serializeTemplateBundle(templates: readonly WorkspaceTemplate[]): string {
  const hasV2 = templates.some(t => t.schemaVersion === WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2)
  const bundle: WorkspaceTemplateBundle = {
    format: WORKSPACE_TEMPLATE_BUNDLE_FORMAT,
    schemaVersion: hasV2 ? WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2 : WORKSPACE_TEMPLATE_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    templates: templates.map(t => structuredClone(t)),
  }
  return `${JSON.stringify(bundle, null, 2)}\n`
}

export interface ParsedImportItem {
  template: WorkspaceTemplate
  report: TemplateReferenceReport
  duplicateInFile: boolean
}

export interface TemplateImportParseResult {
  ok: boolean
  kind: 'single' | 'bundle' | 'unknown'
  items: ParsedImportItem[]
  issues: TemplateValidationIssue[]
}

export function parseTemplateImportJson(
  rawText: string,
  registry: WorkflowRegistry,
  existingIds: ReadonlySet<string> = new Set()
): TemplateImportParseResult {
  const byteLength = new TextEncoder().encode(rawText).byteLength
  if (byteLength > TEMPLATE_MAX_IMPORT_BYTES) {
    return {
      ok: false,
      kind: 'unknown',
      items: [],
      issues: [{ path: '$', code: 'FILE_TOO_LARGE', message: `模板文件过大（${byteLength} 字节，上限 2MB）。` }],
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return {
      ok: false,
      kind: 'unknown',
      items: [],
      issues: [{ path: '$', code: 'INVALID_JSON', message: '模板 JSON 解析失败，请检查语法。' }],
    }
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      kind: 'unknown',
      items: [],
      issues: [{ path: '$', code: 'INVALID_FORMAT', message: '模板根节点必须为 JSON Object。' }],
    }
  }

  const rootIssues = scanForbiddenKeys(parsed, '$')
  if (rootIssues.length) {
    return { ok: false, kind: 'unknown', items: [], issues: rootIssues }
  }

  const parsedKind = typeof parsed.kind === 'string' ? parsed.kind : ''
  const parsedId = typeof parsed.id === 'string' ? parsed.id : ''
  if (
    parsed.executionAllowed === false ||
    parsed.trialOnly === true ||
    parsedKind === 'ocean-design' ||
    parsedKind === 'ocean-trial-plan' ||
    parsedKind === 'ocean-sandbox-trial' ||
    parsedKind === 'ocean-release-candidate' ||
    parsedKind === 'ocean-release-qualification-plan' ||
    parsedKind === 'ocean-approval-artifact' ||
    parsedKind === 'ocean-enterprise-submission' ||
    parsedKind === 'ocean-enterprise-approval' ||
    parsedKind === 'ocean-execution-authorization' ||
    parsedKind === 'ocean-authorization-receipt' ||
    parsedId.startsWith('kd_') ||
    parsedId.startsWith('ko-temp-') ||
    parsedId.startsWith('kr_') ||
    parsedId.startsWith('krop_') ||
    parsedId.startsWith('ers_') ||
    parsedId.startsWith('eap_') ||
    parsedId.startsWith('eau_') ||
    parsedId.startsWith('ear_') ||
    parsedId.startsWith('art_')
  ) {
    return {
      ok: false,
      kind: 'unknown',
      items: [],
      issues: [
        {
          path: '$',
          code: 'INVALID_FORMAT',
          message: '严禁将个人设计、试运行计划或发布候选作为工作台模板导入。',
        },
      ],
    }
  }

  if (parsed.schemaVersion !== WORKSPACE_TEMPLATE_SCHEMA_VERSION && parsed.schemaVersion !== WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2) {
    return {
      ok: false,
      kind: 'unknown',
      items: [],
      issues: [
        {
          path: '$.schemaVersion',
          code: 'UNSUPPORTED_SCHEMA_VERSION',
          message: `不支持的模板文件版本 schemaVersion=${String(parsed.schemaVersion)}`,
        },
      ],
    }
  }

  const format = parsed.format
  if (format !== WORKSPACE_TEMPLATE_FORMAT && format !== WORKSPACE_TEMPLATE_BUNDLE_FORMAT) {
    return {
      ok: false,
      kind: 'unknown',
      items: [],
      issues: [
        {
          path: '$.format',
          code: 'INVALID_FORMAT',
          message: `未知格式标识：${String(format)}`,
        },
      ],
    }
  }

  const kind: 'single' | 'bundle' = format === WORKSPACE_TEMPLATE_BUNDLE_FORMAT ? 'bundle' : 'single'
  const rawList: unknown[] =
    kind === 'bundle'
      ? Array.isArray(parsed.templates)
        ? parsed.templates
        : []
      : [parsed.template]

  if (kind === 'bundle' && !Array.isArray(parsed.templates)) {
    return {
      ok: false,
      kind: 'bundle',
      items: [],
      issues: [{ path: '$.templates', code: 'INVALID_FIELD', message: '模板包必须包含 templates 数组。' }],
    }
  }

  const issues: TemplateValidationIssue[] = []
  const items: ParsedImportItem[] = []
  const fileIds = new Set<string>()

  rawList.forEach((entry, index) => {
    const path = kind === 'bundle' ? `$.templates[${index}]` : '$.template'
    const entryIssues = validateRawTemplate(entry, path)
    if (entryIssues.length) {
      issues.push(...entryIssues)
      return
    }
    const migrated = migrateWorkspaceTemplate(entry, 'imported')
    if (!migrated.ok || !migrated.template) {
      issues.push(...migrated.issues)
      return
    }
    const template: WorkspaceTemplate = {
      ...migrated.template,
      source: 'imported',
      readonly: false,
    }
    const duplicateInFile = fileIds.has(template.id)
    if (duplicateInFile) {
      issues.push({
        path: `${path}.id`,
        code: 'DUPLICATE_ID',
        message: `同一导入文件中存在重复模板 ID：${template.id}`,
      })
    }
    fileIds.add(template.id)
    items.push({
      template,
      report: inspectTemplateReferences(template, registry, existingIds),
      duplicateInFile,
    })
  })

  return {
    ok: issues.length === 0 && items.length > 0,
    kind,
    items,
    issues,
  }
}

export interface BatchImportExecutionResult {
  savedIds: string[]
  skippedIds: string[]
  failed: Array<{ id: string; reason: string }>
}

export function applyMissingReferencePolicy(
  template: WorkspaceTemplate,
  missingWorkflowIds: readonly string[],
  policy: MissingReferencePolicy,
  remap: Readonly<Record<string, string>> = {}
): WorkspaceTemplate {
  if (policy === 'keep' || !missingWorkflowIds.length) return template
  const missing = new Set(missingWorkflowIds)
  const mapIds = (ids: string[]): string[] => {
    const out: string[] = []
    for (const id of ids) {
      if (!missing.has(id)) {
        out.push(id)
      } else if (policy === 'remap' && remap[id]) {
        out.push(remap[id])
      }
    }
    return [...new Set(out)]
  }
  return {
    ...template,
    layout: {
      ...template.layout,
      pinnedWorkflowIds: mapIds(template.layout.pinnedWorkflowIds),
      favoriteWorkflowIds: mapIds(template.layout.favoriteWorkflowIds),
      favoriteOrder: mapIds(template.layout.favoriteOrder),
      hiddenWorkflowIds: mapIds(template.layout.hiddenWorkflowIds),
      flatWorkflowOrder: mapIds(template.layout.flatWorkflowOrder),
      workflowOrderByCategory: Object.fromEntries(
        Object.entries(template.layout.workflowOrderByCategory).map(([cat, ids]) => [cat, mapIds(ids)])
      ),
    },
    ...(template.rules
      ? {
          rules: {
            ...template.rules,
            includeWorkflowIds: mapIds(template.rules.includeWorkflowIds),
            excludeWorkflowIds: mapIds(template.rules.excludeWorkflowIds),
            pinnedWorkflowIds: mapIds(template.rules.pinnedWorkflowIds),
          },
        }
      : {}),
  }
}

export async function commitTemplateImportBatch(
  scope: string,
  items: readonly ParsedImportItem[],
  existingIds: ReadonlySet<string>,
  options: {
    conflictPolicy?: ImportConflictPolicy
    missingPolicy?: MissingReferencePolicy
    remap?: Readonly<Record<string, string>>
  } = {}
): Promise<BatchImportExecutionResult> {
  const conflictPolicy = options.conflictPolicy ?? 'copy'
  const missingPolicy = options.missingPolicy ?? 'keep'
  const usedIds = new Set(existingIds)
  const savedIds: string[] = []
  const skippedIds: string[] = []
  const failed: Array<{ id: string; reason: string }> = []

  for (const item of items) {
    let targetId = item.template.id
    if (usedIds.has(targetId)) {
      if (conflictPolicy === 'keep-local') {
        skippedIds.push(targetId)
        continue
      }
      if (conflictPolicy === 'copy') {
        let suffix = 1
        while (usedIds.has(`${item.template.id}-copy-${suffix}`)) suffix += 1
        targetId = `${item.template.id}-copy-${suffix}`
      }
    }
    const prepared = applyMissingReferencePolicy(
      {
        ...item.template,
        id: targetId,
        name: targetId !== item.template.id ? `${item.template.name}（导入副本）` : item.template.name,
      },
      item.report.missingWorkflowIds,
      missingPolicy,
      options.remap
    )
    try {
      await upsertWorkspaceTemplate(scope, prepared)
      usedIds.add(targetId)
      savedIds.push(targetId)
    } catch (error) {
      failed.push({
        id: targetId,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return { savedIds, skippedIds, failed }
}
