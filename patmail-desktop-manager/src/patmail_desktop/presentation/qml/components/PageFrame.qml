import QtQuick
import QtQuick.Controls
import QtQuick.Controls.Basic as B
import QtQuick.Layouts
import "../theme" as T
Item {
    id: frame
    required property var vm
    required property var state
    default property alias content: body.data
    readonly property ScrollView scroller: ScrollView {
        parent: frame
        width: frame.width; height: frame.height
        contentWidth: availableWidth
        contentHeight: body.implicitHeight + 40
        clip: true
        ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
        ScrollBar.vertical: B.ScrollBar {
            id: rail
            width: 12
            padding: 3
            background: Rectangle { color: T.Theme.canvas }
            contentItem: Rectangle {
                implicitWidth: 6
                radius: 3
                color: rail.pressed ? T.Theme.accent : T.Theme.border
            }
        }
        ColumnLayout {
            id: body
            width: Math.max(0, frame.scroller.availableWidth - 48)
            x: 24; y: 16
            spacing: T.Theme.gap
            BodyText {
                visible: frame.state.error.length > 0
                text: frame.state.error
                color: T.Theme.danger
                Layout.fillWidth: true
                Accessible.role: Accessible.AlertMessage
            }
            BodyText { visible: frame.state.busy && !frame.state.loaded; text: "正在读取…"; Layout.fillWidth: true }
        }
    }
}
