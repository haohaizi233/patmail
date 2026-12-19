import QtQuick
import QtQuick.Layouts
import "../theme" as T

Rectangle {
    id: banner
    property string tone: "info" // "info" | "success" | "caution" | "danger"
    property string title: ""
    property string detail: ""
    property string hint: ""
    readonly property color toneColor: tone === "success" ? T.Theme.success
        : tone === "danger" ? T.Theme.danger
        : tone === "caution" ? T.Theme.caution
        : T.Theme.accent
    readonly property color toneBg: tone === "success" ? T.Theme.successBg
        : tone === "danger" ? T.Theme.dangerBg
        : tone === "caution" ? T.Theme.cautionBg
        : T.Theme.infoBg

    radius: T.Theme.radius
    color: toneBg
    border.color: Qt.alpha(toneColor, 0.30)
    border.width: 1
    implicitHeight: content.implicitHeight + 24

    RowLayout {
        id: content
        anchors.fill: parent
        anchors.margins: 12
        spacing: 12

        Rectangle {
            Layout.preferredWidth: 3
            Layout.fillHeight: true
            Layout.minimumHeight: 20
            radius: 2
            color: banner.toneColor
        }
        ColumnLayout {
            Layout.fillWidth: true
            spacing: 4
            BodyText {
                visible: banner.title.length > 0
                text: banner.title
                color: banner.toneColor
                font.pixelSize: 13
                font.weight: Font.DemiBold
                Layout.fillWidth: true
            }
            BodyText {
                visible: banner.detail.length > 0
                text: banner.detail
                color: T.Theme.ink
                font.pixelSize: 12
                Layout.fillWidth: true
            }
            BodyText {
                visible: banner.hint.length > 0
                text: "建议：" + banner.hint
                color: T.Theme.inkSecondary
                font.pixelSize: 12
                Layout.fillWidth: true
            }
        }
    }
}
