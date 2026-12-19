import QtQuick
import QtQuick.Controls
import "../theme" as T

ProgressBar {
    id: track
    from: 0
    to: 100
    implicitHeight: 6
    background: Rectangle {
        implicitHeight: 6
        radius: 3
        color: T.Theme.elevated
    }
    contentItem: Item {
        clip: true
        Rectangle {
            visible: !track.indeterminate
            width: track.visualPosition * parent.width
            height: parent.height
            radius: 3
            color: T.Theme.accent
            Behavior on width { NumberAnimation { duration: T.Theme.hoverMs } }
        }
        Rectangle {
            id: pulse
            visible: track.indeterminate
            width: Math.max(48, parent.width * 0.30)
            height: parent.height
            radius: 3
            color: T.Theme.accent
            x: -width
            SequentialAnimation on x {
                running: track.indeterminate && track.visible
                loops: Animation.Infinite
                NumberAnimation {
                    from: -pulse.width
                    to: track.width
                    duration: T.Theme.reducedMotion ? 1600 : 1200
                    easing.type: Easing.InOutCubic
                }
            }
        }
    }
}
