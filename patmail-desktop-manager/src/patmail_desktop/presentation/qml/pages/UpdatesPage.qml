import QtQuick
import QtQuick.Layouts
import "../components" as C
import "../theme" as T

C.PageFrame {
    id: page
    readonly property var lc: vm.lifecycle
    readonly property var release: state.values || ({})
    readonly property string phase: release.state || "IDLE"
    readonly property bool isWorking: lc.hasActiveTask
    readonly property bool canInstallUpdate: lc.updateReady === true
    readonly property bool signatureVerified: typeof release.signature === "string" && release.signature.indexOf("已验证") >= 0
    readonly property bool showTimeline: phase !== "IDLE" && phase !== "UPDATE_AVAILABLE" && phase !== "CHECKING"

    function formatBytes(bytes) {
        if (bytes === undefined || bytes === null || isNaN(bytes) || bytes < 0) return ""
        if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + " GB"
        if (bytes >= 1048576) return (bytes / 1048576).toFixed(2) + " MB"
        if (bytes >= 1024) return (bytes / 1024).toFixed(1) + " KB"
        return Math.round(bytes) + " B"
    }
    function formatSpeed(bps) {
        if (!bps || isNaN(bps) || bps <= 0) return ""
        return formatBytes(bps) + "/s"
    }
    function formatEta(seconds) {
        if (!seconds || isNaN(seconds) || seconds <= 0 || !isFinite(seconds)) return ""
        const s = Math.ceil(seconds)
        if (s >= 60) return Math.floor(s / 60) + " 分 " + (s % 60) + " 秒"
        return s + " 秒"
    }
    function statusTone() {
        if (phase === "FAILED" || phase === "ROLLED_BACK" || phase === "RECOVERY_REQUIRED") return "error"
        if (phase === "WAITING_FOR_IDLE" || phase === "WAITING_FOR_RETRY") return "warning"
        if (phase === "COMMITTED" || phase === "VERIFIED") return "ok"
        if (phase === "CHECKING" || phase === "DOWNLOADING" || phase === "INSTALLING" || phase === "RELOADING" || phase === "ROLLING_BACK") return "checking"
        if (phase === "UPDATE_AVAILABLE") return "ok"
        return "unknown"
    }

    // ---------------------------------------------------------- 版本概览主卡
    C.Panel {
        Layout.fillWidth: true
        implicitHeight: summaryCol.implicitHeight + 44

        ColumnLayout {
            id: summaryCol
            anchors.fill: parent
            anchors.margins: 22
            spacing: 16

            RowLayout {
                Layout.fillWidth: true
                spacing: 16
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 4
                    RowLayout {
                        spacing: 10
                        Text {
                            text: page.vm.updateStateLabel(page.phase)
                            color: T.Theme.ink
                            font.family: T.Theme.sans
                            font.pixelSize: 18
                            font.weight: Font.DemiBold
                        }
                        C.StatusIndicator {
                            status: page.statusTone()
                        }
                    }
                    C.BodyText {
                        text: {
                            if (page.phase === "IDLE" && !release.latestVersion)
                                return "检查官方发布通道，获取通过签名的 Patmail 扩展更新。"
                            if (page.phase === "IDLE" && release.latestVersion)
                                return "当前已是此通道的最新版本（" + release.latestVersion + "）。"
                            if (page.phase === "UPDATE_AVAILABLE")
                                return "发现新版本 " + (release.latestVersion || "") + "，可下载并校验后安全升级。"
                            if (page.phase === "DOWNLOADING")
                                return "正在下载并校验更新包，可随时暂停。"
                            if (page.phase === "VERIFIED")
                                return "更新包已通过发布签名与完整性校验，可以开始安装。"
                            if (page.phase === "RECOVERY_REQUIRED")
                                return "检测到未完成的更新事务，请先完成恢复。"
                            if (page.phase === "FAILED")
                                return release.message || release.error || "更新未能完成，请重试。"
                            if (page.phase === "COMMITTED")
                                return "扩展已成功更新至最新版本。"
                            return release.message || ""
                        }
                        color: T.Theme.muted
                        Layout.fillWidth: true
                    }
                }
                C.AppButton {
                    primary: true
                    loading: page.phase === "CHECKING"
                    text: page.phase === "DOWNLOADING" ? "暂停下载"
                        : page.phase === "VERIFIED" ? "安装更新"
                        : page.phase === "RECOVERY_REQUIRED" ? "检查恢复"
                        : (page.phase === "UPDATE_AVAILABLE" || (release.latestVersion && page.phase === "FAILED")) ? "下载更新"
                        : "检查更新"
                    enabled: page.phase === "DOWNLOADING"
                          || (!page.isWorking && (page.phase !== "VERIFIED" || page.canInstallUpdate))
                    onClicked: {
                        if (page.phase === "DOWNLOADING") vm.cancel()
                        else if (page.phase === "VERIFIED") vm.run("install_update")
                        else if (page.phase === "RECOVERY_REQUIRED") vm.run("recover")
                        else if (page.phase === "UPDATE_AVAILABLE" || (release.latestVersion && page.phase === "FAILED")) vm.run("download")
                        else vm.run("check_updates")
                    }
                }
            }

            // Version row (shown once version info is known)
            Rectangle {
                visible: lc.installedVersion.length > 0 || (release.latestVersion && release.latestVersion.length > 0)
                Layout.fillWidth: true
                height: 1
                color: T.Theme.divider
            }
            GridLayout {
                visible: lc.installedVersion.length > 0 || (release.latestVersion && release.latestVersion.length > 0)
                Layout.fillWidth: true
                columns: page.signatureVerified ? 3 : 2
                columnSpacing: 20
                rowSpacing: 12
                C.FieldValue {
                    Layout.fillWidth: true
                    label: "当前版本"
                    value: lc.installedVersion || lc.runningVersion || "未安装"
                    large: true
                }
                C.FieldValue {
                    Layout.fillWidth: true
                    label: "目标版本"
                    value: release.latestVersion || lc.latestVersion || "—"
                    large: true
                }
                C.FieldValue {
                    visible: page.signatureVerified
                    Layout.fillWidth: true
                    label: "签名状态"
                    value: release.signature
                }
            }

            // Download progress (only shown during download!)
            ColumnLayout {
                visible: page.phase === "DOWNLOADING"
                Layout.fillWidth: true
                spacing: 10
                RowLayout {
                    Layout.fillWidth: true
                    C.BodyText { text: "下载进度"; font.pixelSize: 12; color: T.Theme.muted; Layout.fillWidth: true }
                    Text {
                        text: vm.progress + "%"
                        color: T.Theme.ink
                        font.family: T.Theme.mono
                        font.pixelSize: 13
                        font.weight: Font.DemiBold
                    }
                }
                C.UpdateProgress {
                    Layout.fillWidth: true
                    indeterminate: vm.progress <= 0 && !release.total
                    value: vm.progress
                }
                GridLayout {
                    Layout.fillWidth: true
                    columns: 4
                    columnSpacing: 16
                    C.FieldValue { Layout.fillWidth: true; label: "已下载"; value: page.formatBytes(release.received) }
                    C.FieldValue { Layout.fillWidth: true; label: "总大小"; value: page.formatBytes(release.total) }
                    C.FieldValue { Layout.fillWidth: true; label: "速度"; value: page.formatSpeed(release.speed) }
                    C.FieldValue {
                        visible: page.formatEta(release.eta).length > 0
                        Layout.fillWidth: true
                        label: "预计剩余"
                        value: page.formatEta(release.eta)
                    }
                }
            }

            // Fail-closed business admission banner
            C.StatusBanner {
                visible: page.phase === "VERIFIED" && !page.canInstallUpdate
                Layout.fillWidth: true
                tone: "caution"
                title: "更新已暂缓：尚未满足安全更新条件"
                detail: lc.updateReadinessReasons.length > 0 ? lc.updateReadinessReasons.join("；") : "等待受管浏览器与业务空闲确认。"
                hint: "请保持浏览器与 Patmail 扩展处于运行状态后重试。"
            }

            // Release notes (only when present)
            ColumnLayout {
                visible: !!(release.notes || release.releaseNotes)
                Layout.fillWidth: true
                spacing: 6
                C.SectionHeading { text: "更新说明"; font.pixelSize: 13 }
                C.BodyText {
                    text: release.notes || release.releaseNotes || ""
                    color: T.Theme.inkSecondary
                    Layout.fillWidth: true
                }
            }
        }
    }

    // ---------------------------------------------------------- 事务时间线（仅活动或已完成事务时显示）
    C.Panel {
        visible: page.showTimeline
        Layout.fillWidth: true
        implicitHeight: timelineCol.implicitHeight + 36
        ColumnLayout {
            id: timelineCol
            anchors.fill: parent
            anchors.margins: 18
            spacing: 12
            C.SectionHeading { text: "更新步骤" }
            C.UpdateTimeline { stages: vm.timeline; Layout.fillWidth: true }
        }
    }
}
