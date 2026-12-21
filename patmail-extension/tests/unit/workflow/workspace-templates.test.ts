import { describe, expect, it, vi } from 'vitest'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'
import { defaultWorkspacePreferences } from '../../../src/workflow/preferences/store'
import { buildTemplateApplyPatch, previewTemplateApply } from '../../../src/workflow/templates/apply'
import {
  commitTemplateImportBatch,
  parseTemplateImportJson,
  serializeTemplateBundle,
  serializeTemplateDocument,
} from '../../../src/workflow/templates/import-export'
import { resolveTemplateMatch } from '../../../src/workflow/templates/matcher'
import { migrateWorkspaceTemplate } from '../../../src/workflow/templates/migration'
import { buildBuiltinTemplates } from '../../../src/workflow/templates/registry'
import { defaultDynamicRules, defaultTemplateLayout, validateRawTemplate } from '../../../src/workflow/templates/schema'
import {
  deleteWorkspaceTemplate,
  loadWorkspaceTemplates,
  updateWorkspaceTemplates,
  upsertWorkspaceTemplate,
} from '../../../src/workflow/templates/store'
import { WORKSPACE_TEMPLATE_SCHEMA_VERSION, type WorkspaceTemplate } from '../../../src/workflow/templates/types'

function sampleTemplate(id = 'tpl-custom-1', overrides: Partial<WorkspaceTemplate> = {}): WorkspaceTemplate {
  return {
    id,
    name: '360 专案工作台',
    description: '面向 360 业务的测试模板',
    domain: '官文转文',
    applicableRoles: ['客户专案人员'],
    customerIds: ['qihu360'],
    tags: ['官文转文', '360'],
    icon: 'pct-layers',
    tone: 'sky',
    source: 'custom',
    mode: 'snapshot',
    version: 1,
    schemaVersion: WORKSPACE_TEMPLATE_SCHEMA_VERSION,
    readonly: false,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    layout: {
      ...defaultTemplateLayout(),
      categoryOrder: ['official-transfer', 'official-sync'],
      pinnedWorkflowIds: ['qihu360Transfer'],
      favoriteWorkflowIds: ['qihu360Transfer'],
      favoriteOrder: ['qihu360Transfer'],
    },
    ...overrides,
  }
}

describe('workspace templates system', () => {
  const registry = buildWorkflowRegistry()

  it('registers read-only built-in templates and protects them from mutation', async () => {
    const builtins = buildBuiltinTemplates(registry)
    expect(builtins.length).toBeGreaterThanOrEqual(4)
    expect(builtins.every(t => t.source === 'system' && t.readonly)).toBe(true)
    await expect(upsertWorkspaceTemplate('tpl:sys', builtins[0])).rejects.toThrow('系统内置模板不允许直接修改')
  })

  it('creates, updates, copies, and deletes custom templates with account isolation', async () => {
    const scopeA = 'tpl:account-a'
    const scopeB = 'tpl:account-b'
    const tpl = sampleTemplate('tpl-a')
    await upsertWorkspaceTemplate(scopeA, tpl)
    const loadedA = await loadWorkspaceTemplates(scopeA)
    expect(loadedA.templates).toHaveLength(1)
    expect(loadedA.templates[0].name).toBe('360 专案工作台')

    await upsertWorkspaceTemplate(scopeA, { ...tpl, name: '360 专案工作台 v2' })
    const updatedA = await loadWorkspaceTemplates(scopeA)
    expect(updatedA.templates[0].version).toBe(2)
    expect(updatedA.templates[0].name).toBe('360 专案工作台 v2')

    const loadedB = await loadWorkspaceTemplates(scopeB)
    expect(loadedB.templates).toHaveLength(0)

    await deleteWorkspaceTemplate(scopeA, 'tpl-a')
    expect((await loadWorkspaceTemplates(scopeA)).templates).toHaveLength(0)
  })

  it('resolves dynamic rule templates with exclude > include & rule match precedence', () => {
    const tpl = sampleTemplate('tpl-dyn-360', {
      mode: 'dynamic',
      layout: defaultTemplateLayout(),
      rules: {
        ...defaultDynamicRules(),
        customerIds: ['qihu360'],
        includeWorkflowIds: ['cmbTransfer'],
        excludeWorkflowIds: ['qihu360Transfer'],
        pinnedWorkflowIds: ['cmbTransfer'],
      },
    })
    const res = resolveTemplateMatch(tpl, registry)
    expect(res.matchedWorkflowIds).toContain('cmbTransfer')
    expect(res.matchedWorkflowIds).not.toContain('qihu360Transfer')
    expect(res.excludedWorkflowIds).toEqual(['qihu360Transfer'])
    expect(res.resolvedLayout.pinnedWorkflowIds).toEqual(['cmbTransfer', 'qihu360Proposal'])
  })

  it('round-trips single template and template bundle JSON serialization', () => {
    const t1 = sampleTemplate('tpl-rt-1')
    const t2 = sampleTemplate('tpl-rt-2', { name: '季华实验室模板', customerIds: ['jihua'] })

    const singleJson = serializeTemplateDocument(t1)
    const singleParsed = parseTemplateImportJson(singleJson, registry)
    expect(singleParsed.ok).toBe(true)
    expect(singleParsed.kind).toBe('single')
    expect(singleParsed.items[0].template.id).toBe('tpl-rt-1')

    const bundleJson = serializeTemplateBundle([t1, t2])
    const bundleParsed = parseTemplateImportJson(bundleJson, registry)
    expect(bundleParsed.ok).toBe(true)
    expect(bundleParsed.kind).toBe('bundle')
    expect(bundleParsed.items.map(i => i.template.id)).toEqual(['tpl-rt-1', 'tpl-rt-2'])
  })

  it('rejects invalid JSON, unknown schemaVersion, forbidden keys, oversized files, and duplicate IDs', () => {
    expect(parseTemplateImportJson('{bad json', registry).issues[0].code).toBe('INVALID_JSON')

    const future = JSON.stringify({
      format: 'patmail.workspace-template',
      schemaVersion: 99,
      template: sampleTemplate(),
    })
    expect(parseTemplateImportJson(future, registry).issues[0].code).toBe('UNSUPPORTED_SCHEMA_VERSION')

    const malicious = JSON.stringify({
      format: 'patmail.workspace-template',
      schemaVersion: 1,
      template: { ...sampleTemplate(), token: 'secret-leak' },
    })
    expect(parseTemplateImportJson(malicious, registry).issues[0].code).toBe('FORBIDDEN_KEY')

    const huge = ' '.repeat(2 * 1024 * 1024 + 10)
    expect(parseTemplateImportJson(huge, registry).issues[0].code).toBe('FILE_TOO_LARGE')

    const dupBundle = serializeTemplateBundle([sampleTemplate('dup-1'), sampleTemplate('dup-1')])
    const dupRes = parseTemplateImportJson(dupBundle, registry)
    expect(dupRes.ok).toBe(false)
    expect(dupRes.issues.some(i => i.code === 'DUPLICATE_ID')).toBe(true)

    expect(validateRawTemplate({ id: '../bad', name: '' }).length).toBeGreaterThan(0)
  })

  it('reports missing workflow and unknown category references without auto-guessing', () => {
    const tpl = sampleTemplate('tpl-missing', {
      layout: {
        ...defaultTemplateLayout(),
        categoryOrder: ['official-transfer', 'nonexistent-cat'],
        pinnedWorkflowIds: ['qihu360Transfer', 'missing-wf-1'],
      },
    })
    const parsed = parseTemplateImportJson(serializeTemplateDocument(tpl), registry, new Set(['tpl-missing']))
    expect(parsed.ok).toBe(true)
    expect(parsed.items[0].report.missingWorkflowIds).toEqual(['missing-wf-1'])
    expect(parsed.items[0].report.unknownCategoryIds).toEqual(['nonexistent-cat'])
    expect(parsed.items[0].report.conflictIds).toEqual(['tpl-missing'])
  })

  it('handles import conflict policies (keep-local, copy, overwrite) and missing ref cleanup', async () => {
    const scope = 'tpl:import-conflict'
    await upsertWorkspaceTemplate(scope, sampleTemplate('tpl-c', { name: '本地原版' }))
    const incoming = parseTemplateImportJson(
      serializeTemplateDocument(sampleTemplate('tpl-c', {
        name: '外部新版',
        layout: { ...defaultTemplateLayout(), pinnedWorkflowIds: ['qihu360Transfer', 'ghost-wf'] },
      })),
      registry,
      new Set(['tpl-c'])
    )

    const kept = await commitTemplateImportBatch(scope, incoming.items, new Set(['tpl-c']), { conflictPolicy: 'keep-local' })
    expect(kept.skippedIds).toEqual(['tpl-c'])

    const copied = await commitTemplateImportBatch(scope, incoming.items, new Set(['tpl-c']), {
      conflictPolicy: 'copy',
      missingPolicy: 'ignore',
    })
    expect(copied.savedIds).toEqual(['tpl-c-copy-1'])
    const list = (await loadWorkspaceTemplates(scope)).templates
    expect(list.find(t => t.id === 'tpl-c-copy-1')?.layout.pinnedWorkflowIds).toEqual(['qihu360Transfer'])
  })

  it('computes diff preview and protects user hidden tools unless explicitly overridden', () => {
    const current = {
      ...defaultWorkspacePreferences('tpl:apply'),
      hiddenWorkflowIds: ['hague'],
      pinnedWorkflowIds: ['jihua'],
    }
    const tpl = sampleTemplate('tpl-hague', {
      layout: {
        ...defaultTemplateLayout(),
        pinnedWorkflowIds: ['hague', 'qihu360Transfer'],
      },
    })

    const { diff } = previewTemplateApply(tpl, current, registry, 'merge')
    expect(diff.addedPinned).toEqual(['hague', 'qihu360Transfer'])
    expect(diff.hiddenConflicts).toEqual(['hague'])

    const safePatch = buildTemplateApplyPatch(tpl, current, registry, {
      mode: 'merge',
      hiddenConflictPolicy: 'keep-hidden',
    })
    expect(safePatch.hiddenWorkflowIds).toContain('hague')

    const unhidePatch = buildTemplateApplyPatch(tpl, current, registry, {
      mode: 'replace',
      hiddenConflictPolicy: 'unhide-recommended',
    })
    expect(unhidePatch.hiddenWorkflowIds).not.toContain('hague')
    expect(unhidePatch.pinnedWorkflowIds).toEqual(['hague', 'qihu360Transfer'])
  })

  it('rejects unknown schemaVersion in migration and supports concurrent multi-tab saves', async () => {
    expect(migrateWorkspaceTemplate({ id: 'x', name: 'X', schemaVersion: 42 }).ok).toBe(false)

    const scope = 'tpl:concurrent'
    await Promise.all([
      upsertWorkspaceTemplate(scope, sampleTemplate('t-1')),
      upsertWorkspaceTemplate(scope, sampleTemplate('t-2')),
      updateWorkspaceTemplates(scope, list => [...list, sampleTemplate('t-3')]),
    ])
    const state = await loadWorkspaceTemplates(scope)
    expect(state.revision).toBe(3)
    expect(state.templates.map(t => t.id).sort()).toEqual(['t-1', 't-2', 't-3'])

    const set = vi.fn().mockRejectedValue(new Error('quota exceeded'))
    vi.stubGlobal('chrome', { storage: { local: { set, get: vi.fn().mockResolvedValue({}) } } })
    const orig = Object.getOwnPropertyDescriptor(navigator, 'locks')
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_: string, run: () => unknown) => run() } })
    try {
      await expect(upsertWorkspaceTemplate('tpl:fail', sampleTemplate('t-fail'))).rejects.toThrow('quota exceeded')
    } finally {
      if (orig) Object.defineProperty(navigator, 'locks', orig)
      else Reflect.deleteProperty(navigator, 'locks')
      vi.unstubAllGlobals()
    }
  })
})
