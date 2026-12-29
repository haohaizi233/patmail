import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const webRoot = resolve(import.meta.dirname, '..')

test('Phase 12.5 Web routes and navigation expose /accounts, /accounts/:accountId, and /identity-governance', () => {
  const routes = readFileSync(resolve(webRoot, 'src/app/routes.ts'), 'utf8')
  const nav = readFileSync(resolve(webRoot, 'src/app/navigation.ts'), 'utf8')
  assert.ok(routes.includes("path: '/accounts'"))
  assert.ok(routes.includes("path: '/accounts/:accountId'"))
  assert.ok(routes.includes("path: '/identity-governance'"))
  assert.ok(nav.includes("id: 'accounts'"))
  assert.ok(nav.includes("id: 'identity-governance'"))
})

test('Phase 12.5 RemoteSyncDetailPage renders dual account status section and InstallationHealthPage labels device dept clearly', () => {
  const detail = readFileSync(resolve(webRoot, 'src/pages/administration/RemoteSyncDetailPage.vue'), 'utf8')
  const instHealth = readFileSync(resolve(webRoot, 'src/pages/administration/InstallationHealthPage.vue'), 'utf8')
  assert.ok(detail.includes('account-status-section'))
  assert.ok(detail.includes('按账号聚合状态'))
  assert.ok(instHealth.includes('设备登记部门（非业务部门）'))
})
