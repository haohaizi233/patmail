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
STEP_LABELS = {
    "check_browser_version": "检查浏览器版本",
    "check_browser_policy": "检查企业策略",
    "business_admission": "确认业务空闲",
    "prepare_package": "准备扩展文件",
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


class PageState(QObject):
    changed = Signal()

    def __init__(self, parent: QObject) -> None:
        super().__init__(parent)
        self._values: dict[str, Any] = {}
        self._pending = False
        self._error = ""
        self._loaded = False

    @Property(dict, notify=changed)
    def values(self) -> dict[str, Any]:
        return self.snapshot()

    def snapshot(self) -> dict[str, Any]:
        return self._values

    @Property(bool, notify=changed)
    def busy(self) -> bool:
        return self._pending

    @Property(bool, notify=changed)
    def loaded(self) -> bool:
        return self._loaded

    @Property(str, notify=changed)
    def error(self) -> str:
        return self._error

    def start(self) -> None:
        self._pending, self._error = True, ""
        self.changed.emit()

    def update(self, values: dict[str, Any]) -> None:
        self._values = {**self._values, **values}
        self.changed.emit()

    def finish(self, error: str) -> None:
        self._pending, self._loaded, self._error = False, True, error
        self.changed.emit()


class Worker(QObject):
    requested = Signal(str, object)
    progress = Signal(str, object)
    finished = Signal(str, object)

    def __init__(self, backend: Any) -> None:
        super().__init__()
        self.backend = backend
        self.requested.connect(self.invoke)

    @Slot(str, object)
    def invoke(self, action: str, arguments: dict[str, object]) -> None:
        try:
            result = self.backend.invoke(action, arguments, lambda value: self.progress.emit(action, value))
        except Exception as error:
            result = {"error": str(error) if not hasattr(error, "request") else "网络请求失败"}
        self.finished.emit(action, result)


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
        self._pending: set[str] = set()
        self._tracked_stage = -1
        self._setting_key = ""
        self._sections = [PageState(self) for _ in PAGES]
        self._threads: list[QThread] = []
        self._reader = self._worker(backend)
        self._operator = self._worker(backend)
        self._latest_progress: dict[str, Any] | None = None
        self._install_steps: list[dict[str, Any]] = []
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
        return any(action not in READS for action in self._pending)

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

    @Slot(int, result=QObject)
    def section(self, page: int) -> PageState:
        return self._sections[max(0, min(page, len(self._sections) - 1))]

    @Slot(int)
    def refreshPage(self, page: int) -> None:
        if 0 <= page < len(PAGES):
            self._request(PAGES[page])
            if page == 0:
                self._request("list_logs")
                self._request("browser_env")
            if page == 1:
                self._request("extension_state")

    def _section_for(self, action: str) -> PageState:
        if action in {"bind", "inspect_extension"} or action in {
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
        if action in self._pending:
            self._notice("此操作已在处理")
            return
        if action not in READS and self.busy:
            self._notice("已有更新操作正在运行")
            return
        self._pending.add(action)
        self._section_for(action).start()
        if action in INSTALL_ACTIONS:
            self._install_steps = []
            self.installStepsChanged.emit()
        if action == "download":
            self._progress = 0
            self.progressChanged.emit()
            self._set_update({"state": "DOWNLOADING"})
        elif action in {"check_updates", "auto_cycle"}:
            self._tracked_stage = -1
            self._set_update({"state": "CHECKING"})
        self._notice("正在处理")
        self.changed.emit()
        worker = self._reader if action in READS else self._operator
        worker.requested.emit(action, arguments or {})

    @Slot(str)
    def run(self, action: str) -> None:
        self._request(action)

    @Slot(str, "QVariantMap")
    def runWith(self, action: str, arguments: dict) -> None:
        self._request(action, dict(arguments))

    @Slot()
    def cancel(self) -> None:
        callback: Callable[[], None] | None = getattr(self._backend, "cancel", None)
        if callback and self._pending & {"download", "auto_cycle"}:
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
        self.changed.emit()

    @Slot(str, object)
    def _on_progress(self, action: str, value: object) -> None:
        if not isinstance(value, dict) or action not in self._pending:
            return
        if value.get("event") == "step":
            self._append_install_step(value)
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
        self.installStepsChanged.emit()

    @Slot()
    def _flush_progress(self) -> None:
        value, self._latest_progress = self._latest_progress, None
        if value is not None:
            fraction = float(value.get("fraction", 0))
            self._progress = max(0, min(100, int(value.get("percent", fraction * 100))))
            self._set_update(value)
            self.progressChanged.emit()

    @Slot(str, object)
    def _on_finished(self, action: str, value: object) -> None:
        if action not in READS:
            self._flush_progress()
        self._pending.discard(action)
        state = self._section_for(action)
        error = ""
        if isinstance(value, dict):
            error = str(value.get("error") or "")
            if not error or action in LIFECYCLE_ACTIONS:
                if action in {
                    "check_updates",
                    "download",
                    "install_update",
                    "recover",
                    "rollback",
                    "auto_cycle",
                }:
                    self._set_update(value)
                else:
                    state.update(value)
                if (
                    action == "status"
                    and isinstance(value.get("settings"), dict)
                    and not self._sections[7].busy
                ):
                    self._sections[7].update(value["settings"])
            elif action in {"check_updates", "download", "install_update"}:
                self._set_update({"state": "FAILED"})
            if action in INSTALL_ACTIONS and isinstance(value.get("steps"), list):
                self._install_steps = []
                for index, step in enumerate(value["steps"]):
                    if isinstance(step, dict):
                        self._append_install_step({"index": index, **step})
            self._notice(error or str(value.get("message") or "完成"))
        else:
            self._notice("完成")
        state.finish(error)
        self.changed.emit()
        if action == "list_logs":
            self.logsChanged.emit()
        self.resultReady.emit(action, value)

    def close(self) -> None:
        self.cancel()
        for thread in self._threads:
            thread.quit()
        for thread in self._threads:
            thread.wait()
