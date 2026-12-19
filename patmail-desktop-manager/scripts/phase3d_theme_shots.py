"""Phase 3D theme acceptance — light/dark renders of the wizard and management pages.

Loads the real QML + :class:`DesktopViewModel` against a fixture backend
(deterministic employee-facing states: installable, installed, failed with
classified guidance, disabled extension) and grabs the window in both themes,
so theme adaptation is judged from renders rather than from code inspection.

Fixture data is UI-shape evidence only; real install behavior is proven by
``phase3d_install_roundtrip.py``.

Usage (from patmail-desktop-manager/):

    .venv/Scripts/python.exe scripts/phase3d_theme_shots.py \
        --out docs/evidence
"""

from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path
from typing import Any, cast

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

import shiboken6  # noqa: E402
from PySide6.QtQml import QQmlApplicationEngine  # noqa: E402
from PySide6.QtQuick import QQuickWindow  # noqa: E402
from PySide6.QtWidgets import QApplication  # noqa: E402

from patmail_desktop.presentation.viewmodels.desktop import DesktopViewModel  # noqa: E402

INSTALL_OK = {
    "installStatus": "COMPLETED",
    "extensionId": "fjebabccpolmbnnnjicpofgeegfbmcbi",
    "installPath": "C:/Users/staff/AppData/Local/Patmail/extension/current",
    "transactionId": "9b64c4c3",
    "message": "安装完成",
    "steps": [
        {"operation": "prepare_package", "status": "SUCCESS"},
        {"operation": "load_unpacked_extension", "status": "SUCCESS"},
        {"operation": "verify_extension", "status": "SUCCESS"},
    ],
}
INSTALL_FAILED = {
    "installStatus": "FAILED",
    "extensionId": "",
    "installPath": "",
    "transactionId": "9b64c4c4",
    "errorCode": "UI_SELECTOR_NOT_FOUND",
    "userMessage": "暂时无法定位浏览器中的操作入口。",
    "nextStep": "请保持扩展管理页面打开后重试，或使用手动引导完成安装。",
    "retryable": True,
    "needsUser": False,
    "error": "暂时无法定位浏览器中的操作入口。",
    "steps": [
        {"operation": "prepare_package", "status": "SUCCESS"},
        {"operation": "load_unpacked_extension", "status": "FAILED", "error": "UI_SELECTOR_NOT_FOUND"},
    ],
}
STATUS = {
    "status": "管理器运行中",
    "version": "2.0.2",
    "runningVersion": "2.0.2",
    "desktopVersion": "0.3.0",
    "browser": "已握手 · 2.0.2 · 准入前置未满足",
    "installReady": False,
    "installReadiness": ["已绑定扩展尚未建立有效会话"],
    "binding": {
        "path": "C:/Users/staff/AppData/Local/Patmail/extension/current",
        "extensionId": "fjebabccpolmbnnnjicpofgeegfbmcbi",
    },
    "latestVersion": "2.0.2",
    "pending": [],
    "settings": {"theme": "dark", "channel": "stable", "minimizeToTray": True},
}
BROWSER_ENV: dict[str, Any] = {
    "browserEnv": {
        "found": True,
        "path": "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "version": "156.0.8078.80",
        "channel": "stable",
        "supported": True,
        "policyAllowed": True,
        "errorCode": "",
        "userMessage": "",
        "nextStep": "",
    },
    "profiles": [{"directoryName": "Profile 1", "displayName": "工作", "isDefault": False}],
    "targetProfile": {"directoryName": "Profile 1", "displayName": "工作"},
    "packageSource": {"path": "C:/Users/staff/AppData/Local/Patmail/extension", "ready": True},
    "installState": {
        "installed": True,
        "version": "2.0.2",
        "extensionId": "fjebabccpolmbnnnjicpofgeegfbmcbi",
        "enabled": True,
        "pinned": True,
        "path": "C:/Users/staff/AppData/Local/Patmail/extension/current",
    },
    "installReady": False,
    "installReadiness": ["已绑定扩展尚未建立有效会话"],
}
EXTENSION_STATE = {
    "extensionState": {
        "installed": True,
        "extensionId": "fjebabccpolmbnnnjicpofgeegfbmcbi",
        "name": "PatMail",
        "version": "2.0.2",
        "enabled": False,
        "pinned": False,
        "location": "unpacked",
    }
}
LOGS = {
    "logs": [
        {"timestamp": "2026-12-19 20:41:03", "state": "COMPLETED", "message": "install finished: COMPLETED"},
        {
            "timestamp": "2026-12-19 20:40:12",
            "state": "LOADING_EXTENSION",
            "message": "load_unpacked_extension: SUCCESS",
        },
    ]
}


class FixtureBackend:
    """Deterministic employee-facing states for theme renders (test-only)."""

    def __init__(self, install_outcome: dict) -> None:
        self.install_outcome = install_outcome

    def invoke(self, action, arguments, progress):
        if action == "install_extension":
            for index, step in enumerate(self.install_outcome["steps"]):
                progress({"event": "step", "index": index, **step})
            return dict(self.install_outcome)
        if action == "browser_env":
            return {
                **BROWSER_ENV,
                **(
                    {}
                    if self.install_outcome["installStatus"] == "COMPLETED"
                    else {
                        "installState": {
                            **BROWSER_ENV["installState"],
                            "installed": False,
                            "version": "",
                            "enabled": False,
                            "pinned": False,
                        }
                    }
                ),
            }
        if action == "extension_state":
            return dict(EXTENSION_STATE)
        if action == "list_logs":
            return dict(LOGS)
        return dict(STATUS)

    def cancel(self) -> None:
        return


def wait_for(app: QApplication, predicate, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        app.processEvents()
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=Path("docs/evidence"))
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    app = QApplication(sys.argv)
    shots: list[dict[str, str]] = []
    for install_outcome, state_name in ((INSTALL_OK, "success"), (INSTALL_FAILED, "failure")):
        for theme in ("light", "dark"):
            vm = DesktopViewModel(FixtureBackend(install_outcome))
            engine = QQmlApplicationEngine()
            engine.rootContext().setContextProperty("vm", vm)
            qml = (
                Path(__file__).resolve().parent.parent
                / "src"
                / "patmail_desktop"
                / "presentation"
                / "qml"
                / "Main.qml"
            )
            engine.load(str(qml))
            if not engine.rootObjects():
                print(f"failed to load QML for {state_name}/{theme}")
                vm.close()
                return 1
            raw_window = engine.rootObjects()[0]
            # rootObjects() downcasts to QWindow; re-wrap to reach grabWindow.
            window = cast(
                QQuickWindow,
                shiboken6.wrapInstance(int(shiboken6.getCppPointer(raw_window)[0]), QQuickWindow),
            )
            window.setProperty("fixtureLabel", "3D 验收")
            window.setProperty("previewTheme", theme)
            window.show()
            try:
                wait_for(app, lambda: bool(window.property("pageReady")))
                vm.run("status")
                vm.run("browser_env")
                wait_for(app, lambda: not vm.busy)
                if state_name == "failure":
                    vm.runWith("install_extension", {"source": "", "profile": ""})
                    wait_for(app, lambda: not vm.busy)
                for page, page_name in ((0, "overview"), (1, "extensions")):
                    window.setProperty("page", page)
                    wait_for(app, lambda: bool(window.property("pageReady")))
                    vm.refreshPage(page)
                    wait_for(app, lambda: not vm.busy)
                    # Let Button color Behaviors settle — but pump the event
                    # loop while waiting: ColorAnimation advances on GUI timer
                    # ticks, so a plain sleep freezes the transition mid-flight
                    # and the shot would show half-way colors (measured).
                    wait_for(app, lambda: False, timeout=0.5)
                    image = window.grabWindow()
                    target = args.out / f"phase3d-theme-{page_name}-{theme}-{state_name}.png"
                    if image.isNull() or not image.save(str(target)):
                        print(f"grab failed: {target}")
                        vm.close()
                        return 1
                    shots.append(
                        {"shot": str(target), "theme": theme, "page": page_name, "state": state_name}
                    )
            finally:
                window.close()
                vm.close()
                engine.deleteLater()
    print(f"captured {len(shots)} shots")
    for shot in shots:
        print(shot["shot"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
