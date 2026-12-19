import QtQuick
import QtQuick.Controls
import "theme" as T
import "layouts"
import "components" as C

ApplicationWindow {
    id: window
    width: inWizard ? 760 : 1280
    height: inWizard ? 580 : 820
    minimumWidth: inWizard ? 700 : 960
    minimumHeight: inWizard ? 520 : 640
    visible: true
    property int page: 0
    // "auto" switches between InstallationWizard (not installed) and AppShell (installed).
    // Tests or deep links can set "wizard" or "manage" explicitly.
    property string viewMode: "auto"
    property bool allowTray: false
    property string previewTheme: ""
    property string fixtureLabel: ""
    property bool forceClose: false
    readonly property var controller: vm
    readonly property var lc: controller.lifecycle
    readonly property var appearance: controller.section(7)
    readonly property bool inWizard: viewMode === "wizard" || (viewMode === "auto" && lc.setupMode && page === 0)
    readonly property bool pageReady: inWizard ? (wizardLoader.status === Loader.Ready) : (shellLoader.status === Loader.Ready && shellLoader.item && shellLoader.item.pageReady)

    title: inWizard ? "Patmail 安装向导" : "Patmail 桌面管理中心"
    color: T.Theme.canvas
    palette.window: T.Theme.canvas
    palette.base: T.Theme.canvas
    palette.button: T.Theme.surface
    palette.text: T.Theme.ink
    palette.windowText: T.Theme.ink
    palette.buttonText: T.Theme.ink
    palette.highlight: T.Theme.accent
    palette.highlightedText: T.Theme.accentText

    Binding {
        target: T.Theme
        property: "dark"
        value: {
            const mode = window.previewTheme || window.appearance.values.theme || "light"
            return mode === "system" ? Qt.styleHints.colorScheme !== Qt.Light : mode === "dark"
        }
    }

    Shortcut { sequence: "Ctrl+1"; onActivated: { window.viewMode = "manage"; window.page = 0 } }
    Shortcut { sequence: "Ctrl+2"; onActivated: { window.viewMode = "manage"; window.page = 1 } }
    Shortcut { sequence: "Ctrl+3"; onActivated: { window.viewMode = "manage"; window.page = 2 } }
    Shortcut { sequence: "Ctrl+4"; onActivated: { window.viewMode = "manage"; window.page = 3 } }
    Shortcut { sequence: "Ctrl+5"; onActivated: { window.viewMode = "manage"; window.page = 4 } }
    Shortcut { sequence: "Ctrl+6"; onActivated: { window.viewMode = "manage"; window.page = 5 } }
    Shortcut { sequence: "Ctrl+7"; onActivated: { window.viewMode = "manage"; window.page = 6 } }
    Shortcut { sequence: "Ctrl+8"; onActivated: { window.viewMode = "manage"; window.page = 7 } }

    onClosing: function(event) {
        if (window.forceClose) return
        const critical = ["install_extension", "repair_extension", "uninstall_extension", "install_update", "rollback"]
        if (critical.indexOf(window.lc.currentOperation) >= 0) {
            event.accepted = false
            exitConfirm.open()
            return
        }
        if (allowTray && appearance.values.minimizeToTray !== false) {
            event.accepted = false
            hide()
        }
    }

    Loader {
        id: wizardLoader
        anchors.fill: parent
        active: window.inWizard
        visible: window.inWizard
        sourceComponent: C.InstallationWizard {
            vm: window.controller
            onFinished: {
                window.controller.enterManagement()
                window.viewMode = "manage"
                window.page = 0
            }
        }
    }

    Loader {
        id: shellLoader
        anchors.fill: parent
        active: !window.inWizard
        visible: !window.inWizard
        sourceComponent: AppShell {
            vm: window.controller
            page: window.page
            fixtureLabel: window.fixtureLabel
            onNavigate: function(index) { window.page = index }
        }
    }

    C.ConfirmDialog {
        id: exitConfirm
        heading: "正在执行关键任务"
        body: "当前正在执行「" + window.lc.currentOperationLabel + "」。强行关闭可能导致扩展状态不完整，建议等待完成。"
        cancelText: "继续等待"
        confirmText: "仍然退出"
        destructive: true
        onConfirmed: {
            window.forceClose = true
            window.close()
        }
    }
}
