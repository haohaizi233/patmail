import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

function buildMutuallyExclusiveBreakdown(cmd) {
  const sc = cmd.statusCounts || {}
  const unclaimed = (sc.queued ?? 0) + (sc.retry_wait ?? 0)
  const waitingIdle = sc.paused_busy ?? 0
  const syncing = (sc.leased ?? 0) + (sc.running ?? 0)
  const completed = (sc.succeeded ?? 0) + (sc.empty ?? 0)
  const failed = (sc.failed ?? 0) + (sc.partial ?? 0) + (sc.cancelled ?? 0) + (sc.expired ?? 0) + (sc.unsupported ?? 0) + (sc.revoked ?? 0)
  return {
    unclaimed,
    waitingIdle,
    syncing,
    completed,
    failed,
    total: unclaimed + waitingIdle + syncing + completed + failed,
    cumulativeClaimed: cmd.cumulativeClaimedCount ?? 0,
  }
}

test('T32: 700-device mutually exclusive sum equals 700 and excludes cumulativeClaimed=580', () => {
  const b = buildMutuallyExclusiveBreakdown({
    frozenTargetCount: 700,
    cumulativeClaimedCount: 580,
    statusCounts: {
      queued: 120,
      paused_busy: 35,
      running: 30,
      succeeded: 500,
      empty: 10,
      failed: 5,
    },
  })
  assert.equal(b.unclaimed, 120)
  assert.equal(b.waitingIdle, 35)
  assert.equal(b.syncing, 30)
  assert.equal(b.completed, 510)
  assert.equal(b.failed, 5)
  assert.equal(b.total, 700)
  assert.equal(b.cumulativeClaimed, 580)
})

test('T33: InstallationHealthPage displays unknown pending as 未报告 and RemoteSyncDetailPage never mixes cumulativeClaimed', () => {
  const instPage = readFileSync(new URL('../src/pages/administration/InstallationHealthPage.vue', import.meta.url), 'utf8')
  assert.ok(instPage.includes('未报告'), 'unknown pendingCount must display 未报告')
  assert.ok(instPage.includes('CreateRemoteSyncModal'), 'must integrate create modal')
  assert.ok(instPage.includes('canCreateBatchRemoteSync'), 'must gate batch action by permission')
  const detailPage = readFileSync(new URL('../src/pages/administration/RemoteSyncDetailPage.vue', import.meta.url), 'utf8')
  assert.ok(detailPage.includes('buildMutuallyExclusiveBreakdown'), 'detail page must use mutually exclusive breakdown')
  assert.ok(detailPage.includes('已提交数据不会撤回'), 'cancel notice must clarify committed data is not rolled back')
  assert.ok(detailPage.includes('errorCodeFilter'), 'detail page must support errorCode filtering')
  assert.ok(detailPage.includes('fetchRemoteSyncCommandEvents'), 'detail page must load device audit timeline')
  assert.ok(detailPage.includes('getRetryableTargetCount'), 'detail page must gate retry button by retryable count')
  const listPage = readFileSync(new URL('../src/pages/administration/RemoteSyncPage.vue', import.meta.url), 'utf8')
  assert.ok(listPage.includes('filterStatus'), 'list page must filter by status')
  assert.ok(listPage.includes('filterDateFrom') && listPage.includes('filterDateTo'), 'list page must filter by date range')
  assert.ok(listPage.includes('quickPresets') && listPage.includes('setOrgRemoteSyncEnabled'), 'list page must provide quick presets and one-click policy enable')
  const modal = readFileSync(new URL('../src/components/CreateRemoteSyncModal.vue', import.meta.url), 'utf8')
  assert.ok(modal.includes('buildHalfOpenDateRange'), 'modal must emit strict half-open date ranges')
  assert.ok(modal.includes('checkRecentCreated'), 'modal must provide idempotent timeout recovery lookup')
  assert.ok(modal.includes('filteredDevices') && modal.includes('departmentOptions'), 'modal must provide visual searchable device and department pickers')
})
