import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { distDir, fixturePagePath } from './support/paths.mjs'
import { easyFixtureUrl, easyOrigin, installEasyMock } from './support/easy-mock.mjs'
import { extensionWorker, launchExtensionContext, waitForContentScript } from './support/browser.mjs'
import { createReporter } from './support/report.mjs'

const USER_ID = '11111111-1111-1111-1111-111111111111'
const REVIEWER_ID = '77777777-7777-4777-8777-777777777777'
const MAIL_TYPE_ID = '55555555-5555-4555-8555-555555555555'
const MAILSET_ID = '66666666-6666-4666-8666-666666666666'
const CUST_ID = '10000000-0000-4000-8000-000000000001'
const PROC_ID = '20000000-0000-4000-8000-000000000001'
const PROC_ID_OFF = '20000000-0000-4000-8000-000000000002'
const MAIL_ID = '30000000-0000-4000-8000-000000000001'
const CASE_ID = '40000000-0000-4000-8000-000000000001'
const CASE_ID_OFF = '40000000-0000-4000-8000-000000000002'
const CTRL_PROC_ID = '50000000-0000-4000-8000-000000000001'
const CONTACT_ID = '12ffba42-8a9e-41e0-be5b-359bf368f6c5'
const FLOW_ID = '99999999-9999-4999-8999-999999999999'
const NODE_FIRST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const NODE_NEXT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const NODE_END = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const LIST_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const URGENCY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const FALLBACK_KEY = 'patmail.fallbackCustomerContacts.v1'
const WRITE_SWITCH_KEY = 'patmail.writeSwitch.v1'

const okClient = (extra = {}) => ({
  ClientInfo: { IsLogin: true, Status: true, Result: true, Message: null },
  ...extra,
})

const fixture = await readFile(fixturePagePath)
const report = createReporter()
const context = await launchExtensionContext(distDir)
await installEasyMock(context, { fixtureHtml: fixture, profile: 'limit-query' })

const tracker = {
  customerDirCalls: 0,
  caseContactCalls: 0,
  addContactCalls: [],
  savedMailTo: '',
}
const resetTracker = () => {
  tracker.customerDirCalls = 0
  tracker.caseContactCalls = 0
  tracker.addContactCalls = []
  tracker.savedMailTo = ''
}

await context.route(`${easyOrigin}/**`, async route => {
  const url = new URL(route.request().url())
  const params = new URLSearchParams(route.request().postData() ?? '')
  const call = params.get('Call') ?? ''
  const path = url.pathname

  const fulfillJson = payload =>
    route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(payload),
    })

  if (path === '/AjaxServers/Notice.ashx' && call === 'LimitMailCustomer') {
    await fulfillJson({ ClientInfo: { IsLogin: true, Status: true, Result: true }, objid: MAIL_ID })
    return
  }
  if (path === '/AjaxServers/Mail.ashx' && call === 'GetMailInfo') {
    await fulfillJson(
      okClient({
        MailInfo: [
          {
            mail_id: MAIL_ID,
            mail_type_id: MAIL_TYPE_ID,
            mail_type: '提醒申请PCT',
            customer_id: CUST_ID,
            mailset_id: MAILSET_ID,
            mail_to: '',
            mail_cc: '',
            mail_bcc: '',
            mail_subject: 'PCT提醒',
            mail_body: '正文',
            is_zip: false,
            zip_pwd: '',
            rename_zip: '',
            reply_date: '',
            proc_ids: MAIL_ID,
            express_id: '',
            message_id: '',
            subject_desc: '',
            mail_tags: '',
            finish_ctrl_proc: '',
          },
        ],
      }),
    )
    return
  }
  if (path === '/AjaxServers/Mail.ashx' && call === 'GetRecentContact') {
    await fulfillJson(okClient({ RecentContact: null }))
    return
  }
  if (path === '/AjaxServers/Mail.ashx' && call === 'GetCustomerContact') {
    await fulfillJson(okClient({ CustomerContact: [] }))
    return
  }
  if (path === '/AjaxServers/Mail.ashx' && call === 'GetCaseContact') {
    await fulfillJson(okClient({ CaseContact: [] }))
    return
  }
  if (path === '/AjaxServers/Mail.ashx' && call === 'GetSalesContact') {
    await fulfillJson(okClient({ SalesContact: [{ cn_name: '商务甲', email: 'sales@example.com' }] }))
    return
  }
  if (path === '/AjaxServers/Mail.ashx' && call === 'GetPicsContact') {
    await fulfillJson(okClient({ PicsContact: [] }))
    return
  }
  if (path === '/AjaxServers/Mail.ashx' && call === 'GetCaseAgentContact') {
    await fulfillJson(okClient({ CaseAgentContact: [] }))
    return
  }
  if (path === '/AjaxServers/Mail.ashx' && call === 'GetMailCase') {
    await fulfillJson(
      okClient({
        TableRows: [{ case_id: CASE_ID, case_volume: 'PA26117001CND', ctrl_proc_id: CTRL_PROC_ID }],
        TableRowsCount: '1',
      }),
    )
    return
  }
  if (path === '/AjaxServers/Customer.ashx' && call === 'GetCustomerContact') {
    tracker.customerDirCalls += 1
    await fulfillJson(
      okClient({
        TableRows: [
          {
            contact_id: CONTACT_ID,
            contact_name: '李兴明',
            contact_type: 'IPR经办人',
            email: 'lixm@example.com',
            is_enabled: '是',
          },
        ],
        TableRowsCount: '1',
      }),
    )
    return
  }
  if (path === '/AjaxServers/PatentAction.ashx' && call === 'GetCaseContact') {
    tracker.caseContactCalls += 1
    await fulfillJson(okClient({ TableRows: [] }))
    return
  }
  if (path === '/AjaxServers/PatentAction.ashx' && call === 'AddContact') {
    tracker.addContactCalls.push({
      applyid: params.get('applyid') ?? '',
      contactid: params.get('contactid') ?? '',
    })
    await fulfillJson(okClient())
    return
  }
  if (
    path === '/AjaxServers/Mail.ashx' &&
    (call === 'SaveMailInfo' || call === 'MailBccToSave' || call === 'GetMailRule' || call === 'MailSubmit')
  ) {
    if (params.has('mail_to')) tracker.savedMailTo = params.get('mail_to') ?? ''
    await fulfillJson(okClient({ Result: true }))
    return
  }
  if (path === '/AjaxServers/Common.ashx' && call === 'GetFlowInfo') {
    await fulfillJson(
      okClient({
        Result: {
          obj_id: params.get('obj_id') ?? '',
          flow_id: FLOW_ID,
          flow_type: 'CO',
          flow_sub_type: '',
          dept_id: LIST_ID,
          dept_full_name: '部门',
          status: -1,
          cur_node_id: '',
          cur_user_id: '',
          node_code: '',
          cn_name: '',
          is_skip: false,
          is_enabled: true,
          urgency_id: '',
          update_time: '2026-12-22',
          update_time_dd: '2026-12-22',
          update_time_mm: '2026-12-22 09:00',
          update_time_ss: '2026-12-22 09:00:00',
        },
      }),
    )
    return
  }
  if (path === '/AjaxServers/Common.ashx' && call === 'GetFlowSubmit') {
    await fulfillJson(
      okClient({
        flow_type_name: '发文',
        Result: [
          {
            seq: 1,
            next: '2',
            node_code: 'FIRST',
            node_id: NODE_FIRST,
            list_id: LIST_ID,
            node_name_zh_cn: '发起',
            allow_edit: true,
            allow_skip: '',
            is_parallel: 0,
            need_all_audit: 0,
            user_list_id: '',
            user_list_name: '',
            user_list: '',
          },
          {
            seq: 2,
            next: '3',
            node_code: '',
            node_id: NODE_NEXT,
            list_id: LIST_ID,
            node_name_zh_cn: '审核',
            allow_edit: true,
            allow_skip: '',
            is_parallel: 0,
            need_all_audit: 0,
            user_type: '用户',
            user_list_id: REVIEWER_ID,
            user_list_name: '审核人',
            user_list: '',
          },
          {
            seq: 3,
            next: '0',
            node_code: 'END',
            node_id: NODE_END,
            list_id: LIST_ID,
            node_name_zh_cn: '结束',
            allow_edit: false,
            allow_skip: '',
            is_parallel: 0,
            need_all_audit: 0,
            user_list_id: '',
            user_list_name: '',
          },
        ],
      }),
    )
    return
  }
  if (path === '/AjaxServers/Common.ashx' && call === 'GetUrgencyList') {
    await fulfillJson(
      okClient({ UrgencyList: [{ urgency_id: URGENCY_ID, urgency_code: 'CM', urgency_name: '普通', seq: 1 }] }),
    )
    return
  }
  if (path === '/AjaxServers/Common.ashx' && call === 'GetFlowLastStatus') {
    await fulfillJson(okClient({ last_status: null }))
    return
  }
  if (path === '/AjaxServers/Common.ashx' && call === 'FlowSubmit') {
    await fulfillJson(okClient({ Result: true }))
    return
  }

  await route.fallback()
})

const errors = []
const requestFailures = []
const watch = page => {
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text())
  })
  page.on('requestfailed', request => {
    if (request.url().includes('/AjaxServers/')) {
      requestFailures.push({ url: request.url(), failure: request.failure()?.errorText })
    }
  })
}
context.on('page', watch)
for (const page of context.pages()) watch(page)

try {
  const worker = await extensionWorker(context)
  const extensionId = new URL(worker.url()).host
  assert.match(extensionId, /^[a-p]{32}$/)

  await context.addCookies([
    { name: 'pm_fixture_session', value: 'active', url: easyFixtureUrl, httpOnly: true, sameSite: 'Lax' },
  ])
  const easyPage = await context.newPage()
  await easyPage.goto(easyFixtureUrl)
  await waitForContentScript(worker, easyPage, { attempts: 30, intervalMs: 100 })

  const app = await context.newPage()
  await app.goto(`chrome-extension://${extensionId}/app.html#/tasks`)
  await app.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  await app.getByRole('button', { name: '按工作流发文', exact: true }).click()

  const toggle = app.getByLabel('缺失联系人时从客户联系人兜底并补录案件')
  await toggle.waitFor({ timeout: 15_000 })
  assert.equal(await toggle.isChecked(), true, 'fallback toggle should default to ON')

  await toggle.uncheck()
  const storedOff = await app.evaluate(async key => {
    const data = await chrome.storage.local.get(key)
    return data[key]
  }, FALLBACK_KEY)
  assert.equal(storedOff, false, 'unchecking toggle should persist false')

  await app.reload()
  await app.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  await app.getByRole('button', { name: '按工作流发文', exact: true }).click()
  const toggleReloaded = app.getByLabel('缺失联系人时从客户联系人兜底并补录案件')
  await toggleReloaded.waitFor({ timeout: 15_000 })
  assert.equal(await toggleReloaded.isChecked(), false, 'unchecked state should persist after reload')

  await toggleReloaded.check()
  const storedOn = await app.evaluate(async key => {
    const data = await chrome.storage.local.get(key)
    return data[key]
  }, FALLBACK_KEY)
  assert.equal(storedOn, true, 're-checking toggle should persist true')
  report.pass('fallback toggle defaults to ON and persists across reloads')

  await app.evaluate(async key => {
    await chrome.storage.local.set({ [key]: true })
  }, WRITE_SWITCH_KEY)

  const seededRules = await app.evaluate(
    async ({ reviewerId }) => {
      const loaded = await chrome.runtime.sendMessage({
        type: 'WORKSPACE',
        payload: { action: 'load' },
      })
      const conn = loaded?.payload?.connection
      if (!conn?.easyOrigin || !conn?.operatorId || typeof conn?.easyTabId !== 'number') {
        return loaded
      }
      const response = await chrome.runtime.sendMessage({
        type: 'WORKSPACE',
        payload: {
          action: 'saveRules',
          expectedScope: {
            easyOrigin: conn.easyOrigin,
            operatorId: conn.operatorId,
            easyTabId: conn.easyTabId,
            connectionVersion: conn.connectionVersion ?? 0,
          },
          bundle: {
            version: 1,
            revision: 1,
            ownerId: conn.operatorId,
            policies: [],
            mappings: [],
            recipients: [],
            signatures: [],
            subject: {
              template: '关于{文件名称}的通知',
              countInjection: false,
              anchor: '关于',
              missingAnchor: 'keep',
              version: 1,
            },
            body: { template: '请查收{文件数量}个文件。', supplement: '', version: 1 },
            defaultReviewer: { userId: reviewerId, name: '审核人' },
            defaultSender: null,
            defaultSignatureId: null,
          },
        },
      })
      return response
    },
    { reviewerId: REVIEWER_ID },
  )
  assert.equal(seededRules?.payload?.ok, true, `failed to seed default reviewer rules: ${JSON.stringify(seededRules)}`)

  const sendSubmit = (
    fallbackOn,
    targetProcId = PROC_ID,
    targetCaseId = CASE_ID,
    workflowId = fallbackOn ? 'pct-reminder-e2e-on' : 'pct-reminder-e2e-off',
  ) =>
    app.evaluate(
      async ({ userId, procId, caseId, mailTypeId, reviewerId, senderId, enabled, wfId }) => {
        const item = {
          procId,
          procIds: [procId],
          caseIdsByProc: { [procId]: caseId },
          mailTypeId,
          mailStyle: '1',
          mode: 'ipr',
          customerName: '云南电网',
          contactName: '',
          iprName: '李兴明',
          leadName: '',
          reviewerId,
          senderId,
          ...(enabled ? { fallbackCustomerContacts: true } : {}),
        }
        const response = await chrome.runtime.sendMessage({
          type: 'WORKSPACE',
          payload: {
            action: 'forward',
            workflowId: wfId,
            message: {
              type: 'SUBMIT_LIMIT_MAIL',
              payload: { userId, items: [item] },
            },
          },
        })
        return response?.type === 'WORKSPACE_RESULT' && response.payload?.forwarded
          ? response.payload.forwarded
          : response
      },
      {
        userId: USER_ID,
        procId: targetProcId,
        caseId: targetCaseId,
        mailTypeId: MAIL_TYPE_ID,
        reviewerId: REVIEWER_ID,
        senderId: MAILSET_ID,
        enabled: fallbackOn,
        wfId: workflowId,
      },
    )

  // Case 1: fallback enabled -> fetches customer directory, backfills case contact, submits mail
  resetTracker()
  const onRes = await sendSubmit(true)
  assert.equal(onRes?.type, 'SUBMIT_LIMIT_MAIL_RESULT', `unexpected response: ${JSON.stringify(onRes)}`)
  assert.equal(onRes.payload.results[0]?.state, 'submitted', `expected submitted, got: ${JSON.stringify(onRes)}`)
  assert.ok(tracker.customerDirCalls >= 1, 'expected Customer.ashx?Call=GetCustomerContact call')
  assert.ok(
    tracker.addContactCalls.some(entry => entry.applyid === CASE_ID && entry.contactid === CONTACT_ID),
    `expected AddContact backfill for ${CASE_ID}:${CONTACT_ID}, got ${JSON.stringify(tracker.addContactCalls)}`,
  )
  assert.ok(
    tracker.savedMailTo.includes('李兴明(lixm@example.com)'),
    `expected saved mail_to to include fallback email, got: ${tracker.savedMailTo}`,
  )
  report.pass('fallback ON resolves missing contact from customer directory and backfills case contact')

  // Case 2: fallback disabled -> distinct procId/caseId so WAL doesn't short-circuit; must not call directory or backfill
  resetTracker()
  const offRes = await sendSubmit(false, PROC_ID_OFF, CASE_ID_OFF)
  assert.equal(offRes?.type, 'SUBMIT_LIMIT_MAIL_RESULT', `unexpected response: ${JSON.stringify(offRes)}`)
  assert.notEqual(offRes.payload.results[0]?.state, 'submitted', 'fallback OFF must not submit with missing contact')
  assert.equal(tracker.customerDirCalls, 0, 'fallback OFF must not call Customer.ashx?Call=GetCustomerContact')
  assert.equal(tracker.addContactCalls.length, 0, 'fallback OFF must not call PatentAction.ashx?Call=AddContact')
  report.pass('fallback OFF skips customer directory lookup and case backfill')

  assert.deepEqual(requestFailures, [], `unexpected AjaxServers request failures: ${JSON.stringify(requestFailures)}`)
  assert.deepEqual(errors, [], `unexpected browser/console errors: ${JSON.stringify(errors)}`)
  console.log('limit-mail-fallback e2e passed; all EASY requests were fixture-intercepted')
} finally {
  await context.close()
}
