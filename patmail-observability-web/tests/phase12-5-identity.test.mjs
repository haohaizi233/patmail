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
  assert.ok(instHealth.includes('所属部门（业务 / 登记）'))
})

test('Phase 12.5-R buildRemoteSyncTargetPayload supports all 8 target kinds and rejects unknown kind', async () => {
  const { buildRemoteSyncTargetPayload } = await import('../src/models/remote-sync.ts')
  assert.deepEqual(buildRemoteSyncTargetPayload({ kind: 'single', installationIds: ['d1'] }), {
    kind: 'single',
    installationIds: ['d1'],
  })
  assert.deepEqual(buildRemoteSyncTargetPayload({ kind: 'selected', installationIds: ['d1', 'd2', 'd1'] }), {
    kind: 'selected',
    installationIds: ['d1', 'd2'],
  })
  assert.deepEqual(buildRemoteSyncTargetPayload({ kind: 'department', departmentId: 'OPS' }), {
    kind: 'department',
    departmentId: 'OPS',
  })
  assert.deepEqual(buildRemoteSyncTargetPayload({ kind: 'extension_version', extensionVersion: '2.5.0' }), {
    kind: 'extension_version',
    extensionVersion: '2.5.0',
  })
  assert.deepEqual(buildRemoteSyncTargetPayload({ kind: 'all_authorized' }), {
    kind: 'all_authorized',
  })
  assert.deepEqual(buildRemoteSyncTargetPayload({ kind: 'account', accountIds: ['acct_1'] }), {
    kind: 'account',
    accountIds: ['acct_1'],
  })
  assert.deepEqual(buildRemoteSyncTargetPayload({ kind: 'accounts', accountIds: ['acct_1', 'acct_2'] }), {
    kind: 'accounts',
    accountIds: ['acct_1', 'acct_2'],
  })
  assert.deepEqual(
    buildRemoteSyncTargetPayload({ kind: 'business_department', businessDepartmentId: 'P', includeDescendants: false }),
    { kind: 'business_department', businessDepartmentId: 'P', includeDescendants: false },
  )
  assert.throws(() => buildRemoteSyncTargetPayload({ kind: 'unexpected_scope' }), /不支持的目标范围类型/)
})

test('Phase 12.5-R AccountsAnalyticsPage and AccountDetailPage propagate filters and separate record/item/unique units', () => {
  const accountsPage = readFileSync(resolve(webRoot, 'src/pages/management/AccountsAnalyticsPage.vue'), 'utf8')
  const detailPage = readFileSync(resolve(webRoot, 'src/pages/management/AccountDetailPage.vue'), 'utf8')
  assert.ok(accountsPage.includes('businessDepartmentId: deptFilter'))
  assert.ok(accountsPage.includes('核验记录（条）'))
  assert.ok(accountsPage.includes('核验业务量（件）'))
  assert.ok(accountsPage.includes('唯一成果（去重）'))
  assert.ok(detailPage.includes('from: filters.value.from || undefined'))
  assert.ok(detailPage.includes('核验业务量（件）'))
  assert.ok(detailPage.includes('<KpiGrid :columns="6">'))
})

test('Phase 12.5-R CreateRemoteSyncModal gates account and business_department scopes on exact permissions', () => {
  const modal = readFileSync(resolve(webRoot, 'src/components/CreateRemoteSyncModal.vue'), 'utf8')
  const perms = readFileSync(resolve(webRoot, 'src/composables/usePermissions.ts'), 'utf8')
  assert.ok(perms.includes('canCreateAccountRemoteSync'))
  assert.ok(perms.includes('canCreateBusinessDeptRemoteSync'))
  assert.ok(modal.includes('v-if="canCreateAccountRemoteSync"'))
  assert.ok(modal.includes('v-if="canCreateBusinessDeptRemoteSync"'))
})

test('Phase 12.5-R2 OverviewPage and WorkflowEfficiencyPage do not fall back on legitimate empty Phase 12.1 items', () => {
  const overview = readFileSync(resolve(webRoot, 'src/pages/management/OverviewPage.vue'), 'utf8')
  const wf = readFileSync(resolve(webRoot, 'src/pages/management/WorkflowEfficiencyPage.vue'), 'utf8')
  assert.ok(overview.includes('res.summary !== undefined || res.organizationId !== undefined'))
  assert.ok(wf.includes('res.summary !== undefined || res.organizationId !== undefined'))
})

test('Phase 12.5-R2 IdentityGovernancePage exposes review_department_observation tab and affected counts', () => {
  const gov = readFileSync(resolve(webRoot, 'src/pages/administration/IdentityGovernancePage.vue'), 'utf8')
  assert.ok(gov.includes('review_department_observation'))
  assert.ok(gov.includes('审核候选观测'))
  assert.ok(gov.includes('affectedEvents'))
  assert.ok(gov.includes('affectedRuns'))
})

test('Phase 12.5-R2 CreateRemoteSyncModal uses server-backed debounced account search and pagination', () => {
  const modal = readFileSync(resolve(webRoot, 'src/components/CreateRemoteSyncModal.vue'), 'utf8')
  const api = readFileSync(resolve(webRoot, 'src/services/identity-api.ts'), 'utf8')
  assert.ok(api.includes('q?: string'))
  assert.ok(modal.includes('ACCOUNT_PAGE_SIZE = 50'))
  assert.ok(modal.includes('selectedAccountMeta'))
  assert.ok(modal.includes('accountLoadError'))
})
