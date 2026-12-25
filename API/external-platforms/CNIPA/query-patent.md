# CNIPA 专利查询接口说明（路径 A：`cpquery`）

## 已核对端点

| 接口 | 状态 | 说明 |
| --- | --- | --- |
| `GET /connect/user?_=<ts>` | `LIVE_VERIFIED` | 会话探测，成功判定：`HTTP 200 && code === 200` |
| `POST /api/search/domestic/certifiedSearch` | `LIVE_VERIFIED`（异常语义） | 认证用户案件查询，对合成号返回 `HTTP 200 && code: 910400` |
| `POST /api/search/undomestic/publicSearch` | `STATIC_VERIFIED` | 公众专利查询 |
| `/api/view/gn/sqxx` | `STATIC_VERIFIED` | 著录项目与法律状态 |
| `/api/view/gn/fyxx` | `STATIC_VERIFIED` | 费用信息（含应缴费、已缴费、滞纳金、冲红、收据发文、退费 6 个区块） |
| `GET /api/expense/basics/search?shenqingh=` | `LIVE_VERIFIED`（权限码 `999998`） | 对无权限/无效号返回 HTTP 200 + `code: 999998` |

## 申请号规范化（原站前端规则）

来源 `cpquery` chunk `7.316384ae.js`：
- 若以两位字母（如 `ZL` / `CN`）开头，先去除前两位。
- 清除非单词字符与下划线（如点号 `.`、空格）。
- 校验格式为 `/^(\d{8}|\d{12})([a-zA-Z0-9])$/`。
