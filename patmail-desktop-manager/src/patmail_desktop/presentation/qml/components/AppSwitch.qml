import QtQuick
import QtQuick.Controls.Basic as B
import "../theme" as T
B.Switch {
    id: control
    implicitHeight: 36
    spacing: 10
    font.family: T.Theme.sans
    font.pixelSize: 13
    indicator: Rectangle {
        x: 0; y: (control.height - height) / 2
        width: 34; height: 18; radius: 9
        color: control.checked ? T.Theme.accent : T.Theme.elevated
        border.color: control.visualFocus ? T.Theme.accent : T.Theme.border
        Rectangle {
            x: control.checked ? 18 : 3; y: 3
            width: 12; height: 12; radius: 6
            color: control.checked ? T.Theme.onAccent : T.Theme.muted
            Behavior on x { NumberAnimation { duration: T.Theme.hoverMs } }
        }
    }
    contentItem: Text {
        leftPadding: control.indicator.width + control.spacing
        text: control.text
        color: T.Theme.ink
        verticalAlignment: Text.AlignVCenter
        font: control.font
    }
}
