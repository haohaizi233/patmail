# 中国人民银行：人民币汇率中间价抓取

本文按扩展当前实现记录请款汇率自动读取所访问的外部公开页面。依据 `patmail-extension/src/billing/pbc-rates.ts` 整理。

## 范围与请求方式

- **列表页地址**：`GET https://www.pbc.gov.cn/zhengcehuobisi/125207/125217/125925/index.html`
- **请求选项**：
  - `credentials: 'omit'`（不携带任何 Cookie 或会话）
  - `cache: 'no-store'`（禁用缓存，始终读取最新公告）
  - 超时：`AbortSignal.timeout(15_000)`（15 秒）
- **无需鉴权**。

## 两步抓取链路

1. **读取公告列表页**：`GET` 上述 `PBC_INDEX_URL`，解析 HTML 中匹配 `/125925/\d{8,}[^"']*/index\.html` 的链接，筛选链接文本包含 `汇率中间价公告` 且不包含 `历史数据` 的首条链接，用 `new URL(href, base).href` 拼出详情页 URL。
2. **读取公告详情页**：使用相同请求选项 `GET` 详情页 URL，提取正文 HTML 并转为纯文本。

## 解析规则与数据结构

### 输出结构 `PbcRates`

| 字段 | 类型 | 说明 |
|---|---|---|
| `date` | `string` | 公告日期，格式 `YYYY-MM-DD`（匹配 `(\d{4})年(\d{1,2})月(\d{1,2})日银行间外汇市场`） |
| `perCny` | `Record<string, number>` | 汇率映射表，统一折算为 **「1 单位外币折合人民币金额」** |
| `sourceUrl` | `string` | 命中的公告详情页 URL |

### 标价与换算规则

- **直接标价币种**（匹配 `{unit}{中文名}对人民币 {数值} 元`）：
  - 单位 `1`：`USD`、`EUR`、`HKD`、`GBP`、`AUD`、`NZD`、`SGD`、`CHF`、`CAD`（保留公告原精度）。
  - 单位 `100`：`JPY`（按 `100日元` 除以 `100` 折算为 `1` 日元兑人民币）。
- **间接标价币种**（匹配 `人民币1元对 {数值} {中文名}`，按 `Math.round((1 / value) * 1e6) / 1e6` 折算至 6 位小数）：
  - `MOP`、`MYR`、`RUB`、`ZAR`、`KRW`、`AED`、`SAR`、`HUF`、`PLN`、`DKK`、`SEK`、`NOK`、`TRY`、`MXN`、`THB`。
- **有效性校验**：解析结果必须同时包含 `USD` 与 `EUR`，否则视为格式无法识别并返回 `null`。
- **币种别名归一化**：提供 `normalizeCurrency(raw)`，将 EASY 费用行中的中文名或别名（如 `人民币`/`RMB`/`元`、`美金`、`日币`、`葡币` 等）统一映射为 ISO 三字码，空值默认 `CNY`。

## 失败处理

- 列表页 HTTP 非 2xx：抛出「人民银行汇率公告列表读取失败」。
- 未找到最新公告链接：抛出「人民银行汇率公告列表里没有找到最新公告」。
- 详情页 HTTP 非 2xx：抛出「人民银行汇率公告读取失败」。
- 正文无法解析或缺少 `USD`/`EUR`：抛出「人民银行汇率公告格式无法识别，请手工填写汇率」。

## 代码依据

- `patmail-extension/src/billing/pbc-rates.ts`：`PBC_INDEX_URL`、`latestAnnouncementUrl`、`parsePbcAnnouncement`、`fetchPbcRates`、`normalizeCurrency`。
