from __future__ import annotations

import hashlib
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from time import perf_counter

from PySide6.QtCore import QLockFile, QStandardPaths, Qt, QTimer, QUrl
from PySide6.QtGui import QAction
from PySide6.QtNetwork import QLocalServer, QLocalSocket
from PySide6.QtQml import QQmlApplicationEngine
from PySide6.QtQuick import QQuickWindow
from PySide6.QtWidgets import QApplication, QMenu, QStyle, QSystemTrayIcon

import patmail_desktop
from patmail_desktop.bootstrap.backend import DesktopBackend
from patmail_desktop.infrastructure.browser import NamedPipeServer
from patmail_desktop.presentation.viewmodels.desktop import DesktopViewModel


def run_gui(data_dir: Path, app: QApplication, *, smoke: bool, started: float) -> int:
    data_dir.mkdir(parents=True, exist_ok=True)
    lock = QLockFile(str(data_dir / "patmail-desktop.lock"))
    activation_name = "patmail-desktop-" + hashlib.sha256(str(data_dir).encode()).hexdigest()[:20]
    if not lock.tryLock(0):
        client = QLocalSocket()
        client.connectToServer(activation_name)
        return 0 if client.waitForConnected(1200) else 1

    backend = DesktopBackend(data_dir=data_dir)
    vm = DesktopViewModel(backend)
    engine = QQmlApplicationEngine()
    engine.rootContext().setContextProperty("vm", vm)
    qml = Path(patmail_desktop.__file__).parent / "presentation" / "qml" / "Main.qml"
    engine.load(QUrl.fromLocalFile(str(qml)))
    if not engine.rootObjects():
        vm.close()
        return 1
    window = engine.rootObjects()[0]
    if not isinstance(window, QQuickWindow):
        vm.close()
        return 1
    window.setPersistentGraphics(False)
    window.setPersistentSceneGraph(False)
    window.visibleChanged.connect(lambda visible: None if visible else window.releaseResources())
    if smoke:
        if not window.property("pageReady"):
            vm.close()
            return 1
        if app.platformName() == "windows":
            window.frameSwapped.connect(app.quit, Qt.ConnectionType.QueuedConnection)
            QTimer.singleShot(5000, lambda: app.exit(2))
        else:
            QTimer.singleShot(0, app.quit)
        app.aboutToQuit.connect(vm.close)
        result = app.exec()
        print(f"qml_startup_ms={(perf_counter() - started) * 1000:.1f}")
        return result

    def show() -> None:
        window.showNormal()
        window.raise_()
        window.requestActivate()

    server = QLocalServer(app)
    server.setSocketOptions(QLocalServer.SocketOption.UserAccessOption)

    def activate_existing() -> None:
        connection = server.nextPendingConnection()
        if connection:
            connection.disconnectFromServer()
            connection.deleteLater()
        show()

    server.newConnection.connect(activate_existing)
    QLocalServer.removeServer(activation_name)
    server.listen(activation_name)
    if sys.platform == "win32":
        pipe = NamedPipeServer(backend.native_message)
        Thread(target=pipe.serve_forever, daemon=True, name="patmail-native-ipc").start()

    tray = QSystemTrayIcon(app)
    tray.setIcon(app.style().standardIcon(QStyle.StandardPixmap.SP_ComputerIcon))
    tray.setToolTip("Patmail 桌面管理中心")
    menu = QMenu()

    def show_page(page: int, action: str) -> None:
        show()
        window.setProperty("page", page)
        vm.run(action)

    for label, callback in [
        ("打开管理中心", show),
        ("检查更新", lambda: vm.run("check_updates")),
        ("查看当前版本", lambda: show_page(0, "status")),
        ("查看运行状态", lambda: show_page(4, "services")),
        ("退出", app.quit),
    ]:
        action = QAction(label, menu)
        action.triggered.connect(callback)
        menu.addAction(action)
    pause = QAction("暂停自动检查", menu)
    menu.insertAction(menu.actions()[-1], pause)
    pause.triggered.connect(lambda: vm.configure({"autoCheck": not backend.settings()["autoCheck"]}))
    tray.setContextMenu(menu)
    tray.activated.connect(
        lambda reason: show() if reason == QSystemTrayIcon.ActivationReason.Trigger else None
    )
    tray_available = tray.isSystemTrayAvailable()
    window.setProperty("allowTray", tray_available)
    if tray_available:
        tray.show()
        if "--tray" in sys.argv:
            window.hide()

    def check() -> None:
        settings = backend.settings()
        if settings["autoCheck"] and not vm.busy:
            vm.run("auto_cycle")

    timer = QTimer(app)
    timer.timeout.connect(check)

    def update_schedule() -> None:
        settings = backend.settings()
        timer.start(int(settings["checkMinutes"]) * 60_000)
        pause.setText("暂停自动检查" if settings["autoCheck"] else "恢复自动检查")

    vm.resultReady.connect(lambda action, _: update_schedule() if action == "save_settings" else None)
    update_schedule()
    vm.refreshPage(0)
    QTimer.singleShot(1000, check)
    app.aboutToQuit.connect(vm.close)
    return app.exec()


def main() -> int:
    started = perf_counter()
    app = QApplication(sys.argv)
    app.setApplicationName("Patmail Desktop Manager")
    app.setOrganizationName("Patmail")
    if "--smoke-test" in sys.argv:
        with TemporaryDirectory(prefix="patmail-smoke-") as smoke_dir:
            return run_gui(Path(smoke_dir), app, smoke=True, started=started)
    location = QStandardPaths.writableLocation(QStandardPaths.StandardLocation.AppLocalDataLocation)
    app.setQuitOnLastWindowClosed(True)
    return run_gui(Path(location), app, smoke=False, started=started)


if __name__ == "__main__":
    raise SystemExit(main())
