# CNIPA 平台概览

## 官方域名拓扑

| 域名 | 角色 | 技术栈 / 观察 |
| --- | --- | --- |
| `https://cponline.cnipa.gov.cn/` | 专利业务办理系统门户首页 | jQuery，经 `/to?backUrl=...` SSO 跳转各子系统 |
| `https://sso.cponline.cnipa.gov.cn/` | 统一身份认证（OAuth2） | `/oauth/authorize` 授权跳转 |
| `https://interactive.cponline.cnipa.gov.cn/` | 专利缴费服务宿主页面（qiankun 微前端） | 路由 `/public-app-zljffw/feiyongcx/dangesqhcx`（应缴费查询） |
| `https://fee.cponline.cnipa.gov.cn/` | 缴费服务微前端静态资源域 | `app.560d94b9.js`、`chunk-2352a64a`、`chunk-4530bd89` |
| `https://api.cponline.cnipa.gov.cn/` | 缴费服务后端 API 网关 | 需 `Authorization` 请求头（取自 `sessionStorage['public-token']`） |
| `https://cpquery.cponline.cnipa.gov.cn/` | 中国及多国专利审查信息查询 | Vue/Quasar SPA，路由 `/chinesepatent/index`，API 同源 `/api/*` |

## 两条独立查询路径

1. **路径 B（首选批量应缴费路径）**：`interactive.cponline.cnipa.gov.cn` → `api.cponline.cnipa.gov.cn/zljffw/fycx/yjfywbl/listyjf-batchhdpage`。
   - 无需先进入单个案件详情页。
   - 支持 `zhuanlisqhs: string[]` 数组批量入参 + `size` / `current` 分页。
2. **路径 A（专利审查与历史费用补查路径）**：`cpquery.cponline.cnipa.gov.cn`。
   - 案件列表检索：`/api/search/undomestic/publicSearch`（公众）、`/api/search/domestic/certifiedSearch`（认证）。
   - 案件详情与费用：`/api/view/gn/sqxx`（著录项目）、`/api/view/gn/fyxx`（应缴费/已缴费/冲红/滞纳金/收据发文/退费）。
   - 批量费用：`/api/expense/batch/search`、`/api/expense/batch/record/query`。
