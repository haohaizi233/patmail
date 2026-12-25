# CNIPA 费用查询接口说明

## `CNIPA-FEE-BATCH-PAYABLE`：`POST https://api.cponline.cnipa.gov.cn/zljffw/fycx/yjfywbl/listyjf-batchhdpage`

- **验证状态**：`LIVE_VERIFIED`（2026-12-25，真实登录态 CDP 实测）
- **鉴权**：`Authorization: <public-token>` + `credentials: 'include'`
- **请求体（JSON）**：

```json
{
  "zhuanlisqhs": ["2099100000003", "2099100000018"],
  "size": 10,
  "current": 1
}
```

- **单件无应缴费响应（HTTP 400）**：

```json
{ "code": 400, "message": "2099100000003无应缴费!", "timestamp": 1798190925811 }
```

- **批量无应缴费响应（HTTP 200）**：

```json
{
  "code": 200,
  "message": "请求成功",
  "result": {
    "records": [{ "shenqingh": "2099100000003" }, { "shenqingh": "2099100000018" }],
    "total": 2,
    "size": 10,
    "current": 1
  },
  "timestamp": 1798190944881
}
```

- **费用子表已知字段**（来自 `fee.cponline.cnipa.gov.cn/js/chunk-2352a64a.ab8fb577.js` 静态核对）：
  - 顶层记录：`shenqingh`、`feeList`
  - 费用行：`feiyongmc`（费用种类名称）、`feiyongdm`（费用代码）、`shijiaoje`（实缴/应缴金额）、`yingjiaoje`（应缴金额）、`feiyongbz`（费用标准）、`jiaofeiqxjmr`（缴费期限届满日）、`bizhong`（币种）、`waibije`（外币金额）、`beizhu`（备注）
- **业务口径警告**：
  - 记录中缺少 `feeList` 或 `feeList.length === 0` 只能判定为 `NO_PAYABLE_RECORD`（当前无应缴费记录），**严禁**等同于“历史费用已全部缴纳”或 `PAID`。
  - 原站明确提示：具体已缴费用需进入“专利费用查询”或 `cpquery` 的 `/api/view/gn/fyxx` 核对。
