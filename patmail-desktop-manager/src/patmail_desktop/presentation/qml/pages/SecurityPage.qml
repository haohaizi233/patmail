import QtQuick
import QtQuick.Layouts
import "../components" as C
import "../theme" as T
C.PageFrame {
    id: page
    readonly property var update: vm.section(2)
    readonly property var preferences: vm.section(7)
    C.Panel {
        Layout.fillWidth: true; implicitHeight: 173
        ColumnLayout {
            anchors.fill: parent; anchors.margins: 18; spacing: 12
            RowLayout {
                C.SectionHeading { text: "发布信任" }
                Item { Layout.fillWidth: true }
                C.AppBadge { text: page.update.values.signature || "等待签名验证"; tone: page.update.values.signature ? T.Theme.success : T.Theme.muted }
            }
            GridLayout {
                columns: 2; Layout.fillWidth: true
                C.FieldValue { label: "发布源"; value: page.preferences.values.mirror || ((page.preferences.values.owner || "haohaizi233") + "/" + (page.preferences.values.repository || "patmail")); Layout.fillWidth: true }
                C.FieldValue { label: "公钥 ID"; value: page.update.values.keyId || ""; Layout.fillWidth: true }
            }
            Item { Layout.fillHeight: true }
        }
    }
    C.Panel {
        Layout.fillWidth: true; implicitHeight: 133
        ColumnLayout {
            anchors.fill: parent; anchors.margins: 18
            C.SectionHeading { text: "安装安全" }
            RowLayout {
                Layout.fillWidth: true
                C.FieldValue { label: "包体 SHA-256"; value: page.update.values.sha256 || ""; Layout.fillWidth: true; Layout.preferredWidth: 300 }
                C.AppButton { text: "复制"; enabled: !!page.update.values.sha256; onClicked: page.vm.copy(page.update.values.sha256) }
            }
            Item { Layout.fillHeight: true }
        }
    }
}
