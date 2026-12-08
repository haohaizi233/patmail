from __future__ import annotations

from pathlib import Path

from PySide6.QtCore import QEventLoop, QTimer
from PySide6.QtQml import QQmlApplicationEngine

from patmail_desktop.presentation.viewmodels.desktop import DesktopViewModel


class FakeBackend:
    def invoke(self, action: str, arguments: dict[str, object], progress: object) -> dict[str, object]:
        return {"action": action, "arguments": arguments}


def test_viewmodel_dispatches_backend_action(qtbot) -> None:
    vm = DesktopViewModel(FakeBackend())
    loop = QEventLoop()
    vm.resultReady.connect(lambda *_: loop.quit())
    vm.run("status")
    QTimer.singleShot(2000, loop.quit)
    loop.exec()
    assert vm.message == "完成"
    vm.close()


def test_qml_loads_offscreen(qtbot) -> None:
    vm = DesktopViewModel(FakeBackend())
    engine = QQmlApplicationEngine()
    engine.rootContext().setContextProperty("vm", vm)
    qml = Path(__file__).parents[1] / "src" / "patmail_desktop" / "presentation" / "qml" / "Main.qml"
    engine.load(str(qml))
    assert engine.rootObjects()
    window = engine.rootObjects()[0]
    try:
        for page in range(8):
            assert window.setProperty("page", page)
            qtbot.waitUntil(lambda: bool(window.property("pageReady")))
        assert window.setProperty("previewTheme", "light")
        assert window.property("previewTheme") == "light"
    finally:
        vm.close()


def test_history_loads_while_download_is_active(qtbot) -> None:
    from threading import Event

    download_started = Event()
    release = Event()

    class Backend(FakeBackend):
        def invoke(self, action, arguments, progress):
            if action == "download":
                download_started.set()
                release.wait(4)
            return super().invoke(action, arguments, progress)

    vm = DesktopViewModel(Backend())
    seen = []
    vm.resultReady.connect(lambda action, _: seen.append(action))
    try:
        vm.run("download")
        qtbot.waitUntil(download_started.is_set)
        vm.run("history")
        qtbot.waitUntil(lambda: "history" in seen, timeout=800)
        assert "download" not in seen
    finally:
        release.set()
        vm.close()
