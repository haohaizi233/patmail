import QtQuick
import QtQuick.Layouts
import "../components" as C
import "../theme" as T
C.PageFrame {
    id: page
    readonly property var release: state.values
    readonly property var current: vm.section(0)
    readonly property string phase: release.state || "IDLE"
    readonly property bool canInstall: current.values.installReady === true
    C.Panel {
        Layout.fillWidth: true
        implicitHeight: 118
        RowLayout {
            anchors.fill: parent; anchors.margins: 18; spacing: 20
            C.FieldValue { label: "当前运行版本"; value: current.values.runningVersion || ""; large: true; Layout.fillWidth: true; Layout.preferredWidth: 1 }
            C.AppIcon { name: "updates"; size: 22 }
            C.FieldValue { label: "目标版本"; value: page.release.latestVersion || ""; large: true; Layout.fillWidth: true; Layout.preferredWidth: 1 }
            C.AppBadge { text: page.release.signature || "签名待验证"; tone: page.release.signature ? T.Theme.success : T.Theme.muted }
        }
    }
    GridLayout {
        Layout.fillWidth: true
        columns: width >= 760 ? 2 : 1
        columnSpacing: 16; rowSpacing: 16
        C.Panel {
            Layout.fillWidth: true; Layout.alignment: Qt.AlignTop; Layout.preferredWidth: 1
            implicitHeight: metrics.implicitHeight + 36
            ColumnLayout {
                id: metrics
                anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top; anchors.margins: 18
                spacing: 15
                RowLayout {
                    C.SectionHeading { text: "更新传输" }
                    Item { Layout.fillWidth: true }
                    Text { text: page.vm.progress + "%"; font.family: T.Theme.mono; font.pixelSize: 21; color: T.Theme.ink }
                }
                C.UpdateProgress { Layout.fillWidth: true; value: page.vm.progress }
                GridLayout {
                    Layout.fillWidth: true; columns: 2; rowSpacing: 13
                    C.FieldValue { Layout.fillWidth: true; label: "已下载"; value: page.release.received !== undefined ? page.release.received + " B" : "" }
                    C.FieldValue { Layout.fillWidth: true; label: "总大小"; value: page.release.total ? page.release.total + " B" : "" }
                    C.FieldValue { Layout.fillWidth: true; label: "速度"; value: page.phase === "DOWNLOADING" && page.release.speed !== undefined ? Math.round(page.release.speed / 1024) + " KiB/s" : "" }
                    C.FieldValue { Layout.fillWidth: true; label: "剩余时间"; value: page.phase === "DOWNLOADING" && page.release.eta !== undefined ? Math.ceil(page.release.eta) + " s" : "" }
                }
                C.AppButton {
                    primary: true
                    text: page.phase === "DOWNLOADING" ? "暂停下载"
                        : page.phase === "VERIFIED" ? "安装已验证版本"
                        : page.phase === "RECOVERY_REQUIRED" ? "检查恢复状态"
                        : page.phase === "UPDATE_AVAILABLE" || page.release.latestVersion && page.phase === "FAILED" ? "下载更新" : "检查更新"
                    enabled: page.phase === "DOWNLOADING" || (!page.vm.busy && (page.phase !== "VERIFIED" || page.canInstall))
                    onClicked: {
                        if (page.phase === "DOWNLOADING") page.vm.cancel()
                        else if (page.phase === "VERIFIED") page.vm.run("install_update")
                        else if (page.phase === "RECOVERY_REQUIRED") page.vm.run("recover")
                        else if (page.phase === "UPDATE_AVAILABLE" || page.release.latestVersion && page.phase === "FAILED") page.vm.run("download")
                        else page.vm.run("check_updates")
                    }
                }
                C.BodyText { visible: page.phase === "VERIFIED" && !page.canInstall; color: T.Theme.caution; text: "等待受管浏览器与业务准入验证。"; Layout.fillWidth: true }
                C.SectionHeading { text: "发布说明" }
                C.BodyText { text: page.release.notes || page.release.releaseNotes || "检查更新后显示发布说明。"; Layout.fillWidth: true }
            }
        }
        C.Panel {
            Layout.fillWidth: true; Layout.alignment: Qt.AlignTop; Layout.preferredWidth: 1
            implicitHeight: stages.implicitHeight + 36
            ColumnLayout {
                id: stages
                anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top; anchors.margins: 18
                spacing: 12
                RowLayout {
                    C.SectionHeading { text: "事务时间线" }
                    Item { Layout.fillWidth: true }
                    C.AppBadge { text: page.phase }
                }
                C.UpdateTimeline { stages: page.vm.timeline; Layout.fillWidth: true }
            }
        }
    }
}
