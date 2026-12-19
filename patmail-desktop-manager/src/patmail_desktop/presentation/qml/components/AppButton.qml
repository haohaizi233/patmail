import QtQuick
import QtQuick.Controls
import "../theme" as T

Button {
    id: control
    property bool primary: false
    property bool destructive: false
    property bool subtle: false
    property bool loading: false
    implicitHeight: primary ? T.Theme.primaryControl : T.Theme.control
    leftPadding: primary ? 20 : 14
    rightPadding: primary ? 20 : 14
    hoverEnabled: true
    enabled: !loading
    font.family: T.Theme.sans
    font.pixelSize: 13
    font.weight: primary ? Font.DemiBold : Font.Normal
    Accessible.name: control.text

    contentItem: Row {
        spacing: 8
        anchors.centerIn: parent
        BusyIndicator {
            visible: control.loading
            running: control.loading
            implicitWidth: 14
            implicitHeight: 14
            anchors.verticalCenter: parent.verticalCenter
            palette.dark: control.primary ? T.Theme.accentText : T.Theme.accent
        }
        Text {
            text: control.text
            anchors.verticalCenter: parent.verticalCenter
            color: !control.enabled && !control.loading ? T.Theme.muted
                 : control.primary ? T.Theme.accentText
                 : control.destructive ? T.Theme.danger
                 : control.subtle ? T.Theme.inkSecondary
                 : T.Theme.ink
            font: control.font
            horizontalAlignment: Text.AlignHCenter
            verticalAlignment: Text.AlignVCenter
        }
    }

    background: Rectangle {
        radius: T.Theme.radius
        color: {
            if (!control.enabled && !control.loading)
                return control.subtle ? "transparent" : T.Theme.elevated
            if (control.primary)
                return control.down ? T.Theme.accentPressed : control.hovered ? T.Theme.accentHover : T.Theme.accent
            if (control.destructive)
                return control.down ? Qt.tint(T.Theme.dangerBg, Qt.alpha(T.Theme.danger, 0.14))
                     : control.hovered ? T.Theme.dangerBg : T.Theme.surface
            if (control.subtle)
                return control.down ? T.Theme.selection : control.hovered ? T.Theme.elevated : "transparent"
            return control.down ? T.Theme.elevated : control.hovered ? T.Theme.elevated : T.Theme.surface
        }
        border.color: {
            if (control.visualFocus) return T.Theme.accent
            if (control.primary) return "transparent"
            if (control.destructive && control.enabled) return Qt.alpha(T.Theme.danger, 0.45)
            if (control.subtle) return "transparent"
            return T.Theme.border
        }
        border.width: control.visualFocus ? 2 : 1
        Behavior on color { ColorAnimation { duration: T.Theme.hoverMs } }
    }
}
