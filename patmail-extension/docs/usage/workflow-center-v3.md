# PatMail 工作流中心 V3.0

## 产品目标与交互

工作流中心按业务组织工具，并为使用同一套扩展的员工提供独立布局。进入「我的工作台」可从快捷工作流、业务分类、最近使用和常用推荐进入工具。分类页可按客户、平台和标签缩小范围。「全部工具」按分类列出完整目录，并可筛查操作类型、来源与隐藏状态。「我的收藏」支持在收藏范围内搜索及独立排序。

在卡片上收藏或置顶会即时保存。打开「自定义工作台」后，可拖动把手或使用上移、下移按钮排列分类、分类内工具、收藏和置顶。筛选时暂停排序。编辑中的修改在「完成」时一起保存，「取消编辑」放弃本次修改。恢复默认重置布局和隐藏设置，保留收藏与使用记录。对单个工具的隐藏会同步影响个人首页，隐藏分类只移除该分类入口。可从搜索结果或全部工具恢复显示。

首次进入可直接使用系统分类。岗位模板支持国内流程、涉外流程、客户专案、财务与自定义模式。选择模板后可预览优先分类与置顶工具，应用后通过「完成」保存。客户专案模板从实际目录中读取客户。可在布局设置中切换默认页并选择是否记录最近使用和显示推荐。

## 分类与标签

| 分类 ID | 分类 | 内置工作流 |
| --- | --- | --- |
| official-transfer | 官文转文 | 招商官文转文、360 转文自动化 |
| official-sync | 官文同步 | PCT 官文下载上传 |
| mail-processing | 批量发文 | PCT 提醒、PCT 鹏城专案、文件管理 |
| patent-application | 专利申请 | 海牙新申请、请求费用减缓 |
| proposal-management | 提案建案 | 吉利新建提案 |
| customer-collaboration | 客户平台协同 | 季华实验室文件导入 |
| finance-billing | 财务请款 | 请款，复用入口内部模板 |
| quality-inspection | 质量检查 | 货不对板筛查 |
| data-analytics | 数据统计 | 递交管理已完成导出 |
| uncategorized | 未分类 | 缺少有效分类的自定义工作流 |

分类表达业务目的。客户用独立 ID 和名称标记，平台使用实际业务平台名。别名覆盖缩写、客户简称和习惯用语。专利类型、岗位、输入和输出均根据产品用途标注。根据执行代码确认操作类型，证据不充分时用 `unknown`。业务权限仍由目标组件、稳定账号、写开关、确认和恢复机制判定。

## 目录、注册与执行

```mermaid
flowchart LR
  Catalog[原有工作流目录] --> Registry[工作流注册中心]
  Tools[独立工具入口定义] --> Registry
  Metadata[分类和标签] --> Registry
  Registry --> Index[本地检索索引]
  Registry --> Center[个人工作台]
  Index --> Center
  Prefs[账号偏好] --> Center
  Center --> Router[既有工作流入口]
  Router --> Business[业务组件与任务恢复]
```

```mermaid
flowchart TD
  Read[读取定义] --> Adapt[生成展示卡片和类型化入口]
  Adapt --> Validate[检查 ID、分类、入口和元数据]
  Validate --> Index[构建 ID 与分类索引]
  Index --> Publish[刷新可检索目录]
```

```mermaid
flowchart LR
  Catalog[系统与自定义流程] --> Card[复用海洋卡片数据]
  Card --> Registry[补充分类与客户维度]
  Registry --> Grid[按账号设置组织目录]
  Grid --> Ocean[复用海洋背景、图标与场景]
```

## 检索

每次目录变更时建立索引。关键词先做 NFKC 标准化、统一大小写、合并空格，再逐词 AND 匹配。标题完全匹配和标题前缀优先，其余按标题、客户、别名与 ID、分类与标签、描述排序。同分按目录顺序排列。结果可合用分类、客户、平台等筛选。结果卡片标明对应字段和隐藏状态。方向键选择并滚动定位，Enter 进入，Esc 清空，输入法组合期间忽略快捷键。匹配字段以 Vue 文本插值渲染。

```mermaid
flowchart LR
  Text[查询文本] --> Normalize[NFKC 与分词]
  Normalize --> Match[索引逐词匹配]
  Filter[分类客户平台等筛选] --> Match
  Match --> Rank[相关性与稳定排序]
  Rank --> Results[工作流结果与命中字段]
```

## 存储、账号切换与升级

个人偏好存于 `chrome.storage.local` 的 `patmail.workspacePreferences.v1.` 键空间。账号作用域由已认证 EASY 站点及操作者标识组成，未连接时使用 `local:default`。本机与账号配置分别加载。分类顺序、分类内工具顺序、收藏顺序和置顶顺序各自独立。暂不可用的引用在展示时跳过，明确删除自定义流程后清理当前档案的对应引用。

每次保存持有扩展 Origin 的 Web Lock，读取最新版本并应用修改后递增修订号。其他页面通过 Storage 事件接收更新。存储异常会反馈给用户。记录最近十项的访问顺序，每个工具保留有限的近期事件。推荐结合七天和三十天的频率与新鲜度，本地计算。

```mermaid
flowchart LR
  Open[打开工作台] --> Load[读取并规范化偏好]
  Load --> Render[显示布局]
  Render --> Change[用户修改]
  Change --> Lock[同档案 Web Lock]
  Lock --> Merge[按最新数据应用字段或增量]
  Merge --> Store[保存在 Chrome Storage]
  Store --> Sync[同步打开的其他标签页]
```

```mermaid
flowchart TD
  Identity[EASY 身份变化] --> Reset[清除旧档案的界面和编辑草稿]
  Reset --> Scope[计算新站点及操作员作用域]
  Scope --> Load[加载独立档案]
  Load --> Guard[确认响应仍属当前档案]
  Guard --> Display[恢复新档案的布局]
```

```mermaid
flowchart LR
  Legacy[旧版 catalog 和工作区] --> Read[沿用原 catalog 规范化]
  Read --> Adapt[为旧流程补齐展示分类]
  Legacy --> Restore[沿用位置记忆和恢复账本]
  New[偏好键缺失或损坏] --> Default[生成 V1 默认偏好]
```

```mermaid
stateDiagram-v2
  [*] --> 我的工作台
  我的工作台 --> 分类详情
  分类详情 --> 我的工作台
  我的工作台 --> 全部工具
  我的工作台 --> 我的收藏
  全部工具 --> 业务工作区
  我的收藏 --> 业务工作区
  分类详情 --> 业务工作区
  业务工作区 --> 原目录视图
  我的工作台 --> 布局编辑
  布局编辑 --> 我的工作台
```

## 新增工作流接入

1. 自定义编排继续写入 `WorkflowDefinition`，通过 `workspace` 保存分类、客户标签和别名。复制保留描述字段、步骤和参数，并分配独立 ID。
2. 新增系统编排时在 catalog 提供定义。新增独立工具时在 `src/workflow/registry/presentation.ts` 注册展示与类型化目标，在 `presentation-types.ts` 扩充目标联合类型。连接实际业务组件、指南及对应恢复入口。
3. 在 `src/workflow/registry/metadata.ts` 声明业务分类、标签、客户和别名。同业务的客户工具复用同一个分类 ID。目标能力与页面入口须一致。
4. 运行目录完整性及检索测试。检查原业务入口、权限和恢复路径。涉及 EASY 写操作时沿用 `createWorkflowBridge` 与 WAL，保留稳定的工作流和业务身份、既有写入前置条件及成功回执核验。

## 已知限制

工作流可见性仅影响个人布局。采用了有序列表和分组卡片，真实浏览器性能随设备与画质而变。已有账户各自保留原工作区位置记忆，新偏好数据从 V1 开始。没有客户名单快照时，分支可以进行 CI 空快照构建与本地验收。正式可交付的构建应使用项目既有的授权快照流程。
