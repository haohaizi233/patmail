# 下载架构与流式打包

## 核心模块职责

- **`src/api/file-download.ts`**：定义 `DownloadFileItem`、`DOWNLOAD_MAX_ITEMS`（10,000）以及 `buildDownloadParams` / `readDownloadHandle` / `templateArchiveName`，负责原站 `BaseInfo.ashx?Call=DownLoad` 打包参数构造与回执解析。
- **`src/api/stream-download.ts`**：核心 `streamDownloadFiles` 管线，使用 `ZipWriter`（`@zip.js/zip.js`）按输入顺序将远端文件流式写入 `WritableStream<Uint8Array>`，支持 `DownloadTokens` 并发令牌调度、持久缓存与背压控制。
- **`src/browser-download/`**：原生浏览器下载存储与导航适配（`store.ts`、`native-navigation.ts`、`target.ts`、`types.ts`），负责跨页面下载目标、状态跟踪与持久化账本。

## 格式兼容与容灾

- `stream-download.ts` 通过 `prefetchFile` 探测真实字节头；当附件名以 `.pdf` 结尾但实际内容为 `zip`、`word-html` 或 `eml` 时，`convertedEntryName` 自动修正 ZIP 内条目扩展名。
- `safeEntryName` 清洗文件名非法字符（`\\/<>:"|?*\x00-\x1f`）并在同包重名时自动追加 `(2)`、`(3)` 序号，避免压缩包条目冲突。
