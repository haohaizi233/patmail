# CNIPA 原站实测验证报告（2026-12-25）

## 实测环境
- 浏览器：用户本机 Chrome，通过 Node 原生 WebSocket CDP（`log/cdp/config.json`）只读连接，未使用 Playwright `connectOverCDP()`。
- 目标页面：
  - `https://cponline.cnipa.gov.cn/`（已登录）
  - `https://interactive.cponline.cnipa.gov.cn/public-app-zljffw/feiyongcx/dangesqhcx`（已自动 SSO 认证）
  - `https://cpquery.cponline.cnipa.gov.cn/chinesepatent/index`（已自动 SSO 认证）

## 实测结果摘要

| 测试项 | 结果 | 证据等级 |
| --- | --- | --- |
| 缴费服务会话探测 (`getcurrentuser`) | HTTP 200, `code: 200` | `LIVE_VERIFIED` |
| 审查信息查询会话探测 (`/connect/user`) | HTTP 200, `code: 200` | `LIVE_VERIFIED` |
| 应缴费单件无应缴（合成合法校验位号） | HTTP 400, `code: 400`, `"<sqh>无应缴费!"` | `LIVE_VERIFIED` |
| 应缴费批量 2 件（合成合法校验位号） | HTTP 200, `code: 200`, `records: [{shenqingh}, {shenqingh}]` | `LIVE_VERIFIED` |
| 应缴费未认证（不带 Authorization） | HTTP 401, `code: 401`, `"Not Authenticated"` | `LIVE_VERIFIED` |
| 应缴费非法格式号（`0000000000000`） | HTTP 400, `code: 939016`, `"业务类型错误"` | `LIVE_VERIFIED` |
| `cpquery` 无权限/非法号 (`/api/expense/basics/search`) | HTTP 200, `code: 999998`, 无权访问警告 | `LIVE_VERIFIED` |
| `cpquery` ES 检索异常 (`/api/search/domestic/certifiedSearch`) | HTTP 200, `code: 910400`, ES 异常 | `LIVE_VERIFIED` |
| 9 件真实授权专利批量应缴费 (`listyjf-batchhdpage`) | HTTP 200, `code: 200`, 496ms，返回 9 件共 18 笔年费（发明/实用/外观，85% 费减后 `135/180/300/600`） | `LIVE_VERIFIED` |

## 覆盖缺口（如实记录）
- 路径 B（`listyjf-batchhdpage`）的真实正样本（发明/实用/外观、应缴费、费减后金额）已全部 `LIVE_VERIFIED`，脱敏样本见 `fixtures/fee-batch-payable-live.json`。
- 路径 A（`cpquery`）的 `/api/view/gn/sqxx`、`/api/view/gn/fyxx` 历史已缴费用与法律状态正样本仍待进一步核验（当前 `/api/search/undomestic/publicSearch` 直接调用返回 `910400` ES 异常）。
