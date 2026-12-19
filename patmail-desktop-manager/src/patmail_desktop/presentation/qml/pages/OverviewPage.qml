import QtQuick
import QtQuick.Layouts
import QtQuick.Controls
import "../components" as C
import "../theme" as T

C.PageFrame {
    id: page
    readonly property var remote: vm.section(2)
    readonly property var events: vm.section(6)
    readonly property var env: page.state.values.browserEnv || ({})
    readonly property var installState: page.state.values.installState || ({})
    readonly property var packageSource: page.state.values.packageSource || ({})
    readonly property var profiles: page.state.values.profiles || []
    readonly property var target: page.state.values.targetProfile
    readonly property var lastResult: page.state.values.installStatus !== undefined ? page.state.values : null
    readonly property bool installed: !!installState.installed
    readonly property bool working: page.state.busy
    readonly property bool envBlocked: env.errorCode !== undefined && env.errorCode !== ""
    readonly property bool canInstall: !working && packageSource.ready && env.found && !envBlocked && profiles.length > 0

    function targetProfileName() {
        const index = profileSelect.currentIndex
        return page.profiles[index] ? page.profiles[index].directoryName : ""
    }
    function statusText() {
        if (page.working && vm.installSteps.length > 0) return "正在安装…"
        if (page.installed) return "已安装 " + (page.installState.version || "")
        return "未安装"
    }
    function statusTone() {
        if (page.working && vm.installSteps.length > 0) return T.Theme.accent
        return page.installed ? T.Theme.success : T.Theme.muted
    }

    // ---------------------------------------------------------- 品牌与欢迎
    C.Panel {
        Layout.fillWidth: true
        implicitHeight: 150
        ColumnLayout {
            anchors.fill: parent; anchors.margins: 20; spacing: 12
            RowLayout {
                spacing: 12
                Rectangle {
                    Layout.preferredWidth: 44; Layout.preferredHeight: 44
                    radius: 11; color: T.Theme.selection
                    C.AppIcon { name: "mark"; size: 26; anchors.centerIn: parent }
                }
                ColumnLayout {
                    spacing: 2
                    C.SectionHeading { text: "Patmail 桌面管理中心"; font.family: T.Theme.latin; font.pixelSize: 20 }
                    C.BodyText { text: "一键把 Patmail 扩展安装到你的浏览器，全程自动完成。"; Layout.fillWidth: true }
                }
                Item { Layout.fillWidth: true }
                C.AppBadge { text: page.statusText(); tone: page.statusTone() }
            }
            Rectangle { Layout.fillWidth: true; height: 1; color: T.Theme.border }
            C.BodyText {
                text: "普通员工只需关注：是否可以安装、是否正在安装、是否安装成功；失败时按提示操作即可。"
                Layout.fillWidth: true
            }
        }
    }

    // ---------------------------------------------------------- 安装引导
    C.Panel {
        Layout.fillWidth: true
        implicitHeight: guide.implicitHeight + 32
        ColumnLayout {
            id: guide
            anchors.fill: parent; anchors.margins: 16; spacing: 12
            C.SectionHeading { text: "安装引导" }
            GridLayout {
                Layout.fillWidth: true; columns: 3; columnSpacing: 18; rowSpacing: 10
                C.FieldValue {
                    Layout.fillWidth: true
                    label: "浏览器环境"
                    value: env.found ? ("Chrome " + (env.version || "") + (env.policyAllowed ? "" : "（受限）")) : "未检测到 Chrome"
                }
                C.FieldValue {
                    Layout.fillWidth: true
                    label: "目标用户配置"
                    value: page.target ? page.target.displayName : "—"
                }
                C.FieldValue {
                    Layout.fillWidth: true
                    label: "当前安装状态"
                    value: page.installed ? ("已安装 " + (page.installState.version || "")) : "未安装"
                }
            }
            C.StatusBanner {
                visible: page.envBlocked
                tone: "danger"
                title: env.userMessage || "当前无法安装"
                detail: ""
                hint: env.nextStep || ""
                Layout.fillWidth: true
            }
            C.BodyText {
                visible: !page.envBlocked && page.packageSource.ready
                text: "安装步骤：准备扩展文件 → 注册桌面组件 → 在 Chrome 中加载并启用扩展 → 自动验证结果。过程中如需你在浏览器里确认，我们会明确提示。"
                Layout.fillWidth: true
            }
            C.StatusBanner {
                visible: !page.envBlocked && !page.packageSource.ready
                tone: "caution"
                title: "尚未配置可信发布"
                detail: "请联系技术支持配置组织批准的发布公钥。通过校验后，管理器会自动下载正式扩展。"
                hint: ""
                Layout.fillWidth: true
            }
            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                C.AppButton {
                    primary: true
                    text: page.working && vm.installSteps.length > 0 ? "正在安装…"
                        : page.installed ? "修复安装" : "一键安装"
                    enabled: page.canInstall || (page.installed && !page.working)
                    onClicked: vm.runWith(page.installed ? "repair_extension" : "install_extension", {"source": "", "profile": page.targetProfileName()})
                }
                C.AppButton {
                    text: "卸载"
                    destructive: true
                    visible: page.installed
                    enabled: !page.working
                    onClicked: uninstallConfirm.open()
                }
                C.AppButton {
                    text: "重新检测"
                    enabled: !page.working
                    onClicked: { vm.run("browser_env"); vm.run("status") }
                }
                Item { Layout.fillWidth: true }
                C.BodyText {
                    visible: page.profiles.length > 1
                    text: "安装到："
                }
                C.AppSelect {
                    id: profileSelect
                    visible: page.profiles.length > 1
                    model: page.profiles.map(function (item) { return item.displayName })
                }
            }
            C.StatusBanner {
                visible: !!page.lastResult && !!page.lastResult.userMessage
                tone: page.lastResult && (page.lastResult.installStatus || "").indexOf("COMPLETED") === 0 ? "success"
                    : page.lastResult && page.lastResult.needsUser ? "caution" : "danger"
                title: page.lastResult ? page.lastResult.userMessage : ""
                detail: ""
                hint: page.lastResult ? page.lastResult.nextStep : ""
                Layout.fillWidth: true
            }
        }
    }

    // ---------------------------------------------------------- 真实进度
    C.Panel {
        visible: vm.installSteps.length > 0
        Layout.fillWidth: true
        implicitHeight: progress.implicitHeight + 32
        ColumnLayout {
            id: progress
            anchors.fill: parent; anchors.margins: 16; spacing: 12
            C.SectionHeading { text: "安装进度" }
            C.UpdateTimeline { stages: vm.installSteps; Layout.fillWidth: true }
        }
    }

    // ---------------------------------------------------------- 高级诊断
    C.Panel {
        Layout.fillWidth: true
        implicitHeight: advanced.implicitHeight + 32
        ColumnLayout {
            id: advanced
            anchors.fill: parent; anchors.margins: 16; spacing: 12
            RowLayout {
                Layout.fillWidth: true
                C.SectionHeading { text: "高级诊断" }
                Item { Layout.fillWidth: true }
                C.AppButton {
                    text: details.visible ? "隐藏" : "显示"
                    onClicked: details.visible = !details.visible
                }
            }
            C.BodyText { text: "以下技术细节仅在联系技术支持时使用。"; Layout.fillWidth: true }
            ColumnLayout {
                id: details
                visible: false
                Layout.fillWidth: true
                spacing: 10
                GridLayout {
                    Layout.fillWidth: true; columns: 2; columnSpacing: 18
                    C.FieldValue { Layout.fillWidth: true; label: "扩展 ID"; value: page.lastResult ? (page.lastResult.extensionId || "") : (page.installState.extensionId || "") }
                    C.FieldValue { Layout.fillWidth: true; label: "桌面版本"; value: page.state.values.desktopVersion || "" }
                    C.FieldValue { Layout.fillWidth: true; label: "安装路径"; value: page.lastResult ? (page.lastResult.installPath || "") : (page.installState.path || "") }
                    C.FieldValue { Layout.fillWidth: true; label: "事务 ID"; value: page.lastResult ? (page.lastResult.transactionId || "") : "" }
                }
                C.BodyText {
                    visible: !!page.lastResult && (page.lastResult.steps || []).length > 0
                    text: (page.lastResult ? page.lastResult.steps : []).map(function (step) {
                        return (step.operation || "") + " → " + (step.status || "") + (step.diagnostics ? "（" + step.diagnostics + "）" : "")
                    }).join("\n")
                    font.family: T.Theme.mono
                    font.pixelSize: 11
                    Layout.fillWidth: true
                }
            }
        }
    }

    // ---------------------------------------------------------- 运行环境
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
                        vm.runWith("uninstall_extension", {"source": "", "profile": page.targetProfileName(), "extension_id": page.installState.extensionId || ""})
                    }
                }
            }
        }
    }
}
