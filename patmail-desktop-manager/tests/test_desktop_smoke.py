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
    vm.close()
