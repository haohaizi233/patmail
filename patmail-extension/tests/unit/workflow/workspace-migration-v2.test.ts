import { describe, expect, it, vi } from 'vitest'
import { defaultWorkflowCatalog } from '../../../src/workflow/catalog'
import { migrateWorkspacePreferencesV1ToV2, preferenceBackupKey } from '../../../src/workflow/preferences/migration'
import {
  defaultWorkspacePreferences,
  ensurePreferencesMigrated,
  loadWorkspacePreferences,
  normalizeWorkspacePreferences,
  updateWorkspacePreferences,
  WORKSPACE_PREFERENCES_PREFIX,
} from '../../../src/workflow/preferences/store'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'
import {
  parseTemplateImportJson,
  serializeTemplateDocument,
  serializeWorkspaceConfigExport,
} from '../../../src/workflow/templates/import-export'
import { defaultDynamicRules, defaultTemplateLayout } from '../../../src/workflow/templates/schema'
import {
  loadWorkspaceTemplates,
  updateWorkspaceTemplates,
  upsertWorkspaceTemplate,
} from '../../../src/workflow/templates/store'
import { WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2, type WorkspaceTemplate } from '../../../src/workflow/templates/types'

describe('Workspace V1 -> V2 Migration & Concurrency', () => {
  const registry = buildWorkflowRegistry(defaultWorkflowCatalog().workflows)

  it('migrates Chinese role names and customer project identifiers conservatively and idempotently', () => {
    const v1Domestic = {
      ...defaultWorkspacePreferences('easy:test:u1'),
      schemaVersion: 1 as const,
      revision: 5,
      selectedRoleTemplate: '国内流程专员',
      categoryOrder: ['patent-application', 'official-transfer'],
      pinnedWorkflowIds: ['hague', 'feeReduce'],
      hiddenWorkflowIds: ['mismatchCheck'],
      hiddenCategoryIds: ['data-analytics'],
      favoriteWorkflowIds: ['feeReduce'],
      favoriteOrder: ['feeReduce'],
      recentWorkflowIds: ['feeReduce'],
      preferredLandingView: 'classic' as const,
      showRecent: true,
    }

    const first = migrateWorkspacePreferencesV1ToV2(v1Domestic, registry, '2026-12-14T00:00:00.000Z', 'backup-key')
    expect(first.migrated).toBe(true)
    expect(first.recognizedTemplate).toBe(true)
    expect(first.preferences.schemaVersion).toBe(2)
    expect(first.preferences.templateBinding?.templateId).toBe('sys-role-domestic')
    expect(first.preferences.templateBinding?.updateMode).toBe('follow')
    // User's manual pin 'hague' is preserved in pinnedAdditions & pinnedOrder
    expect(first.preferences.userOverrides?.pinnedAdditions).toContain('hague')
    expect(first.preferences.userOverrides?.pinnedOrder).toEqual(['hague', 'feeReduce'])
    // Conservative migration does NOT fabricate pinnedRemovals when V1 lacked a reliable baseline
    expect(first.preferences.userOverrides?.pinnedRemovals).toEqual([])
    expect(first.preferences.userOverrides?.hiddenWorkflowIds).toEqual(['mismatchCheck'])
    expect(first.preferences.userOverrides?.hiddenCategoryIds).toEqual(['data-analytics'])
    expect(first.preferences.userOverrides?.favoriteOrder).toEqual(['feeReduce'])
    expect(first.preferences.recentWorkflowIds).toEqual(['feeReduce'])

    // Idempotent second run
    const second = migrateWorkspacePreferencesV1ToV2(first.preferences, registry, '2026-12-14T01:00:00.000Z')
    expect(second.migrated).toBe(false)
    expect(second.preferences).toEqual(first.preferences)

    // Legacy customer project string
    const v1Customer = {
      ...defaultWorkspacePreferences('easy:test:u2'),
      selectedRoleTemplate: '客户专案人员:qihu360',
    }
    const custRes = migrateWorkspacePreferencesV1ToV2(v1Customer, registry)
    expect(custRes.preferences.templateBinding?.templateId).toBe('sys-customer-qihu360')
    expect(custRes.recognizedTemplate).toBe(true)
  })

  it('freezes unrecognized legacy templates safely without losing layout and recovers from corrupt data', () => {
    const unknown = {
      ...defaultWorkspacePreferences('easy:test:u3'),
      selectedRoleTemplate: '未知历史模板XYZ',
      pinnedWorkflowIds: ['jihua'],
    }
    const res = migrateWorkspacePreferencesV1ToV2(unknown, registry)
    expect(res.preferences.templateBinding?.templateId).toBe('未知历史模板XYZ')
    expect(res.preferences.userOverrides?.pinnedAdditions).toEqual(['jihua'])

    const corrupt = normalizeWorkspacePreferences({ userScope: 'easy:test:u3', pinnedWorkflowIds: 'not-an-array', revision: -5 }, 'easy:test:u3')
    expect(corrupt.pinnedWorkflowIds).toEqual([])
    expect(corrupt.revision).toBe(0)
  })

  it('creates one-time backup on storage migration and does not mark migrated if storage write fails', async () => {
    const scope = 'easy:test:migrate-storage'
    const key = WORKSPACE_PREFERENCES_PREFIX + encodeURIComponent(scope)
    const bKey = preferenceBackupKey(scope)

    const v1Stored = {
      ...defaultWorkspacePreferences(scope),
      schemaVersion: 1,
      revision: 3,
      selectedRoleTemplate: '涉外流程专员',
      pinnedWorkflowIds: ['hague'],
    }
    const backing: Record<string, unknown> = { [key]: v1Stored }

    const get = vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys]
      const out: Record<string, unknown> = {}
      for (const k of list) if (backing[k] !== undefined) out[k] = backing[k]
      return out
    })
    const set = vi.fn(async (payload: Record<string, unknown>) => {
      Object.assign(backing, payload)
    })

    vi.stubGlobal('chrome', { storage: { local: { get, set } } })
    const origLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: (_: string, run: () => unknown) => run() },
    })

    try {
      const migrated = await ensurePreferencesMigrated(scope, registry)
      expect(migrated.schemaVersion).toBe(2)
      expect(migrated.templateBinding?.templateId).toBe('sys-role-foreign')
      expect(backing[bKey]).toEqual(v1Stored)

      // Running again does not overwrite backup or bump revision
      const revAfterFirst = (backing[key] as { revision: number }).revision
      await ensurePreferencesMigrated(scope, registry)
      expect((backing[key] as { revision: number }).revision).toBe(revAfterFirst)

      // Simulate storage write failure on a fresh V1 scope
      const failScope = 'easy:test:migrate-fail'
      const failKey = WORKSPACE_PREFERENCES_PREFIX + encodeURIComponent(failScope)
      backing[failKey] = { ...v1Stored, userScope: failScope }
      set.mockRejectedValueOnce(new Error('disk full'))
      await expect(ensurePreferencesMigrated(failScope, registry)).rejects.toThrow('disk full')
      expect((backing[failKey] as { schemaVersion: number }).schemaVersion).toBe(1)
    } finally {
      if (origLocks) Object.defineProperty(navigator, 'locks', origLocks)
      else Reflect.deleteProperty(navigator, 'locks')
      vi.unstubAllGlobals()
    }
  })

  it('handles concurrent multi-tab preference and template updates without losing revisions', async () => {
    const scope = 'easy:test:concurrent'
    await Promise.all([
      updateWorkspacePreferences(scope, () => ({ pinnedWorkflowIds: ['hague'] })),
      updateWorkspacePreferences(scope, cur => ({ hiddenWorkflowIds: [...cur.hiddenWorkflowIds, 'jihua'] })),
      updateWorkspacePreferences(scope, cur => ({ favoriteWorkflowIds: [...cur.favoriteWorkflowIds, 'billing'] })),
    ])
    const prefs = await loadWorkspacePreferences(scope)
    expect(prefs.revision).toBe(3)
    expect(prefs.hiddenWorkflowIds).toContain('jihua')
    expect(prefs.favoriteWorkflowIds).toContain('billing')

    const tpl: WorkspaceTemplate = {
      id: 'tpl-v2-dyn',
      name: 'V2 动态模板',
      description: '测试 V2 序列化',
      domain: '测试',
      roleIds: ['domestic-process'],
      applicableRoles: ['国内流程专员'],
      customerIds: [],
      tags: [],
      icon: 'file-folder',
      tone: 'rose',
      source: 'custom',
      mode: 'dynamic',
      version: 1,
      schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2,
      readonly: false,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      defaultUpdateMode: 'follow',
      layout: defaultTemplateLayout(),
      rules: { ...defaultDynamicRules(), roleIds: ['domestic-process'] },
    }
    await Promise.all([
      upsertWorkspaceTemplate(scope, tpl),
      updateWorkspaceTemplates(scope, list => list),
    ])
    const tplState = await loadWorkspaceTemplates(scope)
    expect(tplState.templates).toHaveLength(1)

    // V2 export/import round-trip & personal config export
    const v2Json = serializeTemplateDocument(tpl, { includeSnapshot: false, schemaVersion: 2 })
    const parsedV2 = parseTemplateImportJson(v2Json, registry)
    expect(parsedV2.ok).toBe(true)
    expect(parsedV2.items[0].template.schemaVersion).toBe(2)

    const personalJson = serializeWorkspaceConfigExport(prefs, 'sys-role-domestic')
    const parsedPersonal = parseTemplateImportJson(personalJson, registry)
    expect(parsedPersonal.ok).toBe(true)
    expect(parsedPersonal.items[0].template.mode).toBe('snapshot')
  })
})
