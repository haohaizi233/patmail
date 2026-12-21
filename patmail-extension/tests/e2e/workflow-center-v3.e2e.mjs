import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker, gotoWithRetry } from './support/browser.mjs'
import { distDir, reportsDir } from './support/paths.mjs'

const output = path.join(reportsDir, 'workflow-center-v3')
await mkdir(output, { recursive: true })
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true, ignoreDefaultArgs: ['--hide-scrollbars'],
  viewport: { width: 1440, height: 900 },
  args: [`--disable-extensions-except=${distDir}`, `--load-extension=${distDir}`]
})
const catalogKey = 'patmail.workflowCatalog.v1'
const snapshotKey = 'patmail.connection.snapshot.v1'
const users = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
const attemptedWrites = []
const pageErrors = []
const blocked = async route => {
  if (route.request().method() !== 'GET') attemptedWrites.push(route.request().method())
  await route.abort()
}
await context.route(/^https?:/, blocked)
try {
  const worker = await extensionWorker(context)
  const url = `chrome-extension://${new URL(worker.url()).host}/app.html#/workflow`
  async function openPage() {
    const page = await context.newPage()
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.addInitScript(() => {
      if (!chrome.runtime?.sendMessage) return
      const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime)
      chrome.runtime.sendMessage = function(envelope, callback) {
        const workspace = envelope?.message
        const identity = window.fixtureIdentity
        if (!identity || workspace?.type !== 'WORKSPACE' ||
          !['load', 'listTabs', 'refreshSession'].includes(workspace.payload.action)) {
          return sendMessage(...arguments)
        }
        const { operatorId, connectionVersion } = identity
        const connection = {
          ...identity, easyTabId: 1, lastOperatorId: operatorId, sessionStatus: 'authenticated',
          displayName: `夹具 ${connectionVersion}`, lastDisplayName: `夹具 ${connectionVersion}`,
          accountOffer: null, message: '', lastCheckedAt: ''
        }
        queueMicrotask(() => callback({ type: 'WORKSPACE_RESULT', payload: {
          ok: true, connection, tabs: [], customers: [], templates: [], rules: null, tasks: [], fileManageRuns: [], message: '', forwarded: null, appTab: null
        } }))
      }
      window.fixtureLongTasks = []
      new PerformanceObserver(list => {
        window.fixtureLongTasks.push(...list.getEntries().map(entry => entry.duration))
      }).observe({ type: 'longtask', buffered: true })
    })
    await gotoWithRetry(page, url)
    await button(page, '自定义工作台').waitFor()
    return page
  }
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const tool = (page, id) => page.locator(`article[data-workflow-id="${id}"]`)
  const search = page => page.getByRole('searchbox', { name: '搜索工作流' })
  const shot = (page, name) => page.screenshot({ path: path.join(output, `${name}.png`), animations: 'disabled' })
  const pinned = page => page.getByTestId('workflow-pinned')
  const waitPinned = (page, ids) => page.waitForFunction(expected => {
    const section = document.querySelector('[data-testid="workflow-pinned"]')
    return section && [...section.querySelectorAll('[data-workflow-id]')].map(card => card.dataset.workflowId).join(',') === expected.join(',')
  }, ids)
  const edit = page => button(page, '自定义工作台').click()
  const done = async page => {
    await button(page, '完成').click()
    await button(page, '自定义工作台').waitFor()
  }
  const changeIdentity = async (page, index) => {
    await page.evaluate(async ({ operatorId, snapshotKey, index }) => {
      // The recognized EASY origin is fixture identity only. All HTTP(S) page requests are blocked.
      const identity = { easyOrigin: 'http://183.36.43.66:88', operatorId, connectionVersion: index + 1 }
      window.fixtureIdentity = identity
      await chrome.storage.local.set({ [snapshotKey]: { ...identity, easyTabId: 1, lastOperatorId: operatorId, sessionStatus: 'authenticated' } })
    }, { operatorId: users[index], snapshotKey, index })
    await page.getByText(`夹具 ${index + 1}`, { exact: true }).first().waitFor()
  }

  const page = await openPage()
  const peer = await openPage()
  await shot(page, '01-workspace')
  await button(page, '平铺所有').click()
  assert.equal(await page.locator('article[data-workflow-id]').count(), 19)
  await button(page, '全部工具').click()
  assert.equal(await page.locator('article[data-workflow-id]').count(), 19)
  await shot(page, '02-all-tools')
  await button(page, '我的工作台').click()
  await page.locator('[data-category-id="official-transfer"]').click()
  assert.deepEqual(await page.locator('article[data-workflow-id]').evaluateAll(cards => cards.map(card => card.dataset.workflowId)),
    ['cmbTransfer', 'tclTransfer', 'qihu360Transfer'])
  await shot(page, '03-official-transfer')
  await button(peer, '全部工具').click()
  await Promise.all([
    button(tool(page, 'qihu360Transfer'), '收藏360转文自动化').click(),
    button(tool(peer, 'jihua'), '置顶季华实验室-文件导入').click()
  ])
  await button(page, '我的收藏').click()
  await tool(page, 'qihu360Transfer').waitFor()
  await page.reload()
  await button(page, '我的收藏').click()
  await tool(page, 'qihu360Transfer').waitFor()
  await shot(page, '04-favorites')
  await button(page, '全部工具').click()
  await button(tool(page, 'hague'), '置顶海牙新申请').click()
  await button(page, '我的工作台').click()
  await waitPinned(page, ['jihua', 'hague'])
  await edit(page)
  await button(pinned(page), '上移海牙新申请').click()
  await done(page)
  await page.reload()
  await waitPinned(page, ['hague', 'jihua'])
  await shot(page, '05-pinned')
  await edit(page)
  await button(pinned(page), '隐藏海牙新申请').click()
  await shot(page, '06-customize')
  await button(page, '取消编辑').click()
  await waitPinned(page, ['hague', 'jihua'])
  await edit(page)
  await button(pinned(page), '隐藏海牙新申请').click()
  await done(page)
  await waitPinned(page, ['jihua'])
  await search(page).fill('ＷＩＰＯ')
  assert.equal(await tool(page, 'hague').getByText('已隐藏', { exact: true }).count(), 1)
  await shot(page, '07-search-hidden')
  await button(tool(page, 'hague'), '恢复显示海牙新申请').click()
  await button(page, '清空搜索').click()
  await waitPinned(page, ['hague', 'jihua'])
  await edit(page)
  await button(page, '岗位模板').click()
  await page.getByRole('combobox', { name: '岗位', exact: true }).click()
  await page.getByRole('option', { name: '客户专案人员', exact: true }).click()
  await page.getByRole('combobox', { name: '客户', exact: true }).click()
  await page.getByRole('option', { name: '奇虎360', exact: true }).click()
  assert.match(await page.getByRole('dialog').innerText(), /置顶工具 360转文自动化/)
  await shot(page, '08-role-template')
  await button(page.getByRole('dialog'), '取消').click()
  await button(page, '取消编辑').click()

  for (const [width, height] of [[2560,1440],[1920,1080],[1440,900],[1366,768],[1280,720],[1024,768]]) {
    await page.setViewportSize({ width, height })
    for (const name of ['我的工作台', '全部工具']) {
      await button(page, name).click()
      assert.equal(await page.locator('.workspace').evaluate(el => el.scrollWidth > el.clientWidth + 1), false, `${name} at ${width}x${height}`)
    }
    if (width === 1024 || width === 2560) await shot(page, `09-${width}x${height}`)
  }

  // Return into a fresh account profile in the same tab, then switch back.
  await changeIdentity(page, 0)
  await waitPinned(page, [])
  await button(page, '全部工具').click()
  await button(tool(page, 'jihua'), '置顶季华实验室-文件导入').click()
  await button(page, '我的工作台').click()
  await waitPinned(page, ['jihua'])
  await search(page).fill('海牙')
  await button(tool(page, 'hague'), '隐藏海牙新申请').click()
  await tool(page, 'hague').getByText('已隐藏', { exact: true }).waitFor()
  await button(page, '清空搜索').click()
  await shot(page, '10-fixture-account-A')
  await changeIdentity(page, 1)
  await waitPinned(page, [])
  await button(page, '全部工具').click()
  await button(tool(page, 'hague'), '置顶海牙新申请').click()
  await button(tool(page, 'pctNotice'), '收藏PCT官文下载上传').click()
  await button(page, '我的工作台').click()
  await waitPinned(page, ['hague'])
  await shot(page, '11-fixture-account-B')
  await changeIdentity(page, 0)
  await waitPinned(page, ['jihua'])
  await search(page).fill('海牙')
  await tool(page, 'hague').getByText('已隐藏', { exact: true }).waitFor()
  await button(page, '清空搜索').click()
  await button(page, '我的收藏').click()
  assert.equal(await tool(page, 'pctNotice').count(), 0)

  await page.evaluate(async catalogKey => {
    localStorage.setItem('patmail.workflow.last-position.v1', JSON.stringify({ views: { 'pct-reminder': 'steps' }, steps: { 'pct-reminder': 'entry' } }))
    await chrome.storage.local.set({ [catalogKey]: { workflows: [{
      id: 'legacy-flow', label: '历史工作流', summary: '迁移夹具',
      steps: [{ id: 'extra-step-migration', title: '历史步骤', detail: '历史配置', params: [] }]
    }] } })
  }, catalogKey)
  await page.reload()
  await button(page, '全部工具').click()
  await tool(page, 'legacy-flow').waitFor()
  assert.equal(await page.locator('article[data-workflow-id]').count(), 20)
  await tool(page, 'legacy-flow').locator('.sea-open').click()
  await page.getByText('历史步骤', { exact: true }).first().waitFor()
  assert.match(await page.evaluate(() => localStorage.getItem('patmail.workflow.last-position.v1')), /pct-reminder/)
  assert.deepEqual(attemptedWrites, [])
  assert.deepEqual(pageErrors, [])

  console.log('Workflow center V3 passed: category, cross-tab updates, favorite and pinned persistence, ordering, cancellation, hide/restore, search, template, six viewports, account switching and legacy catalog.')
} finally {
  await context.close()
}
