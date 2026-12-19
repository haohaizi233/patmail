import QtQuick
import QtQuick.Layouts
import "../theme" as T

ColumnLayout {
    id: field
    property string label: ""
    property string value: ""
    property bool large: false
    property bool mono: false
    property bool copyable: false
    property var onCopy: null
    spacing: 4

    BodyText {
        text: field.label
        Layout.fillWidth: true
        font.pixelSize: 12
        color: T.Theme.muted
    }
    RowLayout {
        Layout.fillWidth: true
        spacing: 6
        Text {
            text: field.value || "—"
            elide: Text.ElideMiddle
            Layout.fillWidth: true
            color: field.value ? T.Theme.ink : T.Theme.muted
            font.family: field.mono ? T.Theme.mono : T.Theme.latin
            font.pixelSize: field.large ? 22 : 13
            font.weight: field.large ? Font.DemiBold : Font.Normal
            textFormat: Text.PlainText
        }
        AppButton {
            visible: field.copyable && field.value.length > 0
            subtle: true
            text: "复制"
            implicitHeight: 24
            leftPadding: 8
            rightPadding: 8
            font.pixelSize: 11
            onClicked: {
                if (field.onCopy) field.onCopy(field.value)
            }
        }
    }
}
