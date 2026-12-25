# CNIPA ↔ PatMail 字段映射

| PatMail `PatentFeeRecord` 字段 | 路径 B (`listyjf-batchhdpage`) | 路径 A (`cpquery` / 待正样本核对) | 备注 |
| --- | --- | --- | --- |
| `applicationNumber` | `record.shenqingh` | `sqxx` / `zhuanlisqh` | 字符串，规范化去点、去 `ZL` |
| `feeTypeRaw` | `fee.feiyongmc` | 费用种类（`fyzl`） | 保留原名 |
| `feeType` | 标准化字典映射 | 标准化字典映射 | 未识别归入 `未分类` |
| `payableAmount` | `fee.yingjiaoje` / `fee.shijiaoje` | 应缴金额（`yjje`） | 定点数字符串，未知为 `null` |
| `surchargeAmount` | 待滞纳金样本核对 | 滞纳金区块 | 未知为 `null` |
| `currency` | `fee.bizhong`（`1` = CNY） | 默认 `CNY` | 非 `1` 保留外币 |
| `normalDueDate` | `fee.jiaofeiqxjmr` | 缴费截止日（`jfjzr`） | `YYYY-MM-DD` |
| `paymentStatus` | 有应缴记录 → `UNPAID`；无记录 → `NO_PAYABLE_RECORD` | 历史已缴区块 → `PAID` | 无记录绝不标 `PAID` |
