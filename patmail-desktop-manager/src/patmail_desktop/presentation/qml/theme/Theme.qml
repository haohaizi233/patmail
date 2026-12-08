pragma Singleton
import QtQuick
QtObject {
    property bool dark: true
    property bool reducedMotion: false
    readonly property color canvas: dark ? "#11151C" : "#F5F7FA"
    readonly property color sidebar: dark ? "#151922" : "#EBEFF5"
    readonly property color surface: dark ? "#1B202A" : "#FFFFFF"
    readonly property color elevated: dark ? "#222936" : "#F1F4F9"
    readonly property color border: dark ? "#2D3644" : "#D8E0EB"
    readonly property color ink: dark ? "#F0F3F9" : "#202735"
    readonly property color muted: dark ? "#A0ABBD" : "#516078"
    readonly property color accent: dark ? "#98A8FF" : "#4C64D9"
    readonly property color selection: dark ? "#282E45" : "#E1E7FF"
    readonly property color success: dark ? "#4EC9A0" : "#117450"
    readonly property color caution: dark ? "#E8B35F" : "#865712"
    readonly property color danger: dark ? "#F8939A" : "#AD3544"
    readonly property color onAccent: dark ? "#141D39" : "#FFFFFF"
    readonly property string sans: "Microsoft YaHei UI"
    readonly property string latin: "Segoe UI Variable"
    readonly property string mono: "Consolas"
    readonly property int unit: 4
    readonly property int control: 36
    readonly property int radius: 8
    readonly property int gap: 16
    readonly property int hoverMs: reducedMotion ? 0 : 110
}
