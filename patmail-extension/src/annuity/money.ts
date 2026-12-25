/**
 * 定点数金额工具（单位：最小货币单位整数 / 分的 1/100 扩展为 BigInt 缩放 10^4）。
 * 禁止直接使用 JavaScript 浮点数进行财务比较与加减。
 * 未知金额一律保持 null，不允许默认填 0。
 */

const SCALE = 4 // 支持最多 4 位小数
const SCALE_FACTOR = 10_000n

export function parseDecimalToScaled(raw: string | number | null | undefined): bigint | null {
  if (raw === null || raw === undefined) return null
  const text = String(raw).trim().replace(/[,\s¥￥]/g, '')
  if (!text) return null
  const match = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(text)
  if (!match) return null
  const sign = match[1] === '-' ? -1n : 1n
  const intPart = BigInt(match[2])
  const fracRaw = match[3] ?? ''
  if (fracRaw.length > SCALE) {
    // 超出 4 位小数且存在非零尾位时拒绝静默截断
    if (/[1-9]/.test(fracRaw.slice(SCALE))) return null
  }
  const fracPadded = fracRaw.slice(0, SCALE).padEnd(SCALE, '0')
  return sign * (intPart * SCALE_FACTOR + BigInt(fracPadded))
}

export function formatScaledDecimal(value: bigint | null): string | null {
  if (value === null) return null
  const neg = value < 0n
  const abs = neg ? -value : value
  const intPart = abs / SCALE_FACTOR
  const fracPart = abs % SCALE_FACTOR
  if (fracPart === 0n) return `${neg ? '-' : ''}${intPart.toString()}.00`
  const fracStr = fracPart.toString().padStart(SCALE, '0').replace(/0+$/, '')
  const normalizedFrac = fracStr.length === 1 ? `${fracStr}0` : fracStr
  return `${neg ? '-' : ''}${intPart.toString()}.${normalizedFrac}`
}

export function compareMoney(
  left: string | number | null | undefined,
  right: string | number | null | undefined,
): number | null {
  const a = parseDecimalToScaled(left)
  const b = parseDecimalToScaled(right)
  if (a === null || b === null) return null
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

export function diffMoney(
  left: string | number | null | undefined,
  right: string | number | null | undefined,
): string | null {
  const a = parseDecimalToScaled(left)
  const b = parseDecimalToScaled(right)
  if (a === null || b === null) return null
  return formatScaledDecimal(a - b)
}

export function sumMoney(values: ReadonlyArray<string | number | null | undefined>): string | null {
  let hasAny = false
  let total = 0n
  for (const v of values) {
    const parsed = parseDecimalToScaled(v)
    if (parsed !== null) {
      hasAny = true
      total += parsed
    }
  }
  return hasAny ? formatScaledDecimal(total) : null
}

export function normalizeMoneyText(raw: string | number | null | undefined): string | null {
  const parsed = parseDecimalToScaled(raw)
  return parsed === null ? null : formatScaledDecimal(parsed)
}
