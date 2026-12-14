import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'
import { extensionWorker, gotoWithRetry } from './support/browser.mjs'
import { distDir, reportsDir } from './support/paths.mjs'

const output = path.join(reportsDir, 'workflow-custom-capabilities')
await mkdir(output, { recursive: true })

const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  ignoreDefaultArgs: ['--hide-scrollbars'],
  viewport: { width: 1440, height: 900 },
  args: [`--disable-extensions-except=${distDir}`, `--load-extension=${distDir}`],
})

await context.route(/^https?:/, route => route.abort())

try {
  const worker = await extensionWorker(context)
  const url = `chrome-extension://${new URL(worker.url()).host}/app.html#/workflow`
  const page = await context.newPage()
  await gotoWithRetry(page, url)
  await page.getByTestId('workflow-ocean-add-card').waitFor()

  // Create a custom workflow and compose Scenario A via UI
  await page.getByTestId('workflow-ocean-add-card').click()
  await page.locator('.skill-bubble').first().click()
  await page.getByPlaceholder('我的工作流').fill('场景A-查询去重导出')
  await page.getByRole('button', { name: '放进我的工作流', exact: true }).click()
  await page.getByRole('button', { name: '套用场景A：查询过滤去重导出 Excel', exact: true }).waitFor()
  await page.getByRole('button', { name: '套用场景A：查询过滤去重导出 Excel', exact: true }).click()

  const panel = page.getByTestId('workflow-capability-panel')
  assert.match(await panel.innerText(), /编译通过 · 可执行/)

  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByRole('tab', { name: '开始使用', exact: true }).click()
  await page.getByRole('button', { name: '立即运行工作流', exact: true }).click()
  await page.locator('[data-run-ok]').waitFor()
  assert.equal(await page.locator('[data-run-ok]').getAttribute('data-run-ok'), 'true', await page.locator('[data-run-ok]').innerText())
  assert.match(await page.locator('[data-run-ok="true"]').innerText(), /workflow-query-export\.xlsx/)
  await page.screenshot({ path: path.join(output, '01-scenario-a-run.png') })

  await page.getByText('本次参数覆盖', { exact: true }).click()
  const filenameOverride = page.getByRole('textbox', { name: '导出 Excel 导出文件名', exact: true })
  await filenameOverride.fill('scoped-override.xlsx')
  await page.getByRole('button', { name: '立即运行工作流', exact: true }).click()
  await page.locator('[data-run-ok="true"]').getByText('scoped-override.xlsx', { exact: false }).first().waitFor()
  await filenameOverride.locator('xpath=..').getByRole('button', { name: '恢复绑定', exact: true }).click()
  await page.getByRole('button', { name: '立即运行工作流', exact: true }).click()
  await page.locator('[data-run-ok="true"]').getByText('workflow-query-export.xlsx', { exact: false }).first().waitFor()

  // Switch back to steps, apply Scenario B, save & execute
  await page.getByRole('tab', { name: '步骤流程', exact: true }).click()
  await page.getByRole('button', { name: '套用场景B：文件解析与文号核对', exact: true }).click()
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByRole('tab', { name: '开始使用', exact: true }).click()
  await page.getByRole('button', { name: '立即运行工作流', exact: true }).click()
  await page.locator('[data-run-ok="true"]').waitFor()
  assert.match(await page.locator('[data-run-ok="true"] pre').innerText(), /"mismatchCount": 1/)
  await page.screenshot({ path: path.join(output, '02-scenario-b-run.png') })

  await writeFile(path.join(output, 'report.json'), JSON.stringify({ ok: true, scenarios: ['A', 'B'] }, null, 2))
  console.log('Custom capability workflows E2E passed (Scenario A + Scenario B).')
} finally {
  await context.close()
}
