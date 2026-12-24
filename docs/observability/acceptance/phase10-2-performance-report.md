# Phase 10.2 真实生产性能报告

数据来源：`artifacts/observability/benchmark-results.json`（由 `phase10-2-production-benchmark.test.ts` 直接调用生产实现生成）。

- **环境**：Node `v26.13.0` / `win32 x64` / 20 CPUs
- **`DefaultCollectionGate.evaluate()`（200 个工作流覆盖策略，预热 500，样本 9,500）**：
  - P50: `0.0002 ms` / P95: `0.0003 ms` / P99: `0.0004 ms`（checksum=`10000`）
- **`compileDiscoverySnapshot()` 冷编译**：
  - 21 workflows: `0.214 ms`
  - 67 workflows: `0.058 ms`
  - 117 workflows: `0.066 ms`
  - 217 workflows: `0.113 ms`
- **`getMeasurementProfile('document-recognition').normalize()`（样本 4,500）**：
  - P50: `0.0001 ms` / P95: `0.0002 ms` / P99: `0.0003 ms`
- **`computeStableJitterMinutes()`（500 台终端，90m 午休窗口）**：
  - 10 分钟桶分布：`63, 58, 54, 58, 40, 41, 53, 59, 74`（最大单桶 `74` 台）
