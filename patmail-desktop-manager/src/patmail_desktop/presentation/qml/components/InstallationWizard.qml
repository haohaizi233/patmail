import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import "../theme" as T

Item {
    id: wizard
    required property var vm
    property int step: 0 // 0: env, 1: confirm, 2: installing, 3: result
    property bool pinAfterInstall: true
    property bool showDetails: false
    signal finished()

    readonly property var lc: vm.lifecycle
    readonly property bool isRunning: lc.currentOperation === "install_extension" || lc.currentOperation === "repair_extension"
    readonly property var opResult: lc.operationResult || ({})
    readonly property bool hasInstallResult: opResult.action === "install_extension" || opResult.action === "repair_extension"
    readonly property bool readyToConfirm: lc.canInstall

    // Automatically track live installation progress & results.
    Connections {
        target: wizard.lc
        function onChanged() {
            if (wizard.isRunning) {
                wizard.step = 2
            } else if (wizard.step === 2 && wizard.hasInstallResult) {
                wizard.step = 3
            } else if (wizard.step === 0 && wizard.lc.isInstalled && !wizard.hasInstallResult && wizard.lc.environmentChecked) {
                // Keep step 0 unless user clicked install
            }
        }
    }

    Component.onCompleted: {
        if (isRunning) step = 2
        else if (hasInstallResult) step = 3
    }

    function browserCheckStatus() {
        if (!lc.environmentChecked || lc.browserStatus === "checking") return "checking"
        return lc.browserStatus
    }
    function browserCheckDetail() {
        if (!lc.environmentChecked || lc.browserStatus === "checking") return "正在检测 Chrome 浏览器与企业策略…"
        if (lc.browserErrorCode === "BROWSER_NOT_FOUND") return lc.browserMessage || "未检测到 Google Chrome 浏览器。"
        if (lc.browserErrorCode === "BROWSER_VERSION_UNSUPPORTED") return (lc.browserMessage || "Chrome 版本过旧") + (lc.browserVersion ? "（当前 " + lc.browserVersion + "）" : "")
        if (lc.browserErrorCode === "BROWSER_POLICY_RESTRICTED") return lc.browserMessage || "企业策略限制了扩展安装。"
        if (lc.browserStatus === "ok") return "Chrome " + (lc.browserVersion || "") + " · 策略允许安装"
        return lc.browserMessage || "浏览器状态未知"
    }
    function browserCheckLabel() {
        if (!lc.environmentChecked || lc.browserStatus === "checking") return "检测中"
        if (lc.browserStatus === "ok") return "已就绪"
        if (lc.browserErrorCode === "BROWSER_NOT_FOUND") return "未安装"
        if (lc.browserErrorCode === "BROWSER_VERSION_UNSUPPORTED") return "版本过低"
        if (lc.browserErrorCode === "BROWSER_POLICY_RESTRICTED") return "策略受限"
        return "异常"
    }

    function profileCheckStatus() {
        if (!lc.environmentChecked || lc.profileStatus === "checking") return "checking"
        return lc.profileStatus
    }
    function profileCheckDetail() {
        if (!lc.environmentChecked || lc.profileStatus === "checking") return "正在读取可用的 Chrome 用户配置…"
        if (lc.profiles.length === 0) return "未找到可用的 Chrome 用户配置，请先打开一次 Chrome。"
        if (lc.profiles.length === 1) return "将安装到：" + (lc.selectedProfileName || lc.selectedProfile)
        return "检测到 " + lc.profiles.length + " 个用户配置，当前已选：" + (lc.selectedProfileName || lc.selectedProfile)
    }
    function profileCheckLabel() {
        if (!lc.environmentChecked || lc.profileStatus === "checking") return "检测中"
        if (lc.profileStatus === "ok") return lc.profiles.length > 1 ? "请选择" : "已就绪"
        return "异常"
    }

    function packageCheckStatus() {
        if (!lc.environmentChecked || lc.packageStatus === "checking") return "checking"
        return lc.packageStatus
    }
    function packageCheckDetail() {
        if (!lc.environmentChecked || lc.packageStatus === "checking") return "正在检查签名配置与扩展安装包…"
        if (!lc.packageTrustValid) return lc.packageMessage || "尚未配置可信发布公钥，无法验证扩展包。"
        if (lc.packageLocalPresent && !lc.packageLocalVerified) return lc.packageMessage || "本地安装包校验失败，已阻止安装。"
        if (lc.packageLocalVerified) return "已发现本地签名安装包，完整性与发布签名验证通过。"
        if (lc.packageRemoteAvailable) return "已连接可信发布源，安装时将自动下载并校验正式包。"
        return "信任配置有效，安装时将从可信发布源获取扩展包。"
    }
    function packageCheckLabel() {
        if (!lc.environmentChecked || lc.packageStatus === "checking") return "检测中"
        if (!lc.packageTrustValid) return "未配置"
        if (lc.packageLocalPresent && !lc.packageLocalVerified) return "校验失败"
        if (lc.packageLocalVerified) return "已验证"
        if (lc.packageStatus === "ok") return "可获取"
        return "异常"
    }

    Rectangle {
        anchors.fill: parent
        color: T.Theme.canvas
    }

    ScrollView {
        anchors.fill: parent
        contentWidth: availableWidth
        clip: true

        ColumnLayout {
            width: Math.min(680, parent.width - 48)
            anchors.horizontalCenter: parent.horizontalCenter
            anchors.top: parent.top
            anchors.topMargin: 32
            spacing: 24

            // ---------------------------------------------------- 品牌头部
            RowLayout {
                Layout.fillWidth: true
                spacing: 14
                Rectangle {
                    Layout.preferredWidth: 44
                    Layout.preferredHeight: 44
                    radius: 12
                    color: T.Theme.selection
                    AppIcon { name: "mark"; size: 24; anchors.centerIn: parent }
                }
                ColumnLayout {
                    spacing: 2
                    Text {
                        text: "Patmail 安装向导"
                        color: T.Theme.ink
                        font.family: T.Theme.sans
                        font.pixelSize: 20
                        font.weight: Font.DemiBold
                    }
                    BodyText {
                        text: "将 Patmail 浏览器扩展安全安装到您的 Chrome"
                        color: T.Theme.muted
                        font.pixelSize: 13
                    }
                }
                Item { Layout.fillWidth: true }
                AppButton {
                    subtle: true
                    text: "跳过"
                    visible: lc.isInstalled && !wizard.isRunning
                    onClicked: wizard.finished()
                }
            }

            // ---------------------------------------------------- 步骤条
            RowLayout {
                Layout.fillWidth: true
                spacing: 0
                Repeater {
                    model: ["环境检测", "安装确认", "正在安装", "完成"]
                    delegate: RowLayout {
                        id: stepItem
                        required property string modelData
                        required property int index
                        Layout.fillWidth: true
                        spacing: 8
                        Rectangle {
                            Layout.preferredWidth: 24
                            Layout.preferredHeight: 24
                            radius: 12
                            color: wizard.step > stepItem.index ? T.Theme.success
                                 : wizard.step === stepItem.index ? T.Theme.accent
                                 : T.Theme.elevated
                            border.width: wizard.step < stepItem.index ? 1 : 0
                            border.color: T.Theme.border
                            Text {
                                anchors.centerIn: parent
                                text: wizard.step > stepItem.index ? "✓" : String(stepItem.index + 1)
                                color: wizard.step >= stepItem.index ? T.Theme.accentText : T.Theme.muted
                                font.family: T.Theme.latin
                                font.pixelSize: 11
                                font.weight: Font.DemiBold
                            }
                        }
                        Text {
                            text: stepItem.modelData
                            color: wizard.step === stepItem.index ? T.Theme.ink : T.Theme.muted
                            font.family: T.Theme.sans
                            font.pixelSize: 12
                            font.weight: wizard.step === stepItem.index ? Font.DemiBold : Font.Normal
                        }
                        Rectangle {
                            visible: stepItem.index < 3
                            Layout.fillWidth: true
                            Layout.preferredHeight: 1
                            Layout.leftMargin: 6
                            Layout.rightMargin: 6
                            color: wizard.step > stepItem.index ? T.Theme.success : T.Theme.border
                        }
                    }
                }
            }

            // ---------------------------------------------------- 主卡片
            Panel {
                Layout.fillWidth: true
                implicitHeight: cardContent.implicitHeight + 56

                ColumnLayout {
                    id: cardContent
                    anchors.fill: parent
                    anchors.margins: 28
                    spacing: 20

                    // ================= Stage 0: 环境检测 =================
                    ColumnLayout {
                        visible: wizard.step === 0
                        Layout.fillWidth: true
                        spacing: 16

                        SectionHeading { text: "检查安装环境"; font.pixelSize: 16 }
                        BodyText {
                            text: "开始安装前，我们将确认 Chrome 浏览器、目标用户配置及扩展安装包均已就绪。"
                            color: T.Theme.muted
                            Layout.fillWidth: true
                        }

                        ColumnLayout {
                            Layout.fillWidth: true
                            spacing: 0
                            EnvironmentCheckRow {
                                title: "Google Chrome 浏览器"
                                detail: wizard.browserCheckDetail()
                                status: wizard.browserCheckStatus()
                                statusLabel: wizard.browserCheckLabel()
                            }
                            Rectangle { Layout.fillWidth: true; height: 1; color: T.Theme.divider }
                            EnvironmentCheckRow {
                                title: "浏览器用户配置"
                                detail: wizard.profileCheckDetail()
                                status: wizard.profileCheckStatus()
                                statusLabel: wizard.profileCheckLabel()
                            }
                            Rectangle { Layout.fillWidth: true; height: 1; color: T.Theme.divider }
                            EnvironmentCheckRow {
                                title: "扩展安装包与发布签名"
                                detail: wizard.packageCheckDetail()
                                status: wizard.packageCheckStatus()
                                statusLabel: wizard.packageCheckLabel()
                            }
                        }

                        StatusBanner {
                            visible: lc.environmentChecked && lc.browserStatus === "error" && lc.browserNextStep.length > 0
                            tone: "danger"
                            title: lc.browserMessage || "当前浏览器环境不满足安装条件"
                            hint: lc.browserNextStep
                            Layout.fillWidth: true
                        }
                        StatusBanner {
                            visible: lc.environmentChecked && lc.browserStatus === "ok" && lc.packageStatus === "error"
                            tone: "danger"
                            title: lc.packageMessage || "扩展安装包校验未通过"
                            hint: lc.packageNextStep
                            Layout.fillWidth: true
                        }

                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 10
                            AppButton {
                                text: "重新检测"
                                loading: lc.browserStatus === "checking"
                                onClicked: vm.run("browser_env")
                            }
                            Item { Layout.fillWidth: true }
                            AppButton {
                                primary: true
                                text: "下一步"
                                enabled: wizard.readyToConfirm
                                onClicked: wizard.step = 1
                            }
                        }
                    }

                    // ================= Stage 1: 安装确认 =================
                    ColumnLayout {
                        visible: wizard.step === 1
                        Layout.fillWidth: true
                        spacing: 16

                        SectionHeading { text: "确认安装信息"; font.pixelSize: 16 }
                        BodyText {
                            text: "请确认将 Patmail 扩展安装到以下浏览器配置。如 Chrome 弹出安全确认，请按提示允许。"
                            color: T.Theme.muted
                            Layout.fillWidth: true
                        }

                        Rectangle {
                            Layout.fillWidth: true
                            implicitHeight: summaryGrid.implicitHeight + 32
                            radius: T.Theme.radius
                            color: T.Theme.elevated

                            GridLayout {
                                id: summaryGrid
                                anchors.fill: parent
                                anchors.margins: 16
                                columns: 2
                                columnSpacing: 20
                                rowSpacing: 12

                                FieldValue {
                                    label: "扩展名称"
                                    value: "PatMail 浏览器扩展"
                                    Layout.fillWidth: true
                                }
                                FieldValue {
                                    label: "目标浏览器"
                                    value: "Google Chrome " + (lc.browserVersion || "")
                                    Layout.fillWidth: true
                                }
                                FieldValue {
                                    visible: lc.profiles.length <= 1
                                    label: "目标用户配置"
                                    value: lc.selectedProfileName || lc.selectedProfile || "默认配置"
                                    Layout.columnSpan: 2
                                    Layout.fillWidth: true
                                }
                                ColumnLayout {
                                    visible: lc.profiles.length > 1
                                    Layout.columnSpan: 2
                                    Layout.fillWidth: true
                                    spacing: 4
                                    BodyText { text: "目标用户配置"; font.pixelSize: 12; color: T.Theme.muted }
                                    AppSelect {
                                        id: profilePicker
                                        Layout.fillWidth: true
                                        model: lc.profiles.map(function (p) { return p.displayName || p.directoryName })
                                        currentIndex: {
                                            for (let i = 0; i < lc.profiles.length; i++) {
                                                if (lc.profiles[i].directoryName === lc.selectedProfile) return i
                                            }
                                            return 0
                                        }
                                        onActivated: function(idx) {
                                            if (lc.profiles[idx]) {
                                                vm.selectProfile(lc.profiles[idx].directoryName)
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        CheckBox {
                            id: pinOption
                            checked: wizard.pinAfterInstall
                            text: "安装完成后自动将 Patmail 固定到工具栏"
                            font.family: T.Theme.sans
                            font.pixelSize: 13
                            palette.text: T.Theme.ink
                            palette.windowText: T.Theme.ink
                            onToggled: wizard.pinAfterInstall = checked
                        }

                        BodyText {
                            text: "说明：安装过程会准备扩展文件、注册本地通信组件并在 Chrome 中加载扩展，不会绕过浏览器安全确认或企业策略。"
                            color: T.Theme.muted
                            font.pixelSize: 12
                            Layout.fillWidth: true
                        }

                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 10
                            AppButton {
                                text: "上一步"
                                onClicked: wizard.step = 0
                            }
                            Item { Layout.fillWidth: true }
                            AppButton {
                                primary: true
                                text: "一键安装 Patmail"
                                enabled: wizard.readyToConfirm
                                onClicked: {
                                    wizard.step = 2
                                    vm.runWith("install_extension", {
                                        "source": "",
                                        "profile": lc.selectedProfile,
                                        "pin": wizard.pinAfterInstall
                                    })
                                }
                            }
                        }
                    }

                    // ================= Stage 2: 正在安装 =================
                    ColumnLayout {
                        visible: wizard.step === 2
                        Layout.fillWidth: true
                        spacing: 16

                        RowLayout {
                            Layout.fillWidth: true
                            SectionHeading { text: "正在安装 Patmail"; font.pixelSize: 16; Layout.fillWidth: true }
                            StatusIndicator {
                                status: lc.requiredUserAction.needed ? "warning" : "checking"
                                label: lc.requiredUserAction.needed ? "等待确认" : "执行中"
                            }
                        }
                        BodyText {
                            text: lc.requiredUserAction.needed
                                ? "请在 Chrome 浏览器中完成确认后，点击下方「继续检测」。"
                                : "请勿关闭此窗口，安装过程正在自动进行。"
                            color: T.Theme.muted
                            Layout.fillWidth: true
                        }

                        UpdateProgress {
                            Layout.fillWidth: true
                            indeterminate: true
                        }

                        UpdateTimeline {
                            stages: lc.installStages
                            Layout.fillWidth: true
                        }

                        StatusBanner {
                            visible: !!lc.requiredUserAction.needed
                            tone: "caution"
                            title: lc.requiredUserAction.title || "需要你在 Chrome 中完成确认"
                            detail: lc.requiredUserAction.message || ""
                            hint: lc.requiredUserAction.nextStep || ""
                            Layout.fillWidth: true
                        }

                        RowLayout {
                            visible: !!lc.requiredUserAction.needed
                            Layout.fillWidth: true
                            spacing: 10
                            AppButton {
                                text: "取消"
                                onClicked: { wizard.step = 1; vm.clearOperationResult() }
                            }
                            Item { Layout.fillWidth: true }
                            AppButton {
                                primary: true
                                text: "继续检测"
                                onClicked: { vm.run("browser_env"); vm.run("extension_state") }
                            }
                        }
                    }

                    // ================= Stage 3: 安装结果 =================
                    ColumnLayout {
                        id: resultStage
                        visible: wizard.step === 3
                        Layout.fillWidth: true
                        spacing: 18

                        readonly property bool isSuccess: !!wizard.opResult.ok && !wizard.opResult.hasWarnings
                        readonly property bool isWarning: !!wizard.opResult.ok && !!wizard.opResult.hasWarnings
                        readonly property bool isNeedsUser: !wizard.opResult.ok && !!wizard.opResult.needsUser

                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 14
                            Rectangle {
                                Layout.preferredWidth: 48
                                Layout.preferredHeight: 48
                                radius: 24
                                color: resultStage.isSuccess ? T.Theme.successBg
                                     : (resultStage.isWarning || resultStage.isNeedsUser) ? T.Theme.cautionBg
                                     : T.Theme.dangerBg
                                Text {
                                    anchors.centerIn: parent
                                    text: resultStage.isSuccess ? "✓"
                                        : (resultStage.isWarning || resultStage.isNeedsUser) ? "!"
                                        : "×"
                                    color: resultStage.isSuccess ? T.Theme.success
                                         : (resultStage.isWarning || resultStage.isNeedsUser) ? T.Theme.caution
                                         : T.Theme.danger
                                    font.family: T.Theme.latin
                                    font.pixelSize: 22
                                    font.weight: Font.Bold
                                }
                            }
                            ColumnLayout {
                                Layout.fillWidth: true
                                spacing: 4
                                Text {
                                    text: resultStage.isSuccess ? "Patmail 安装成功"
                                        : resultStage.isWarning ? "已安装，仍有项目待确认"
                                        : resultStage.isNeedsUser ? "需要你在浏览器中继续操作"
                                        : "安装未能完成"
                                    color: T.Theme.ink
                                    font.family: T.Theme.sans
                                    font.pixelSize: 18
                                    font.weight: Font.DemiBold
                                }
                                BodyText {
                                    text: wizard.opResult.userMessage
                                        || (resultStage.isSuccess ? "扩展已完成验证，桌面通信正常，可以开始使用。"
                                            : resultStage.isWarning ? "扩展已写入浏览器，但未固定到工具栏或桌面通信尚未完成握手。"
                                            : "请按下方指引处理后重试。")
                                    color: T.Theme.muted
                                    Layout.fillWidth: true
                                }
                            }
                        }

                        StatusBanner {
                            visible: !!wizard.opResult.nextStep && !resultStage.isSuccess
                            tone: resultStage.isWarning || resultStage.isNeedsUser ? "caution" : "danger"
                            title: resultStage.isWarning ? "待确认项" : "如何解决"
                            detail: ""
                            hint: wizard.opResult.nextStep || ""
                            Layout.fillWidth: true
                        }

                        UpdateTimeline {
                            visible: !resultStage.isSuccess && lc.installStages.length > 0
                            stages: lc.installStages
                            Layout.fillWidth: true
                        }

                        // 折叠诊断信息
                        ColumnLayout {
                            Layout.fillWidth: true
                            spacing: 8
                            AppButton {
                                subtle: true
                                text: wizard.showDetails ? "隐藏技术详情" : "查看技术详情"
                                onClicked: wizard.showDetails = !wizard.showDetails
                            }
                            Rectangle {
                                visible: wizard.showDetails
                                Layout.fillWidth: true
                                implicitHeight: diagGrid.implicitHeight + 24
                                radius: T.Theme.radius
                                color: T.Theme.elevated
                                GridLayout {
                                    id: diagGrid
                                    anchors.fill: parent
                                    anchors.margins: 12
                                    columns: 2
                                    columnSpacing: 16
                                    rowSpacing: 8
                                    FieldValue { label: "错误代码"; value: wizard.opResult.errorCode || "—"; mono: true; Layout.fillWidth: true }
                                    FieldValue { label: "事务 ID"; value: wizard.opResult.transactionId || "—"; mono: true; Layout.fillWidth: true }
                                    FieldValue { label: "扩展 ID"; value: wizard.opResult.extensionId || "—"; mono: true; copyable: true; onCopy: function(t) { vm.copy(t) }; Layout.columnSpan: 2; Layout.fillWidth: true }
                                }
                            }
                        }

                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 10
                            AppButton {
                                visible: !resultStage.isSuccess
                                text: "返回环境检测"
                                onClicked: { wizard.step = 0; vm.run("browser_env") }
                            }
                            AppButton {
                                visible: resultStage.isWarning || resultStage.isNeedsUser
                                text: "继续检测"
                                onClicked: { vm.run("browser_env"); vm.run("extension_state"); vm.run("status") }
                            }
                            Item { Layout.fillWidth: true }
                            AppButton {
                                visible: !resultStage.isSuccess && !resultStage.isWarning
                                primary: true
                                text: "重试安装"
                                onClicked: {
                                    wizard.step = 2
                                    vm.runWith("install_extension", {
                                        "source": "",
                                        "profile": lc.selectedProfile,
                                        "pin": wizard.pinAfterInstall
                                    })
                                }
                            }
                            AppButton {
                                visible: resultStage.isWarning
                                primary: true
                                text: "进入管理中心"
                                onClicked: wizard.finished()
                            }
                            AppButton {
                                visible: resultStage.isSuccess
                                primary: true
                                text: "开始使用 Patmail"
                                onClicked: wizard.finished()
                            }
                        }
                    }
                }
            }

            Item { Layout.preferredHeight: 24 }
        }
    }
}
