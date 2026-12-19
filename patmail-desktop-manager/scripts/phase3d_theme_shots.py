"""Phase 3F visual & behavioral screenshot harness.

Renders the real QML + :class:`DesktopViewModel` against deterministic fixture
scenarios in both light and dark themes, including the standalone
InstallationWizard and the refactored 4-tab Management Center.

Usage (from patmail-desktop-manager/):

    .venv/Scripts/python.exe scripts/phase3d_theme_shots.py --out docs/evidence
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

EXT_ID = "fjebabccpolmbnnnjicpofgeegfbmcbi"


class ScenarioBackend:
    def __init__(self, scenario: str) -> None:
        self.scenario = scenario
        self.installed = scenario in {
            "installed_ok",
            "installed_comm_warning",
            "extensions_disabled",
            "update_available",
            "update_downloading",
        }
        self.enabled = scenario != "extensions_disabled"
        self.pinned = scenario != "install_unpinned"
        self.connected = scenario != "installed_comm_warning"
        self.latest_version = "2.1.0" if scenario.startswith("update_") else "2.0.2"

    def invoke(self, action: str, arguments: dict[str, object], progress: Any) -> dict[str, Any]:
        if action == "browser_env":
            if self.scenario == "wizard_no_chrome":
                return {
                    "browserEnv": {
                        "found": False,
                        "supported": False,
                        "policyAllowed": False,
                        "errorCode": "BROWSER_NOT_FOUND",
                        "userMessage": "没有找到 Chrome 浏览器。请先安装 Chrome 后重试。",
                        "nextStep": "安装或修复 Google Chrome 后点击「重新检测」。",
                    },
                    "profiles": [],
                    "targetProfile": None,
                    "packageSource": {
                        "ready": True,
                        "trustValid": True,
                        "localBundlePresent": True,
                        "localBundleVerified": True,
                        "remoteAvailable": False,
                        "canStartInstall": True,
                    },
                    "installState": {"installed": False},
                    "installReady": False,
                    "installReadiness": [],
                }
            if self.scenario == "wizard_bad_signature":
                return {
                    "browserEnv": {
                        "found": True,
                        "version": "131.0.6778.86",
                        "channel": "stable",
                        "supported": True,
                        "policyAllowed": True,
                        "errorCode": "",
                        "userMessage": "",
                        "nextStep": "",
                    },
                    "profiles": [{"directoryName": "Profile 1", "displayName": "工作", "isDefault": False}],
                    "targetProfile": {"directoryName": "Profile 1", "displayName": "工作"},
                    "packageSource": {
                        "ready": False,
                        "trustValid": True,
                        "localBundlePresent": True,
                        "localBundleVerified": False,
                        "remoteAvailable": False,
                        "canStartInstall": False,
                        "errorCode": "PACKAGE_SIGNATURE_INVALID",
                        "userMessage": "扩展包的发布签名无效，已阻止安装。",
                        "nextStep": "请从公司指定的下载渠道重新获取安装包。",
                    },
                    "installState": {"installed": False},
                    "installReady": False,
                    "installReadiness": [],
                }
            return {
                "browserEnv": {
                    "found": True,
                    "version": "131.0.6778.86",
                    "channel": "stable",
                    "supported": True,
                    "policyAllowed": True,
                    "errorCode": "",
                    "userMessage": "",
                    "nextStep": "",
                },
                "profiles": [
                    {"directoryName": "Default", "displayName": "个人", "isDefault": True},
                    {"directoryName": "Profile 1", "displayName": "工作", "isDefault": False},
                ],
                "targetProfile": {"directoryName": "Profile 1", "displayName": "工作"},
                "packageSource": {
                    "path": "C:/Program Files/Patmail/extension-release",
                    "ready": True,
                    "trustValid": True,
                    "localBundlePresent": True,
                    "localBundleVerified": True,
                    "remoteAvailable": False,
                    "canStartInstall": True,
                },
                "installState": {
                    "installed": self.installed,
                    "version": "2.0.2" if self.installed else "",
                    "extensionId": EXT_ID if self.installed else "",
                    "enabled": self.enabled,
                    "pinned": self.pinned,
                    "path": "C:/Users/staff/AppData/Local/Patmail/extension/current"
                    if self.installed
                    else "",
                },
                "installReady": self.connected,
                "installReadiness": [] if self.connected else ["已绑定扩展尚未建立有效会话"],
            }
        if action == "extension_state":
            if not self.installed:
                return {"extensionState": {"installed": False}}
            return {
                "extensionState": {
                    "installed": True,
                    "extensionId": EXT_ID,
                    "name": "PatMail",
                    "version": "2.0.2",
                    "enabled": self.enabled,
                    "pinned": self.pinned,
                    "path": "C:/Users/staff/AppData/Local/Patmail/extension/current",
                }
            }
        if action == "status":
            return {
                "status": "管理器运行中",
                "desktopVersion": "0.3.0",
                "version": "2.0.2" if self.installed else "",
                "runningVersion": "2.0.2" if (self.installed and self.connected) else "",
                "binding": (
                    {
                        "extensionId": EXT_ID,
                        "path": "C:/Users/staff/AppData/Local/Patmail/extension/current",
                        "profile": "Profile 1",
                    }
                    if self.installed
                    else {}
                ),
                "latestVersion": self.latest_version,
                "installReady": self.connected,
                "installReadiness": [] if self.connected else ["已绑定扩展尚未建立有效会话"],
                "pending": [],
                "settings": {"theme": "light", "channel": "stable", "minimizeToTray": True},
            }
        if action == "install_extension":
            if self.scenario == "install_failure":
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
                    "errorCode": "UI_SELECTOR_NOT_FOUND",
                    "userMessage": "暂时无法定位浏览器中的操作入口。",
                    "nextStep": "请保持扩展管理页面打开后重试。",
                    "error": "暂时无法定位浏览器中的操作入口。",
                    "steps": [
                        {"operation": "prepare_package", "status": "SUCCESS"},
                        {
                            "operation": "load_unpacked_extension",
                            "status": "FAILED",
                            "error": "UI_SELECTOR_NOT_FOUND",
                        },
                    ],
                }
            self.installed = True
            self.enabled = True
            self.pinned = self.scenario != "install_unpinned"
            self.connected = True
            status = "COMPLETED_WITH_WARNINGS" if self.scenario == "install_unpinned" else "COMPLETED"
            msg = "扩展已安装，但未固定到工具栏。" if self.scenario == "install_unpinned" else "安装完成"
            hint = (
                "点击浏览器右上角拼图图标，手动把 Patmail 固定到工具栏。"
                if self.scenario == "install_unpinned"
                else ""
            )
            progress({"event": "step", "index": 0, "operation": "prepare_package", "status": "SUCCESS"})
            progress(
                {"event": "step", "index": 1, "operation": "load_unpacked_extension", "status": "SUCCESS"}
            )
            progress({"event": "step", "index": 2, "operation": "verify_extension", "status": "SUCCESS"})
            return {
                "installStatus": status,
                "extensionId": EXT_ID,
                "installPath": "C:/Users/staff/AppData/Local/Patmail/extension/current",
                "transactionId": "tx-3f-01",
                "userMessage": msg,
                "nextStep": hint,
                "message": msg,
                "steps": [
                    {"operation": "prepare_package", "status": "SUCCESS"},
                    {"operation": "load_unpacked_extension", "status": "SUCCESS"},
                    {"operation": "verify_extension", "status": "SUCCESS"},
                ],
            }
        if action == "check_updates":
            return {
                "state": "UPDATE_AVAILABLE",
                "latestVersion": "2.1.0",
                "releaseNotes": "1. 优化批量邮件处理速度。\n2. 提升桌面通信稳定性。",
                "message": "发现新版本 2.1.0",
            }
        if action in {"history", "list_logs"}:
            return {action: []}
        return {"message": "完成"}

    def cancel(self) -> None:
        return


def wait_for(app: QApplication, predicate: Any, timeout: float = 4.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        app.processEvents()
        if predicate():
            return True
        time.sleep(0.02)
    return bool(predicate())


def capture(
    app: QApplication,
    scenario: str,
    theme: str,
    out_dir: Path,
    *,
    view_mode: str = "auto",
    page: int = 0,
    drive_install: bool = False,
) -> Path:
    vm = DesktopViewModel(ScenarioBackend(scenario))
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
        vm.close()
        raise RuntimeError(f"QML failed to load for {scenario}/{theme}")
    raw_window = engine.rootObjects()[0]
    window = cast(
        QQuickWindow,
        shiboken6.wrapInstance(int(shiboken6.getCppPointer(raw_window)[0]), QQuickWindow),
    )
    window.setProperty("previewTheme", theme)
    window.setProperty("viewMode", view_mode)
    window.setProperty("page", page)
    window.show()
    try:
        wait_for(app, lambda: bool(window.property("pageReady")))
        vm.run("browser_env")
        vm.run("status")
        vm.run("extension_state")
        wait_for(app, lambda: bool(getattr(vm.lifecycle, "environmentChecked", False)) and not vm.busy)
        if drive_install:
            vm.runWith("install_extension", {"source": "", "profile": "Profile 1"})
            wait_for(app, lambda: not vm.busy)
        if scenario == "update_available":
            vm.run("check_updates")
            wait_for(app, lambda: not vm.busy)
        wait_for(app, lambda: False, timeout=0.35)
        image = window.grabWindow()
        target = out_dir / f"phase3f-{scenario}-{theme}.png"
        if image.isNull() or not image.save(str(target)):
            raise RuntimeError(f"grab failed: {target}")
        return target
    finally:
        window.close()
        vm.close()
        engine.deleteLater()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=Path("docs/evidence"))
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    app = QApplication(sys.argv)

    plan = [
        ("wizard_ready", "wizard", 0, False),
        ("wizard_no_chrome", "wizard", 0, False),
        ("wizard_bad_signature", "wizard", 0, False),
        ("install_success", "wizard", 0, True),
        ("install_unpinned", "wizard", 0, True),
        ("install_failure", "wizard", 0, True),
        ("installed_ok", "manage", 0, False),
        ("installed_comm_warning", "manage", 0, False),
        ("extensions_disabled", "manage", 1, False),
        ("update_available", "manage", 2, False),
    ]
    saved: list[Path] = []
    for scenario, mode, page, drive_install in plan:
        for theme in ("light", "dark"):
            path = capture(
                app, scenario, theme, args.out, view_mode=mode, page=page, drive_install=drive_install
            )
            saved.append(path)
            print(path)
    print(f"captured {len(saved)} screenshots")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
