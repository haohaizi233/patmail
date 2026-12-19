"""Central registry of Chrome UI Automation selectors.

Every localized control name used anywhere in the automator lives here — no
scattered zh/en string literals in business functions. Matching is done by
control type plus any accepted name (zh-CN and en), never by screen position.
"""

from __future__ import annotations

from dataclasses import dataclass

from patmail_desktop.infrastructure.browser_automation.capabilities import ElementInfo


@dataclass(frozen=True)
class ControlSpec:
    role: str
    names: tuple[str, ...]
    control_types: tuple[str, ...]
    automation_ids: tuple[str, ...] = ()
    match_exact: bool = False

    def matches(self, element: ElementInfo) -> bool:
        if self.control_types and element.control_type not in self.control_types:
            return False
        if self.automation_ids and element.automation_id in self.automation_ids:
            return True
        name = element.name.strip()
        if not name:
            return False
        for candidate in self.names:
            if self.match_exact:
                if name == candidate:
                    return True
            elif candidate.casefold() in name.casefold():
                return True
        return False


# chrome://extensions 页（WebUI，实测 Chrome 156 控件命名）
DEVELOPER_MODE = ControlSpec(
    "developer_mode",
    ("开发者模式", "Developer mode"),
    ("CheckBox", "ToggleButton", "Button", "Switch"),
    automation_ids=("devMode",),
)
LOAD_UNPACKED = ControlSpec(
    "load_unpacked",
    ("加载未打包的扩展程序", "加载已解压的扩展程序", "Load unpacked"),
    ("Button", "MenuItem"),
    automation_ids=("loadUnpacked",),
)
REMOVE_BUTTON = ControlSpec(
    "remove",
    ("移除", "删除", "Remove"),
    ("Button",),
    automation_ids=("removeButton", "remove-extension"),
)
ENABLE_TOGGLE = ControlSpec(
    "enable_toggle",
    ("启用", "Enabled", "开启"),
    ("CheckBox", "ToggleButton", "Switch", "Button"),
    automation_ids=("enableToggle",),
)
DETAILS_BUTTON = ControlSpec(
    "details",
    ("详情", "Details"),
    ("Button",),
)
ERRORS_BUTTON = ControlSpec(
    "errors",
    ("错误", "Errors"),
    ("Button",),
)

# 浏览器框架（工具栏、地址栏）
OMNIBOX = ControlSpec(
    "omnibox",
    ("地址和搜索栏", "Address and search bar", "地址栏", "Address bar"),
    ("Edit", "ComboBox"),
    automation_ids=("view_1012",),
)
EXTENSIONS_TOOLBAR = ControlSpec(
    "extensions_toolbar",
    ("扩展程序", "Extensions"),
    ("Button", "MenuItem"),
)
PIN_TOGGLE = ControlSpec(
    "pin_toggle",
    ("固定", "Pin", "取消固定", "Unpin"),
    ("Button", "ToggleButton", "MenuItem"),
)
EXTENSION_MENU_ITEM = ControlSpec(
    "extension_menu_item",
    ("PatMail", "Patmail"),
    ("Button", "MenuItem", "ListItem", "Text"),
)

# “选择文件夹”公共对话框
FOLDER_EDIT = ControlSpec(
    "folder_edit",
    ("文件夹", "Folder"),
    ("Edit", "ComboBox"),
)
FOLDER_CONFIRM = ControlSpec(
    "folder_confirm",
    ("选择文件夹", "Select Folder", "打开", "Open"),
    ("Button",),
)
CANCEL_BUTTON = ControlSpec(
    "cancel",
    ("取消", "Cancel"),
    ("Button",),
)

# 扩展卡片结构锚点：chrome://extensions 页每张卡片在无障碍树里是 viewManager 下的
# 扁平兄弟，卡片边界只能靠同父有序的名字节点切段定位（实测 Chrome 156）。
EXTENSION_NAME_TEXT = ControlSpec(
    "extension_name_text",
    (),
    ("Text", "Heading"),
    automation_ids=("name", "extensionName", "extension-name"),
)


def collect(spec: ControlSpec, elements: list[ElementInfo]) -> list[ElementInfo]:
    """All matches, shallowest first — the visible control precedes decorations."""
    matched = [element for element in elements if spec.matches(element)]
    return sorted(matched, key=lambda item: item.depth)


def first(spec: ControlSpec, elements: list[ElementInfo]) -> ElementInfo | None:
    matched = collect(spec, elements)
    return matched[0] if matched else None


ALL_SPECS: dict[str, ControlSpec] = {
    spec.role: spec
    for spec in (
        DEVELOPER_MODE,
        LOAD_UNPACKED,
        REMOVE_BUTTON,
        ENABLE_TOGGLE,
        DETAILS_BUTTON,
        ERRORS_BUTTON,
        OMNIBOX,
        EXTENSIONS_TOOLBAR,
        PIN_TOGGLE,
        EXTENSION_MENU_ITEM,
        FOLDER_EDIT,
        FOLDER_CONFIRM,
        CANCEL_BUTTON,
        EXTENSION_NAME_TEXT,
    )
}
