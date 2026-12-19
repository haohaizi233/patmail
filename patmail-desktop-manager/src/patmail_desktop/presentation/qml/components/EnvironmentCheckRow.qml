import QtQuick
import QtQuick.Layouts
import "../theme" as T

RowLayout {
    id: row
    property string title: ""
    property string detail: ""
    property string status: "unknown" // "unknown" | "checking" | "ok" | "warning" | "error"
    property string statusLabel: ""
    Layout.fillWidth: true
    implicitHeight: Math.max(46, col.implicitHeight + 16)
    spacing: 12

    StatusIndicator {
        status: row.status
        Layout.preferredWidth: 14
        Layout.alignment: Qt.AlignVCenter
    }
    ColumnLayout {
        id: col
        Layout.fillWidth: true
        spacing: 2
        Text {
            text: row.title
            color: T.Theme.ink
            font.family: T.Theme.sans
            font.pixelSize: 13
            font.weight: Font.Medium
            Layout.fillWidth: true
            elide: Text.ElideRight
        }
        Text {
            visible: row.detail.length > 0
            text: row.detail
            color: row.status === "error" ? T.Theme.danger : T.Theme.muted
            font.family: T.Theme.sans
            font.pixelSize: 12
            wrapMode: Text.WordWrap
            Layout.fillWidth: true
        }
    }
    Text {
        visible: row.statusLabel.length > 0
        text: row.statusLabel
        color: row.status === "ok" ? T.Theme.success
             : row.status === "error" ? T.Theme.danger
             : row.status === "warning" ? T.Theme.caution
             : T.Theme.muted
        font.family: T.Theme.sans
        font.pixelSize: 12
        Layout.alignment: Qt.AlignVCenter
    }
}
