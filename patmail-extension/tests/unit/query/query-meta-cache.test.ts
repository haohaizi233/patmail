import { beforeEach, describe, expect, it } from 'vitest'
import {
  peekQueryMeta,
  queryMetaScope,
  readQueryMeta,
  reconcileQueryMeta,
  resetQueryMetaCacheForTests,
} from '../../../src/query/query-meta-cache'
import {
  peekHistoryList,
  reconcileHistoryList,
  resetHistoryListCacheForTests,
} from '../../../src/query/history-list-cache'
import {
  resetNoticeInitCacheForTests,
  sameNoticeInitSnapshot,
} from '../../../src/query/notice-init-cache'
import type { NoticeInitData } from '../../../src/api/notice-types'

function makeNoticeInit(overrides: Partial<NoticeInitData> = {}): NoticeInitData {
  return {
    applyTypes: [{ value: '1', label: '发明' }],
    agencies: [],
    directions: [],
    applyTags: [],
    branches: [],
    countries: [],
    fileTypes: [],
    users: [],
    cpcAccounts: [],
    defaultTzsStartDate: '2023-01-01',
    handCount: 0,
    nolaiutoCount: 0,
    warnings: [],
    ...overrides,
  }
}

describe('query-meta-cache', () => {
  beforeEach(() => {
    resetQueryMetaCacheForTests()
    resetHistoryListCacheForTests()
    resetNoticeInitCacheForTests()
  })

  it('reconciles with diff-only overwrite and protects non-empty cache against empty incoming results', async () => {
    const scope = queryMetaScope('patent-init', 'user-1')
    expect(peekQueryMeta(scope)).toBeNull()
    expect(await readQueryMeta(scope)).toBeNull()

    const first = await reconcileQueryMeta(scope, { items: ['a', 'b'] }, {
      isMeaningful: value => value.items.length > 0,
    })
    expect(first).toEqual({ value: { items: ['a', 'b'] }, changed: true, applied: true })
    expect(peekQueryMeta<{ items: string[] }>(scope)).toEqual({ items: ['a', 'b'] })

    // 相同内容不重复覆盖
    const same = await reconcileQueryMeta(scope, { items: ['a', 'b'] }, {
      isMeaningful: value => value.items.length > 0,
    })
    expect(same).toEqual({ value: { items: ['a', 'b'] }, changed: false, applied: false })

    // 失败或空结果不可覆盖已有非空缓存
    const empty = await reconcileQueryMeta(scope, { items: [] as string[] }, {
      isMeaningful: value => value.items.length > 0,
    })
    expect(empty).toEqual({ value: { items: ['a', 'b'] }, changed: false, applied: false })
    expect(peekQueryMeta<{ items: string[] }>(scope)).toEqual({ items: ['a', 'b'] })

    // 有差异时正常覆盖
    const diff = await reconcileQueryMeta(scope, { items: ['a', 'b', 'c'] }, {
      isMeaningful: value => value.items.length > 0,
    })
    expect(diff).toEqual({ value: { items: ['a', 'b', 'c'] }, changed: true, applied: true })

    // 显式 allowEmpty 时允许清空
    const cleared = await reconcileQueryMeta(scope, { items: [] as string[] }, {
      isMeaningful: value => value.items.length > 0,
      allowEmpty: true,
    })
    expect(cleared).toEqual({ value: { items: [] }, changed: true, applied: true })
  })

  it('reconciles history lists per surface with non-empty guard and diff detection', async () => {
    const initial = [
      { id: '1', name: '模板A', source: 'easy' as const },
      { id: '2', name: '模板B', source: 'easy' as const },
    ]
    const first = await reconcileHistoryList('user-1', 'patent', initial)
    expect(first.changed).toBe(true)
    expect(peekHistoryList('user-1', 'patent')).toEqual(initial)

    const unchanged = await reconcileHistoryList('user-1', 'patent', [...initial])
    expect(unchanged.changed).toBe(false)

    const emptyRejected = await reconcileHistoryList('user-1', 'patent', [])
    expect(emptyRejected.changed).toBe(false)
    expect(emptyRejected.list).toEqual(initial)

    const updated = [{ id: '1', name: '模板A-新', source: 'easy' as const }]
    const changed = await reconcileHistoryList('user-1', 'patent', updated)
    expect(changed.changed).toBe(true)
    expect(changed.list).toEqual(updated)

    const cleared = await reconcileHistoryList('user-1', 'patent', [], { allowEmpty: true })
    expect(cleared.changed).toBe(true)
    expect(cleared.list).toEqual([])
  })

  it('detects notice init snapshot equality ignoring warnings', () => {
    const a = { initData: makeNoticeInit({ warnings: ['w1'] }), userOptions: [{ value: 'u1', label: '张三' }] }
    const b = { initData: makeNoticeInit({ warnings: ['w2'] }), userOptions: [{ value: 'u1', label: '张三' }] }
    const c = { initData: makeNoticeInit({ applyTypes: [{ value: '2', label: '实用新型' }] }), userOptions: [{ value: 'u1', label: '张三' }] }
    expect(sameNoticeInitSnapshot(null, a)).toBe(false)
    expect(sameNoticeInitSnapshot(a, b)).toBe(true)
    expect(sameNoticeInitSnapshot(a, c)).toBe(false)
  })
})
