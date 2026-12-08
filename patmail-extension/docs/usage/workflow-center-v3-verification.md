# 工作流中心 V3.0 验收与性能报告

## 测量环境

基线为 GitHub main 的 `376ee6da`。两个版本均使用同一台 Windows 10.0.19045 主机、Intel Core i7-12700K、Playwright Chromium 159.0.8154.6、1440×900 视口和静态画质。目录规模含真实 13 项及用浏览器测试夹具生成的 50、100、200、500 项。测试夹具集中在一个分类，以测量大分类。

首次可见时间由 Playwright 从发起刷新到目录入口可见测得，含浏览器和测试驱动调度。分类和搜索从输入事件触发到两个动画帧完成，包含 Vue 提交和浏览器排帧。搜索每个规模取 20 次，分类在 500 项时连续往返 50 次，其余规模取 5 次。各点只有一次页面加载样本，13 项是首轮，后续规模受缓存预热影响。

| 工作流数量 | 首次可见 ms 基线 / V3 | 搜索 P95 ms 基线 / V3 | 分类 P95 ms V3 | 搜索 DOM 节点基线 / V3 | 长任务基线 / V3 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 13 | 2762.1 / 2653.3 | 28.9 / 29.4 | 29.3 | 311 / 389 | 0 / 0 |
| 50 | 282.8 / 218.8 | 38.6 / 28.6 | 36.8 | 874 / 623 | 1 / 1 |
| 100 | 272.6 / 218.3 | 54.3 / 28.9 | 30.0 | 1724 / 623 | 1 / 1 |
| 200 | 461.0 / 239.3 | 86.8 / 28.7 | 36.3 | 3424 / 623 | 5 / 1 |
| 500 | 788.7 / 236.9 | 183.6 / 44.4 | 35.2 | 8524 / 623 | 18 / 1 |

基线使用平面目录，因此仅测 V3 分类切换。长任务是运行到该规模结束时观察到的条目数，V3 还包含额外的分类切换操作。静态模式两版各规模的 Canvas 和 WebGL 初始化数均为 0。

500 项时，首次显示 DOM 节点从 8,753 降至 320。首次可见的 JS 堆采样约为 43.4 MB 和 74.1 MB，搜索结束采样约为 40.0 MB 和 23.8 MB。堆数值是测量时的瞬时值，受 GC 调度影响。浏览器测试没有测量持久保留堆或扩展进程的完整内存。未分页时合成 500 项的搜索端到端 P95 为 1,332ms，根据该数据将卡片渲染限制为每组每页 12 项。搜索索引和排序继续覆盖目录中的全部结果。

## 复现命令

在扩展目录下运行。CI 空快照要显式设置 `SME_SNAPSHOT_STUB=1`。比较基线时令 `PATMAIL_BASELINE_DIST` 指向由 `376ee6da` 单独构建的扩展目录。

```text
pnpm test
pnpm typecheck
pnpm lint
pnpm architecture:check
pnpm format:check
pnpm docs:check
pnpm scan:secrets
pnpm licenses:check
pnpm audit:deps
pnpm build:ci
pnpm verify:manifest
pnpm verify:dist
node scripts/ci/run-e2e.mjs workflow-center-v3
node scripts/ci/run-e2e.mjs workflow-ocean
node scripts/ci/run-e2e.mjs workflow-scroll
node scripts/ci/run-e2e.mjs billing
node scripts/ci/run-e2e.mjs jihua-upload
node tests/e2e/workflow-center-performance.e2e.mjs
```

工作台与账号对比截图、性能原始数据保存在 `test-results/reports/workflow-center-v3/`。画质与资源稳定性结果保存在 `test-results/reports/workflow-ocean-v3/`。账号、客户及上传均为隔离浏览器夹具。

## 验收范围

- 真实扩展环境覆盖官文转文分类、跨标签页同时修改、收藏与置顶刷新恢复、排序、取消编辑、隐藏找回、岗位模板预览与账号隔离。
- 目录升级夹具验证旧版自定义工作流、步骤及页签位置记忆。真实客户业务未用于验收。
- 海洋场景回归覆盖静态、节能、平衡、电影、减少动态效果、WebGL 上下文丢失、重试和图标 SVG 降级。
- 视口覆盖 2560×1440、1920×1080、1440×900、1366×768、1280×720、1024×768。
- 生产客户名单快照缺失时，发布打包校验按原门禁拒绝空快照。CI 构建用空快照可验证代码、Manifest 和其余产物。

