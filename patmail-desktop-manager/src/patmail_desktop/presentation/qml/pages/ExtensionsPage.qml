import QtQuick
import QtQuick.Controls
import QtQuick.Dialogs
import QtQuick.Layouts
import "../components" as C
import "../theme" as T
C.PageFrame {
    id: page
    readonly property var binding: state.values.binding
    readonly property var extState: state.values.extensionState || ({})
    readonly property var lastOp: state.values.operationStatus !== undefined ? state.values : null
    readonly property bool installed: !!extState.installed

    function refresh() {
        vm.run("inspect_extension")
        vm.run("extension_state")
    }

    C.Panel {
        Layout.fillWidth: true
        implicitHeight: 203
        ColumnLayout {
            anchors.fill: parent; anchors.margins: 18; spacing: 14
            RowLayout {
                C.SectionHeading { text: "受管扩展" }
                Item { Layout.fillWidth: true }
                C.AppButton { primary: true; text: page.binding ? "重新绑定" : "添加扩展"; onClicked: wizard.open() }
            }
            C.EmptyState { visible: !page.binding; title: "还没有受管扩展"; detail: "将浏览器里已加载的 Patmail 绑定到桌面管理中心。"; Layout.fillWidth: true }
            GridLayout {
                visible: !!page.binding; columns: 2; Layout.fillWidth: true
                C.FieldValue { label: "扩展 ID"; value: page.binding ? page.binding.extensionId : ""; Layout.fillWidth: true }
                C.FieldValue { label: "安装版本"; value: page.state.values.version || ""; Layout.fillWidth: true }
                C.BodyText { text: page.binding ? page.binding.path : ""; Layout.columnSpan: 2; Layout.fillWidth: true }
                C.AppButton { text: "复制扩展 ID"; onClicked: page.vm.copy(page.binding.extensionId) }
            }
            Item { Layout.fillHeight: true }
        }
    }

    // ------------------------------------------------ 生命周期管理面板
    C.Panel {
        Layout.fillWidth: true
        implicitHeight: lifecycle.implicitHeight + 32
        ColumnLayout {
            id: lifecycle
            anchors.fill: parent; anchors.margins: 18; spacing: 12
            RowLayout {
                C.SectionHeading { text: "扩展管理" }
                Item { Layout.fillWidth: true }
                C.AppBadge {
                    text: !page.installed ? "未安装" : (page.extState.enabled ? "已启用" : "已禁用")
                    tone: !page.installed ? T.Theme.muted : (page.extState.enabled ? T.Theme.success : T.Theme.caution)
                }
                C.AppBadge {
                    visible: page.installed
                    text: page.extState.pinned ? "已固定到工具栏" : "未固定"
                    tone: page.extState.pinned ? T.Theme.success : T.Theme.muted
                }
            }
            GridLayout {
                visible: page.installed
                Layout.fillWidth: true; columns: 3; columnSpacing: 18
                C.FieldValue { Layout.fillWidth: true; label: "扩展名称"; value: page.extState.name || "" }
                C.FieldValue { Layout.fillWidth: true; label: "版本"; value: page.extState.version || "" }
                C.FieldValue { Layout.fillWidth: true; label: "运行状态"; value: page.extState.enabled ? "启用" : "禁用" }
            }
            RowLayout {
                Layout.fillWidth: true
                spacing: 8
                C.AppButton {
                    visible: page.installed && !page.extState.enabled
                    text: "启用扩展"
                    primary: true
                    enabled: !page.state.busy
                    onClicked: vm.runWith("enable_extension", {"extension_id": page.extState.extensionId || (page.binding ? page.binding.extensionId : "")})
                }
                C.AppButton {
                    visible: page.installed && !page.extState.pinned
                    text: "固定到工具栏"
                    enabled: !page.state.busy
                    onClicked: vm.runWith("pin_extension", {"extension_id": page.extState.extensionId || (page.binding ? page.binding.extensionId : "")})
                }
                C.AppButton {
                    visible: page.installed
                    text: "修复安装"
                    enabled: !page.state.busy
                    onClicked: vm.runWith("repair_extension", {"source": "", "profile": ""})
                }
                C.AppButton {
                    visible: page.installed
                    text: "卸载"
                    destructive: true
                    enabled: !page.state.busy
                    onClicked: uninstallConfirm.open()
                }
                C.AppButton {
                    text: "重新检测"
                    enabled: !page.state.busy
                    onClicked: page.refresh()
                }
                Item { Layout.fillWidth: true }
            }
            C.StatusBanner {
                visible: !!page.lastOp && (!!page.lastOp.userMessage || !!page.lastOp.message)
                tone: page.lastOp && page.lastOp.userMessage ? (page.lastOp.needsUser ? "caution" : "danger") : "success"
                title: page.lastOp ? (page.lastOp.userMessage || page.lastOp.message || "") : ""
                detail: ""
                hint: page.lastOp ? (page.lastOp.nextStep || "") : ""
                Layout.fillWidth: true
            }
        }
    }

    C.Panel {
        Layout.fillWidth: true
        implicitHeight: 123
        ColumnLayout {
            anchors.fill: parent; anchors.margins: 18
            C.SectionHeading { text: "浏览器连接" }
            C.BodyText { text: page.state.values.browser || "尚未收到已绑定扩展的握手"; Layout.fillWidth: true }
            Item { Layout.fillHeight: true }
        }
    }

    // ---------------------------------------------------------- 卸载确认
    Dialog {
        id: uninstallConfirm
        objectName: "uninstallConfirm"
        parent: Overlay.overlay
        anchors.centerIn: parent
        modal: true
        title: "卸载 Patmail 扩展"
        width: Math.min(460, parent.width - 40)
        contentItem: ColumnLayout {
            spacing: 12
            C.BodyText {
                text: "将从浏览器中移除 Patmail 扩展，并清理桌面组件注册。之后可以随时重新安装。"
                Layout.fillWidth: true
            }
            RowLayout {
                Layout.alignment: Qt.AlignRight
                spacing: 8
                C.AppButton { text: "取消"; onClicked: uninstallConfirm.close() }
                C.AppButton {
                    destructive: true
                    text: "确认卸载"
                    onClicked: {
                        uninstallConfirm.close()
                        vm.runWith("uninstall_extension", {"source": "", "profile": "", "extension_id": page.extState.extensionId || (page.binding ? page.binding.extensionId : "")})
                    }
                }
            }
        }
    }

    Dialog {
        id: wizard
        objectName: "bindingWizard"
        parent: Overlay.overlay
        anchors.centerIn: parent
        property int step: 0
        modal: true
        title: "绑定受管扩展"
        width: Math.min(520, parent.width - 40)
        onOpened: step = 0
        contentItem: ColumnLayout {
            spacing: 12
            C.BodyText {
                text: wizard.step === 0 ? "在 Chrome 或 Edge 打开扩展管理，使用开发者模式加载已解压的 Patmail。"
                    : wizard.step === 1 ? "选择已经加载到浏览器的受管目录。"
                    : "从浏览器扩展详情复制 32 位扩展 ID。绑定完成后可刷新运行状态。"
                Layout.fillWidth: true
            }
            C.AppTextField { id: path; visible: wizard.step === 1; placeholderText: "已加载的扩展目录"; Layout.fillWidth: true }
            C.AppButton { visible: wizard.step === 1; text: "选择目录"; onClicked: folders.open() }
            C.AppTextField { id: extension; visible: wizard.step === 2; placeholderText: "扩展 ID"; Layout.fillWidth: true }
            RowLayout {
                C.AppButton { text: "上一步"; enabled: wizard.step > 0; onClicked: wizard.step-- }
                Item { Layout.fillWidth: true }
                C.AppButton {
                    primary: true
                    text: wizard.step === 2 ? "绑定" : "继续"
                    enabled: wizard.step === 0 || (wizard.step === 1 ? path.text.length > 0 : /^[a-p]{32}$/.test(extension.text))
                    onClicked: {
                        if (wizard.step < 2) wizard.step++
                        else { page.vm.bind(path.text, extension.text); wizard.close() }
                    }
                }
            }
        }
    }
    FolderDialog {
        id: folders
        onAccepted: {
            const encoded = selectedFolder.toString()
            path.text = decodeURIComponent(encoded.startsWith("file:///") ? encoded.slice(8) : encoded)
        }
    }
}
