import QtQuick
import QtQuick.Controls
import "../theme" as T

Button {
    id: control
    property bool primary: false
    property bool destructive: false
    implicitHeight: primary ? 40 : T.Theme.control
    leftPadding: 14
    rightPadding: 14
    hoverEnabled: true
    font.family: T.Theme.sans
    font.pixelSize: 13
    contentItem: Text {
        text: control.text
        color: !control.enabled ? T.Theme.muted : control.primary ? T.Theme.onAccent : control.destructive ? T.Theme.danger : T.Theme.ink
        font: control.font
        horizontalAlignment: Text.AlignHCenter
        verticalAlignment: Text.AlignVCenter
    }
    background: Rectangle {
        radius: T.Theme.radius
        color: !control.enabled ? T.Theme.canvas : control.primary ? (control.down ? T.Theme.muted : T.Theme.accent)
               : control.down ? T.Theme.canvas : control.hovered ? T.Theme.elevated : T.Theme.surface
        border.color: control.visualFocus ? T.Theme.accent : control.primary ? color : T.Theme.border
        border.width: control.visualFocus ? 2 : 1
        Behavior on color { ColorAnimation { duration: T.Theme.hoverMs } }
    }
}
