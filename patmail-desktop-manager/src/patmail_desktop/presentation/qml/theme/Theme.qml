pragma Singleton
import QtQuick

QtObject {
    property bool dark: false
    property bool reducedMotion: false

    // Surfaces (Windows enterprise neutral palette)
    readonly property color canvas: dark ? "#11141B" : "#F6F7F9"
    readonly property color sidebar: dark ? "#151922" : "#EFF1F5"
    readonly property color surface: dark ? "#1B202A" : "#FFFFFF"
    readonly property color elevated: dark ? "#222936" : "#F0F2F6"
    readonly property color border: dark ? "#2C3544" : "#DFE3EA"
    readonly property color divider: dark ? "#242C38" : "#E8ECF2"

    // Typography ink
    readonly property color ink: dark ? "#F0F3F9" : "#1A202C"
    readonly property color inkSecondary: dark ? "#C4CDD9" : "#3E4A5C"
    readonly property color muted: dark ? "#8F9BB0" : "#5E6B7E"

    // Accent & selection
    readonly property color accent: dark ? "#8FA6FF" : "#2F5FD0"
    readonly property color accentHover: dark ? "#A5B8FF" : "#254FB4"
    readonly property color accentPressed: dark ? "#7690F0" : "#1F4296"
    readonly property color accentText: dark ? "#0F172A" : "#FFFFFF"
    readonly property color selection: dark ? "#232D45" : "#EBF1FE"

    // Semantic tones
    readonly property color success: dark ? "#4EC9A0" : "#147A52"
    readonly property color successBg: dark ? "#162A24" : "#ECF8F2"
    readonly property color caution: dark ? "#E8B35F" : "#9A6208"
    readonly property color cautionBg: dark ? "#2B2418" : "#FDF5E6"
    readonly property color danger: dark ? "#F88B92" : "#B42D3C"
    readonly property color dangerBg: dark ? "#2C1A1D" : "#FDEEEF"
    readonly property color infoBg: dark ? "#1A2233" : "#EEF3FC"

    // Fonts
    readonly property string sans: "Microsoft YaHei UI"
    readonly property string latin: "Segoe UI Variable"
    readonly property string mono: "Consolas"

    // Spacing & metrics (4/8pt grid)
    readonly property int space1: 4
    readonly property int space2: 8
    readonly property int space3: 12
    readonly property int space4: 16
    readonly property int space5: 20
    readonly property int space6: 24
    readonly property int space8: 32
    readonly property int unit: 4
    readonly property int control: 36
    readonly property int primaryControl: 42
    readonly property int radius: 8
    readonly property int radiusLg: 12
    readonly property int gap: 16
    readonly property int hoverMs: reducedMotion ? 0 : 120
    readonly property int transitionMs: reducedMotion ? 0 : 160
}
