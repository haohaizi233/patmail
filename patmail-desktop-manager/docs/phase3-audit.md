# Phase 3 资产审计与复用矩阵

审计基线：仓库 `haohaizi233/patmail`，HEAD `178666ae`（工作区干净）。范围覆盖 `patmail-desktop-manager/`、根 `.github/workflows/`、`patmail-extension/` 的扩展构建与 `manifest.json` 生成逻辑、扩展侧 `WorkflowWal`/恢复账本。

## 1. 资产复用矩阵

| 现有模块 | 当前职责 | 已实现能力 | 存在缺陷 | 本轮复用方式 | 需要新增能力 |
|---|---|---|---|---|---|
| `infrastructure/browser.py` | 命名管道 IPC（服务端/客户端）+ `DesktopBrowserCoordinator` | 当前用户 SID DACL 的 Named Pipe、64KiB 帧上限、指令白名单、会话协调门 | 与「浏览器发现」无关（命名误导）；协调器只认 v1 状态 | 保留为 IPC 传输层 | 浏览器发现/自动化另建模块，不动本文件 |
| `infrastructure/native_sessions.py` | 扩展↔桌面 OTA 会话、命令队列/回执 | v2 hello/nonce、TTL、poll/ack 绑定会话与事务、单命令串行 | `ack_command` 只接受 `status:"rejected"`（fail-closed 占位）；`healthy()` 恒 False | 扩展为生产准入回执通道 | 接受经验证的 `prepared` 回执、健康证据字段 |
| `native_host/main.py` + `register.py` | Native Host 转发与 HKCU 注册 | 长度前缀帧、origin 注入 extensionId、协议版本/requestId 校验、allowed_origins 锁定 | host 路径随安装位置变化需重注册；无卸载工具 | 原样复用 | 卸载/重注册、路径校验、EXE 打包时的 manifest 生成 |
| `extension_bridge/native-bridge.js` | 扩展侧桥（hello/心跳/轮询命令） | 会话、轮询、拒绝回执 | **生产准入未接入**：所有命令一律 `rejected: global_business_admission_unavailable` | 作为接入点 | 真实全局静默（Quiescence）审计与 `prepared` 回执、reload 执行 |
| `application/transaction.py` | 更新事务引擎 | staging/同卷切换/备份/回滚/崩溃恢复/`FileLock`/保留 N 版 | 只覆盖 OTA 更新，无首次安装阶段 | **核心复用**，扩状态不复制 | 安装生命周期状态机接入同一引擎与持久化 |
| `infrastructure/security.py` | 签名清单、安全解压、摘要 | Ed25519 规范化清单校验、ZIP Slip/压缩炸弹/重解析点防护、树摘要、权限差异审查 | 无扩展 ID 派生校验 | 原样复用 | manifest `key`/路径派生 ID 校验 |
| `infrastructure/releases.py` / `downloads.py` | 发布发现、下载 | ETag、双产品区分（跳过 desktop-*）、限流处理、可取消下载、摘要校验 | — | 原样复用 | — |
| `infrastructure/persistence.py` | SQLite 事务日志 | 事务/事件/健康记录/历史/设置 | 终态集合不含新增 `COMPLETED*` 状态 | 复用并扩展 | 新状态终态判定、安装事务记录 |
| `infrastructure/credentials.py` | Windows 凭据读取 GitHub Token | CredRead 白名单读取 | 仅 GitHub 场景 | 原样复用 | — |
| `bootstrap/backend.py` | 动作编排、设置、绑定、状态 | 设置校验、绑定校验、下载/安装/回滚编排 | `installReady` 硬编码 `False`；v1 `businessReady` 恒 False | 复用编排骨架 | 注入生产准入适配器、安装动作 |
| `presentation/`（QML + ViewModel） | 桌面 UI | 双工作线程、页面状态、进度节流、时间线、托盘 | 无安装引导；扩展页无生命周期操作 | 逐页增量改造 | 安装引导、动态扩展管理、错误分类展示 |
| `installer/patmail.iss` + `scripts/build_windows.ps1` | EXE/安装包 | PyInstaller onedir + onefile host、打包冒烟、Inno 安装/卸载、哈希比对 | 未做 Authenticode 签名（无证书）；中文路径未实测 | 原样复用 | 签名流程文档、路径兼容性验收 |
| 根 `.github/workflows/desktop-*.yml` | CI/构建/发布 | Python 质量门、pytest、Windows 构建+安装器冒烟、tag 发布 | 内部 `.github/` 不生效（已正确放根目录） | 复用 | 真实 GUI 验收仍需专用交互式环境 |
| `tests/`（52 个用例） | 单元/集成测试 | OTA 事务、桥协议、会话、下载、发布、签名 | 无浏览器发现/自动化/安装闭环测试 | 保留全部用例 | 新模块测试 + T01–T25 矩阵映射 |

**实现性质判定**：`transaction.py`、`security.py`、`downloads.py`、`releases.py`、`persistence.py`、`native_host/` 为真实实现（有测试覆盖，非 Mock）；`PollingBrowserCoordinator.prepare/reload/healthy` 与扩展桥 `ack_command` 是**有意 fail-closed 的占位**（生产准入未接线）；`DisconnectedBrowser` 是测试/离线替身；README/bridge.md 中的「业务准入验收」属**仅文档描述**，本轮才实现。

## 2. 十二项重点分析

1. **桌面中心与扩展的关系**：扩展 MV3 Service Worker → Native Host（stdio）→ Named Pipe（`\\.\pipe\PatMailDesktopManager-v1`，仅当前用户 SID）→ 桌面进程。信封含 `protocolVersion/requestId/messageType/command/timestamp/payload`。
2. **扩展构建产物**：`vite build` 产 `dist/`（`copyManifestPlugin` 同步 `manifest.json`、`使用说明.txt`、licenses），另有 `dist-chrome108` 兼容档。
3. **扩展 ID 生成**：`manifest.json` **无 `key` 字段** → 解压安装 ID 由绝对路径派生（Chromium `id_util::GenerateId`）。路径变化即 ID 变化。本轮以「固定安装根目录 + 同路径切换」保证稳定，同时实现 manifest `key` 派生校验，待组织仪式签发身份 key 后自动无缝切换（禁止仓库存私钥/虚构生产公钥）。
4. **Release 元数据协议**：`update-manifest.json`（schema 1，`patmail-extension`，SemVer+扩展数字版本一致性、通道/预发布一致性、包名绑定、灰度、迁移要求）+ `update-manifest.sig`（Ed25519 对规范化 JSON）。
5. **信任链**：`trusted_keys.json`（组织下发，随安装配置）→ Ed25519 验签 → 包 SHA-256/大小 → 安全解压 → 树摘要。仓库不含生产公钥（设计如此），缺正式签名材料时必须阻断发布而非降级校验。
6. **更新事务阶段**：`STAGING→WAITING_FOR_IDLE→BACKING_UP→INSTALLING→RELOADING→HEALTH_CHECKING→COMMITTED`，失败 `ROLLING_BACK→ROLLED_BACK/RECOVERY_REQUIRED`；SQLite 落盘 + 同卷 rename + 切换前后摘要校验 + `FileLock(timeout=0)` 防并发 + 保留 3 份备份 + 启动恢复 `recover()`。
7. **Native Messaging 注册**：`native_host/register.py` 写 HKCU `...\NativeMessagingHosts\com.patmail.desktop_manager` 指向 host manifest，`allowed_origins` 固定到单个扩展 ID。
8. **握手与心跳**：v2 `hello` 签发 `sessionNonce`，`heartbeat/status` 刷新 150s TTL；`poll_commands/ack_command` 反向命令通道（命令绑定 `commandId+transactionId`，过期作废）；v1 兼容路径 `businessReady:false`。
9. **业务准入为何缺失**：有意设计的 fail-closed。准入语义是「扩展证明全局业务静默（所有写入器：WorkflowWal 写入、下载、自动化作业）后才允许重载/切换」。公开构建未实现全局静默审计，因此桥只回 `rejected: global_business_admission_unavailable`，协调器 `prepare()` 无条件拒绝、`healthy()` 恒 False。**本轮以扩展侧真实静默审计 + 会话绑定的 `prepared` 回执接线，测试替身与生产适配器严格分离。**
10. **真实安装/回滚为何被拒**：`install_update`/`rollback` 均先经 `browser.prepare()`，准入不可用即拒绝；`installReady` 恒 False 屏蔽 UI。属安全边界而非缺陷，解除条件即第 9 项。
11. **GUI 状态/线程模型**：`DesktopViewModel` + 两个 `QThread` Worker（读/写分离），动作级并发防护，下载进度 75ms 节流，页面状态按动作归档，单实例 QLockFile + 本地激活。长耗时操作不在 UI 线程。
12. **EXE 构建可用性**：`build_windows.ps1`（PyInstaller onedir 窗口版 + onefile Native Host + `--smoke-test` 打包冒烟）→ `patmail.iss`（用户级安装、快捷方式、卸载、安装日志）→ `test_installer.ps1`（静默安装 + 哈希比对 + 启动计时）。根 `desktop-build-windows.yml` 已接线。**未验证**：中文路径/空格路径、无 Python 干净机、SmartScreen（无 Authenticode 证书，见交付报告）。

## 3. 本轮新增（Phase 3A 起）

- `domain/requirements.py`：浏览器最低版本等产品要求的唯一来源。
- `domain/errors.py`：统一错误分类（内部码 / 员工提示 / 技术诊断 / 可重试 / 可自愈 / 下一步）。
- `infrastructure/chrome_env.py`：Browser Discovery（注册表、App Paths、标准目录、进程、策略、版本、架构）。
- `infrastructure/chrome_profiles.py`：Profile 识别（仅读 Local State 的展示元数据，不碰密码/Cookie/历史）。
- `infrastructure/extension_identity.py`：扩展 ID 路径派生与 `key` 派生、身份校验。
- `infrastructure/browser_automation/`：能力接口、结构化结果、集中选择器、pywinauto UIA 实现、诊断。
- `application/install_flow.py`：安装生命周期状态机（与 OTA 同一事务/持久化体系）。
- `application/admission.py` + 扩展侧准入：全局业务静默证明与 `prepared` 回执。

测试基线：`pytest` 52 passed（2026-12-18）。真实 Chrome UIA 控件验证见 `docs/verification.md` 与 `scripts/probe_chrome_uia.py` 输出。
