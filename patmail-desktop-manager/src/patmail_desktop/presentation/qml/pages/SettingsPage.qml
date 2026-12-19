import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import "../components" as C
import "../theme" as T

C.PageFrame {
    id: page
    readonly property var prefs: state.values || ({})

    C.Panel {
        Layout.fillWidth: true
        implicitHeight: general.implicitHeight + 40
        ColumnLayout {
            id: general
            anchors.fill: parent
            anchors.margins: 20
            spacing: 12
            C.SectionHeading { text: "常规" }
            RowLayout {
                Layout.fillWidth: true
                C.BodyText { text: "外观主题"; Layout.fillWidth: true }
                C.AppSelect {
                    id: theme
                    model: ["跟随系统", "浅色", "深色"]
                    currentIndex: Math.max(0, ["system", "light", "dark"].indexOf(page.prefs.theme || "light"))
                }
            }
            C.AppSwitch { id: atStartup; text: "开机自动启动"; checked: page.prefs.autostart === true }
            C.AppSwitch { id: toTray; text: "关闭窗口时最小化到系统托盘"; checked: page.prefs.minimizeToTray !== false }
        }
    }

    C.Panel {
        Layout.fillWidth: true
        implicitHeight: policies.implicitHeight + 40
        ColumnLayout {
            id: policies
            anchors.fill: parent
            anchors.margins: 20
            spacing: 12
            C.SectionHeading { text: "更新策略" }
            C.AppSwitch { id: autoCheck; text: "自动检查新版本"; checked: page.prefs.autoCheck !== false }
            C.AppSwitch { id: autoDownload; text: "自动下载通过签名验证的更新"; checked: page.prefs.autoDownload === true }
            C.BodyText {
                text: "自动安装需要确认浏览器业务空闲后才会执行。"
                color: T.Theme.muted
                font.pixelSize: 12
                Layout.fillWidth: true
            }
            GridLayout {
                columns: 2
                Layout.fillWidth: true
                rowSpacing: 10
                columnSpacing: 16
                C.BodyText { text: "发布通道"; Layout.fillWidth: true }
                C.AppSelect { id: channel; model: ["stable", "beta"]; currentIndex: page.prefs.channel === "beta" ? 1 : 0 }
                C.BodyText { text: "检查间隔（分钟）"; Layout.fillWidth: true }
                C.AppSpin { id: minutes; from: 15; to: 1440; value: page.prefs.checkMinutes || 60 }
                C.BodyText { text: "保留备份数量"; Layout.fillWidth: true }
                C.AppSpin { id: retain; from: 3; to: 30; value: page.prefs.retain || 3 }
            }
        }
    }

    C.Panel {
        Layout.fillWidth: true
        implicitHeight: source.implicitHeight + 40
        ColumnLayout {
            id: source
            anchors.fill: parent
            anchors.margins: 20
            spacing: 12
            C.SectionHeading { text: "更新源（高级）" }
            GridLayout {
                columns: 2
                Layout.fillWidth: true
                rowSpacing: 10
                columnSpacing: 16
                C.BodyText { text: "仓库所有者" }
                C.AppTextField { id: owner; text: page.prefs.owner || "haohaizi233"; Layout.fillWidth: true }
                C.BodyText { text: "仓库名称" }
                C.AppTextField { id: repository; text: page.prefs.repository || "patmail"; Layout.fillWidth: true }
                C.BodyText { text: "镜像地址" }
                C.AppTextField { id: mirror; text: page.prefs.mirror || ""; placeholderText: "https://（可选）"; Layout.fillWidth: true }
            }
            RowLayout {
                Layout.fillWidth: true
                Item { Layout.fillWidth: true }
                C.AppButton {
                    text: "保存设置"
                    primary: true
                    enabled: /^[A-Za-z0-9._-]+$/.test(owner.text)
                          && /^[A-Za-z0-9._-]+$/.test(repository.text)
                          && (!mirror.text || mirror.text.startsWith("https://"))
                          && !page.state.busy
                    onClicked: page.vm.configure({
                        owner: owner.text,
                        repository: repository.text,
                        mirror: mirror.text,
                        theme: ["system", "light", "dark"][theme.currentIndex],
                        channel: channel.currentText,
                        checkMinutes: minutes.value,
                        retain: retain.value,
                        autoCheck: autoCheck.checked,
                        autoDownload: autoDownload.checked,
                        minimizeToTray: toTray.checked,
                        autostart: atStartup.checked
                    })
                }
            }
        }
    }
}
