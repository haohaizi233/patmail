# 下载命名与去重规则

## 命名配方与生成链路

- 命名核心实现位于 `src/mail/download-name.ts`：
  - `FileDownloadSelection` 记录所选下载模板 ID、列配方（`newFilename` / `fileNameType`）及展示标签。
  - 系统内置下载名称模板（如 `360命名`、`美的OA命名`）注册在 `src/query/file-builtin-templates.ts`，`recipeFor` 命中内置模板时无需请求原站 `GetFileTempNameList` 即可直接生成 `GetFileName` 参数。
  - `NAME_BATCH = 40`、`NAME_CONCURRENCY = 5`，在同源连接限制下分批并发请求原站 `CaseInfo.ashx?Call=GetFileName`，并严格校验返回数量与长度（`<= 180`）。
  - `stripApplicationNoDot` 去除中国专利申请号末尾校验位前的点号（如 `202610026334.9` -> `2026100263349`），同时保留文件扩展名。

## 下载去重机制

- 去重规则位于 `src/mail/deduplicate.ts`（`finalDownloadNameKey`），面向用户原理说明见 [下载去重算法](../../mechanisms/%E4%B8%8B%E8%BD%BD%E5%8E%BB%E9%87%8D%E7%AE%97%E6%B3%95.md)。
- 流式下载与浏览器下载在启用 `deduplicate` 时统一按目标文件标识与命名键进行同案防重。
