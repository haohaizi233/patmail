# EASY 接口运行层

`transport.ts` 的 `ROUTES` 记录扩展已接入的 EASY Handler 与 Call。`client.ts` 处理会话校验、参数构造与业务回执。`config.ts` 定义受信任的 EASY 站点，内置字典配置按站点使用。各功能通过已绑定的 EASY 标签页复用当前登录会话。[EASY 接口索引](../../../API/README.md)

`lookup_api` 从接口文档查找契约。`call_easy` 仅接受 `documented-call.ts` 中明确允许的 Handler 与 Call 组合。新增通用调用前，确认该端点无业务副作用，并维护对应组合的授权和测试。[通用调用授权](documented-call.ts)

| 领域 | 契约 |
| --- | --- |
| 会话探测和辅助读接口 | [会话与辅助接口](../../../API/46-会话与辅助接口.md) |
| 文件与期限查询 | [文件查询](../../../API/04-文件查询.md)、[期限监控](../../../API/09-期限监控.md) |
| 文件取件和命名 | [文件操作](../../../API/06-文件操作.md) |
| 草稿、发文和审批 | [发文与邮件](../../../API/07-发文与邮件.md)、[流程审批](../../../API/08-流程审批.md) |
| 费用、专利清单与导出 | [费用查询](../../../API/44-费用查询.md)、[清单导出与模板](../../../API/45-清单导出与模板.md)、[专利查询与导出](../../../API/50-专利查询与导出.md) |
| 360 与美的 IPMS | [360 IPMS](../../../API/external-platforms/360-ipms.md)、[美的 IPMS](../../../API/external-platforms/midea-ipms.md) |

后台在写入前核对选定站点、登录人和写开关，并按业务入口保存待核验记录。HTTP 成功后的业务判定依各专题描述及实现为准。Phase 2.1 原始会话及文件查询说明保留在[阶段契约](../../docs/archive/phases/phase-2/2.1/phase2-1-api-contract.md)。
