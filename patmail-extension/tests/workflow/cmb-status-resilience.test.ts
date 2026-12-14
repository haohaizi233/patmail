import { describe, expect, it } from 'vitest'
import type { CmbSendReceipt } from '../../src/shared/cmb-transfer-channel'
import { isCmbTransientFailure, shouldAutoResumeCmbSend } from '../../src/workflow/cmb-status-resilience'

function receipt(overrides: Partial<CmbSendReceipt> = {}): CmbSendReceipt {
  return {
    taskKey: 'branch-1:abc',
    caseVolume: 'PA260001CN',
    status: 'pending_verification',
    mailId: '33333333-3333-4333-8333-333333333333',
    steps: [],
    finishedAt: '2026-12-14T09:00:00.000Z',
    error: '系统繁忙，请求失败，请稍后重试！',
    ...overrides,
  }
}

describe('cmb-status-resilience', () => {
  it('classifies transient EASY and MV3 errors while excluding auth/config blocks', () => {
    expect(isCmbTransientFailure('系统繁忙，请求失败，请稍后重试！')).toBe(true)
    expect(isCmbTransientFailure('EASY 接口 Mail.ashx (GetMailInfo) HTTP 502')).toBe(true)
    expect(isCmbTransientFailure('The message port closed before a response was received.')).toBe(true)
    expect(isCmbTransientFailure('EASY 登录态已失效，请重新登录后重试。')).toBe(false)
    expect(isCmbTransientFailure('写开关已关闭，已拦截招商发文写入。')).toBe(false)
  })

  it('auto-resumes only pending_verification receipts that already have mailId and transient error', () => {
    expect(shouldAutoResumeCmbSend(receipt())).toBe(true)
    expect(shouldAutoResumeCmbSend(receipt({ mailId: undefined }))).toBe(false)
    expect(shouldAutoResumeCmbSend(receipt({ status: 'draft_saved' }))).toBe(false)
    expect(shouldAutoResumeCmbSend(receipt({ error: 'EASY 登录态已失效，请重新登录后重试。' }))).toBe(false)
  })
})
