import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import QtQuick.Dialogs

ApplicationWindow {
    id: window
    width: 1060
    height: 720
    minimumWidth: 850
    minimumHeight: 600
    visible: true
    title: "Patmail 桌面管理中心"
    property int page: 0
    property bool allowTray: false
    readonly property var data: vm ? vm.data : ({})
    readonly property var settings: data.settings || ({})
    readonly property bool dark: settings.theme === "dark" || (settings.theme !== "light" && Qt.styleHints.colorScheme === Qt.Dark)
    readonly property color canvas: dark ? "#101a2a" : "#f2f6fc"
    readonly property color surface: dark ? "#172337" : "#ffffff"
    readonly property color ink: dark ? "#e7efff" : "#132945"
    readonly property color muted: dark ? "#a8b8d2" : "#435d7d"
    readonly property var titles: ["工作台总览", "扩展管理", "更新中心", "版本历史", "本地服务", "安全中心", "运行日志", "系统设置"]
    color: canvas
    palette.window: canvas
    palette.base: surface
    palette.text: ink
    palette.windowText: ink
    palette.buttonText: ink
    palette.button: surface
    palette.highlight: "#267cf5"

    onClosing: function(event) {
        if (allowTray && settings.minimizeToTray !== false) {
            event.accepted = false
            hide()
        }
    }

    function navigate(index) {
        page = index
        const actions = ["status", "status", "", "history", "services", "security", "list_logs", "settings"]
        if (actions[index])
            vm.run(actions[index])
    }

    component Heading: Label {
        font.pixelSize: 30
        font.bold: true
        color: window.ink
    }
    component Detail: Label {
        Layout.fillWidth: true
        wrapMode: Text.Wrap
        textFormat: Text.PlainText
        color: window.muted
        font.pixelSize: 15
    }

    RowLayout {
        anchors.fill: parent
        spacing: 0
        Rectangle {
            Layout.fillHeight: true
            Layout.preferredWidth: 210
            color: "#132744"
            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 18
                spacing: 8
                Label { text: "Patmail"; font.pixelSize: 28; font.bold: true; color: "#ffffff"; Layout.bottomMargin: 18 }
                Repeater {
                    model: window.titles
                    delegate: ItemDelegate {
                        required property int index
                        required property string modelData
                        Layout.fillWidth: true
                        implicitHeight: 42
                        highlighted: window.page === index
                        contentItem: Label { text: modelData; color: "#edf4ff"; verticalAlignment: Text.AlignVCenter }
                        background: Rectangle { color: parent.highlighted ? "#225189" : parent.hovered ? "#1b385e" : "transparent"; radius: 8 }
                        onClicked: window.navigate(index)
                    }
                }
                Item { Layout.fillHeight: true }
            }
        }

        ColumnLayout {
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.margins: 30
            spacing: 16
            RowLayout {
                Layout.fillWidth: true
                Heading { text: window.titles[window.page] }
                Item { Layout.fillWidth: true }
                BusyIndicator { running: vm && vm.busy; visible: running; implicitWidth: 32; implicitHeight: 32 }
            }
            Detail { text: vm ? vm.message : "" }
            StackLayout {
                Layout.fillWidth: true
                Layout.fillHeight: true
                currentIndex: window.page

                ColumnLayout {
                    spacing: 14
                    Rectangle {
                        Layout.fillWidth: true
                        Layout.preferredHeight: 150
                        radius: 14
                        color: "#173d70"
                        ColumnLayout {
                            anchors.fill: parent
                            anchors.margins: 22
                            Label { text: "PatMail 扩展"; color: "#ffffff"; font.pixelSize: 22; font.bold: true }
                            Label { text: "当前版本  " + (window.data.version || "未绑定"); color: "#e8f3ff"; font.pixelSize: 16 }
                            Label { text: "最新可用  " + (window.data.latestVersion || "等待检查"); color: "#e8f3ff"; font.pixelSize: 16 }
                        }
                    }
                    Detail { text: "浏览器  " + (window.data.browser || "待检查") }
                    Detail { text: "自动检查  " + (window.settings.autoCheck === false ? "关闭" : "开启") }
                    Detail { text: "待恢复事务  " + (window.data.pending || []).length }
                    Button { text: "刷新状态"; onClicked: vm.run("status") }
                    Item { Layout.fillHeight: true }
                }

                ColumnLayout {
                    spacing: 12
                    Detail { text: "受管目录  " + (window.data.path || "读取中") }
                    Detail { text: "请将扩展解压到受管目录下，使用 Chrome 或 Edge 的扩展管理页加载，再输入扩展 ID。" }
                    RowLayout {
                        Layout.fillWidth: true
                        TextField { id: pathField; Layout.fillWidth: true; placeholderText: "已加载的 PatMail 扩展目录"; text: window.data.binding?.path || "" }
                        Button { text: "选择目录"; onClicked: folder.open() }
                    }
                    TextField { id: idField; Layout.fillWidth: true; placeholderText: "32 位扩展 ID"; text: window.data.binding?.extensionId || "" }
                    FolderDialog {
                        id: folder
                        onAccepted: {
                            const uri = selectedFolder.toString()
                            pathField.text = decodeURIComponent(uri.replace(/^file:\/\/\//, ""))
                        }
                    }
                    RowLayout {
                        Button { text: "绑定扩展"; onClicked: vm.bind(pathField.text, idField.text) }
                        Button { text: "刷新清单"; onClicked: vm.run("status") }
                    }
                    Detail { text: "Manifest 权限  " + (window.data.manifest?.permissions || []).join("、") }
                    Item { Layout.fillHeight: true }
                }

                ColumnLayout {
                    spacing: 12
                    Detail { text: "当前  " + (window.data.version || "未绑定") + "    远端  " + (window.data.latestVersion || "待检查") }
                    Detail { text: "事务阶段  " + (window.data.state || "IDLE") + "    " + (window.data.signature || "") }
                    ProgressBar { Layout.fillWidth: true; from: 0; to: 100; value: vm ? vm.progress : 0 }
                    Detail { text: Math.round((window.data.speed || 0) / 1024) + " KiB/s    剩余 " + Math.ceil(window.data.eta || 0) + " 秒" }
                    RowLayout {
                        Button { text: "检查更新"; onClicked: vm.run("check_updates") }
                        Button { text: "下载 / 续传"; onClicked: vm.run("download") }
                        Button { text: "暂停下载"; enabled: vm && vm.busy; onClicked: vm.cancel() }
                        Button { text: "立即安装"; onClicked: vm.run("install_update") }
                        Button { text: "恢复中断事务"; onClicked: vm.run("recover") }
                    }
                    ScrollView {
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        TextArea { readOnly: true; wrapMode: TextEdit.Wrap; text: window.data.releaseNotes || ""; textFormat: TextEdit.PlainText }
                    }
                }

                ColumnLayout {
                    Button { text: "刷新版本历史"; onClicked: vm.run("history") }
                    ListView {
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        model: window.data.history || []
                        clip: true
                        delegate: ItemDelegate {
                            required property var modelData
                            width: ListView.view.width
                            text: modelData.version + "   " + modelData.channel + "   " + modelData.installed_at
                                + (modelData.current ? "  当前" : modelData.backup ? "  可回滚" : "")
                            enabled: !!modelData.backup && !modelData.current
                            onClicked: { consent.record = modelData; consent.open() }
                        }
                    }
                    Dialog {
                        id: consent
                        property var record
                        title: "确认历史版本回滚"
                        modal: true
                        standardButtons: Dialog.Ok | Dialog.Cancel
                        Label { text: consent.record ? "切换至 " + consent.record.version : "" }
                        onAccepted: if (record) vm.rollback(record.id)
                    }
                }

                ColumnLayout {
                    Detail { text: "更新管理器  " + (window.data.status || "待检查") }
                    Detail { text: "浏览器桥接  " + (window.data.browser || "待检查") }
                    Detail { text: "PatMail 本地服务  " + (window.data.localService || "未接入") }
                    Button { text: "刷新服务状态"; onClicked: vm.run("services") }
                    Item { Layout.fillHeight: true }
                }

                ColumnLayout {
                    Detail { text: "签名  " + (window.data.signature || "等待验证") }
                    Detail { text: "公钥 ID  " + (window.data.keyId || "等待验证") }
                    Detail { text: "SHA-256  " + (window.data.sha256 || "等待验证") }
                    Detail { text: "发布源  " + (window.settings.mirror || "GitHub") + " / " + (window.settings.owner || "haohaizi233") + "/" + (window.settings.repository || "patmail") }
                    Button { text: "刷新状态"; onClicked: vm.run("security") }
                    Item { Layout.fillHeight: true }
                }

                ColumnLayout {
                    RowLayout {
                        TextField { id: search; Layout.fillWidth: true; placeholderText: "查找事务状态或详情" }
                        Button { text: "刷新日志"; onClicked: vm.run("list_logs") }
                    }
                    ListView {
                        Layout.fillWidth: true
                        Layout.fillHeight: true
                        clip: true
                        model: (window.data.logs || []).filter(e => JSON.stringify(e).toLowerCase().includes(search.text.toLowerCase()))
                        delegate: ItemDelegate {
                            required property var modelData
                            width: ListView.view.width
                            text: modelData.timestamp + "    " + modelData.message
                        }
                    }
                }

                ColumnLayout {
                    GridLayout {
                        Layout.fillWidth: true
                        columns: 2
                        Label { text: "GitHub Owner" }
                        TextField { id: owner; Layout.fillWidth: true; text: window.settings.owner || "haohaizi233" }
                        Label { text: "仓库" }
                        TextField { id: repository; Layout.fillWidth: true; text: window.settings.repository || "patmail" }
                        Label { text: "镜像地址" }
                        TextField { id: mirror; Layout.fillWidth: true; text: window.settings.mirror || ""; placeholderText: "https://" }
                        Label { text: "发布通道" }
                        ComboBox { id: channel; model: ["stable", "beta"]; currentIndex: window.settings.channel === "beta" ? 1 : 0 }
                        Label { text: "主题" }
                        ComboBox { id: theme; model: ["system", "light", "dark"]; currentIndex: Math.max(0, model.indexOf(window.settings.theme)) }
                        Label { text: "检查周期（分钟）" }
                        SpinBox { id: minutes; from: 15; to: 1440; value: window.settings.checkMinutes || 60 }
                        Label { text: "保留备份数" }
                        SpinBox { id: retain; from: 3; to: 30; value: window.settings.retain || 3 }
                    }
                    CheckBox { id: check; text: "自动检查"; checked: window.settings.autoCheck !== false }
                    CheckBox { id: tray; text: "关闭窗口时最小化到托盘"; checked: window.settings.minimizeToTray !== false }
                    CheckBox { id: autostart; text: "开机启动"; checked: window.settings.autostart === true }
                    Button {
                        text: "保存设置"
                        onClicked: vm.configure({owner: owner.text, repository: repository.text, mirror: mirror.text,
                            channel: channel.currentText, theme: theme.currentText, checkMinutes: minutes.value,
                            retain: retain.value, autoCheck: check.checked, minimizeToTray: tray.checked,
                            autostart: autostart.checked})
                    }
                    Item { Layout.fillHeight: true }
                }
            }
        }
    }
}

