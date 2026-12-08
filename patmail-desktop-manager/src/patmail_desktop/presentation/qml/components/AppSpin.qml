import QtQuick
import QtQuick.Controls.Basic as B
import "../theme" as T
B.SpinBox {
    id: control
    implicitWidth: 160
    implicitHeight: T.Theme.control
    font.family: T.Theme.mono
    font.pixelSize: 13
    palette.text: T.Theme.ink
    palette.buttonText: T.Theme.ink
    palette.highlight: T.Theme.accent
    palette.highlightedText: T.Theme.onAccent
    background: Rectangle {
        radius: T.Theme.radius
        color: T.Theme.canvas
        border.color: control.visualFocus ? T.Theme.accent : T.Theme.border
    }
    up.indicator: Text {
        x: control.width - 25
        width: 24; height: control.height
        text: "+"
        color: control.up.pressed ? T.Theme.ink : T.Theme.accent
        verticalAlignment: Text.AlignVCenter
    }
    down.indicator: Text {
        x: 9; width: 24; height: control.height
        text: "−"
        color: control.down.pressed ? T.Theme.ink : T.Theme.accent
        verticalAlignment: Text.AlignVCenter
    }
}
