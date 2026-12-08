"""Capture the rendered Windows UI with an isolated temporary application database."""

import argparse
from collections.abc import Callable
from pathlib import Path
from tempfile import TemporaryDirectory
from time import sleep

from PySide6.QtCore import QMetaObject, QObject, QTimer
from PySide6.QtQml import QQmlApplicationEngine
from PySide6.QtQuick import QQuickWindow
from PySide6.QtWidgets import QApplication

import patmail_desktop
from patmail_desktop.bootstrap.backend import DesktopBackend
from patmail_desktop.presentation.viewmodels.desktop import DesktopViewModel

PAGES = ("overview", "extensions", "updates", "versions", "services", "security", "logs", "settings")


class FixtureBackend(DesktopBackend):
    def invoke(
        self,
        action: str,
        arguments: dict[str, object],
        progress: Callable[[dict[str, object]], None] | None = None,
    ) -> dict[str, object]:
        if action == "history":
            return {
                "history": [
                    {
                        "id": 42,
                        "version": "1.0.0-test",
                        "installed_at": "隔离夹具",
                        "backup": True,
                        "current": False,
                        "notes": "测试夹具，不对应真实更新包。",
                    }
                ]
            }
        if action == "download":
            if progress:
                progress(
                    {
                        "state": "DOWNLOADING",
                        "fraction": 0.45,
                        "received": 4608000,
                        "total": 10240000,
                        "speed": 2457600,
                        "eta": 2.3,
                        "latestVersion": "1.0.1-test",
                    }
                )
            sleep(1.5)
            return {"error": "隔离测试：更新摘要校验失败"}
        return super().invoke(action, arguments, progress)


def capture(destination: Path, width: int, height: int, scenarios: bool) -> None:
    app = QApplication([])
    if app.platformName() != "windows":
        raise RuntimeError("Screenshots require the Windows QPA")
    engine = QQmlApplicationEngine()
    destination.mkdir(parents=True, exist_ok=True)
    errors: list[str] = []

    with TemporaryDirectory(prefix="patmail-capture-") as directory:
        backend = FixtureBackend(Path(directory)) if scenarios else DesktopBackend(Path(directory))
        vm = DesktopViewModel(backend)
        engine.rootContext().setContextProperty("vm", vm)
        engine.load(str(Path(patmail_desktop.__file__).parent / "presentation" / "qml" / "Main.qml"))
        roots = engine.rootObjects()
        if not roots or not isinstance(roots[0], QQuickWindow):
            vm.close()
            raise RuntimeError("Unable to load a Windows Qt Quick window")
        window = roots[0]
        window.resize(width, height)
        window.setProperty("previewTheme", "dark")
        window.setProperty("fixtureLabel", "隔离测试夹具" if scenarios else "")
        vm.refreshPage(0)
        app.aboutToQuit.connect(vm.close)

        def image(name: str) -> None:
            frame = window.grabWindow()
            if (
                not window.property("pageReady")
                or frame.isNull()
                or not frame.save(str(destination / f"{name}.png"))
            ):
                errors.append(name)

        def dialog(name: str) -> None:
            target = window.findChild(QObject, name)
            if target is None or not QMetaObject.invokeMethod(target, "open"):
                errors.append(name)

        def step(index: int) -> None:
            if index > 0:
                image(PAGES[index - 1])
            if index < len(PAGES):
                window.setProperty("page", index)
                QTimer.singleShot(350, lambda: step(index + 1))
                return
            window.setProperty("page", 0)
            window.setProperty("previewTheme", "light")
            QTimer.singleShot(350, finish_pages)

        def finish_pages() -> None:
            image("light")
            if not scenarios:
                app.quit()
                return
            window.setProperty("previewTheme", "dark")
            window.setProperty("page", 2)
            vm.run("download")
            QTimer.singleShot(500, lambda: image("downloading"))
            QTimer.singleShot(1950, failure)

        def failure() -> None:
            image("download-failure")
            window.setProperty("page", 3)
            QTimer.singleShot(400, rollback)

        def rollback() -> None:
            pages = window.findChildren(QObject)
            for page in pages:
                if page.metaObject().className().startswith("VersionsPage"):
                    page.setProperty("selected", {"version": "1.0.0-test", "backup": True, "id": 42})
                    break
            else:
                errors.append("versions page fixture")
            dialog("rollbackConfirmation")
            QTimer.singleShot(350, binding)

        def binding() -> None:
            image("rollback-confirmation")
            target = window.findChild(QObject, "rollbackConfirmation")
            if target is not None:
                QMetaObject.invokeMethod(target, "close")
            window.setProperty("page", 1)
            QTimer.singleShot(350, show_binding)

        def show_binding() -> None:
            dialog("bindingWizard")
            QTimer.singleShot(350, finish)

        def finish() -> None:
            image("first-bind-wizard")
            app.quit()

        QTimer.singleShot(350, lambda: step(0))
        app.exec()
    if errors:
        raise RuntimeError("Could not capture: " + ", ".join(errors))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--width", type=int, default=1280)
    parser.add_argument("--height", type=int, default=820)
    parser.add_argument("--scenarios", action="store_true")
    args = parser.parse_args()
    capture(args.output, args.width, args.height, args.scenarios)


if __name__ == "__main__":
    main()
