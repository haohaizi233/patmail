# 现有 3D 渲染基础设施复用矩阵（Phase 14.0 审计）

盘点对象：`patmail-extension/src/app/components/workflow-ocean/` 与 `patmail-extension/public/assets/workflow-ocean/`。

| 模块 | 复用结论 | 依据与当前职责 | Phase 14.2 改动面 |
| --- | --- | --- | --- |
| `rendering/engine.ts` | **需适配** | 完整管理 `WebGLRenderer` 创建/销毁、天空面片、主场景、雾效、全局 `activeRendererCount` 计数与测试钩子。 | 新增可选图谱图层挂载口与节点拾取接口；保持现有默认构造参数与销毁清理路径不变。 |
| `rendering/knowledge-planet.ts` | **需适配** | 创建核心知识星球（`createKnowledgePlanet(resources)`）。 | 接受只读焦点状态（`held` / `locked`）驱动发光强度，不直接依赖扫描器或图谱存储。 |
| `rendering/particles.ts` | **需适配** | 粒子系统（`createOceanParticles`）。 | 可复用粒子缓冲机制实现「光沿可信边流动」，需限制并发高亮边数并随质量分级降级。 |
| `rendering/camera.ts` | **可直接复用** | `OceanCameraRig` 管理透视相机、阻尼与视差偏移。 | 无需改写核心数学；仅在锁定节点探索模式下增加可选目标聚焦偏移。 |
| `rendering/adaptive-quality.ts` | **可直接复用** | 根据帧耗时在 `cinema` / `balanced` / `eco` 间自适应降级。 | 直接沿用；无测量数据前不承诺具体帧率。 |
| `rendering/render-scheduler.ts` | **可直接复用** | 维护质量档位配置 `QUALITY_PROFILES` 与按需失效渲染（`invalidate`）。 | 悬停/按住焦点变化时调用 `invalidate('scene')` 即可。 |
| `rendering/resource-manager.ts` | **可直接复用** | 集中追踪并释放 Geometry/Material/Texture 资源（`dispose()`）。 | 新增边光束与标签纹理必须全部经 `resources.track()` 托管。 |
| `rendering/renderer-state.ts` | **可直接复用** | 显式状态机（`uninitialized` / `initializing` / `ready` / `paused` / `context-lost` / `recovering` / `fallback` / `disposed`）。 | 无需改动。 |
| `composables/useOceanLifecycle.ts` | **可直接复用** | 统一处理路由切换、文档可见性、视口可见性与 `prefers-reduced-motion`。 | 无需改动。 |
| `composables/useOceanQuality.ts` | **可直接复用** | 持久化画质偏好并处理 WebGL 不可用回退与重试。 | 无需改动。 |
| `composables/useOceanRenderer.ts` | **需适配** | 管理引擎异步创建代次守卫、`ResizeObserver` 与上下文丢失恢复。 | 仅需向新图层透传只读 `WorkflowFocusResult` / `locked` 快照。 |
| `composables/useOceanCamera.ts` | **需适配** | 绑定指针事件驱动视差相机。 | 需区分卡片按住/拖拽与画布拾取，防止拖拽工作流卡片时误触发相机/节点锁定。 |
| `WorkflowOceanScene.vue` / `Canvas.vue` | **应隔离** | 承载工作台背景海洋视图与英雄区统计卡片。 | 保持原工作台交互与卡片布局不受图谱探索视图干扰（见 ADR-001）。 |
| `public/assets/workflow-ocean/*.webp` | **可直接复用** | 11 张预渲染工作流晶体图标与 `manifest.json`。 | 可作为知识海洋节点贴图，未覆盖的新工作流沿用 `custom-crystal.webp`。 |
