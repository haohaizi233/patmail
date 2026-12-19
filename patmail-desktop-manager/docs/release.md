# 开发与发布维护

Windows x64 使用 Python 3.12+ 和 Inno Setup 6。建立 `.venv` 后升级 pip，安装 `.[dev,build]`，执行 Ruff、Mypy、Pytest 和 pip-audit，最后运行 `scripts/build_windows.ps1`。桌面 EXE 依赖同目录 `_internal`，Native Host 是独立 EXE。安装文件输出到 `dist/installer`。

Windows 构建工作流上传便携压缩包、Inno Setup 安装包及 SHA-256 校验和。桌面标签发布工作流先检查项目版本、质量门禁和打包，再生成 GitHub 草稿。实际部署可使用组织的 Authenticode 证书签署 Windows EXE 和安装包，并重算发布校验和。本地验收包没有 Authenticode 签名。

## PatMail 扩展发布接入

1. 在业务仓库授权后新建扩展发布工作流。构建任务依赖原扩展的测试与门禁，运行 `pnpm --dir patmail-extension build:ci`，将干净的 MV3 构建目录交给签名任务。
2. 在受审批的发布环境中固定桌面项目的已审查提交和依赖。签名任务从秘密管理器暂存 Ed25519 PEM 私钥并在签名后销毁。签名任务只消费受信任分支的构建产物。
3. 准备清单字段 schemaVersion、productId、version、manifestVersion、channel、publishedAt、minDesktopVersion、minBackendVersion、minBrowserVersion、packageName、keyId、rolloutPercentage、releaseNotes 和 migrationRequirements。签名工具补齐 packageSize 与 sha256。产品 ID 为 `patmail-extension`，通道为 `stable` 或 `beta`。
4. 将 ZIP、`update-manifest.json`、`update-manifest.sig`、`checksums.sha256` 上传至同一扩展 Release。签名输出为没有末尾换行的确定性 UTF-8 JSON 和 64 字节原始 Ed25519 签名。标签和包名示例为 `v1.7.0`、`patmail-extension-v1.7.0.zip`。

```powershell
.\.venv\Scripts\python scripts/sign_release.py --extension-dist C:\release\PatMail-dist --package C:\release\out\patmail-extension-v1.7.0.zip --manifest C:\release\out\update-manifest.json --signature C:\release\out\update-manifest.sig --private-key C:\restricted\ed25519.pem
```

扩展数字版本的前三段必须和 SemVer 一致，每段最多 65535。同一正式版的测试阶段可以通过第四段递增区分。正式版需保留高于其所有测试版的第四段。

组织批准的公钥保存在客户端部署的 `trusted_keys.json`。换钥时先部署同时信任新旧 keyId 的配置，迁移签名端后再撤下旧公钥。私有 GitHub 仓库可在 Windows 凭据管理器为 `PatmailDesktop/GitHub/<owner>/<repository>` 创建 Generic Credential，密码字段保存只读 PAT。Token 只用于配置的 GitHub 仓库，跨源重定向时不发送。企业镜像需要提供兼容 GitHub Release API 的 HTTPS 路径。

隔离 Chromium 回归可运行 `node tests/windows/browser_reload.cjs --restart`。省略参数会测试运行时热重载。Playwright 从兄弟 PatMail 仓库读取，也可用 `PATMAIL_PLAYWRIGHT_ENTRY` 指定已安装 Playwright 模块的路径。

## Phase 3 安装包收口

- `scripts/build_windows.ps1` 会将 `PatmailNativeHost.exe` 与 `tools/register.py` 一并复制进 onedir 完整包，安装器与便携包使用同一目录，冻结后的管理器不依赖源码目录或 Python。
- `scripts/assemble_release.ps1` 只将正式命名的 Setup.exe 与完整便携 ZIP 放入新的 `dist/release/`，生成 `release-manifest.json`、SHA-256 文件及真实 Authenticode 状态。现有目录不覆盖；正式签名应在组装前由组织授权的签名设施完成。
- 现有根目录 `desktop-build-windows.yml` 调用组装脚本；构建并不是上线许可。真实 Windows/Chrome、签名发布和业务准入需另行放行。
- Chrome 企业策略：[ExtensionInstallForcelist](https://chromeenterprise.google/policies/extension-install-forcelist/) 与 [ExtensionSettings](https://chromeenterprise.google/policies/extension-settings/)（含 `toolbar_pin`）。Windows 非商店强制安装须符合 AD、Azure AD 或 Chrome Enterprise Core 管理条件；普通设备只用用户授权的正常 UI 流程。
- 本次环境缺 PyInstaller，未产出 EXE，禁止把脚本语法通过等同于包体验收。

### dist 联动安装器

根目录 `python start.py` 默认在 Windows 编译后调用 `scripts/build_windows.ps1 -DevelopmentSigning`。本地已有环境和组织密钥时可使用 `--production-signing`。构建产生的 `extension-release/` 包含实际 dist ZIP、签名、清单和公钥，由 Inno Setup 嵌入 Setup.exe；不需要员工自行下载扩展。仓库主分支构建生成开发验收 artifact（CI 快照为测试数据），正式 tag 构建必须传入组织签名密钥，缺失时失败。
