import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import "../theme" as T

Dialog {
    id: dialog
    property string heading: ""
    property string body: ""
    property string confirmText: "确认"
    property string cancelText: "取消"
    property bool destructive: false
    signal confirmed()

    parent: Overlay.overlay
    anchors.centerIn: parent
    modal: true
    focus: true
    closePolicy: Popup.CloseOnEscape
    width: Math.min(440, parent ? parent.width - 40 : 440)
    padding: 0
    header: Item {}

    Overlay.modal: Rectangle {
        color: T.Theme.dark ? "#99090B10" : "#551A202C"
    }

    background: Rectangle {
        radius: T.Theme.radiusLg
        color: T.Theme.surface
        border.color: T.Theme.border
        border.width: 1
    }

    contentItem: ColumnLayout {
        spacing: 0
        ColumnLayout {
            Layout.fillWidth: true
            Layout.margins: 22
            spacing: 10
            SectionHeading {
                text: dialog.heading || dialog.title
                font.pixelSize: 16
                Layout.fillWidth: true
            }
            BodyText {
                text: dialog.body
                color: T.Theme.inkSecondary
                font.pixelSize: 13
                Layout.fillWidth: true
            }
        }
        Rectangle {
            Layout.fillWidth: true
            height: 1
            color: T.Theme.divider
        }
        RowLayout {
            Layout.fillWidth: true
            Layout.margins: 14
            spacing: 8
            Item { Layout.fillWidth: true }
            AppButton {
                text: dialog.cancelText
                onClicked: dialog.close()
            }
            AppButton {
                primary: !dialog.destructive
                destructive: dialog.destructive
                text: dialog.confirmText
                onClicked: {
                    dialog.close()
                    dialog.confirmed()
                }
            }
        }
    }
}
