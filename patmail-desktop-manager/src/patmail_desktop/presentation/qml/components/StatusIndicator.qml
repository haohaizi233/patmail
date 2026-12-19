import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import "../theme" as T

RowLayout {
    id: indicator
    property string status: "unknown" // "unknown" | "checking" | "ok" | "warning" | "error" | "not_installed"
    property string label: ""
    readonly property color dotColor: status === "ok" ? T.Theme.success
        : status === "warning" ? T.Theme.caution
        : status === "error" ? T.Theme.danger
        : status === "checking" ? T.Theme.accent
        : T.Theme.muted
    spacing: 6

    BusyIndicator {
        visible: indicator.status === "checking"
        running: indicator.status === "checking"
        Layout.preferredWidth: 12
        Layout.preferredHeight: 12
        palette.dark: T.Theme.accent
    }
    Rectangle {
        visible: indicator.status !== "checking"
        Layout.preferredWidth: 8
        Layout.preferredHeight: 8
        radius: 4
        color: indicator.dotColor
    }
    Text {
        visible: indicator.label.length > 0
        text: indicator.label
        color: indicator.status === "error" ? T.Theme.danger
             : indicator.status === "warning" ? T.Theme.caution
             : indicator.status === "ok" ? T.Theme.success
             : T.Theme.muted
        font.family: T.Theme.sans
        font.pixelSize: 12
        font.weight: Font.Medium
    }
}
