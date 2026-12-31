# CNIPA 接口清单与验证状态矩阵

状态枚举：`DISCOVERED` | `STATIC_VERIFIED` | `CDP_OBSERVED` | `LIVE_VERIFIED` | `UNSUPPORTED` | `UNKNOWN`。

| 接口 ID | 所属路径 | Method & Path | 业务用途 | 只读 | 验证状态 | 实测日期 | 运行时能力 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `CNIPA-INTER-USERINFO` | 路径 B (`api`) | `GET /current/userinfo` | 通用登录态探测（全子应用适用） | 是 | `LIVE_VERIFIED` | 2026-12-31 | `checkSession` 主探测 (`AVAILABLE`) |
| `CNIPA-INTER-MENUS` | 路径 B (`api`) | `GET /current/menus` | 获取微应用入口（`result.apps`）与菜单树 | 是 | `LIVE_VERIFIED` | 2026-12-31 | 仅研究/拓扑发现 |
| `CNIPA-FEE-USER` | 路径 B (`api`) | `GET /zljffw/common/get/getcurrentuser` | 探测缴费服务登录态（兜底） | 是 | `LIVE_VERIFIED` | 2026-12-25 | `checkSession` 兜底 (`AVAILABLE`) |
| `CNIPA-ZLSWFW-FJBA-PUBLIC-LIST` | 路径 B (`api` / `zlswfw`) | `POST /zlswfw/fjba/fjbagzcx/list` | 费减备案公共查询（表二） | 是 | `LIVE_VERIFIED` | 2026-12-31 | `queryFeeReductionFiling` (`AVAILABLE`) |
| `CNIPA-FEE-BATCH-PAYABLE` | 路径 B (`api`) | `POST /zljffw/fycx/yjfywbl/listyjf-batchhdpage` | 单件/批量应缴费分页查询 | 是 | `LIVE_VERIFIED` | 2026-12-25 | `queryBatchPayableFees` / `queryPayableFees` (`AVAILABLE`) |
| `CNIPA-FEE-COMMON-YJF` | 路径 B (`api`) | `/zljffw/common/yjfcx` | 网上缴费页应缴费查询 | 是 | `STATIC_VERIFIED` | 2026-12-25 | 未启用（待实测） |
| `CNIPA-CPQ-USER` | 路径 A (`cpquery`) | `GET /connect/user` | 探测审查信息查询登录态 | 是 | `LIVE_VERIFIED` | 2026-12-25 | `checkSession` (`AVAILABLE`) |
| `CNIPA-CPQ-AUTH-TOKEN` | 路径 A (`cpquery`) | `POST /auth/token` | SSO 回调换取令牌（原站内部） | — | `CDP_OBSERVED` | 2026-12-25 | 仅原站内部使用 |
| `CNIPA-CPQ-SEARCH-PUB` | 路径 A (`cpquery`) | `POST /api/search/undomestic/publicSearch` | 公众专利案件查询 | 是 | `STATIC_VERIFIED` | 2026-12-25 | `UNKNOWN`（待授权正样本实测） |
| `CNIPA-CPQ-SEARCH-CERT` | 路径 A (`cpquery`) | `POST /api/search/domestic/certifiedSearch` | 认证申请人/代理案件查询 | 是 | `LIVE_VERIFIED`（异常码） | 2026-12-25 | `UNKNOWN`（待授权正样本实测） |
| `CNIPA-CPQ-VIEW-SQXX` | 路径 A (`cpquery`) | `POST /api/view/gn/sqxx` | 国内案件著录项目/申请人/法律状态（表一） | 是 | `LIVE_VERIFIED` | 2026-12-31 | `queryCpqueryFees` 附带调用 (`AVAILABLE`) |
| `CNIPA-CPQ-VIEW-FYXX` | 路径 A (`cpquery`) | `POST /api/view/gn/fyxx` | 国内案件费用信息（应缴含「费足/未缴」状态、已缴历史、滞纳金、退费、冲红、收据） | 是 | `LIVE_VERIFIED` | 2026-12-25 | `queryCpqueryFees` / `queryHistoricalFees` (`AVAILABLE`) |
| `CNIPA-CPQ-EXP-BASICS` | 路径 A (`cpquery`) | `GET /api/expense/basics/search?shenqingh=` | 单件费用基础查询 | 是 | `LIVE_VERIFIED`（权限码 `999998`） | 2026-12-25 | `UNKNOWN`（受限于资源权限） |
| `CNIPA-CPQ-EXP-BATCH` | 路径 A (`cpquery`) | `POST /api/expense/batch/search` | 批量费用查询 | 是 | `STATIC_VERIFIED` | 2026-12-25 | `UNKNOWN`（待授权正样本实测） |
| `CNIPA-CPQ-EXP-BATCH-REC` | 路径 A (`cpquery`) | `POST /api/expense/batch/record/query` | 批量费用查询记录 | 是 | `STATIC_VERIFIED` | 2026-12-25 | `UNKNOWN`（待授权正样本实测） |
| `CNIPA-FEE-ADD-WSJF` | 路径 B (`api`) | `POST /zljffw/fycx/yjfcx/list/addwsjfdd` | 生成网上缴费订单 | **否（写）** | `UNSUPPORTED`（明确禁止） | 2026-12-25 | 严禁调用 |
| `CNIPA-FEE-ADD-DZQD` | 路径 B (`api`) | `POST /zljffw/fycx/yjfcx/list/adddzjfqd` | 生成电子缴费清单 | **否（写）** | `UNSUPPORTED`（明确禁止） | 2026-12-25 | 严禁调用 |
| `CNIPA-ZLSWFW-FJBA-WRITES` | 路径 B (`api` / `zlswfw`) | `/zlswfw/fjba/fjbagl/{add,update,submit,delete,rename}` 等 10 个接口 | 费减备案增删改/续展/重新备案/变更/上传 | **否（写）** | `UNSUPPORTED`（明确禁止） | 2026-12-31 | 严禁调用（清单见 `query-fee-reduction.md`） |
