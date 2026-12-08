"""Measure real Qt Quick frames and ten seconds of quiet operation on Windows."""

import json
import os
import sys
from pathlib import Path
from statistics import quantiles
from tempfile import TemporaryDirectory
from time import perf_counter, process_time


def main() -> None:
    started = perf_counter()

    import win32api
    import win32process
    from PySide6.QtCore import QEventLoop, QTimer, QUrl
    from PySide6.QtQml import QQmlApplicationEngine
    from PySide6.QtQuick import QQuickWindow
    from PySide6.QtWidgets import QApplication

    import patmail_desktop
    from patmail_desktop.bootstrap.backend import DesktopBackend
    from patmail_desktop.presentation.viewmodels.desktop import DesktopViewModel

    app = QApplication(sys.argv)
    with TemporaryDirectory(prefix="patmail-benchmark-") as data:
        vm = DesktopViewModel(DesktopBackend(Path(data)))
        engine = QQmlApplicationEngine()
        engine.rootContext().setContextProperty("vm", vm)
        qml = Path(patmail_desktop.__file__).parent / "presentation" / "qml" / "Main.qml"
        engine.load(QUrl.fromLocalFile(str(qml)))
        if not engine.rootObjects() or not isinstance(window := engine.rootObjects()[0], QQuickWindow):
            vm.close()
            raise RuntimeError("QML window did not load")

        def frame() -> None:
            loop = QEventLoop()
            deadline = QTimer()
            deadline.setSingleShot(True)
            deadline.timeout.connect(loop.quit)
            window.frameSwapped.connect(loop.quit)
            try:
                deadline.start(2000)
                window.requestUpdate()
                loop.exec()
                if not deadline.isActive():
                    raise RuntimeError("No Qt Quick frame presented")
            finally:
                deadline.stop()
                window.frameSwapped.disconnect(loop.quit)

        try:
            window.setPersistentGraphics(False)
            window.setPersistentSceneGraph(False)
            frame()
            startup = (perf_counter() - started) * 1000
            switching = []
            for _ in range(5):
                for page in (1, 2, 3, 4, 5, 6, 7, 0):
                    before = perf_counter()
                    window.setProperty("page", page)
                    frame()
                    if not window.property("pageReady"):
                        raise RuntimeError(f"Page {page} was not loaded")
                    switching.append((perf_counter() - before) * 1000)
            window.hide()
            window.releaseResources()
            app.processEvents()
            idle_start, cpu_start = perf_counter(), process_time()
            loop = QEventLoop()
            QTimer.singleShot(10_000, loop.quit)
            loop.exec()
            idle_cpu = (process_time() - cpu_start) / (perf_counter() - idle_start) * 100
            memory = win32process.GetProcessMemoryInfo(win32api.GetCurrentProcess())["WorkingSetSize"]
            print(
                json.dumps(
                    {
                        "qpa": app.platformName(),
                        "renderer_override": os.environ.get("QT_QUICK_BACKEND", ""),
                        "startup_to_first_frame_ms": round(startup, 2),
                        "samples": len(switching),
                        "p95_page_switch_ms": round(quantiles(switching, n=20, method="inclusive")[18], 2),
                        "max_page_switch_ms": round(max(switching), 2),
                        "idle_working_set_mib": round(memory / 1024**2, 2),
                        "idle_cpu_percent_of_one_core": round(idle_cpu, 3),
                    }
                )
            )
        finally:
            vm.close()


if __name__ == "__main__":
    main()
