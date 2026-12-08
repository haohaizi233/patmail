import QtQuick
import "../theme" as T
Rectangle {
    id: badge
    property alias text: label.text
    property color tone: T.Theme.muted
    implicitHeight: 25
    implicitWidth: label.implicitWidth + 25
    radius: 5
    color: Qt.tint(T.Theme.elevated, Qt.alpha(tone, 0.07))
    border.color: Qt.tint(T.Theme.border, Qt.alpha(tone, 0.2))
    Row {
        anchors.centerIn: parent
        spacing: 5
        Rectangle { width: 5; height: 5; radius: 3; color: badge.tone; anchors.verticalCenter: parent.verticalCenter }
        Text { id: label; color: badge.tone; font.family: T.Theme.sans; font.pixelSize: 11 }
    }
}
