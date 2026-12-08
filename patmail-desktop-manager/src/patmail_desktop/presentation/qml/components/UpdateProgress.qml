import QtQuick
import QtQuick.Controls
import "../theme" as T
ProgressBar {
    id: track
    from: 0; to: 100
    implicitHeight: 8
    background: Rectangle { implicitHeight: 8; radius: 4; color: T.Theme.elevated }
    contentItem: Item {
        Rectangle {
            width: track.visualPosition * parent.width
            height: parent.height
            radius: 4
            color: T.Theme.accent
            Behavior on width { NumberAnimation { duration: T.Theme.hoverMs } }
        }
    }
}
