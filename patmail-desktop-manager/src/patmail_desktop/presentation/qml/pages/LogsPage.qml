import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import QtQuick.Dialogs
import "../components" as C
import "../theme" as T
C.PageFrame {
    id: page
    property var selected: null
    FileDialog {
        id: exportDialog
        fileMode: FileDialog.SaveFile
        defaultSuffix: "json"
        nameFilters: ["JSON (*.json)"]
        onAccepted: page.vm.exportLogs(selectedFile)
    }
    readonly property var records: (state.values.logs || []).filter(r => {
        const term = search.text.trim().toLowerCase()
        return !term || [r.timestamp, r.level, r.state, r.transaction_id, r.message].some(s => String(s || "").toLowerCase().includes(term))
    })
    C.Panel {
        Layout.fillWidth: true; implicitHeight: 460
        ColumnLayout {
            anchors.fill: parent; anchors.margins: 16; spacing: 12
            RowLayout {
                C.SectionHeading { text: "事务日志" }
                Item { Layout.fillWidth: true }
                C.AppBadge { text: page.records.length + " 条" }
                C.AppButton { text: "导出脱敏日志"; enabled: page.records.length > 0; onClicked: exportDialog.open() }
            }
            C.AppTextField { id: search; placeholderText: "查找时间、事务 ID 或消息"; Layout.fillWidth: true }
            RowLayout {
                visible: page.records.length > 0
                C.BodyText { text: "时间"; Layout.preferredWidth: 160 }
                C.BodyText { text: "状态"; Layout.preferredWidth: 90 }
                C.BodyText { text: "消息"; Layout.fillWidth: true }
            }
            C.EmptyState { visible: page.records.length === 0; title: search.text ? "没有匹配的事件" : "暂无日志"; detail: search.text ? "缩短关键词后重试。" : "检查与更新事务会记录可审计事件。"; Layout.fillWidth: true; Layout.fillHeight: true }
            ListView {
                visible: page.records.length > 0; model: page.records; clip: true
                Layout.fillWidth: true; Layout.fillHeight: true
                delegate: ItemDelegate {
                    id: entry
                    required property var modelData
                    width: ListView.view.width; implicitHeight: 42
                    onClicked: page.selected = entry.modelData
                    background: Rectangle { color: entry.hovered ? T.Theme.elevated : T.Theme.surface; radius: 6 }
                    contentItem: RowLayout {
                        C.BodyText { text: entry.modelData.timestamp || "—"; font.family: T.Theme.mono; Layout.preferredWidth: 148; elide: Text.ElideRight; wrapMode: Text.NoWrap }
                        C.BodyText { text: entry.modelData.state || entry.modelData.level || "—"; Layout.preferredWidth: 82; elide: Text.ElideRight; wrapMode: Text.NoWrap }
                        C.BodyText { text: entry.modelData.message || "—"; Layout.fillWidth: true; elide: Text.ElideRight; wrapMode: Text.NoWrap }
                    }
                }
            }
        }
    }
    C.Panel {
        visible: page.selected !== null
        Layout.fillWidth: true; implicitHeight: 143
        ColumnLayout {
            anchors.fill: parent; anchors.margins: 18
            C.SectionHeading { text: "事件详情" }
            C.BodyText { text: page.selected ? page.selected.message || page.selected.state || "" : ""; Layout.fillWidth: true; maximumLineCount: 3; elide: Text.ElideRight }
            C.AppButton { text: "复制事件时间与状态"; enabled: page.selected !== null; onClicked: page.vm.copy((page.selected.timestamp || "") + " " + (page.selected.state || "")) }
        }
    }
}
