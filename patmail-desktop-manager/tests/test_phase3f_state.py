"""Phase 3F P0 behavioral state tests for DesktopViewModel & LifecycleStore."""

from __future__ import annotations

from threading import Event
from typing import Any

from patmail_desktop.presentation.viewmodels.desktop import DesktopViewModel

EXT_ID = "fjebabccpolmbnnnjicpofgeegfbmcbi"


class StatefulFakeBackend:
    def __init__(self) -> None:
        self.installed = False
        self.enabled = False
        self.pinned = False
        self.connected = False
        self.bound_profile = ""
        self.package_valid = True
        self.install_ready = False
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.next_install_outcome: dict[str, Any] | None = None

    def invoke(self, action: str, arguments: dict[str, object], progress: Any) -> dict[str, Any]:
        self.calls.append((action, dict(arguments)))
        if action == "browser_env":
            return {
                "browserEnv": {
                    "found": True,
                    "version": "131.0.6778.86",
                    "channel": "stable",
                    "supported": True,
                    "policyAllowed": True,
                    "errorCode": "",
                    "userMessage": "",
                    "nextStep": "",
                },
                "profiles": [
                    {"directoryName": "Default", "displayName": "个人", "isDefault": True},
                    {"directoryName": "Profile 1", "displayName": "工作", "isDefault": False},
                ],
                "targetProfile": (
                    {"directoryName": self.bound_profile, "displayName": "工作"}
                    if self.bound_profile
                    else {"directoryName": "Profile 1", "displayName": "工作"}
                ),
                "packageSource": {
                    "path": "C:/pkg" if self.package_valid else "",
                    "ready": self.package_valid,
                    "trustValid": self.package_valid,
                    "localBundlePresent": True,
                    "localBundleVerified": self.package_valid,
                    "remoteAvailable": False,
                    "canStartInstall": self.package_valid,
                    "errorCode": "" if self.package_valid else "PACKAGE_SIGNATURE_INVALID",
                    "userMessage": "" if self.package_valid else "扩展包的发布签名无效，已阻止安装。",
                    "nextStep": "" if self.package_valid else "请重新获取签名安装包。",
                },
                "installState": {
                    "installed": self.installed,
                    "version": "2.0.2" if self.installed else "",
                    "extensionId": EXT_ID if self.installed else "",
                    "enabled": self.enabled,
                    "pinned": self.pinned,
                    "path": "C:/ext/current" if self.installed else "",
                },
                "installReady": self.install_ready,
                "installReadiness": [] if self.install_ready else ["已绑定扩展尚未建立有效会话"],
            }
        if action == "extension_state":
            if not self.installed:
                return {"extensionState": {"installed": False}}
            return {
                "extensionState": {
                    "installed": True,
                    "extensionId": EXT_ID,
                    "name": "PatMail",
                    "version": "2.0.2",
                    "enabled": self.enabled,
                    "pinned": self.pinned,
                    "path": "C:/ext/current",
                }
            }
        if action == "status":
            return {
                "status": "管理器运行中",
                "desktopVersion": "0.3.0",
                "version": "2.0.2" if self.installed else "",
                "runningVersion": "2.0.2" if (self.installed and self.connected) else "",
                "binding": (
                    {
                        "extensionId": EXT_ID,
                        "path": "C:/ext/current",
                        "profile": self.bound_profile or "Profile 1",
                    }
                    if self.installed
                    else {}
                ),
                "installReady": self.install_ready,
                "installReadiness": [] if self.install_ready else ["已绑定扩展尚未建立有效会话"],
                "latestVersion": "2.0.2",
                "pending": [],
                "settings": {"theme": "light", "channel": "stable"},
            }
        if action == "install_extension":
            if self.next_install_outcome is not None:
                outcome = self.next_install_outcome
                self.next_install_outcome = None
                return outcome
            self.installed = True
            self.enabled = True
            self.pinned = bool(arguments.get("pin", True))
            self.connected = True
            self.bound_profile = str(arguments.get("profile") or "Profile 1")
            progress(
                {
                    "event": "step",
                    "index": 0,
                    "operation": "prepare_package",
                    "status": "SUCCESS",
                    "phase": "SUCCEEDED",
                }
            )
            progress(
                {
                    "event": "step",
                    "index": 1,
                    "operation": "verify_extension",
                    "status": "SUCCESS",
                    "phase": "SUCCEEDED",
                }
            )
            return {
                "installStatus": "COMPLETED",
                "extensionId": EXT_ID,
                "installPath": "C:/ext/current",
                "transactionId": "tx-1",
                "message": "安装完成",
                "steps": [
                    {"operation": "prepare_package", "status": "SUCCESS"},
                    {"operation": "verify_extension", "status": "SUCCESS"},
                ],
            }
        if action == "uninstall_extension":
            self.installed = False
            self.enabled = False
            self.pinned = False
            self.connected = False
            self.bound_profile = ""
            return {
                "installStatus": "COMPLETED",
                "extensionId": EXT_ID,
                "message": "卸载完成",
                "steps": [{"operation": "remove_extension", "status": "SUCCESS"}],
            }
        if action == "enable_extension":
            self.enabled = True
            return {"operationStatus": "SUCCESS", "message": "完成"}
        if action == "pin_extension":
            self.pinned = True
            return {"operationStatus": "SUCCESS", "message": "完成"}
        if action in {"history", "list_logs", "inspect_extension"}:
            return {action: []}
        return {"message": "完成"}


def test_p0_1_and_2_install_refreshes_real_state_and_prevents_reinstall(qtbot) -> None:
    backend = StatefulFakeBackend()
    vm = DesktopViewModel(backend)
    try:
        vm.run("browser_env")
        qtbot.waitUntil(lambda: vm.lifecycle.environmentChecked)
        assert vm.lifecycle.canInstall is True
        assert vm.lifecycle.isInstalled is False

        vm.runWith("install_extension", {"source": "", "profile": "Profile 1"})
        qtbot.waitUntil(
            lambda: vm.lifecycle.isInstalled and vm.lifecycle.connectionStatus == "connected", timeout=2000
        )
        assert vm.lifecycle.installedVersion == "2.0.2"
        assert vm.lifecycle.canInstall is False, "already installed extension must not be installable again"
        assert vm.lifecycle.healthStatus == "ok"
        # Real read-back refreshes happened after install.
        after_install_actions = [a for a, _ in backend.calls]
        assert "browser_env" in after_install_actions[after_install_actions.index("install_extension") + 1 :]
        assert (
            "extension_state" in after_install_actions[after_install_actions.index("install_extension") + 1 :]
        )
    finally:
        vm.close()


def test_p0_3_uninstall_clears_binding_and_syncs_all_sections(qtbot) -> None:
    backend = StatefulFakeBackend()
    backend.installed = True
    backend.enabled = True
    backend.pinned = True
    backend.connected = True
    backend.bound_profile = "Profile 1"
    vm = DesktopViewModel(backend)
    try:
        vm.run("browser_env")
        vm.run("status")
        qtbot.waitUntil(lambda: vm.lifecycle.isInstalled and vm.lifecycle.extensionId == EXT_ID)

        vm.runWith("uninstall_extension", {"profile": "Profile 1", "extension_id": EXT_ID})
        qtbot.waitUntil(lambda: not vm.lifecycle.isInstalled and vm.lifecycle.extensionId == "", timeout=2000)
        assert vm.lifecycle.installedVersion == ""
        assert vm.lifecycle.connectionStatus == "disconnected"
        assert vm.section(0).values.get("installState", {}).get("installed") is False
        assert vm.section(1).values.get("extensionState", {}).get("installed") is False
    finally:
        vm.close()


def test_p0_4_enable_and_pin_trigger_immediate_redetect(qtbot) -> None:
    backend = StatefulFakeBackend()
    backend.installed = True
    backend.enabled = False
    backend.pinned = False
    vm = DesktopViewModel(backend)
    try:
        vm.run("extension_state")
        qtbot.waitUntil(lambda: vm.lifecycle.extensionEnabled == "false")

        vm.runWith("enable_extension", {"extension_id": EXT_ID})
        qtbot.waitUntil(lambda: vm.lifecycle.extensionEnabled == "true", timeout=2000)
        assert vm.lifecycle.extensionPinned == "false"

        vm.runWith("pin_extension", {"extension_id": EXT_ID})
        qtbot.waitUntil(lambda: vm.lifecycle.extensionPinned == "true", timeout=2000)
    finally:
        vm.close()


def test_p0_5_previous_failure_does_not_pollute_next_success(qtbot) -> None:
    backend = StatefulFakeBackend()
    backend.next_install_outcome = {
        "installStatus": "FAILED",
        "errorCode": "UI_SELECTOR_NOT_FOUND",
        "userMessage": "暂时无法定位浏览器中的操作入口。",
        "nextStep": "请保持扩展管理页面打开后重试。",
        "error": "暂时无法定位浏览器中的操作入口。",
        "steps": [
            {"operation": "load_unpacked_extension", "status": "FAILED", "error": "UI_SELECTOR_NOT_FOUND"}
        ],
    }
    vm = DesktopViewModel(backend)
    try:
        vm.runWith("install_extension", {"source": "", "profile": "Profile 1"})
        qtbot.waitUntil(
            lambda: vm.lifecycle.operationResult.get("errorCode") == "UI_SELECTOR_NOT_FOUND", timeout=2000
        )

        # Next successful install must clear stale errorCode / userMessage / nextStep.
        vm.runWith("install_extension", {"source": "", "profile": "Profile 1"})
        qtbot.waitUntil(lambda: vm.lifecycle.operationResult.get("ok") is True, timeout=2000)
        res = vm.lifecycle.operationResult
        assert res.get("errorCode", "") == ""
        assert res.get("nextStep", "") == ""
        assert res.get("userMessage") == "安装完成"
    finally:
        vm.close()


def test_p0_6_profile_selection_and_freeze_during_install(qtbot) -> None:
    backend = StatefulFakeBackend()
    vm = DesktopViewModel(backend)
    try:
        vm.run("browser_env")
        qtbot.waitUntil(lambda: vm.lifecycle.environmentChecked)
        # Default must follow target/bound profile (Profile 1), not blindly index 0 (Default).
        assert vm.lifecycle.selectedProfile == "Profile 1"

        vm.selectProfile("Default")
        assert vm.lifecycle.selectedProfile == "Default"
        vm.runWith("install_extension", {"source": ""})
        qtbot.waitUntil(lambda: vm.lifecycle.isInstalled, timeout=2000)
        install_call = next(args for action, args in backend.calls if action == "install_extension")
        assert install_call["profile"] == "Default"
    finally:
        vm.close()


def test_p0_7_and_10_page_switch_preserves_running_task_and_busy_state(qtbot) -> None:
    started = Event()
    release = Event()

    class SlowBackend(StatefulFakeBackend):
        def invoke(self, action, arguments, progress):
            if action == "install_extension":
                started.set()
                release.wait(3)
            return super().invoke(action, arguments, progress)

    vm = DesktopViewModel(SlowBackend())
    try:
        vm.runWith("install_extension", {"source": "", "profile": "Profile 1"})
        qtbot.waitUntil(started.is_set)
        assert vm.busy is True
        assert vm.lifecycle.hasActiveTask is True
        assert vm.lifecycle.currentOperation == "install_extension"

        # Switching pages / issuing reads must NOT clear busy or active task.
        vm.refreshPage(1)
        vm.refreshPage(2)
        assert vm.busy is True
        assert vm.lifecycle.currentOperation == "install_extension"
        assert vm.lifecycle.frozenProfile == "Profile 1"
        vm.selectProfile("Default")
        assert vm.lifecycle.selectedProfile == "Profile 1", "profile must stay frozen during active install"
    finally:
        release.set()
        vm.close()


def test_p0_8_stale_async_read_does_not_overwrite_newer_state(qtbot) -> None:
    vm = DesktopViewModel(StatefulFakeBackend())
    try:
        # Simulate two reads where the older request_id arrives after the newer one.
        vm._generation["status"] = 10
        vm._pending_actions["status"] = 1
        vm._on_finished("status", {"version": "9.9.9", "desktopVersion": "0.3.0"}, 10)
        assert vm.lifecycle.installedVersion == "9.9.9"

        # Now stale request_id 5 returns an older version — must be ignored!
        vm._on_finished("status", {"version": "0.0.1", "desktopVersion": "0.1.0"}, 5)
        assert vm.lifecycle.installedVersion == "9.9.9"
    finally:
        vm.close()


def test_p0_9_handshake_failure_shows_warning_not_full_success(qtbot) -> None:
    backend = StatefulFakeBackend()
    backend.installed = True
    backend.enabled = True
    backend.pinned = True
    backend.connected = False
    vm = DesktopViewModel(backend)
    try:
        vm.run("browser_env")
        vm.run("status")
        qtbot.waitUntil(lambda: vm.lifecycle.connectionStatus == "disconnected")
        assert vm.lifecycle.healthStatus == "warning"
        assert vm.lifecycle.overallSummary == "桌面通信未验证"
    finally:
        vm.close()


def test_p0_11_signature_failure_blocks_install(qtbot) -> None:
    backend = StatefulFakeBackend()
    backend.package_valid = False
    vm = DesktopViewModel(backend)
    try:
        vm.run("browser_env")
        qtbot.waitUntil(lambda: vm.lifecycle.environmentChecked)
        assert vm.lifecycle.packageStatus == "error"
        assert vm.lifecycle.canInstall is False
        assert vm.lifecycle.packageErrorCode == "PACKAGE_SIGNATURE_INVALID"
    finally:
        vm.close()


def test_p0_12_admission_failure_keeps_update_gate_closed(qtbot) -> None:
    backend = StatefulFakeBackend()
    backend.installed = True
    backend.enabled = True
    backend.pinned = True
    backend.install_ready = False
    vm = DesktopViewModel(backend)
    try:
        vm.run("status")
        qtbot.waitUntil(lambda: vm.lifecycle.desktopVersion == "0.3.0")
        assert vm.lifecycle.updateReady is False
        assert len(vm.lifecycle.updateReadinessReasons) > 0
    finally:
        vm.close()
