import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { extensionWorker, gotoWithRetry, launchExtensionContext } from './support/browser.mjs'
import { distDir } from './support/paths.mjs'
import { easyOrigin, easyFixtureUrl } from './support/easy-mock.mjs'

const operator = '11111111-1111-1111-1111-111111111111'
const guid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const cases = [
  { volume: 'PA23112906CND-NYS', caseId: guid(1), procId: guid(3), stage: '一通', remark: '原人工备注', writes: 0 },
  { volume: 'PA23112906CND-NYS', caseId: guid(1), procId: guid(4), stage: '二通', remark: '原人工备注', writes: 0 },
]
const peCase = {
  volume: 'PE22121761CN',
  caseId: guid(10),
  procId: guid(11),
  oaId: guid(12),
  stage: '一通',
  remark: '',
  writes: 0,
}
const allCases = [...cases, peCase]
const context = await launchExtensionContext(distDir, { viewport: { width: 1440, height: 900 } })

await context.route(/^https?:/, route => {
  const request = route.request()
  const url = new URL(request.url())
  if (url.origin !== easyOrigin) return route.abort()
  if (!url.pathname.endsWith('.ashx')) {
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<title>Fixture EASY</title><main>模拟案件系统</main>' })
  }
  const params = new URLSearchParams(request.postData() ?? url.search)
  const element = params.get('Element') ?? ''
  const row = allCases.find(item => [params.get('case_id'), params.get('proc_id')].includes(item.caseId) ||
    params.get('proc_id') === item.procId || element.includes(item.procId) || element.includes(item.volume) ||
    params.get('case_volume') === item.volume || params.get('oa_id') === item.oaId)
  const reply = (data = {}, Result = true) => route.fulfill({
    json: { ClientInfo: { Status: true, IsLogin: true, Result }, ...data }
  })
  switch (params.get('Call')) {
    case 'GetUserModel':
      return reply({ UserModel: { user_id: operator, user_name: 'fixture', Name: '测试员' } })
    case 'ICSearchList':
      return reply({ TableRowsCount: row ? 1 : 0, TableRows: row ? [{ case_volume: row.volume, case_id: row.caseId }] : null })
    case 'GetProcList':
      return reply({ TableRows: allCases.filter(item => item.caseId === row.caseId).map(item => ({
        case_id: item.caseId, proc_id: item.procId, ctrl_proc: '处理审查意见', review_stage: item.stage,
      })) }, false)
    case 'LoadNoticeInfo':
      if (row === peCase) {
        return reply({
          NoticeInfo: { oa_id: '', doc_no: '2026091900036370', doc_date: '2026-09-19', doc_name: '第一次审查意见通知书' },
          HeBoList: null,
        }, false)
      }
      return reply({ HeBoList: [{ reject_law: '第22条' }, { reject_law: '第22条' }, { reject_law: '第26条' }] }, false)
    case 'GetImportNoticeList':
      if (row === peCase) {
        return reply({
          TableRowsCount: 1,
          TableRows: [{
            case_id: peCase.caseId,
            case_volume: peCase.volume,
            oa_id: peCase.oaId,
            oa_name: '第一次审查意见通知书',
            FaWenRQ: '2026-09-19',
            file_no: 'A00111008368',
            file_name: 'PE22121761CN-第一次审查意见通知书.pdf',
          }],
        })
      }
      return reply({ TableRowsCount: 0, TableRows: null })
    case 'GetNoticehebo':
      if (row === peCase) {
        return reply({ TableRowsCount: 1, TableRows: [{ reject_law: '专利法第22条第3款' }] })
      }
      return reply({ TableRowsCount: 0, TableRows: null })
    case 'GetPatentData':
      return reply({ p_proc_info: [{ case_id: row.caseId, proc_id: row.procId, proc_note: row.remark }] }, false)
    case 'GetOldUpdateTime':
      return reply({ oldUpdateTime: '2026-12-14 10:00:00' }, false)
    case 'IsNewInfo':
      return reply()
    case 'SaveProcInfo':
      row.writes++
      if (row === peCase) {
        assert.match(element, /&lt;proc_note&gt;专利法第22条第3款&lt;\/proc_note&gt;/)
        row.remark = '专利法第22条第3款'
        return reply()
      }
      assert.match(element, /&lt;proc_note&gt;原人工备注\n第22条\n第26条&lt;\/proc_note&gt;/)
      if (row === cases[0]) return route.fulfill({ status: 503, body: 'lost response' })
      row.remark += '\n第22条\n第26条'
      return reply()
    default:
      return reply({ TableRows: [] })
  }
})

try {
  const easy = await context.newPage()
  await gotoWithRetry(easy, easyFixtureUrl)
  const worker = await extensionWorker(context)
  const app = await context.newPage()
  await gotoWithRetry(app, `chrome-extension://${new URL(worker.url()).host}/app.html#/workflow`)
  await app.evaluate(async origin => {
    const tabs = await chrome.tabs.query({})
    const tab = tabs.find(candidate => candidate.url?.startsWith(origin + '/'))
    if (!tab?.id) throw new Error('EASY fixture tab missing')
    const bound = await chrome.runtime.sendMessage({ type: 'WORKSPACE', payload: { action: 'bind', tabId: tab.id } })
    if (!bound?.payload?.ok) throw new Error(JSON.stringify(bound))
  }, easyOrigin)

  await app.getByLabel('搜索工作流').fill('引用法条自动备注')
  await app.locator('[data-workflow-id="lawArticleRemarks"]').getByRole('button', { name: '开始使用', exact: true }).click()
  await app.getByRole('textbox', { name: '我方文号' }).fill(cases[0].volume)
  await app.getByRole('button', { name: '预检引用法条' }).click()
  await app.getByRole('button', { name: '批量写入（2）' }).waitFor()
  await app.locator('[role="progressbar"]').waitFor()
  assert.equal(cases.reduce((total, row) => total + row.writes, 0), 0)

  // 容灾点 1：预检完成后刷新页面，验证 WAL 自动恢复 PA23112906CND-NYS 预检现场与进度
  await app.reload()
  await app.getByRole('button', { name: '批量写入（2）' }).waitFor()
  await app.locator('[role="progressbar"]').waitFor()
  const first = app.getByRole('row').filter({ hasText: '一通' })
  const second = app.getByRole('row').filter({ hasText: '二通' })
  await first.getByText('可写入', { exact: true }).waitFor()
  await second.getByRole('checkbox').uncheck()
  await app.getByRole('button', { name: '批量写入（1）' }).waitFor()
  assert.equal(await first.getByRole('checkbox').isChecked(), true)
  await second.getByRole('checkbox').check()

  await app.getByRole('button', { name: '批量写入（2）' }).click()
  await app.getByRole('button', { name: '开始写入', exact: true }).click()
  await first.getByText('待核验', { exact: true }).waitFor()
  await second.getByText('写入成功', { exact: true }).waitFor()
  assert.deepEqual(cases.map(row => row.writes), [1, 1])

  // 容灾点 2：写入中途（PA23112906CND-NYS 处于待核验）刷新页面，验证 WAL 恢复待核验与已写入状态
  await app.reload()
  await first.getByText('待核验', { exact: true }).waitFor()
  await second.getByText('写入成功', { exact: true }).waitFor()

  const unfinishedDownload = app.waitForEvent('download')
  await app.getByRole('button', { name: '导出未完成文号' }).click()
  const file = await unfinishedDownload
  await app.locator('input[type=file]').setInputFiles({
    name: file.suggestedFilename(),
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: await readFile(await file.path())
  })
  await app.waitForFunction(volume => document.querySelector('#law-remark-volumes')?.value === volume, cases[0].volume)

  await app.evaluate(() => chrome.storage.local.set({ 'patmail.writeSwitch.v1': false }))
  await app.getByText('写开关已关闭，可继续预检、回读和导出。', { exact: true }).waitFor()
  cases[0].remark += '\n第22条\n第26条'
  await app.getByRole('button', { name: '回读核验' }).click()
  await first.getByText('回读确认', { exact: true }).waitFor()
  assert.deepEqual(cases.map(row => row.writes), [1, 1])

  // 容灾点 3：切换到中小客户后刷新页面，不应回退到全局大客户；再切回大客户仍保留大客户 WAL 现场
  await app.getByRole('radio', { name: /中小客户/ }).click()
  await app.reload()
  await app.getByRole('radio', { name: /中小客户/ }).waitFor()
  assert.equal(await app.getByRole('radio', { name: /中小客户/ }).getAttribute('aria-checked'), 'true')
  await app.getByRole('radio', { name: /大客户/ }).click()
  await first.getByText('回读确认', { exact: true }).waitFor()

  // 回归点 4：模拟 PE22121761CN（LoadNoticeInfo oa_id 断链 + HeBoList 为空），验证从来文库补齐并成功写入
  await app.evaluate(() => chrome.storage.local.set({ 'patmail.writeSwitch.v1': true }))
  await app.getByRole('textbox', { name: '我方文号' }).fill(peCase.volume)
  await app.getByRole('button', { name: '预检引用法条' }).click()
  await app.getByText('待写入引用法条（已从来文库补齐）。', { exact: true }).waitFor()
  await app.getByRole('button', { name: '批量写入（1）' }).click()
  await app.getByRole('button', { name: '开始写入', exact: true }).click()
  await app.getByRole('row').filter({ hasText: peCase.volume }).getByText('写入成功', { exact: true }).waitFor()
  assert.equal(peCase.writes, 1)
  console.log('Law remarks E2E passed: PA23112906CND-NYS + PE22121761CN notice-library fallback, WAL reload recovery, mode persistence, and read-only receipt verification.')
} finally {
  await context.close()
}
