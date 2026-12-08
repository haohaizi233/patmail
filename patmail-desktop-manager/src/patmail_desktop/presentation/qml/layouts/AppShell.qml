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
    property string fixtureLabel: ""
    readonly property bool pageReady: viewport.status === Loader.Ready
    readonly property var titles: ["工作台概览", "扩展管理", "更新中心", "版本历史", "服务监控", "安全审计", "运行日志", "系统设置"]
    readonly property var icons: ["overview", "extension", "updates", "versions", "services", "security", "logs", "settings"]
    readonly property var files: ["Overview", "Extensions", "Updates", "Versions", "Services", "Security", "Logs", "Settings"]
    readonly property var appState: vm.section(0)
    readonly property var preferences: vm.section(7)
    spacing: 0

    Rectangle {
        Layout.preferredWidth: shell.collapsed ? 64 : 220
        Layout.fillHeight: true
        color: T.Theme.sidebar
        Rectangle { anchors.right: parent.right; height: parent.height; width: 1; color: T.Theme.border }
        ColumnLayout {
            anchors.fill: parent
            anchors.margins: shell.collapsed ? 8 : 14
            spacing: 4
            RowLayout {
                Layout.fillWidth: true
                Layout.preferredHeight: 58
                Layout.bottomMargin: 10
                spacing: 11
                Rectangle {
                    Layout.preferredWidth: 38; Layout.preferredHeight: 38
                    Layout.alignment: Qt.AlignVCenter
                    radius: 10
                    color: T.Theme.selection
                    C.AppIcon { name: "mark"; size: 23; anchors.centerIn: parent }
                }
                ColumnLayout {
                    visible: !shell.collapsed
                    spacing: 2
                    C.SectionHeading { text: "Patmail"; font.family: T.Theme.latin; font.pixelSize: 20 }
                    C.BodyText { text: "桌面管理中心"; font.pixelSize: 10 }
                }
            }
            Repeater {
                model: 8
                delegate: ColumnLayout {
                    id: navigation
                    required property int index
                    Layout.fillWidth: true
                    spacing: 3
                    C.BodyText {
                        visible: !shell.collapsed && (navigation.index === 0 || navigation.index === 4)
                        text: navigation.index === 0 ? "工作空间" : "基础设施"
                        font.pixelSize: 11
                        Layout.leftMargin: 10
                        Layout.topMargin: navigation.index === 4 ? 14 : 2
                        Layout.bottomMargin: 3
                    }
                    ItemDelegate {
                        id: tab
                        Layout.fillWidth: true
                        implicitHeight: 42
                        hoverEnabled: true
                        highlighted: shell.page === navigation.index
                        Accessible.name: shell.titles[navigation.index]
                        ToolTip.visible: shell.collapsed && hovered
                        ToolTip.text: Accessible.name
                        onClicked: shell.navigate(navigation.index)
                        background: Rectangle {
                            radius: 7
                            color: tab.highlighted ? T.Theme.selection : tab.hovered ? T.Theme.elevated : "transparent"
                            border.width: tab.visualFocus ? 1 : 0
                            border.color: T.Theme.accent
                        }
                        contentItem: RowLayout {
                            spacing: shell.collapsed ? 0 : 11
                            C.AppIcon { name: shell.icons[navigation.index]; size: 18 }
                            C.BodyText {
                                visible: !shell.collapsed
                                text: shell.titles[navigation.index]
                                color: tab.highlighted ? T.Theme.accent : T.Theme.ink
                                Layout.fillWidth: true
                            }
                        }
                    }
                }
            }
            Item { Layout.fillHeight: true }
            Rectangle { color: T.Theme.border; implicitHeight: 1; Layout.fillWidth: true }
            C.AppButton {
                text: shell.collapsed ? "展开" : "折叠导航"
                Layout.fillWidth: true
                Layout.topMargin: 8
                onClicked: shell.collapsed = !shell.collapsed
            }
        }
    }

    ColumnLayout {
        Layout.fillWidth: true
        Layout.fillHeight: true
        spacing: 0
        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 92
            color: T.Theme.canvas
            RowLayout {
                anchors.fill: parent
                anchors.leftMargin: 24
                anchors.rightMargin: 24
                spacing: 16
                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 6
                    C.BodyText { text: shell.page < 4 ? "工作空间" : "基础设施"; font.pixelSize: 11 }
                    C.SectionHeading { text: shell.titles[shell.page]; font.pixelSize: 25 }
                }
                C.AppBadge {
                    Layout.fillWidth: false
                    text: shell.fixtureLabel || (shell.preferences.values.channel || "stable").toUpperCase()
                    tone: T.Theme.accent
                }
                C.AppButton {
                    Layout.fillWidth: false
                    text: shell.page === 0 ? "检查更新" : "刷新"
                    primary: shell.page === 0
                    onClicked: shell.page === 0 ? shell.vm.run("check_updates") : shell.vm.refreshPage(shell.page)
                }
            }
            Rectangle { anchors.bottom: parent.bottom; width: parent.width; height: 1; color: T.Theme.border }
        }
        Loader {
            id: viewport
            Layout.fillHeight: true
            Layout.fillWidth: true
        }
        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 38
            color: T.Theme.sidebar
            Rectangle { width: parent.width; height: 1; color: T.Theme.border }
            RowLayout {
                anchors.fill: parent
                anchors.leftMargin: 16
                anchors.rightMargin: 16
                C.BodyText { text: "Patmail Desktop  " + (shell.appState.values.desktopVersion || "—"); font.family: T.Theme.mono; font.pixelSize: 11 }
                C.BodyText { text: shell.appState.values.browser || "IPC 待检测"; font.pixelSize: 11; elide: Text.ElideRight; wrapMode: Text.NoWrap; Layout.fillWidth: true }
                C.BodyText { text: shell.vm.message; font.pixelSize: 11; elide: Text.ElideRight; wrapMode: Text.NoWrap; Layout.maximumWidth: 310 }
            }
        }
    }

    function loadPage() {
        viewport.setSource(Qt.resolvedUrl("../pages/" + files[page] + "Page.qml"), {vm: vm, state: vm.section(page)})
        if (page !== 0) vm.refreshPage(page)
    }
    Component.onCompleted: loadPage()
    onPageChanged: if (viewport) loadPage()
}
