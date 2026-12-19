import shutil
from collections.abc import Callable
from pathlib import Path
from typing import Any
from uuid import uuid4

from filelock import FileLock
from semver import Version

from patmail_desktop.domain.models import BROWSER_TOUCHED_STATES, BrowserCoordinator, UpdateState
from patmail_desktop.infrastructure.persistence import Repository
from patmail_desktop.infrastructure.security import (
    VerifiedManifest,
    assert_regular_path,
    check_target,
    chrome_version,
    digest_file,
    extension_manifest,
    permission_differences,
    safe_extract,
    tree_digest,
)


class TransactionEngine:
    def __init__(
        self,
        db: Repository,
        root: Path,
        browser: BrowserCoordinator,
        *,
        fault: Callable[[str], None] | None = None,
        retain: int = 3,
        progress: Callable[[UpdateState], None] | None = None,
    ) -> None:
        self.db, self.root, self.browser = db, root.absolute(), browser
        self.fault = fault
        self.progress = progress
        self.retain = max(3, retain)
        self.lock = FileLock(self.root / ".patmail-update.lock", timeout=0)

    def _save(self, row: dict[str, Any], state: UpdateState, detail: str = "") -> None:
        self.db.save(row, state, detail)
        if self.progress:
            self.progress(state)

    def _fault(self, name: str) -> None:
        if self.fault:
            self.fault(name)

    def install(self, path: Path, package: Path, signed: VerifiedManifest) -> UpdateState:
        target = check_target(self.root, path)
        manifest = signed.manifest
        with self.lock:
            if self.db.pending():
                raise ValueError("请先恢复未结束的更新事务")
            if self.db.failed_release(target, manifest.version, manifest.sha256):
                raise ValueError("此版本已因健康检查失败而隔离")
            known = self.db.release_digests(target, manifest.version)
            if known and known != {manifest.sha256}:
                raise ValueError("拒绝替换已验证版本的包体")
            assert_regular_path(package)
            if package.stat().st_size != manifest.packageSize or digest_file(package) != manifest.sha256:
                raise ValueError("安装前包体完整性校验失败")
            old = extension_manifest(target)
            current = self.db.current(target)
            current_version = (
                Version.parse(current["version"]) if current else Version(*chrome_version(old["version"])[:3])
            )
            version = Version.parse(manifest.version)
            if version <= current_version or chrome_version(manifest.manifestVersion) <= chrome_version(
                old["version"]
            ):
                raise ValueError("拒绝降级、同版本重装或非递增的浏览器版本")
            old_digest = tree_digest(target)
            if current and current["digest"] != old_digest:
                raise ValueError("已安装扩展与事务数据库不一致")
            key = uuid4().hex
            stage = self.root / f".staging-{key}"
            row = {
                "id": key,
                "target": str(target),
                "stage": str(stage),
                "backup": str(self.root / f".backup-{key}"),
                "rejected": str(self.root / f".rejected-{key}"),
                "old_version": old["version"],
                "old_digest": old_digest,
                "old_semver": current["version"] if current else "",
                "version": manifest.version,
                "runtime_version": manifest.manifestVersion,
                "channel": manifest.channel,
                "size": manifest.packageSize,
                "notes": manifest.releaseNotes,
                "package_digest": manifest.sha256,
            }
            self._save(row, UpdateState.STAGING)
            try:
                safe_extract(package, stage)
                new = extension_manifest(stage)
                if new["version"] != manifest.manifestVersion or old.get("key") != new.get("key"):
                    raise ValueError("扩展身份或版本与签名清单不匹配")
                differences = permission_differences(old, new)
                if differences:
                    raise ValueError("需人工审查权限变更：" + "，".join(differences))
                row["new_digest"] = tree_digest(stage)
            except Exception:
                self._discard(stage)
                self._save(row, UpdateState.FAILED, "更新包 staging 失败")
                raise
            return self._switch(row)

    def rollback(self, path: Path, version_id: int) -> UpdateState:
        target = check_target(self.root, path)
        with self.lock:
            if self.db.pending():
                raise ValueError("请先恢复未结束的更新事务")
            historical = next(
                (v for v in self.db.history() if v["id"] == version_id and v["target"] == str(target)), None
            )
            current = self.db.current(target)
            old_digest = tree_digest(target)
            if not historical or not historical["backup"] or not current or current["digest"] != old_digest:
                raise ValueError("历史版本不可安全恢复")
            source = self._owned(historical["backup"], ".backup-")
            if tree_digest(source) != historical["digest"]:
                raise ValueError("历史版本与已验证摘要不一致")
            old, new = extension_manifest(target), extension_manifest(source)
            if old.get("key") != new.get("key") or permission_differences(old, new):
                raise ValueError("历史版本涉及权限或身份变化")
            key = uuid4().hex
            stage = self.root / f".staging-{key}"
            row = {
                "id": key,
                "target": str(target),
                "stage": str(stage),
                "backup": str(self.root / f".backup-{key}"),
                "rejected": str(self.root / f".rejected-{key}"),
                "source": str(source),
                "old_version": old["version"],
                "old_digest": old_digest,
                "old_semver": current["version"],
                "version": historical["version"],
                "runtime_version": new["version"],
                "new_digest": historical["digest"],
                "channel": historical["channel"],
                "size": historical["size"],
                "notes": historical["notes"],
            }
            self._save(row, UpdateState.STAGING)
            try:
                shutil.copytree(source, stage)
                if tree_digest(stage) != historical["digest"]:
                    raise ValueError("历史版本 staging 摘要校验失败")
            except Exception:
                self._discard(stage)
                self._save(row, UpdateState.FAILED, "历史版本 staging 失败")
                raise
            return self._switch(row)

    def _switch(self, row: dict[str, Any]) -> UpdateState:
        target = check_target(self.root, Path(row["target"]))
        backup = self._owned(row["backup"], ".backup-")
        stage = self._owned(row["stage"], ".staging-")
        self._save(row, UpdateState.WAITING_FOR_IDLE)
        try:
            self.browser.prepare(row["id"])
            if tree_digest(target) != row["old_digest"] or tree_digest(stage) != row["new_digest"]:
                raise ValueError("等待期间扩展目录内容发生变化")
            self._save(row, UpdateState.BACKING_UP)
            target.rename(backup)
            self._fault("after_backup")
            self._save(row, UpdateState.INSTALLING)
            stage.rename(target)
            self._fault("after_install")
            if tree_digest(target) != row["new_digest"]:
                raise ValueError("目录切换后摘要不一致")
            self._save(row, UpdateState.RELOADING)
            self.browser.reload(row["id"])
            self._save(row, UpdateState.HEALTH_CHECKING)
            if not self._health(row, "runtime_version"):
                raise RuntimeError("新版运行健康检查失败")
            self.db.commit(row)
        except Exception:
            stored = next((r["state"] for r in self.db.pending() if r["id"] == row["id"]), None)
            if stored == UpdateState.WAITING_FOR_IDLE:
                self._discard(stage)
                self._save(row, UpdateState.FAILED, "业务准入或目录一致性检查失败")
                raise
            if stored is None:
                raise
            return self._restore_disk(row)
        finally:
            self._release(row["id"])
        if self.progress:
            self.progress(UpdateState.COMMITTED)
        self._prune(row)
        return UpdateState.COMMITTED

    def _health(self, row: dict[str, Any], version_field: str) -> bool:
        version = str(row[version_field])
        try:
            healthy = self.browser.healthy(version)
        except Exception:
            healthy = False
        self.db.health(row["id"], version, healthy)
        return healthy

    def _restore_disk(self, row: dict[str, Any]) -> UpdateState:
        self._save(row, UpdateState.ROLLING_BACK)
        try:
            target = check_target(self.root, Path(row["target"]))
            backup = self._owned(row["backup"], ".backup-")
            rejected = self._owned(row["rejected"], ".rejected-")
            digest = tree_digest(target)
            if digest != row["old_digest"]:
                if tree_digest(backup) != row["old_digest"]:
                    raise ValueError("旧版本备份摘要不匹配")
                if digest is not None:
                    if digest != row.get("new_digest") or rejected.exists():
                        raise ValueError("当前目录与事务记录不一致")
                    target.rename(rejected)
                backup.rename(target)
                self._fault("after_restore")
            if tree_digest(target) != row["old_digest"]:
                raise ValueError("文件恢复后摘要不一致")
            self._discard(self._owned(row["stage"], ".staging-"))
            try:
                self.browser.reload(row["id"])
            except Exception:
                # The operator may have already manually reloaded during recovery.
                pass
            if self._health(row, "old_version"):
                self._save(row, UpdateState.ROLLED_BACK)
                return UpdateState.ROLLED_BACK
        except Exception:
            self._save(row, UpdateState.RECOVERY_REQUIRED, "无法自动确认旧版本目录或运行状态")
            return UpdateState.RECOVERY_REQUIRED
        self._save(row, UpdateState.RECOVERY_REQUIRED, "旧文件已恢复，等待浏览器重新加载和健康确认")
        return UpdateState.RECOVERY_REQUIRED

    def recover(self) -> list[UpdateState]:
        check_target(self.root, self.root / ".recovery-probe")
        with self.lock:
            states = []
            for row in self.db.pending():
                if row.get("kind") == "install":
                    states.append(self._recover_install(row))
                    continue
                if row["state"] in (UpdateState.STAGING, UpdateState.WAITING_FOR_IDLE):
                    self._discard(self._owned(row["stage"], ".staging-"))
                    self._save(row, UpdateState.FAILED, "目录切换前中断")
                    self._release(row["id"])
                    states.append(UpdateState.FAILED)
                else:
                    try:
                        self.browser.prepare(row["id"])
                    except Exception:
                        # Recovery may proceed without a worker only when its absence is explicit.
                        if not bool(getattr(self.browser, "recovery_without_worker", False)):
                            self._save(row, UpdateState.RECOVERY_REQUIRED, "等待浏览器确认准入")
                            states.append(UpdateState.RECOVERY_REQUIRED)
                            continue
                    try:
                        states.append(self._restore_disk(row))
                    finally:
                        self._release(row["id"])
            return states

    def _recover_install(self, row: dict[str, Any]) -> UpdateState:
        """Close an interrupted first-install honestly, never by guess.

        Before the browser is involved nothing was loaded — the run is
        failed (re-running the install re-proves the machine state). Once
        browser steps began, the profile may already carry the extension:
        that row waits for a repair run instead of pretending otherwise.
        """
        cleaned = {key: value for key, value in row.items() if key != "state"}
        target = cleaned.get("target")
        if isinstance(target, str):
            self._discard_install_debris(Path(target))
        if str(row.get("state", "")) in BROWSER_TOUCHED_STATES:
            self._save(
                cleaned,
                UpdateState.RECOVERY_REQUIRED,
                "安装在浏览器介入后中断；请运行修复安装以重新核实",
            )
            return UpdateState.RECOVERY_REQUIRED
        self._save(cleaned, UpdateState.FAILED, "安装在浏览器介入前中断；重新运行安装即可")
        return UpdateState.FAILED

    @staticmethod
    def _discard_install_debris(target: Path) -> None:
        """Remove staging leftovers a crashed install may have abandoned."""
        try:
            siblings = list(target.parent.iterdir())
        except OSError:
            return
        for entry in siblings:
            if entry.name.startswith((".stage-", ".replaced-")):
                TransactionEngine._discard(entry)

    def _release(self, transaction_id: str) -> None:
        try:
            self.browser.restore(transaction_id)
        except Exception:
            # Disconnected workers must release their gate by a bounded lease.
            pass

    def _owned(self, name: str, prefix: str) -> Path:
        path = check_target(self.root, Path(name))
        suffix = path.name.removeprefix(prefix)
        if suffix == path.name or len(suffix) != 32 or any(c not in "0123456789abcdef" for c in suffix):
            raise ValueError("工作目录名称无效")
        return path

    @staticmethod
    def _discard(path: Path) -> None:
        assert_regular_path(path, missing_ok=True)
        if path.exists():
            shutil.rmtree(path)

    def _prune(self, row: dict[str, Any]) -> None:
        source = row.get("source")
        disposable = []
        if source:
            disposable.append(source)
        history = [v for v in self.db.history() if v["target"] == row["target"] and v["backup"]]
        for version in history[self.retain :]:
            try:
                self._discard(self._owned(version["backup"], ".backup-"))
                self.db.forgotten_backup(version["id"])
            except (OSError, ValueError):
                continue
        for path in disposable:
            try:
                self._discard(self._owned(path, ".backup-"))
            except (OSError, ValueError):
                continue
