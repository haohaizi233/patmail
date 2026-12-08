import QtQuick
import QtQuick.Layouts
import "../theme" as T
ColumnLayout {
    id: services
    property var values: ({})
    spacing: 0
    Repeater {
        model: [
            {label: "桌面管理器", value: services.values.status || "正在读取", icon: "services"},
            {label: "Native Messaging", value: services.values.browser || "尚未握手", icon: "extension"},
            {label: "Chrome / Edge", value: services.values.binding ? "存在受管绑定" : "尚未绑定", icon: "overview"},
            {label: "Patmail Backend", value: services.values.localService || "尚未配置", icon: "services"}
        ]
        delegate: ColumnLayout {
            required property var modelData
            spacing: 0
            Layout.fillWidth: true
            RowLayout {
                Layout.fillWidth: true
                Layout.preferredHeight: 43
                spacing: 12
                AppIcon { name: modelData.icon; size: 16 }
                BodyText { text: modelData.label; color: T.Theme.ink; Layout.preferredWidth: 150 }
                BodyText { text: modelData.value; wrapMode: Text.NoWrap; elide: Text.ElideRight; Layout.fillWidth: true }
            }
            Rectangle { height: 1; Layout.fillWidth: true; color: T.Theme.border }
        }
    }
}
