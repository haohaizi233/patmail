import QtQuick
import QtQuick.Controls
import "../theme" as T
TextField {
    id: field
    implicitHeight: T.Theme.control
    leftPadding: 12
    rightPadding: 12
    font.family: T.Theme.sans
    font.pixelSize: 13
    color: T.Theme.ink
    placeholderTextColor: T.Theme.muted
    selectionColor: T.Theme.accent
    selectedTextColor: T.Theme.onAccent
    background: Rectangle {
        radius: T.Theme.radius
        color: T.Theme.canvas
        border.color: field.activeFocus ? T.Theme.accent : T.Theme.border
        border.width: field.activeFocus ? 2 : 1
    }
}
