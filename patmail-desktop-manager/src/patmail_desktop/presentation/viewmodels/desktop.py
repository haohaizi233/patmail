from collections.abc import Callable
from typing import Any

from PySide6.QtCore import Property, QObject, QThread, Signal, Slot


class Worker(QObject):
    requested = Signal(str, object)
    progress = Signal(object)
    finished = Signal(str, object)

    def __init__(self, backend: Any) -> None:
        super().__init__()
        self.backend = backend
        self.requested.connect(self.invoke)

    @Slot(str, object)
    def invoke(self, action: str, arguments: dict[str, object]) -> None:
        try:
            result = self.backend.invoke(action, arguments, self.progress.emit)
        except Exception as error:
            result = {"error": str(error) if not hasattr(error, "request") else "网络请求失败"}
        self.finished.emit(action, result)


class DesktopViewModel(QObject):
    changed = Signal()
    messageChanged = Signal()
    progressChanged = Signal()
    logsChanged = Signal()
    resultReady = Signal(str, object)

    def __init__(self, backend: Any) -> None:
        super().__init__()
        self._backend = backend
        self._message = "就绪"
        self._progress = 0
        self._data: dict[str, Any] = {"history": [], "logs": [], "settings": {}}
        self._busy = False
        self._thread = QThread(self)
        self._job = Worker(backend)
        self._job.moveToThread(self._thread)
        self._job.progress.connect(self._on_progress)
        self._job.finished.connect(self._on_finished)
        self._thread.start()

    @Property(str, notify=messageChanged)
    def message(self) -> str:
        return self._message

    @Property(int, notify=progressChanged)
    def progress(self) -> int:
        return self._progress

    @Property(list, notify=logsChanged)
    def logs(self) -> list[dict[str, object]]:
        return self._data["logs"]

    @Property(dict, notify=changed)
    def data(self) -> dict[str, Any]:
        return self._data

    @Property(bool, notify=changed)
    def busy(self) -> bool:
        return self._busy

    def _request(self, action: str, arguments: dict[str, object] | None = None) -> None:
        if self._busy:
            return
        self._busy = True
        self._message = "处理中"
        self.changed.emit()
        self.messageChanged.emit()
        self._job.requested.emit(action, arguments or {})

    @Slot(str)
    def run(self, action: str) -> None:
        if action in {"download", "install_update"}:
            self._progress = 0
            self.progressChanged.emit()
        self._request(action)

    @Slot()
    def cancel(self) -> None:
        callback: Callable[[], None] | None = getattr(self._backend, "cancel", None)
        if callback:
            callback()
            self._message = "已请求暂停下载"
            self.messageChanged.emit()

    @Slot(str, str)
    def bind(self, path: str, extension_id: str) -> None:
        self._request("bind", {"path": path, "extension_id": extension_id})

    @Slot(str, str, str)
    def saveSettings(self, owner: str, repository: str, channel: str) -> None:
        self._request("save_settings", {"owner": owner, "repository": repository, "channel": channel})

    @Slot("QVariantMap")
    def configure(self, values: dict[str, object]) -> None:
        self._request("save_settings", values)

    @Slot(int)
    def rollback(self, record_id: int) -> None:
        self._request("rollback", {"id": record_id, "authorized": True})

    @Slot(object)
    def _on_progress(self, value: object) -> None:
        if isinstance(value, dict):
            self._data = {**self._data, **value}
            if "fraction" in value or "percent" in value:
                self._progress = int(value.get("percent", value.get("fraction", 0) * 100))
            self._message = str(value.get("message", value.get("state", "处理中")))
        self.changed.emit()
        self.progressChanged.emit()
        self.messageChanged.emit()

    @Slot(str, object)
    def _on_finished(self, action: str, value: object) -> None:
        self._busy = False
        if isinstance(value, dict):
            if action in {"save_settings", "load_settings", "settings"} and "error" not in value:
                self._data = {**self._data, "settings": value}
            elif action == "list_logs" and "items" in value:
                self._data = {**self._data, "logs": value["items"]}
            else:
                self._data = {**self._data, **value}
            self._message = str(value.get("error") or value.get("message") or "完成")
        else:
            self._message = "完成"
        self.changed.emit()
        self.logsChanged.emit()
        self.messageChanged.emit()
        self.resultReady.emit(action, value)

    def close(self) -> None:
        if self._busy:
            self.cancel()
        self._thread.quit()
        self._thread.wait()
