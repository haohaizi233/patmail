# CNIPA 会话生命周期与鉴权机制

## 多域名会话独立性（实测结论）

`cpquery.cponline.cnipa.gov.cn` 与 `interactive.cponline.cnipa.gov.cn` 均经由 `sso.cponline.cnipa.gov.cn/oauth/authorize` 完成 OAuth2 登录，但**前端令牌存储键与请求头格式相互独立**：

| 子系统 | 令牌来源 | 请求头 | 只读会话探测接口 |
| --- | --- | --- | --- |
| `interactive` / `api.cponline.cnipa.gov.cn` | `sessionStorage.getItem('public-token')`（兜底 `localStorage`，JSON 字符串去引号） | `Authorization: <token>` | 优先 `GET https://api.cponline.cnipa.gov.cn/current/userinfo`（兼容全子应用，返回 `result.username` / `account`）；兜底 `GET /zljffw/common/get/getcurrentuser`（成功条件：HTTP 200 且 `code === 200`） |
| `cpquery.cponline.cnipa.gov.cn` | `localStorage.getItem('ACCESS_TOKEN')`（兜底 `sessionStorage`）+ `USER_TYPE`（可选 `USER_ID`、`USER_NAME`） | `Authorization: Bearer <token>`、`userType`、`userId` | 原生 `XMLHttpRequest` 调 `GET https://cpquery.cponline.cnipa.gov.cn/connect/user?_=<ts>`（触发瑞数签名；兼容无 token 纯 Cookie 兜底；返回 `data.username` 小写字段） |

## PatMail 运行时约束

- 会话探测与只读查询均在用户已绑定的 CNIPA 标签页上下文内执行。
- **绝不**向工作台页面、WAL、日志或导出报告返回 Cookie、`ACCESS_TOKEN`、`public-token` 或 `SESSION` 值。
- CNIPA 会话与 EASY 会话完全独立：仅查询 CNIPA 时不要求登录 EASY。
- 多标签页探测：后台会遍历所有同源已打开标签页，返回第一个通过核验的 `authenticated` 会话。
- 菜单与微前端发现：`GET https://api.cponline.cnipa.gov.cn/current/menus` 返回 `result.apps`（各微应用生产入口域名）与菜单路由树（2026-12-31 CDP 实测）。
- 任一子系统返回 HTTP `401` / 业务未认证码 / 重定向至 `sso.cponline.cnipa.gov.cn` 时，任务立即进入 `AUTH_REQUIRED` 暂停状态，提示用户在浏览器完成正常登录。
