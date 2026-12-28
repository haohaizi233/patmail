import assert from 'node:assert/strict'
import test from 'node:test'
import { clearCatalogCache, fetchWorkflowCatalog, getCachedWorkflowCatalog } from '../src/services/api.ts'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('concurrent first-load shares one physical request and populates cache for both callers', async () => {
  clearCatalogCache()
  let calls = 0
  const item = { workflowId: 'patent-annuity-verification', displayName: '年费智能核查', categoryId: 'annuity' }
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls += 1
    await new Promise(r => setTimeout(r, 20))
    return jsonResponse({ items: [item] })
  }
  try {
    const [r1, r2] = await Promise.all([
      fetchWorkflowCatalog('tok-a'),
      fetchWorkflowCatalog('tok-a'),
    ])
    assert.equal(calls, 1)
    assert.equal(r1.status, 'loaded')
    assert.equal(r2.status, 'loaded')
    assert.equal(r1.items.length, 1)
    assert.equal(r2.items.length, 1)
    assert.equal(getCachedWorkflowCatalog().length, 1)
  } finally {
    globalThis.fetch = origFetch
    clearCatalogCache()
  }
})

test('force refresh and logout prevent stale late response from overwriting cache', async () => {
  clearCatalogCache()
  const origFetch = globalThis.fetch
  let resolveSlow
  let call = 0
  globalThis.fetch = () => {
    call += 1
    if (call === 1) {
      return new Promise(r => {
        resolveSlow = () => r(jsonResponse({ items: [{ workflowId: 'old-wf', displayName: '旧工作流', categoryId: 'old' }] }))
      })
    }
    return Promise.resolve(jsonResponse({ items: [{ workflowId: 'new-wf', displayName: '新工作流', categoryId: 'new' }] }))
  }
  try {
    const slowP = fetchWorkflowCatalog('tok-a')
    const fresh = await fetchWorkflowCatalog('tok-a', { force: true })
    assert.equal(fresh.status, 'loaded')
    assert.equal(fresh.items[0].workflowId, 'new-wf')
    resolveSlow()
    await slowP
    assert.equal(getCachedWorkflowCatalog()[0].workflowId, 'new-wf')

    // Logout clears cache; account switch fetches fresh
    clearCatalogCache()
    assert.equal(getCachedWorkflowCatalog().length, 0)
  } finally {
    globalThis.fetch = origFetch
    clearCatalogCache()
  }
})

test('403/error preserves previously cached catalog items', async () => {
  clearCatalogCache()
  const origFetch = globalThis.fetch
  let call = 0
  globalThis.fetch = async () => {
    call += 1
    if (call === 1) {
      return jsonResponse({ items: [{ workflowId: 'wf-keep', displayName: '保留项', categoryId: 'cat' }] })
    }
    return jsonResponse({ detail: 'forbidden' }, 403)
  }
  try {
    const ok = await fetchWorkflowCatalog('tok-a')
    assert.equal(ok.status, 'loaded')
    const denied = await fetchWorkflowCatalog('tok-a', { force: true })
    assert.equal(denied.status, 'forbidden')
    assert.equal(denied.items.length, 1)
    assert.equal(getCachedWorkflowCatalog()[0].workflowId, 'wf-keep')
  } finally {
    globalThis.fetch = origFetch
    clearCatalogCache()
  }
})
