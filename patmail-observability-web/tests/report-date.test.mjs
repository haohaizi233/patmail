import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import test from 'node:test'

const webRoot = resolve(import.meta.dirname, '..')
const utilUrl = new URL('../src/utils/report-date.ts', import.meta.url).href

function evalInTz(tz, expr) {
  const out = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `import * as rd from ${JSON.stringify(utilUrl)}; console.log(JSON.stringify(${expr}))`],
    {
      cwd: webRoot,
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
    },
  )
  return JSON.parse(out.trim())
}

test('quick date ranges stay pinned to Asia/Shanghai across browser timezones at 2026-12-25T16:15:00Z', () => {
  for (const tz of ['UTC', 'America/Los_Angeles']) {
    const res = evalInTz(
      tz,
      `{
        today: rd.computeQuickDateRange('today', new Date('2026-12-25T16:15:00Z'), 'Asia/Shanghai'),
        yesterday: rd.computeQuickDateRange('yesterday', new Date('2026-12-25T16:15:00Z'), 'Asia/Shanghai'),
        d7: rd.computeQuickDateRange('7d', new Date('2026-12-25T16:15:00Z'), 'Asia/Shanghai'),
        d30: rd.computeQuickDateRange('30d', new Date('2026-12-25T16:15:00Z'), 'Asia/Shanghai'),
      }`,
    )
    assert.deepEqual(res.today, { from: '2026-12-26', to: '2026-12-26' }, tz)
    assert.deepEqual(res.yesterday, { from: '2026-12-25', to: '2026-12-25' }, tz)
    assert.deepEqual(res.d7, { from: '2026-12-20', to: '2026-12-26' }, tz)
    assert.deepEqual(res.d30, { from: '2026-11-27', to: '2026-12-26' }, tz)
  }
})

test('midnight, leap day, clear omit, and invalid reversed range', () => {
  const res = evalInTz(
    'UTC',
    `{
      midnight: rd.computeQuickDateRange('today', new Date('2026-12-25T16:00:00Z'), 'Asia/Shanghai'),
      beforeMidnight: rd.computeQuickDateRange('today', new Date('2026-12-25T15:59:59Z'), 'Asia/Shanghai'),
      marchNonLeap: rd.computeQuickDateRange('yesterday', new Date('2026-02-28T16:30:00Z'), 'Asia/Shanghai'),
      marchLeap: rd.computeQuickDateRange('yesterday', new Date('2024-02-29T16:30:00Z'), 'Asia/Shanghai'),
      cleared: rd.buildDateQueryParams('', '').toString(),
      reversed: rd.validateDateRangeInput('2026-12-27', '2026-12-26'),
      badDate: rd.validateDateRangeInput('2026-02-29', ''),
      validTs: rd.validateDateRangeInput('2026-12-27T01:00:00Z', '2026-12-27T01:59:59.999999Z'),
      reversedTs: rd.validateDateRangeInput('2026-12-27T02:00:00Z', '2026-12-27T01:00:00Z'),
    }`,
  )
  assert.deepEqual(res.midnight, { from: '2026-12-26', to: '2026-12-26' })
  assert.deepEqual(res.beforeMidnight, { from: '2026-12-25', to: '2026-12-25' })
  assert.deepEqual(res.marchNonLeap, { from: '2026-02-28', to: '2026-02-28' })
  assert.deepEqual(res.marchLeap, { from: '2024-02-29', to: '2024-02-29' })
  assert.equal(res.cleared, '')
  assert.equal(res.reversed.ok, false)
  assert.equal(res.badDate.ok, false)
  assert.equal(res.validTs.ok, true)
  assert.equal(res.reversedTs.ok, false)
})
