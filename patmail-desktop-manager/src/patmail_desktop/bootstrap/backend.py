import base64
import hashlib
import json
import re
from collections.abc import Callable, Mapping
from pathlib import Path
from threading import Event, Lock
from typing import Any
from uuid import uuid4

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from semver import Version

from patmail_desktop.application.transaction import TransactionEngine
from patmail_desktop.domain.models import BrowserCoordinator
from patmail_desktop.domain.policy import LocalPolicyProvider, PolicyProvider, UpdateOutcome
from patmail_desktop.infrastructure.credentials import github_token
from patmail_desktop.infrastructure.downloads import DownloadManager, https_asset
from patmail_desktop.infrastructure.native_sessions import NativeSessions, PollingBrowserCoordinator
from patmail_desktop.infrastructure.persistence import Repository
from patmail_desktop.infrastructure.releases import GitHubReleaseProvider, Release
from patmail_desktop.infrastructure.security import (
    MAX_PACKAGE,
    VerifiedManifest,
    check_target,
    chrome_version,
    digest_file,
    extension_manifest,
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
    "theme": "dark",
}


class DisconnectedBrowser:
    def prepare(self) -> None:
        raise ConnectionError("浏览器尚未证明业务准入已关闭且现有任务已结束")

    def reload(self) -> None:
        raise ConnectionError("Native Messaging 未连接")

    def healthy(self, version: str) -> bool:
        return False

    def restore(self) -> None:
        return


class DesktopBackend:
    def __init__(
        self,
        data_dir: Path,
        coordinator: BrowserCoordinator | None = None,
        policy: PolicyProvider | None = None,
    ) -> None:
        self.data_dir = data_dir.absolute()
        self.root = self.data_dir / "extensions"
        self.root.mkdir(parents=True, exist_ok=True)
        self.db = Repository(self.data_dir / "manager.sqlite3")
        self.policy = policy or LocalPolicyProvider()
        self.device_id = str(self.db.settings().get("deviceId") or uuid4().hex)
        self.db.set_settings({"deviceId": self.device_id})
        self._sessions = NativeSessions()
        self.coordinator = coordinator or PollingBrowserCoordinator(self._sessions, self._bound_id)
        self._release: Release | None = None
        self._etag: str | None = None
        self._source: tuple[str, ...] = ()
        self._cancel = Event()
        self._download_lock = Lock()
        self._signed: VerifiedManifest | None = None
        self._package: Path | None = None
        self._native_status: dict[str, object] = {}

    def _bound_id(self) -> str:
        binding = self.settings().get("binding") or {}
        return str(binding.get("extensionId", ""))

    def native_message(self, request: Mapping[str, Any]) -> dict[str, Any]:
        binding = self.settings().get("binding", {})
        if not binding or request.get("extensionId") != binding.get("extensionId"):
            return {"ok": False, "error": "extension_not_bound"}
        if request.get("protocolVersion") == 2:
            received = request.get("payload")
            if not isinstance(received, dict):
                return {"ok": False, "error": "invalid_payload"}
            return self._sessions.receive(
                str(binding["extensionId"]), str(request.get("command", "")), received
            )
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
        if not path.is_file() or path.stat().st_size > 16_384:
            raise ValueError("尚未配置组织批准的发布公钥")
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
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
            DownloadManager(max_bytes=MAX_PACKAGE).download(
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
            return {
                "status": "管理器运行中",
                "version": manifest.get("version", ""),
                "path": str(self.root),
                **native,
                "desktopVersion": desktop_version(),
                "installReady": False,
                "browser": f"已握手 · {native['runningVersion']} · 业务准入未验证"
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
        raise ValueError(f"不支持的操作：{action}")
