import QtQuick
import QtQuick.Layouts
import "../components" as C
import "../theme" as T

C.PageFrame {
    id: page
    readonly property var lc: vm.lifecycle
    readonly property var opResult: lc.operationResult || ({})
    readonly property bool isWorking: lc.hasActiveTask

    function heroStatus() {
        if (page.isWorking) return "checking"
        if (!lc.isInstalled && lc.installationStatus === "unknown") return "checking"
        if (!lc.isInstalled && lc.installationStatus === "checking") return "checking"
        if (!lc.isInstalled) return "not_installed"
        if (lc.healthStatus === "error") return "error"
        if (lc.healthStatus === "warning") return "warning"
        return "ok"
    }
    function heroTitle() {
        if (page.isWorking) return lc.currentOperationLabel
        if (!lc.isInstalled && (lc.installationStatus === "unknown" || lc.installationStatus === "checking"))
            return "正在检测 Patmail 状态"
        if (!lc.isInstalled) return "尚未安装 Patmail"
        if (lc.extensionEnabled === "false") return "Patmail 扩展已禁用"
        if (lc.healthStatus === "error") return "Patmail 运行异常"
        if (lc.connectionStatus === "disconnected") return "桌面通信未验证"
        if (lc.extensionPinned === "false") return "已安装，未固定到工具栏"
        return "Patmail 已就绪"
    }
    function heroSubtitle() {
        if (page.isWorking) return "正在后台执行，您可以自由切换页面。"
        if (!lc.isInstalled) return "请先完成浏览器扩展安装，即可开始使用。"
        const parts = []
        if (lc.installedVersion) parts.push("版本 " + lc.installedVersion)
        if (lc.selectedProfileName || lc.selectedProfile) parts.push("配置：" + (lc.selectedProfileName || lc.selectedProfile))
        if (lc.connectionStatus === "connected") parts.push("桌面通信正常")
        else if (lc.connectionStatus === "disconnected") parts.push("尚未收到扩展握手，请点击浏览器中的 Patmail 图标")
        return parts.join(" · ")
    }
    function primaryLabel() {
        if (page.isWorking) return "处理中…"
        if (!lc.isInstalled) return "安装 Patmail"
        if (lc.extensionEnabled === "false") return "启用扩展"
        if (lc.extensionPinned === "false") return "固定到工具栏"
        if (lc.updateAvailability === "available" || lc.updateAvailability === "verified") return "前往更新"
        return "检查更新"
    }

    // ---------------------------------------------------------- 1. 核心运行状态
    C.ProductStatus {
        Layout.fillWidth: true
        status: page.heroStatus()
        title: page.heroTitle()
        subtitle: page.heroSubtitle()
        primaryText: page.primaryLabel()
        primaryLoading: page.isWorking
        primaryEnabled: !page.isWorking && (lc.isInstalled || lc.canInstall)
        secondaryText: lc.isInstalled && (lc.healthStatus === "error" || lc.connectionStatus === "disconnected")
            ? "修复扩展" : ""
        secondaryEnabled: !page.isWorking
        onPrimaryClicked: {
            if (!lc.isInstalled) {
                vm.runWith("install_extension", {"source": "", "profile": lc.selectedProfile})
            } else if (lc.extensionEnabled === "false") {
                vm.runWith("enable_extension", {"extension_id": lc.extensionId, "profile": lc.selectedProfile})
            } else if (lc.extensionPinned === "false") {
                vm.runWith("pin_extension", {"extension_id": lc.extensionId, "profile": lc.selectedProfile})
            } else {
                vm.run("check_updates")
            }
        }
        onSecondaryClicked: {
            vm.runWith("repair_extension", {"source": "", "profile": lc.selectedProfile})
        }
    }

    // ---------------------------------------------------------- 2. 操作结果提示（仅存在时显示）
    C.StatusBanner {
        visible: !!page.opResult.userMessage
        Layout.fillWidth: true
        tone: page.opResult.ok && !page.opResult.hasWarnings ? "success"
            : (page.opResult.hasWarnings || page.opResult.needsUser) ? "caution"
            : "danger"
        title: page.opResult.userMessage || ""
        detail: ""
        hint: page.opResult.nextStep || ""
    }

    // ---------------------------------------------------------- 3. 关键版本与环境摘要
    C.Panel {
        Layout.fillWidth: true
        implicitHeight: metricsRow.implicitHeight + 40
        GridLayout {
            id: metricsRow
            anchors.fill: parent
            anchors.margins: 20
            columns: width >= 680 ? 3 : 1
            columnSpacing: 24
            rowSpacing: 16

            C.FieldValue {
                Layout.fillWidth: true
                label: "当前扩展版本"
                value: lc.isInstalled ? (lc.installedVersion || "已安装") : "未安装"
                large: true
            }
            C.FieldValue {
                Layout.fillWidth: true
                label: "更新状态"
                value: lc.updateAvailability === "available" ? ("新版本 " + lc.latestVersion)
                     : lc.updateAvailability === "verified" ? ("待安装 " + lc.latestVersion)
                     : lc.updateAvailability === "checking" ? "检查中…"
                     : lc.updateAvailability === "downloading" ? "下载中…"
                     : lc.updateAvailability === "up_to_date" ? "已是最新"
                     : lc.updateAvailability === "recovery_required" ? "需要恢复"
                     : lc.latestVersion ? lc.latestVersion
                     : "尚未检查"
                large: true
            }
            C.FieldValue {
                Layout.fillWidth: true
                label: "目标浏览器与配置"
                value: lc.browserStatus === "ok"
                    ? ("Chrome " + lc.browserVersion + (lc.selectedProfileName ? " · " + lc.selectedProfileName : ""))
                    : lc.environmentChecked ? (lc.browserMessage || "环境异常")
                    : "检测中…"
            }
        }
    }

    // ---------------------------------------------------------- 4. 实时安装步骤（仅执行中显示）
    C.Panel {
        visible: vm.installSteps.length > 0 && (lc.currentOperation === "install_extension" || lc.currentOperation === "repair_extension")
        Layout.fillWidth: true
        implicitHeight: liveCol.implicitHeight + 36
        ColumnLayout {
            id: liveCol
            anchors.fill: parent
            anchors.margins: 18
            spacing: 12
            C.SectionHeading { text: "执行进度" }
            C.UpdateTimeline { stages: lc.installStages; Layout.fillWidth: true }
        }
    }

    // ---------------------------------------------------------- 5. 故障 / 环境提示（仅异常时显示）
    C.StatusBanner {
        visible: lc.environmentChecked && lc.browserStatus === "error"
        Layout.fillWidth: true
        tone: "danger"
        title: lc.browserMessage || "浏览器环境检测未通过"
        detail: ""
        hint: lc.browserNextStep || "安装或更新 Chrome 后点击右上角「刷新」。"
    }

    C.StatusBanner {
        visible: lc.updateAvailability === "available"
        Layout.fillWidth: true
        tone: "info"
        title: "发现 Patmail 新版本 " + lc.latestVersion
        detail: "点击左侧「版本更新」查看更新说明并安全升级。"
        hint: ""
    }
}
