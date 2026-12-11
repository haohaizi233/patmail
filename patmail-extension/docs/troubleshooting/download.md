# 下载故障排查手册

## 常见异常与定位路径

1. **下载返回 HTML 登录页或错误页**：
   - 先核对 EASY 会话是否过期（`IsLogin === false`）；参见 [会话与连接规范](../engineering/session/README.md)。
   - `src/api/stream-file.ts` 与 `qihu360-easy-pdf.ts` 已对 HTML 响应头做显式拦截，不会把错误页当成 PDF/ZIP 写入。
2. **`GetFileName` 超时或部分批次失败**：
   - 检查 `src/mail/download-name.ts` 中的 `NAME_BATCH = 40` 与 `NAME_CONCURRENCY = 5`；若选中个人模板在当前账号不存在，改用内置下载命名模板或重新保存账号模板。
3. **ZIP 条目重名或扩展名与内容不符**：
   - `streamDownloadFiles` 会自动通过 `convertedEntryName` 纠正伪装 `.pdf` 的 `zip` / `word-html` / `eml` 后缀，并通过 `safeEntryName` 避免重名覆盖。
4. **本地 CDP 诊断**：
   - 按 `AGENTS.md` 规范，优先查看项目根目录 `log/cdp/status.json` 与最近 JSONL 日志按 `requestId` / `progressId` / `taskId` 关联，禁止对用户日常 Chrome 使用 Playwright `connectOverCDP()` 修改下载行为。
