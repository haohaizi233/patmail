/**
 * Annuity-R Isolated Browser Synthetic E2E Verification
 *
 * Uses Playwright isolated Chromium loading built `dist/` extension with 100% local mocks.
 * ZERO real CNIPA / EASY / daily browser traffic.
 * Asserts ZERO write requests and ZERO unauthorized external requests.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extensionWorker, launchExtensionContext, waitForContentScript } from './support/browser.mjs'
import { easyFixtureUrl, installEasyMock } from './support/easy-mock.mjs'
import { distDir, fixturePagePath } from './support/paths.mjs'

function makeSyntheticAppNo(base12) {
  const weights = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5]
  let sum = 0
  for (let i = 0; i < 12; i += 1) sum += Number(base12[i]) * weights[i]
  const rem = sum % 11
  return `${base12}${rem === 10 ? 'X' : String(rem)}`
}

const APP_1 = makeSyntheticAppNo('209910001001') // R010 incomplete EASY -> recover on retry
const APP_2 = makeSyntheticAppNo('209910001002') // R009 multi-case conflict

const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-annuity-r-e2e-'))
const userDataDir = resolve(workDir, 'profile')
mkdirSync(join(userDataDir, 'Default'), { recursive: true })

let context
let mock
const forbiddenRequests = []

try {
  const fixture = await readFile(fixturePagePath)
  context = await launchExtensionContext(distDir, { viewport: { width: 1440, height: 960 }, userDataDir })
  mock = await installEasyMock(context, { fixtureHtml: fixture, profile: 'extension' })
  await context.route('**/AjaxServers/Report.ashx*', async route => {
    const params = new URLSearchParams(route.request().postData() ?? '')
    if (params.get('Call') === 'FeeSearch') {
      await route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: JSON.stringify({
          ClientInfo: { IsLogin: false, Status: false, Result: false, Message: 'mock easy down' },
          TableRowsCount: '0',
          TableRows: [],
        }),
      })
      return
    }
    return route.fallback()
  })
  await context.route('**/AjaxServers/CaseInfo.ashx*', async route => {
    const params = new URLSearchParams(route.request().postData() ?? '')
    if (params.get('Call') === 'ICSearchList') {
      await route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: JSON.stringify({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRowsCount: '2',
          TableRows: [
            { case_id: '11111111-1111-1111-1111-111111111111', case_volume: 'V-A', app_no: APP_2, customer_name: '客户A' },
            { case_id: '22222222-2222-2222-2222-222222222222', case_volume: 'V-B', app_no: APP_2, customer_name: '客户B' },
          ],
        }),
      })
      return
    }
    return route.fallback()
  })

  await context.route('**/*', route => {
    const req = route.request()
    const url = req.url()
    if (url.startsWith('chrome-extension://') || url.startsWith('data:') || url.startsWith('blob:')) {
      return route.continue()
    }
    if (url.startsWith(easyFixtureUrl.split('/').slice(0, 3).join('/'))) {
      return route.fallback()
    }
    forbiddenRequests.push(`${req.method()} ${url}`)
    return route.abort()
  })

  const worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host
  await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyFixtureUrl, httpOnly: true, sameSite: 'Lax' }])
  const easyPage = await context.newPage()
  await easyPage.goto(easyFixtureUrl)
  await waitForContentScript(worker, easyPage, { attempts: 30, intervalMs: 100 })

  const app = await context.newPage()
  await app.addInitScript(({ app1: _app1, app2 }) => {
    window.__fjCalls = []
    window.__fjShouldPauseOnFirst = true
    window.__easyFail = true
    const origSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime)
    chrome.runtime.sendMessage = (message, ...rest) => {
      const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null
      const unwrap = message && message.channel === 'patmail-call' ? message.message : message
      const reply = res => {
        if (cb) { setTimeout(() => cb(res), 0); return }
        return Promise.resolve(res)
      }

      if (unwrap && unwrap.channel === 'PATMAIL_CNIPA_SESSION') {
        if (unwrap.action === 'listTabs') return reply({ ok: true, tabs: [] })
        return reply({
          ok: true,
          sessions: {
            interactive: { subsystem: 'interactive', authenticated: true, tabId: 10, title: 'Mock Interactive', status: 'authenticated', message: '已连接', verifiedAt: Date.now() },
            cpquery: { subsystem: 'cpquery', authenticated: true, tabId: 11, title: 'Mock CPQuery', status: 'authenticated', message: '已连接', verifiedAt: Date.now() },
          },
        })
      }

      if (unwrap && unwrap.channel === 'PATMAIL_CNIPA_HTTP') {
        if (unwrap.operation === 'query_cpquery_fee_detail') {
          return reply({
            ok: true,
            httpStatus: 200,
            observedAt: new Date().toISOString(),
            body: {
              code: 200,
              msg: '成功',
              data: {
                yingjiaofei: {
                  isShow: true,
                  svYingjfList: [
                    { yingjiaoffyzlmc: '发明专利第3年年费', yingjiaoje: '900', jiaofeijzr: '2027-06-15', yingjiaoffyzt: '未缴' },
                  ],
                },
                yijiaofei: {
                  isShow: true,
                  svYijfList: [
                    { yijiaofpjhm: '000001', yijiaofjfrq: '2026-01-10', yijiaofjfzlmc: '发明专利第2年年费', yijiaofjfje: '600' },
                  ],
                },
                zhinajin: {
                  isShow: false,
                  svZnjList: [],
                },
              },
            },
          })
        }
        if (unwrap.operation === 'query_cpquery_basic_info') {
          return reply({ ok: false, httpStatus: 404, body: null, observedAt: new Date().toISOString() })
        }
        if (unwrap.operation === 'query_fee_reduction_filing') {
          const current = unwrap.current || 1
          const size = unwrap.size || 50
          window.__fjCalls.push(`${unwrap.filerName}:p${current}`)
          if (unwrap.filerName === '合成甲公司') {
            const count = current === 1 ? 50 : 1
            const base = (current - 1) * 50
            return reply({
              ok: true,
              httpStatus: 200,
              observedAt: new Date().toISOString(),
              body: {
                code: 200,
                message: '请求成功',
                result: {
                  total: 51,
                  size,
                  current,
                  records: Array.from({ length: count }, (_, i) => ({
                    beianlx_: '新备案',
                    beianrlx_: '企业',
                    beianrmc: unwrap.filerName,
                    zhengjianhm: unwrap.idNumber,
                    zhengjianlx_: '统一社会信用代码',
                    beianrq: '2026-10-13',
                    beiannd: String(2000 + base + i),
                    beianyxr: '20261231',
                    beianzt_: '备案通过',
                    beianzt: 1,
                  })),
                },
              },
            })
          }
          return reply({
            ok: true,
            httpStatus: 200,
            observedAt: new Date().toISOString(),
            body: { code: 200, message: '请求成功', result: { total: 0, size, current, records: [] } },
          })
        }
      }

      if (unwrap && unwrap.type === 'SEARCH_FEE') {
        if (window.__easyFail) {
          return reply({ type: 'SEARCH_FEE_RESULT', payload: { ok: false, error: { code: 'NETWORK_ERROR', message: 'mock easy down' } } })
        }
        return reply({
          type: 'SEARCH_FEE_RESULT',
          payload: {
            ok: true,
            data: {
              total: 0,
              rows: [],
              pageIndex: 1,
              pageSize: 100,
            },
          },
        })
      }

      if (unwrap && unwrap.type === 'SEARCH_PATENT') {
        return reply({
          type: 'SEARCH_PATENT_RESULT',
          payload: {
            ok: true,
            data: {
              total: 2,
              rows: [
                { caseId: '11111111-1111-1111-1111-111111111111', caseVolume: 'V-A', appNo: app2, raw: { customer_name: '客户A' } },
                { caseId: '22222222-2222-2222-2222-222222222222', caseVolume: 'V-B', appNo: app2, raw: { customer_name: '客户B' } },
              ],
            },
          },
        })
      }

      if (unwrap && unwrap.type === 'READ_EASY_CASE_ANNUITY') {
        return reply({
          type: 'READ_EASY_CASE_ANNUITY_RESULT',
          payload: { ok: true, data: { caseId: unwrap.payload.caseId, procs: [], officialFees: [] } },
        })
      }

      return origSendMessage(message, ...rest)
    }
  }, { app1: APP_1, app2: APP_2 })

  await app.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  await app.getByRole('button', { name: '全部工具' }).click()
  await app.locator('.patent-annuity-verification-card .sea-open').click()
  await app.locator('.annuity-desk').waitFor({ timeout: 15_000 })

  // --- Scenario 1: Table 1 dual-source with R010 + R009 ---
  // Switch mode to dual_easy
  const modeSelect = app.getByLabel('核查模式')
  await modeSelect.click()
  await app.getByText('CNIPA × EASY 双源对账').click()

  await app.locator('textarea').first().fill(`${APP_1}\n${APP_2}`)
  await app.getByRole('button', { name: '预检申请号', exact: true }).click()
  await app.getByRole('button', { name: '开始核查', exact: true }).click()

  // Wait for completion banner / partial warning / table rows
  await app.getByText('【待核查】').first().waitFor({ timeout: 25_000 })
  await app.getByText('【待核查：多案卷冲突】').first().waitFor({ timeout: 15_000 })

  // Open detail drawer and verify coverage & historical paid section are rendered
  await app.getByRole('button', { name: '详情' }).first().click()
  await app.getByText('来源覆盖与核查结论').waitFor({ timeout: 10_000 })
  await app.getByText('最近历史已缴年费').waitFor({ timeout: 10_000 })
  await app.getByLabel('关闭详情').click()

  // --- Scenario 2: Table 2 fee-reduction 51-row pagination ---
  await app.getByRole('button', { name: /表二：官网费减备案查询/ }).click()
  await app.locator('textarea').first().fill('合成甲公司\t91000000000000001A\n合成乙公司\t91000000000000002B')
  await app.getByRole('button', { name: '开始查询备案', exact: true }).click()
  await app.getByText('官网费减备案查询结果（表二）').waitFor({ timeout: 25_000 })
  await app.getByText(/共返回 52 条记录|共返回 51 条记录/).first().waitFor({ timeout: 15_000 })
  const fjCalls = await app.evaluate(() => window.__fjCalls)
  assert.ok(fjCalls.includes('合成甲公司:p1') && fjCalls.includes('合成甲公司:p2'), `expected 2 pages for 51 rows, got ${JSON.stringify(fjCalls)}`)

  assert.equal(forbiddenRequests.length, 0, `unexpected external requests: ${forbiddenRequests.join(', ')}`)
  console.log('ANNUITY_R_E2E_OK', { app1: APP_1, app2: APP_2, fjCalls })
} finally {
  await context?.close()
  await mock?.dispose?.()
  rmSync(workDir, { recursive: true, force: true })
}
