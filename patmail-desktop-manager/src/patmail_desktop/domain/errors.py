"""Unified error taxonomy for the extension lifecycle.

Every failure surfaced to an employee carries: internal code, employee-facing
prompt, technical diagnostics (log only), retryability, auto-repairability and
the next suggested step. Raw exceptions never reach the UI unfiltered.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum


class ErrorCode(StrEnum):
    BROWSER_NOT_FOUND = "BROWSER_NOT_FOUND"
    BROWSER_VERSION_UNSUPPORTED = "BROWSER_VERSION_UNSUPPORTED"
    PROFILE_NOT_FOUND = "PROFILE_NOT_FOUND"
    PROFILE_AMBIGUOUS = "PROFILE_AMBIGUOUS"
    BROWSER_POLICY_RESTRICTED = "BROWSER_POLICY_RESTRICTED"
    UI_AUTOMATION_UNAVAILABLE = "UI_AUTOMATION_UNAVAILABLE"
    UI_SELECTOR_NOT_FOUND = "UI_SELECTOR_NOT_FOUND"
    USER_CONFIRMATION_REQUIRED = "USER_CONFIRMATION_REQUIRED"
    USER_CANCELLED = "USER_CANCELLED"
    PACKAGE_DOWNLOAD_FAILED = "PACKAGE_DOWNLOAD_FAILED"
    PACKAGE_SIGNATURE_INVALID = "PACKAGE_SIGNATURE_INVALID"
    PACKAGE_INTEGRITY_INVALID = "PACKAGE_INTEGRITY_INVALID"
    EXTENSION_ID_MISMATCH = "EXTENSION_ID_MISMATCH"
    EXTENSION_INSTALL_FAILED = "EXTENSION_INSTALL_FAILED"
    EXTENSION_ENABLE_FAILED = "EXTENSION_ENABLE_FAILED"
    EXTENSION_PIN_FAILED = "EXTENSION_PIN_FAILED"
    NATIVE_HOST_REGISTER_FAILED = "NATIVE_HOST_REGISTER_FAILED"
    NATIVE_HANDSHAKE_TIMEOUT = "NATIVE_HANDSHAKE_TIMEOUT"
    HEALTH_CHECK_FAILED = "HEALTH_CHECK_FAILED"
    UPDATE_TRANSACTION_FAILED = "UPDATE_TRANSACTION_FAILED"
    ROLLBACK_FAILED = "ROLLBACK_FAILED"
    RECOVERY_REQUIRED = "RECOVERY_REQUIRED"
    BUSINESS_ADMISSION_UNAVAILABLE = "BUSINESS_ADMISSION_UNAVAILABLE"
    BUSINESS_WRITES_PENDING = "BUSINESS_WRITES_PENDING"
    INSTALL_STATE_INCONSISTENT = "INSTALL_STATE_INCONSISTENT"
    OPERATION_TIMEOUT = "OPERATION_TIMEOUT"
    INTERNAL_ERROR = "INTERNAL_ERROR"


@dataclass(frozen=True)
class ErrorInfo:
    code: ErrorCode
    user_message: str
    retryable: bool
    auto_fixable: bool
    next_step: str
    detail_template: str = ""
    extra: dict[str, str] = field(default_factory=dict)


_ERRORS: dict[ErrorCode, ErrorInfo] = {
    ErrorCode.BROWSER_NOT_FOUND: ErrorInfo(
        ErrorCode.BROWSER_NOT_FOUND,
        "没有找到 Chrome 浏览器。请先安装 Chrome 后重试。",
        False,
        False,
        "安装或修复 Google Chrome 后点击「重新检测」。",
    ),
    ErrorCode.BROWSER_VERSION_UNSUPPORTED: ErrorInfo(
        ErrorCode.BROWSER_VERSION_UNSUPPORTED,
        "Chrome 版本过旧，无法运行 Patmail。",
        False,
        False,
        "请把 Chrome 更新到最新版本后重试。",
    ),
    ErrorCode.PROFILE_NOT_FOUND: ErrorInfo(
        ErrorCode.PROFILE_NOT_FOUND,
        "没有找到可用的 Chrome 用户配置。",
        False,
        False,
        "请先打开一次 Chrome 并完成初始设置，然后重试。",
    ),
    ErrorCode.PROFILE_AMBIGUOUS: ErrorInfo(
        ErrorCode.PROFILE_AMBIGUOUS,
        "检测到多个 Chrome 用户配置，请选择要安装的目标。",
        True,
        False,
        "在下方列表中选择平时使用的用户配置。",
    ),
    ErrorCode.BROWSER_POLICY_RESTRICTED: ErrorInfo(
        ErrorCode.BROWSER_POLICY_RESTRICTED,
        "企业策略限制了扩展安装，本工具不会绕过该限制。",
        False,
        False,
        "请联系企业管理员开放扩展安装权限。",
    ),
    ErrorCode.UI_AUTOMATION_UNAVAILABLE: ErrorInfo(
        ErrorCode.UI_AUTOMATION_UNAVAILABLE,
        "暂时无法操作浏览器，请保持 Chrome 窗口打开后重试。",
        True,
        True,
        "关闭多余的 Chrome 窗口后点击「重试」，或使用手动引导完成安装。",
    ),
    ErrorCode.UI_SELECTOR_NOT_FOUND: ErrorInfo(
        ErrorCode.UI_SELECTOR_NOT_FOUND,
        "暂时无法定位浏览器中的操作入口。",
        True,
        True,
        "请保持扩展管理页面打开后重试，或使用手动引导完成安装。",
    ),
    ErrorCode.USER_CONFIRMATION_REQUIRED: ErrorInfo(
        ErrorCode.USER_CONFIRMATION_REQUIRED,
        "需要你在浏览器中完成一步确认。",
        True,
        False,
        "按页面提示在 Chrome 中确认后，点击「继续检测」。",
    ),
    ErrorCode.USER_CANCELLED: ErrorInfo(
        ErrorCode.USER_CANCELLED, "操作已取消，未做任何更改。", True, False, "需要时可重新开始安装。"
    ),
    ErrorCode.PACKAGE_DOWNLOAD_FAILED: ErrorInfo(
        ErrorCode.PACKAGE_DOWNLOAD_FAILED,
        "扩展文件下载失败。",
        True,
        True,
        "检查网络后点击「重试」。",
    ),
    ErrorCode.PACKAGE_SIGNATURE_INVALID: ErrorInfo(
        ErrorCode.PACKAGE_SIGNATURE_INVALID,
        "扩展包的发布签名无效，已阻止安装。",
        False,
        False,
        "请从公司指定的下载渠道重新获取安装包。",
    ),
    ErrorCode.PACKAGE_INTEGRITY_INVALID: ErrorInfo(
        ErrorCode.PACKAGE_INTEGRITY_INVALID,
        "扩展包文件不完整或已被修改，已阻止安装。",
        False,
        True,
        "重新下载扩展包后重试。",
    ),
    ErrorCode.EXTENSION_ID_MISMATCH: ErrorInfo(
        ErrorCode.EXTENSION_ID_MISMATCH,
        "检测到的扩展身份与预期不符，已阻止安装。",
        False,
        False,
        "请勿安装来源不明的扩展；联系技术支持确认扩展来源。",
    ),
    ErrorCode.EXTENSION_INSTALL_FAILED: ErrorInfo(
        ErrorCode.EXTENSION_INSTALL_FAILED,
        "扩展安装没有完成。",
        True,
        True,
        "点击「重试」；若反复失败，使用手动引导完成安装。",
    ),
    ErrorCode.EXTENSION_ENABLE_FAILED: ErrorInfo(
        ErrorCode.EXTENSION_ENABLE_FAILED,
        "扩展已安装但未能启用。",
        True,
        True,
        "点击「修复扩展」重新启用。",
    ),
    ErrorCode.EXTENSION_PIN_FAILED: ErrorInfo(
        ErrorCode.EXTENSION_PIN_FAILED,
        "扩展已安装并启用，但工具栏固定状态未能确认。",
        True,
        False,
        "点击浏览器右上角拼图图标，手动把 Patmail 固定到工具栏。",
    ),
    ErrorCode.NATIVE_HOST_REGISTER_FAILED: ErrorInfo(
        ErrorCode.NATIVE_HOST_REGISTER_FAILED,
        "本地通信组件注册失败。",
        True,
        True,
        "点击「修复扩展」重试；必要时重新运行安装程序。",
    ),
    ErrorCode.NATIVE_HANDSHAKE_TIMEOUT: ErrorInfo(
        ErrorCode.NATIVE_HANDSHAKE_TIMEOUT,
        "扩展已安装，但尚未确认可以正常工作。",
        True,
        True,
        "点击浏览器工具栏中的 Patmail 图标打开一次，然后点击「继续检测」。",
    ),
    ErrorCode.HEALTH_CHECK_FAILED: ErrorInfo(
        ErrorCode.HEALTH_CHECK_FAILED,
        "扩展运行状态检查未通过。",
        True,
        True,
        "点击「修复扩展」；若仍失败请联系技术支持。",
    ),
    ErrorCode.UPDATE_TRANSACTION_FAILED: ErrorInfo(
        ErrorCode.UPDATE_TRANSACTION_FAILED,
        "更新没有完成，已恢复到之前的版本。",
        True,
        True,
        "稍后重试更新；若反复失败请联系技术支持。",
    ),
    ErrorCode.ROLLBACK_FAILED: ErrorInfo(
        ErrorCode.ROLLBACK_FAILED,
        "自动恢复没有完成，需要人工处理。",
        False,
        False,
        "请联系技术支持并保留现场，暂勿删除安装目录。",
    ),
    ErrorCode.RECOVERY_REQUIRED: ErrorInfo(
        ErrorCode.RECOVERY_REQUIRED,
        "检测到未完成的安装任务，需要先完成恢复。",
        True,
        True,
        "点击「恢复上次安装」继续完成或回滚。",
    ),
    ErrorCode.BUSINESS_ADMISSION_UNAVAILABLE: ErrorInfo(
        ErrorCode.BUSINESS_ADMISSION_UNAVAILABLE,
        "暂时无法确认业务空闲状态，已暂停本次操作。",
        True,
        True,
        "稍后重试；若持续出现请联系技术支持。",
    ),
    ErrorCode.BUSINESS_WRITES_PENDING: ErrorInfo(
        ErrorCode.BUSINESS_WRITES_PENDING,
        "还有业务任务正在进行，为避免打断工作已暂停更新。",
        True,
        False,
        "等当前任务完成或选择「稍后自动更新」。",
    ),
    ErrorCode.INSTALL_STATE_INCONSISTENT: ErrorInfo(
        ErrorCode.INSTALL_STATE_INCONSISTENT,
        "安装状态与记录不一致。",
        False,
        True,
        "点击「修复扩展」进行诊断与最小修复。",
    ),
    ErrorCode.OPERATION_TIMEOUT: ErrorInfo(
        ErrorCode.OPERATION_TIMEOUT,
        "操作超时。",
        True,
        True,
        "确认 Chrome 窗口没有被遮挡或最小化后重试。",
    ),
    ErrorCode.INTERNAL_ERROR: ErrorInfo(
        ErrorCode.INTERNAL_ERROR,
        "出现了未预期的问题，本次操作未完成。",
        True,
        True,
        "重试一次；若仍失败请导出诊断日志并联系技术支持。",
    ),
}


def error_info(code: ErrorCode) -> ErrorInfo:
    return _ERRORS[code]


@dataclass(frozen=True)
class LifecycleError(Exception):
    """Structured failure carrying both employee text and diagnostics."""

    code: ErrorCode
    diagnostics: str = ""

    def __str__(self) -> str:  # pragma: no cover - display helper
        return f"{self.code.value}: {self.diagnostics or error_info(self.code).user_message}"

    @property
    def info(self) -> ErrorInfo:
        return error_info(self.code)

    @property
    def user_message(self) -> str:
        return self.info.user_message

    @property
    def retryable(self) -> bool:
        return self.info.retryable
