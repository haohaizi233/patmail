import { describe, expect, it, vi } from 'vitest'
import { loadWorkspacePreferences, defaultWorkspacePreferences, normalizeWorkspacePreferences, preferenceScope, recommendWorkflows, recordWorkflowUse, updateWorkspacePreferences } from '../../../src/workflow/preferences/store'

describe('workspace preferences', () => {
  it('scopes account preferences by origin and operator and isolates local profile', () => {
    expect(preferenceScope()).toBe('local:default')
    expect(preferenceScope({ easyOrigin: 'https://easy.example/path', operatorId: 'ABC' })).toBe('easy:https%3A%2F%2Feasy.example:abc')
    expect(preferenceScope({ easyOrigin: 'https://easy.example', operatorId: '' })).toBe('local:default')
  })
  it('normalizes malformed data and bounds recent and event history', () => {
    const normalized = normalizeWorkspacePreferences({ schemaVersion: 44, categoryOrder: ['a','a',1], recentWorkflowIds: Array.from({length: 12}, (_,i) => `${i}`), usageStatistics: { x: { openCount: -3, recentOpenEvents: Array.from({length:150}, (_,i) => `${i}`) } } }, 'local:test')
    expect(normalized.categoryOrder).toEqual(['a']); expect(normalized.recentWorkflowIds).toHaveLength(10)
    expect(normalized.usageStatistics.x.openCount).toBe(0); expect(normalized.usageStatistics.x.recentOpenEvents).toHaveLength(100)
    expect(normalized.userScope).toBe('local:test')
  })
  it('records bounded usage and generates stable frequency recommendations', async () => {
    const scope = `unit:${Date.now()}`
    await updateWorkspacePreferences(scope, { showRecent: true, showRecommendations: true })
    await recordWorkflowUse(scope, 'z', new Date('2026-12-01T00:00:00Z'))
    await recordWorkflowUse(scope, 'a', new Date('2026-12-02T00:00:00Z'))
    await recordWorkflowUse(scope, 'z', new Date('2026-12-03T00:00:00Z'))
    const value = await updateWorkspacePreferences(scope, current => ({ usageStatistics: current.usageStatistics }))
    expect(value.recentWorkflowIds).toEqual(['z','a'])
    expect(recommendWorkflows(value, Date.parse('2026-12-04T00:00:00Z'))).toEqual(['z','a'])
  })
  it('serializes competing updates and retains fields for the same account', async () => {
    const scope = 'unit:concurrent'
    const otherScope = 'unit:other'
    await Promise.all([
      updateWorkspacePreferences(scope, { pinnedWorkflowIds: ['hague'] }),
      updateWorkspacePreferences(scope, { hiddenWorkflowIds: ['jihua'] }),
      updateWorkspacePreferences(scope, current => ({ favoriteWorkflowIds: [...current.favoriteWorkflowIds, 'billing'] }))
    ])
    await expect(loadWorkspacePreferences(scope)).resolves.toMatchObject({
      revision: 3, pinnedWorkflowIds: ['hague'], hiddenWorkflowIds: ['jihua'], favoriteWorkflowIds: ['billing']
    })
    await expect(loadWorkspacePreferences(otherScope)).resolves.toMatchObject({ revision: 0, pinnedWorkflowIds: [] })
  })

  it('does not accumulate duplicate visit events or track with both features disabled', async () => {
    const scope = 'unit:dedupe'
    const date = new Date('2026-12-01T00:00:00Z')
    await updateWorkspacePreferences(scope, { showRecent: true, showRecommendations: true })
    await recordWorkflowUse(scope, 'billing', date)
    await recordWorkflowUse(scope, 'billing', date)
    await updateWorkspacePreferences(scope, { showRecent: false, showRecommendations: false })
    const saved = await recordWorkflowUse(scope, 'hague', new Date('2026-12-02T00:00:00Z'))
    expect(saved.usageStatistics.billing.openCount).toBe(1)
    expect(saved.usageStatistics.hague).toBeUndefined()
    expect(saved.recentWorkflowIds).toEqual(['billing'])
    expect(recommendWorkflows(saved)).toEqual([])
  })

  it('rejects unsuccessful Chrome Storage writes without publishing the patch', async () => {
    const set = vi.fn().mockRejectedValue(new Error('storage unavailable'))
    vi.stubGlobal('chrome', { storage: { local: { set, get: vi.fn().mockResolvedValue({}) } } })
    const original = Object.getOwnPropertyDescriptor(navigator, 'locks')
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_: string, run: () => unknown) => run() } })
    try {
      await expect(updateWorkspacePreferences('unit:failed-write', { pinnedWorkflowIds: ['hague'] })).rejects.toThrow('storage unavailable')
      await expect(loadWorkspacePreferences('unit:failed-write')).resolves.toMatchObject({ pinnedWorkflowIds: [] })
    } finally {
      if (original) Object.defineProperty(navigator, 'locks', original)
      else Reflect.deleteProperty(navigator, 'locks')
      vi.unstubAllGlobals()
    }
  })

  it('discards a record from another scope and normalizes legacy settings idempotently', () => {
    const old = { schemaVersion: 0, preferredLandingView: 'categories', pinnedWorkflowIds: ['hague', 'hague'] }
    const migrated = normalizeWorkspacePreferences(old)
    expect(migrated).toMatchObject({ schemaVersion: 1, preferredLandingView: 'workspace', showRecent: false, showRecommendations: false, pinnedWorkflowIds: ['hague'] })
    expect(normalizeWorkspacePreferences(migrated)).toEqual(migrated)
    expect(normalizeWorkspacePreferences(migrated, 'unit:other').pinnedWorkflowIds).toEqual([])
  })

  it('defaults recent and recommendations to false and persists classic landing view', async () => {
    const defaults = defaultWorkspacePreferences('unit:defaults')
    expect(defaults.showRecent).toBe(false)
    expect(defaults.showRecommendations).toBe(false)
    expect(normalizeWorkspacePreferences({}).showRecent).toBe(false)
    expect(normalizeWorkspacePreferences({}).showRecommendations).toBe(false)
    await updateWorkspacePreferences('unit:defaults', { preferredLandingView: 'classic' })
    await expect(loadWorkspacePreferences('unit:defaults')).resolves.toMatchObject({ preferredLandingView: 'classic' })
  })

  it('remaps and dedupes legacy qihu360 workflow IDs and merges usage statistics', () => {
    const normalized = normalizeWorkspacePreferences({
      pinnedWorkflowIds: ['qihu360Proposal', 'hague', 'qihu360Transfer'],
      favoriteWorkflowIds: ['qihu360Transfer', 'qihu360Proposal'],
      favoriteOrder: ['qihu360Proposal', 'qihu360Transfer'],
      recentWorkflowIds: ['qihu360Transfer', 'hague', 'qihu360Proposal'],
      flatWorkflowOrder: ['qihu360Proposal', 'qihu360Transfer', 'billing'],
      workflowOrderByCategory: {
        'proposal-management': ['qihu360Proposal', 'qihu360Transfer', 'geelyProposal'],
      },
      usageStatistics: {
        qihu360Proposal: { openCount: 3, lastUsedAt: '2026-12-01T00:00:00Z', recentOpenEvents: ['e1', 'e2'] },
        qihu360Transfer: { openCount: 5, lastUsedAt: '2026-12-05T00:00:00Z', recentOpenEvents: ['e2', 'e3'] },
      },
    }, 'local:migrate360')

    expect(normalized.pinnedWorkflowIds).toEqual(['qihu360Workspace', 'hague'])
    expect(normalized.favoriteWorkflowIds).toEqual(['qihu360Workspace'])
    expect(normalized.favoriteOrder).toEqual(['qihu360Workspace'])
    expect(normalized.recentWorkflowIds).toEqual(['qihu360Workspace', 'hague'])
    expect(normalized.flatWorkflowOrder).toEqual(['qihu360Workspace', 'billing'])
    expect(normalized.workflowOrderByCategory['proposal-management']).toEqual(['qihu360Workspace', 'geelyProposal'])
    expect(normalized.usageStatistics.qihu360Proposal).toBeUndefined()
    expect(normalized.usageStatistics.qihu360Transfer).toBeUndefined()
    expect(normalized.usageStatistics.qihu360Workspace).toEqual({
      workflowId: 'qihu360Workspace',
      openCount: 8,
      lastUsedAt: '2026-12-05T00:00:00Z',
      recentOpenEvents: ['e1', 'e2', 'e3'],
    })
  })

})
