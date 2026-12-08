import QtQuick
import QtQuick.Layouts
import "../theme" as T
ColumnLayout {
    property string title: "还没有数据"
    property string detail: ""
    spacing: 8
    SectionHeading { text: parent.title; Layout.alignment: Qt.AlignHCenter }
    BodyText { text: parent.detail; Layout.fillWidth: true; horizontalAlignment: Text.AlignHCenter }
}
