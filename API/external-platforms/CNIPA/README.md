# CNIPA 外部平台接口资产（国家知识产权局）

本目录沉淀 PatMail 对国家知识产权局（CNIPA）官方在线系统的只读接口研究资产、验证状态矩阵、错误语义与脱敏契约 Fixture。

> 安全边界：本目录与对应运行时适配器**仅包含只读查询能力**。严禁记录或提交真实 Cookie / `ACCESS_TOKEN` / `public-token` / `SESSION`；严禁调用任何创建缴费订单、电子缴费清单或支付类写接口。

## 文档索引

| 文件 | 说明 |
| --- | --- |
| [platform-overview.md](platform-overview.md) | 平台域名拓扑、微前端架构与两条查询路径 |
| [session-lifecycle.md](session-lifecycle.md) | SSO 登录态、多域名 Token 机制与会话探测 |
| [endpoint-inventory.md](endpoint-inventory.md) | 完整端点清单与验证状态矩阵（`LIVE_VERIFIED` / `CDP_OBSERVED` / `STATIC_VERIFIED` / `UNSUPPORTED`） |
| [query-fees.md](query-fees.md) | 应缴费查询（路径 B：`interactive`/`api.cponline.cnipa.gov.cn`）与费用明细（路径 A：`cpquery`） |
| [query-patent.md](query-patent.md) | 专利案件查询与著录项目/法律状态（`cpquery`） |
| [query-fee-reduction.md](query-fee-reduction.md) | 费减备案公共查询（`zlswfw` 微应用 `cpservice` + `chunk-0ba7e93f`） |
| [batch-fee-capability.md](batch-fee-capability.md) | 批量应缴费查询能力实测结论与降级策略 |
| [error-semantics.md](error-semantics.md) | HTTP 状态码、业务 `code`、空结果、未认证与限流语义 |
| [field-mapping.md](field-mapping.md) | CNIPA 原始字段 ↔ PatMail `PatentFeeRecord` / 四维状态映射 |
| [verification-report.md](verification-report.md) | 2026-12-25 原生 CDP 实测报告与覆盖缺口说明 |
| `fixtures/` | 脱敏实测响应 Fixture（供契约测试使用） |

## 本轮核心实测结论（2026-12-25）

1. **路径 B（专利缴费服务 `interactive` → `api.cponline.cnipa.gov.cn`）** 具备**原生批量应缴费查询接口** `POST /zljffw/fycx/yjfywbl/listyjf-batchhdpage`，已通过真实登录态 CDP 实测（`LIVE_VERIFIED`）：
   - 单件无应缴费返回 HTTP `400` + `{"code":400,"message":"<申请号>无应缴费!"}`。
   - 多件批量（≥2 件）无应缴费返回 HTTP `200` + `{"code":200,"result":{"records":[{"shenqingh":"..."}],"total":2,"size":10,"current":1}}`（**不含 `feeList` 字段，绝不能等同于“已缴费”**）。
   - 未认证返回 HTTP `401` + `{"code":401,"message":"Not Authenticated"}`。
   - 非法校验位申请号返回 HTTP `400` + `{"code":939016,"message":"业务类型错误"}`。
2. **路径 A（专利审查信息查询 `cpquery`）** 已通过 SSO + `GET /connect/user` 会话实测（`LIVE_VERIFIED`）；`/api/expense/basics/search` 对未授权/无效测试申请号返回 HTTP `200` + `{"code":999998,"msg":"警告：您无权访问相关资源，请停止你的操作！"}`，证明**不能将 HTTP 200 视为业务成功**。
3. **当前覆盖缺口**：本轮未在已打开浏览器中获取到**用户显式授权的有真实应缴/已缴/滞纳金记录的专利申请号**，因此带 `feeList` 的正样本与 `cpquery /api/view/gn/fyxx` 历史费用正样本标记为**待授权真实样本补测**。

## 2026-12-31 增补实测结论

1. **表一著录项目（`cpquery`）**：实测确认 `POST /api/view/gn/sqxx`（`/api/view/gn/jbxx` 为 404），必须在页面 MAIN world 走原生 `XMLHttpRequest` 以触发瑞数签名；已落盘脱敏样例 [fixtures/cpquery-sqxx-live.json](fixtures/cpquery-sqxx-live.json)。
2. **表二费减备案公共查询（`interactive` → `cpservice`）**：通过 `/current/menus` 与 `chunk-0ba7e93f.8cb50102.js` 定位到只读接口 `POST https://api.cponline.cnipa.gov.cn/zlswfw/fjba/fjbagzcx/list`，已完成实测并落盘文档 [query-fee-reduction.md](query-fee-reduction.md) 与脱敏样例 [fixtures/zlswfw-fjbagzcx-live.json](fixtures/zlswfw-fjbagzcx-live.json)。
3. **会话探测增强**：`interactive` 优先探测通用 `GET /current/userinfo`；`cpquery` 改走 XHR 并读取小写 `data.username`，均支持多标签页自动遍历。
