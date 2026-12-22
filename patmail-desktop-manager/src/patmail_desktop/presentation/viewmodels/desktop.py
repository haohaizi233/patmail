from __future__ import annotations

import json
import re
from collections.abc import Callable
from typing import Any

from PySide6.QtCore import Property, QIODevice, QObject, QSaveFile, QThread, QTimer, QUrl, Signal, Slot
from PySide6.QtGui import QGuiApplication

READS = frozenset(
    {
        "status",
        "services",
        "security",
        "history",
        "list_logs",
        "settings",
        "inspect_extension",
        "browser_env",
        "extension_state",
    }
)
PAGES = ("status", "inspect_extension", "status", "history", "services", "security", "list_logs", "settings")
LIFECYCLE_ACTIONS = frozenset(
    {
        "install_extension",
        "repair_extension",
        "uninstall_extension",
        "enable_extension",
        "pin_extension",
        "extension_state",
        "browser_env",
    }
)
INSTALL_ACTIONS = frozenset({"install_extension", "repair_extension", "uninstall_extension"})
UPDATE_ACTIONS = frozenset(
    {"check_updates", "download", "install_update", "recover", "rollback", "auto_cycle"}
)
REFRESH_PRIORITY = ("browser_env", "extension_state", "inspect_extension", "status", "history", "list_logs")
POST_OP_REFRESH: dict[str, tuple[str, ...]] = {
    "install_extension": (
        "browser_env",
        "extension_state",
        "inspect_extension",
        "status",
        "history",
        "list_logs",
    ),
    "repair_extension": (
        "browser_env",
        "extension_state",
        "inspect_extension",
        "status",
        "history",
        "list_logs",
    ),
    "uninstall_extension": (
        "browser_env",
        "extension_state",
        "inspect_extension",
        "status",
        "history",
        "list_logs",
    ),
    "enable_extension": ("extension_state", "browser_env", "status", "list_logs"),
    "pin_extension": ("extension_state", "browser_env", "status", "list_logs"),
    "rollback": ("status", "extension_state", "inspect_extension", "history", "list_logs"),
    "install_update": ("status", "extension_state", "inspect_extension", "history", "list_logs"),
    "recover": ("status", "extension_state", "inspect_extension", "history", "list_logs"),
    "bind": ("browser_env", "extension_state", "inspect_extension", "status", "list_logs"),
}

OPERATION_LABELS = {
    "install_extension": "正在安装 Patmail 扩展",
    "repair_extension": "正在修复 Patmail 扩展",
    "uninstall_extension": "正在卸载 Patmail 扩展",
    "enable_extension": "正在启用扩展",
    "pin_extension": "正在固定到工具栏",
    "check_updates": "正在检查更新",
    "download": "正在下载更新包",
    "install_update": "正在应用更新",
    "recover": "正在检查恢复状态",
    "rollback": "正在回滚版本",
    "auto_cycle": "正在执行自动检查",
    "bind": "正在绑定已有扩展",
    "save_settings": "正在保存设置",
}

STEP_LABELS = {
    "check_browser_version": "检查浏览器版本",
    "check_browser_policy": "检查企业策略",
    "business_admission": "确认业务空闲",
    "prepare_package": "准备扩展文件",
    "verify_package": "校验扩展安装包",
    "register_native_host": "注册桌面组件",
    "unregister_native_host": "注销桌面组件",
    "launch_browser": "打开浏览器",
    "enable_developer_mode": "启用开发者模式",
    "load_unpacked_extension": "加载扩展到浏览器",
    "enable_extension": "启用扩展",
    "pin_extension": "固定到工具栏",
    "verify_extension": "验证安装结果",
    "native_handshake": "建立桌面通信",
    "remove_extension": "移除扩展",
    "remove_package": "清理安装文件",
}
STEP_MODES = {
    "SUCCESS": "完成",
    "SKIPPED": "完成",
    "NEEDS_USER_CONFIRMATION": "等待",
    "FAILED": "失败",
    "UNSUPPORTED": "等待",
}

# Five user-facing aggregated stages for the InstallationWizard.
USER_STAGES: tuple[tuple[str, str, frozenset[str]], ...] = (
    (
        "env",
        "检查安装环境",
        frozenset({"check_browser_version", "check_browser_policy", "business_admission"}),
    ),
    ("package", "准备扩展文件", frozenset({"verify_package", "prepare_package", "register_native_host"})),
    (
        "install",
        "安装浏览器扩展",
        frozenset({"launch_browser", "enable_developer_mode", "load_unpacked_extension"}),
    ),
    ("configure", "配置并固定扩展", frozenset({"enable_extension", "pin_extension"})),
    ("verify", "验证运行状态", frozenset({"verify_extension", "native_handshake"})),
)

STAGES = (
    ("CHECKING", "检查版本"),
    ("DOWNLOADING", "下载更新包"),
    ("VERIFYING", "签名与完整性校验"),
    ("STAGING", "安全解压"),
    ("WAITING_FOR_IDLE", "等待业务空闲"),
    ("BACKING_UP", "备份当前版本"),
    ("INSTALLING", "切换扩展文件"),
    ("RELOADING", "重新加载扩展"),
    ("HEALTH_CHECKING", "运行健康检查"),
    ("COMMITTED", "更新完成"),
)
POSITIONS = {name: index for index, (name, _) in enumerate(STAGES)}
POSITIONS.update({"UPDATE_AVAILABLE": 0, "DOWNLOADED": 1, "VERIFIED": 2})

UPDATE_STATE_LABELS = {
    "IDLE": "已就绪",
    "CHECKING": "检测中",
    "UPDATE_AVAILABLE": "发现新版本",
    "DOWNLOADING": "下载中",
    "DOWNLOADED": "已下载待校验",
    "VERIFYING": "正在校验签名",
    "VERIFIED": "已校验待安装",
    "STAGING": "正在准备更新文件",
    "WAITING_FOR_IDLE": "等待业务空闲",
    "WAITING_FOR_RETRY": "等待重试",
    "BACKING_UP": "正在备份当前版本",
    "INSTALLING": "正在切换版本",
    "RELOADING": "正在重新加载扩展",
    "HEALTH_CHECKING": "正在验证运行状态",
    "COMMITTED": "更新完成",
    "ROLLING_BACK": "正在回滚",
    "ROLLED_BACK": "已回滚到旧版本",
    "RECOVERY_REQUIRED": "需要恢复",
    "FAILED": "更新失败",
    "CANCELLED": "已取消",
}


class PageState(QObject):
    """Per-section state with separate persistent values, transient result, and diagnostics."""

    changed = Signal()

    def __init__(self, parent: QObject) -> None:
        super().__init__(parent)
        self._values: dict[str, Any] = {}
        self._last_result: dict[str, Any] = {}
        self._diagnostics: dict[str, Any] = {}
        self._pending_count = 0
        self._error = ""
        self._loaded = False

    @Property(dict, notify=changed)
    def values(self) -> dict[str, Any]:
        return dict(self._values)

    @Property(dict, notify=changed)
    def lastResult(self) -> dict[str, Any]:
        return dict(self._last_result)

    @Property(dict, notify=changed)
    def diagnostics(self) -> dict[str, Any]:
        return dict(self._diagnostics)

    def snapshot(self) -> dict[str, Any]:
        return self._values

    @Property(bool, notify=changed)
    def busy(self) -> bool:
        return self._pending_count > 0

    @Property(int, notify=changed)
    def pendingCount(self) -> int:
        return self._pending_count

    @Property(bool, notify=changed)
    def loaded(self) -> bool:
        return self._loaded

    @Property(str, notify=changed)
    def error(self) -> str:
        return self._error

    def start(self, *, clear_result: bool = False) -> None:
        self._pending_count += 1
        self._error = ""
        if clear_result:
            self._last_result = {}
        self.changed.emit()

    def replace(self, values: dict[str, Any]) -> None:
        """Replace persistent section data without retaining stale keys."""
        self._values = dict(values)
        self.changed.emit()

    def update(self, values: dict[str, Any]) -> None:
        """Incrementally merge fields that are explicitly additive (e.g. progress metrics)."""
        self._values = {**self._values, **values}
        self.changed.emit()

    def set_result(self, result: dict[str, Any]) -> None:
        self._last_result = dict(result)
        self.changed.emit()

    def clear_result(self) -> None:
        if self._last_result:
            self._last_result = {}
            self.changed.emit()

    def set_diagnostics(self, diag: dict[str, Any]) -> None:
        self._diagnostics = dict(diag)
        self.changed.emit()

    def finish(self, error: str = "") -> None:
        self._pending_count = max(0, self._pending_count - 1)
        self._loaded = True
        self._error = error
        self.changed.emit()


class LifecycleStore(QObject):
    """Single observable source of truth for extension installation and health state."""

    changed = Signal()

    def __init__(self, parent: QObject) -> None:
        super().__init__(parent)
        self._browser_status = "unknown"
        self._browser_version = ""
        self._browser_path = ""
        self._browser_channel = ""
        self._browser_error_code = ""
        self._browser_message = ""
        self._browser_next_step = ""
        self._environment_checked = False

        self._profile_status = "unknown"
        self._profiles: list[dict[str, Any]] = []
        self._bound_profile = ""
        self._selected_profile = ""
        self._frozen_profile = ""
        self._frozen_extension_id = ""

        self._package_status = "unknown"
        self._package_trust_valid = False
        self._package_local_present = False
        self._package_local_verified = False
        self._package_remote_available = False
        self._package_can_start = False
        self._package_error_code = ""
        self._package_message = ""
        self._package_next_step = ""

        self._installation_status = "unknown"
        self._installed_version = ""
        self._latest_version = ""
        self._extension_id = ""
        self._extension_name = "PatMail"
        self._install_path = ""
        self._extension_enabled = "unknown"
        self._extension_pinned = "unknown"

        self._connection_status = "unknown"
        self._running_version = ""
        self._health_status = "unknown"
        self._update_availability = "unknown"
        self._update_ready = False
        self._update_readiness_reasons: list[str] = []
        self._desktop_version = ""

        self._current_operation = ""
        self._operation_progress = -1
        self._operation_result: dict[str, Any] = {}
        self._required_user_action: dict[str, Any] = {}
        self._diagnostics: dict[str, Any] = {}
        self._install_steps: list[dict[str, Any]] = []
        self._wizard_dismissed = False

    def _emit(self) -> None:
        self.changed.emit()

    # ------------------------------------------------------------ properties
    @Property(bool, notify=changed)
    def environmentChecked(self) -> bool:
        return self._environment_checked

    @Property(str, notify=changed)
    def browserStatus(self) -> str:
        return self._browser_status

    @Property(str, notify=changed)
    def browserVersion(self) -> str:
        return self._browser_version

    @Property(str, notify=changed)
    def browserPath(self) -> str:
        return self._browser_path

    @Property(str, notify=changed)
    def browserChannel(self) -> str:
        return self._browser_channel

    @Property(str, notify=changed)
    def browserErrorCode(self) -> str:
        return self._browser_error_code

    @Property(str, notify=changed)
    def browserMessage(self) -> str:
        return self._browser_message

    @Property(str, notify=changed)
    def browserNextStep(self) -> str:
        return self._browser_next_step

    @Property(str, notify=changed)
    def profileStatus(self) -> str:
        return self._profile_status

    @Property(list, notify=changed)
    def profiles(self) -> list[dict[str, Any]]:
        return list(self._profiles)

    @Property(str, notify=changed)
    def selectedProfile(self) -> str:
        return self._frozen_profile or self._selected_profile

    @Property(str, notify=changed)
    def selectedProfileName(self) -> str:
        target = self._frozen_profile or self._selected_profile
        for item in self._profiles:
            if item.get("directoryName") == target:
                return str(item.get("displayName") or target)
        return target

    @Property(str, notify=changed)
    def frozenProfile(self) -> str:
        return self._frozen_profile

    @Property(str, notify=changed)
    def frozenExtensionId(self) -> str:
        return self._frozen_extension_id

    @Property(str, notify=changed)
    def packageStatus(self) -> str:
        return self._package_status

    @Property(bool, notify=changed)
    def packageTrustValid(self) -> bool:
        return self._package_trust_valid

    @Property(bool, notify=changed)
    def packageLocalPresent(self) -> bool:
        return self._package_local_present

    @Property(bool, notify=changed)
    def packageLocalVerified(self) -> bool:
        return self._package_local_verified

    @Property(bool, notify=changed)
    def packageRemoteAvailable(self) -> bool:
        return self._package_remote_available

    @Property(bool, notify=changed)
    def packageCanStart(self) -> bool:
        return self._package_can_start

    @Property(str, notify=changed)
    def packageErrorCode(self) -> str:
        return self._package_error_code

    @Property(str, notify=changed)
    def packageMessage(self) -> str:
        return self._package_message

    @Property(str, notify=changed)
    def packageNextStep(self) -> str:
        return self._package_next_step

    @Property(str, notify=changed)
    def installationStatus(self) -> str:
        return self._installation_status

    @Property(bool, notify=changed)
    def isInstalled(self) -> bool:
        return self._installation_status in {"installed", "warning"}

    @Property(str, notify=changed)
    def installedVersion(self) -> str:
        return self._installed_version

    @Property(str, notify=changed)
    def latestVersion(self) -> str:
        return self._latest_version

    @Property(str, notify=changed)
    def extensionId(self) -> str:
        return self._extension_id

    @Property(str, notify=changed)
    def extensionName(self) -> str:
        return self._extension_name

    @Property(str, notify=changed)
    def installPath(self) -> str:
        return self._install_path

    @Property(str, notify=changed)
    def extensionEnabled(self) -> str:
        return self._extension_enabled

    @Property(str, notify=changed)
    def extensionPinned(self) -> str:
        return self._extension_pinned

    @Property(str, notify=changed)
    def connectionStatus(self) -> str:
        return self._connection_status

    @Property(str, notify=changed)
    def runningVersion(self) -> str:
        return self._running_version

    @Property(str, notify=changed)
    def healthStatus(self) -> str:
        return self._health_status

    @Property(str, notify=changed)
    def updateAvailability(self) -> str:
        return self._update_availability

    @Property(bool, notify=changed)
    def updateReady(self) -> bool:
        return self._update_ready

    @Property(list, notify=changed)
    def updateReadinessReasons(self) -> list[str]:
        return list(self._update_readiness_reasons)

    @Property(str, notify=changed)
    def desktopVersion(self) -> str:
        return self._desktop_version

    @Property(str, notify=changed)
    def currentOperation(self) -> str:
        return self._current_operation

    @Property(str, notify=changed)
    def currentOperationLabel(self) -> str:
        return OPERATION_LABELS.get(self._current_operation, self._current_operation)

    @Property(bool, notify=changed)
    def hasActiveTask(self) -> bool:
        return bool(self._current_operation)

    @Property(int, notify=changed)
    def operationProgress(self) -> int:
        return self._operation_progress

    @Property(bool, notify=changed)
    def operationIndeterminate(self) -> bool:
        return bool(self._current_operation) and self._operation_progress < 0

    @Property(dict, notify=changed)
    def operationResult(self) -> dict[str, Any]:
        return dict(self._operation_result)

    @Property(dict, notify=changed)
    def requiredUserAction(self) -> dict[str, Any]:
        return dict(self._required_user_action)

    @Property(dict, notify=changed)
    def diagnostics(self) -> dict[str, Any]:
        return dict(self._diagnostics)

    @Property(bool, notify=changed)
    def canInstall(self) -> bool:
        return (
            not self._current_operation
            and self._browser_status == "ok"
            and self._profile_status == "ok"
            and bool(self.selectedProfile)
            and self._package_status == "ok"
            and self._package_can_start
            and not self.isInstalled
        )

    @Property(bool, notify=changed)
    def setupMode(self) -> bool:
        if self._wizard_dismissed and self.isInstalled:
            return False
        if self._current_operation in {"install_extension"}:
            return True
        if not self.isInstalled:
            return True
        return False

    @Property(str, notify=changed)
    def overallSummary(self) -> str:
        if self._current_operation:
            return OPERATION_LABELS.get(self._current_operation, self._current_operation)
        if self._required_user_action.get("needed"):
            return str(self._required_user_action.get("title") or "需要你的操作")
        if self._installation_status == "unknown":
            return "正在检测状态"
        if self._installation_status == "checking":
            return "正在检测环境"
        if self._installation_status == "not_installed":
            return "尚未安装"
        if self._installation_status == "error":
            return "安装状态异常"
        if self._extension_enabled == "false":
            return "扩展已禁用"
        if self._health_status == "error":
            return "运行异常"
        if self._connection_status in {"disconnected", "warning"}:
            return "桌面通信未验证"
        if self._extension_pinned == "false":
            return "已安装，未固定"
        return "已就绪"

    @Property(list, notify=changed)
    def installStages(self) -> list[dict[str, str]]:
        """Aggregate audited backend steps into 5 employee-facing stages."""
        by_op: dict[str, dict[str, Any]] = {
            str(step.get("operation", "")): step for step in self._install_steps if isinstance(step, dict)
        }
        stages: list[dict[str, str]] = []
        active_assigned = False
        for key, label, ops in USER_STAGES:
            present = [by_op[op] for op in ops if op in by_op]
            if not present:
                if (
                    self._current_operation in {"install_extension", "repair_extension"}
                    and not active_assigned
                ):
                    mode = "进行中"
                    active_assigned = True
                else:
                    mode = "未开始"
                detail = ""
            else:
                statuses = [str(s.get("status", "")) for s in present]
                if any(s == "FAILED" for s in statuses):
                    mode = "失败"
                    detail = "此步骤未完成"
                elif any(s in {"NEEDS_USER_CONFIRMATION", "UNSUPPORTED"} or s == "WAITING" for s in statuses):
                    mode = "等待"
                    detail = "等待你在浏览器中确认"
                elif all(s in {"SUCCESS", "SKIPPED"} for s in statuses):
                    mode = "完成"
                    detail = ""
                else:
                    mode = "进行中"
                    active_assigned = True
                    detail = ""
            stages.append({"key": key, "label": label, "mode": mode, "detail": detail})
        return stages

    # ------------------------------------------------------------ mutators
    def set_checking_env(self) -> None:
        if not self._environment_checked:
            self._browser_status = "checking"
            self._profile_status = "checking"
            self._package_status = "checking"
            if self._installation_status == "unknown":
                self._installation_status = "checking"
            self._emit()

    def set_selected_profile(self, directory_name: str) -> None:
        if self._frozen_profile:
            return
        if directory_name != self._selected_profile:
            self._selected_profile = directory_name
            self._emit()

    def dismiss_wizard(self) -> None:
        self._wizard_dismissed = True
        self._emit()

    def start_operation(self, action: str, *, profile: str = "", extension_id: str = "") -> None:
        if action in READS:
            return
        self._current_operation = action
        self._operation_progress = 0 if action == "download" else -1
        self._operation_result = {}
        self._required_user_action = {}
        if action in INSTALL_ACTIONS:
            self._install_steps = []
            self._wizard_dismissed = False if action == "install_extension" else self._wizard_dismissed
            self._frozen_profile = profile or self._selected_profile or self._bound_profile
            self._frozen_extension_id = extension_id or self._extension_id
        if action in {"check_updates", "auto_cycle"}:
            self._update_availability = "checking"
        elif action == "download":
            self._update_availability = "downloading"
        elif action == "install_update":
            self._update_availability = "updating"
        elif action == "rollback":
            self._update_availability = "rolling_back"
        self._emit()

    def set_operation_progress(self, percent: int) -> None:
        self._operation_progress = max(0, min(100, percent))
        self._emit()

    def set_install_steps(self, steps: list[dict[str, Any]]) -> None:
        self._install_steps = list(steps)
        waiting = next(
            (s for s in self._install_steps if s.get("needsUser") or s.get("mode") == "等待"), None
        )
        if waiting is not None:
            self._required_user_action = {
                "needed": True,
                "title": f"需要你在浏览器中完成：{waiting.get('label', '确认操作')}",
                "message": str(waiting.get("error") or "请按提示在 Chrome 中确认后继续检测。"),
                "nextStep": "在 Chrome 完成确认后，点击「继续检测」。",
                "operation": str(waiting.get("operation") or ""),
            }
        self._emit()

    def clear_operation_result(self) -> None:
        if self._operation_result or self._required_user_action:
            self._operation_result = {}
            self._required_user_action = {}
            self._emit()

    def finish_operation(self, action: str, value: dict[str, Any], error: str) -> None:
        if self._current_operation == action:
            self._current_operation = ""
            self._operation_progress = -1
        if action in INSTALL_ACTIONS:
            self._frozen_profile = ""
            self._frozen_extension_id = ""

        install_status = str(value.get("installStatus") or "")
        op_status = str(value.get("operationStatus") or "")
        user_message = str(value.get("userMessage") or error or value.get("message") or "")
        next_step = str(value.get("nextStep") or "")
        error_code = str(value.get("errorCode") or "")
        needs_user = bool(value.get("needsUser"))

        if action in INSTALL_ACTIONS:
            if action == "uninstall_extension" and install_status.startswith("COMPLETED") and not error:
                self._clear_installed_binding()
            self._operation_result = {
                "action": action,
                "status": install_status or ("FAILED" if error else "COMPLETED"),
                "ok": install_status.startswith("COMPLETED") and not error,
                "hasWarnings": install_status == "COMPLETED_WITH_WARNINGS",
                "needsUser": needs_user,
                "errorCode": error_code,
                "userMessage": user_message,
                "nextStep": next_step,
                "extensionId": str(value.get("extensionId") or ""),
                "installPath": str(value.get("installPath") or ""),
                "transactionId": str(value.get("transactionId") or ""),
            }
            if needs_user:
                self._required_user_action = {
                    "needed": True,
                    "title": "需要你在 Chrome 中完成确认",
                    "message": user_message,
                    "nextStep": next_step or "完成确认后点击「继续检测」。",
                    "operation": action,
                }
            elif install_status == "FAILED" or error:
                self._required_user_action = {}
            self._diagnostics = {
                "action": action,
                "transactionId": str(value.get("transactionId") or ""),
                "extensionId": str(value.get("extensionId") or ""),
                "installPath": str(value.get("installPath") or ""),
                "errorCode": error_code,
                "steps": list(value.get("steps") or []),
            }
        elif action in {"enable_extension", "pin_extension"}:
            ok = op_status == "SUCCESS" and not error
            self._operation_result = {
                "action": action,
                "status": op_status or ("FAILED" if error else "SUCCESS"),
                "ok": ok,
                "hasWarnings": False,
                "needsUser": needs_user,
                "errorCode": error_code,
                "userMessage": user_message,
                "nextStep": next_step,
            }
            if needs_user:
                self._required_user_action = {
                    "needed": True,
                    "title": "需要你在 Chrome 中完成操作",
                    "message": user_message,
                    "nextStep": next_step,
                    "operation": action,
                }
        elif action in UPDATE_ACTIONS:
            self._apply_update_state(str(value.get("state") or ""), error)
            if error:
                self._operation_result = {
                    "action": action,
                    "status": str(value.get("state") or "FAILED"),
                    "ok": False,
                    "hasWarnings": False,
                    "needsUser": False,
                    "errorCode": error_code,
                    "userMessage": user_message,
                    "nextStep": next_step,
                }
            elif value.get("state") in {"COMMITTED", "ROLLED_BACK"}:
                self._operation_result = {
                    "action": action,
                    "status": str(value.get("state")),
                    "ok": True,
                    "hasWarnings": False,
                    "needsUser": False,
                    "errorCode": "",
                    "userMessage": "更新完成" if value.get("state") == "COMMITTED" else "已回滚到旧版本",
                    "nextStep": "",
                }
        self._recompute_health()
        self._emit()

    def _clear_installed_binding(self) -> None:
        self._installation_status = "not_installed"
        self._installed_version = ""
        self._extension_id = ""
        self._install_path = ""
        self._extension_enabled = "unknown"
        self._extension_pinned = "unknown"
        self._connection_status = "disconnected"
        self._running_version = ""
        self._bound_profile = ""
        self._update_ready = False
        self._update_readiness_reasons = ["尚未绑定扩展"]
        self._wizard_dismissed = False

    def apply_browser_env(self, data: dict[str, Any]) -> None:
        self._environment_checked = True
        env = data.get("browserEnv") or {}
        found = bool(env.get("found"))
        supported = bool(env.get("supported"))
        policy_allowed = bool(env.get("policyAllowed"))
        err_code = str(env.get("errorCode") or "")
        self._browser_version = str(env.get("version") or "")
        self._browser_path = str(env.get("path") or "")
        self._browser_channel = str(env.get("channel") or "")
        self._browser_error_code = err_code
        self._browser_message = str(env.get("userMessage") or "")
        self._browser_next_step = str(env.get("nextStep") or "")

        if not found:
            self._browser_status = "error"
        elif not supported or not policy_allowed or err_code:
            self._browser_status = "error"
        else:
            self._browser_status = "ok"

        profiles = data.get("profiles") or []
        self._profiles = list(profiles) if isinstance(profiles, list) else []
        target = data.get("targetProfile")
        target_dir = str(target.get("directoryName") or "") if isinstance(target, dict) else ""

        if not self._profiles:
            self._profile_status = "error" if self._browser_status == "ok" else "unknown"
        else:
            self._profile_status = "ok"
            if not self._frozen_profile:
                valid_dirs = {str(p.get("directoryName") or "") for p in self._profiles}
                if self._bound_profile and self._bound_profile in valid_dirs:
                    self._selected_profile = self._bound_profile
                elif target_dir and target_dir in valid_dirs:
                    self._selected_profile = target_dir
                elif self._selected_profile not in valid_dirs:
                    self._selected_profile = str(self._profiles[0].get("directoryName") or "")

        pkg = data.get("packageSource") or {}
        trust_valid = bool(pkg.get("trustValid", pkg.get("ready", False)))
        local_present = bool(pkg.get("localBundlePresent", False))
        local_verified = bool(pkg.get("localBundleVerified", False))
        remote_available = bool(pkg.get("remoteAvailable", False))
        ready = bool(pkg.get("ready", False))
        can_start = bool(pkg.get("canStartInstall", ready))
        self._package_trust_valid = trust_valid
        self._package_local_present = local_present
        self._package_local_verified = local_verified
        self._package_remote_available = remote_available
        self._package_can_start = can_start
        self._package_error_code = str(pkg.get("errorCode") or "")
        self._package_message = str(pkg.get("userMessage") or "")
        self._package_next_step = str(pkg.get("nextStep") or "")

        if not trust_valid or (local_present and not local_verified) or not can_start:
            self._package_status = "error"
        elif local_verified or ready:
            self._package_status = "ok"
        else:
            self._package_status = "warning"

        inst = data.get("installState") or {}
        if isinstance(inst, dict):
            installed = bool(inst.get("installed"))
            if installed:
                self._installation_status = "installed"
                self._installed_version = str(inst.get("version") or self._installed_version)
                self._extension_id = str(inst.get("extensionId") or self._extension_id)
                self._install_path = str(inst.get("path") or self._install_path)
                if "enabled" in inst:
                    self._extension_enabled = "true" if inst.get("enabled") else "false"
                if "pinned" in inst:
                    self._extension_pinned = "true" if inst.get("pinned") else "false"
            else:
                self._installation_status = "not_installed"
                self._installed_version = ""
                if not inst.get("extensionId"):
                    self._extension_id = ""
                self._extension_enabled = "unknown"
                self._extension_pinned = "unknown"

        if "installReady" in data:
            self._update_ready = bool(data.get("installReady"))
        if isinstance(data.get("installReadiness"), list):
            self._update_readiness_reasons = [str(r) for r in data["installReadiness"]]

        self._recompute_health()
        self._emit()

    def apply_extension_state(self, data: dict[str, Any]) -> None:
        ext = data.get("extensionState")
        if not isinstance(ext, dict):
            return
        installed = bool(ext.get("installed"))
        if installed:
            self._installation_status = "installed"
            self._extension_id = str(ext.get("extensionId") or self._extension_id)
            self._extension_name = str(ext.get("name") or self._extension_name or "PatMail")
            self._installed_version = str(ext.get("version") or self._installed_version)
            if "path" in ext:
                self._install_path = str(ext.get("path") or self._install_path)
            if "enabled" in ext:
                self._extension_enabled = "true" if ext.get("enabled") else "false"
            if "pinned" in ext:
                self._extension_pinned = "true" if ext.get("pinned") else "false"
        else:
            err = str(data.get("error") or "")
            if err:
                self._installation_status = "error"
            else:
                self._installation_status = "not_installed"
                self._installed_version = ""
                self._extension_enabled = "unknown"
                self._extension_pinned = "unknown"
        self._recompute_health()
        self._emit()

    def apply_status(self, data: dict[str, Any]) -> None:
        if "desktopVersion" in data:
            self._desktop_version = str(data.get("desktopVersion") or "")
        if "latestVersion" in data and data.get("latestVersion"):
            self._latest_version = str(data.get("latestVersion") or "")
        binding = data.get("binding")
        if isinstance(binding, dict) and binding.get("extensionId"):
            self._extension_id = str(binding.get("extensionId") or "")
            self._install_path = str(binding.get("path") or self._install_path)
            bound_profile = str(binding.get("profile") or "")
            if bound_profile:
                self._bound_profile = bound_profile
                if not self._frozen_profile:
                    self._selected_profile = bound_profile
            if self._installation_status == "unknown":
                self._installation_status = "installed"
        elif binding == {} or binding is None:
            self._bound_profile = ""
            if self._installation_status == "unknown":
                self._installation_status = "not_installed"

        if "version" in data and data.get("version"):
            self._installed_version = str(data.get("version") or "")

        running = str(data.get("runningVersion") or "")
        if running:
            self._running_version = running
            self._connection_status = "connected"
        elif self.isInstalled:
            self._connection_status = "disconnected"
        else:
            self._connection_status = "disconnected"

        if "installReady" in data:
            self._update_ready = bool(data.get("installReady"))
        if isinstance(data.get("installReadiness"), list):
            self._update_readiness_reasons = [str(r) for r in data["installReadiness"]]

        pending = data.get("pending")
        if isinstance(pending, list) and pending and self._update_availability == "unknown":
            self._update_availability = "recovery_required"

        self._recompute_health()
        self._emit()

    def apply_update_snapshot(self, data: dict[str, Any]) -> None:
        if data.get("latestVersion"):
            self._latest_version = str(data.get("latestVersion") or "")
        state = str(data.get("state") or "")
        if state:
            self._apply_update_state(state, str(data.get("error") or ""))
            self._emit()

    def _apply_update_state(self, state: str, error: str) -> None:
        mapping = {
            "IDLE": "up_to_date" if self._latest_version else "unknown",
            "CHECKING": "checking",
            "UPDATE_AVAILABLE": "available",
            "DOWNLOADING": "downloading",
            "DOWNLOADED": "verified",
            "VERIFYING": "verified",
            "VERIFIED": "verified",
            "STAGING": "updating",
            "WAITING_FOR_IDLE": "waiting_idle",
            "BACKING_UP": "updating",
            "INSTALLING": "updating",
            "RELOADING": "updating",
            "HEALTH_CHECKING": "updating",
            "COMMITTED": "up_to_date",
            "ROLLING_BACK": "rolling_back",
            "ROLLED_BACK": "available",
            "RECOVERY_REQUIRED": "recovery_required",
            "FAILED": "error",
            "CANCELLED": "available" if self._latest_version else "unknown",
        }
        if error:
            self._update_availability = "error"
        elif state in mapping:
            self._update_availability = mapping[state]

    def _recompute_health(self) -> None:
        if self._installation_status == "unknown":
            self._health_status = "unknown"
        elif self._installation_status == "checking":
            self._health_status = "checking"
        elif self._installation_status == "not_installed":
            self._health_status = "unknown"
        elif self._installation_status == "error":
            self._health_status = "error"
        elif self._extension_enabled == "false":
            self._health_status = "warning"
        elif self._connection_status in {"disconnected", "warning"}:
            self._health_status = "warning"
        elif self._extension_pinned == "false":
            self._health_status = "warning"
        elif self._extension_enabled == "true" and self._connection_status == "connected":
            self._health_status = "ok"
        else:
            self._health_status = "ok"


class Worker(QObject):
    requested = Signal(str, object, int)
    progress = Signal(str, object, int)
    finished = Signal(str, object, int)

    def __init__(self, backend: Any) -> None:
        super().__init__()
        self.backend = backend
        self.requested.connect(self.invoke)

    @Slot(str, object, int)
    def invoke(self, action: str, arguments: dict[str, object], request_id: int) -> None:
        try:
            result = self.backend.invoke(
                action,
                arguments,
                lambda value: self.progress.emit(action, value, request_id),
            )
        except Exception as error:
            result = {"error": str(error) if not hasattr(error, "request") else "网络请求失败"}
        self.finished.emit(action, result, request_id)


class DesktopViewModel(QObject):
    changed = Signal()
    messageChanged = Signal()
    progressChanged = Signal()
    logsChanged = Signal()
    installStepsChanged = Signal()
    resultReady = Signal(str, object)

    def __init__(self, backend: Any) -> None:
        super().__init__()
        self._backend = backend
        self._message = "就绪"
        self._progress = 0
        self._pending_actions: dict[str, int] = {}
        self._active_request_ids: dict[str, int] = {}
        self._generation: dict[str, int] = {}
        self._next_request_id = 1
        self._tracked_stage = -1
        self._sections = [PageState(self) for _ in PAGES]
        self._lifecycle = LifecycleStore(self)
        self._threads: list[QThread] = []
        self._reader = self._worker(backend)
        self._operator = self._worker(backend)
        self._latest_progress: dict[str, Any] | None = None
        self._install_steps: list[dict[str, Any]] = []
        self._queued_refreshes: set[str] = set()
        self._refresh_timer = QTimer(self)
        self._refresh_timer.setSingleShot(True)
        self._refresh_timer.timeout.connect(self._flush_refreshes)
        self._progress_timer = QTimer(self)
        self._progress_timer.setSingleShot(True)
        self._progress_timer.timeout.connect(self._flush_progress)

    def _worker(self, backend: Any) -> Worker:
        thread = QThread(self)
        worker = Worker(backend)
        worker.moveToThread(thread)
        worker.progress.connect(self._on_progress)
        worker.finished.connect(self._on_finished)
        thread.finished.connect(worker.deleteLater)
        thread.start()
        self._threads.append(thread)
        return worker

    @Property(QObject, constant=True)
    def lifecycle(self) -> LifecycleStore:
        return self._lifecycle

    @Property(str, notify=messageChanged)
    def message(self) -> str:
        return self._message

    @Property(int, notify=progressChanged)
    def progress(self) -> int:
        return self._progress

    @Property(list, notify=logsChanged)
    def logs(self) -> list[dict[str, object]]:
        return self._sections[6].snapshot().get("logs", [])

    @Property(dict, notify=changed)
    def data(self) -> dict[str, Any]:
        return {**self._sections[0].snapshot(), "settings": self._sections[7].snapshot()}

    @Property(bool, notify=changed)
    def busy(self) -> bool:
        return any(action not in READS for action in self._pending_actions)

    @Property(list, notify=changed)
    def pendingActions(self) -> list[str]:
        return sorted(self._pending_actions.keys())

    @Property(list, notify=changed)
    def timeline(self) -> list[dict[str, str]]:
        state = self._sections[2].snapshot().get("state", "IDLE")
        result = []
        for index, (_, label) in enumerate(STAGES):
            mode = "完成" if index < self._tracked_stage or state == "COMMITTED" else "未开始"
            if index == self._tracked_stage and state != "COMMITTED":
                mode = {
                    "FAILED": "失败",
                    "ROLLED_BACK": "失败",
                    "RECOVERY_REQUIRED": "失败",
                    "ROLLING_BACK": "失败",
                    "WAITING_FOR_IDLE": "等待",
                    "UPDATE_AVAILABLE": "完成",
                    "VERIFIED": "完成",
                    "DOWNLOADED": "完成",
                    "CANCELLED": "等待",
                }.get(state, "进行中")
            result.append({"label": label, "mode": mode})
        if state in {"ROLLING_BACK", "ROLLED_BACK", "RECOVERY_REQUIRED"}:
            result.append(
                {
                    "label": "回滚与恢复",
                    "mode": {
                        "ROLLING_BACK": "进行中",
                        "ROLLED_BACK": "完成",
                        "RECOVERY_REQUIRED": "失败",
                    }[state],
                }
            )
        return result

    @Property(list, notify=installStepsChanged)
    def installSteps(self) -> list[dict[str, Any]]:
        """Real audited steps of the running/last install flow (no synthesis)."""
        return list(self._install_steps)

    @Slot(str, result=str)
    def updateStateLabel(self, state: str) -> str:
        return UPDATE_STATE_LABELS.get(state, state)

    @Slot(int, result=QObject)
    def section(self, page: int) -> PageState:
        return self._sections[max(0, min(page, len(self._sections) - 1))]

    @Slot(int)
    def refreshPage(self, page: int) -> None:
        if 0 <= page < len(PAGES):
            self._schedule_refresh(PAGES[page])
            if page == 0:
                self._schedule_refresh("browser_env")
                self._schedule_refresh("extension_state")
            if page == 1:
                self._schedule_refresh("extension_state")
                self._schedule_refresh("browser_env")
            if page == 2:
                self._schedule_refresh("status")
            self._flush_refreshes()

    @Slot(str)
    def selectProfile(self, directory_name: str) -> None:
        self._lifecycle.set_selected_profile(directory_name)

    @Slot()
    def clearOperationResult(self) -> None:
        self._lifecycle.clear_operation_result()
        self._sections[0].clear_result()
        self._sections[1].clear_result()

    @Slot()
    def enterManagement(self) -> None:
        self._lifecycle.dismiss_wizard()

    def _schedule_refresh(self, action: str) -> None:
        if action in READS:
            self._queued_refreshes.add(action)

    def _queue_post_op_refresh(self, action: str) -> None:
        targets = POST_OP_REFRESH.get(action, ())
        if not targets:
            return
        for target in targets:
            self._schedule_refresh(target)
        if not self._refresh_timer.isActive():
            self._refresh_timer.start(10)

    @Slot()
    def _flush_refreshes(self) -> None:
        if not self._queued_refreshes:
            return
        queued = self._queued_refreshes
        self._queued_refreshes = set()
        ordered = [action for action in REFRESH_PRIORITY if action in queued]
        ordered.extend(sorted(queued - set(REFRESH_PRIORITY)))
        for action in ordered:
            if action not in self._pending_actions:
                self._request(action)
            else:
                self._queued_refreshes.add(action)
        if self._queued_refreshes and not self._refresh_timer.isActive():
            self._refresh_timer.start(50)

    def _section_for(self, action: str) -> PageState:
        if action in {
            "bind",
            "inspect_extension",
            "uninstall_extension",
            "enable_extension",
            "pin_extension",
            "extension_state",
        }:
            return self._sections[1]
        if action in {"install_extension", "repair_extension", "browser_env"}:
            return self._sections[0]
        if action.startswith("install") or action in {"check_updates", "download", "recover", "auto_cycle"}:
            return self._sections[2]
        if action in {"history", "rollback"}:
            return self._sections[3]
        if action == "services":
            return self._sections[4]
        if action == "security":
            return self._sections[5]
        if action == "list_logs":
            return self._sections[6]
        if action in {"settings", "save_settings"}:
            return self._sections[7]
        return self._sections[0]

    def _notice(self, message: str) -> None:
        self._message = message
        self.messageChanged.emit()

    def _request(self, action: str, arguments: dict[str, object] | None = None) -> None:
        args = dict(arguments or {})
        if action not in READS:
            if action in self._pending_actions:
                self._notice("此操作已在处理")
                return
            if self.busy:
                self._notice("已有操作正在运行")
                return
        elif action in self._pending_actions:
            return

        # Freeze target profile & extension id for lifecycle mutating operations.
        if action in INSTALL_ACTIONS:
            profile = str(args.get("profile") or "") or str(self._lifecycle.selectedProfile)
            ext_id = str(args.get("extension_id") or "") or str(self._lifecycle.extensionId)
            if profile and "profile" not in args:
                args["profile"] = profile
            elif not args.get("profile") and profile:
                args["profile"] = profile
            if action == "uninstall_extension" and not args.get("extension_id") and ext_id:
                args["extension_id"] = ext_id
            self._lifecycle.start_operation(action, profile=profile, extension_id=ext_id)
            self._install_steps = []
            self.installStepsChanged.emit()
        elif action not in READS:
            self._lifecycle.start_operation(action)
        elif action == "browser_env":
            self._lifecycle.set_checking_env()

        request_id = self._next_request_id
        self._next_request_id += 1
        self._generation[action] = request_id
        self._active_request_ids[action] = request_id
        self._pending_actions[action] = self._pending_actions.get(action, 0) + 1

        sec = self._section_for(action)
        sec.start(clear_result=action not in READS)
        if action == "download":
            self._progress = 0
            self.progressChanged.emit()
            self._set_update({"state": "DOWNLOADING"})
        elif action in {"check_updates", "auto_cycle"}:
            self._tracked_stage = -1
            self._set_update({"state": "CHECKING"})
        self._notice(OPERATION_LABELS.get(action, "正在处理"))
        self.changed.emit()
        worker = self._reader if action in READS else self._operator
        worker.requested.emit(action, args, request_id)

    @Slot(str)
    def run(self, action: str) -> None:
        self._request(action)

    @Slot(str, "QVariantMap")
    def runWith(self, action: str, arguments: dict) -> None:
        self._request(action, dict(arguments))

    @Slot()
    def cancel(self) -> None:
        callback: Callable[[], None] | None = getattr(self._backend, "cancel", None)
        if callback and any(a in self._pending_actions for a in ("download", "auto_cycle")):
            callback()
            self._notice("已请求暂停下载")

    @Slot(str, str)
    def bind(self, path: str, extension_id: str) -> None:
        self._request("bind", {"path": path, "extension_id": extension_id})

    @Slot("QVariantMap")
    def configure(self, values: dict[str, object]) -> None:
        self._request("save_settings", values)

    @Slot(int)
    def rollback(self, record_id: int) -> None:
        self._request("rollback", {"id": record_id, "authorized": True})

    @Slot(str)
    def copy(self, text: str) -> None:
        QGuiApplication.clipboard().setText(text)
        self._notice("已复制")

    @Slot(QUrl)
    def exportLogs(self, destination: QUrl) -> None:
        path = destination.toLocalFile()
        if not path:
            self._notice("请选择本地文件")
            return
        safe_rows = [
            {
                key: value
                for key in ("timestamp", "state", "level", "transaction_id")
                if isinstance(value := row.get(key), str)
                and re.fullmatch(r"[A-Za-z0-9_ :.+TZ-]{1,64}", value)
            }
            for row in self._sections[6].snapshot().get("logs", [])
        ]
        payload = json.dumps(safe_rows, ensure_ascii=False, indent=2).encode("utf-8")
        target = QSaveFile(path)
        if not target.open(QIODevice.OpenModeFlag.WriteOnly):
            self._notice("无法打开日志导出位置")
            return
        if target.write(payload) != len(payload):
            target.cancelWriting()
            self._notice("日志导出失败")
        else:
            self._notice("已导出脱敏日志" if target.commit() else "日志导出失败")

    def _set_update(self, value: dict[str, Any]) -> None:
        stage = POSITIONS.get(value.get("state", ""))
        if stage is not None:
            self._tracked_stage = stage
        self._sections[2].update(value)
        self._lifecycle.apply_update_snapshot(value)
        self.changed.emit()

    @Slot(str, object, int)
    def _on_progress(self, action: str, value: object, request_id: int) -> None:
        if not isinstance(value, dict) or action not in self._pending_actions:
            return
        if request_id != self._active_request_ids.get(action):
            return
        if value.get("event") == "step":
            self._append_install_step(value)
            return
        if value.get("event") == "lifecycle":
            return
        if "fraction" in value or "percent" in value:
            self._latest_progress = value
            if not self._progress_timer.isActive():
                self._progress_timer.start(75)
        else:
            self._flush_progress()
            self._set_update(value)

    def _append_install_step(self, event: dict[str, Any]) -> None:
        operation = str(event.get("operation", ""))
        status = str(event.get("status", ""))
        entry = {
            "operation": operation,
            "label": STEP_LABELS.get(operation, operation),
            "mode": STEP_MODES.get(status, "进行中"),
            "status": status,
            "needsUser": bool(event.get("needsUserConfirmation")),
            "error": str(event.get("error") or ""),
        }
        steps = list(self._install_steps)
        index = int(event.get("index", len(steps)))
        if 0 <= index < len(steps):
            steps[index] = entry
        else:
            steps.append(entry)
        self._install_steps = steps
        self._lifecycle.set_install_steps(steps)
        self.installStepsChanged.emit()

    @Slot()
    def _flush_progress(self) -> None:
        value, self._latest_progress = self._latest_progress, None
        if value is not None:
            fraction = float(value.get("fraction", 0))
            self._progress = max(0, min(100, int(value.get("percent", fraction * 100))))
            self._lifecycle.set_operation_progress(self._progress)
            self._set_update(value)
            self.progressChanged.emit()

    def _release_pending(self, action: str) -> None:
        count = self._pending_actions.get(action, 0)
        if count <= 1:
            self._pending_actions.pop(action, None)
        else:
            self._pending_actions[action] = count - 1

    @Slot(str, object, int)
    def _on_finished(self, action: str, value: object, request_id: int) -> None:
        if action not in READS:
            self._flush_progress()
        self._release_pending(action)

        # Ignore stale responses from superseded read generations.
        if action in READS and request_id < self._generation.get(action, 0):
            return

        state = self._section_for(action)
        error = ""
        payload = value if isinstance(value, dict) else {}
        if isinstance(value, dict):
            error = str(value.get("error") or "")

            if action == "browser_env":
                if not error:
                    merged = {**state.snapshot(), **value}
                    state.replace(merged)
                    self._lifecycle.apply_browser_env(value)
            elif action == "extension_state":
                merged = {**state.snapshot(), **value}
                state.replace(merged)
                self._lifecycle.apply_extension_state(value)
            elif action == "status":
                if not error:
                    # Preserve browser_env keys that belong to the overview environment probe.
                    keep: dict[str, Any] = {
                        k: state.snapshot()[k]
                        for k in ("browserEnv", "profiles", "targetProfile", "packageSource", "installState")
                        if k in state.snapshot()
                    }
                    state.replace({**keep, **value})
                    self._lifecycle.apply_status(value)
                    if isinstance(value.get("settings"), dict) and not self._sections[7].busy:
                        self._sections[7].replace(value["settings"])
            elif action in {"inspect_extension"}:
                if not error:
                    keep_state: dict[str, Any] = {
                        k: state.snapshot()[k] for k in ("extensionState",) if k in state.snapshot()
                    }
                    state.replace({**keep_state, **value})
                    self._lifecycle.apply_status(value)
            elif action in {"history", "services", "security", "list_logs", "settings", "save_settings"}:
                if not error:
                    state.replace(value)
            elif action in UPDATE_ACTIONS:
                if not error:
                    self._set_update(value)
                else:
                    self._set_update({"state": "FAILED", "error": error})
                self._lifecycle.finish_operation(action, payload, error)
            elif action in INSTALL_ACTIONS:
                if isinstance(value.get("steps"), list):
                    self._install_steps = []
                    for index, step in enumerate(value["steps"]):
                        if isinstance(step, dict):
                            self._append_install_step({"index": index, **step})
                state.set_result(payload)
                state.set_diagnostics(
                    {
                        "transactionId": value.get("transactionId", ""),
                        "extensionId": value.get("extensionId", ""),
                        "installPath": value.get("installPath", ""),
                        "errorCode": value.get("errorCode", ""),
                        "steps": value.get("steps", []),
                    }
                )
                self._lifecycle.finish_operation(action, payload, error)
                if action == "uninstall_extension" and str(value.get("installStatus", "")).startswith(
                    "COMPLETED"
                ):
                    self._sections[0].replace(
                        {
                            **{
                                k: v
                                for k, v in self._sections[0].snapshot().items()
                                if k
                                not in ("version", "runningVersion", "binding", "manifest", "installState")
                            },
                            "installState": {
                                "installed": False,
                                "version": "",
                                "extensionId": "",
                                "enabled": False,
                                "pinned": False,
                                "path": "",
                            },
                            "browser": "尚未收到已绑定扩展的握手",
                            "installReady": False,
                        }
                    )
                    self._sections[1].replace({"extensionState": {"installed": False}})
            elif action in {"enable_extension", "pin_extension"}:
                state.set_result(payload)
                self._lifecycle.finish_operation(action, payload, error)
            elif action == "bind":
                if not error:
                    state.replace(value)
                    self._lifecycle.apply_status(value)
                self._lifecycle.finish_operation(action, payload, error)

            self._notice(error or str(value.get("message") or "完成"))
        else:
            if action not in READS:
                self._lifecycle.finish_operation(action, {}, "")
            self._notice("完成")

        state.finish(error)
        self.changed.emit()
        if action == "list_logs":
            self.logsChanged.emit()
        self.resultReady.emit(action, value)

        if action in POST_OP_REFRESH:
            self._queue_post_op_refresh(action)
        elif self._queued_refreshes and not self._refresh_timer.isActive():
            self._refresh_timer.start(20)

    def close(self) -> None:
        self.cancel()
        self._refresh_timer.stop()
        self._progress_timer.stop()
        for thread in self._threads:
            thread.quit()
        for thread in self._threads:
            thread.wait()
