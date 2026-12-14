import { isRecord } from '../../shared/guards'
import {
  WORKSPACE_TEMPLATE_SCHEMA_VERSION,
  WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2,
  type TemplateValidationIssue,
  type WorkspaceTemplate,
} from './types'
import { normalizeWorkspaceTemplate } from './schema'

export interface TemplateMigrationResult {
  ok: boolean
  template: WorkspaceTemplate | null
  issues: TemplateValidationIssue[]
}

/**
 * Migrate legacy or v1 template records cleanly. Unknown future schema versions are
 * rejected explicitly so user data is never silently corrupted by lossy down-leveling.
 */
export function migrateWorkspaceTemplate(
  raw: unknown,
  fallbackSource: WorkspaceTemplate['source'] = 'imported'
): TemplateMigrationResult {
  if (!isRecord(raw)) {
    return {
      ok: false,
      template: null,
      issues: [{ path: '$.template', code: 'INVALID_FIELD', message: '模板数据必须为对象。' }],
    }
  }
  const version = raw.schemaVersion
  if (
    version !== undefined &&
    version !== 0 &&
    version !== WORKSPACE_TEMPLATE_SCHEMA_VERSION &&
    version !== WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2
  ) {
    return {
      ok: false,
      template: null,
      issues: [
        {
          path: '$.template.schemaVersion',
          code: 'UNSUPPORTED_SCHEMA_VERSION',
          message: `不支持的模板版本 schemaVersion=${JSON.stringify(version)}，当前支持 v1/v2。`,
        },
      ],
    }
  }

  const targetSchemaVersion = version === WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2
    ? WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2
    : WORKSPACE_TEMPLATE_SCHEMA_VERSION

  // v0 legacy compatibility: lift top-level layout fields if nested layout was omitted.
  const upgraded: Record<string, unknown> =
    version === 0 && !isRecord(raw.layout)
      ? {
          ...raw,
          schemaVersion: targetSchemaVersion,
          layout: {
            preferredLandingView: raw.preferredLandingView ?? 'workspace',
            categoryOrder: raw.categoryOrder ?? [],
            hiddenCategoryIds: raw.hiddenCategoryIds ?? [],
            workflowOrderByCategory: raw.workflowOrderByCategory ?? {},
            flatWorkflowOrder: raw.flatWorkflowOrder ?? [],
            pinnedWorkflowIds: raw.pinnedWorkflowIds ?? [],
            favoriteWorkflowIds: raw.favoriteWorkflowIds ?? [],
            favoriteOrder: raw.favoriteOrder ?? [],
            hiddenWorkflowIds: raw.hiddenWorkflowIds ?? [],
            showRecent: raw.showRecent === true,
            showRecommendations: raw.showRecommendations === true,
          },
        }
      : { ...raw, schemaVersion: targetSchemaVersion }

  const normalized = normalizeWorkspaceTemplate(upgraded, fallbackSource)
  if (!normalized) {
    return {
      ok: false,
      template: null,
      issues: [{ path: '$.template', code: 'INVALID_FIELD', message: '模板缺少合法的 id 或 name 字段。' }],
    }
  }
  return { ok: true, template: normalized, issues: [] }
}
