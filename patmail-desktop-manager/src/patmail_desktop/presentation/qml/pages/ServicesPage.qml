import QtQuick
import QtQuick.Layouts
import "../components" as C
import "../theme" as T
C.PageFrame {
    id: page
    C.Panel {
        Layout.fillWidth: true; implicitHeight: 252
        ColumnLayout {
            anchors.fill: parent; anchors.margins: 18; spacing: 12
            RowLayout {
                C.SectionHeading { text: "服务目录" }
                Item { Layout.fillWidth: true }
                C.AppBadge { text: "本地环境" }
            }
            C.ServiceList { values: page.state.values; Layout.fillWidth: true }
            Item { Layout.fillHeight: true }
        }
    }
    C.Panel {
        Layout.fillWidth: true; implicitHeight: 133
        ColumnLayout {
            anchors.fill: parent; anchors.margins: 18; spacing: 12
            C.SectionHeading { text: "浏览器会话" }
            GridLayout {
                columns: 3; Layout.fillWidth: true
                C.FieldValue { label: "扩展运行版本"; value: page.state.values.runningVersion || ""; Layout.fillWidth: true }
                C.FieldValue { label: "协议"; value: page.state.values.protocolVersion ? String(page.state.values.protocolVersion) : ""; Layout.fillWidth: true }
                C.FieldValue { label: "最近心跳"; value: page.state.values.lastHeartbeat || ""; Layout.fillWidth: true }
            }
            Item { Layout.fillHeight: true }
        }
    }
}
