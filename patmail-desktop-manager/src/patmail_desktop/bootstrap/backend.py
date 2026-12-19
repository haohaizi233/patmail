import base64
import hashlib
import json
import re
import shutil
import sys
from collections.abc import Callable, Mapping
from pathlib import Path
from threading import Event, Lock
from typing import Any
from uuid import uuid4

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from semver import Version

from patmail_desktop.application.admission import (
    DesktopQuiescence,
    GlobalAdmission,
    NativeAckVerifier,
)
from patmail_desktop.application.install_flow import (
    ActiveJobRegistry,
    InstallFlow,
    InstallReport,
)
from patmail_desktop.application.transaction import TransactionEngine
from patmail_desktop.domain.errors import ErrorCode, LifecycleError, error_info
from patmail_desktop.domain.models import BrowserCoordinator
from patmail_desktop.domain.policy import LocalPolicyProvider, PolicyProvider, UpdateOutcome
from patmail_desktop.infrastructure.browser_automation.capabilities import OperationResult
from patmail_desktop.infrastructure.browser_automation.chrome import ChromeUiAutomator
from patmail_desktop.infrastructure.browser_automation.uia_backend import UiaBackend
from patmail_desktop.infrastructure.chrome_env import (
    ChromeInstallation,
    discover_browser,
    discover_installations,
)
from patmail_desktop.infrastructure.chrome_profiles import ChromeProfile, discover_profiles, select_profile
from patmail_desktop.infrastructure.credentials import github_token
from patmail_desktop.infrastructure.downloads import DownloadManager, https_asset
from patmail_desktop.infrastructure.extension_identity import extension_id_from_path, identify
from patmail_desktop.infrastructure.extension_state import find_managed
from patmail_desktop.infrastructure.native_sessions import NativeSessions, PollingBrowserCoordinator
from patmail_desktop.infrastructure.persistence import Repository
from patmail_desktop.infrastructure.releases import GitHubReleaseProvider, Release
from patmail_desktop.infrastructure.security import (
    MAX_PACKAGE,
    VerifiedManifest,
    assert_regular_path,
    assert_safe_ancestry,
    check_target,
    chrome_version,
    digest_file,
    extension_manifest,
    safe_extract,
    tree_digest,
    verify_manifest,
)
from patmail_desktop.version import desktop_version

Progress = Callable[[dict[str, object]], None]
DEFAULTS: dict[str, Any] = {
    "owner": "haohaizi233",
    "repository": "patmail",
    "mirror": "",
    "channel": "stable",
    "autostart": False,
    "minimizeToTray": True,
    "autoCheck": True,
    "autoDownload": False,
    "checkMinutes": 60,
    "autoInstall": False,
    "retain": 3,
    "theme": "light",
}


class DisconnectedBrowser:
    def prepare(self, transaction_id: str) -> None:
        raise ConnectionError("浏览器尚未证明业务准入已关闭且现有任务已结束")

    def reload(self, transaction_id: str) -> None:
        raise ConnectionError("Native Messaging 未连接")

    def healthy(self, version: str) -> bool:
        return False

    def restore(self, transaction_id: str) -> None:
        return


class DesktopBackend:
    def __init__(
        self,
        data_dir: Path,
        coordinator: BrowserCoordinator | None = None,
        policy: PolicyProvider | None = None,
        automator_factory: Callable[[], Any] | None = None,
    ) -> None:
        self.data_dir = data_dir.absolute()
        self.root = self.data_dir / "extensions"
        self.root.mkdir(parents=True, exist_ok=True)
        self.db = Repository(self.data_dir / "manager.sqlite3")
        self.policy = policy or LocalPolicyProvider()
        self.device_id = str(self.db.settings().get("deviceId") or uuid4().hex)
        self.db.set_settings({"deviceId": self.device_id})
        self._downloads = DownloadManager(max_bytes=MAX_PACKAGE)
        self._jobs = ActiveJobRegistry()
        self._automator_factory = automator_factory
        admission = GlobalAdmission(
            DesktopQuiescence(
                # The requesting transaction's own journal row is the update
                # itself — only *other* unfinished transactions are debt.
                pending_transactions=lambda active: len(
                    [row for row in self.db.pending() if row.get("id") != active]
                ),
                active_downloads=self._downloads.active_count,
                active_jobs=self._jobs.active_count,
            )
        )
        self._sessions = NativeSessions(NativeAckVerifier(admission))
        self.coordinator = coordinator or PollingBrowserCoordinator(self._sessions, self._bound_id)
        self._release: Release | None = None
        self._etag: str | None = None
        self._source: tuple[str, ...] = ()
        self._cancel = Event()
        self._download_lock = Lock()
        self._signed: VerifiedManifest | None = None
        self._package: Path | None = None
        self._native_status: dict[str, object] = {}
        self._installing_id = ""
        self._install_lock = Lock()

    def _bound_id(self) -> str:
        binding = self.settings().get("binding") or {}
        return str(binding.get("extensionId", ""))

    def native_message(self, request: Mapping[str, Any]) -> dict[str, Any]:
        binding = self.settings().get("binding", {})
        extension_id = str(binding.get("extensionId", "")) if binding else self._installing_id
        if not extension_id or request.get("extensionId") != extension_id:
            return {"ok": False, "error": "extension_not_bound"}
        if request.get("protocolVersion") == 2:
            received = request.get("payload")
            if not isinstance(received, dict):
                return {"ok": False, "error": "invalid_payload"}
            return self._sessions.receive(extension_id, str(request.get("command", "")), received)
        if request.get("protocolVersion") != 1:
            return {"ok": False, "error": "unsupported_protocol"}
        if request.get("command") not in {"hello", "heartbeat", "status"}:
            return {"ok": False, "error": "business_admission_unavailable"}
        payload = request.get("payload")
        if not isinstance(payload, dict) or not isinstance(payload.get("extensionVersion"), str):
            return {"ok": False, "error": "extension_version_missing"}
        try:
            chrome_version(payload["extensionVersion"])
        except ValueError:
            return {"ok": False, "error": "extension_version_invalid"}
        from time import monotonic

        self._native_status = {"extensionVersion": payload["extensionVersion"], "received": monotonic()}
        return {"ok": True, "protocol": 1, "idle": False, "businessReady": False}

    def cancel(self) -> None:
        self._cancel.set()

    def settings(self) -> dict[str, Any]:
        return {**DEFAULTS, **self.db.settings()}

    def configure_settings(self, values: dict[str, object]) -> dict[str, Any]:
        unexpected = values.keys() - DEFAULTS.keys()
        if unexpected:
            raise ValueError("存在不支持的设置项")
        setting = {**self.settings(), **values}
        for key in ("owner", "repository"):
            if not re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", str(setting[key])) or setting[key] in {".", ".."}:
                raise ValueError("GitHub Owner 或仓库名称无效")
        self._https(str(setting["mirror"] or "https://api.github.com"))
        if setting["channel"] not in {"stable", "beta"} or setting["theme"] not in {
            "system",
            "light",
            "dark",
        }:
            raise ValueError("更新通道或主题无效")
        for key in ("autostart", "minimizeToTray", "autoCheck", "autoDownload", "autoInstall"):
            if type(setting[key]) is not bool:
                raise ValueError("开关设置类型无效")
        if type(setting["checkMinutes"]) is not int or not 15 <= setting["checkMinutes"] <= 1440:
            raise ValueError("检查周期应为 15 至 1440 分钟")
        if type(setting["retain"]) is not int or not 3 <= setting["retain"] <= 30:
            raise ValueError("保留版本数应为 3 至 30")
        if "autostart" in values:
            self._set_autostart(setting["autostart"])
        self.db.set_settings(values)
        if values.keys() & {"owner", "repository", "mirror", "channel"}:
            self._release, self._etag, self._signed, self._package = None, None, None, None
        return self.settings()

    @staticmethod
    def _set_autostart(enabled: bool) -> None:
        import sys
        import winreg

        if not getattr(sys, "frozen", False):
            if enabled:
                raise ValueError("请先安装 Windows 桌面版，再启用开机启动")
            return
        with winreg.CreateKey(
            winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run"
        ) as key:
            if enabled:
                winreg.SetValueEx(
                    key, "PatmailDesktopManager", 0, winreg.REG_SZ, f'"{sys.executable}" --tray'
                )
            else:
                try:
                    winreg.DeleteValue(key, "PatmailDesktopManager")
                except FileNotFoundError:
                    pass

    @staticmethod
    def _https(url: str) -> httpx.URL:
        parsed = httpx.URL(url)
        if parsed.scheme != "https" or not parsed.host or parsed.userinfo or parsed.fragment:
            raise ValueError("更新源必须是无内嵌凭据的 HTTPS 地址")
        return parsed

    def _target(self) -> Path:
        value = self.settings().get("binding")
        if not value:
            raise ValueError("请先绑定指定目录中的扩展")
        return check_target(self.root, Path(value["path"]))

    def _engine(self, progress: Progress) -> TransactionEngine:
        return TransactionEngine(
            self.db,
            self.root,
            self.coordinator,
            retain=int(self.settings()["retain"]),
            progress=lambda state: progress({"state": state.value}),
        )

    def _trust(self) -> dict[str, Ed25519PublicKey]:
        path = self.data_dir / "trusted_keys.json"
        if not path.exists() and getattr(sys, "frozen", False):
            path = Path(sys.executable).resolve().parent / "extension-release" / "trusted_keys.json"
        if not path.is_file() or path.stat().st_size > 16_384:
            raise ValueError("尚未配置组织批准的发布公钥")
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(raw, dict) or not raw:
            raise ValueError("组织批准的发布公钥不能为空")
        return {
            key: Ed25519PublicKey.from_public_bytes(base64.b64decode(value, validate=True))
            for key, value in raw.items()
        }

    def _check(self) -> dict[str, object]:
        config = self.settings()
        source = tuple(str(config[key]) for key in ("owner", "repository", "mirror", "channel"))
        owner, repository, mirror, channel = source
        if source != self._source:
            self._release, self._etag, self._signed, self._package = None, None, None, None
            self._source = source
        base = str(self._https(mirror or "https://api.github.com"))
        try:
            token = github_token(owner, repository) if not mirror else None
            result = GitHubReleaseProvider(owner, repository, base_url=base, token=token).latest(
                channel, etag=self._etag
            )
        except httpx.HTTPStatusError as error:
            code = error.response.status_code
            if code == 404:
                self._release, self._etag, self._signed, self._package = None, None, None, None
                return {"state": "IDLE", "message": "更新源无可用发布或当前身份无权访问"}
            if code == 429 or (code == 403 and error.response.headers.get("X-RateLimit-Remaining") == "0"):
                raise ValueError("更新源已限流，请稍后再试") from None
            raise ValueError(f"更新源返回 HTTP {code}") from None
        except httpx.RequestError:
            return {
                "state": "IDLE",
                "message": "更新源暂时无法连接",
                "latestVersion": str(self._release.version) if self._release else "",
            }
        if not result.not_modified:
            self._release, self._etag = result.release, result.etag
            self._signed = self._package = None
        if not self._release:
            return {"state": "IDLE", "latestVersion": "", "message": "当前通道没有可用发布"}
        try:
            current = Version(*chrome_version(extension_manifest(self._target())["version"])[:3])
            recorded = self.db.current(self._target())
            if recorded:
                current = Version.parse(recorded["version"])
        except ValueError:
            current = Version(0, 0, 0)
        available = self._release.version > current
        return {
            "state": "UPDATE_AVAILABLE" if available else "IDLE",
            "latestVersion": str(self._release.version),
            "releaseNotes": self._release.notes,
            "message": "发现待校验的更新" if available else "当前版本已达到此通道版本",
        }

    def _auto_cycle(self, progress: Progress) -> dict[str, object]:
        from time import time

        config = self.settings()
        if not config["autoCheck"]:
            return {"message": "自动检查已暂停"}
        previous = self.db.settings().get("scheduler", {})
        now = int(time())
        if int(previous.get("retryAt", 0)) > now:
            return {"state": "WAITING_FOR_RETRY", "message": "自动更新正在等待重试"}
        try:
            update = self._check()
            if update.get("state") == "UPDATE_AVAILABLE" and config["autoDownload"]:
                update = {**update, **self._download(progress)}
        except (ValueError, OSError, httpx.HTTPError, LookupError):
            failures = min(int(previous.get("failures", 0)) + 1, 6)
            self.db.set_settings({"scheduler": {"failures": failures, "retryAt": now + 60 * 2**failures}})
            return {"state": "FAILED", "message": "自动更新失败，稍后重试。可在更新中心手动检查。"}
        self.db.set_settings({"scheduler": {"lastChecked": now, "failures": 0, "retryAt": 0}})
        return update

    def _download(self, progress: Progress) -> dict[str, object]:
        release = self._release
        if release is None:
            raise ValueError("请先检查更新")
        if not self._download_lock.acquire(blocking=False):
            raise RuntimeError("下载已经在执行")
        self._cancel.clear()
        try:
            return self._download_release(release, progress)
        finally:
            self._download_lock.release()

    def _download_release(self, release: Release, progress: Progress) -> dict[str, object]:
        self._signed, self._package = None, None
        assets: dict[str, str] = {}
        credentials: dict[str, str] = {}
        config = self.settings()
        token = github_token(config["owner"], config["repository"]) if not config["mirror"] else None
        if token:
            credentials = {"Authorization": f"Bearer {token}", "Accept": "application/octet-stream"}
        for asset in release.assets:
            if asset.name in assets:
                raise ValueError("发布包含重名产物")
            if token:
                api = self._https(asset.api_url)
                prefix = f"/repos/{config['owner']}/{config['repository']}/releases/assets/"
                if (
                    api.host != "api.github.com"
                    or api.port not in (None, 443)
                    or not api.path.startswith(prefix)
                ):
                    raise ValueError("私有发布产物 API 地址与配置仓库不匹配")
                if not api.path.removeprefix(prefix).isdigit():
                    raise ValueError("私有发布产物 ID 无效")
                assets[asset.name] = str(api)
            else:
                assets[asset.name] = asset.url
        keys = self._trust()
        manifest = self._small_asset(assets.get("update-manifest.json", ""), 256 * 1024, credentials)
        signature = self._small_asset(assets.get("update-manifest.sig", ""), 64, credentials)
        signed = verify_manifest(manifest, signature, keys)
        model = signed.manifest
        if (
            str(release.version) != model.version
            or model.channel != self.settings()["channel"]
            or not desktop_version()
            or Version.parse(model.minDesktopVersion) > Version.parse(desktop_version())
            or model.minBackendVersion != "0.0.0"
            or model.migrationRequirements
        ):
            raise ValueError("发布版本、运行兼容性或迁移条件不满足")
        if not self.policy.policy().allows(model.version, self.device_id, model.rolloutPercentage):
            raise ValueError("此设备尚未纳入本次灰度发布")

        cache = self.data_dir / "cache" / model.sha256 / model.packageName
        package_url = str(self._https(assets.get(model.packageName, "")))

        def report(done: int, total: int, rate: float) -> None:
            progress(
                {
                    "state": "DOWNLOADING",
                    "received": done,
                    "total": total,
                    "speed": rate,
                    "eta": max(0, total - done) / rate if rate > 0 else 0,
                    "fraction": done / total if total else 0,
                }
            )

        if (
            not cache.is_file()
            or cache.stat().st_size != model.packageSize
            or digest_file(cache) != model.sha256
        ):
            self._downloads.download(
                package_url,
                cache,
                model.sha256,
                model.packageSize,
                progress=report,
                cancel=self._cancel,
                request_headers=credentials,
            )
        self._signed, self._package = signed, cache
        return {
            "state": "VERIFIED",
            "signature": "Ed25519 已验证",
            "sha256": model.sha256,
            "keyId": model.keyId,
            "fingerprint": hashlib.sha256(keys[model.keyId].public_bytes_raw()).hexdigest(),
            "notes": model.releaseNotes,
            "message": "更新包已校验",
        }

    def _small_asset(self, url: str, limit: int, headers: dict[str, str]) -> bytes:
        data = bytearray()
        with httpx.Client(timeout=15) as client, https_asset(client, url, headers) as response:
            response.raise_for_status()
            for block in response.iter_bytes(8192):
                data.extend(block)
                if len(data) > limit:
                    raise ValueError("发布产物大小超出限制")
        return bytes(data)

    def _install_readiness(self) -> tuple[bool, list[str]]:
        """Whether an install/update can possibly succeed right now.

        This is a pre-gate for the UI only — the *authoritative* business
        admission is still proven per command by the extension's audited ack
        (see application.admission) and stays fail-closed there. Ready here
        means: a bound extension session is live and every desktop-side
        writer is silent.
        """
        from time import monotonic

        reasons: list[str] = []
        binding = self.settings().get("binding")
        if not binding:
            reasons.append("尚未绑定扩展")
        try:
            pending = len(self.db.pending())
            downloads = self._downloads.active_count()
            jobs = self._jobs.active_count()
        except Exception as error:  # unknown state is never readiness
            return False, [f"桌面侧状态无法确认：{error}"]
        if pending:
            reasons.append(f"桌面侧仍有 {pending} 个未完成安装事务")
        if downloads:
            reasons.append(f"桌面侧仍有 {downloads} 个下载进行中")
        if jobs:
            reasons.append(f"桌面侧仍有 {jobs} 个自动化作业运行中")
        if binding:
            session = self._sessions.snapshot(str(binding["extensionId"]))
            if not session:
                legacy = self._native_status
                fresh = monotonic() - float(str(legacy.get("received", "-1000"))) < 180
                reasons.append(
                    "旧版扩展协议无法提供业务准入证明，请更新扩展" if fresh else "已绑定扩展尚未建立有效会话"
                )
        return not reasons, reasons

    # ------------------------------------------------- Phase 3D lifecycle
    def _environment(self, profile_name: str = "") -> tuple[ChromeInstallation, ChromeProfile]:
        """Resolve the target browser + profile for one lifecycle operation."""
        installation = discover_browser()
        binding = self.settings().get("binding") or {}
        bound_profile = str(binding.get("profile", ""))
        if binding.get("userDataDir") and Path(str(binding["userDataDir"])) != installation.user_data_dir:
            raise LifecycleError(ErrorCode.PROFILE_NOT_FOUND, "当前浏览器用户数据目录与受管绑定不一致")
        if bound_profile and profile_name and bound_profile != profile_name:
            raise LifecycleError(ErrorCode.PROFILE_AMBIGUOUS, "当前管理器只能管理已绑定的浏览器配置")
        return installation, select_profile(installation.user_data_dir, profile_name or bound_profile or None)

    def _build_automator(self, installation: ChromeInstallation, profile: ChromeProfile) -> Any:
        if self._automator_factory is not None:
            return self._automator_factory()
        return ChromeUiAutomator(installation, profile, UiaBackend())

    def _extension_source(self) -> Path:
        """Locate a signed offline release bundle, not an arbitrary unpacked tree."""
        candidates = []
        if getattr(sys, "frozen", False):
            candidates.append(Path(sys.executable).resolve().parent / "extension-release")
        candidates.append(self.data_dir / "extension-release")
        for candidate in candidates:
            if (candidate / "update-manifest.json").is_file() and (
                candidate / "update-manifest.sig"
            ).is_file():
                return candidate
        raise LifecycleError(ErrorCode.PACKAGE_SIGNATURE_INVALID, "no signed offline release bundle")

    def _verified_install_source(
        self, source_value: str, installation: ChromeInstallation, progress: Progress
    ) -> Path:
        """Authenticate release bytes before writing the managed extension or touching Chrome."""
        signed: VerifiedManifest | None
        package: Path | None
        if source_value:
            bundle = Path(source_value).absolute()
        else:
            try:
                bundle = self._extension_source()
            except LifecycleError:
                bundle = None
        if bundle is not None:
            assert_safe_ancestry(bundle)
            manifest_path = bundle / "update-manifest.json"
            signature_path = bundle / "update-manifest.sig"
            for item, limit in ((manifest_path, 256 * 1024), (signature_path, 64)):
                assert_regular_path(item)
                if not item.is_file() or item.stat().st_size > limit:
                    raise ValueError("签名发布产物大小无效")
            try:
                signed = verify_manifest(
                    manifest_path.read_bytes(), signature_path.read_bytes(), self._trust()
                )
            except (OSError, ValueError, TypeError) as error:
                raise LifecycleError(ErrorCode.PACKAGE_SIGNATURE_INVALID, str(error)) from error
            package = bundle / signed.manifest.packageName
        else:
            self._check()
            self._download(progress)
            signed, package = self._signed, self._package
            if signed is None or package is None:
                raise ValueError("暂无经过验证的正式发布")
        model = signed.manifest
        if (
            model.channel != self.settings()["channel"]
            or Version.parse(model.minDesktopVersion) > Version.parse(desktop_version())
            or chrome_version(installation.version) < chrome_version(model.minBrowserVersion)
            or model.minBackendVersion != "0.0.0"
            or model.migrationRequirements
            or not self.policy.policy().allows(model.version, self.device_id, model.rolloutPercentage)
        ):
            raise ValueError("发布版本、浏览器兼容性或迁移条件不满足")
        assert_safe_ancestry(package)
        if (
            not package.is_file()
            or package.stat().st_size != model.packageSize
            or digest_file(package) != model.sha256
        ):
            raise ValueError("安装包完整性校验失败")
        # Copy then verify the private staging copy; never extract bytes from a
        # mutable user-supplied path after its validation.
        stage = self.root / (".verified-" + uuid4().hex)
        check_target(self.root, stage)
        stage.mkdir()
        try:
            copied = stage / model.packageName
            shutil.copyfile(package, copied)
            if copied.stat().st_size != model.packageSize or digest_file(copied) != model.sha256:
                raise ValueError("安装包在复制时发生变化")
            extracted = stage / "extension"
            safe_extract(copied, extracted)
            manifest = extension_manifest(extracted)
            if manifest["version"] != model.manifestVersion or "patmail" not in manifest["name"].casefold():
                raise ValueError("安装包身份或版本与已签名发布不一致")
            return extracted
        except BaseException:
            shutil.rmtree(stage, ignore_errors=True)
            raise

    def _handshake_probe(self) -> dict[str, Any]:
        extension_id = self._bound_id() or self._installing_id
        snapshot = self._sessions.snapshot(extension_id) if extension_id else {}
        return dict(snapshot) if isinstance(snapshot, dict) else {}

    def _adopt_binding(
        self, report: InstallReport, profile: ChromeProfile, installation: ChromeInstallation
    ) -> None:
        """A completed install becomes the managed extension from now on."""
        if not report.extension_id or not report.install_path:
            return
        self.db.set_settings(
            {
                "binding": {
                    "path": report.install_path,
                    "extensionId": report.extension_id,
                    "profile": profile.directory_name,
                    "userDataDir": str(installation.user_data_dir),
                }
            }
        )
        self._native_status = {}
        # Keep the genuine just-established session after adopting its identity.

    @staticmethod
    def _describe_outcome(result: OperationResult) -> dict[str, Any]:
        """OperationResult plus employee-facing classification of its error."""
        outcome = result.describe()
        # Page state merges whole dictionaries: keep operation outcomes from
        # colliding with the ``status`` action's own keys.
        outcome["operationStatus"] = outcome.pop("status")
        if result.error is not None:
            info = error_info(result.error)
            outcome.update(
                {
                    "errorCode": result.error.value,
                    "userMessage": info.user_message,
                    "nextStep": info.next_step,
                    "retryable": info.retryable or result.retryable,
                    "error": info.user_message,
                }
            )
        else:
            outcome["message"] = "完成"
        return outcome

    @staticmethod
    def _classify_report(report: InstallReport) -> dict[str, Any]:
        """InstallReport plus employee-facing classification of its failure."""
        outcome = report.describe()
        # ``installStatus`` never collides with the ``status`` action keys.
        outcome["installStatus"] = outcome.pop("status")
        failing = next((step for step in report.steps if step.error is not None), None)
        if failing is not None and failing.error is not None:
            info = error_info(failing.error)
            message, next_step = info.user_message, info.next_step
            if failing.operation == "remove_extension" and failing.error in {
                ErrorCode.UI_SELECTOR_NOT_FOUND,
                ErrorCode.USER_CONFIRMATION_REQUIRED,
            }:
                message = "暂时无法确认 PatMail 的移除按钮，尚未清理扩展文件或通信组件。"
                next_step = (
                    "在目标 Chrome 用户配置打开 chrome://extensions/?id="
                    f"{report.extension_id}，检查 PatMail 后手动移除；"
                    "再回到管理器点卸载，完成剩余清理。"
                )
            if failing.error == ErrorCode.BUSINESS_ADMISSION_UNAVAILABLE:
                # Expose actionable categories, not WAL scopes or business IDs.
                detail = failing.diagnostics
                if "audit_unavailable:automation_jobs" in detail:
                    message = "当前扩展未提供自动化任务审核，无法安全卸载或更新。"
                    next_step = "请确认业务已结束，备份必要记录后使用修复版扩展，再重新检测。"
                elif "wal_pending:" in detail or "wal_unknown:" in detail:
                    message = "存在未完成或待核验的业务记录，本次操作已暂停。"
                    next_step = "请先到业务工作台核实处理结果，再重新操作；不要清除恢复记录。"
                elif "downloads_in_progress:" in detail or "automation_jobs_active:" in detail:
                    message = "扩展中仍有任务或下载未结束，本次操作已暂停。"
                    next_step = "等待任务结束或在工作台安全停止后再试。"
                elif "audit_changed:business_activity" in detail:
                    message = "审核期间有新的业务活动，本次操作已暂停。"
                    next_step = "停止发起新任务，等待当前活动结束后重试。"
            outcome.update(
                {
                    "errorCode": failing.error.value,
                    "userMessage": message,
                    "nextStep": next_step,
                    "retryable": info.retryable or failing.retryable,
                    "needsUser": report.needs_user,
                    "error": message,
                }
            )
        elif not report.ok:
            info = error_info(ErrorCode.INTERNAL_ERROR)
            outcome.update(
                {
                    "errorCode": info.code.value,
                    "userMessage": info.user_message,
                    "nextStep": info.next_step,
                    "retryable": info.retryable,
                    "needsUser": False,
                    "error": info.user_message,
                }
            )
        else:
            outcome["message"] = "安装完成" if report.status.value.startswith("COMPLETED") else "完成"
        return outcome

    def _browser_env(self) -> dict[str, Any]:
        """Employee-facing environment detection for the install guide.

        Technical noise (registry paths, digests, selectors) never lands
        here — the wizard shows whether an install is possible, where it
        would go, and what to do when it is not.
        """
        binding = self.settings().get("binding") or {}
        env: dict[str, Any] = {
            "found": False,
            "path": "",
            "version": "",
            "channel": "",
            "supported": False,
            "policyAllowed": False,
            "errorCode": "",
            "userMessage": "",
            "nextStep": "",
        }
        profiles_raw: list[ChromeProfile] = []
        installation: ChromeInstallation | None = None
        try:
            installation = discover_browser()
        except LifecycleError as error:
            info = error.info
            env.update(
                {"errorCode": info.code.value, "userMessage": info.user_message, "nextStep": info.next_step}
            )
            try:
                candidates = discover_installations()
            except Exception:  # discovery is best-effort context for the message
                candidates = []
            if candidates:
                item = candidates[0]
                env.update(
                    {
                        "found": True,
                        "path": str(item.exe_path),
                        "version": item.version,
                        "channel": item.channel,
                        "supported": item.supported,
                    }
                )
        if installation is not None:
            allowed = (
                not installation.policy.extension_install_blocked
                and installation.policy.developer_mode_allowed
            )
            env.update(
                {
                    "found": True,
                    "path": str(installation.exe_path),
                    "version": installation.version,
                    "channel": installation.channel,
                    "supported": installation.supported,
                    "policyAllowed": allowed,
                }
            )
            if not allowed:
                info = error_info(ErrorCode.BROWSER_POLICY_RESTRICTED)
                env.update(
                    {
                        "errorCode": info.code.value,
                        "userMessage": info.user_message,
                        "nextStep": info.next_step,
                    }
                )
            else:
                try:
                    profiles_raw = discover_profiles(installation.user_data_dir)
                except LifecycleError as error:
                    info = error.info
                    env.update(
                        {
                            "errorCode": info.code.value,
                            "userMessage": info.user_message,
                            "nextStep": info.next_step,
                        }
                    )
        target = next((item for item in profiles_raw if item.directory_name == binding.get("profile")), None)
        if target is None and len(profiles_raw) == 1:
            target = profiles_raw[0]
        trust_valid = False
        trust_keys: dict[str, Ed25519PublicKey] = {}
        try:
            trust_keys = self._trust()
            trust_valid = True
        except (OSError, ValueError, TypeError):
            trust_valid = False

        local_bundle_path = ""
        local_bundle_present = False
        local_bundle_verified = False
        package_error_code = ""
        package_user_message = ""
        package_next_step = ""
        try:
            bundle = self._extension_source()
            local_bundle_present = True
            local_bundle_path = str(bundle)
            if trust_valid:
                try:
                    assert_safe_ancestry(bundle)
                    manifest_path = bundle / "update-manifest.json"
                    signature_path = bundle / "update-manifest.sig"
                    for artifact, limit in ((manifest_path, 256 * 1024), (signature_path, 64)):
                        assert_regular_path(artifact)
                        if not artifact.is_file() or artifact.stat().st_size > limit:
                            raise ValueError("签名发布产物大小无效")
                    signed = verify_manifest(
                        manifest_path.read_bytes(), signature_path.read_bytes(), trust_keys
                    )
                    pkg = bundle / signed.manifest.packageName
                    assert_safe_ancestry(pkg)
                    if (
                        pkg.is_file()
                        and pkg.stat().st_size == signed.manifest.packageSize
                        and digest_file(pkg) == signed.manifest.sha256
                    ):
                        local_bundle_verified = True
                    else:
                        info = error_info(ErrorCode.PACKAGE_INTEGRITY_INVALID)
                        package_error_code = info.code.value
                        package_user_message = info.user_message
                        package_next_step = info.next_step
                except (OSError, ValueError, TypeError):
                    info = error_info(ErrorCode.PACKAGE_SIGNATURE_INVALID)
                    package_error_code = info.code.value
                    package_user_message = info.user_message
                    package_next_step = info.next_step
        except LifecycleError:
            local_bundle_present = False

        remote_available = self._release is not None
        if not trust_valid and not package_error_code:
            package_error_code = ErrorCode.PACKAGE_SIGNATURE_INVALID.value
            package_user_message = "尚未配置组织批准的发布公钥，暂时无法校验安装包。"
            package_next_step = "请联系技术支持配置发布公钥后点击「重新检测」。"
        package_available = trust_valid and (not local_bundle_present or local_bundle_verified)
        can_start_install = trust_valid and (
            local_bundle_verified or remote_available or not local_bundle_present
        )
        if local_bundle_present and not local_bundle_verified:
            can_start_install = False

        extension_id = str(binding.get("extensionId", ""))
        install_state: dict[str, Any] = {
            "installed": False,
            "version": "",
            "extensionId": extension_id,
            "enabled": False,
            "pinned": False,
            "path": str(binding.get("path", "")),
        }
        if extension_id and target is not None:
            record = find_managed(target.path, extension_id)
            if record is not None:
                install_state = {
                    "installed": True,
                    "version": record.version,
                    "extensionId": record.extension_id,
                    "enabled": record.enabled,
                    "pinned": record.pinned,
                    "path": record.path,
                }
        ready, readiness = self._install_readiness()
        return {
            "browserEnv": env,
            "profiles": [
                {
                    "directoryName": item.directory_name,
                    "displayName": item.display_name,
                    "isDefault": item.is_default,
                }
                for item in profiles_raw
            ],
            "targetProfile": (
                {"directoryName": target.directory_name, "displayName": target.display_name}
                if target is not None
                else None
            ),
            "packageSource": {
                "path": local_bundle_path,
                "ready": package_available,
                "trustValid": trust_valid,
                "localBundlePresent": local_bundle_present,
                "localBundleVerified": local_bundle_verified,
                "remoteAvailable": remote_available,
                "canStartInstall": can_start_install,
                "errorCode": package_error_code,
                "userMessage": package_user_message,
                "nextStep": package_next_step,
            },
            "installState": install_state,
            "installReady": ready,
            "installReadiness": readiness,
        }

    def _admission_required(self, binding: Mapping[str, Any]) -> bool:
        """Whether a repair/uninstall must first prove business quiescence.

        A bound extension with a live v2 session is always gated (fail-closed:
        a refusal blocks the operation). A legacy (v1) or disconnected
        extension cannot produce a proof at all, so demanding one would make
        it impossible to repair or remove; those are the escape hatches.
        Injected coordinators (tests, alternate wiring) stay fully gated.
        """
        if not binding:
            return False
        if not isinstance(self.coordinator, PollingBrowserCoordinator):
            return True
        return bool(self._sessions.snapshot(str(binding.get("extensionId", ""))))

    def _run_install(self, action: str, arguments: dict[str, object], progress: Progress) -> dict[str, Any]:
        if not self._install_lock.acquire(blocking=False):
            raise ValueError("已有安装事务正在运行")
        source: Path | None = None
        try:
            installation, profile = self._environment(str(arguments.get("profile", "")))
            try:
                source = self._verified_install_source(
                    str(arguments.get("source", "") or ""), installation, progress
                )
            except (ValueError, OSError, LifecycleError, httpx.HTTPError) as error:
                report = InstallReport()
                report.steps.append(
                    OperationResult.failure(
                        "verify_package",
                        error.code
                        if isinstance(error, LifecycleError)
                        else ErrorCode.PACKAGE_INTEGRITY_INVALID,
                        diagnostics=str(error),
                    )
                )
                return self._classify_report(report)
            binding = self.settings().get("binding") or {}
            expected = str(binding.get("extensionId", "")) or None
            identity = identify(source)
            final_id = (
                identity.extension_id
                if identity.source == "manifest-key"
                else extension_id_from_path(self.root / "current")
            )
            # A direct install or repair must not replace a different existing
            # tree outside the recoverable OTA switch transaction.
            target = self.root / "current"
            if target.exists() and tree_digest(target) != tree_digest(source):
                report = InstallReport()
                report.steps.append(
                    OperationResult.failure(
                        "prepare_package",
                        ErrorCode.RECOVERY_REQUIRED,
                        diagnostics="受管旧版本与签名发布内容不同，请使用更新中心的事务化更新或联系技术支持",
                    )
                )
                return self._classify_report(report)
            if not binding:
                self._sessions.invalidate()
                self._installing_id = final_id
            flow = InstallFlow(
                installation=installation,
                profile=profile,
                automator=self._build_automator(installation, profile),
                jobs=self._jobs,
                coordinator=self.coordinator if self._admission_required(binding) else None,
                handshake=self._handshake_probe,
                journal=self.db,
                observer=lambda event: progress(event),
            )
            auto_pin = arguments.get("pin", True) is not False
            report = flow.run(
                source,
                install_root=self.root,
                expected_extension_id=expected,
                require_pin=False,
                auto_pin=auto_pin,
            )
            outcome = self._classify_report(report)
            if report.ok:
                self._adopt_binding(report, profile, installation)
            return outcome
        finally:
            if (
                source is not None
                and source.parent.parent == self.root
                and source.parent.name.startswith(".verified-")
            ):
                shutil.rmtree(source.parent, ignore_errors=True)
            if self._installing_id and not self._bound_id():
                self._sessions.invalidate()
            self._installing_id = ""
            self._install_lock.release()

    def _run_uninstall(self, arguments: dict[str, object], progress: Progress) -> dict[str, Any]:
        if not self._install_lock.acquire(blocking=False):
            raise ValueError("已有安装或卸载事务正在运行")
        try:
            installation, profile = self._environment(str(arguments.get("profile", "")))
            binding = self.settings().get("binding") or {}
            extension_id = str(arguments.get("extension_id", "") or binding.get("extensionId", ""))
            if not re.fullmatch(r"[a-p]{32}", extension_id):
                raise ValueError("扩展 ID 无效")
            if not binding or extension_id != str(binding.get("extensionId", "")):
                raise ValueError("只能卸载管理器已绑定的 PatMail 扩展")
            # A single managed package can be used by other Chrome profiles. Do
            # not delete it or its global per-user host registration in that case.
            for other in discover_profiles(installation.user_data_dir):
                if other.directory_name != profile.directory_name and find_managed(
                    other.path, extension_id, strict=True
                ):
                    raise ValueError("其他浏览器配置仍使用此扩展；请先在对应配置中移除扩展")
            # Uninstall is the escape hatch for a legacy (protocol v1) or
            # disconnected extension: with no live v2 session there is no
            # business-quiescence proof to obtain, so demanding one would make
            # the extension impossible to remove. A live session that refuses
            # admission (writers active) still blocks the uninstall.
            flow = InstallFlow(
                installation=installation,
                profile=profile,
                automator=self._build_automator(installation, profile),
                jobs=self._jobs,
                coordinator=self.coordinator if self._admission_required(binding) else None,
                journal=self.db,
                observer=lambda event: progress(event),
            )
            # The stable install path lives under the manager's own root so the
            # OTA binding checks (``check_target``) and the first-install flow
            # agree on one whitelist — one root, one identity, one story.
            report = flow.uninstall(
                extension_id,
                install_root=self.root,
                remove_managed_package=Path(str(binding.get("path", ""))).resolve()
                == (self.root / "current").resolve(),
            )
            outcome = self._classify_report(report)
            # The uninstall flow can fail before touching disk; keep its
            # last actual stage for diagnosis without retaining UI trees,
            # WAL scopes, or other extension names.
            self.db.set_settings(
                {
                    "lastUninstallReport": {
                        "transactionId": report.transaction_id,
                        "status": report.status.value,
                        "steps": [
                            {
                                "operation": step.operation,
                                "status": step.status.value,
                                "error": step.error.value if step.error else "",
                                "confirm": step.evidence.get("confirm", ""),
                                "match": step.evidence.get("match", ""),
                                "cardCandidateCount": len(step.evidence.get("cardCandidates", [])),
                            }
                            for step in report.steps
                        ],
                    }
                }
            )
            if report.ok:
                self.db.set_settings({"binding": {}})
                self._native_status = {}
                self._sessions.invalidate()
            return outcome
        finally:
            self._install_lock.release()

    def _run_extension_op(self, action: str, arguments: dict[str, object]) -> dict[str, Any]:
        installation, profile = self._environment(str(arguments.get("profile", "")))
        extension_id = str(arguments.get("extension_id", "") or self._bound_id())
        if not re.fullmatch(r"[a-p]{32}", extension_id):
            raise ValueError("扩展 ID 无效")
        automator = self._build_automator(installation, profile)
        page = automator.launch_browser()
        if not page.ok:
            return self._describe_outcome(page)
        call = automator.enable_extension if action == "enable_extension" else automator.pin_extension
        return self._describe_outcome(call(extension_id))

    def _extension_state(self) -> dict[str, Any]:
        binding = self.settings().get("binding") or {}
        extension_id = str(binding.get("extensionId", ""))
        if not extension_id:
            return {"extensionState": {"installed": False}}
        try:
            installation, profile = self._environment()
        except LifecycleError as error:
            info = error.info
            return {
                "extensionState": {"installed": False},
                "error": info.user_message,
                "errorCode": info.code.value,
                "nextStep": info.next_step,
            }
        record = find_managed(profile.path, extension_id)
        if record is None:
            return {"extensionState": {"installed": False, "extensionId": extension_id}}
        return {"extensionState": {"installed": True, **record.describe()}}

    def invoke(
        self, action: str, arguments: dict[str, object], progress: Progress | None = None
    ) -> dict[str, object]:
        progress = progress or (lambda _: None)
        if action in {"settings", "load_settings"}:
            return self.settings()
        if action in {"save_settings", "configure_settings"}:
            return self.configure_settings(arguments)
        if action == "bind":
            path = check_target(self.root, Path(str(arguments["path"])))
            if path.name.startswith("."):
                raise ValueError("该目录保留给更新事务使用")
            extension_id = str(arguments["extension_id"])
            if not re.fullmatch(r"[a-p]{32}", extension_id):
                raise ValueError("扩展 ID 无效")
            manifest = extension_manifest(path)
            if "patmail" not in manifest["name"].casefold():
                raise ValueError("扩展名称与 PatMail 不匹配")
            self.db.set_settings({"binding": {"path": str(path), "extensionId": extension_id}})
            self._native_status = {}
            self._sessions.invalidate()
            return self.invoke("status", {}, progress)
        if action in {"status", "list_browsers", "inspect_extension", "security", "services"}:
            from time import monotonic

            settings = self.settings()
            binding = settings.get("binding")
            manifest = extension_manifest(self._target()) if binding and self._target().is_dir() else {}
            status = self._native_status
            native = self._sessions.snapshot(str(binding["extensionId"])) if binding else {}
            connected = monotonic() - float(str(status.get("received", "-1000"))) < 180
            if connected and not native:
                native = {"runningVersion": status["extensionVersion"], "protocolVersion": 1}
            ready, readiness = self._install_readiness()
            return {
                "status": "管理器运行中",
                "version": manifest.get("version", ""),
                "path": str(self.root),
                **native,
                "desktopVersion": desktop_version(),
                "installReady": ready,
                "installReadiness": readiness,
                "browser": (
                    f"已握手 · {native['runningVersion']} · {'准入前置已就绪' if ready else '准入前置未满足'}"
                )
                if native
                else "尚未收到已绑定扩展的握手",
                "binding": binding,
                "manifest": manifest,
                "latestVersion": str(self._release.version) if self._release else "",
                "pending": self.db.pending(),
                "settings": settings,
            }
        if action in {"list_logs", "logs"}:
            entries = self.db.events()
            return {
                "logs": [
                    {**entry, "timestamp": entry["created_at"], "message": entry["detail"] or entry["state"]}
                    for entry in entries
                ]
            }
        if action in {"history", "list_history"}:
            return {"history": self.db.history()}
        if action == "auto_cycle":
            return self._auto_cycle(progress)
        if action == "check_updates":
            return self._check()
        if action == "download":
            return self._download(progress)
        if action in {"cancel_task", "pause_download"}:
            self.cancel()
            return {"message": "已请求停止下载"}
        if action == "recover":
            return {"recovery": self._engine(progress).recover()}
        if action == "rollback":
            if arguments.get("authorized") is not True:
                raise ValueError("请选择历史版本并明确授权回滚")
            state = self._engine(progress).rollback(self._target(), int(str(arguments["id"])))
            return {"state": state.value, "message": state.value}
        if action == "install_update":
            target = self._target()
            if self._signed is None or self._package is None:
                self._download(progress)
            signed, package = self._signed, self._package
            if signed is None or package is None:
                raise RuntimeError("暂无已校验更新包")
            report = getattr(self.coordinator, "browser_version", None)
            if not callable(report) or chrome_version(str(report())) < chrome_version(
                signed.manifest.minBrowserVersion
            ):
                raise ValueError("无法确认当前浏览器版本符合签名清单要求")
            state = self._engine(progress).install(target, package, signed)
            self.policy.report(
                UpdateOutcome(
                    self.device_id, signed.manifest.version, state.value, state.value == "COMMITTED"
                )
            )
            return {"state": state.value, "message": state.value}
        if action == "browser_env":
            return self._browser_env()
        if action == "extension_state":
            return self._extension_state()
        if action in {"install_extension", "repair_extension"}:
            return self._run_install(action, arguments, progress)
        if action == "uninstall_extension":
            return self._run_uninstall(arguments, progress)
        if action in {"enable_extension", "pin_extension"}:
            return self._run_extension_op(action, arguments)
        raise ValueError(f"不支持的操作：{action}")
