import { isRecord } from '../../shared/guards'
import { resolveLegacyTemplateId } from '../registry/taxonomy'
import type { WorkflowRegistry } from '../registry/types'
import { resolveTemplateMatch } from '../templates/matcher'
import { buildBuiltinTemplates } from '../templates/registry'
import { computeRegistryFingerprint, computeTemplateRulesFingerprint } from '../templates/version'
import { baselineFromMatch } from '../workspace/reconcile'
import {
  defaultTemplateBinding,
  defaultWorkspaceOverrides,
  type WorkspaceTemplateBaseline,
  type WorkspaceTemplateBinding,
  type WorkspaceUserOverrides,
} from '../workspace/types'
import type { UserWorkspacePreferences } from './types'

export const WORKSPACE_PREFERENCES_BACKUP_PREFIX = 'patmail.workspacePreferences.v1.backup.'

export function preferenceBackupKey(scope: string): string {
  return WORKSPACE_PREFERENCES_BACKUP_PREFIX + encodeURIComponent(scope)
}

export interface V1ToV2MigrationResult {
  migrated: boolean
  preferences: UserWorkspacePreferences
  hadCustomizations: boolean
  recognizedTemplate: boolean
}

function hasAnyV1Customization(v1: UserWorkspacePreferences): boolean {
  return (
    v1.categoryOrder.length > 0 ||
    v1.hiddenCategoryIds.length > 0 ||
    Object.keys(v1.workflowOrderByCategory).length > 0 ||
    (v1.flatWorkflowOrder?.length ?? 0) > 0 ||
    v1.hiddenWorkflowIds.length > 0 ||
    v1.pinnedWorkflowIds.length > 0 ||
    v1.favoriteWorkflowIds.length > 0 ||
    v1.favoriteOrder.length > 0 ||
    v1.preferredLandingView !== 'workspace' ||
    v1.showRecent ||
    v1.showRecommendations
  )
}

/**
 * Pure, idempotent V1 -> V2 migration for user workspace preferences.
 * Conservative by design: any existing V1 layout choices are preserved in userOverrides
 * so upgrades never silently overwrite user pins, hidden items, favorites, or ordering.
 */
export function migrateWorkspacePreferencesV1ToV2(
  input: UserWorkspacePreferences,
  registry?: WorkflowRegistry,
  now = new Date().toISOString(),
  backupKey?: string
): V1ToV2MigrationResult {
  if (input.schemaVersion === 2 && input.templateBinding && input.userOverrides) {
    return {
      migrated: false,
      preferences: structuredClone(input),
      hadCustomizations: hasAnyV1Customization(input),
      recognizedTemplate: true,
    }
  }

  const hadCustomizations = hasAnyV1Customization(input)
  const resolution = resolveLegacyTemplateId(input.selectedRoleTemplate)
  const builtin = registry ? buildBuiltinTemplates(registry).find(t => t.id === resolution.templateId) : undefined

  const overrides: WorkspaceUserOverrides = {
    ...defaultWorkspaceOverrides(),
    categoryOrder: [...input.categoryOrder],
    hiddenCategoryIds: [...input.hiddenCategoryIds],
    workflowOrderByCategory: Object.fromEntries(
      Object.entries(input.workflowOrderByCategory).map(([k, v]) => [k, [...v]])
    ),
    flatWorkflowOrder: [...(input.flatWorkflowOrder ?? [])],
    hiddenWorkflowIds: [...input.hiddenWorkflowIds],
    favoriteWorkflowIds: [...input.favoriteWorkflowIds],
    favoriteOrder: [...input.favoriteOrder],
    displayOverrides: {
      ...(input.preferredLandingView !== 'workspace' ? { preferredLandingView: input.preferredLandingView } : {}),
      ...(input.showRecent ? { showRecent: true } : {}),
      ...(input.showRecommendations ? { showRecommendations: true } : {}),
    },
  }

  let binding: WorkspaceTemplateBinding = defaultTemplateBinding()
  let baseline: WorkspaceTemplateBaseline | null = null
  let recognizedTemplate = resolution.recognized

  if (resolution.templateId) {
    if (builtin && registry) {
      const match = resolveTemplateMatch(builtin, registry)
      const base = baselineFromMatch(builtin, match, registry, now)
      // Conservative migration: do NOT fabricate pinnedRemovals from current latest template pins,
      // because V1 preferences lacked a baseline. Preserve the user's exact V1 pins & order,
      // and set acceptedDefaultPinnedWorkflowIds to the user's existing valid pins.
      const validUserPins = input.pinnedWorkflowIds.filter(id => Boolean(registry.get(id)))
      baseline = {
        ...base,
        acceptedDefaultPinnedWorkflowIds: validUserPins,
        effectiveDefaultPinnedWorkflowIds: validUserPins,
        pinnedWorkflowIds: validUserPins,
      }
      overrides.pinnedAdditions = [...input.pinnedWorkflowIds]
      overrides.pinnedOrder = [...input.pinnedWorkflowIds]
      overrides.pinnedRemovals = []
      binding = {
        templateId: builtin.id,
        updateMode: builtin.defaultUpdateMode ?? 'follow',
        appliedTemplateVersion: builtin.version,
        appliedTemplateFingerprint: builtin.rulesFingerprint ?? computeTemplateRulesFingerprint(builtin),
        lastSeenRegistryFingerprint: computeRegistryFingerprint(registry),
        boundAt: now,
      }
      recognizedTemplate = true
    } else if (resolution.recognized) {
      // Known template ID (e.g. custom/imported or registry unavailable during pure migration)
      overrides.pinnedAdditions = [...input.pinnedWorkflowIds]
      overrides.pinnedOrder = [...input.pinnedWorkflowIds]
      binding = {
        templateId: resolution.templateId,
        updateMode: resolution.templateId.startsWith('sys-') ? 'follow' : 'manual',
        appliedTemplateVersion: null,
        appliedTemplateFingerprint: null,
        lastSeenRegistryFingerprint: registry ? computeRegistryFingerprint(registry) : null,
        boundAt: now,
      }
    } else {
      // Unrecognized legacy template -> freeze safely, preserve all pins/layout
      overrides.pinnedAdditions = [...input.pinnedWorkflowIds]
      overrides.pinnedOrder = [...input.pinnedWorkflowIds]
      binding = {
        templateId: input.selectedRoleTemplate,
        updateMode: 'frozen',
        appliedTemplateVersion: null,
        appliedTemplateFingerprint: null,
        lastSeenRegistryFingerprint: null,
        boundAt: now,
      }
      recognizedTemplate = false
    }
  } else {
    overrides.pinnedAdditions = [...input.pinnedWorkflowIds]
    overrides.pinnedOrder = [...input.pinnedWorkflowIds]
  }

  const migrated: UserWorkspacePreferences = {
    ...structuredClone(input),
    schemaVersion: 2,
    selectedRoleTemplate: binding.templateId ?? input.selectedRoleTemplate,
    templateBinding: binding,
    userOverrides: overrides,
    templateBaseline: baseline,
    migrationMeta: {
      migratedFromVersion: 1,
      migratedAt: now,
      ...(backupKey ? { backupKey } : {}),
    },
  }

  return {
    migrated: true,
    preferences: migrated,
    hadCustomizations,
    recognizedTemplate,
  }
}

export function isV1PreferencesRecord(raw: unknown): boolean {
  if (!isRecord(raw)) return false
  return raw.schemaVersion === 1 || raw.schemaVersion === undefined || !isRecord(raw.templateBinding)
}
