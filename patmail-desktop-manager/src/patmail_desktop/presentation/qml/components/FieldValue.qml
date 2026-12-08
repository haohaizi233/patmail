import QtQuick
import QtQuick.Layouts
import "../theme" as T
ColumnLayout {
    property string label: ""
    property string value: ""
    property bool large: false
    spacing: 7
    BodyText { text: parent.label; Layout.fillWidth: true; font.pixelSize: 12 }
    Text {
        text: parent.value || "—"
        elide: Text.ElideRight
        Layout.fillWidth: true
        color: T.Theme.ink
        font.family: T.Theme.mono
        font.pixelSize: parent.large ? 27 : 14
        font.weight: parent.large ? Font.DemiBold : Font.Normal
        textFormat: Text.PlainText
    }
}
