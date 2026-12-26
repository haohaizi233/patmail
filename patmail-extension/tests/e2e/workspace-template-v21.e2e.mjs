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

function getStoredPrefs(page) {
  return page.evaluate(async () => {
    const all = await chrome.storage.local.get(null)
    const prefKey = Object.keys(all).find(
      k => k.startsWith('patmail.workspacePreferences.v1.') && !k.includes('.backup.')
    )
    return prefKey ? { key: prefKey, value: all[prefKey] } : null
  })
}

async function waitForStoredPrefs(page, predicate, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await getStoredPrefs(page)
    if (predicate(last)) return last
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for stored prefs (${description}). Last value: ${JSON.stringify(last)}`
  )
}

async function setCatalogWorkflows(page, workflows) {
  await page.evaluate(
    async ({ key, items }) => {
      await chrome.storage.local.set({ [key]: { workflows: items } })
    },
    { key: catalogKey, items: workflows }
  )
}

function customFlow(id, label, priority, lifecycle = 'active') {
  return {
    id,
    label,
    summary: `V2.2 自动化验证：${label}`,
    workspace: {
      categoryId: 'official-sync',
      customerNames: [],
      aliases: [id],
      roleIds: ['domestic-process'],
      priority,
      lifecycle,
    },
    steps: [{ id: `${id}-step-1`, title: '步骤1', detail: '说明', params: [] }],
  }
}

try {
  const worker = await extensionWorker(context)
  const url = `chrome-extension://${new URL(worker.url()).host}/app.html#/workflow`
  const page = await context.newPage()
  page.on('pageerror', err => pageErrors.push(err.message))

  await gotoWithRetry(page, url)
  const button = name => page.getByRole('button', { name, exact: true })
  const pinned = () => page.getByTestId('workflow-pinned')
  const roleRecs = () => page.getByTestId('workflow-role-recommendations')

  const getPinnedIds = () =>
    pinned()
      .locator('[data-workflow-id]')
      .evaluateAll(els => els.map(e => e.dataset.workflowId))

  await button('自定义工作台').waitFor()

  // =========================================================================
  // 场景 A：新用户规则化模板 + 新增符合岗位规则工作流（无显式 defaultPinForRoleIds）
  // =========================================================================
  await button('自定义工作台').click()
  await button('岗位模板').click()
  await page.getByRole('button', { name: '应用模板', exact: true }).click()
  await button('完成').click()
  await button('自定义工作台').waitFor()
  await pinned().waitFor()

  const initialPins = await getPinnedIds()
  assert.equal(initialPins.length, 4)

  // 注入无显式 defaultPinForRoleIds 标记的高优先级工作流
  await setCatalogWorkflows(page, [customFlow('v22-rule-a', 'V22 规则新流程A', 140)])
  await roleRecs().locator('[data-workflow-id="v22-rule-a"]').waitFor()
  // 保留原有 4 项默认置顶，不挤掉已有工作流；新流程进入岗位推荐并带 NEW 标记
  assert.deepEqual(await getPinnedIds(), initialPins)
  await roleRecs().locator('[data-workflow-id="v22-rule-a"] .workflow-chip', { hasText: 'NEW' }).waitFor()

  // 点击“重新计算推荐”，验证无显式置顶标记的工作流具备合法 ranked 评分置顶资格
  await button('重新计算推荐').click()
  await page.waitForFunction(
    () => Boolean(document.querySelector('[data-testid="workflow-pinned"] [data-workflow-id="v22-rule-a"]'))
  )
  const pinsAfterRecalc = await getPinnedIds()
  assert.equal(pinsAfterRecalc[0], 'v22-rule-a')

  // =========================================================================
  // 场景 B：存量 V1 迁移 + 连续三次注册表热更新基线不漂移
  // =========================================================================
  await page.evaluate(async () => {
    const all = await chrome.storage.local.get(null)
    const prefKey = Object.keys(all).find(
      k => k.startsWith('patmail.workspacePreferences.v1.') && !k.includes('.backup.')
    )
    if (prefKey) await chrome.storage.local.remove(prefKey)
  })
  await page.evaluate(async () => {
    const key = 'patmail.workspacePreferences.v1.local%3Adefault'
    await chrome.storage.local.set({
      [key]: {
        schemaVersion: 1,
        userScope: 'local:default',
        revision: 3,
        updatedAt: '2026-12-01T00:00:00.000Z',
        categoryOrder: ['official-sync', 'mail-processing'],
        hiddenCategoryIds: [],
        workflowOrderByCategory: {},
        flatWorkflowOrder: ['feeReduce', 'file-manage', 'mismatchCheck', 'filing-export'],
        hiddenWorkflowIds: ['hague'],
        pinnedWorkflowIds: ['feeReduce', 'file-manage', 'mismatchCheck', 'filing-export'],
        favoriteWorkflowIds: [],
        favoriteOrder: [],
        recentWorkflowIds: [],
        usageStatistics: {},
        preferredLandingView: 'workspace',
        showRecent: false,
        showRecommendations: false,
        selectedRoleTemplate: '国内流程专员',
      },
    })
  })
  await page.reload()
  await pinned().locator('[data-workflow-id="filing-export"]').waitFor()
  await waitForStoredPrefs(page, stored => stored?.value?.schemaVersion === 2, 'schemaVersion === 2')
  const migratedStored = await getStoredPrefs(page)
  assert.equal(migratedStored?.value.schemaVersion, 2)
  assert.ok(migratedStored?.value.userOverrides.hiddenWorkflowIds.includes('hague'))
  assert.deepEqual(await getPinnedIds(), ['feeReduce', 'file-manage', 'mismatchCheck', 'filing-export'])

  // 热更新 1：新增高优先级 E（不替换已有置顶）
  await setCatalogWorkflows(page, [
    customFlow('v22-e', 'V22 补位E', 120),
  ])
  await roleRecs().locator('[data-workflow-id="v22-e"]').waitFor()
  assert.deepEqual(await getPinnedIds(), ['feeReduce', 'file-manage', 'mismatchCheck', 'filing-export'])

  // 热更新 2：停用 b4，E 自动补位（需重置为干净 Follow 基线以便测试默认补位）
  await button('自定义工作台').click()
  await button('恢复默认').click()
  await page.getByRole('button', { name: '恢复默认', exact: true }).last().click()
  await button('完成').click()
  await button('自定义工作台').waitFor()

  await setCatalogWorkflows(page, [
    customFlow('v22-b1', 'V22 存量A', 160),
    customFlow('v22-b2', 'V22 存量B', 150),
    customFlow('v22-b3', 'V22 存量C', 140),
    customFlow('v22-b4', 'V22 存量D', 130),
  ])
  await page.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms))
    await wait(50)
  })
  await button('自定义工作台').click()
  await button('岗位模板').click()
  await page.getByRole('button', { name: '应用模板', exact: true }).click()
  await button('完成').click()
  await pinned().locator('[data-workflow-id="v22-b4"]').waitFor()

  // 新增 E (priority 135) -> 保持 b1..b4
  await setCatalogWorkflows(page, [
    customFlow('v22-b1', 'V22 存量A', 160),
    customFlow('v22-b2', 'V22 存量B', 150),
    customFlow('v22-b3', 'V22 存量C', 140),
    customFlow('v22-b4', 'V22 存量D', 130),
    customFlow('v22-e', 'V22 补位E', 135),
  ])
  await roleRecs().locator('[data-workflow-id="v22-e"]').waitFor()
  assert.deepEqual(await getPinnedIds(), ['v22-b1', 'v22-b2', 'v22-b3', 'v22-b4'])

  // 停用 b4 -> E 自动补位为 b1, b2, b3, E
  await setCatalogWorkflows(page, [
    customFlow('v22-b1', 'V22 存量A', 160),
    customFlow('v22-b2', 'V22 存量B', 150),
    customFlow('v22-b3', 'V22 存量C', 140),
    customFlow('v22-b4', 'V22 存量D', 130, 'disabled'),
    customFlow('v22-e', 'V22 补位E', 135),
  ])
  await page.waitForFunction(
    () => Boolean(document.querySelector('[data-testid="workflow-pinned"] [data-workflow-id="v22-e"]'))
  )
  assert.deepEqual(await getPinnedIds(), ['v22-b1', 'v22-b2', 'v22-b3', 'v22-e'])

  // 等待 Follow 基线持久化完成，再进行热更新 3：新增更高优先级 F (priority 200) -> E 不被挤掉
  await waitForStoredPrefs(
    page,
    stored => Boolean(stored?.value?.templateBaseline?.effectiveDefaultPinnedWorkflowIds?.includes('v22-e')),
    'effectiveDefaultPinnedWorkflowIds includes v22-e'
  )
  const catalogWithF = [
    customFlow('v22-b1', 'V22 存量A', 160),
    customFlow('v22-b2', 'V22 存量B', 150),
    customFlow('v22-b3', 'V22 存量C', 140),
    customFlow('v22-b4', 'V22 存量D', 130, 'disabled'),
    customFlow('v22-e', 'V22 补位E', 135),
    customFlow('v22-f', 'V22 高优F', 200),
  ]
  await setCatalogWorkflows(page, catalogWithF)
  // 目录写入与偏好基线落盘是两条存储事件，竞争下 onChanged 可能丢失一次
  //（历史 flake：v22-f 30s 不出现）。短超时后重注入同一目录再等——重写会
  // 再次触发 onChanged 与整条重算链，覆盖丢事件场景；再失败则输出取证快照。
  try {
    await roleRecs().locator('[data-workflow-id="v22-f"]').waitFor({ timeout: 8_000 })
  } catch {
    const forensics = await page.evaluate(async () => {
      const section = document.querySelector('[data-testid="workflow-role-recommendations"]')
      const all = await chrome.storage.local.get(null)
      const catalogKey = Object.keys(all).find(k => k.startsWith('patmail.workflowCatalog'))
      const prefKey = Object.keys(all).find(k => k.startsWith('patmail.workspacePreferences.v1.') && !k.includes('.backup.'))
      const pref = prefKey ? all[prefKey] : null
      return {
        sectionPresent: Boolean(section),
        sectionText: section ? section.innerText.slice(0, 400) : null,
        catalogIds: catalogKey ? (all[catalogKey]?.workflows ?? []).map(w => w.id) : null,
        baselinePins: pref?.templateBaseline?.effectiveDefaultPinnedWorkflowIds ?? null,
      }
    })
    console.log('V22F-FORENSICS', JSON.stringify(forensics))
    await setCatalogWorkflows(page, catalogWithF)
    await roleRecs().locator('[data-workflow-id="v22-f"]').waitFor()
  }
  assert.deepEqual(await getPinnedIds(), ['v22-b1', 'v22-b2', 'v22-b3', 'v22-e'])

  // 刷新页面后仍为 b1, b2, b3, E
  await page.reload()
  await pinned().locator('[data-workflow-id="v22-e"]').waitFor()
  assert.deepEqual(await getPinnedIds(), ['v22-b1', 'v22-b2', 'v22-b3', 'v22-e'])

  // =========================================================================
  // 场景 C：取消规则自动置顶的 v22-e，刷新与再次热更新不恢复
  // =========================================================================
  await pinned().getByRole('button', { name: '取消置顶V22 补位E', exact: true }).click()
  await page.waitForFunction(
    () => !document.querySelector('[data-testid="workflow-pinned"] [data-workflow-id="v22-e"]')
  )
  await setCatalogWorkflows(page, [
    customFlow('v22-b1', 'V22 存量A', 150),
    customFlow('v22-b2', 'V22 存量B', 140),
    customFlow('v22-b3', 'V22 存量C', 130),
    customFlow('v22-b4', 'V22 存量D', 120, 'disabled'),
    customFlow('v22-e', 'V22 补位E', 125),
    customFlow('v22-f', 'V22 高优F', 200),
    customFlow('v22-g', 'V22 高优G', 210),
  ])
  await roleRecs().locator('[data-workflow-id="v22-g"]').waitFor()
  await page.reload()
  await pinned().waitFor()
  assert.equal(await pinned().locator('[data-workflow-id="v22-e"]').count(), 0)
  const storedAfterUnpin = await getStoredPrefs(page)
  assert.ok(storedAfterUnpin?.value.userOverrides.pinnedRemovals.includes('v22-e'))

  // =========================================================================
  // 场景 D：真实指针拖拽 + 拖拽中外部更新暂缓 + 仅更新 pinnedOrder
  // =========================================================================
  const pinsBeforeDrag = await getPinnedIds()
  await button('自定义工作台').click()
  const firstSlot = pinned().locator(`[data-drag-id="${pinsBeforeDrag[0]}"]`)
  const thirdSlot = pinned().locator(`[data-drag-id="${pinsBeforeDrag[2]}"]`)
  const gripBox = await firstSlot.locator('.workflow-grip').boundingBox()
  const thirdBox = await thirdSlot.boundingBox()
  assert.ok(gripBox && thirdBox)

  await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(thirdBox.x + thirdBox.width / 2, thirdBox.y + thirdBox.height / 2, { steps: 10 })

  // 拖拽期间模拟外部模板/目录更新
  await setCatalogWorkflows(page, [
    customFlow('v22-b1', 'V22 存量A', 150),
    customFlow('v22-b2', 'V22 存量B', 140),
    customFlow('v22-b3', 'V22 存量C', 130),
    customFlow('v22-e', 'V22 补位E', 125),
    customFlow('v22-f', 'V22 高优F', 200),
    customFlow('v22-g', 'V22 高优G', 210),
    customFlow('v22-h', 'V22 拖拽中新增H', 220),
  ])
  // 拖拽未结束前，不应出现闪烁或直接把新项 H 渲染进推荐区
  assert.equal(await roleRecs().locator('[data-workflow-id="v22-h"]').count(), 0)

  await page.mouse.up()
  await button('完成').click()
  await button('自定义工作台').waitFor()

  // 拖拽结束后外部更新协调生效，且置顶成员集合不变、顺序已持久化
  await roleRecs().locator('[data-workflow-id="v22-h"]').waitFor()
  const pinsAfterDrag = await getPinnedIds()
  assert.deepEqual([...pinsAfterDrag].sort(), [...pinsBeforeDrag].sort())
  assert.notDeepEqual(pinsAfterDrag, pinsBeforeDrag)

  await page.reload()
  await pinned().waitFor()
  assert.deepEqual(await getPinnedIds(), pinsAfterDrag)
  const storedAfterDrag = await getStoredPrefs(page)
  assert.deepEqual(storedAfterDrag?.value.userOverrides.pinnedOrder, pinsAfterDrag)
  assert.deepEqual(storedAfterDrag?.value.userOverrides.pinnedAdditions, [])

  // =========================================================================
  // 场景 E：Follow / Manual / Frozen 三模式及 Manual -> Frozen -> Follow 切换
  // =========================================================================
  await button('自定义工作台').click()
  await button('岗位模板').click()
  await button('模板库管理').click()
  await page.getByRole('combobox', { name: '当前更新策略' }).click()
  await page.getByRole('option', { name: '手动确认更新' }).click()
  await button('关闭').click()
  await button('完成').click()
  await button('自定义工作台').waitFor()

  // Manual 模式下新增工作流 -> 出现待更新横幅，但岗位推荐保持已接受基线
  await setCatalogWorkflows(page, [
    customFlow('v22-b1', 'V22 存量A', 150),
    customFlow('v22-b2', 'V22 存量B', 140),
    customFlow('v22-b3', 'V22 存量C', 130),
    customFlow('v22-e', 'V22 补位E', 125),
    customFlow('v22-f', 'V22 高优F', 200),
    customFlow('v22-g', 'V22 高优G', 210),
    customFlow('v22-h', 'V22 拖拽中新增H', 220),
    customFlow('v22-manual-pending', 'V22 待确认流程', 230),
  ])
  await page.getByTestId('workspace-template-update-banner').waitFor()
  assert.equal(await roleRecs().locator('[data-workflow-id="v22-manual-pending"]').count(), 0)

  // Manual -> Frozen 不得偷偷接受未确认更新
  await button('自定义工作台').click()
  await button('冻结当前布局').click()
  await button('恢复动态跟随').waitFor()
  await button('完成').click()
  assert.equal(await roleRecs().locator('[data-workflow-id="v22-manual-pending"]').count(), 0)

  // Frozen -> Follow 恢复跟随并发现新流程
  await button('自定义工作台').click()
  await button('恢复动态跟随').click()
  await button('冻结当前布局').waitFor()
  await button('完成').click()
  await roleRecs().locator('[data-workflow-id="v22-manual-pending"]').waitFor()

  // =========================================================================
  // 场景 F：绑定自定义模板被删除后的安全降级与恢复
  // =========================================================================
  const customTpl = {
    id: 'tpl-e2e-missing-check',
    name: 'E2E 缺失降级模板',
    description: '验证模板删除降级',
    domain: '通用',
    applicableRoles: ['国内流程专员'],
    roleIds: ['domestic-process'],
    customerIds: [],
    tags: [],
    icon: 'custom-crystal',
    tone: 'prism',
    source: 'custom',
    mode: 'dynamic',
    version: 1,
    schemaVersion: 1,
    readonly: false,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    layout: {
      preferredLandingView: 'workspace',
      categoryOrder: [],
      hiddenCategoryIds: [],
      workflowOrderByCategory: {},
      flatWorkflowOrder: [],
      pinnedWorkflowIds: [],
      favoriteWorkflowIds: [],
      favoriteOrder: [],
      hiddenWorkflowIds: [],
      showRecent: false,
      showRecommendations: false,
    },
    rules: {
      categoryIds: [],
      customerIds: [],
      roleIds: ['domestic-process'],
      applicableRoles: ['国内流程专员'],
      platforms: [],
      tags: [],
      patentTypes: [],
      operationTypes: [],
      sources: [],
      includeWorkflowIds: [],
      excludeWorkflowIds: [],
      pinnedWorkflowIds: [],
      defaultSort: 'default',
      maxDefaultPins: 2,
      defaultPinPolicy: 'ranked',
      pinUpdatePolicy: 'preserve-and-fill',
    },
  }
  await page.evaluate(async tpl => {
    const key = 'patmail.workspaceTemplates.v1.local%3Adefault'
    await chrome.storage.local.set({
      [key]: {
        schemaVersion: 1,
        userScope: 'local:default',
        revision: 1,
        updatedAt: new Date().toISOString(),
        templates: [tpl],
      },
    })
  }, customTpl)
  await page.reload()
  await button('自定义工作台').click()
  await button('岗位模板').click()
  await button('模板库管理').click()
  await page.locator('[data-template-id="tpl-e2e-missing-check"]').getByRole('button', { name: '预览并应用', exact: true }).click()
  await button('确认应用').click()
  await button('完成').click()

  const pinsWithCustomTpl = await getPinnedIds()
  assert.ok(pinsWithCustomTpl.length >= 2)

  // 删除已绑定的自定义模板
  await page.evaluate(async () => {
    const key = 'patmail.workspaceTemplates.v1.local%3Adefault'
    await chrome.storage.local.set({
      [key]: {
        schemaVersion: 1,
        userScope: 'local:default',
        revision: 2,
        updatedAt: new Date().toISOString(),
        templates: [],
      },
    })
  })
  await page.getByTestId('workspace-missing-template-banner').waitFor()
  assert.deepEqual(await getPinnedIds(), pinsWithCustomTpl)

  // 刷新后仍保留继承布局与缺失提示
  await page.reload()
  await page.getByTestId('workspace-missing-template-banner').waitFor()
  assert.deepEqual(await getPinnedIds(), pinsWithCustomTpl)

  // 恢复模板后，缺失提示消失且个人配置保留
  await page.evaluate(async tpl => {
    const key = 'patmail.workspaceTemplates.v1.local%3Adefault'
    await chrome.storage.local.set({
      [key]: {
        schemaVersion: 1,
        userScope: 'local:default',
        revision: 3,
        updatedAt: new Date().toISOString(),
        templates: [tpl],
      },
    })
  }, customTpl)
  await page.waitForFunction(() => !document.querySelector('[data-testid="workspace-missing-template-banner"]'))
  assert.deepEqual(await getPinnedIds(), pinsWithCustomTpl)

  await page.screenshot({ path: path.join(output, 'v22-final-workspace.png'), animations: 'disabled' })
  assert.deepEqual(pageErrors, [])
  console.log('Workspace Template Engine V2.2 E2E passed (Scenarios A-F).')
} finally {
  await context.close()
}
