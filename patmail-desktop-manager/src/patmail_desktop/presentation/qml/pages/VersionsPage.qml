import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import "../components" as C
import "../theme" as T
C.PageFrame {
    id: page
    property var selected: null
    readonly property var items: state.values.history || []
    C.Panel {
        Layout.fillWidth: true
        implicitHeight: Math.max(270, Math.min(480, 95 + page.items.length * 44))
        ColumnLayout {
            anchors.fill: parent; anchors.margins: 16; spacing: 8
            C.SectionHeading { text: "版本记录" }
            RowLayout {
                visible: page.items.length > 0; spacing: 9
                C.BodyText { text: "版本"; Layout.preferredWidth: 105 }
                C.BodyText { text: "安装时间"; Layout.fillWidth: true }
                C.BodyText { text: "状态"; Layout.preferredWidth: 114 }
            }
            C.EmptyState { visible: page.items.length === 0; title: "没有版本历史"; detail: "成功提交的更新会出现在此处。"; Layout.fillHeight: true; Layout.fillWidth: true }
            ListView {
                Layout.fillWidth: true; Layout.fillHeight: true
                visible: page.items.length > 0; clip: true
                model: page.items
                delegate: ItemDelegate {
                    id: versionRow
                    required property var modelData
                    width: ListView.view.width
                    implicitHeight: 44
                    highlighted: page.selected === modelData
                    Accessible.name: modelData.version || "版本"
                    onClicked: page.selected = modelData
                    background: Rectangle { radius: 6; color: versionRow.highlighted ? T.Theme.selection : versionRow.hovered ? T.Theme.elevated : T.Theme.surface }
                    contentItem: RowLayout {
                        spacing: 8
                        C.BodyText { text: versionRow.modelData.version || "—"; font.family: T.Theme.mono; color: T.Theme.ink; Layout.preferredWidth: 95 }
                        C.BodyText { text: versionRow.modelData.installed_at || "—"; font.family: T.Theme.mono; Layout.fillWidth: true }
                        C.AppBadge {
                            text: versionRow.modelData.current ? "当前版本" : versionRow.modelData.backup ? "可回滚" : "备份不可用"
                            tone: versionRow.modelData.current ? T.Theme.success : T.Theme.muted
                            Layout.preferredWidth: 104
                        }
                    }
                }
            }
        }
    }
    C.Panel {
        visible: page.selected !== null
        Layout.fillWidth: true
        implicitHeight: details.implicitHeight + 36
        ColumnLayout {
            id: details
            anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top; anchors.margins: 18
            C.SectionHeading { text: "版本详情" }
            C.BodyText { text: page.selected ? (page.selected.notes || "无发布说明") : ""; Layout.fillWidth: true }
            C.AppButton { text: "发起回滚…"; destructive: true; enabled: !!page.selected && !!page.selected.backup && !page.vm.busy; onClicked: confirm.open() }
        }
    }
    Dialog {
        id: confirm
        objectName: "rollbackConfirmation"
        parent: Overlay.overlay
        anchors.centerIn: parent
        modal: true
        width: Math.min(470, parent.width - 40)
        title: "确认回滚"
        standardButtons: Dialog.Ok | Dialog.Cancel
        C.BodyText {
            width: confirm.availableWidth
            text: "目标版本 " + (page.selected ? page.selected.version : "—") + "。只影响当前受管扩展。业务任务与运行健康仍需重新验证。"
        }
        onAccepted: if (page.selected && page.selected.backup) page.vm.rollback(page.selected.id)
    }
}
