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


def test_install_steps_stream_real_progress_into_the_viewmodel(qtbot) -> None:
    class Backend(FakeBackend):
        def invoke(self, action, arguments, progress):
            if action == "install_extension":
                progress({"event": "step", "index": 0, "operation": "prepare_package", "status": "SUCCESS"})
                progress(
                    {
                        "event": "step",
                        "index": 1,
                        "operation": "load_unpacked_extension",
                        "status": "FAILED",
                        "error": "UI_SELECTOR_NOT_FOUND",
                    }
                )
                return {
                    "installStatus": "FAILED",
                    "error": "暂时无法定位浏览器中的操作入口。",
                    "userMessage": "暂时无法定位浏览器中的操作入口。",
                    "nextStep": "请保持扩展管理页面打开后重试。",
                    "steps": [
                        {"operation": "prepare_package", "status": "SUCCESS"},
                        {
                            "operation": "load_unpacked_extension",
                            "status": "FAILED",
                            "error": "UI_SELECTOR_NOT_FOUND",
                        },
                    ],
                }
            return super().invoke(action, arguments, progress)

    vm = DesktopViewModel(Backend())
    try:
        vm.runWith("install_extension", {"source": "", "profile": ""})
        qtbot.waitUntil(lambda: bool(vm.installSteps) and vm.installSteps[-1]["mode"] == "失败", timeout=2000)
        steps = vm.installSteps
        assert [step["operation"] for step in steps] == ["prepare_package", "load_unpacked_extension"]
        assert steps[0]["mode"] == "完成" and steps[1]["mode"] == "失败"
        assert steps[1]["label"] == "加载扩展到浏览器"
    finally:
        vm.close()
