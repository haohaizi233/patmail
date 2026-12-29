/**
 * Pure parser/formatter for smooth KPI number tweening (framework-free).
 */

export interface AnimatableValue {
  prefix: string
  target: number
  suffix: string
  decimals: number
  useGrouping: boolean
}

const SINGLE_NUM_RE = /^([^\d+-]*?)([+-]?\d{1,3}(?:,\d{3})+|[+-]?\d+)(?:\.(\d+))?(.*)$/

export function parseAnimatableValue(raw: string | number | null | undefined): AnimatableValue | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null
    const str = String(raw)
    const dot = str.indexOf('.')
    return {
      prefix: '',
      target: raw,
      suffix: '',
      decimals: dot >= 0 ? str.length - dot - 1 : 0,
      useGrouping: false,
    }
  }
  const text = String(raw).trim()
  if (!text) return null
  const m = SINGLE_NUM_RE.exec(text)
  if (!m) return null
  const [, prefix, intPart, fracPart, suffix] = m
  // Reject composite expressions that contain additional digits (e.g. "12 / 14", "100 / 200")
  if (/\d/.test(prefix) || /\d/.test(suffix)) return null
  const num = Number(`${intPart.replace(/,/g, '')}${fracPart ? `.${fracPart}` : ''}`)
  if (!Number.isFinite(num)) return null
  return {
    prefix,
    target: num,
    suffix,
    decimals: fracPart ? fracPart.length : 0,
    useGrouping: intPart.includes(','),
  }
}

export function formatTweenedValue(spec: AnimatableValue, value: number): string {
  const fixed = spec.decimals > 0 ? value.toFixed(spec.decimals) : String(Math.round(value))
  if (!spec.useGrouping) {
    return `${spec.prefix}${fixed}${spec.suffix}`
  }
  const [intStr, fracStr] = fixed.split('.')
  const grouped = Number(intStr).toLocaleString('en-US')
  return `${spec.prefix}${fracStr !== undefined ? `${grouped}.${fracStr}` : grouped}${spec.suffix}`
}
