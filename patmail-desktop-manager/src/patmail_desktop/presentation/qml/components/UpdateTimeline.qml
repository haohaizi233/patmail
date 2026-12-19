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
            id: row
            required property var modelData
            required property int index
            readonly property string mode: modelData.mode || "未开始"
            readonly property color dotColor: mode === "完成" ? T.Theme.success
                : mode === "进行中" ? T.Theme.accent
                : mode === "失败" ? T.Theme.danger
                : mode === "等待" ? T.Theme.caution
                : T.Theme.border
            Layout.fillWidth: true
            implicitHeight: Math.max(36, textCol.implicitHeight + 12)
            spacing: 12

            Item {
                Layout.preferredWidth: 16
                Layout.fillHeight: true
                Rectangle {
                    width: 1
                    y: row.index === 0 ? parent.height / 2 : 0
                    height: timeline.stages.length <= 1 ? 0
                          : (row.index === 0 || row.index === timeline.stages.length - 1 ? parent.height / 2 : parent.height)
                    anchors.horizontalCenter: parent.horizontalCenter
                    color: T.Theme.divider
                }
                Rectangle {
                    anchors.centerIn: parent
                    width: row.mode === "进行中" ? 12 : 10
                    height: row.mode === "进行中" ? 12 : 10
                    radius: width / 2
                    color: row.mode === "未开始" ? T.Theme.surface : row.dotColor
                    border.width: row.mode === "未开始" ? 1.5 : 0
                    border.color: T.Theme.border
                }
            }
            ColumnLayout {
                id: textCol
                Layout.fillWidth: true
                spacing: 2
                BodyText {
                    text: row.modelData.label || ""
                    color: row.mode === "未开始" ? T.Theme.muted : T.Theme.ink
                    font.weight: row.mode === "进行中" ? Font.DemiBold : Font.Normal
                    Layout.fillWidth: true
                }
                BodyText {
                    visible: !!(row.modelData.detail && row.modelData.detail.length > 0)
                    text: row.modelData.detail || ""
                    color: row.mode === "失败" ? T.Theme.danger : T.Theme.muted
                    font.pixelSize: 11
                    Layout.fillWidth: true
                }
            }
            Text {
                text: row.mode
                color: row.mode === "完成" ? T.Theme.success
                     : row.mode === "进行中" ? T.Theme.accent
                     : row.mode === "失败" ? T.Theme.danger
                     : row.mode === "等待" ? T.Theme.caution
                     : T.Theme.muted
                font.family: T.Theme.sans
                font.pixelSize: 12
                font.weight: row.mode === "进行中" || row.mode === "失败" ? Font.DemiBold : Font.Normal
            }
        }
    }
}
