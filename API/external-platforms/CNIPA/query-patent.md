# CNIPA 专利查询接口说明（路径 A：`cpquery`）

## 已核对端点

| 接口 | 状态 | 说明 |
| --- | --- | --- |
| `GET /connect/user?_=<ts>` | `LIVE_VERIFIED` | 会话探测，成功判定：`HTTP 200 && code === 200` |
| `POST /api/search/domestic/certifiedSearch` | `LIVE_VERIFIED`（异常语义） | 认证用户案件查询，对合成号返回 `HTTP 200 && code: 910400` |
| `POST /api/search/undomestic/publicSearch` | `STATIC_VERIFIED` | 公众专利查询 |
| `POST /api/view/gn/sqxx` | `LIVE_VERIFIED` | 著录项目与法律状态（2026-12-31 实测 `code: 200`；注：`/api/view/gn/jbxx` 返回 HTTP 404） |
| `POST /api/view/gn/fyxx` | `LIVE_VERIFIED` | 费用信息（含应缴费、已缴费、滞纳金、冲红、收据发文、退费 6 个区块） |
| `GET /api/expense/basics/search?shenqingh=` | `LIVE_VERIFIED`（权限码 `999998`） | 对无权限/无效号返回 HTTP 200 + `code: 999998` |

## 申请号规范化（原站前端规则）

来源 `cpquery` chunk `7.316384ae.js`：
- 若以两位字母（如 `ZL` / `CN`）开头，先去除前两位。
- 清除非单词字符与下划线（如点号 `.`、空格）。
- 校验格式为 `/^(\d{8}|\d{12})([a-zA-Z0-9])$/`。

## 著录项目接口 `POST /api/view/gn/sqxx`（2026-12-31 实测）

- **调用方式**：必须在 `https://cpquery.cponline.cnipa.gov.cn` 页面 MAIN world 通过原生 `XMLHttpRequest` 发起（触发瑞数原生 XHR Hook 自动附带签名参数）。
- **请求头**：`Content-Type: application/json;charset=UTF-8`，`Authorization: Bearer <ACCESS_TOKEN>`，`userType`（可选 `userId`）。
- **请求体**：`{"zhuanlisqh": "2099200000006"}`。
- **响应脱敏样例**：[fixtures/cpquery-sqxx-live.json](fixtures/cpquery-sqxx-live.json)。
- **表一字段映射**：
  - `data.zhuluxmxx.zhuluxmxx.shenqingr` → `申请日`
  - `data.zhuluxmxx.zhuluxmxx.zhuanlimc` → `发明名称`
  - `data.shenqingren.shenqingrenList[].shenqingrxm`（`、` 拼接）→ `申请人`
  - `data.zhuluxmxx.zhuluxmxx.anjianywzt` → `官方案件状态`（辅参考 `falvzt`）
  - `专利类型` 由申请号类型位推导：13 位第 5 位 / 9 位第 3 位，`1/8` → `发明专利`，`2/9` → `实用新型`，`3` → `外观设计`。
