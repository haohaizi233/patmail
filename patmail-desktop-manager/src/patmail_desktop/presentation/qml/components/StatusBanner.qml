import QtQuick
import QtQuick.Layouts
import "../theme" as T
Rectangle {
    id: banner
    // Employee-facing outcome banner: tone colors the message family,
    // hint carries the classified next step (never raw diagnostics).
    property string tone: "info"
    property string title: ""
    property string detail: ""
    property string hint: ""
    readonly property color toneColor: tone === "success" ? T.Theme.success
        : tone === "danger" ? T.Theme.danger
        : tone === "caution" ? T.Theme.caution : T.Theme.accent
    radius: T.Theme.radius
    color: T.Theme.elevated
    border.color: Qt.tint(T.Theme.border, Qt.alpha(toneColor, 0.45))
    implicitHeight: content.implicitHeight + 24
    RowLayout {
        id: content
        anchors.fill: parent
        anchors.margins: 12
        spacing: 10
        Rectangle { Layout.preferredWidth: 4; Layout.fillHeight: true; radius: 2; color: banner.toneColor }
        ColumnLayout {
            Layout.fillWidth: true
            spacing: 5
            BodyText {
                visible: banner.title.length > 0
                text: banner.title
                color: banner.toneColor
                font.pixelSize: 14
                font.weight: Font.DemiBold
                Layout.fillWidth: true
            }
            BodyText {
                visible: banner.detail.length > 0
                text: banner.detail
                color: T.Theme.ink
                Layout.fillWidth: true
            }
            BodyText {
                visible: banner.hint.length > 0
                text: "下一步：" + banner.hint
                color: T.Theme.muted
                font.pixelSize: 12
                Layout.fillWidth: true
            }
        }
    }
}
