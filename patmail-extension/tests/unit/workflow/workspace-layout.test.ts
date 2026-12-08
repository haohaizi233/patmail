import { describe, expect, it } from 'vitest'
import { mergeOrder, moveInOrder, removeWorkflowReferences } from '../../../src/workflow/preferences/layout'
import { defaultWorkspacePreferences } from '../../../src/workflow/preferences/store'

describe('workspace layout', () => {
  it('appends new tools in catalog order and keeps missing references', () => {
    expect(mergeOrder(['b', 'offline', 'a'], ['a', 'b', 'c'])).toEqual(['b', 'offline', 'a', 'c'])
  })
  it('moves an item while preserving relative order of other items', () => {
    expect(moveInOrder(['a', 'offline', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'offline', 'b'])
    expect(moveInOrder(['a', 'b'], 'b', 'missing')).toEqual(['a', 'b'])
  })
  it('cleans references to explicitly deleted tools across independent views', () => {
    const current = { ...defaultWorkspacePreferences(), categoryOrder: ['a'], pinnedWorkflowIds: ['a', 'b'],
      favoriteWorkflowIds: ['a'], favoriteOrder: ['a'], hiddenWorkflowIds: ['a'], recentWorkflowIds: ['a'],
      workflowOrderByCategory: { one: ['a', 'offline'], two: ['b'] },
      usageStatistics: { a: { workflowId: 'a', openCount: 3, lastUsedAt: '', recentOpenEvents: [] } }
    }
    expect({ ...current, ...removeWorkflowReferences(current, 'a') }).toMatchObject({
      categoryOrder: ['a'], pinnedWorkflowIds: ['b'], favoriteWorkflowIds: [], favoriteOrder: [],
      hiddenWorkflowIds: [], recentWorkflowIds: [], workflowOrderByCategory: { one: ['offline'], two: ['b'] },
      usageStatistics: {}
    })
  })
})
