import QtQuick
import QtQuick.Controls.Basic as B
import "../theme" as T

B.ComboBox {
    id: control
    implicitWidth: 180
    implicitHeight: T.Theme.control
    leftPadding: 12
    rightPadding: 28
    hoverEnabled: true
    font.family: T.Theme.sans
    font.pixelSize: 13

    contentItem: Text {
        text: control.displayText
        color: control.enabled ? T.Theme.ink : T.Theme.muted
        font: control.font
        verticalAlignment: Text.AlignVCenter
        elide: Text.ElideRight
    }
    indicator: Text {
        x: control.width - width - 10
        y: (control.height - height) / 2
        text: "⌄"
        color: control.enabled ? T.Theme.muted : T.Theme.border
        font.pixelSize: 14
    }
    background: Rectangle {
        radius: T.Theme.radius
        color: !control.enabled ? T.Theme.elevated
             : control.down ? T.Theme.selection
             : control.hovered ? T.Theme.elevated
             : T.Theme.surface
        border.color: control.visualFocus ? T.Theme.accent : T.Theme.border
        border.width: control.visualFocus ? 2 : 1
        Behavior on color { ColorAnimation { duration: T.Theme.hoverMs } }
    }
    delegate: B.ItemDelegate {
        required property var modelData
        required property int index
        width: control.width
        implicitHeight: 34
        highlighted: control.highlightedIndex === index
        contentItem: Text {
            text: String(modelData)
            color: T.Theme.ink
            font: control.font
            elide: Text.ElideRight
            verticalAlignment: Text.AlignVCenter
        }
        background: Rectangle {
            color: parent.highlighted ? T.Theme.selection : T.Theme.surface
        }
    }
    popup.background: Rectangle {
        radius: T.Theme.radius
        color: T.Theme.surface
        border.color: T.Theme.border
        border.width: 1
    }
}
