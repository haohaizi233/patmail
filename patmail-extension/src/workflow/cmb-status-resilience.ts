import type { CmbSendReceipt } from '../shared/cmb-transfer-channel'

const CMB_NON_TRANSIENT_RE =
  /登录态已失效|写开关已关闭|未连接|不在允许范围内|GUID 无效|没有可标记|参数不完整/i

const CMB_TRANSIENT_RE =
  /系统繁忙|稍后重试|请稍候|请求超时|超时|HTTP\s*(?:408|429|5\d\d)|Failed to fetch|NetworkError|port closed|receiving end does not exist|服务暂不可用|连接中断|busy/i

export function isCmbTransientFailure(message?: string): boolean {
  const text = (message ?? '').trim()
  if (!text) return false
  if (CMB_NON_TRANSIENT_RE.test(text)) return false
  return CMB_TRANSIENT_RE.test(text)
}

export function shouldAutoResumeCmbSend(receipt?: CmbSendReceipt, error?: string): boolean {
  if (!receipt) return false
  if (receipt.status !== 'pending_verification') return false
  if (!receipt.mailId || !receipt.mailId.trim()) return false
  return isCmbTransientFailure(error || receipt.error)
}
