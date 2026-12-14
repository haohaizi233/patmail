import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker, gotoWithRetry } from './support/browser.mjs'
import { distDir, reportsDir } from './support/paths.mjs'

const output = path.join(reportsDir, 'workspace-template-v21')
await mkdir(output, { recursive: true })
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  ignoreDefaultArgs: ['--hide-scrollbars'],
  viewport: { width: 1440, height: 900 },
  args: [`--disable-extensions-except=${distDir}`, `--load-extension=${distDir}`],
})

const catalogKey = 'patmail.workflowCatalog.v1'
const pageErrors = []

await context.route(/^https?:/, async route => {
  await route.abort()
})

try {
  const worker = await extensionWorker(context)
  const url = `chrome-extension://${new URL(worker.url()).host}/app.html#/workflow`
  const page = await context.newPage()
  page.on('pageerror', err => pageErrors.push(err.message))

  await gotoWithRetry(page, url)
  const button = name => page.getByRole('button', { name, exact: true })
  const pinned = () => page.getByTestId('workflow-pinned')
  const tool = id => page.locator(`article[data-workflow-id="${id}"]`)

  await button('自定义工作台').waitFor()

  // 1-2. Apply domestic role template via 岗位模板 dialog
  await button('自定义工作台').click()
  await button('岗位模板').click()
  await page.getByRole('button', { name: '应用模板', exact: true }).click()
  await button('完成').click()
  await button('自定义工作台').waitFor()
  await pinned().waitFor()

  // 3. Customize: pin an extra workflow (hague) and reorder inside pinned
  await button('全部工具').click()
  await button('置顶海牙新申请').click()
  await button('我的工作台').click()
  await tool('hague').waitFor()
  await button('自定义工作台').click()
  await button('上移海牙新申请').click()
  await button('完成').click()
  await button('自定义工作台').waitFor()

  // 4. Update workflow catalog with a new custom workflow
  await page.evaluate(async key => {
    await chrome.storage.local.set({
      [key]: {
        workflows: [
          {
            id: 'v21-live-flow',
            label: 'V21 动态新增流程',
            summary: '热更新验证',
            workspace: { categoryId: 'official-sync', customerNames: [], aliases: ['v21'] },
            steps: [{ id: 'extra-step-1', title: '步骤1', detail: '说明', params: [] }],
          },
        ],
      },
    })
  }, catalogKey)

  await button('全部工具').click()
  await tool('v21-live-flow').waitFor()
  await button('我的工作台').click()

  // 5-6. Unpin a workflow (hague) from pinned section and verify it disappears & records pinnedRemovals
  await pinned().getByRole('button', { name: '取消置顶海牙新申请', exact: true }).click()
  await page.waitForFunction(
    () => !document.querySelector('[data-testid="workflow-pinned"] [data-workflow-id="hague"]')
  )

  // 7-8. Drag/move a system default pinned card (feeReduce) and save
  await button('自定义工作台').click()
  const moveButtons = pinned().locator('button[aria-label^="上移"]:not([disabled])')
  if ((await moveButtons.count()) > 0) {
    await moveButtons.first().click()
  }
  await button('完成').click()
  await button('自定义工作台').waitFor()

  // 9-10. Reload and inspect persisted userOverrides & UI
  await page.reload()
  await button('自定义工作台').waitFor()
  await pinned().waitFor()
  assert.equal(await pinned().locator('[data-workflow-id="hague"]').count(), 0)

  const stored = await page.evaluate(async () => {
    const all = await chrome.storage.local.get(null)
    const prefKey = Object.keys(all).find(k => k.startsWith('patmail.workspacePreferences.v1.'))
    return prefKey ? all[prefKey] : null
  })
  assert.ok(stored)
  assert.ok(stored.userOverrides.pinnedRemovals.includes('hague'))
  assert.ok(!stored.userOverrides.pinnedAdditions.includes('hague'))
  assert.ok(Array.isArray(stored.userOverrides.pinnedOrder))

  // 11-12. Toggle frozen and follow modes in edit panel and verify layout consistency
  const pinnedBeforeFreeze = await pinned()
    .locator('[data-workflow-id]')
    .evaluateAll(els => els.map(e => e.dataset.workflowId))

  await button('自定义工作台').click()
  await button('冻结当前布局').click()
  await button('恢复动态跟随').waitFor()
  await button('完成').click()
  await button('自定义工作台').waitFor()

  const pinnedAfterFreeze = await pinned()
    .locator('[data-workflow-id]')
    .evaluateAll(els => els.map(e => e.dataset.workflowId))
  assert.deepEqual(pinnedAfterFreeze, pinnedBeforeFreeze)

  await page.screenshot({ path: path.join(output, 'v21-final-workspace.png'), animations: 'disabled' })
  assert.deepEqual(pageErrors, [])
  console.log('Workspace Template Engine V2.1 E2E passed:', { pinnedAfterFreeze, removals: stored.userOverrides.pinnedRemovals })
} finally {
  await context.close()
}
