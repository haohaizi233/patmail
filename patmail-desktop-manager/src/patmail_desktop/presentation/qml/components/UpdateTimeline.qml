import QtQuick
import QtQuick.Layouts
import "../theme" as T
ColumnLayout {
    id: timeline
    required property var stages
    spacing: 0
    Repeater {
        model: timeline.stages
        delegate: RowLayout {
            required property var modelData
            required property int index
            Layout.fillWidth: true
            Layout.preferredHeight: 34
            spacing: 12
            Item {
                Layout.preferredWidth: 16
                Layout.fillHeight: true
                Rectangle {
                    width: 1
                    y: index === 0 ? parent.height / 2 : 0
                    height: index === 0 || index === timeline.stages.length - 1 ? parent.height / 2 : parent.height
                    anchors.horizontalCenter: parent.horizontalCenter
                    color: T.Theme.border
                }
                Rectangle {
                    anchors.centerIn: parent
                    width: 10; height: 10; radius: 5
                    color: modelData.mode === "完成" ? T.Theme.success : modelData.mode === "进行中" ? T.Theme.accent : modelData.mode === "失败" ? T.Theme.danger : T.Theme.elevated
                    border.color: modelData.mode === "等待" ? T.Theme.caution : T.Theme.border
                }
            }
            BodyText { text: modelData.label; color: modelData.mode === "未开始" ? T.Theme.muted : T.Theme.ink; Layout.fillWidth: true }
            Text { text: modelData.mode; color: modelData.mode === "失败" ? T.Theme.danger : T.Theme.muted; font.family: T.Theme.sans; font.pixelSize: 11 }
        }
    }
}
