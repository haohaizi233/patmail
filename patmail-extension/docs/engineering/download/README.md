# 文件与下载技术专题

本专题基于当前源码实现，说明 PatMail 文件下载、流式打包、命名去重与恢复机制。

## 文档目录

- [下载架构与流式打包](architecture.md)：`src/api/stream-download.ts`、`src/api/file-download.ts` 与 `src/browser-download/` 分工
- [下载命名与去重规则](naming-and-deduplication.md)：`GetFileName` 配方解析、内置命名模板与 `deduplicate.ts` 规则
- [下载生命周期与恢复](lifecycle-and-recovery.md)：令牌调度、缓存背压、格式转换与持久化恢复
- [下载故障排查手册](../../troubleshooting/download.md)：常见下载异常定位与处理
