import QtQuick
import QtQuick.Layouts
import "../theme" as T

Rectangle {
    id: card
    property string status: "unknown" // "unknown" | "checking" | "ok" | "warning" | "error" | "not_installed"
    property string title: ""
    property string subtitle: ""
    property string primaryText: ""
    property bool primaryEnabled: true
    property bool primaryLoading: false
    property string secondaryText: ""
    property bool secondaryEnabled: true
    signal primaryClicked()
    signal secondaryClicked()

    readonly property color toneColor: status === "ok" ? T.Theme.success
        : status === "warning" ? T.Theme.caution
        : status === "error" ? T.Theme.danger
        : status === "checking" ? T.Theme.accent
        : T.Theme.muted
    readonly property color toneBg: status === "ok" ? T.Theme.successBg
        : status === "warning" ? T.Theme.cautionBg
        : status === "error" ? T.Theme.dangerBg
        : status === "checking" ? T.Theme.infoBg
        : T.Theme.elevated

    radius: T.Theme.radiusLg
    color: T.Theme.surface
    border.color: T.Theme.border
    border.width: 1
    implicitHeight: inner.implicitHeight + 48

    RowLayout {
        id: inner
        anchors.fill: parent
        anchors.margins: 24
        spacing: 20

        Rectangle {
            Layout.preferredWidth: 52
            Layout.preferredHeight: 52
            Layout.alignment: Qt.AlignVCenter
            radius: 14
            color: card.toneBg
            AppIcon {
                name: "mark"
                size: 28
                anchors.centerIn: parent
            }
        }
        ColumnLayout {
            Layout.fillWidth: true
            spacing: 4
            RowLayout {
                spacing: 10
                Text {
                    text: card.title
                    color: T.Theme.ink
                    font.family: T.Theme.sans
                    font.pixelSize: 20
                    font.weight: Font.DemiBold
                }
                StatusIndicator {
                    status: card.status
                }
            }
            BodyText {
                visible: card.subtitle.length > 0
                text: card.subtitle
                color: T.Theme.muted
                font.pixelSize: 13
                Layout.fillWidth: true
            }
        }
        RowLayout {
            spacing: 10
            Layout.alignment: Qt.AlignVCenter
            AppButton {
                visible: card.secondaryText.length > 0
                text: card.secondaryText
                enabled: card.secondaryEnabled
                onClicked: card.secondaryClicked()
            }
            AppButton {
                visible: card.primaryText.length > 0
                primary: true
                text: card.primaryText
                enabled: card.primaryEnabled
                loading: card.primaryLoading
                onClicked: card.primaryClicked()
            }
        }
    }
}
