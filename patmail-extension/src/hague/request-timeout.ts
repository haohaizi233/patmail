/** 海牙请求超时档位，与文件/期限/递交查询表的超时下拉保持一致。 */
export const HAGUE_REQUEST_TIMEOUT_MS = [60_000, 120_000, 300_000, 600_000] as const
export type HagueRequestTimeoutMs = (typeof HAGUE_REQUEST_TIMEOUT_MS)[number]
export const DEFAULT_HAGUE_REQUEST_TIMEOUT_MS: HagueRequestTimeoutMs = 60_000

export const HAGUE_TIMEOUT_OPTIONS: ReadonlyArray<{ value: HagueRequestTimeoutMs; label: string }> = [
  { value: 60_000, label: '1 分钟' },
  { value: 120_000, label: '2 分钟' },
  { value: 300_000, label: '5 分钟' },
  { value: 600_000, label: '10 分钟' },
]

export function hagueRequestTimeoutMs(value: unknown): HagueRequestTimeoutMs {
  const numeric = Number(value)
  return (HAGUE_REQUEST_TIMEOUT_MS as readonly number[]).includes(numeric)
    ? (numeric as HagueRequestTimeoutMs)
    : DEFAULT_HAGUE_REQUEST_TIMEOUT_MS
}
