import QtQuick
import QtQuick.Layouts
import "../components" as C
import "../theme" as T

C.PageFrame {
    id: page
    readonly property var remote: vm.section(2)
    readonly property var events: vm.section(6)
    C.Panel {
        Layout.fillWidth: true
        implicitHeight: 178
        ColumnLayout {
            anchors.fill: parent; anchors.margins: 20; spacing: 16
            RowLayout {
                C.AppIcon { name: "extension"; size: 22 }
                C.SectionHeading { text: "Patmail Extension"; font.family: T.Theme.latin; font.pixelSize: 19 }
                Item { Layout.fillWidth: true }
                C.AppBadge { text: remote.values.signature ? "更新已验证" : "等待更新验证"; tone: remote.values.signature ? T.Theme.success : T.Theme.muted }
            }
            Rectangle { Layout.fillWidth: true; height: 1; color: T.Theme.border }
            GridLayout {
                Layout.fillWidth: true; columns: 3; columnSpacing: 22
                C.FieldValue { Layout.fillWidth: true; Layout.preferredWidth: 1; label: "磁盘安装版本"; value: page.state.values.version || ""; large: true }
                C.FieldValue { Layout.fillWidth: true; Layout.preferredWidth: 1; label: "浏览器运行版本"; value: page.state.values.runningVersion || ""; large: true }
                C.FieldValue { Layout.fillWidth: true; Layout.preferredWidth: 1; label: "远端发布版本"; value: remote.values.latestVersion || page.state.values.latestVersion || ""; large: true }
            }
        }
    }
    GridLayout {
        Layout.fillWidth: true
        columns: width >= 800 ? 2 : 1
        columnSpacing: 16
        rowSpacing: 16
        C.Panel {
            Layout.fillWidth: true; Layout.preferredWidth: 1; implicitHeight: 232
            ColumnLayout {
                anchors.fill: parent; anchors.margins: 16; spacing: 8
                C.SectionHeading { text: "运行环境" }
                C.ServiceList { values: page.state.values; Layout.fillWidth: true }
                Item { Layout.fillHeight: true }
            }
        }
        C.Panel {
            Layout.fillWidth: true; Layout.preferredWidth: 1; implicitHeight: 232
            ColumnLayout {
                anchors.fill: parent; anchors.margins: 16; spacing: 8
                C.SectionHeading { text: "最近事件" }
                C.EmptyState {
                    visible: recent.count === 0
                    title: "暂无近期事件"
                    detail: "事务事件会在这里显示。"
                    Layout.fillHeight: true; Layout.fillWidth: true
                }
                ListView {
                    id: recent
                    clip: true
                    Layout.fillWidth: true; Layout.fillHeight: true
                    visible: count > 0
                    model: (page.events.values.logs || []).slice(0, 4)
                    delegate: Column {
                        required property var modelData
                        width: ListView.view.width; height: 42
                        spacing: 2
                        C.BodyText { text: modelData.message || modelData.state || ""; width: parent.width; elide: Text.ElideRight; wrapMode: Text.NoWrap }
                        C.BodyText { text: modelData.timestamp || ""; font.family: T.Theme.mono; font.pixelSize: 11 }
                    }
                }
            }
        }
    }
}
