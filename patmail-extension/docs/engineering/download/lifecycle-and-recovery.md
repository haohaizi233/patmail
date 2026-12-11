# 下载生命周期与恢复

## 调度与背压

- `streamDownloadFiles` 使用 `DownloadTokens` 与 `AbortController` 协调并发抓取与写入；遇到不可重试错误（`UnavailableDownloadFileError`、`sourceUnavailableError`）或可重试瞬断（`RetryableDownloadFileError`）时按错误语义分别处理。
- `src/api/stream-cache.ts`（`cachedFileResponse`）配合持久缓存与 `WritableStream` 背压，确保大批量下载不会无限膨胀内存。

## 持久化与恢复

- 浏览器原生下载任务通过 `src/browser-download/store.ts` 与 `src/recovery/`（`wal-ledger.ts`、`client.ts`）维护可恢复状态，支持中断后按原目标目录/任务记录续传或核对。
- 历史故障复盘（如 HTML 错误页拦截、租约恢复、起点回执等）统一归档于 [`archive/incidents/download/`](../../archive/incidents/download/download-troubleshooting-2026-10-27.md)。
