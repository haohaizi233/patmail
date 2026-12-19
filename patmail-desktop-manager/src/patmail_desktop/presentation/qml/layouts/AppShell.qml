import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import "../theme" as T
import "../components" as C

RowLayout {
    id: shell
    required property var vm
    required property int page
    signal navigate(int index)
    property bool collapsed: false
    property bool diagnosticsExpanded: page >= 3 && page <= 6
    property string fixtureLabel: ""
    readonly property bool pageReady: viewport.status === Loader.Ready
    readonly property var lc: vm.lifecycle
    readonly property var titles: ["概览", "扩展管理", "版本更新", "版本历史", "服务监控", "安全审计", "运行日志", "设置"]
    readonly property var icons: ["overview", "extension", "updates", "versions", "services", "security", "logs", "settings"]
    readonly property var files: ["Overview", "Extensions", "Updates", "Versions", "Services", "Security", "Logs", "Settings"]
    readonly property var primaryPages: [0, 1, 2, 7]
    readonly property var diagPages: [3, 4, 5, 6]
    readonly property var appState: vm.section(0)
    readonly property var preferences: vm.section(7)
    spacing: 0

    onPageChanged: {
        if (page >= 3 && page <= 6) diagnosticsExpanded = true
        if (viewport) loadPage()
    }

    // --------------------------------------------------------- 侧边导航栏
    Rectangle {
        Layout.preferredWidth: shell.collapsed ? 64 : 212
        Layout.fillHeight: true
        color: T.Theme.sidebar

        Rectangle {
            anchors.right: parent.right
            height: parent.height
            width: 1
            color: T.Theme.border
        }

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: shell.collapsed ? 8 : 12
            spacing: 4

            // Brand header
            RowLayout {
                Layout.fillWidth: true
                Layout.preferredHeight: 52
                Layout.bottomMargin: 8
                Layout.leftMargin: shell.collapsed ? 4 : 6
                spacing: 10
                Rectangle {
                    Layout.preferredWidth: 34
                    Layout.preferredHeight: 34
                    Layout.alignment: Qt.AlignVCenter
                    radius: 9
                    color: T.Theme.selection
                    C.AppIcon { name: "mark"; size: 20; anchors.centerIn: parent }
                }
                ColumnLayout {
                    visible: !shell.collapsed
                    spacing: 1
                    Text {
                        text: "Patmail"
                        color: T.Theme.ink
                        font.family: T.Theme.latin
                        font.pixelSize: 16
                        font.weight: Font.DemiBold
                    }
                    Text {
                        text: "桌面管理中心"
                        color: T.Theme.muted
                        font.family: T.Theme.sans
                        font.pixelSize: 10
                    }
                }
            }

            // Primary 4 navigation items
            Repeater {
                model: shell.primaryPages
                delegate: ItemDelegate {
                    id: tab
                    required property int modelData
                    Layout.fillWidth: true
                    implicitHeight: 38
                    hoverEnabled: true
                    highlighted: shell.page === tab.modelData
                    Accessible.name: shell.titles[tab.modelData]
                    ToolTip.visible: shell.collapsed && hovered
                    ToolTip.text: Accessible.name
                    onClicked: shell.navigate(tab.modelData)
                    background: Rectangle {
                        radius: T.Theme.radius
                        color: tab.highlighted ? T.Theme.selection
                             : tab.hovered ? T.Theme.elevated
                             : "transparent"
                        border.width: tab.visualFocus ? 1 : 0
                        border.color: T.Theme.accent
                    }
                    contentItem: RowLayout {
                        spacing: shell.collapsed ? 0 : 10
                        C.AppIcon {
                            name: shell.icons[tab.modelData]
                            size: 16
                            Layout.alignment: Qt.AlignVCenter
                        }
                        Text {
                            visible: !shell.collapsed
                            text: shell.titles[tab.modelData]
                            color: tab.highlighted ? T.Theme.accent : T.Theme.ink
                            font.family: T.Theme.sans
                            font.pixelSize: 13
                            font.weight: tab.highlighted ? Font.DemiBold : Font.Normal
                            Layout.fillWidth: true
                        }
                    }
                }
            }

            Item { Layout.fillHeight: true }

            // Collapsible Advanced Diagnostics group
            Rectangle {
                Layout.fillWidth: true
                height: 1
                color: T.Theme.border
                Layout.bottomMargin: 4
            }

            ItemDelegate {
                id: diagToggle
                visible: !shell.collapsed
                Layout.fillWidth: true
                implicitHeight: 32
                hoverEnabled: true
                onClicked: shell.diagnosticsExpanded = !shell.diagnosticsExpanded
                background: Rectangle {
                    radius: T.Theme.radius
                    color: diagToggle.hovered ? T.Theme.elevated : "transparent"
                }
                contentItem: RowLayout {
                    spacing: 6
                    Text {
                        text: "高级诊断"
                        color: T.Theme.muted
                        font.family: T.Theme.sans
                        font.pixelSize: 11
                        font.weight: Font.Medium
                        Layout.fillWidth: true
                    }
                    Text {
                        text: shell.diagnosticsExpanded ? "▾" : "▸"
                        color: T.Theme.muted
                        font.pixelSize: 11
                    }
                }
            }

            Repeater {
                model: (shell.diagnosticsExpanded || shell.collapsed) ? shell.diagPages : []
                delegate: ItemDelegate {
                    id: diagTab
                    required property int modelData
                    Layout.fillWidth: true
                    implicitHeight: 32
                    hoverEnabled: true
                    highlighted: shell.page === diagTab.modelData
                    Accessible.name: shell.titles[diagTab.modelData]
                    ToolTip.visible: shell.collapsed && hovered
                    ToolTip.text: Accessible.name
                    onClicked: shell.navigate(diagTab.modelData)
                    background: Rectangle {
                        radius: T.Theme.radius
                        color: diagTab.highlighted ? T.Theme.selection
                             : diagTab.hovered ? T.Theme.elevated
                             : "transparent"
                        border.width: diagTab.visualFocus ? 1 : 0
                        border.color: T.Theme.accent
                    }
                    contentItem: RowLayout {
                        spacing: shell.collapsed ? 0 : 10
                        C.AppIcon {
                            name: shell.icons[diagTab.modelData]
                            size: 14
                            opacity: diagTab.highlighted ? 1.0 : 0.78
                            Layout.alignment: Qt.AlignVCenter
                        }
                        Text {
                            visible: !shell.collapsed
                            text: shell.titles[diagTab.modelData]
                            color: diagTab.highlighted ? T.Theme.accent : T.Theme.inkSecondary
                            font.family: T.Theme.sans
                            font.pixelSize: 12
                            Layout.fillWidth: true
                        }
                    }
                }
            }

            C.AppButton {
                subtle: true
                text: shell.collapsed ? "»" : "收起侧栏"
                Layout.fillWidth: true
                Layout.topMargin: 4
                implicitHeight: 30
                font.pixelSize: 11
                onClicked: shell.collapsed = !shell.collapsed
            }
        }
    }

    // --------------------------------------------------------- 主内容区
    ColumnLayout {
        Layout.fillWidth: true
        Layout.fillHeight: true
        spacing: 0

        // Compact header bar
        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 64
            color: T.Theme.canvas

            RowLayout {
                anchors.fill: parent
                anchors.leftMargin: 24
                anchors.rightMargin: 24
                spacing: 12

                Text {
                    text: shell.titles[shell.page]
                    color: T.Theme.ink
                    font.family: T.Theme.sans
                    font.pixelSize: 19
                    font.weight: Font.DemiBold
                    Layout.fillWidth: true
                }
                C.AppBadge {
                    visible: shell.fixtureLabel.length > 0
                    Layout.fillWidth: false
                    text: shell.fixtureLabel
                    tone: T.Theme.accent
                }
                C.AppButton {
                    subtle: true
                    text: "刷新"
                    enabled: !shell.lc.hasActiveTask
                    onClicked: shell.vm.refreshPage(shell.page)
                }
            }
            Rectangle {
                anchors.bottom: parent.bottom
                width: parent.width
                height: 1
                color: T.Theme.border
            }
        }

        // Global running-task indicator bar (persists across page switches!)
        Rectangle {
            id: taskBar
            visible: shell.lc.hasActiveTask
            Layout.fillWidth: true
            Layout.preferredHeight: 40
            color: T.Theme.infoBg

            RowLayout {
                anchors.fill: parent
                anchors.leftMargin: 24
                anchors.rightMargin: 24
                spacing: 12
                C.StatusIndicator {
                    status: "checking"
                    label: shell.lc.currentOperationLabel
                }
                C.UpdateProgress {
                    Layout.preferredWidth: 160
                    indeterminate: shell.lc.operationIndeterminate
                    value: Math.max(0, shell.lc.operationProgress)
                }
                Item { Layout.fillWidth: true }
                C.AppButton {
                    subtle: true
                    text: "查看进度"
                    implicitHeight: 26
                    font.pixelSize: 12
                    onClicked: {
                        const op = shell.lc.currentOperation
                        if (op === "download" || op === "check_updates" || op === "install_update" || op === "rollback" || op === "recover")
                            shell.navigate(2)
                        else if (op === "enable_extension" || op === "pin_extension" || op === "uninstall_extension")
                            shell.navigate(1)
                        else
                            shell.navigate(0)
                    }
                }
            }
            Rectangle {
                anchors.bottom: parent.bottom
                width: parent.width
                height: 1
                color: Qt.alpha(T.Theme.accent, 0.25)
            }
        }

        Loader {
            id: viewport
            Layout.fillHeight: true
            Layout.fillWidth: true
        }

        // Quiet bottom status strip
        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 30
            color: T.Theme.sidebar
            Rectangle { width: parent.width; height: 1; color: T.Theme.border }
            RowLayout {
                anchors.fill: parent
                anchors.leftMargin: 16
                anchors.rightMargin: 16
                spacing: 12
                C.StatusIndicator {
                    status: shell.lc.healthStatus
                    label: shell.lc.overallSummary
                }
                Item { Layout.fillWidth: true }
                Text {
                    text: shell.vm.message
                    color: T.Theme.muted
                    font.family: T.Theme.sans
                    font.pixelSize: 11
                    elide: Text.ElideRight
                    Layout.maximumWidth: 320
                }
                Text {
                    text: shell.lc.desktopVersion ? "v" + shell.lc.desktopVersion : ""
                    color: T.Theme.muted
                    font.family: T.Theme.mono
                    font.pixelSize: 10
                }
            }
        }
    }

    function loadPage() {
        viewport.setSource(Qt.resolvedUrl("../pages/" + files[page] + "Page.qml"), {vm: vm, state: vm.section(page)})
        if (page !== 0) vm.refreshPage(page)
    }
    Component.onCompleted: loadPage()
}
