import QtQuick
import QtQuick.Controls
import QtQuick.Dialogs
import QtQuick.Layouts
import "../components" as C
import "../theme" as T

C.PageFrame {
    id: page
    readonly property var lc: vm.lifecycle
    readonly property var opResult: lc.operationResult || ({})
    readonly property bool isWorking: lc.hasActiveTask
    readonly property bool installed: lc.isInstalled

    // ---------------------------------------------------------- 核心扩展对象卡片
    C.Panel {
        Layout.fillWidth: true
        implicitHeight: mainCol.implicitHeight + 44

        ColumnLayout {
            id: mainCol
            anchors.fill: parent
            anchors.margins: 22
            spacing: 18

            // Header
            RowLayout {
                Layout.fillWidth: true
                spacing: 14
                Rectangle {
                    Layout.preferredWidth: 48
                    Layout.preferredHeight: 48
                    radius: 12
                    color: T.Theme.selection
                    C.AppIcon { name: "mark"; size: 26; anchors.centerIn: parent }
                }
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 2
                    RowLayout {
                        spacing: 10
                        Text {
                            text: lc.extensionName || "PatMail"
                            color: T.Theme.ink
                            font.family: T.Theme.latin
                            font.pixelSize: 18
                            font.weight: Font.DemiBold
                        }
                        C.StatusIndicator {
                            status: !page.installed ? "not_installed"
                                  : lc.extensionEnabled === "false" ? "warning"
                                  : lc.extensionEnabled === "true" ? "ok"
                                  : "unknown"
                            label: !page.installed ? "未安装"
                                 : lc.extensionEnabled === "false" ? "已禁用"
                                 : lc.extensionEnabled === "true" ? "已启用"
                                 : "状态未知"
                        }
                    }
                    C.BodyText {
                        text: page.installed
                            ? ("已安装版本 " + (lc.installedVersion || "—") + (lc.latestVersion && lc.latestVersion !== lc.installedVersion ? " · 最新可用 " + lc.latestVersion : ""))
                            : "尚未安装到当前 Chrome 用户配置"
                        color: T.Theme.muted
                        Layout.fillWidth: true
                    }
                }
            }

            Rectangle { Layout.fillWidth: true; height: 1; color: T.Theme.divider }

            // Attributes grid
            GridLayout {
                Layout.fillWidth: true
                columns: width >= 640 ? 3 : 2
                columnSpacing: 20
                rowSpacing: 14

                C.FieldValue {
                    Layout.fillWidth: true
                    label: "所属浏览器"
                    value: lc.browserVersion ? ("Google Chrome " + lc.browserVersion) : (lc.environmentChecked ? "未检测到 Chrome" : "检测中…")
                }
                C.FieldValue {
                    Layout.fillWidth: true
                    label: "目标用户配置"
                    value: lc.selectedProfileName || lc.selectedProfile || "—"
                }
                C.FieldValue {
                    Layout.fillWidth: true
                    label: "工具栏固定"
                    value: !page.installed ? "—"
                         : lc.extensionPinned === "true" ? "已固定"
                         : lc.extensionPinned === "false" ? "未固定"
                         : "未确认"
                }
                C.FieldValue {
                    Layout.fillWidth: true
                    label: "桌面服务连接"
                    value: lc.connectionStatus === "connected" ? ("已连接 · " + (lc.runningVersion || lc.installedVersion))
                         : lc.connectionStatus === "disconnected" ? "未建立握手"
                         : "未连接"
                }
                C.FieldValue {
                    Layout.fillWidth: true
                    label: "已安装版本"
                    value: page.installed ? (lc.installedVersion || "—") : "—"
                }
                C.FieldValue {
                    Layout.fillWidth: true
                    label: "最新可用版本"
                    value: lc.latestVersion || "尚未检查"
                }
            }

            // Context-aware primary actions
            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                C.AppButton {
                    visible: !page.installed
                    primary: true
                    text: "安装 Patmail"
                    enabled: !page.isWorking && lc.canInstall
                    onClicked: vm.runWith("install_extension", {"source": "", "profile": lc.selectedProfile})
                }
                C.AppButton {
                    visible: page.installed && lc.extensionEnabled === "false"
                    primary: true
                    text: "启用扩展"
                    enabled: !page.isWorking
                    onClicked: vm.runWith("enable_extension", {"extension_id": lc.extensionId, "profile": lc.selectedProfile})
                }
                C.AppButton {
                    visible: page.installed && lc.extensionPinned === "false"
                    primary: lc.extensionEnabled !== "false"
                    text: "固定到工具栏"
                    enabled: !page.isWorking
                    onClicked: vm.runWith("pin_extension", {"extension_id": lc.extensionId, "profile": lc.selectedProfile})
                }
                C.AppButton {
                    visible: page.installed
                    text: "修复扩展"
                    enabled: !page.isWorking
                    onClicked: vm.runWith("repair_extension", {"source": "", "profile": lc.selectedProfile})
                }
                C.AppButton {
                    text: "重新检测"
                    enabled: !page.isWorking
                    onClicked: { vm.run("extension_state"); vm.run("browser_env"); vm.run("status") }
                }
                Item { Layout.fillWidth: true }
            }

            // Transient operation result banner
            C.StatusBanner {
                visible: !!page.opResult.userMessage
                Layout.fillWidth: true
                tone: page.opResult.ok && !page.opResult.hasWarnings ? "success"
                    : (page.opResult.hasWarnings || page.opResult.needsUser) ? "caution"
                    : "danger"
                title: page.opResult.userMessage || ""
                hint: page.opResult.nextStep || ""
            }
        }
    }

    // ---------------------------------------------------------- 技术标识（次级）
    C.Panel {
        visible: page.installed && (lc.extensionId.length > 0 || lc.installPath.length > 0)
        Layout.fillWidth: true
        implicitHeight: techCol.implicitHeight + 36
        ColumnLayout {
            id: techCol
            anchors.fill: parent
            anchors.margins: 18
            spacing: 12
            C.SectionHeading { text: "技术标识"; font.pixelSize: 13; color: T.Theme.muted }
            GridLayout {
                Layout.fillWidth: true
                columns: 1
                rowSpacing: 10
                C.FieldValue {
                    Layout.fillWidth: true
                    label: "扩展 ID"
                    value: lc.extensionId
                    mono: true
                    copyable: true
                    onCopy: function(t) { vm.copy(t) }
                }
                C.FieldValue {
                    Layout.fillWidth: true
                    label: "安装路径"
                    value: lc.installPath
                    mono: true
                    copyable: true
                    onCopy: function(t) { vm.copy(t) }
                }
            }
        }
    }

    // ---------------------------------------------------------- 危险与高级操作（次级）
    C.Panel {
        Layout.fillWidth: true
        implicitHeight: secondaryCol.implicitHeight + 36
        ColumnLayout {
            id: secondaryCol
            anchors.fill: parent
            anchors.margins: 18
            spacing: 12
            RowLayout {
                Layout.fillWidth: true
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 2
                    Text {
                        text: "导入已有扩展"
                        color: T.Theme.ink
                        font.family: T.Theme.sans
                        font.pixelSize: 13
                        font.weight: Font.Medium
                    }
                    C.BodyText {
                        text: "如您此前已手动加载 Patmail，可在此将其绑定至桌面管理中心。"
                        color: T.Theme.muted
                        font.pixelSize: 12
                        Layout.fillWidth: true
                    }
                }
                C.AppButton {
                    text: page.installed ? "重新绑定" : "手动导入"
                    enabled: !page.isWorking
                    onClicked: wizard.open()
                }
            }
            Rectangle {
                visible: page.installed
                Layout.fillWidth: true
                height: 1
                color: T.Theme.divider
            }
            RowLayout {
                visible: page.installed
                Layout.fillWidth: true
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 2
                    Text {
                        text: "卸载扩展"
                        color: T.Theme.danger
                        font.family: T.Theme.sans
                        font.pixelSize: 13
                        font.weight: Font.Medium
                    }
                    C.BodyText {
                        text: "将从 Chrome 中移除扩展并清理本地通信组件注册，之后可随时重新安装。"
                        color: T.Theme.muted
                        font.pixelSize: 12
                        Layout.fillWidth: true
                    }
                }
                C.AppButton {
                    destructive: true
                    text: "卸载"
                    enabled: !page.isWorking
                    onClicked: uninstallConfirm.open()
                }
            }
        }
    }

    // ---------------------------------------------------------- 统一主题卸载确认框
    C.ConfirmDialog {
        id: uninstallConfirm
        objectName: "uninstallConfirm"
        heading: "卸载 Patmail 扩展"
        body: "确定要从 Chrome（" + (lc.selectedProfileName || lc.selectedProfile || "当前配置") + "）中移除 Patmail 扩展吗？本地通信组件也将被清理，之后可以随时重新安装。"
        confirmText: "确认卸载"
        cancelText: "取消"
        destructive: true
        onConfirmed: {
            vm.runWith("uninstall_extension", {
                "source": "",
                "profile": lc.selectedProfile,
                "extension_id": lc.extensionId
            })
        }
    }

    // ---------------------------------------------------------- 手动绑定向导（降级保留）
    C.ConfirmDialog {
        id: bindHelper
        visible: false
    }
    Dialog {
        id: wizard
        objectName: "bindingWizard"
        parent: Overlay.overlay
        anchors.centerIn: parent
        property int step: 0
        modal: true
        width: Math.min(500, parent ? parent.width - 40 : 500)
        padding: 0
        header: Item {}
        onOpened: step = 0
        Overlay.modal: Rectangle { color: T.Theme.dark ? "#99090B10" : "#551A202C" }
        background: Rectangle {
            radius: T.Theme.radiusLg
            color: T.Theme.surface
            border.color: T.Theme.border
            border.width: 1
        }
        contentItem: ColumnLayout {
            spacing: 0
            ColumnLayout {
                Layout.fillWidth: true
                Layout.margins: 22
                spacing: 12
                C.SectionHeading { text: "导入已有扩展"; font.pixelSize: 16 }
                C.BodyText {
                    text: wizard.step === 0 ? "在 Chrome 扩展管理页面确认已通过开发者模式加载 Patmail。"
                        : wizard.step === 1 ? "选择浏览器当前加载的扩展目录。"
                        : "输入扩展详情中的 32 位扩展 ID 以完成绑定。"
                    color: T.Theme.inkSecondary
                    Layout.fillWidth: true
                }
                C.AppTextField { id: pathField; visible: wizard.step === 1; placeholderText: "已加载的扩展目录"; Layout.fillWidth: true }
                C.AppButton { visible: wizard.step === 1; text: "选择目录"; onClicked: folders.open() }
                C.AppTextField { id: extField; visible: wizard.step === 2; placeholderText: "32 位扩展 ID"; Layout.fillWidth: true }
            }
            Rectangle { Layout.fillWidth: true; height: 1; color: T.Theme.divider }
            RowLayout {
                Layout.fillWidth: true
                Layout.margins: 14
                spacing: 8
                C.AppButton { text: "取消"; onClicked: wizard.close() }
                C.AppButton { text: "上一步"; visible: wizard.step > 0; onClicked: wizard.step-- }
                Item { Layout.fillWidth: true }
                C.AppButton {
                    primary: true
                    text: wizard.step === 2 ? "确认绑定" : "继续"
                    enabled: wizard.step === 0 || (wizard.step === 1 ? pathField.text.length > 0 : /^[a-p]{32}$/.test(extField.text))
                    onClicked: {
                        if (wizard.step < 2) wizard.step++
                        else { vm.bind(pathField.text, extField.text); wizard.close() }
                    }
                }
            }
        }
    }
    FolderDialog {
        id: folders
        onAccepted: {
            const encoded = selectedFolder.toString()
            pathField.text = decodeURIComponent(encoded.startsWith("file:///") ? encoded.slice(8) : encoded)
        }
    }
}
