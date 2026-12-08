import QtQuick
import QtQuick.Controls.Basic as B
import "../theme" as T
B.ComboBox {
    id: control
    implicitWidth: 160
    implicitHeight: T.Theme.control
    leftPadding: 12
    rightPadding: 29
    font.family: T.Theme.sans
    font.pixelSize: 13
    contentItem: Text {
        text: control.displayText
        color: T.Theme.ink
        font: control.font
        verticalAlignment: Text.AlignVCenter
        elide: Text.ElideRight
    }
    indicator: Text {
        x: control.width - width - 10
        y: (control.height - height) / 2
        text: "⌄"
        color: T.Theme.accent
        font.pixelSize: 16
    }
    background: Rectangle {
        radius: T.Theme.radius
        color: control.down ? T.Theme.selection : T.Theme.canvas
        border.color: control.visualFocus ? T.Theme.accent : T.Theme.border
    }
    delegate: B.ItemDelegate {
        required property var modelData
        required property int index
        width: control.width
        highlighted: control.highlightedIndex === index
        contentItem: Text { text: String(modelData); color: T.Theme.ink; font: control.font }
        background: Rectangle { color: parent.highlighted ? T.Theme.selection : T.Theme.surface }
    }
    popup.background: Rectangle { radius: T.Theme.radius; color: T.Theme.surface; border.color: T.Theme.border }
}
