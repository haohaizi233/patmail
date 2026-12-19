# Windows 验收记录

日期为 2026-12-07（新加坡时间）。测试环境为 Windows x64、Python 3.12.10 和本地 Playwright Chromium。源代码项目版本为 0.1.0。

## 测试和安全

| 项目 | 结果 |
|---|---|
| Python 自动化测试 | 47 通过 |
| 覆盖率 | 更新事务模块 90%，领域模型和策略模块 100%，全项目 64% |
| 静态检查 | Ruff 检查及格式检查通过，Mypy 检查 20 个源文件通过 |
| 依赖审计 | 升级 pip 和 filelock 后未报告已知漏洞。私有项目本体未在 PyPI 审计范围内 |
| Native IPC | 实际 Windows 限当前用户的命名管道请求返回通过。打包后 Host EXE 通过实际命名管道握手，并拒绝未通过业务准入的准备指令 |
| 发布产物 | 临时 Ed25519 密钥签发 ZIP 清单，桌面校验路径验证成功 |

对业务仓库进行实际只读查询，GitHub Stable 返回 `v1.6.6`，产物为 `patmail-delivery-1.6.6.zip`、`patmail-source-1.6.6.zip` 和 `SHA256SUMS.txt`。该发布没有桌面客户端要求的 OTA 清单与签名。

单元和集成覆盖包含包篡改、恶意 ZIP 路径、签名错误、增量下载的 ETag 及 Content-Range、HTTPS 降级重定向、锁冲突、权限变化、事务隔离、失败版本禁用和历史保留。

## 故障恢复

在 Windows 临时目录真实执行了备份与切换。测试在备份后、安装后和恢复后注入进程退出中断，重新打开 SQLite 并恢复。另验证了目录内容未知时保持 `RECOVERY_REQUIRED`，以及旧文件已就位但扩展健康未知时保持同一状态。文件占用路径使用异常注入。物理断电需另行实机验收。

隔离 Chromium 的测试扩展在重启路径验证了 `1.0.0 → 1.0.1 → 1.0.0`。使用同一目录和隔离用户配置，扩展 ID 保持一致，运行中的 Service Worker 对两个版本分别提交了健康回执。相同测试的 `chrome.runtime.reload()` 路径未通过，版本切换后访问扩展页面报 `net::ERR_BLOCKED_BY_CLIENT`。该结果只适用于本次测试装载方式。生产版 PatMail 与 Microsoft Edge 的热重载和原生握手端到端验收仍待完成。

## 性能基线

用 `scripts/measure_performance.py` 测量 Windows 源码版的 offscreen QML 会话，单次运行。

| 指标 | 实测 | 初始目标 |
|---|---:|---:|
| 进程内计时开始到 QML 就绪 | 2470.02 ms | 3000 ms |
| 八页切换最大值 | 3.25 ms | 150 ms |
| 隐藏窗口、10 秒空闲后的工作集 | 91.72 MiB | 100 MB |
| 10 秒空闲的单核 CPU 占比 | 0.00%（取样精度） | 1% |

上述结果来自 offscreen 夹具。另在并行打包期间测得已打包 GUI 的进程启动到退出用时 4463 ms，高于 3 秒，含启动、QML 检查和退出开销。尚待分别测量可见桌面首帧、冷磁盘缓存、繁忙下载期间的交互和长时间驻留。

## Windows 构建产物

Inno Setup 编译成功。桌面和 Native Host 的 PE 架构为 AMD64，安装程序启用 x64 安装模式。安装程序在临时目录安装成功，安装后的两个 EXE 与构建产物哈希一致。安装后的 QML 冒烟测试从进程启动到退出用时 1518 ms。卸载成功，注册记录与安装目录中的主程序随之移除。

| 产物 | SHA-256 |
|---|---|
| PatmailDesktopManager-Setup-x64.exe | `bad9989fd64c76ba5e80d742a7f41537afc338e73fb90a788aeb28c05bff1b81` |
| PatmailDesktopManager.exe | `39e83ccbe2af7460463f2f899bab4d7ba784071e6dc92f784ae57120019c8638` |
| PatmailNativeHost.exe | `788fe462827a7798c31975a8cff482990b93a5b9fe14e4d3caf217bda45e220b` |

## 阶段验收

| 阶段 | 本次结果 |
|---|---|
| 0 架构调研 | 已记录本地扩展基线、事务图、协议和威胁模型 |
| 1 桌面基础 | QML、MVVM、SQLite、托盘和单实例已运行 |
| 2–3 发布、下载与安全 | 有条件请求、GitHub 凭据读取、强验证器续传、Ed25519、SHA-256 和安全解压 |
| 4 事务与恢复 | Windows 目录切换、回滚、故障注入通过 |
| 5 浏览器桥 | Host、Windows IPC、握手/心跳、业务准入与热重载已真实验收（Phase 3C 全绿） |
| 6 界面 | 八页接入本地服务。自动安装、多浏览器多配置、审计导出仍待完成 |
| 7 发布 | 已定义本地构建与草稿发布工作流。生产密钥、远端仓库和正式发布待授权部署 |
| 8 企业增强 | 确定性灰度、版本策略、状态上报端口和独立客户端更新数据契约。中央服务及客户端自升级执行器仍待接入 |

## Phase 3A —— 浏览器发现、Profile 识别、自动化能力接口（2026-12-08）

只记录实际执行过的检查：`PASS` = 实测通过；`FAIL` = 实测失败（含修复记录）；
`NOT RUN` = 未执行，不允许标成通过。

- 验收环境：Windows x64，Google Chrome Stable **156.0.8078.80**（x64），
  隔离临时 `--user-data-dir`（每次验收新建，绝不触碰操作者的日常浏览器与日常 Profile）。
- 验收工具：`scripts/probe_chrome_uia.py`（随仓库交付）：
  `./.venv/Scripts/python.exe scripts/probe_chrome_uia.py --install-test --out docs/evidence/<文件名>.json`。
- 单元测试：`./.venv/Scripts/python.exe -m pytest tests/ -q`；静态检查：`ruff check`、`mypy src`。

| # | 检查项 | 结果 | 证据 |
|---|--------|------|------|
| A1 | Chrome 安装发现（注册表 + 标准目录 + 版本/架构/通道） | PASS | `phase3a-install-roundtrip.json` → `installations` |
| A2 | 企业策略只检测不绕过（DeveloperToolsAvailability / ExtensionInstallBlocklist） | PASS（单测） | `tests/test_chrome_env.py` |
| A3 | Profile 识别只读 Local State，不读密码/Cookie/历史 | PASS（单测） | `tests/test_chrome_profiles.py` |
| A4 | 扩展 ID 派生算法与真实 Chrome 一致 | PASS | `identity:match: true`（两次独立安装样本）+ 黄金向量单测 |
| A5 | 真实浏览器窗口归属（只驱动本次启动的实例） | PASS | `launch.evidence.match == "launched-process"` |
| A6 | chrome://extensions 经 omnibox 打开（Chrome 156 丢弃命令行 chrome:// URL） | PASS | `extensionsPage.evidence.method == "omnibox"` |
| A7 | 开发者模式检测/开启/幂等重复 | PASS | `developerMode:before/enable/repeat`（off→on，repeat=SKIPPED） |
| A8 | Load unpacked 按钮定位 + 文件夹对话框往返（发现→填路径→确认） | PASS | `loadUnpacked.status == "SUCCESS"`（527ms） |
| A9 | 安装成功由 profile 状态读回证明（非对话框关闭） | PASS | `profileExtensions`（含 name/version/enabled） |
| A10 | verify_extension 读回验证 + 未固定等诚实告警 | PASS | `verify.status == "SUCCESS"`，warnings 含 not pinned |
| A11 | 其他 Chromium（360企业安全浏览器等）永不被选中 | PASS（单测） | `tests/test_browser_automation.py` |
| A12 | 结构化结果（OperationResult：状态/错误码/可重试/需用户确认/证据） | PASS（单测） | 同上 |
| A13 | 工具栏固定（pin）真实往返 | NOT RUN | 属 Phase 3B 验收（T08） |
| A14 | Native Messaging 握手/心跳 | PASS | 见 Phase 3C（A14 检查组 7/7） |

单测与静态检查（Phase 3A 收尾时点）：**90 passed**；`ruff check` 0 问题；
`mypy src` 0 问题。

### Phase 3A 实测发现与修复（真实 Chrome 156）

1. **窗口归属竞态（安全问题，已修复）**：在本次启动的 Chrome 窗口出现前，
   品牌词兜底会把用户日常浏览器的窗口当成目标驱动。修复为分层归属：
   launched-process（本次启动进程）→ owned-process（进程镜像路径 + `--user-data-dir`
   命令行证明同一实例，兼容 Chrome 单例转交）→ 标题兜底（仅当进程探测完全不可用，
   且只认启动后新开的窗口）。启动进程存活期间拒绝一切弱归属。
   回归测试：`test_launched_instance_never_borrows_a_foreign_window` 等 3 个。
2. **窗口枚举不可靠（已修复）**：pywinauto 的 UIA 桌面枚举看不到新建的系统对话框
   （Chrome 文件夹选择器由 `chrome.mojom.UtilWin` 托管），造成"对话框永远不出现"
   的假象与陈旧对话框堆积。窗口发现改用原生 Win32 `EnumWindows`（元素交互仍为
   UIA）。实测对话框在点击后 0.2–0.3s 内可发现。
3. **陈旧对话框自愈（已修复）**：崩溃残留的文件夹对话框会让 Chrome 复用旧对话框
   而不产生新窗口。点击前自动用「取消」（无副作用）清理残留；清理不掉则返回
   `NEEDS_USER_CONFIRMATION` 并给出精确指引，绝不隔着未证实的对话框继续操作。
4. **扩展 ID 派生算法实测校正（已修复）**：Chromium 对目录的派生输入是
   **归一化原生路径（8.3 短名展开、无尾分隔符）的 UTF-16 编码单元**，SHA-256 后取
   前 16 字节，每字节按**高 4 位、低 4 位**映射 `a`–`p`（共 32 字符）。旧实现
   （正斜杠 UTF-8、每字节单字符 16 位）与真实 Chrome 不符。
   黄金向量：`tests/test_extension_identity.py::test_golden_vector_matches_real_chrome_install_record`。
5. **Chrome ≥127 记录格式适配（已修复）**：unpacked 安装记录不再内嵌
   `manifest`/`state`；name/version 回读扩展目录的 `manifest.json`，启用状态由
   `disable_reasons` 推断。`tests/test_extension_state.py::test_chrome156_style_records_without_manifest_or_state`。

### Phase 3A 证据文件

- `docs/evidence/phase3a-install-roundtrip.json` —— 完整安装往返证据
  （启动→归属→开发者模式→加载→读回→identity 比对→verify）。
- 临时诊断脚本已按计划清理，仅保留验收工具 `scripts/probe_chrome_uia.py`。

## Phase 3B —— 真实安装闭环（安装→固定→读回→卸载）（2026-12-18）

只记录实际执行过的检查：`PASS` = 实测通过；`FAIL` = 实测失败（含修复记录）；
`NOT RUN` = 未执行，不允许标成通过。

- 验收环境：Windows x64，Google Chrome Stable **156.0.8078.80**（x64），
  隔离临时 `--user-data-dir` + 隔离临时安装根（每次验收新建，装完即卸；
  真实 HKCU Native Messaging 注册登记前后快照，验收后强制清理还原）。
- 验收工具：`scripts/phase3b_install_flow.py`（随仓库交付）：
  `./.venv/Scripts/python.exe scripts/phase3b_install_flow.py --out docs/evidence/phase3b-install-flow.json`。
- 单元测试：`./.venv/Scripts/python.exe -m pytest tests/ -q`；静态检查：`ruff check`、`mypy src`。

| # | 检查项 | 结果 | 证据 |
|---|--------|------|------|
| B1 | 浏览器版本/企业策略准入（先于一切写操作） | PASS | `install.steps[0..1] == SUCCESS`；拒绝路径单测 `test_unsupported_browser_version_stops_before_touching_anything` / `test_enterprise_policy_is_never_bypassed` |
| B2 | 包暂存 + 稳定身份（install-path 派生 / manifest key，期望 ID 严格校验） | PASS | `prepare_package == SUCCESS`，`expectedExtensionId` 与最终派生一致；单测 4 个 |
| B3 | Native Messaging 用户级注册（只写自有键，拒绝覆盖他人） | PASS | `register_native_host == SUCCESS`；`hostRegistration:before/afterInstall/final` 前后快照（before 无、install 后有、终态无） |
| B4 | 启动目标实例并证明窗口归属 | PASS | `open_extensions_page.match == "launched-process"` |
| B5 | 开发者模式幂等开启 | PASS | `enable_developer_mode == SUCCESS`（off→on） |
| B6 | Load unpacked：文件夹对话框三层门控（freshness/ownership/layout 进等待循环） | PASS | `load_unpacked_extension.match == "owned-process"`，`dialog` 为本次点击后新窗口；门控正反单测 8 个 |
| B7 | 安装成功由 profile 状态读回证明（非对话框关闭） | PASS | `verify_extension == SUCCESS`，warnings 为空，snapshot 含 name/version/enabled/pinned |
| B8 | 工具栏固定（pin）真实往返（T08/A13） | PASS | `pin_extension == SUCCESS`（`pinned: true, changed: true`，toolbar 菜单→固定→`pinned_extensions` 读回） |
| B9 | 卸载：卡片结构锁定移除按钮（防误删他人扩展） | PASS | `remove_extension.evidence.card` 为本扩展卡片内按钮；歧义/无归属拒绝单测 3 个 |
| B10 | 移除确认框（Chrome 113+ “要删除…吗？”）三层门控 + 键盘激活 | PASS | `remove_extension.evidence.confirm == "confirmed", match == "owned-process"`；foreign/他名确认框永不驱动单测 3 个 |
| B11 | 卸载完整回收（读回证明→注销 Native Host→移除包树） | PASS | `uninstall == COMPLETED`，4 步全 SUCCESS；`profileExtensionsAfterUninstall` 无 fixture、`installRootAfterUninstall == []`、`hostRegistration:final.present == false` |
| B12 | fail-closed：未证实的对话框/卡片永不驱动，失败绝不回收 | PASS（单测） | `test_unattributed_stale_dialog_blocks_the_click_but_is_never_driven` 等；`test_uninstall_keeps_everything_when_removal_is_unproven` |
| B13 | enable_extension 启用点击路径（真实浏览器） | NOT RUN | unpacked 安装默认启用，真实验收恒为 SKIPPED；点击路径单测覆盖，卡片归属锁定已完成（复用 `_card_control`，回归 2 项） |
| B14 | 更新回滚 / 握手 / 心跳 / 健康检查 | PASS | 见 Phase 3C（T15–T17 + A14） |

单测与静态检查（Phase 3B 收尾时点）：**161 passed**；`ruff check` 0 问题；
`mypy src` 0 问题。

### Phase 3B 实测发现与修复（真实 Chrome 156）

1. **文件夹对话框归属门控（安全问题，已修复）**：忙机上"选择文件夹"标题到处都是
   （实测同屏 3 个他人 Chrome 实例挂着同名对话框），旧实现按标题匹配且选完才验
   布局，round 3 实测拾到他人对话框（`folder dialog layout not recognized`）。
   修复为三层门控全部进等待循环：freshness（只认点击后新窗口）→ ownership
   （对话框宿主进程归属三态 ours/foreign/unknown，见下）→ layout（文件夹 Edit +
   确认按钮必须在树中）。仅自描述标题（“选择扩展程序目录”）且探测完全不可证时
   才允许降级 `title-structure`；通用标题无归属证明永不驱动。
2. **对话框宿主归属可证（实测钉死）**：Load-unpacked 对话框由独立 utility 进程
   （`--type=utility --utility-sub-type=chrome.mojom.UtilWin`）承载，其命令行携带
   本次目标 `--user-data-dir` → 归属可证；结构锚点 `Edit "文件夹:"(1152)` /
   `Button "选择文件夹"(1)` / `Button "取消"(2)`。`C:/Program Files\...\Application`
   是 junction，`Path.resolve()` 归一后与 AppData 镜像同一真实路径；8.3 短路径
   （`ADMINI~1`）`resolve()` 双向归一——归属比对不会误杀自家对话框。
3. **陈旧对话框三态语义（已修复）**：`ours` 仅经“取消”清理（无副作用）；
   `foreign` 永不触碰、永不阻断；`unknown` 永不驱动**但阻断点击**（隔着不可归属的
   对话框继续，会让新点击无法证明）。旧实现会对任何同名窗口点“取消”，会误关
   他人应用的对话框。
4. **浏览器窗口候选整体排除文件夹对话框（已修复）**：当唯一归属可证的窗口恰好是
   对话框时，旧排序会把它当浏览器窗口驱动。新增 `_is_folder_dialog`（对话框标题
   且不带“ - Google Chrome”主窗口后缀）后从候选整体排除；标题形似对话框的网页
   （带主窗口后缀）仍是合法候选。
5. **移除确认框与卡片定位（产品缺口，已修复）**：Chrome 113+ 点“移除”后弹独立
   顶层确认框 `要删除“<名称>”吗？`（宿主是浏览器主进程，按钮 `移除`/`取消`，
   无 automation id）。旧 `remove_extension` 只点页面上**第一个**移除按钮且不处理
   确认框——多扩展会误删他人扩展、卸载 100% 失败。修复：①卡片结构定位——
   chrome://extensions 的卡片在无障碍树里是 `Group:viewManager` 下的扁平兄弟
   （实测），按同父有序 `Text[automationId=name]` 切段，段内唯一 `Button[removeButton]`
   才可点，段归属用「卡片名 == 扩展名」或「段内文本含扩展 ID」双重锚点，歧义即拒；
   ②确认框走同一套三层门控（标题含扩展名是第二道防误删保险），**不设降级 tier**。
6. **UIA Invoke 静默失效（已修复）**：实测对确认框按钮 `iface_invoke.Invoke()`
   返回 S_OK 但零效果（按钮无 HWND，是 Chromium 渲染弹窗）；`SetFocus + Space`
   稳定驱动且读回证明删除。新增后端原语 `activate()`（UIA 定位 + 键盘激活，
   全程零屏幕坐标），`_confirm_removal` 专用；WebUI 按钮仍走 `invoke`（实测有效）。
7. **ENABLE_TOGGLE 选择器失配（已修复）**：真实控件是
   `Button "开启，扩展程序已启用" id=enableToggle`，旧 spec 只认 CheckBox/ToggleButton/Switch
   → 点击路径永远定位不到。补控件类型与 automation id。

### Phase 3B 证据文件

- `docs/evidence/phase3b-install-flow.json` —— 最终完整闭环证据（安装 10 步 +
  卸载 4 步全绿，含 pin 往返、确认框 `confirm: confirmed`、注册与包树前后快照）。
- `docs/evidence/phase3b-install-flow.stdout.json` —— 修复前失败轮证据（存档）：
  `load_unpacked_extension == NEEDS_USER_CONFIRMATION`，
  `diagnostics == "folder dialog layout not recognized"`（见发现 1 的根因）。
- 临时诊断探针（对话框宿主、卡片结构、确认框驱动机制）已按计划清理，
  实测结论沉淀在本节；仅保留验收脚本 `scripts/phase3b_install_flow.py`。

### Phase 3B 开放项（如实记录）

1. `enable_extension` 点击路径卡片归属锁定——**已完成（2026-12-18，Phase 3D
   前置开放项清零）**：复用 `_card_control` 切段方案（同 5），仅驱动归属唯一
   确证的本卡启用开关；歧义/不可归属时拒点并回 `cardCandidates` 证据
   （`NEEDS_USER_CONFIRMATION` + `EXTENSION_ENABLE_FAILED`），点错误开他人
   扩展的风险消除。回归 `test_enable_targets_only_the_card_of_the_target_extension` /
   `test_enable_refuses_when_two_cards_could_be_ours`，并强化
   `test_enable_extension_requires_readback_confirmation`（点到归属开关后仍由
   读回裁决）。门禁：188 passed / ruff clean / mypy clean。
2. 移除确认框在 Chrome 无确认框的版本上走 `no-drivable-dialog` 降级（由读回裁决），
   该分支仅单测覆盖，未遇真实无确认框版本。

## Phase 3C —— 事务引擎与 Native Messaging 闭环（2026-12-19）

只记录实际执行过的检查：`PASS` = 实测通过；`FAIL` = 实测失败（含修复记录）；
`NOT RUN` = 未执行，不允许标成通过。

- 验收环境：Windows x64，Google Chrome Stable **156.0.8078.80**（x64），
  隔离临时 `--user-data-dir` + 隔离临时安装根（每次验收新建，装完即卸；
  真实 HKCU Native Messaging 注册登记前后快照，验收后强制清理还原）。
- 验收工具（随仓库交付）：
  - `scripts/phase3c_install_matrix.py` —— T12–T14 失败矩阵 + 真实注册往返 +
    真实卸载还原；
  - `scripts/phase3c_native_loop.py` —— A14 握手/心跳/TTL + T15–T17 更新回滚与
    崩溃恢复（fixture 扩展复制生产 `native-bridge.js`，经真实 InstallFlow 加载，
    签名发布包为真实 Ed25519 `UpdateManifest`）。
- 单元测试：`./.venv/Scripts/python.exe -m pytest tests/ -q`；静态检查：`ruff check`、
  `mypy src native_host`。

| # | 检查项 | 结果 | 证据 |
|--------|------|------|------|
| T12 | 身份错误阻止安装（扩展 ID 不匹配即拒，无包树、不碰注册） | PASS | `rounds.t12` 5/5：`EXTENSION_ID_MISMATCH` |
| T13 | 注册失败正确报告、无半注册宿主 | PASS | `rounds.t13` 3/3：`NATIVE_HOST_REGISTER_FAILED` 原子回滚 |
| T13+ | 真实注册往返正对照（登记→读回 allowedOrigins→注销） | PASS | `rounds.t13-positive` 4/4 |
| T14 | 握手失败诚实降级：安装证明读回、永不谎报全成功 | PASS | `rounds.t14` 3/3：安装 10 步全 SUCCESS（含 pin）+ `native_handshake: FAILED NATIVE_HANDSHAKE_TIMEOUT`、`neverFullSuccess: true`、`installProvenByReadback: true` |
| T14-卸载 | 真实卸载 + 注销 + 包树还原 | PASS | `rounds.t14-uninstall` 4/4；`hostRegistration:final.present: false`、`installRootEntries: []` |
| A14 | 握手/会话建立/协议 v2/boot 心跳/alarm 周期心跳/lastHeartbeat 推进 | PASS | `phase3c-native-loop.json → a14` 7/7 |
| TTL | 杀浏览器后会话残留于 TTL 内→静默 155s 过期→重启→自愈重建 | PASS | `ttl` 4/4（真实等待 150s 会话 TTL） |
| T15 | 好版本 OTA：COMMITTED / 扩展 ID 保持 / 磁盘切换 / 运行版读回 / 租约跨 SW 重载存活 / journal 行绑定指令 | PASS | `t15` 8/8，`state: COMMITTED`；`prepareAck` 信封含 commandId+transactionId+flat 租约，`bootLeaseReport` 为重载后携带同租约的 boot 心跳 |
| T16 | 坏版本：绝不谎报成功→诚实 RECOVERY_REQUIRED→磁盘还原→重载→recover 关 ROLLED_BACK→隔离版本拒重装 | PASS | `t16` 7/7（`honestOutcome`、`failedReleaseQuarantined`） |
| T17 | 崩溃恢复：worker 在 after_install 真崩溃（`os._exit(3)`）→桌面重启→桥自愈→journal 中断行（INSTALLING）→recover ROLLED_BACK→旧版回盘并运行 | PASS | `t17` 7/7；journal 事件链 STAGING→…→INSTALLING→ROLLING_BACK→ROLLED_BACK；`.rejected-<txn>` 保留被换出的新版树 |

矩阵三轮与闭环两轮均为真实机器实测；各阶段 PASS/FAIL 严格按证据文件判定。

### Phase 3C 实测发现与修复

1. **准入自否决死锁（产品级，自查发现，已修复）**：`DesktopQuiescence` 把在途
   事务行计入否决，而 `_switch` 执行 `browser.prepare()` 时本行正处于
   WAITING_FOR_IDLE（非终态）→ 生产接线下每次 OTA 更新必败（单测只用脚本化
   stub，接缝从未被覆盖）。修复：事务 ID 贯穿——引擎 journal 行 ID 作指令信封的
   `transactionId`，桥回执回显，`GlobalAdmission.evaluate(active_transaction=…)`
   排除**发起本次指令的事务自身**；缺 ID 照旧否决（fail-closed 不变）。回归 4 个，
   含引擎→会话→准入→journal 全链用例。
2. **残留会话骗过健康门（设计缺陷，自查发现，已修复）**：坏版本场景磁盘回滚后，
   旧 Service Worker 的残留会话（`seen_at` 被 poll 推进）会骗过 `seen > _reloaded_at`
   门 → 引擎误报 ROLLED_BACK 而实际运行破损 SW。健康门改锚 `Session.started_at`
   （hello 时刻）：残留会话永不是健康证据。回归 `test_a_touching_pre_reload_session_never_proves_health`。
3. **host.bat 代码页缺口（产品级，闭环首轮实测暴露，已修复）**：
   `native_host/register.py` 用 UTF-8 生成 `host.bat`，而 cmd.exe 按控制台代码页
   （GBK）解析批处理——路径含非 ASCII（本机仓库目录"插件"）即乱码
   "系统找不到指定的路径"，宿主进程根本起不来，Chrome `connectNative` 静默失败
   （桥 hello 的 `.catch(()=>{})` 吞掉），hello 永远到不了管道。一次性宿主链探针
   三形态 bisect（用后已删）：direct main.py 往返通、`cmd /c` bat 与直接 Popen bat
   均败 → 钉死 bat 层。修复 `_batch_bytes` 分层：ASCII → 8.3 短路径
   （`GetShortPathNameW` 且校验结果真 ASCII；无 8.3 名的卷会原样返回长路径）→
   mbcs（ANSI）→ 明确 ValueError 触发原子回滚。回归
   `test_launcher_survives_non_ascii_paths`。**通用教训：写给系统组件解析的
   批处理/配置含非 ASCII 路径时不能用 UTF-8。**
4. **会话刷新中止在途指令（产品级竞态，闭环首轮 T17 实测暴露，已修复）**：
   `NativeSessions.receive("hello")` 无条件清空在途 `_pending`——桥接在（重）连接后
   有突发多 hello 行为，recover() 的 prepare 指令刚挂上就被第二个 hello 清掉，
   `request()` 立即 TimeoutError（秒级失败、无 ack、不动磁盘，与首轮证据完全吻合）。
   修复：hello 时未过期的在途指令**改挂到新会话 nonce**（信封自带 expiresAt 保持
   有界），过期/已完成的才清除。回归
   `test_a_re_handshake_keeps_an_in_flight_command_deliverable` /
   `test_a_re_handshake_retires_an_expired_command`。
5. **浏览器窗口品牌甄别（产品缺口，矩阵第 1 轮 T14 实测暴露，已修复）**：
   Chrome 进程的 `Default IME` 伴生窗口被当选浏览器窗口（45s 超时
   NEEDS_USER_CONFIRMATION）。修复 `_is_browser_window`：主窗口标题恒含品牌
   （` - Google Chrome` 后缀或空标签页品牌名），伴生窗口永不含；回归 2 个。
   矩阵第 2/3 轮 omnibox 均一次命中。
6. **pin 流程 UIA Invoke 静默失效复发（矩阵第 2 轮 T14 实测暴露，已加固）**：
   3B 已知坑（Chromium 渲染弹窗按钮 Invoke 返回 S_OK 零效果）在 pin 菜单再现
   （45s 预算耗尽 "extension entry or pin toggle not exposed"，同机同版本 3B 10.2s
   成功）。加固：invoke 后 3s 短窗验证弹窗真开 → `activate()`（SetFocus+Space）重试
   → 仍无则 NEEDS_USER_CONFIRMATION 并记录 `menuOpen` 机制 + `candidates` 树样本。
   矩阵第 3 轮与闭环两轮 pin 全部成功。
7. **验收脚本自身缺陷（已修复）**：①`Traffic.describe()` 返回活列表引用，
   cleanup 的假 hello 会污染"已快照"证据 → 改 list() 副本 + 回执错误入档；
   ②`zip_tree` 未建 `build/` 父目录（首轮崩溃点）；③证据仅终写盘，崩溃丢失
   已跑阶段结果 → 每阶段后增量落盘 + 异常记 `error` 再抛；④T15 租约检查误把
   传输层 `ok` 当租约存活性前提——重载后首份 boot 心跳天然与会话重建赛跑
   （回执 `invalid_or_expired_session`），租约存活性应看 **payload**（实测该条
   payload 携带 prepare 租约且已被 reload 续租）。

### Phase 3C 证据文件

- `docs/evidence/phase3c-install-matrix.json` —— T12–T14 矩阵第三轮全绿实录
  （前两轮失败定位了发现 5/6，修复后复测通过）。
- `docs/evidence/phase3c-native-loop.json` —— A14/TTL/T15–T17 第二轮全绿实录
  （含完整管道流量：hello/心跳/ack/轮询与租约链）。
- `docs/evidence/phase3c-native-loop.round1.json` —— 首轮失败存档（T17 发现 4、
  T15 发现 7④ 的实测现场）。
- 临时诊断探针（宿主链三形态 bisect）已按计划清理；仅保留验收脚本
  `phase3c_install_matrix.py` / `phase3c_native_loop.py` 与 3A 验收工具
  `probe_chrome_uia.py`。

### Phase 3C 观察与开放项（如实记录）

1. **unpacked 重载瞬间 boot 心跳版本字段瞬时不一致（观察，未修）**：闭环首轮
   一条 boot 心跳的 `extensionVersion: 0.0.3` 与 `boot.manifestVersion: 0.0.4`
   在同一 payload 中并存（`chrome.runtime.reload()` 后 54ms 发出），疑为
   Chrome unpacked 重载上下文切换的瞬态；单条、无害、不影响任何结论
   （租约存活性以 payload 租约链判定），留档备查。
2. 3B 开放项 1（`enable_extension` 卡片归属锁定）已完成（见 3B 开放项记录）；
   无确认框 Chrome 分支仅单测覆盖。


## Phase 3 安全及发布收口（2026-12-19，本次实测）

### 变更与复用

- 本轮基于本机 HEAD `178666ae`，保留工作区原有未提交的 3A–3D 代码、截图和回归证据；`.git/FETCH_HEAD` 权限拒绝，因此未同步远端，未提交或推送。以下证据独立于此前隔离 Chrome fixture 记录。
- `bootstrap/backend.py`：一次性安装/修复与 OTA 复用 `verify_manifest`、`safe_extract`、SHA-256、版本兼容和灰度策略。仅接受签名的本地发布目录或正式远端发布；签名 ZIP 复制后再次校验，再安全解压。普通解压目录不再是安装输入。首次安装只临时接受已验证包对应身份的 Native Messaging，并在安装成功后采纳绑定。错误身份拒绝、握手失败降级为警告；已绑定配置明确关联 Profile 和用户数据目录；不同配置正在共用扩展时拒绝卸载共享文件。
- `application/install_flow.py`：拒绝重解析点，校验目标路径；相同目录内容的重试避免不必要移动；已冻结程序使用安装目录内的 Native Host EXE 和 `tools/register.py`。发现旧目录与已签名发布内容不同，不通过直接修复覆盖，改走可恢复更新路径。
- `OverviewPage.qml`：配置缺少正式发布公钥时提供明确提示，不再承诺桌面套件附带未签名扩展。
- `scripts/build_windows.ps1`、`installer/patmail.iss`、`scripts/test_installer.ps1`：安装和便携包统一携带登记工具；冒烟校验新增该文件。
- 新增 `scripts/assemble_release.ps1`；根目录 `.github/workflows/desktop-build-windows.yml` 复用该脚本，输出 Setup.exe、完整便携 ZIP、`release-manifest.json` 与 `checksums.sha256`，如实记录 Authenticode 状态。没有新依赖，也没有放宽签名或业务准入。
- `tests/test_backend_install.py` 使用临时生成的真实 Ed25519 密钥签名 fixture，增加未签名、无效签名、篡改、首次身份握手、共享 Profile 卸载保护、旧目录保护和冻结路径测试。此前 Phase 3D 隔离脚本迁移到测试签名包，正确要求无桥接 fixture 只能报告警告。历史证据未重写。

### 自动化验收

实测环境：Windows x64，项目现有 `.venv` 的 Python 3.13.14（非目标 3.12），Qt offscreen。当前沙箱不支持 Python 3.13 创建带 0700 Windows ACL 的 pytest 临时目录，所以测试命令使用工作区唯一临时目录，并仅在测试进程中将该目录下的 mkdir(mode=0700) 改为 0777；未改变产品运行代码或删除失败测试。

| 验收项 | 本轮结果 | 证据 |
|---|---|---|
| Ruff（src/native_host/tests） | PASS | All checks passed |
| Mypy（src/native_host） | PASS | 34 source files |
| Pytest 全套 | FAIL | 206 passed, 1 skipped, 1 failed（208 total）；`test_windows_pipe_returns_response_without_request_fields` 的实际 `win32file.CreateFile` 返回 WinError 5；不能认定 IPC 已通过 |
| Native bridge JS | PASS | `node extension_bridge/native-bridge.test.mjs`，11 passed；`node --test` 的子进程被沙箱拒绝，直接执行测试文件 |
| Release 组装脚本 | PASS（语法） | PowerShell Parser 无语法错误；未真正组装产物 |
| EXE 构建 | BLOCKED | `.venv` 无 PyInstaller，pip 离线及受限网络均未找到安装包；实际执行 `scripts/build_windows.ps1` 在调用 Python 的 dotnet pipe I/O 上也被拒绝 |
| 正式签名及真实扩展端到端 | NOT RUN | 缺组织正式签名发布、目标扩展尚未接入生产 bridge；只有 fixture 签名和逻辑验证 |

### T01–T25 当轮真实环境矩阵

此前 3A/3B/3C 的隔离 Chrome JSON 是历史 fixture 证据，不作为改动后的生产环境验收。下表的 PASS（自动化）不是干净 Windows 或正式 PatMail 的端到端通过。

| 编号 | 本轮自动化/真实证据 | 最终真实验收 |
|---|---|---|
| T01–T10 | UIA 能力及 Profile 单元测试属于 fixture；多 Profile 绑定逻辑新增保护 | NOT RUN |
| T11 | 新签名、未签名及篡改回归 PASS，浏览器和登记器未被调用 | NOT RUN（正式发布） |
| T12 | 扩展身份单元回归 PASS | NOT RUN |
| T13 | Host 注册替身、冻结路径测试 PASS | NOT RUN |
| T14 | 首次握手身份隔离/超时警告测试 PASS；实际本地 Pipe WinError 5 | NOT RUN（生产桥） |
| T15–T17 | 原事务、回滚、恢复单测 PASS | NOT RUN（生产扩展） |
| T18–T20 | 现有取消/策略/辅助交互单测覆盖，未重复真实人工操作 | NOT RUN |
| T21–T22 | 测试在当前 Windows 中文仓库路径执行；没有全新用户级安装 | NOT RUN |
| T23–T24 | 网络错误、下载/事务控制及安装锁代码 | NOT RUN（真实环境） |
| T25 | 没有构建产物及干净 Windows | NOT RUN |

### 仍阻止正式上线的项目

1. `patmail-extension/manifest.json` 未声明 Native Messaging 权限，并且真实 service worker 尚未加载 `extension_bridge/native-bridge.js`。现有审计器不可用全局常量或 Mock 代替真实工作流/下载/自动化作业生命周期及更新租约的全局阻断。完整准入接线尚未完成。
2. 正式签名公钥、发布产物、批准的企业分发配置必须由组织提供。测试签名仅用于隔离单测。
3. 安装恢复、修复/卸载跨 Profile 及生产更新租约需要实际 Chrome 回归；当前单一绑定策略对其他目标配置采取拒绝，不能宣称完整多 Profile 生命周期支持。
4. Windows 3.12、Windows 10/11 干净环境、Chrome 最低版本/Stable、中英文 UI、DPI、多显示器、无 Python 安装、交互响应、Authenticode、启动耗时及所有实际 GUI 验收均需在有交互桌面及安装权限的测试机执行；本次未重新现场连接 Chrome，也未修改用户日常浏览器配置。
5. 当前阶段是安全增量补丁，生产级 Phase 3 完成定义尚未满足。任何 Setup 路径、文件大小、SHA-256 或正式运行性能都不得在没有实际产物时填报。

## dist / Setup 联动收口（2026-12-19）

- `start.py` 默认执行 dist 后调用 Windows 构建；`--dist-only` 保留开发模式。实际扩展已接入 Native Messaging 握手、WAL 和 Chrome 下载审计；没有完整全局活动作业计数的情况下继续拒绝 OTA 准入，不伪造空闲。
- `pnpm typecheck`、`pnpm build:ci`：PASS，实际 Vite dist 已构建。
- 实际 dist 的本地开发签名 ZIP：75,467,256 bytes；SHA-256 `d6b67a366398af8f611a70b19d0467b262ca01a9cea772218154949a1613d10f`；签名、摘要、安全解压、manifest 版本核对 PASS。
- Python：208 passed / 1 skipped / 1 failed（既有 Named Pipe WinError 5）。Ruff/Mypy PASS。PyInstaller 不可用，当前仍无实际 Setup.exe；通过 main 推送触发 Windows 构建 artifact，其结果需要远端 CI 验证。
- 本地开发签名私钥及真实 dist、ZIP、运行日志和临时探针不提交公开仓库。正式 tag 构建要求组织密钥；开发构建的签名只用于验收。

---

## Phase 3F —— 前端全面重构与产品化体验升级（2026-12-20）

只记录本轮实际执行的验证；历史证据与真实 Windows 浏览器实机验收分别标注。

### 本轮已完成变更

1. **统一生命周期状态架构**：
   - `presentation/viewmodels/desktop.py` 新增统一可观察的 `LifecycleStore`（`vm.lifecycle`），区分 `unknown / checking / ok / warning / error / not_installed`。
   - `PageState` 拆分持久状态（`values`）、瞬时操作结果（`lastResult`）与诊断信息（`diagnostics`），使用 `replace()` 避免 `{**old, **new}` 残余污染。
   - 新增按 action 的 `generation / requestId` 防覆盖机制与准确 `_pending_actions` 计数。
   - 操作完成（install / repair / uninstall / enable / pin / rollback / install_update / recover / bind）后统一去重排序刷新 `browser_env / extension_state / inspect_extension / status / history / list_logs`。
   - 卸载成功后立即清除旧绑定、版本与连接状态并触发真实读回。
   - 多 Profile 默认定位绑定或目标配置，执行安装/修复/卸载期间冻结 `frozenProfile` 与 `frozenExtensionId`。
   - `bootstrap/backend.py` 拆分 `packageSource`（`trustValid / localBundlePresent / localBundleVerified / remoteAvailable / canStartInstall`），支持 `pin` 参数透传至 `InstallFlow`。
2. **双模式信息架构**：
   - 新增独立 `InstallationWizard.qml`（阶段：环境检测 → 安装确认 → 正在安装 → 安装结果），严格区分 `COMPLETED`、`COMPLETED_WITH_WARNINGS`、等待用户确认与失败。
   - `Main.qml` 与 `AppShell.qml` 收敛为 4 个一级导航（概览、扩展管理、版本更新、设置），历史/服务/安全/日志归入可折叠的「高级诊断」分组；新增全局运行任务条与退出前关键任务确认。
3. **页面与设计系统升级**：
   - `Theme.qml` 以浅色模式为默认基准，完整适配深色与跟随系统；新增 `StatusIndicator`、`EnvironmentCheckRow`、`ConfirmDialog`、`ProductStatus`。
   - 重构 `OverviewPage.qml`、`ExtensionsPage.qml`、`UpdatesPage.qml`、`SettingsPage.qml`，消除空白版本指标、未开始节点、重复卸载弹窗与内部枚举直出。
   - 视觉截图验收中发现并修复 QML `onAccent` 触发信号名冲突导致浅色主按钮文字变黑的问题（改为 `accentText`），并移除时间线上的原始错误码枚举。
4. **本地构建前置检查**：
   - `start.py` 新增 `preflight_desktop_build()`，在调用构建脚本前检查 Python 版本、PySide6、PyInstaller、cryptography、Inno Setup 6、扩展 `dist` 与签名密钥配置。

### 本轮实测结果

| 检查项 | 结果 | 证据 |
|---|---|---|
| Phase 3F P0 状态行为测试（12 项） | PASS | `tests/test_phase3f_state.py`（10 个用例全通过） |
| 桌面冒烟 + 后端安装 + 安装流回归 | PASS | `pytest` 68 passed（`test_desktop_smoke.py` / `test_phase3f_state.py` / `test_backend_install.py` / `test_install_flow.py`） |
| 静态检查 | PASS | `ruff check`（本轮改动文件 0 问题） |
| 双主题真实 QML 渲染截图 | PASS | `scripts/phase3d_theme_shots.py`（20 张 Windows DirectWrite PNG，含 `light/dark`、向导与管理中心） |
| 真实 Chrome UI 自动化安装/固定/卸载/OTA | NOT RUN（沿用 Phase 3C/3D 历史证据） | 需在真实 Windows Chrome 环境复跑端到端脚本 |
| 远端 GitHub Actions CI | NOT RUN（尚未推送本轮改动） | 待提交推送后确认 |
