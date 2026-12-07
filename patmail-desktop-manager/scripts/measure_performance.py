"""Measure source UI startup, route switching and ten seconds of quiet operation."""

import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter, process_time


def main() -> None:
    started = perf_counter()

    import win32api
    import win32process
    from PySide6.QtCore import QEventLoop, QTimer, QUrl
    from PySide6.QtQml import QQmlApplicationEngine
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
        if not engine.rootObjects():
            vm.close()
            raise RuntimeError("QML did not load")
        app.processEvents()
        startup = (perf_counter() - started) * 1000
        window = engine.rootObjects()[0]
        switching = []
        for page in range(8):
            before = perf_counter()
            window.setProperty("page", page)
            app.processEvents()
            switching.append((perf_counter() - before) * 1000)
        window.hide()  # type: ignore[attr-defined]
        app.processEvents()
        idle_start, cpu_start = perf_counter(), process_time()
        loop = QEventLoop()
        QTimer.singleShot(10_000, loop.quit)
        loop.exec()
        idle_cpu = (process_time() - cpu_start) / (perf_counter() - idle_start) * 100
        process = win32api.GetCurrentProcess()
        memory = win32process.GetProcessMemoryInfo(process)["WorkingSetSize"]
        vm.close()
        print(
            json.dumps(
                {
                    "qpa": os.environ.get("QT_QPA_PLATFORM", "default"),
                    "startup_to_qml_ms": round(startup, 2),
                    "max_page_switch_ms": round(max(switching), 2),
                    "idle_working_set_mib": round(memory / 1024**2, 2),
                    "idle_cpu_percent_of_one_core": round(idle_cpu, 3),
                }
            )
        )


if __name__ == "__main__":
    main()
