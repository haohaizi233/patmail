import QtQuick
import QtQuick.Controls
import QtQuick.Dialogs
import QtQuick.Layouts
import "../components" as C
import "../theme" as T
C.PageFrame {
    id: page
    readonly property var binding: state.values.binding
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
