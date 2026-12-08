import QtQuick
import QtQuick.Controls
import "theme" as T
import "layouts"

ApplicationWindow {
    id: window
    width: 1280
    height: 820
    minimumWidth: 960
    minimumHeight: 640
    visible: true
    property int page: 0
    readonly property bool pageReady: shell.pageReady
    property bool allowTray: false
    property string previewTheme: ""
    property string fixtureLabel: ""
    readonly property var controller: vm
    readonly property var appearance: controller.section(7)
    title: "Patmail 桌面管理中心"
    color: T.Theme.canvas
    palette.window: T.Theme.canvas
    palette.base: T.Theme.canvas
    palette.button: T.Theme.surface
    palette.text: T.Theme.ink
    palette.windowText: T.Theme.ink
    palette.buttonText: T.Theme.ink
    palette.highlight: T.Theme.accent
    palette.highlightedText: T.Theme.onAccent

    Binding {
        target: T.Theme
        property: "dark"
        value: {
            const mode = window.previewTheme || window.appearance.values.theme
            return mode === "system" ? Qt.styleHints.colorScheme !== Qt.Light : mode !== "light"
        }
    }

    Shortcut { sequence: "Ctrl+1"; onActivated: window.page = 0 }
    Shortcut { sequence: "Ctrl+2"; onActivated: window.page = 1 }
    Shortcut { sequence: "Ctrl+3"; onActivated: window.page = 2 }
    Shortcut { sequence: "Ctrl+4"; onActivated: window.page = 3 }
    Shortcut { sequence: "Ctrl+5"; onActivated: window.page = 4 }
    Shortcut { sequence: "Ctrl+6"; onActivated: window.page = 5 }
    Shortcut { sequence: "Ctrl+7"; onActivated: window.page = 6 }
    Shortcut { sequence: "Ctrl+8"; onActivated: window.page = 7 }

    onClosing: function(event) {
        if (allowTray && appearance.values.minimizeToTray !== false) {
            event.accepted = false
            hide()
        }
    }

    AppShell {
        id: shell
        anchors.fill: parent
        vm: window.controller
        page: window.page
        fixtureLabel: window.fixtureLabel
        onNavigate: index => window.page = index
    }
}
