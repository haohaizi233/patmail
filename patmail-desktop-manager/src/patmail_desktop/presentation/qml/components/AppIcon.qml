import QtQuick
import "../theme" as T
Image {
    property string name: ""
    property int size: 18
    width: size
    height: size
    sourceSize.width: size
    sourceSize.height: size
    source: name ? Qt.resolvedUrl("../icons/" + (T.Theme.dark ? "dark-" : "light-") + name + ".svg") : ""
    fillMode: Image.PreserveAspectFit
    smooth: true
}
