from __future__ import annotations

import argparse
import ast
import base64
import contextlib
import hashlib
import json
import os
import re
import secrets
import shutil
import site
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.error
import urllib.request
import warnings
import webbrowser
from collections import defaultdict
from collections.abc import Sequence
from datetime import date, datetime, timedelta
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

REPORT_WIDTH = 140
REPORT_ICON_CANDIDATES = (
    "analytics.ico",
    "public/icons/icon32.png",
    "public/icons/icon48.png",
    "public/icons/icon16.png",
    "patmail-extension/public/icons/icon32.png",
    "patmail-extension/public/icons/icon48.png",
    "patmail-extension/public/icons/icon16.png",
)
REPORT_BG_CANDIDATES = (
    "public/assets/background/report-bg.jpg",
    "public/assets/background/report-bg.png",
    "report-bg.jpg",
    "report-bg.png",
)

EXCLUDE_DIRS = {
    ".git",
    ".worktrees",
    ".idea",
    ".vscode",
    ".cursor",
    ".workbuddy",
    ".vite",
    ".venv",
    "venv",
    "env",
    "__pycache__",
    "node_modules",
    "graphify-out",
    ".codex-work",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".next",
    "test-results",
    "_diff_tmp",
    "Cache",
    ".cache",
    "openclaw",
    "hermes-agent",
    "claude-code",
    "参考",
    "HAR",
    "DOM",
    "UI",
    "_diag",
}

# 构建输出、产物、运行期数据与日志目录只在源码树（src / tests / scripts）之外排除，
# 避免误跳过 tests/unit/build/、scripts/data/ 等真实业务或测试子目录。
OUTPUT_ONLY_EXCLUDE_DIRS = {
    "dist",
    "dist-chrome108",
    "delivery",
    "build",
    "target",
    "out",
    "coverage",
    "artifacts",
    "data",
    "logs",
    "log",
}

CODE_TREE_ROOTS = {"src", "tests", "test", "scripts"}


# 锁文件、生成的快照清单与报告自身不代表项目手写维护的源码，不计入代码量。

EXCLUDE_FILE_NAMES = {
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "poetry.lock",
    "Pipfile.lock",
    "composer.lock",
    "sme-customers.json",
    "file-search-form.snapshot.json",
    "dependency-inventory.json",
    "measurement-catalog.json",
    "code_report.json",
    "code_report.html",
    "count_code.py",
}


def reconfigure_console_output() -> None:
    """避免 Windows GBK 终端打印特殊符号时抛出 UnicodeEncodeError。"""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(errors="replace")
            except (ValueError, OSError):
                pass


def resolve_report_icon_path(root: Path | None = None) -> Path | None:
    """查找源码、项目静态资源与冻结环境中的报告图标。"""
    roots: list[Path] = []
    if root is not None:
        roots.append(root)
    bundle_root = getattr(sys, "_MEIPASS", None)
    if bundle_root:
        roots.append(Path(bundle_root))
    module_root = Path(__file__).resolve().parent
    roots.extend(
        (
            module_root,
            module_root / "share" / "patmail",
            Path(sys.prefix) / "share" / "patmail",
            Path.cwd(),
        )
    )
    if site.USER_BASE:
        roots.insert(-1, Path(site.USER_BASE) / "share" / "patmail")

    visited: set[Path] = set()
    for base in roots:
        for rel_icon in REPORT_ICON_CANDIDATES:
            candidate = (base / rel_icon).resolve()
            if candidate in visited:
                continue
            visited.add(candidate)
            if candidate.is_file():
                return candidate
    return None


_ASSET_CACHE: dict[tuple[str, int, int], str] = {}


def _hidden_subprocess_kwargs() -> dict:
    """在 Windows 下（尤其 pythonw 守护进程中）阻止子进程弹出黑色控制台窗口。"""
    if os.name != "nt":
        return {}
    kwargs: dict = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    startupinfo_cls = getattr(subprocess, "STARTUPINFO", None)
    if startupinfo_cls is not None:
        si = startupinfo_cls()
        si.dwFlags |= getattr(subprocess, "STARTF_USESHOWWINDOW", 0)
        si.wShowWindow = getattr(subprocess, "SW_HIDE", 0)
        kwargs["startupinfo"] = si
    return kwargs


def _script_fingerprint() -> str:
    try:
        st = Path(__file__).resolve().stat()
        return f"{st.st_mtime_ns}:{st.st_size}"
    except OSError:
        return ""


def render_report_favicon(root: Path | None = None) -> str:
    """将图标嵌入 HTML，避免报告移动后丢失浏览器标签页图标。"""
    icon_path = resolve_report_icon_path(root)
    if icon_path is None:
        return ""
    try:
        st = icon_path.stat()
        cache_key = (f"icon:{icon_path}", st.st_mtime_ns, st.st_size)
        cached = _ASSET_CACHE.get(cache_key)
        if cached is not None:
            return cached
        encoded = base64.b64encode(icon_path.read_bytes()).decode("ascii")
    except OSError:
        return ""
    mime = "image/png" if icon_path.suffix.lower() == ".png" else "image/x-icon"
    html = f'<link rel="icon" type="{mime}" href="data:{mime};base64,{encoded}">'
    _ASSET_CACHE[cache_key] = html
    return html


def resolve_report_background_path(root: Path | None = None) -> Path | None:
    """查找源码、项目静态资源与冻结环境中的报告全屏壁纸。"""
    roots: list[Path] = []
    if root is not None:
        roots.append(root)
    bundle_root = getattr(sys, "_MEIPASS", None)
    if bundle_root:
        roots.append(Path(bundle_root))
    module_root = Path(__file__).resolve().parent
    roots.extend(
        (
            module_root,
            module_root / "share" / "patmail",
            Path(sys.prefix) / "share" / "patmail",
            Path.cwd(),
        )
    )
    if site.USER_BASE:
        roots.insert(-1, Path(site.USER_BASE) / "share" / "patmail")

    visited: set[Path] = set()
    for base in roots:
        for rel_bg in REPORT_BG_CANDIDATES:
            candidate = (base / rel_bg).resolve()
            if candidate in visited:
                continue
            visited.add(candidate)
            if candidate.is_file():
                return candidate
    return None


def render_report_background_css(root: Path | None = None) -> str:
    """将背景壁纸转换为 base64 data URL 注入 CSS，确保单文件 HTML 脱机可用。"""
    bg_path = resolve_report_background_path(root)
    if bg_path is None:
        return ""
    try:
        st = bg_path.stat()
        cache_key = (f"bg:{bg_path}", st.st_mtime_ns, st.st_size)
        cached = _ASSET_CACHE.get(cache_key)
        if cached is not None:
            return cached
        encoded = base64.b64encode(bg_path.read_bytes()).decode("ascii")
    except OSError:
        return ""
    ext = bg_path.suffix.lower()
    mime = "image/png" if ext == ".png" else "image/jpeg"
    css = f"""@media screen {{
    html {{
        background-color: #ffd6e8 !important;
        background-image: url('data:{mime};base64,{encoded}') !important;
        background-size: cover !important;
        background-position: center top !important;
        background-attachment: fixed !important;
        background-repeat: no-repeat !important;
    }}
}}"""
    _ASSET_CACHE[cache_key] = css
    return css


def normalize_repository_url(remote_url: str) -> str:
    """将常见 Git 远程地址规范化为浏览器可访问的仓库 URL。"""
    normalized = str(remote_url or "").strip().rstrip("/")
    if not normalized:
        return ""

    if normalized.startswith("git@"):
        host_part, separator, repository_path = normalized.partition(":")
        if not separator or not repository_path:
            return ""
        host = host_part.split("@", 1)[-1]
        normalized = f"https://{host}/{repository_path}"
    try:
        url = urlsplit(normalized)
        hostname = url.hostname
    except ValueError:
        return ""
    if not hostname or not url.path.strip("/"):
        return ""
    path = url.path.rstrip("/").removesuffix(".git")
    if url.scheme == "ssh":
        host = f"[{hostname}]" if ":" in hostname else hostname
        return urlunsplit(("https", host, path, "", ""))
    if url.scheme in {"http", "https"}:
        host = url.netloc.rsplit("@", 1)[-1]
        return urlunsplit((url.scheme, host, path, "", ""))
    return ""


def detect_repository_url(root: Path) -> str:
    """从本地 Git 配置读取 origin，不发起网络请求。"""
    try:
        completed = subprocess.run(
            ["git", "config", "--get", "remote.origin.url"],
            cwd=root,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            check=False,
            timeout=2,
            **_hidden_subprocess_kwargs(),
        )
    except (OSError, subprocess.SubprocessError):
        return ""

    if completed.returncode != 0:
        return ""
    return normalize_repository_url(completed.stdout)


# 目录名匹配用于识别不同技术栈的测试代码。

TEST_DIR_NAMES = {
    "test",
    "tests",
    "__tests__",
    "spec",
    "specs",
}


# 只统计能够可靠归类的源码与工程配置文件。

CODE_EXTS = {
    ".ts": "TypeScript",
    ".mts": "TypeScript",
    ".cts": "TypeScript",
    ".vue": "Vue",
    ".js": "JavaScript",
    ".mjs": "JavaScript",
    ".cjs": "JavaScript",
    ".jsx": "React JSX",
    ".tsx": "React TSX",
    ".py": "Python",
    ".html": "HTML",
    ".css": "CSS",
    ".scss": "SCSS",
    ".json": "JSON",
    ".yaml": "YAML",
    ".yml": "YAML",
    ".toml": "TOML",
    ".ini": "INI",
    ".bat": "Batch",
    ".ps1": "PowerShell",
    ".sh": "Shell",
    ".sql": "SQL",
    ".java": "Java",
    ".c": "C",
    ".cpp": "C++",
    ".cc": "C++",
    ".h": "C/C++ Header",
    ".hpp": "C++ Header",
    ".cs": "C#",
    ".go": "Go",
    ".rs": "Rust",
    ".php": "PHP",
}


# 这些前缀仅用于粗略 LOC 统计，不承担完整语法解析。

COMMENT_PREFIXES = {
    ".py": ["#"],
    ".java": ["//", "/*", "*"],
    ".js": ["//", "/*", "*"],
    ".mjs": ["//", "/*", "*"],
    ".cjs": ["//", "/*", "*"],
    ".ts": ["//", "/*", "*"],
    ".mts": ["//", "/*", "*"],
    ".cts": ["//", "/*", "*"],
    ".jsx": ["//", "/*", "*"],
    ".tsx": ["//", "/*", "*"],
    ".vue": ["//", "/*", "*", "<!--"],
    ".css": ["/*", "*"],
    ".scss": ["//", "/*", "*"],
    ".c": ["//", "/*", "*"],
    ".cpp": ["//", "/*", "*"],
    ".cc": ["//", "/*", "*"],
    ".h": ["//", "/*", "*"],
    ".hpp": ["//", "/*", "*"],
    ".cs": ["//", "/*", "*"],
    ".go": ["//", "/*", "*"],
    ".rs": ["//", "/*", "*"],
    ".php": ["//", "#", "/*", "*"],
    ".sql": ["--"],
    ".html": ["<!--"],
    ".yaml": ["#"],
    ".yml": ["#"],
    ".toml": ["#"],
    ".ini": [";", "#"],
    ".bat": ["rem", "::"],
    ".ps1": ["#"],
    ".sh": ["#"],
}


MODULE_BUCKETS = (
    "src/app",
    "src/application",
    "src/infrastructure",
    "src/query",
    "src/api",
    "src/customer",
    "src/hague",
    "src/agent",
    "src/floating",
    "src/background",
    "src/mail",
    "src/automation",
    "src/shell",
    "src/workflow",
    "src/jihua",
    "src/shared",
    "src/billing",
    "src/content",
    "src/settings",
    "src/recovery",
    "src/browser-download",
    "src/case-contact",
    "src/popup",
    "src/rules",
    "src/schema",
    "src/services",
    "src/storage",
    "src/telemetry",
    "src/utils",
    "src/other",
    "desktop-manager",
    "telemetry-server",
    "observability-web",
    "scripts",
    "tests",
    "ci",
    "deploy",
    "docs",
    "public",
    "root",
    "other",
)

SUBPROJECT_MODULES: dict[str, tuple[str, str]] = {
    "patmail-desktop-manager": ("desktop-manager", "desktop"),
    "patmail-telemetry-server": ("telemetry-server", "telemetry-server"),
    "patmail-observability-web": ("observability-web", "observability-web"),
}

TEST_SUITE_ROOTS = (
    "unit",
    "integration",
    "regression",
    "e2e",
    "architecture",
    "workflow",
    "windows",
    "desktop",
    "telemetry-server",
    "observability-web",
    "factories",
    "fixtures",
    "helpers",
    "setup",
    "other",
)

PROD_FILE_WATCH_LINES = 1500
PROD_FILE_RISK_LINES = 3000
TEST_FILE_WATCH_LINES = 2500
TEST_FILE_RISK_LINES = 4000
DEFAULT_GATE_PROD_MAX_LINES = 3000
DEFAULT_GATE_TEST_RATIO_MIN = 10.0
COMPLEXITY_HOTSPOT_LIMIT = 20
LARGEST_FILES_LIMIT = 5
HISTORY_DEFAULT_NAME = "code_report.json"


def empty_stat() -> dict:
    return {
        "files": 0,
        "total": 0,
        "blank": 0,
        "comment": 0,
        "code": 0,
    }


def empty_suite_stat() -> dict:
    return {
        "files": 0,
        "total": 0,
        "blank": 0,
        "comment": 0,
        "code": 0,
        "test_cases": 0,
    }


def add_stat(target: dict, stat: dict) -> None:
    target["files"] += 1
    target["total"] += stat["total"]
    target["blank"] += stat["blank"]
    target["comment"] += stat["comment"]
    target["code"] += stat["code"]


def _display_width(text: str) -> int:
    width = 0
    for ch in text:
        if unicodedata.east_asian_width(ch) in ("W", "F"):
            width += 2
        else:
            width += 1
    return width


def _pad_cell(text: str, target_width: int, justify: str = "center") -> str:
    pad = max(0, target_width - _display_width(text))
    if justify == "left":
        return text + (" " * pad)
    if justify == "right":
        return (" " * pad) + text
    left = pad // 2
    right = pad - left
    return (" " * left) + text + (" " * right)


def _print_fallback_table(title: str, columns: list[tuple[str, str]], rows: list[list[object]]) -> None:
    headers = [str(col[0]) for col in columns]
    str_rows = [[str(cell) for cell in row] for row in rows]
    col_widths = [_display_width(h) for h in headers]
    for row in str_rows:
        for idx, cell in enumerate(row):
            if idx < len(col_widths):
                col_widths[idx] = max(col_widths[idx], _display_width(cell))

    sep = "  "
    total_width = sum(col_widths) + len(sep) * max(0, len(col_widths) - 1)
    print(_pad_cell(title, max(total_width, _display_width(title)), "center"))
    header_line = sep.join(_pad_cell(h, col_widths[idx], "center") for idx, h in enumerate(headers))
    divider_line = sep.join("-" * col_widths[idx] for idx in range(len(headers)))
    print(header_line)
    print(divider_line)
    for row in str_rows:
        line = sep.join(_pad_cell(row[idx] if idx < len(row) else "", col_widths[idx], "center") for idx in range(len(headers)))
        print(line)


def _build_console():
    from rich.console import Console

    return Console(
        width=REPORT_WIDTH,
        highlight=False,
        color_system=None,
        force_terminal=True,
        soft_wrap=False,
        safe_box=True,
    )


def _build_table(title: str, columns: list[tuple[str, str]], rows: list[list[object]]):
    from rich import box
    from rich.table import Table

    table = Table(
        title=title,
        box=box.SIMPLE_HEAD,
        show_edge=False,
        show_lines=False,
        header_style="",
        title_style="",
        title_justify="center",
        pad_edge=False,
        expand=True,
        safe_box=True,
    )
    wrap_headers = {"文件", "位置", "路径", "项", "说明"}
    for header, _justify in columns:
        table.add_column(header, justify="center", no_wrap=header not in wrap_headers)
    for row in rows:
        table.add_row(*(str(value) for value in row))
    return table


def _print_table(title: str, columns: list[tuple[str, str]], rows: list[list[object]]) -> None:
    try:
        table = _build_table(title, columns, rows)
        console = _build_console()
        console.print(table)
    except ModuleNotFoundError:
        _print_fallback_table(title, columns, rows)


def should_skip_dir(path: Path, root: Path | None = None) -> bool:
    name = path.name
    if name in EXCLUDE_DIRS:
        return True
    if name.startswith(".venv") or name.startswith(("venv-", "venv_")):
        return True
    try:
        if (path / "pyvenv.cfg").is_file():
            return True
    except OSError:
        pass
    # docs/js 为原站参考脚本归档，docs/governance 与 docs/evidence 为生成的文档治理清单与验收证据，不计入业务源码
    if name in {"js", "governance", "evidence"} and path.parent.name == "docs":
        return True
    # patmail-telemetry-server/static 与 data 为拷贝产物和运行期数据库目录，不计入源码
    if name in {"static", "data"} and path.parent.name == "patmail-telemetry-server":
        return True
    if name in OUTPUT_ONLY_EXCLUDE_DIRS or name.startswith("dist-"):
        if root is not None:
            try:
                ancestors = path.relative_to(root).parts[:-1]
            except ValueError:
                ancestors = path.parts[:-1]
        else:
            ancestors = path.parts[:-1]
        if any(part in CODE_TREE_ROOTS for part in ancestors):
            return False
        return True
    return False


def should_skip_file(path: Path) -> bool:
    return path.name in EXCLUDE_FILE_NAMES


def is_code_file(path: Path) -> bool:
    return path.suffix.lower() in CODE_EXTS


def is_test_file(path: Path, root: Path) -> bool:
    """
    判断是否为测试文件。

    支持识别：
    1. tests/xxx.ts / patmail-extension/tests/xxx.ts
    2. test/xxx.py
    3. __tests__/xxx.js
    4. test_xxx.py / xxx_test.py
    5. xxx.test.ts / xxx.spec.ts / xxx.e2e.mjs
    6. UserServiceTest.java
    7. conftest.py
    """
    try:
        relative_path = path.relative_to(root)
    except ValueError:
        relative_path = path

    parts = [p.lower() for p in relative_path.parts]
    dir_parts = parts[:-1]

    for part in dir_parts:
        if part in TEST_DIR_NAMES:
            return True

    name = path.name.lower()
    stem = path.stem.lower()
    ext = path.suffix.lower()

    if name == "conftest.py":
        return True

    if stem.startswith("test_") or stem.endswith("_test"):
        return True

    if ".test." in name or ".spec." in name or ".e2e." in name:
        return True

    if ext in {".java", ".cs", ".go", ".rs", ".kt"} and stem.endswith("test"):
        return True

    return False


def read_text_safely(path: Path) -> str:
    # utf-8-sig 优先：避免带 BOM 的源文件被 utf-8 读入后残留 U+FEFF，导致 AST 解析失败。
    encodings = ["utf-8-sig", "utf-8", "gbk", "latin-1"]

    for enc in encodings:
        try:
            text = path.read_text(encoding=enc)
        except UnicodeDecodeError:
            continue
        except Exception:
            return ""
        return text.lstrip("\ufeff")

    return ""


def count_lines(path: Path) -> dict:
    text = read_text_safely(path)

    if not text:
        return {
            "total": 0,
            "blank": 0,
            "comment": 0,
            "code": 0,
        }

    lines = text.splitlines()

    total = len(lines)
    blank = 0
    comment = 0

    ext = path.suffix.lower()
    prefixes = COMMENT_PREFIXES.get(ext, [])

    for line in lines:
        stripped = line.strip()

        if not stripped:
            blank += 1
            continue

        lower_line = stripped.lower()

        if any(lower_line.startswith(prefix.lower()) for prefix in prefixes):
            comment += 1

    code = total - blank - comment

    return {
        "total": total,
        "blank": blank,
        "comment": comment,
        "code": code,
    }


def _parametrize_case_count(decorator_list: list[ast.expr], module: ast.AST) -> int:
    """估算 @pytest.mark.parametrize 展开数；无法静态识别时按 1 计。"""
    total = 1
    found = False

    def resolve_sequence_length(node: ast.AST) -> int:
        if isinstance(node, (ast.List, ast.Tuple)):
            return len(node.elts)
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "range"
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and isinstance(node.args[0].value, int)
            and node.args[0].value >= 0
        ):
            return int(node.args[0].value)
        if isinstance(node, ast.Name):
            for stmt in getattr(module, "body", []):
                if not isinstance(stmt, ast.Assign):
                    continue
                if any(isinstance(target, ast.Name) and target.id == node.id for target in stmt.targets):
                    if isinstance(stmt.value, (ast.List, ast.Tuple)):
                        return len(stmt.value.elts)
        return 0

    for decorator in decorator_list:
        if not isinstance(decorator, ast.Call):
            continue
        func = decorator.func
        is_parametrize = (isinstance(func, ast.Attribute) and func.attr == "parametrize") or (
            isinstance(func, ast.Name) and func.id == "parametrize"
        )
        if not is_parametrize:
            continue
        found = True
        if len(decorator.args) < 2:
            continue
        length = resolve_sequence_length(decorator.args[1])
        if length > 0:
            total *= length
    return total if found else 1


_JS_TEST_CALL_RE = re.compile(
    r"""(?<![\w.$])(?:it|test)(?:\.(?:only|skip|todo|concurrent|sequential|fails))?\s*\(""",
    re.MULTILINE,
)
_JS_TEST_EACH_RE = re.compile(
    r"""(?<![\w.$])(?:it|test)\.each\s*\(""",
    re.MULTILINE,
)
_E2E_CHECK_CALL_RE = re.compile(
    r"""(?<![\w.$])(?:report\.check|await\s+check)\s*\(""",
    re.MULTILINE,
)


def _strip_js_comments(text: str) -> str:
    """移除 JS/TS 单行与块级注释，避免注释中的 it(...) 被误计入用例。"""
    lines = []
    for line in text.splitlines():
        stripped = line.lstrip()
        if stripped.startswith("//") or stripped.startswith("*"):
            continue
        lines.append(line)
    cleaned = "\n".join(lines)
    return re.sub(r"/\*[\s\S]*?\*/", "", cleaned)


def _parse_python_ast(text: str, path: Path) -> ast.AST | None:
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", SyntaxWarning)
            return ast.parse(text, filename=str(path))
    except (SyntaxError, ValueError, TypeError, MemoryError):
        return None


def count_test_cases(path: Path) -> int:
    """静态统计 Vitest / Playwright E2E / Python 测试用例定义数。"""
    ext = path.suffix.lower()
    text = read_text_safely(path)
    if not text:
        return 0

    if ext == ".py":
        module = _parse_python_ast(text, path)
        if module is None:
            return 0

        function_nodes = (ast.FunctionDef, ast.AsyncFunctionDef)

        def walk(nodes: list[ast.stmt]) -> int:
            count = 0
            for node in nodes:
                if isinstance(node, function_nodes) and node.name.startswith("test_"):
                    count += _parametrize_case_count(node.decorator_list, module)
                elif isinstance(node, ast.ClassDef):
                    count += walk(node.body)
            return count

        return walk(module.body)

    if ext in {".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"}:
        cleaned = _strip_js_comments(text)
        count = len(_JS_TEST_CALL_RE.findall(cleaned)) + len(_JS_TEST_EACH_RE.findall(cleaned)) + len(_E2E_CHECK_CALL_RE.findall(cleaned))
        if count == 0 and ".e2e." in path.name.lower():
            return 1
        return count

    return 0


def normalize_rel_path(path: str | Path) -> str:
    text = str(path).replace("\\", "/")
    while text.startswith("./"):
        text = text[2:]
    return text.lstrip("/")


def _strip_workspace_prefix(parts: list[str]) -> list[str]:
    if parts and parts[0] == "patmail-extension" and len(parts) > 1:
        return parts[1:]
    return parts


def classify_module(rel_path: str | Path) -> str:
    """按 PatMail 仓库核心业务域归类，兼容根目录及四个子项目。"""
    raw_parts = [part for part in normalize_rel_path(rel_path).split("/") if part]
    if not raw_parts:
        return "other"
    subproject = SUBPROJECT_MODULES.get(raw_parts[0])
    if subproject is not None:
        module_bucket, _ = subproject
        sub = raw_parts[1:]
        if sub and sub[0] in TEST_DIR_NAMES:
            return "tests"
        if sub and sub[0] in {"ci", ".github"}:
            return "ci"
        if sub and sub[0] == "docs":
            return "docs"
        return module_bucket
    parts = _strip_workspace_prefix(raw_parts)
    top = parts[0]

    if top == "src":
        if len(parts) == 1:
            return "src/other"
        second = parts[1]
        candidate = f"src/{second}"
        if candidate in MODULE_BUCKETS:
            return candidate
        return "src/other"
    if top in {"ci", ".github"}:
        return "ci"
    if top == "deploy":
        return "deploy"
    if top in {"docs", "API"}:
        return "docs"
    if top == "public":
        return "public"
    if top in {"scripts", "tests"}:
        return top
    if len(parts) == 1:
        return "root"
    return "other"


def classify_test_suite(rel_path: str | Path, *, is_test: bool) -> str:
    """识别 tests/ 下的套件根；非测试文件返回空串。"""
    if not is_test:
        return ""
    raw_parts = [part for part in normalize_rel_path(rel_path).split("/") if part]
    if not raw_parts:
        return "other"
    subproject = SUBPROJECT_MODULES.get(raw_parts[0])
    if subproject is not None:
        _, default_suite = subproject
        sub = raw_parts[1:]
        if len(sub) >= 2 and sub[0] in TEST_DIR_NAMES and sub[1] in TEST_SUITE_ROOTS:
            return sub[1]
        return default_suite
    parts = _strip_workspace_prefix(raw_parts)
    if not parts:
        return "other"
    if parts[0] not in TEST_DIR_NAMES:
        return "other"
    if len(parts) == 1:
        return "other"
    suite = parts[1]
    if suite in TEST_SUITE_ROOTS:
        return suite
    if len(parts) == 2:
        return "unit"
    return "other"


def file_risk_level(*, total_lines: int, is_test: bool) -> str:
    if is_test:
        if total_lines >= TEST_FILE_RISK_LINES:
            return "risk"
        if total_lines >= TEST_FILE_WATCH_LINES:
            return "watch"
        return "ok"
    if total_lines >= PROD_FILE_RISK_LINES:
        return "risk"
    if total_lines >= PROD_FILE_WATCH_LINES:
        return "watch"
    return "ok"


def _complexity_increment(node: ast.AST) -> int:
    if isinstance(node, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler, ast.With, ast.AsyncWith, ast.Assert)):
        return 1
    if isinstance(node, ast.BoolOp):
        return max(0, len(node.values) - 1)
    if isinstance(node, ast.IfExp):
        return 1
    if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
        return sum(1 for _ in node.generators)
    if isinstance(node, ast.comprehension):
        return len(node.ifs)
    return 0


def analyze_python_complexity(path: Path) -> list[dict]:
    """用 AST 估算 Python 函数圈复杂度，不引入第三方依赖。"""
    if path.suffix.lower() != ".py":
        return []
    text = read_text_safely(path)
    if not text:
        return []
    module = _parse_python_ast(text, path)
    if module is None:
        return []

    hotspots: list[dict] = []
    function_nodes = (ast.FunctionDef, ast.AsyncFunctionDef)

    def walk_function(fn_node: ast.AST, qualname: str) -> None:
        score = 1
        for child in ast.walk(fn_node):
            if child is fn_node:
                continue
            score += _complexity_increment(child)
        lineno = getattr(fn_node, "lineno", 0) or 0
        hotspots.append(
            {
                "name": qualname,
                "complexity": score,
                "lineno": lineno,
            }
        )

    for node in module.body:
        if isinstance(node, function_nodes):
            walk_function(node, node.name)
        elif isinstance(node, ast.ClassDef):
            for member in node.body:
                if isinstance(member, function_nodes):
                    walk_function(member, f"{node.name}.{member.name}")
    return hotspots


_VUE_SCRIPT_BLOCK_RE = re.compile(r"<script\b[^>]*>([\s\S]*?)</script>", re.IGNORECASE)
_TS_FUNC_START_RE = re.compile(
    r"""(?m)^[ \t]*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^>{\n]*>)?\s*\("""
    r"""|^[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s*)?(?:\([^)\n]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=>\s*\{"""
)
_TS_BRANCH_TOKEN_RE = re.compile(r"""\b(?:if|for|while|case|catch)\b|&&|\|\||\?\?|\?(?![.?])""")


def _find_matching_brace(text: str, start_index: int) -> int:
    """从 start_index 开始寻找函数体的起始 `{` 并匹配闭合 `}`。"""
    open_pos = text.find("{", start_index)
    if open_pos == -1:
        return -1
    depth = 0
    in_str: str | None = None
    escaped = False
    idx = open_pos
    length = len(text)
    while idx < length:
        ch = text[idx]
        if in_str is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_str:
                in_str = None
            idx += 1
            continue

        if ch in ("'", '"', "`"):
            in_str = ch
            idx += 1
            continue

        if ch == "/" and idx + 1 < length:
            nxt = text[idx + 1]
            if nxt == "/":
                nl = text.find("\n", idx + 2)
                if nl == -1:
                    break
                idx = nl + 1
                continue
            if nxt == "*":
                end_comment = text.find("*/", idx + 2)
                if end_comment == -1:
                    break
                idx = end_comment + 2
                continue

        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return idx
        idx += 1
    return -1


def analyze_ts_vue_complexity(path: Path) -> list[dict]:
    """静态估算 TypeScript / JavaScript / Vue 脚本函数圈复杂度。"""
    ext = path.suffix.lower()
    if ext not in {".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".vue"}:
        return []
    text = read_text_safely(path)
    if not text:
        return []

    segments: list[tuple[str, int]] = []
    if ext == ".vue":
        for match in _VUE_SCRIPT_BLOCK_RE.finditer(text):
            line_offset = text.count("\n", 0, match.start(1))
            segments.append((match.group(1), line_offset))
    else:
        segments.append((text, 0))

    hotspots: list[dict] = []
    for seg_text, line_offset in segments:
        for match in _TS_FUNC_START_RE.finditer(seg_text):
            fn_name = match.group(1) or match.group(2)
            if not fn_name:
                continue
            end_brace = _find_matching_brace(seg_text, match.start())
            if end_brace == -1:
                continue
            open_brace = seg_text.find("{", match.start())
            if open_brace == -1 or open_brace >= end_brace:
                continue
            body = _strip_js_comments(seg_text[open_brace + 1 : end_brace])
            score = 1 + len(_TS_BRANCH_TOKEN_RE.findall(body))
            lineno = line_offset + seg_text.count("\n", 0, match.start()) + 1
            hotspots.append(
                {
                    "name": fn_name,
                    "complexity": score,
                    "lineno": lineno,
                }
            )
    return hotspots


def analyze_file_complexity(path: Path) -> list[dict]:
    ext = path.suffix.lower()
    if ext == ".py":
        return analyze_python_complexity(path)
    return analyze_ts_vue_complexity(path)


def collect_project_surface(root: Path) -> dict:
    """读取 package.json（优先 patmail-extension/package.json）或 pyproject.toml 中的工程配置表面。"""
    surface = {
        "scripts": [],
        "gui_scripts": [],
        "dependencies": [],
        "dev_dependencies": [],
        "optional_dependency_groups": 0,
        "python_requires": "",
        "node_requires": "",
        "package_manager": "",
        "package_name": "",
        "version": "",
    }

    pkg_candidates = [
        root / "patmail-extension" / "package.json",
        root / "package.json",
    ]
    pkg_path = next((p for p in pkg_candidates if p.is_file()), None)
    if pkg_path is not None:
        try:
            data = json.loads(pkg_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            data = {}
        if isinstance(data, dict) and data:
            surface["package_name"] = str(data.get("name") or "")
            surface["version"] = str(data.get("version") or "")
            surface["package_manager"] = str(data.get("packageManager") or "")
            engines = data.get("engines") or {}
            if isinstance(engines, dict):
                surface["node_requires"] = str(engines.get("node") or "")
            deps = data.get("dependencies") or {}
            dev_deps = data.get("devDependencies") or {}
            scripts = data.get("scripts") or {}
            if isinstance(deps, dict):
                surface["dependencies"] = [f"{k}@{v}" for k, v in deps.items()]
            if isinstance(dev_deps, dict):
                surface["dev_dependencies"] = [f"{k}@{v}" for k, v in dev_deps.items()]
            if isinstance(scripts, dict):
                surface["scripts"] = [{"name": str(name), "target": str(target)} for name, target in scripts.items()]
            return surface

    pyproject = root / "pyproject.toml"
    if not pyproject.is_file():
        return surface
    try:
        import tomllib
    except ModuleNotFoundError:  # pragma: no cover - Python < 3.11
        try:
            import tomli as tomllib  # type: ignore
        except ImportError:
            return surface
    try:
        data = tomllib.loads(pyproject.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return surface

    project = data.get("project") or {}
    surface["package_name"] = str(project.get("name") or "")
    surface["version"] = str(project.get("version") or "")
    surface["python_requires"] = str(project.get("requires-python") or "")
    surface["dependencies"] = [str(item) for item in (project.get("dependencies") or [])]
    optional = project.get("optional-dependencies") or {}
    surface["optional_dependency_groups"] = len(optional)
    scripts = project.get("scripts") or {}
    gui_scripts = project.get("gui-scripts") or {}
    surface["scripts"] = [{"name": str(name), "target": str(target)} for name, target in scripts.items()]
    surface["gui_scripts"] = [{"name": str(name), "target": str(target)} for name, target in gui_scripts.items()]
    return surface


def _stat_mapping(raw: dict) -> dict:
    return {key: dict(value) for key, value in raw.items()}


def _normalize_git_numstat_path(raw_path: str) -> str:
    """将 git --numstat 中的重命名路径规范化为目标相对路径。"""
    path = raw_path.strip().replace("\\", "/")
    if "=>" in path:
        path = re.sub(r"\{[^{}]*?=>\s*([^{}]*)\}", r"\1", path) if "{" in path and "}" in path else path.split("=>", 1)[1].strip()
    path = re.sub(r"/+", "/", path).lstrip("/")
    return path


def _should_include_git_path(root: Path, rel_path: str) -> bool:
    if not rel_path:
        return False
    file_path = root / rel_path
    if not is_code_file(file_path) or should_skip_file(file_path):
        return False
    parent = file_path.parent
    while parent != root and root in parent.parents:
        if should_skip_dir(parent, root):
            return False
        parent = parent.parent
    return True


def _run_git_command(root: Path, args: list[str], *, timeout: int = 20) -> str | None:
    git_bin = shutil.which("git")
    if not git_bin:
        return None
    try:
        completed = subprocess.run(  # noqa: S603
            [git_bin, *args],
            cwd=str(root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
            **_hidden_subprocess_kwargs(),
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if completed.returncode != 0:
        return None
    return completed.stdout


_CONVENTIONAL_COMMIT_RE = re.compile(
    r"^\s*(feat|fix|refactor|test|docs|chore|ci|build|perf|style)(?:\([^)]*\))?!?:",
    re.IGNORECASE,
)


def _classify_commit_type(subject: str) -> str:
    match = _CONVENTIONAL_COMMIT_RE.match(subject or "")
    if not match:
        return "other"
    kind = match.group(1).lower()
    if kind in {"ci", "build"}:
        return "ci/build"
    if kind in {"perf", "style"}:
        return "refactor"
    return kind


def collect_daily_git_changes(
    root: Path,
    *,
    days: int = 30,
    author: str | None = None,
    git_cache: dict | None = None,
) -> dict | None:
    """按日期统计 Git 代码变更（diff +/-、净增长、提交数、生产/测试净增、全量 commit/文件下钻）及未提交工作区变更。"""
    head_probe = _run_git_command(root, ["rev-parse", "--is-inside-work-tree", "HEAD"], timeout=10)
    if head_probe is not None:
        probe_lines = [line.strip() for line in head_probe.splitlines() if line.strip()]
        if not probe_lines or probe_lines[0] != "true":
            return None
        head_sha = probe_lines[1] if len(probe_lines) >= 2 else ""
    else:
        if _run_git_command(root, ["rev-parse", "--is-inside-work-tree"], timeout=10) is None:
            return None
        head_sha = ""

    today_date = date.today()
    today_str = today_date.isoformat()

    def _new_bucket(day_key: str) -> dict:
        return {
            "date": day_key,
            "commits": set(),
            "files": set(),
            "added": 0,
            "deleted": 0,
            "prod_net": 0,
            "test_net": 0,
        }

    def _finalize_buckets(bucket_map: dict[str, dict]) -> list[dict]:
        rows: list[dict] = []
        for day_key in sorted(bucket_map.keys(), reverse=True):
            bucket = bucket_map[day_key]
            added = int(bucket["added"])
            deleted = int(bucket["deleted"])
            rows.append(
                {
                    "date": day_key,
                    "commits": len(bucket["commits"]),
                    "files_changed": len(bucket["files"]),
                    "added": added,
                    "deleted": deleted,
                    "net": added - deleted,
                    "churn": added + deleted,
                    "prod_net": int(bucket["prod_net"]),
                    "test_net": int(bucket["test_net"]),
                }
            )
        return rows

    cached_history = git_cache.get("history") if (git_cache is not None and head_sha and git_cache.get("head_sha") == head_sha) else None
    if cached_history is not None:
        all_days = cached_history["all_days"]
        by_author = cached_history["by_author"]
        authors = cached_history["authors"]
        author_daily_map = cached_history["author_daily_map"]
        commits_list = cached_history["commits_list"]
        paths_list = cached_history["paths_list"]
        modules_list = cached_history["modules_list"]
        author_names = cached_history["author_names"]
    else:
        cmd = ["log", "--no-merges", "--numstat", "--date=iso-strict", "--format=__COMMIT__%x09%ad%x09%H%x09%an%x09%s"]
        output = _run_git_command(root, cmd, timeout=60)
        if output is None:
            return None

        all_daily_map: dict[str, dict] = {}
        author_daily_map = defaultdict(dict)
        author_commits: dict[str, set[str]] = defaultdict(set)

        # 字符串驻留字典，大幅压缩 HTML 内嵌全量 commit + 文件明细体积
        paths_list = []
        path_index: dict[str, int] = {}
        modules_list = []
        module_index: dict[str, int] = {}
        author_names = []
        author_index: dict[str, int] = {}

        def _intern(val: str, store: list[str], index: dict[str, int]) -> int:
            idx = index.get(val)
            if idx is None:
                idx = len(store)
                store.append(val)
                index[val] = idx
            return idx

        commits_list = []
        current_commit_obj: dict | None = None
        current_date: str | None = None
        current_author: str = "Unknown"

        def _flush_commit() -> None:
            nonlocal current_commit_obj
            if current_commit_obj is not None and current_commit_obj["f"]:
                commits_list.append(current_commit_obj)
            current_commit_obj = None

        for line in output.splitlines():
            if line.startswith("__COMMIT__\t"):
                _flush_commit()
                parts = line.split("\t", 4)
                if len(parts) >= 3:
                    raw_iso = parts[1].strip()
                    current_date = raw_iso[:10]
                    current_sha = parts[2].strip()
                    current_author = (parts[3].strip() if len(parts) >= 4 else "") or "Unknown"
                    subject = (parts[4].strip() if len(parts) >= 5 else "")[:160]
                    time_str = raw_iso[11:16] if len(raw_iso) >= 16 else "00:00"
                    try:
                        hour_val = int(raw_iso[11:13]) if len(raw_iso) >= 13 else 0
                    except ValueError:
                        hour_val = 0
                    try:
                        weekday_val = date.fromisoformat(current_date).weekday()
                    except ValueError:
                        weekday_val = 0
                    author_idx = _intern(current_author, author_names, author_index)
                    current_commit_obj = {
                        "h": current_sha[:8],
                        "d": current_date,
                        "t": time_str,
                        "hr": hour_val,
                        "wd": weekday_val,
                        "a": author_idx,
                        "tp": _classify_commit_type(subject),
                        "s": subject,
                        "add": 0,
                        "del": 0,
                        "pn": 0,
                        "tn": 0,
                        "f": [],
                    }
                    all_bucket = all_daily_map.setdefault(current_date, _new_bucket(current_date))
                    author_bucket = author_daily_map[current_author].setdefault(current_date, _new_bucket(current_date))
                    if current_sha:
                        all_bucket["commits"].add(current_sha)
                        author_bucket["commits"].add(current_sha)
                        author_commits[current_author].add(current_sha)
                else:
                    current_date = None
                    current_author = "Unknown"
                continue

            if not current_date or current_commit_obj is None or not line.strip():
                continue
            parts = line.split("\t")
            if len(parts) < 3:
                continue
            raw_added, raw_deleted, raw_path = parts[0], parts[1], parts[2]
            if raw_added == "-" or raw_deleted == "-":
                continue
            rel_path = _normalize_git_numstat_path(raw_path)
            if not _should_include_git_path(root, rel_path):
                continue
            try:
                added = int(raw_added)
                deleted = int(raw_deleted)
            except ValueError:
                continue

            net = added - deleted
            is_test = is_test_file(root / rel_path, root)
            mod_name = classify_module(rel_path)
            p_idx = _intern(rel_path, paths_list, path_index)
            m_idx = _intern(mod_name, modules_list, module_index)

            current_commit_obj["add"] += added
            current_commit_obj["del"] += deleted
            if is_test:
                current_commit_obj["tn"] += net
            else:
                current_commit_obj["pn"] += net
            current_commit_obj["f"].append([p_idx, m_idx, added, deleted, 1 if is_test else 0])

            for bucket in (all_daily_map[current_date], author_daily_map[current_author][current_date]):
                bucket["files"].add(rel_path)
                bucket["added"] += added
                bucket["deleted"] += deleted
                if is_test:
                    bucket["test_net"] += net
                else:
                    bucket["prod_net"] += net

        _flush_commit()

        all_days = _finalize_buckets(all_daily_map)
        by_author = {name: _finalize_buckets(day_map) for name, day_map in author_daily_map.items()}
        authors = sorted(
            ({"name": name, "commits": len(commits)} for name, commits in author_commits.items()),
            key=lambda item: (-item["commits"], item["name"].lower()),
        )
        if git_cache is not None and head_sha:
            git_cache["head_sha"] = head_sha
            git_cache["history"] = {
                "all_days": all_days,
                "by_author": by_author,
                "authors": authors,
                "author_daily_map": author_daily_map,
                "commits_list": commits_list,
                "paths_list": paths_list,
                "modules_list": modules_list,
                "author_names": author_names,
            }

    working_tree: dict = {"files_changed": 0, "added": 0, "deleted": 0, "net": 0, "files": []}
    wt_output = _run_git_command(root, ["diff", "HEAD", "--numstat"], timeout=20)
    if wt_output:
        wt_files: set[str] = set()
        wt_file_rows: dict[str, dict] = {}
        for line in wt_output.splitlines():
            parts = line.split("\t")
            if len(parts) < 3:
                continue
            raw_added, raw_deleted, raw_path = parts[0], parts[1], parts[2]
            if raw_added == "-" or raw_deleted == "-":
                continue
            rel_path = _normalize_git_numstat_path(raw_path)
            if not _should_include_git_path(root, rel_path):
                continue
            try:
                added = int(raw_added)
                deleted = int(raw_deleted)
            except ValueError:
                continue
            wt_files.add(rel_path)
            working_tree["added"] += added
            working_tree["deleted"] += deleted
            entry = wt_file_rows.setdefault(
                rel_path,
                {
                    "path": rel_path,
                    "module": classify_module(rel_path),
                    "added": 0,
                    "deleted": 0,
                    "net": 0,
                    "is_test": is_test_file(root / rel_path, root),
                },
            )
            entry["added"] += added
            entry["deleted"] += deleted
            entry["net"] = entry["added"] - entry["deleted"]
        working_tree["files_changed"] = len(wt_files)
        working_tree["net"] = working_tree["added"] - working_tree["deleted"]
        working_tree["files"] = sorted(
            wt_file_rows.values(),
            key=lambda item: (-(item["added"] + item["deleted"]), item["path"]),
        )

    # 按 CLI 参数生成默认汇总（终端输出与 JSON 顶层字段保持一致）
    selected_author = author.strip() if author else None
    if selected_author:
        matched_authors = [name for name in author_daily_map if selected_author.lower() in name.lower()]
        if len(matched_authors) == 1:
            source_days = by_author[matched_authors[0]]
        else:
            merged: dict[str, dict] = {}
            for name in matched_authors:
                for day_key, bucket in author_daily_map[name].items():
                    target = merged.setdefault(day_key, _new_bucket(day_key))
                    target["commits"].update(bucket["commits"])
                    target["files"].update(bucket["files"])
                    target["added"] += bucket["added"]
                    target["deleted"] += bucket["deleted"]
                    target["prod_net"] += bucket["prod_net"]
                    target["test_net"] += bucket["test_net"]
            source_days = _finalize_buckets(merged)
    else:
        source_days = all_days

    if days > 0:
        cutoff = (today_date - timedelta(days=days - 1)).isoformat()
        days_list = [item for item in source_days if item["date"] >= cutoff]
    else:
        days_list = list(source_days)

    today_entry = next(
        (item for item in source_days if item["date"] == today_str),
        {
            "date": today_str,
            "commits": 0,
            "files_changed": 0,
            "added": 0,
            "deleted": 0,
            "net": 0,
            "churn": 0,
            "prod_net": 0,
            "test_net": 0,
        },
    )

    last_7d_cutoff = (today_date - timedelta(days=6)).isoformat()
    last_7d_items = [item for item in source_days if item["date"] >= last_7d_cutoff]
    last_7d = {
        "commits": sum(item["commits"] for item in last_7d_items),
        "added": sum(item["added"] for item in last_7d_items),
        "deleted": sum(item["deleted"] for item in last_7d_items),
        "net": sum(item["net"] for item in last_7d_items),
    }

    total_added = sum(item["added"] for item in days_list)
    total_deleted = sum(item["deleted"] for item in days_list)
    return {
        "days": days,
        "author": selected_author,
        "today_date": today_str,
        "active_days": len(days_list),
        "total_commits": sum(item["commits"] for item in days_list),
        "total_added": total_added,
        "total_deleted": total_deleted,
        "total_net": total_added - total_deleted,
        "total_churn": total_added + total_deleted,
        "today": today_entry,
        "last_7d": last_7d,
        "days_list": days_list,
        "all_days": all_days,
        "by_author": by_author,
        "authors": authors,
        "working_tree": working_tree,
        "commits": commits_list,
        "paths": paths_list,
        "modules": modules_list,
        "author_names": author_names,
    }


def ensure_report_result(result: dict) -> dict:
    """补齐扩展字段，兼容旧测试夹具与历史 JSON。"""
    enriched = dict(result)
    totals = enriched.setdefault(
        "totals",
        {"all": empty_stat(), "prod": empty_stat(), "test": empty_stat()},
    )
    for key in ("all", "prod", "test"):
        totals.setdefault(key, empty_stat())
    enriched.setdefault("by_language", {"all": {}, "prod": {}, "test": {}})
    enriched.setdefault("by_module", {})
    enriched.setdefault("by_suite", {})
    enriched.setdefault("largest_files", [])
    enriched.setdefault("complexity_hotspots", [])
    enriched.setdefault(
        "project_surface",
        {
            "scripts": [],
            "gui_scripts": [],
            "dependencies": [],
            "dev_dependencies": [],
            "optional_dependency_groups": 0,
            "python_requires": "",
            "node_requires": "",
            "package_manager": "",
            "package_name": "",
            "version": "",
        },
    )
    enriched.setdefault("history_delta", None)
    enriched.setdefault("daily_changes", None)
    enriched.setdefault("gates", {"enabled": False, "passed": True, "failures": []})
    enriched.setdefault("test_cases", 0)
    enriched.setdefault("code_files", 0)
    enriched.setdefault("total_files", 0)
    enriched.setdefault("total_dirs", 0)
    enriched.setdefault("repository_url", "")
    for item in enriched["largest_files"]:
        item.setdefault("module", classify_module(item.get("path", "")))
        item.setdefault("suite", classify_test_suite(item.get("path", ""), is_test=bool(item.get("is_test"))))
        item.setdefault(
            "risk",
            file_risk_level(total_lines=int(item.get("total", 0) or 0), is_test=bool(item.get("is_test"))),
        )
        item.setdefault("lang", "")
        item.setdefault("code", 0)
        item.setdefault("total", 0)
        item.setdefault("is_test", False)

    if not enriched["by_module"] and enriched["largest_files"]:
        module_stats: dict[str, dict] = defaultdict(empty_stat)
        for item in enriched["largest_files"]:
            add_stat(
                module_stats[item["module"]],
                {
                    "total": int(item.get("total") or 0),
                    "blank": 0,
                    "comment": 0,
                    "code": int(item.get("code") or 0),
                },
            )
        enriched["by_module"] = {key: dict(value) for key, value in module_stats.items()}
    if not enriched["by_suite"] and enriched["largest_files"]:
        suite_stats: dict[str, dict] = defaultdict(empty_suite_stat)
        for item in enriched["largest_files"]:
            suite = item.get("suite") or ""
            if not suite:
                continue
            add_stat(
                suite_stats[suite],
                {
                    "total": int(item.get("total") or 0),
                    "blank": 0,
                    "comment": 0,
                    "code": int(item.get("code") or 0),
                },
            )
            suite_stats[suite]["test_cases"] += int(item.get("test_cases") or 0)
        enriched["by_suite"] = {key: dict(value) for key, value in suite_stats.items()}
    for suite_stat in enriched["by_suite"].values():
        suite_stat.setdefault("test_cases", 0)
    return enriched


def scan_project(
    root: Path,
    *,
    analyze_complexity: bool = True,
    excluded_paths: frozenset[Path] = frozenset(),
    file_cache: dict[Path, tuple[int, int, bool, dict]] | None = None,
    repository_url: str | None = None,
) -> dict:
    total_dirs = 0
    total_files = 0
    code_files = 0
    test_cases = 0

    totals = {
        "all": empty_stat(),
        "prod": empty_stat(),
        "test": empty_stat(),
    }

    by_language = {
        "all": defaultdict(empty_stat),
        "prod": defaultdict(empty_stat),
        "test": defaultdict(empty_stat),
    }
    by_module: dict[str, dict] = defaultdict(empty_stat)
    by_suite: dict[str, dict] = defaultdict(empty_suite_stat)
    largest_files = []
    complexity_hotspots: list[dict] = []
    seen_cache_keys: set[Path] = set()

    for current_root, dirs, files in os.walk(root):
        current_path = Path(current_root)

        # 阻止进入 .git / node_modules / dist / test-results 等非源码目录
        dirs[:] = [d for d in dirs if not should_skip_dir(current_path / d, root)]

        total_dirs += len(dirs)

        for filename in files:
            file_path = current_path / filename
            if should_skip_file(file_path) or file_path.absolute() in excluded_paths:
                continue
            total_files += 1

            if not is_code_file(file_path):
                continue

            code_files += 1

            lang = CODE_EXTS.get(file_path.suffix.lower(), file_path.suffix.lower())
            test_flag = is_test_file(file_path, root)
            rel_path = normalize_rel_path(file_path.relative_to(root))
            module = classify_module(rel_path)
            suite = classify_test_suite(rel_path, is_test=test_flag)

            cached_entry: dict | None = None
            file_sig: tuple[int, int] | None = None
            if file_cache is not None:
                seen_cache_keys.add(file_path)
                try:
                    st = file_path.stat()
                    file_sig = (st.st_mtime_ns, st.st_size)
                except OSError:
                    file_sig = None
                if file_sig is not None:
                    hit = file_cache.get(file_path)
                    if hit is not None and hit[0] == file_sig[0] and hit[1] == file_sig[1] and hit[2] == analyze_complexity:
                        cached_entry = hit[3]

            if cached_entry is not None:
                stat = cached_entry["stat"]
                file_cases = cached_entry["test_cases"]
                file_hotspots = cached_entry["hotspots"]
            else:
                stat = count_lines(file_path)
                file_cases = count_test_cases(file_path) if test_flag else 0
                file_hotspots = (
                    [
                        {
                            "path": rel_path,
                            "module": module,
                            "name": hotspot["name"],
                            "complexity": hotspot["complexity"],
                            "lineno": hotspot["lineno"],
                        }
                        for hotspot in analyze_file_complexity(file_path)
                    ]
                    if analyze_complexity and not test_flag and lang in {"TypeScript", "Vue", "JavaScript", "Python"}
                    else []
                )
                if file_cache is not None and file_sig is not None:
                    file_cache[file_path] = (
                        file_sig[0],
                        file_sig[1],
                        analyze_complexity,
                        {
                            "stat": stat,
                            "test_cases": file_cases,
                            "hotspots": file_hotspots,
                        },
                    )

            if test_flag:
                test_cases += file_cases

            group = "test" if test_flag else "prod"

            add_stat(totals["all"], stat)
            add_stat(totals[group], stat)

            add_stat(by_language["all"][lang], stat)
            add_stat(by_language[group][lang], stat)
            add_stat(by_module[module], stat)
            if suite:
                add_stat(by_suite[suite], stat)
                by_suite[suite]["test_cases"] += file_cases

            risk = file_risk_level(total_lines=stat["total"], is_test=test_flag)
            largest_files.append(
                {
                    "path": rel_path,
                    "total": stat["total"],
                    "code": stat["code"],
                    "is_test": test_flag,
                    "lang": lang,
                    "module": module,
                    "suite": suite,
                    "risk": risk,
                    "test_cases": file_cases,
                }
            )

            if file_hotspots:
                complexity_hotspots.extend(file_hotspots)

    if file_cache is not None:
        for stale_key in list(file_cache.keys()):
            if stale_key not in seen_cache_keys:
                del file_cache[stale_key]

    largest_files.sort(key=lambda item: (-item["total"], item["path"]))
    complexity_hotspots.sort(key=lambda item: (-item["complexity"], item["path"], item["lineno"]))

    ordered_modules = {key: dict(by_module[key]) for key in MODULE_BUCKETS if key in by_module}
    for key, value in by_module.items():
        if key not in ordered_modules:
            ordered_modules[key] = dict(value)

    ordered_suites = {key: dict(by_suite[key]) for key in TEST_SUITE_ROOTS if key in by_suite}
    for key, value in by_suite.items():
        if key not in ordered_suites:
            ordered_suites[key] = dict(value)

    return {
        "root": str(root),
        "repository_url": detect_repository_url(root) if repository_url is None else repository_url,
        "total_dirs": total_dirs,
        "total_files": total_files,
        "code_files": code_files,
        "test_cases": test_cases,
        "totals": totals,
        "by_language": {
            "all": _stat_mapping(by_language["all"]),
            "prod": _stat_mapping(by_language["prod"]),
            "test": _stat_mapping(by_language["test"]),
        },
        "by_module": ordered_modules,
        "by_suite": ordered_suites,
        "largest_files": largest_files,
        "complexity_hotspots": complexity_hotspots[:COMPLEXITY_HOTSPOT_LIMIT],
        "project_surface": collect_project_surface(root),
        "history_delta": None,
        "daily_changes": None,
        "gates": {"enabled": False, "passed": True, "failures": []},
    }


def print_total_report(result: dict) -> None:
    print("项目代码量统计报告")
    print(f"项目路径: {result['root']}")
    print(f"目录数量: {result['total_dirs']}")
    print(f"文件总数: {result['total_files']}")
    print(f"代码文件数: {result['code_files']}")
    print(f"测试用例数: {result['test_cases']}")
    print()
    _print_table(
        "总览：含测试 / 排除测试 / 仅测试",
        [
            ("统计口径", "center"),
            ("代码文件数", "center"),
            ("总行数", "center"),
            ("空行数", "center"),
            ("注释行数", "center"),
            ("有效代码行数", "center"),
        ],
        build_total_rows(result),
    )


def print_language_report(result: dict) -> None:
    print()
    _print_table(
        "按语言统计：全部 / 排除测试 / 测试",
        [
            ("语言", "center"),
            ("全部文件", "center"),
            ("全部行", "center"),
            ("全部代码", "center"),
            ("生产代码", "center"),
            ("测试代码", "center"),
            ("测试文件", "center"),
        ],
        build_language_rows(result),
    )


def print_module_report(result: dict) -> None:
    rows = build_module_rows(result)
    if not rows:
        return
    print()
    _print_table(
        "按模块统计",
        [
            ("模块", "center"),
            ("文件数", "center"),
            ("总行数", "center"),
            ("有效代码", "center"),
            ("占比", "center"),
        ],
        rows,
    )


def print_suite_report(result: dict) -> None:
    rows = build_suite_rows(result)
    if not rows:
        return
    print()
    _print_table(
        "测试套件分布",
        [
            ("套件", "center"),
            ("文件数", "center"),
            ("用例数", "center"),
            ("总行数", "center"),
            ("有效代码", "center"),
            ("占比", "center"),
        ],
        rows,
    )


def print_complexity_report(result: dict) -> None:
    rows = build_complexity_rows(result)
    if not rows:
        return
    print()
    _print_table(
        f"代码复杂度热点 Top {COMPLEXITY_HOTSPOT_LIMIT}",
        [
            ("复杂度", "center"),
            ("模块", "center"),
            ("符号", "center"),
            ("位置", "center"),
        ],
        rows,
    )


def print_surface_report(result: dict) -> None:
    rows = build_surface_rows(result)
    if not rows:
        return
    print()
    _print_table(
        "项目表面（package.json）",
        [
            ("项", "center"),
            ("值", "center"),
        ],
        rows,
    )


def print_delta_report(result: dict) -> None:
    rows = build_delta_rows(result)
    if not rows:
        return
    print()
    _print_table(
        "与历史快照对比",
        [
            ("指标", "center"),
            ("上次", "center"),
            ("本次", "center"),
            ("变化", "center"),
            ("变化率", "center"),
        ],
        rows,
    )
    delta = result.get("history_delta") or {}
    new_top = delta.get("new_top_files") or []
    left_top = delta.get("left_top_files") or []
    if new_top:
        print(f"新进 Top{LARGEST_FILES_LIMIT} 大文件:")
        for path in new_top:
            print(f"  + {path}")
    if left_top:
        print(f"离开 Top{LARGEST_FILES_LIMIT} 大文件:")
        for path in left_top:
            print(f"  - {path}")


def print_daily_changes_report(result: dict) -> None:
    daily = result.get("daily_changes")
    if not daily:
        return
    days_window = int(daily.get("days") or 0)
    window_label = f"最近 {days_window} 天" if days_window > 0 else "全部历史"
    author = daily.get("author")
    author_label = f" | 作者: {author}" if author else ""
    today = daily.get("today") or {}
    last_7d = daily.get("last_7d") or {}
    wt = daily.get("working_tree") or {}
    print()
    print(f"每日代码变更（Git Diff）：{window_label}{author_label}")
    print(
        f"汇总: 活跃 {daily.get('active_days', 0)} 天 | 提交 {daily.get('total_commits', 0)} 次 | "
        f"+{format_num(int(daily.get('total_added', 0)))} / "
        f"-{format_num(int(daily.get('total_deleted', 0)))} | "
        f"净增长 {format_signed_num(int(daily.get('total_net', 0)))}"
    )
    print(
        f"今日({today.get('date', '-')}) : "
        f"+{format_num(int(today.get('added', 0)))} / -{format_num(int(today.get('deleted', 0)))} "
        f"(净增 {format_signed_num(int(today.get('net', 0)))}) | "
        f"近7天: +{format_num(int(last_7d.get('added', 0)))} / -{format_num(int(last_7d.get('deleted', 0)))} "
        f"(净增 {format_signed_num(int(last_7d.get('net', 0)))})"
    )
    if wt.get("files_changed"):
        print(
            f"工作区未提交变更: {wt.get('files_changed', 0)} 文件 | "
            f"+{format_num(int(wt.get('added', 0)))} / -{format_num(int(wt.get('deleted', 0)))} | "
            f"净增 {format_signed_num(int(wt.get('net', 0)))}"
        )
    rows = [row[:8] for row in build_daily_change_rows(result)]
    if rows:
        print()
        _print_table(
            "每日变更明细（新增 / 删除 / 净增长）",
            [
                ("日期", "center"),
                ("提交", "center"),
                ("文件", "center"),
                ("新增", "center"),
                ("删除", "center"),
                ("净增", "center"),
                ("生产", "center"),
                ("测试", "center"),
            ],
            rows,
        )
    else:
        print("（当前时间窗口内无符合源码过滤规则的 Git 提交记录）")


def print_gates_report(result: dict) -> None:
    gates = result.get("gates") or {}
    if not gates.get("enabled"):
        return
    status = "通过" if gates.get("passed") else "未通过"
    print()
    print(f"质量门禁: {status}")
    for item in gates.get("failures") or []:
        print(f"  - {item}")


def format_num(value: int) -> str:
    return f"{value:,}"


def format_signed_num(value: int) -> str:
    if value > 0:
        return f"+{value:,}"
    if value < 0:
        return f"{value:,}"
    return "0"


def percent(part: int, total: int) -> float:
    if total <= 0:
        return 0.0
    return part / total * 100


def build_total_rows(result: dict) -> list[list[object]]:
    totals = result["totals"]
    return [
        [
            "全部代码_含测试",
            totals["all"]["files"],
            totals["all"]["total"],
            totals["all"]["blank"],
            totals["all"]["comment"],
            totals["all"]["code"],
        ],
        [
            "排除测试后",
            totals["prod"]["files"],
            totals["prod"]["total"],
            totals["prod"]["blank"],
            totals["prod"]["comment"],
            totals["prod"]["code"],
        ],
        [
            "仅测试代码",
            totals["test"]["files"],
            totals["test"]["total"],
            totals["test"]["blank"],
            totals["test"]["comment"],
            totals["test"]["code"],
        ],
    ]


def build_language_rows(result: dict) -> list[list[object]]:
    by_all = result["by_language"]["all"]
    by_prod = result["by_language"]["prod"]
    by_test = result["by_language"]["test"]
    rows = []
    for lang in sorted(by_all.keys(), key=lambda item: by_all[item]["total"], reverse=True):
        all_stat = by_all[lang]
        prod_stat = by_prod.get(lang, empty_stat())
        test_stat = by_test.get(lang, empty_stat())
        rows.append(
            [
                lang,
                all_stat["files"],
                all_stat["total"],
                all_stat["code"],
                prod_stat["code"],
                test_stat["code"],
                test_stat["files"],
            ]
        )
    return rows


def build_module_rows(result: dict) -> list[list[object]]:
    by_module = result.get("by_module") or {}
    total_code = result["totals"]["all"]["code"]
    rows = []
    for module, stat in by_module.items():
        rows.append(
            [
                module,
                stat["files"],
                stat["total"],
                stat["code"],
                f"{percent(stat['code'], total_code):.1f}%",
            ]
        )
    rows.sort(key=lambda row: row[3], reverse=True)
    return rows


def build_suite_rows(result: dict) -> list[list[object]]:
    by_suite = result.get("by_suite") or {}
    total_test_code = result["totals"]["test"]["code"]
    rows = []
    for suite in TEST_SUITE_ROOTS:
        stat = by_suite.get(suite)
        if not stat:
            continue
        rows.append(
            [
                suite,
                stat["files"],
                int(stat.get("test_cases") or 0),
                stat["total"],
                stat["code"],
                f"{percent(stat['code'], total_test_code):.1f}%",
            ]
        )
    for suite, stat in by_suite.items():
        if suite in TEST_SUITE_ROOTS:
            continue
        rows.append(
            [
                suite,
                stat["files"],
                int(stat.get("test_cases") or 0),
                stat["total"],
                stat["code"],
                f"{percent(stat['code'], total_test_code):.1f}%",
            ]
        )
    return rows


def build_complexity_rows(result: dict) -> list[list[object]]:
    return [
        [
            item["complexity"],
            item.get("module") or classify_module(item["path"]),
            item["name"],
            f"{item['path']}:{item.get('lineno', 0)}",
        ]
        for item in (result.get("complexity_hotspots") or [])
    ]


def build_surface_rows(result: dict) -> list[list[object]]:
    surface = result.get("project_surface") or {}
    rows = [
        ["包名", surface.get("package_name") or "-"],
        ["版本", surface.get("version") or "-"],
        ["Node / 环境要求", surface.get("node_requires") or surface.get("python_requires") or "-"],
        ["包管理器", surface.get("package_manager") or "-"],
        ["运行时依赖数", len(surface.get("dependencies") or [])],
        ["开发依赖数", len(surface.get("dev_dependencies") or [])],
        ["工程脚本数 (scripts)", len(surface.get("scripts") or [])],
    ]
    for item in (surface.get("scripts") or [])[:12]:
        rows.append([f"script:{item['name']}", item["target"]])
    for item in (surface.get("gui_scripts") or [])[:8]:
        rows.append([f"gui:{item['name']}", item["target"]])
    return rows


def build_delta_rows(result: dict) -> list[list[object]]:
    delta = result.get("history_delta") or {}
    metrics = delta.get("metrics") or []
    return [[item["label"], item["previous"], item["current"], item["delta"], item["delta_ratio"]] for item in metrics]


def build_daily_change_rows(result: dict) -> list[list[object]]:
    daily = result.get("daily_changes") or {}
    days_list = daily.get("days_list") or []
    return [
        [
            item["date"],
            item["commits"],
            item["files_changed"],
            f"+{format_num(int(item['added']))}",
            f"-{format_num(int(item['deleted']))}",
            format_signed_num(int(item["net"])),
            format_signed_num(int(item["prod_net"])),
            format_signed_num(int(item["test_net"])),
            format_num(int(item["churn"])),
        ]
        for item in days_list
    ]


def compute_history_delta(current: dict, previous: dict) -> dict:
    """对比两份报告快照，生成规模与结构变化摘要。"""
    cur_totals = current.get("totals") or {}
    prev_totals = previous.get("totals") or {}

    def _metric(label: str, cur: int, prev: int) -> dict:
        delta = cur - prev
        ratio = "n/a" if prev == 0 else f"{percent(delta, prev):+.1f}%"
        return {
            "label": label,
            "previous": prev,
            "current": cur,
            "delta": delta,
            "delta_ratio": ratio,
        }

    metrics = [
        _metric("有效代码行(全部)", cur_totals.get("all", {}).get("code", 0), prev_totals.get("all", {}).get("code", 0)),
        _metric("有效代码行(生产)", cur_totals.get("prod", {}).get("code", 0), prev_totals.get("prod", {}).get("code", 0)),
        _metric("有效代码行(测试)", cur_totals.get("test", {}).get("code", 0), prev_totals.get("test", {}).get("code", 0)),
        _metric("代码文件数", int(current.get("code_files") or 0), int(previous.get("code_files") or 0)),
        _metric("测试用例数", int(current.get("test_cases") or 0), int(previous.get("test_cases") or 0)),
    ]
    cur_top = {item["path"] for item in (current.get("largest_files") or [])[:LARGEST_FILES_LIMIT]}
    prev_top = {item["path"] for item in (previous.get("largest_files") or [])[:LARGEST_FILES_LIMIT]}
    return {
        "previous_root": previous.get("root") or "",
        "metrics": metrics,
        "new_top_files": sorted(cur_top - prev_top),
        "left_top_files": sorted(prev_top - cur_top),
    }


def evaluate_gates(
    result: dict,
    *,
    prod_max_lines: int | None,
    test_ratio_min: float | None,
) -> dict:
    failures: list[str] = []
    enabled = prod_max_lines is not None or test_ratio_min is not None
    if prod_max_lines is not None:
        offenders = [
            item
            for item in (result.get("largest_files") or [])
            if (not item.get("is_test")) and int(item.get("total") or 0) > prod_max_lines
        ]
        for item in offenders[:8]:
            failures.append(f"生产文件超过 {prod_max_lines} 行: {item['path']} ({item['total']})")
        if len(offenders) > 8:
            failures.append(f"另有 {len(offenders) - 8} 个生产大文件超限")
    if test_ratio_min is not None:
        total_code = result["totals"]["all"]["code"]
        test_code = result["totals"]["test"]["code"]
        ratio = percent(test_code, total_code)
        if ratio + 1e-9 < test_ratio_min:
            failures.append(f"测试代码占比 {ratio:.1f}% 低于阈值 {test_ratio_min:.1f}%")
    return {
        "enabled": enabled,
        "passed": not failures,
        "failures": failures,
        "prod_max_lines": prod_max_lines,
        "test_ratio_min": test_ratio_min,
    }


def load_history_report(path: Path) -> dict | None:
    if not path.is_file():
        return None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    return payload


def _atomic_write_text(path: Path, content: str, encoding: str = "utf-8") -> None:
    """Write via a sibling temp file and atomically replace to avoid partial reads."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f".{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    try:
        tmp_path.write_text(content, encoding=encoding)
        tmp_path.replace(path)
    except Exception:
        with contextlib.suppress(OSError):
            tmp_path.unlink(missing_ok=True)
        raise


def save_report_json(result: dict, output_path: str | Path) -> Path:
    path = Path(output_path)
    if not path.is_absolute():
        path = Path.cwd() / path
    serializable = ensure_report_result(result)
    serializable["largest_files"] = serializable["largest_files"][:LARGEST_FILES_LIMIT]
    if isinstance(serializable.get("daily_changes"), dict):
        dc_copy = dict(serializable["daily_changes"])
        for heavy_key in ("commits", "paths", "modules", "author_names"):
            dc_copy.pop(heavy_key, None)
        serializable["daily_changes"] = dc_copy
    _atomic_write_text(
        path,
        json.dumps(serializable, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return path.resolve()


def build_daily_payload(result: dict) -> dict | None:
    daily = result.get("daily_changes")
    if not daily:
        return None
    today = daily.get("today") or {}
    return {
        "default_days": int(daily.get("days") or 0),
        "default_author": daily.get("author") or "",
        "today_date": str(daily.get("today_date") or today.get("date") or date.today().isoformat()),
        "today": {
            "date": str(today.get("date") or "-"),
            "added": int(today.get("added", 0)),
            "deleted": int(today.get("deleted", 0)),
            "net": int(today.get("net", 0)),
        },
        "working_tree": daily.get("working_tree") or {},
        "authors": daily.get("authors") or [],
        "author_names": daily.get("author_names") or [],
        "paths": daily.get("paths") or [],
        "modules": daily.get("modules") or [],
        "commits": daily.get("commits") or [],
    }


def collect_report_result(
    project_root: Path,
    *,
    analyze_complexity: bool = True,
    excluded_paths: frozenset[Path] = frozenset(),
    no_git_daily: bool = False,
    days: int = 30,
    author: str | None = None,
    history_path: Path | None = None,
    prod_max_lines: int | None = None,
    test_ratio_min: float | None = None,
    file_cache: dict[Path, tuple[int, int, bool, dict]] | None = None,
    git_cache: dict | None = None,
    repository_url: str | None = None,
) -> dict:
    """Run the full project scan pipeline and return an enriched report result."""
    result = scan_project(
        project_root,
        analyze_complexity=analyze_complexity,
        excluded_paths=excluded_paths,
        file_cache=file_cache,
        repository_url=repository_url,
    )
    if not no_git_daily:
        result["daily_changes"] = collect_daily_git_changes(
            project_root,
            days=days,
            author=author,
            git_cache=git_cache,
        )
    if history_path is not None:
        previous = load_history_report(history_path)
        if previous is None or not isinstance(previous.get("totals"), dict):
            raise ValueError(f"无法读取历史报告：{history_path}")
        try:
            result["history_delta"] = compute_history_delta(result, previous)
        except (AttributeError, KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"无法读取历史报告：{history_path}") from exc
    result["gates"] = evaluate_gates(
        result,
        prod_max_lines=prod_max_lines,
        test_ratio_min=test_ratio_min,
    )
    return result


def build_insight_cards(result: dict) -> list[dict]:
    result = ensure_report_result(result)
    total_code = result["totals"]["all"]["code"]
    prod_code = result["totals"]["prod"]["code"]
    test_code = result["totals"]["test"]["code"]
    test_ratio = percent(test_code, total_code)

    if test_ratio >= 25:
        test_message = "测试占比较高，回归保护较充分"
        test_tone = "good"
    elif test_ratio >= 10:
        test_message = "测试占比中等，可继续补充关键路径测试"
        test_tone = "watch"
    else:
        test_message = "测试占比较低，建议补充核心模块测试"
        test_tone = "risk"

    largest_items = result["largest_files"]
    largest_file = largest_items[0] if largest_items else None
    largest_total = largest_file["total"] if largest_file else 0
    largest_path = str(largest_file["path"]) if largest_file else "无"
    largest_risk = largest_file["risk"] if largest_file else "normal"
    if largest_risk == "risk":
        largest_message = "存在超大文件，建议评估拆分"
        largest_tone = "risk"
    elif largest_risk == "watch":
        largest_message = "存在较大文件，建议关注复杂度"
        largest_tone = "watch"
    else:
        largest_message = "单文件规模较可控"
        largest_tone = "good"

    language_rows = build_language_chart_rows(result, limit=1)
    if language_rows:
        primary_lang = str(language_rows[0]["lang"])
        primary_ratio = language_rows[0]["ratio"]
    else:
        primary_lang = "无"
        primary_ratio = 0.0

    language_message = f"主语言：{primary_lang}，占比 {primary_ratio:.1f}%"
    prod_ratio = percent(prod_code, total_code)

    return [
        {
            "key": "test_ratio",
            "label": "测试代码占比",
            "value": f"{test_ratio:.1f}%",
            "message": test_message,
            "tone": test_tone,
            "title": test_message,
        },
        {
            "key": "largest_file",
            "label": "最大文件风险",
            "value": f"{format_num(largest_total)} 行",
            "message": largest_message,
            "tone": largest_tone,
            "title": largest_path,
        },
        {
            "key": "primary_lang",
            "label": "主语言",
            "value": primary_lang,
            "message": language_message,
            "tone": "neutral",
            "title": language_message,
        },
        {
            "key": "prod_ratio",
            "label": "生产代码占比",
            "value": f"{prod_ratio:.1f}%",
            "message": "用于观察业务代码与测试代码结构",
            "tone": "neutral",
            "title": "用于观察业务代码与测试代码结构",
        },
    ]


def build_live_snapshot(result: dict, duration_ms: int = 0) -> dict:
    """Build a JSON-serializable snapshot for incremental live HTML updates."""
    result = ensure_report_result(result)
    totals = result["totals"]
    all_totals = totals["all"]
    prod_code = int(totals["prod"]["code"])
    test_code = int(totals["test"]["code"])
    total_pt = prod_code + test_code
    test_ratio = percent(test_code, total_pt)
    prod_ratio = percent(prod_code, total_pt)
    now = datetime.now()
    return {
        "generated_at": now.isoformat(timespec="seconds"),
        "updated_time": now.strftime("%H:%M:%S"),
        "duration_ms": int(duration_ms),
        "hero": {
            "effective_loc": int(all_totals["code"]),
            "root": str(result.get("root") or ""),
            "repository_url": str(result.get("repository_url") or ""),
        },
        "kpis": {
            "code_files": int(result["code_files"]),
            "total_lines": int(all_totals["total"]),
            "effective_loc": int(all_totals["code"]),
            "test_code": test_code,
            "test_cases": int(result["test_cases"]),
        },
        "donut": {
            "prod_code": prod_code,
            "test_code": test_code,
            "prod_ratio": round(prod_ratio, 1),
            "test_ratio": round(test_ratio, 1),
            "test_deg": round(test_ratio / 100 * 360, 2),
        },
        "languages_chart": build_language_chart_rows(result),
        "largest_files_chart": build_largest_chart_rows(result),
        "insights": build_insight_cards(result),
        "tables": {
            "totals": build_total_rows(result),
            "languages": build_language_rows(result),
            "modules": build_module_rows(result),
            "suites": build_suite_rows(result),
            "complexity": build_complexity_rows(result),
            "surface": build_surface_rows(result),
            "delta": build_delta_rows(result),
        },
        "gates": result.get("gates") or {},
        "daily_changes": build_daily_payload(result),
    }


def build_language_chart_rows(result: dict, limit: int = 8) -> list[dict]:
    by_all = result["by_language"]["all"]
    ranked = sorted(
        ({"lang": lang, "code": stat["code"]} for lang, stat in by_all.items() if stat["code"] > 0),
        key=lambda item: item["code"],
        reverse=True,
    )[:limit]
    total_code = result["totals"]["all"]["code"]
    max_code = ranked[0]["code"] if ranked else 0
    rows = []
    for item in ranked:
        width = percent(item["code"], max_code)
        if item["code"] > 0:
            width = max(width, 3.0)
        rows.append(
            {
                "lang": item["lang"],
                "code": item["code"],
                "ratio": percent(item["code"], total_code),
                "width": width,
            }
        )
    return rows


def build_largest_chart_rows(result: dict, limit: int = LARGEST_FILES_LIMIT) -> list[dict]:
    items = result["largest_files"][:limit]
    max_total = items[0]["total"] if items else 0
    rows = []
    for item in items:
        path = str(item["path"])
        name = path.replace("\\", "/").split("/")[-1]
        rows.append(
            {
                "path": path,
                "name": name,
                "total": item["total"],
                "code": item["code"],
                "is_test": item["is_test"],
                "type": "TEST" if item["is_test"] else "PROD",
                "width": percent(item["total"], max_total),
            }
        )
    return rows


GITHUB_MARK_PATH = (
    "M12 .7C5.7.7.9 5.5.9 11.8c0 4.9 3.1 9.1 7.4 10.6.6.1.8-.3.8-.6v-2.1"
    "c-3 .7-3.7-1.3-3.7-1.3-.5-1.2-1.2-1.5-1.2-1.5-1-.7.1-.7.1-.7 1.1.1 1.7 1.1"
    " 1.7 1.1 1 1.7 2.7 1.2 3.4.9.1-.8.4-1.2.7-1.5-2.4-.3-4.9-1.2-4.9-5.3"
    " 0-1.2.4-2.1 1.1-2.9-.1-.3-.5-1.4.1-2.9 0 0 .9-.3 3 1.1a10.4 10.4 0 0 1"
    " 5.5 0c2.1-1.4 3-1.1 3-1.1.6 1.5.2 2.6.1 2.9.7.8 1.1 1.8 1.1 2.9"
    " 0 4.1-2.5 5-4.9 5.3.4.3.7 1 .7 2v3c0 .4.2.8.8.6a11.1 11.1 0 0 0"
    " 7.4-10.6C23.1 5.5 18.3.7 12 .7Z"
)


def render_repository_link(repository_url: str) -> str:
    normalized_url = normalize_repository_url(repository_url)
    if not normalized_url:
        return ""

    display_text = normalized_url.removeprefix("https://").removeprefix("http://")
    safe_url = escape(normalized_url, quote=True)
    safe_text = escape(display_text)
    safe_label = escape(f"打开 GitHub 仓库：{display_text}", quote=True)
    return f"""
<a class="hero-repository" href="{safe_url}" target="_blank"
   rel="noopener noreferrer" aria-label="{safe_label}" title="{safe_url}">
<svg class="github-logo" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
<path d="{GITHUB_MARK_PATH}"></path>
</svg>
<span>{safe_text}</span>
</a>
"""


def render_kpi_card(label: str, value: int, hint: str, icon: str, tone: str = "sky", key: str = "") -> str:
    key_attr = f' data-kpi="{escape(key, quote=True)}"' if key else ""
    return f"""
<article class="metric-card metric-{escape(tone)}"{key_attr}>
<div class="metric-top">
<span class="metric-icon">{escape(icon)}</span>
<span class="metric-label">{escape(label)}</span>
</div>
<div class="metric-value" data-num="{int(value)}">{escape(format_num(value))}</div>
<div class="metric-hint">{escape(hint)}</div>
</article>
"""


def render_donut_card(prod_code: int, test_code: int) -> str:
    total_code = prod_code + test_code
    test_ratio = percent(test_code, total_code)
    prod_ratio = percent(prod_code, total_code)
    test_deg = round(test_ratio / 100 * 360, 2)
    return f"""
<article class="chart-card chart-card-donut">
<div class="chart-head">
<div>
<h2>代码构成</h2>
<p>生产代码与测试代码有效行数占比</p>
</div>
</div>
<div class="donut-layout">
<div class="donut" id="donut-ring" data-deg="{test_deg}" style="--test-deg: {test_deg}deg;">
<div class="donut-hole">
<div class="donut-value" id="donut-test-ratio" data-num="{test_ratio:.1f}">{test_ratio:.1f}%</div>
<div class="donut-label">测试占比</div>
</div>
</div>
<div class="legend">
<div class="legend-item">
<span class="legend-dot legend-prod"></span>
<span>生产代码</span>
<strong id="donut-prod-lines" data-num="{int(prod_code)}">{format_num(prod_code)} 行</strong>
<em id="donut-prod-ratio" data-num="{prod_ratio:.1f}">{prod_ratio:.1f}%</em>
</div>
<div class="legend-item">
<span class="legend-dot legend-test"></span>
<span>测试代码</span>
<strong id="donut-test-lines" data-num="{int(test_code)}">{format_num(test_code)} 行</strong>
<em id="donut-test-ratio-legend" data-num="{test_ratio:.1f}">{test_ratio:.1f}%</em>
</div>
</div>
</div>
</article>
"""


def render_language_chart(rows: list[dict]) -> str:
    body = []
    for index, row in enumerate(rows):
        highlight = " bar-fill-primary" if index == 0 else ""
        lang_key = escape(str(row["lang"]), quote=True)
        body.append(f"""
<div class="bar-row" data-key="{lang_key}">
<div class="bar-name">{escape(str(row["lang"]))}</div>
<div class="bar-track"><div class="bar-fill{highlight}" style="width: {row["width"]:.2f}%"></div></div>
<div class="bar-value" data-num="{int(row["code"])}">{format_num(row["code"])}</div>
<div class="bar-ratio" data-num="{row["ratio"]:.1f}">{row["ratio"]:.1f}%</div>
</div>
""")
    if not body:
        body.append('<div class="empty-note">暂无可统计的语言数据</div>')
    return f"""
<article class="chart-card">
<div class="chart-head">
<div>
<h2>语言分布 Top 8</h2>
<p>按有效代码行数排序</p>
</div>
</div>
<div class="bar-chart" id="lang-chart-body">
{''.join(body)}
</div>
</article>
"""


def render_largest_files_chart(rows: list[dict]) -> str:
    body = []
    for row in rows:
        badge_class = "badge-test" if row["is_test"] else "badge-prod"
        path_key = escape(str(row["path"]), quote=True)
        body.append(f"""
<div class="bar-row file-bar-row" data-key="{path_key}">
<div class="file-label" title="{path_key}">
<span class="file-name">{escape(row["name"])}</span>
<span class="file-path">{escape(row["path"])}</span>
</div>
<span class="badge {badge_class}">{escape(row["type"])}</span>
<div class="bar-track"><div class="bar-fill bar-fill-file" style="width: {row["width"]:.2f}%"></div></div>
<div class="bar-value" data-num="{int(row["total"])}">{format_num(row["total"])}</div>
</div>
""")
    if not body:
        body.append('<div class="empty-note">暂无大文件数据</div>')
    return f"""
<article class="chart-card">
<div class="chart-head">
<div>
<h2>最大文件 Top {LARGEST_FILES_LIMIT}</h2>
<p>按文件总行数排序，提示潜在拆分风险</p>
</div>
</div>
<div class="bar-chart largest-chart" id="largest-chart-body">
{''.join(body)}
</div>
</article>
"""


def render_insights(result: dict) -> str:
    cards = build_insight_cards(result)
    markup = [
        f"""
<article class="insight-card insight-{escape(card["tone"])}" data-insight="{escape(card["key"], quote=True)}" title="{escape(str(card["title"]), quote=True)}">
<div class="insight-label">{escape(card["label"])}</div>
<div class="insight-value">{escape(str(card["value"]))}</div>
<p>{escape(card["message"])}</p>
</article>
"""
        for card in cards
    ]
    return f"""
<section class="insights">
<div class="section-title">
<h2>代码质量 / 风险摘要</h2>
<p>基于当前统计结果自动生成的结构观察</p>
</div>
<div class="insight-grid" id="insights-grid">
{''.join(markup)}
</div>
</section>
"""


def _table_row_key(row: Sequence[object], columns: list[tuple[str, str]], row_index: int) -> str:
    if not row:
        return str(row_index)
    # Complexity table has (complexity, module, symbol, location); location+symbol is stable.
    if len(columns) >= 4 and columns[3][0] == "位置":
        return f"{row[2]}@{row[3]}"
    return str(row[0])


def render_table(
    title: str,
    columns: list[tuple[str, str]],
    rows: list[list[object]],
    table_id: str = "",
) -> str:
    path_headers = {"文件", "位置", "路径"}

    def column_classes(index: int) -> str:
        if index >= len(columns):
            return "center"
        header, _justify = columns[index]
        if header in path_headers:
            return "center path"
        return "center"

    def render_cell(value: object, index: int) -> str:
        text = str(value)
        classes = column_classes(index)
        title_attr = ""
        if index < len(columns) and columns[index][0] in path_headers:
            title_attr = f' title="{escape(text, quote=True)}"'
        badge_map = {
            "TEST": "badge-test",
            "PROD": "badge-prod",
            "RISK": "badge-risk",
            "WATCH": "badge-watch",
            "OK": "badge-ok",
        }
        content = f'<span class="badge {badge_map[text]}">{escape(text)}</span>' if text in badge_map else escape(text)
        return f'<td class="{classes}"{title_attr}>{content}</td>'

    header_cells = [f'<th class="{column_classes(index)}">{escape(str(header))}</th>' for index, (header, _justify) in enumerate(columns)]
    body_rows = [
        f'<tr data-row-key="{escape(_table_row_key(row, columns, ridx), quote=True)}">'
        f'{"".join(render_cell(value, index) for index, value in enumerate(row))}</tr>'
        for ridx, row in enumerate(rows)
    ]
    data_attr = f' data-table="{escape(table_id, quote=True)}"' if table_id else ""

    return f"""
<section class="report-section"{data_attr}>
<h2>{escape(title)}</h2>
<div class="table-wrap">
<table>
<thead><tr>{''.join(header_cells)}</tr></thead>
<tbody>
{''.join(body_rows)}
</tbody>
</table>
</div>
</section>
"""


REPORT_CSS = """
:root {
    color-scheme: light;
    --bg: #fff5f8; --panel: #fffafc; --text: #3b2a35; --muted: #8b7380; --line: #f3d5e2;
    --blue: #7eb6ff; --blue2: #b8e0ff; --green: #7dd3b0; --orange: #ffb4a2; --red: #ff8fab;
    --pink: #ff9ec8; --peach: #ffc9a3; --mint: #9be7c4; --sky: #9fd4ff; --lavender: #d4b8ff;
    --cream: #fff7fb;
    --shadow: 0 18px 40px rgba(255, 158, 200, 0.18);
    --shadow-soft: 0 10px 28px rgba(255, 182, 193, 0.22);
}
* { box-sizing: border-box; }
html {
    min-height: 100%;
    scroll-behavior: auto;
    /* 背景直接绘制在根画布 html，避免 html 纯色阻止 body 背景传播 + .page 外边距塌陷产生顶部/底部色带截断 */
    background-color: #ffd6e8;
    background-image:
        radial-gradient(circle, rgba(255, 196, 220, 0.95) 1.05px, transparent 1.05px),
        repeating-linear-gradient(180deg, #ffd6e8 0px, #ffe9f2 220px, #eaf4ff 440px, #f3eaff 660px, #fff1e8 880px, #ffd6e8 1100px);
    background-size: 22px 22px, 100% 1100px;
    background-repeat: repeat, repeat;
    background-attachment: scroll;
}
body {
    margin: 0; min-height: 100vh; color: var(--text);
    font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", "Hiragino Sans GB", sans-serif;
    font-size: 15px; background: transparent;
}
.page { width: min(1280px, calc(100% - 48px)); margin: 0 auto; padding: 32px 0 48px; }
.hero {
    position: relative; display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 32px;
    overflow: hidden; padding: 34px; min-height: 260px; color: #ffffff;
    background:
        linear-gradient(rgba(255, 255, 255, 0.065) 1px, transparent 1px),
        linear-gradient(90deg, rgba(255, 255, 255, 0.065) 1px, transparent 1px),
        linear-gradient(135deg, #0f172a 0%, #1d4ed8 72%, #38bdf8 130%);
    background-size: 34px 34px, 34px 34px, auto;
    border-radius: 20px; box-shadow: 0 20px 55px rgba(15, 23, 42, 0.16);
}
.hero::after { content: ""; position: absolute; inset: 0; background: linear-gradient(120deg, transparent, rgba(255, 255, 255, 0.14)); pointer-events: none; }
.hero-content, .hero-stat { position: relative; z-index: 1; min-width: 0; }
.hero-title { margin: 0; font-size: clamp(32px, 4vw, 54px); line-height: 1.05; letter-spacing: 0; }
.hero-subtitle { width: min(760px, 100%); margin: 16px 0 24px; color: rgba(255, 255, 255, 0.80); font-size: 17px; line-height: 1.75; text-wrap: pretty; }
.hero-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; max-width: 100%; }
.hero-path {
    display: inline-flex; flex: 0 1 auto; min-width: 0; width: fit-content; max-width: 100%;
    padding: 9px 12px; color: rgba(255, 255, 255, 0.88); background: rgba(255, 255, 255, 0.10);
    border: 1px solid rgba(255, 255, 255, 0.18); border-radius: 999px; overflow-wrap: anywhere;
}
.hero-repository {
    display: inline-flex; align-items: center; flex: 0 1 auto; gap: 8px; min-width: 0; max-width: 100%;
    padding: 9px 12px; color: #ffffff; background: rgba(15, 23, 42, 0.36);
    border: 1px solid rgba(255, 255, 255, 0.24); border-radius: 999px; text-decoration: none; overflow-wrap: anywhere;
    transition: background-color 160ms ease, border-color 160ms ease, transform 160ms ease;
}
.hero-repository:hover { background: rgba(15, 23, 42, 0.56); border-color: rgba(255, 255, 255, 0.44); transform: translateY(-1px); }
.hero-repository:focus-visible { outline: 2px solid #ffffff; outline-offset: 3px; }
.github-logo { width: 19px; height: 19px; flex: 0 0 19px; fill: currentColor; }
.hero-stat {
    align-self: stretch; display: flex; flex-direction: column; justify-content: center;
    padding: 24px; background: rgba(255, 255, 255, 0.12); border: 1px solid rgba(255, 255, 255, 0.20);
    border-radius: 18px; backdrop-filter: blur(14px);
}
.hero-stat-label { color: rgba(255, 255, 255, 0.72); font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; }
.hero-stat-value { margin-top: 12px; font-size: clamp(36px, 5vw, 58px); font-weight: 800; line-height: 1; font-variant-numeric: tabular-nums; }
.hero-stat-note { margin-top: 10px; color: rgba(255, 255, 255, 0.72); }
.metrics { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 16px; margin-top: 18px; }
.metric-card, .chart-card, .report-section, .insights {
    position: relative; overflow: hidden;
    background: linear-gradient(165deg, rgba(255, 255, 255, 0.96), rgba(255, 248, 252, 0.94));
    border: 2px solid #ffd6e7; border-radius: 28px; box-shadow: var(--shadow-soft);
}
.metric-card::before, .chart-card::before, .report-section::before, .insights::before {
    content: ""; position: absolute; top: -18px; right: -12px; width: 72px; height: 72px;
    border-radius: 999px; background: radial-gradient(circle, rgba(255, 182, 213, 0.45), transparent 68%); pointer-events: none;
}
.metric-card { padding: 18px 18px 16px; transition: transform 180ms ease, box-shadow 180ms ease, border-color 180ms ease; }
.metric-card:hover { transform: translateY(-4px) scale(1.01); box-shadow: 0 18px 36px rgba(255, 158, 200, 0.28); border-color: #ffb7d5; }
.metric-strawberry { border-color: #ffc1d9; }
.metric-peach { border-color: #ffd2b5; }
.metric-mint { border-color: #b8efd4; }
.metric-sky { border-color: #b9e0ff; }
.metric-lavender { border-color: #e0ccff; }
.metric-strawberry .metric-icon { color: #e85a8c; background: #ffe0ec; }
.metric-peach .metric-icon { color: #e8894c; background: #ffe8d6; }
.metric-mint .metric-icon { color: #2f9d6a; background: #d9f8e8; }
.metric-sky .metric-icon { color: #3b82c4; background: #dff0ff; }
.metric-lavender .metric-icon { color: #8b5bb8; background: #efe4ff; }
.metric-top { display: flex; align-items: center; gap: 10px; }
.metric-icon {
    display: inline-flex; align-items: center; justify-content: center; width: 38px; height: 38px;
    border-radius: 999px; border: 2px solid rgba(255, 255, 255, 0.85);
    box-shadow: 0 6px 14px rgba(255, 158, 200, 0.18); font-weight: 800;
}
.metric-label, .meta-label { color: var(--muted); font-size: 13px; font-weight: 650; }
.metric-value { margin-top: 14px; font-size: 30px; font-weight: 800; line-height: 1; color: #4a3040; font-variant-numeric: tabular-nums; }
.metric-hint { margin-top: 12px; color: var(--muted); line-height: 1.55; }
.dashboard-grid { display: grid; grid-template-columns: 1fr 1.15fr 1.25fr; gap: 18px; margin-top: 18px; }
.chart-card { min-height: 390px; padding: 20px; }
.chart-card-donut { border-color: #ffc9dd; }
.dashboard-grid .chart-card:nth-child(2) { border-color: #bfe9ff; }
.dashboard-grid .chart-card:nth-child(3) { border-color: #c8f0da; }
.chart-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
.chart-head h2, .report-section h2, .section-title h2 { margin: 0; font-size: 18px; line-height: 1.35; color: #5a3a4a; }
.chart-head h2::before, .report-section h2::before, .section-title h2::before { content: "♡ "; color: #ff8fbf; font-weight: 500; }
.chart-head p, .section-title p { margin: 5px 0 0; color: var(--muted); }
.donut-layout { display: grid; gap: 18px; place-items: center; }
.donut {
    display: grid; place-items: center; width: 196px; height: 196px; border-radius: 999px;
    background: conic-gradient(#ffb4c8 0deg var(--test-deg), #9fd4ff var(--test-deg) 360deg);
    box-shadow: inset 0 0 0 3px rgba(255, 255, 255, 0.65), 0 12px 28px rgba(255, 158, 200, 0.25);
}
.donut-hole {
    display: grid; place-items: center; width: 126px; height: 126px;
    background: linear-gradient(180deg, #ffffff, #fff5f9); border-radius: 999px;
    box-shadow: 0 10px 22px rgba(255, 158, 200, 0.18);
}
.donut-value { font-size: 30px; font-weight: 800; color: #e85a8c; font-variant-numeric: tabular-nums; }
.donut-label { margin-top: -22px; color: var(--muted); font-size: 13px; }
.legend { width: 100%; display: grid; gap: 10px; }
.legend-item {
    display: grid; grid-template-columns: auto 1fr auto auto; gap: 8px; align-items: center;
    padding: 8px 10px; color: var(--muted); background: rgba(255, 245, 250, 0.8);
    border: 1px solid #ffe0ec; border-radius: 14px;
}
.legend-item strong, .legend-item em { color: var(--text); font-style: normal; font-variant-numeric: tabular-nums; }
.legend-dot { width: 12px; height: 12px; border-radius: 999px; box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.8); }
.legend-prod { background: #9fd4ff; }
.legend-test { background: #ffb4c8; }
.bar-chart { display: grid; gap: 13px; }
.bar-row { display: grid; grid-template-columns: 98px minmax(90px, 1fr) 78px 52px; gap: 10px; align-items: center; }
.bar-name, .bar-value, .bar-ratio { font-variant-numeric: tabular-nums; }
.bar-name { overflow: hidden; color: #5a3a4a; text-overflow: ellipsis; white-space: nowrap; }
.bar-track { height: 12px; overflow: hidden; background: #ffe9f1; border-radius: 999px; box-shadow: inset 0 1px 2px rgba(255, 143, 191, 0.15); }
.bar-fill { height: 100%; background: linear-gradient(90deg, #ffc2d9, #ff8fbf); border-radius: inherit; }
.bar-fill-primary { background: linear-gradient(90deg, #ffb4c8, #ff8fab 55%, #ffc9a3); }
.bar-fill-file { background: linear-gradient(90deg, #9be7c4, #9fd4ff); }
.bar-value, .bar-ratio { text-align: right; color: #5a3a4a; }
.file-bar-row { grid-template-columns: minmax(120px, 1.4fr) auto minmax(90px, 1fr) 72px; }
.file-label { min-width: 0; }
.file-name, .file-path { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-name { color: #4a3040; font-weight: 700; }
.file-path { margin-top: 2px; color: var(--muted); font-size: 12px; }
.insights { margin-top: 18px; padding: 20px; }
.section-title { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; margin-bottom: 16px; }
.insight-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
.insight-card {
    padding: 16px; background: #fff7fb; border: 2px solid #ffd6e7; border-radius: 22px;
    box-shadow: 0 8px 18px rgba(255, 182, 193, 0.14); transition: transform 160ms ease;
}
.insight-card:hover { transform: translateY(-2px); }
.insight-label { color: var(--muted); font-size: 13px; font-weight: 650; }
.insight-value { margin-top: 8px; font-size: 23px; font-weight: 800; color: #4a3040; font-variant-numeric: tabular-nums; }
.insight-card p { margin: 10px 0 0; color: #7a5a68; line-height: 1.55; }
.insight-good { border-color: #b8efd4; background: linear-gradient(165deg, #f3fff8, #e8fbf1); }
.insight-watch { border-color: #ffd2b5; background: linear-gradient(165deg, #fff8f1, #ffefdf); }
.insight-risk { border-color: #ffc1d9; background: linear-gradient(165deg, #fff5f8, #ffe4ef); }
.insight-neutral { border-color: #b9e0ff; background: linear-gradient(165deg, #f5fbff, #e8f5ff); }
.report-section { margin-top: 18px; padding: 20px; }
.table-wrap { overflow-x: auto; border: 2px solid #ffe0ec; border-radius: 18px; background: #fffafc; }
table { width: 100%; min-width: 0; table-layout: auto; border-collapse: collapse; }
th, td {
    padding: 11px 13px; border-bottom: 1px solid #ffe6f0; text-align: center; vertical-align: middle;
    white-space: normal; overflow-wrap: anywhere; word-break: break-word; font-variant-numeric: tabular-nums;
}
th { color: #7a4a62; background: linear-gradient(180deg, #ffe9f2, #ffdceb); font-weight: 700; }
tbody tr:hover { background: #fff3f8; }
tr:last-child td { border-bottom: none; }
.center { text-align: center; }
.path { min-width: 0; line-height: 1.45; }
.badge {
    display: inline-flex; align-items: center; justify-content: center; min-width: 46px;
    padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 800; line-height: 1.2;
    letter-spacing: 0; box-shadow: 0 4px 10px rgba(255, 158, 200, 0.12);
}
.badge-test { color: #c45c2a; background: #ffe8d6; border: 1px solid #ffc9a3; }
.badge-prod { color: #3b82c4; background: #dff0ff; border: 1px solid #9fd4ff; }
.badge-risk { color: #d63b6a; background: #ffe0ec; border: 1px solid #ffb4c8; }
.badge-watch { color: #d07a2e; background: #fff0dd; border: 1px solid #ffd2b5; }
.badge-ok { color: #2f9d6a; background: #d9f8e8; border: 1px solid #9be7c4; }
.gate-banner { margin-top: 18px; padding: 16px 18px; border-radius: 24px; border: 2px solid #ffd6e7; background: #fff7fb; box-shadow: var(--shadow-soft); }
.gate-banner.gate-pass { border-color: #b8efd4; background: linear-gradient(165deg, #f3fff8, #e8fbf1); }
.gate-banner.gate-fail { border-color: #ffc1d9; background: linear-gradient(165deg, #fff5f8, #ffe4ef); }
.gate-banner h2 { margin: 0 0 8px; font-size: 18px; }
.gate-banner ul { margin: 0; padding-left: 18px; }
.gate-banner li { margin: 4px 0; color: #334155; }
.empty-note { padding: 14px; color: var(--muted); background: #f8fafc; border: 1px dashed var(--line); border-radius: 12px; }
.daily-summary-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; margin: 14px 0 18px; }
.daily-stat-card {
    padding: 14px 16px; border-radius: 18px; border: 2px solid #ffd6e7;
    background: linear-gradient(165deg, rgba(255, 255, 255, 0.96), rgba(255, 248, 252, 0.94));
}
.daily-stat-label { color: var(--muted); font-size: 13px; font-weight: 650; }
.daily-stat-value { margin-top: 6px; font-size: 24px; font-weight: 800; font-variant-numeric: tabular-nums; }
.daily-stat-note { margin-top: 6px; color: var(--muted); font-size: 12px; }
.daily-stat-add { border-color: #b8efd4; background: linear-gradient(165deg, #f3fff8, #e8fbf1); }
.daily-stat-del { border-color: #ffc1d9; background: linear-gradient(165deg, #fff5f8, #ffe4ef); }
.daily-stat-net { border-color: #b9e0ff; background: linear-gradient(165deg, #f5fbff, #e8f5ff); }
.daily-bars { display: grid; gap: 10px; margin-bottom: 18px; }
.daily-bar-row { display: grid; grid-template-columns: 108px minmax(140px, 1fr) 210px; gap: 12px; align-items: center; }
.daily-date { color: #5a3a4a; font-weight: 700; font-variant-numeric: tabular-nums; }
.daily-tracks { display: grid; gap: 4px; }
.daily-track { height: 8px; overflow: hidden; border-radius: 999px; background: #fff0f6; }
.daily-bar-add { height: 100%; border-radius: inherit; background: linear-gradient(90deg, #7dd3b0, #48bb78); }
.daily-bar-del { height: 100%; border-radius: inherit; background: linear-gradient(90deg, #ffb4c8, #e85a8c); }
.daily-nums { display: flex; justify-content: flex-end; gap: 10px; font-size: 13px; font-weight: 700; font-variant-numeric: tabular-nums; }
.diff-pos { color: #1f8a5b; }
.diff-neg { color: #d63b6a; }
.diff-zero { color: var(--muted); }
.daily-note { margin: 0 0 14px; padding: 10px 14px; border-radius: 14px; background: #fff8f1; border: 1px solid #ffd2b5; color: #7a4a2a; font-size: 13px; }
.daily-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 14px; }
.daily-chip-group { display: inline-flex; flex-wrap: wrap; gap: 6px; }
.daily-chip, .daily-toggle-btn, .daily-more-btn {
    padding: 6px 12px; border-radius: 999px; border: 1px solid #f3c4d9; background: #fffafc;
    color: #6b4356; font-size: 13px; font-weight: 600; cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.daily-chip:hover, .daily-toggle-btn:hover, .daily-more-btn:hover { background: #ffeef6; border-color: #ff9ec8; }
.daily-chip.active { background: linear-gradient(135deg, #ff9ec8, #ff7eb3); border-color: #ff7eb3; color: #ffffff; }
.daily-select, .daily-date-input {
    padding: 6px 10px; border-radius: 12px; border: 1px solid #f3c4d9; background: #ffffff;
    color: #4a3040; font-size: 13px; font-family: inherit;
}
.daily-control-label { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; font-weight: 600; }
.daily-body.is-collapsed { display: none; }
.daily-more-wrap { display: flex; justify-content: center; margin: -6px 0 16px; }
/* 复刻 patmail-extension WDatePicker 卡哇伊粉色日历组件 */
.w-date-picker { display: inline-flex; align-items: center; min-width: 0; }
.w-date-picker .Wdate {
    width: 128px; min-width: 0; padding: 5px 26px 5px 10px;
    border: 1px solid #ffd0e4; border-radius: 10px;
    background: #fff url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 16 16'%3E%3Crect x='2' y='3.2' width='12' height='11' rx='3.2' fill='%23fff0f6' stroke='%23ff7fb0' stroke-width='1.3'/%3E%3Cpath d='M2.4 6.6h11.2' stroke='%23ff7fb0' stroke-width='1.3' stroke-linecap='round'/%3E%3Cpath d='M5.4 1.8v2.4M10.6 1.8v2.4' stroke='%23ff7fb0' stroke-width='1.3' stroke-linecap='round'/%3E%3Ccircle cx='5.6' cy='9.6' r='1' fill='%23ff7fb0'/%3E%3Ccircle cx='8.2' cy='9.6' r='1' fill='%23ff7fb0'/%3E%3Ccircle cx='10.8' cy='9.6' r='1' fill='%23ff7fb0'/%3E%3Ccircle cx='5.6' cy='12' r='1' fill='%23ffc0da'/%3E%3Ccircle cx='8.2' cy='12' r='1' fill='%23ffc0da'/%3E%3C/svg%3E") no-repeat right 8px center;
    font-size: 12.5px; line-height: 1.6; color: #4a3346; outline: none; font-family: inherit;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.w-date-picker .Wdate::placeholder { color: #e792b4; }
.w-date-picker .Wdate:hover { border-color: #ffb3d1; }
.w-date-picker .Wdate:focus { border-color: #ff7fb0; box-shadow: 0 0 0 3px rgba(255, 127, 176, 0.16); }
.wdate-panel {
    position: fixed; z-index: 1200; width: 224px; box-sizing: border-box;
    background: #fff; border: 1px solid #ffd0e4; border-radius: 14px;
    box-shadow: 0 10px 26px rgba(255, 105, 168, 0.22);
    font-size: 12px; color: #4a3346; user-select: none; overflow: hidden;
}
.wdate-head {
    display: flex; align-items: center; justify-content: space-between; gap: 2px;
    padding: 7px 8px; background: linear-gradient(180deg, #fff0f6, #ffe4ef);
    border-bottom: 1px solid #ffd6e8;
}
.wdate-title { flex: 1; text-align: center; font-weight: 700; color: #e24b84; letter-spacing: 0.5px; }
.wdate-btn {
    width: 22px; height: 22px; display: inline-flex; align-items: center; justify-content: center;
    border-radius: 999px; color: #e24b84; cursor: pointer; text-decoration: none;
    font-weight: 700; transition: background 0.15s ease;
}
.wdate-btn:hover { background: #ffd6e8; }
.wdate-grid { width: 100%; border-collapse: collapse; table-layout: fixed; padding: 2px 6px 4px; }
.wdate-grid tbody tr:hover { background: transparent; }
.wdate-grid th {
    padding: 5px 0 3px; font-weight: 600; color: #e792b4;
    background: transparent; border-bottom: none;
}
.wdate-grid td { padding: 1px 0; text-align: center; border-bottom: none; background: transparent; }
.wdate-grid td a {
    display: block; margin: 1px 3px; padding: 4px 0; border-radius: 999px;
    color: #4a3346; cursor: pointer; text-decoration: none;
    transition: background 0.12s ease, color 0.12s ease;
}
.wdate-grid td a:hover { background: #fff0f6; color: #e24b84; }
.wdate-grid td a.is-weekend { color: #ff8fb6; }
.wdate-grid td a.is-other { color: #e9c3d3; }
.wdate-grid td a.is-today { color: #e24b84; font-weight: 700; box-shadow: inset 0 0 0 1px #ffb3d1; }
.wdate-grid td a.is-selected { background: #ff7fb0; color: #fff; box-shadow: 0 3px 8px rgba(255, 127, 176, 0.4); }
.wdate-grid td a.is-disabled { color: #ecd7e1; cursor: not-allowed; background: none; box-shadow: none; }
.wdate-foot {
    display: flex; justify-content: space-between; gap: 6px;
    padding: 7px 10px 9px; background: #fff7fa; border-top: 1px solid #ffe4ef;
}
.wdate-foot a {
    padding: 3px 12px; border: 1px solid #ffd0e4; border-radius: 999px;
    background: #fff; color: #e24b84; cursor: pointer; text-decoration: none;
    font-weight: 600; transition: background 0.15s ease, color 0.15s ease;
}
.wdate-foot a:hover { background: #fff0f6; }
.wdate-foot a:last-child { background: #ff7fb0; border-color: #ff7fb0; color: #fff; }
.wdate-foot a:last-child:hover { background: #ff5c9a; }
/* 复刻 patmail-extension ThemeSelect 卡哇伊粉色下拉组件 */
.theme-select { display: inline-block; max-width: 100%; vertical-align: middle; }
.theme-select-trigger {
    display: flex; align-items: center; gap: 8px; width: 100%; min-width: 136px; height: 32px;
    border: 1px solid #ffd0e4; border-radius: 10px; background: #fff; color: #4a3346;
    padding: 0 10px; text-align: left; font-family: inherit; font-size: 12.5px; cursor: pointer;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.theme-select-trigger:hover { border-color: #ffb3d0; background: #fff; }
.theme-select-trigger.is-open { border-color: #ff4f93; box-shadow: 0 0 0 3px #ffe4ef; }
.theme-select-trigger:focus-visible { outline: 2px solid #9b3060; outline-offset: 1px; }
.theme-select-trigger:active { background: #fff7fb; }
.theme-select-value { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; }
.theme-select-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.theme-select-chevron { width: 12px; height: 12px; flex: none; color: #c9a0b4; transition: transform 0.15s ease; }
.theme-select-trigger.is-open .theme-select-chevron { transform: rotate(180deg); color: #ff4f93; }
.theme-select-menu {
    position: fixed; z-index: 1200; margin: 0; padding: 6px; overflow-x: hidden; overflow-y: auto; list-style: none;
    max-height: 260px; border: 1px solid #ffd0e4; border-radius: 12px; background: #fff; color: #4a3346;
    box-shadow: 0 12px 32px rgba(255, 160, 198, 0.35);
    font: 12.5px/1.4 "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
}
.theme-select-menu [role="option"] {
    display: flex; align-items: center; gap: 8px; min-height: 32px; border-radius: 8px;
    padding: 6px 10px; cursor: pointer; white-space: nowrap; transition: background 0.12s ease, color 0.12s ease;
}
.theme-select-menu [role="option"].is-active { background: #fff0f6; color: #e24b84; }
.theme-select-menu [role="option"].is-selected { background: #ffe4ef; color: #ff3f86; font-weight: 700; }
/* 顶部卡哇伊分段 Tab 栏 */
.report-tabs {
    display: flex; flex-wrap: wrap; align-items: center; gap: 10px;
    margin-top: 18px; padding: 8px;
    background: linear-gradient(165deg, rgba(255, 255, 255, 0.94), rgba(255, 245, 250, 0.92));
    border: 2px solid #ffd6e7; border-radius: 22px; box-shadow: var(--shadow-soft);
}
.report-tab {
    display: inline-flex; align-items: center; gap: 8px; padding: 10px 18px;
    border: 1px solid transparent; border-radius: 16px; background: transparent;
    color: #6b4356; font-family: inherit; font-size: 14px; font-weight: 700;
    cursor: pointer; transition: background 0.16s ease, color 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease;
}
.report-tab:hover { background: #fff0f6; color: #d63b6a; border-color: #ffd0e4; }
.report-tab.is-active {
    background: linear-gradient(135deg, #ff9ec8, #ff7eb3); color: #ffffff;
    border-color: #ff7eb3; box-shadow: 0 8px 18px rgba(255, 126, 179, 0.32);
}
.report-tab-badge {
    display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px;
    background: #ffe4ef; color: #d63b6a; font-size: 11.5px; font-weight: 800; font-variant-numeric: tabular-nums;
}
.report-tab.is-active .report-tab-badge { background: rgba(255, 255, 255, 0.26); color: #ffffff; }
.tab-panel.is-hidden { display: none; }
/* 工作区未提交可展开面板 */
.wt-box { margin: 0 0 16px; border: 1.5px solid #ffd2b5; border-radius: 16px; background: linear-gradient(165deg, #fffaf5, #fff3e8); overflow: hidden; }
.wt-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 14px; color: #7a4a2a; font-size: 13px; }
.wt-toggle-btn {
    padding: 4px 12px; border: 1px solid #ffc9a3; border-radius: 999px; background: #fff;
    color: #c45c2a; font-family: inherit; font-size: 12px; font-weight: 700; cursor: pointer;
}
.wt-toggle-btn:hover { background: #ffe8d6; }
.wt-files-wrap { padding: 0 12px 12px; }
.wt-files-wrap.is-collapsed { display: none; }
.wt-files-wrap table { background: #fff; border-radius: 12px; overflow: hidden; font-size: 12.5px; }
.wt-files-wrap th, .wt-files-wrap td { padding: 7px 10px; }
/* 每日开发复盘可视化卡片网格 */
.daily-viz-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin: 16px 0 20px; }
.viz-card {
    padding: 16px 18px; border: 2px solid #ffe0ec; border-radius: 22px;
    background: linear-gradient(165deg, rgba(255, 255, 255, 0.98), rgba(255, 249, 252, 0.95));
    box-shadow: 0 6px 18px rgba(255, 182, 193, 0.14); min-width: 0;
}
.viz-card-full { grid-column: 1 / -1; }
.viz-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
.viz-head h3 { margin: 0; font-size: 15.5px; color: #5a3a4a; }
.viz-sub { margin: 3px 0 0; color: var(--muted); font-size: 12px; }
.viz-tabs { display: inline-flex; gap: 4px; padding: 3px; border-radius: 999px; background: #fff0f6; border: 1px solid #ffd6e7; }
.viz-tab {
    padding: 4px 10px; border: none; border-radius: 999px; background: transparent;
    color: #8b5a70; font-family: inherit; font-size: 12px; font-weight: 700; cursor: pointer;
}
.viz-tab.is-active { background: #ff8fbf; color: #fff; }
/* 热力图 & 累计曲线 SVG */
.heatmap-scroll { overflow-x: auto; padding-bottom: 4px; }
.heatmap-svg { display: block; min-width: 420px; height: auto; }
.hm-cell { cursor: pointer; transition: opacity 0.12s ease, stroke 0.12s ease; }
.hm-cell:hover { stroke: #d63b6a; stroke-width: 1.5; }
.heatmap-legend { display: flex; align-items: center; justify-content: flex-end; gap: 6px; margin-top: 8px; color: var(--muted); font-size: 11.5px; }
.hm-swatch { display: inline-block; width: 12px; height: 12px; border-radius: 3px; }
.cum-svg { display: block; width: 100%; height: auto; }
.cum-dot { cursor: pointer; transition: r 0.12s ease; }
.cum-dot:hover { r: 6; }
.svg-tooltip {
    position: fixed; z-index: 1400; pointer-events: none; max-width: 280px;
    padding: 8px 11px; border-radius: 10px; background: rgba(74, 48, 64, 0.94);
    color: #fff; font-size: 12px; line-height: 1.5; box-shadow: 0 8px 24px rgba(74, 48, 64, 0.25);
    opacity: 0; transition: opacity 0.1s ease; font-variant-numeric: tabular-nums;
}
.svg-tooltip.is-visible { opacity: 1; }
/* 模块分布 / 高产时段 / 提交类型 */
.mod-diff-list { display: grid; gap: 9px; }
.mod-diff-row { display: grid; grid-template-columns: minmax(90px, 128px) minmax(60px, 1fr) 150px; gap: 10px; align-items: center; font-size: 12.5px; }
.mod-diff-name { color: #5a3a4a; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mod-diff-nums { display: flex; justify-content: flex-end; gap: 8px; font-weight: 700; font-variant-numeric: tabular-nums; }
.rhythm-meta-top { display: flex; justify-content: flex-start; padding-left: 2px; margin-bottom: 10px; }
.rhythm-yunit { font-size: 11px; color: #9c7388; font-weight: 600; line-height: 1; }
.rhythm-wrap { display: flex; align-items: flex-start; gap: 8px; }
.rhythm-yaxis {
    position: relative; width: 38px; flex: 0 0 38px; height: 210px;
    color: #9c7388; font-size: 10.5px; text-align: right; font-variant-numeric: tabular-nums;
}
.rhythm-ytick { position: absolute; right: 2px; transform: translateY(-50%); line-height: 1; white-space: nowrap; }
.rhythm-main { flex: 1; min-width: 0; }
.rhythm-plot { position: relative; height: 210px; }
.rhythm-grid { position: absolute; inset: 0; pointer-events: none; }
.rhythm-grid-line { position: absolute; left: 0; right: 0; border-top: 1px dashed #f5d8e5; }
.rhythm-grid-line.is-zero { border-top-style: solid; border-top-color: #f0cde0; }
.rhythm-bars { position: relative; z-index: 1; display: flex; align-items: flex-end; gap: 4px; height: 100%; padding: 0 4px; }
.rhythm-col { flex: 1; min-width: 0; height: 100%; display: flex; align-items: flex-end; justify-content: center; cursor: pointer; }
.rhythm-bar {
    width: 100%; max-width: 26px; min-height: 2px; border-radius: 6px 6px 2px 2px;
    background: linear-gradient(180deg, #ffb4c8, #ffd6e7);
    transition: background 0.14s ease, transform 0.14s ease, box-shadow 0.14s ease;
}
.rhythm-col.is-empty .rhythm-bar { background: #f8e4ee; min-height: 2px; }
.rhythm-col.is-peak .rhythm-bar { background: linear-gradient(180deg, #ff5c9a, #ff9ec8); box-shadow: 0 4px 10px rgba(255, 92, 154, 0.28); }
.rhythm-col:hover .rhythm-bar {
    background: linear-gradient(180deg, #ff6fa8, #ffb3d2);
    box-shadow: 0 5px 12px rgba(255, 111, 168, 0.30);
    transform: translateY(-2px);
}
.rhythm-col.is-empty:hover .rhythm-bar { background: #f1cadc; box-shadow: none; transform: none; }
.rhythm-col.is-peak:hover .rhythm-bar {
    background: linear-gradient(180deg, #e83e82, #ff7db3);
    box-shadow: 0 6px 16px rgba(232, 62, 130, 0.36);
    transform: translateY(-2px);
}
.rhythm-xaxis { display: flex; gap: 4px; padding: 6px 4px 0; }
.rhythm-xlabel {
    flex: 1; min-width: 0; text-align: center; color: var(--muted);
    font-size: 10.5px; white-space: nowrap; font-variant-numeric: tabular-nums;
    transition: color 0.12s ease;
}
.rhythm-xlabel.is-active { color: #d63b6a; font-weight: 700; }
.rhythm-summary {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px;
    margin-top: 14px; padding: 10px 14px; border-radius: 14px;
    background: #fff5f9; border: 1px solid #ffe0ec;
    font-size: 12px; color: #7a5266; font-variant-numeric: tabular-nums;
}
.rhythm-stat strong { color: #d63b6a; font-weight: 700; }
.type-stack { display: flex; width: 100%; height: 16px; border-radius: 999px; overflow: hidden; background: #fff0f6; margin-bottom: 12px; }
.type-seg { height: 100%; }
.type-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
.type-card {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 9px 12px; border: 1px solid #ffe0ec; border-radius: 14px; background: #fff;
    font-size: 12.5px; font-variant-numeric: tabular-nums;
}
.type-pill {
    display: inline-flex; align-items: center; padding: 2px 9px; border-radius: 999px;
    font-size: 11.5px; font-weight: 800; line-height: 1.4; white-space: nowrap;
}
.type-feat { background: #e3f8ee; color: #1f8a5b; }
.type-fix { background: #ffe4ef; color: #d63b6a; }
.type-refactor { background: #efe4ff; color: #6d41b8; }
.type-test { background: #dff0ff; color: #2d6eb0; }
.type-docs { background: #fff3db; color: #b56f18; }
.type-chore { background: #f1f5f9; color: #475569; }
.type-ci-build { background: #e0f2fe; color: #0369a1; }
.type-other { background: #fae8ff; color: #9333ea; }
/* 可点击下钻的每日条形图与表格行 */
.daily-bar-row.is-clickable { cursor: pointer; padding: 4px 8px; margin: 0 -8px; border-radius: 12px; transition: background 0.12s ease; }
.daily-bar-row.is-clickable:hover { background: #fff0f6; }
#daily-table-wrap tbody tr { cursor: pointer; transition: background 0.12s ease; }
#daily-table-wrap tbody tr:hover { background: #ffeef6; }
.daily-click-hint { margin: 0 0 10px; color: var(--muted); font-size: 12px; }
/* 右侧单日下钻抽屉 */
.drawer-backdrop {
    position: fixed; inset: 0; z-index: 1300; background: rgba(74, 48, 64, 0.34);
    backdrop-filter: blur(2px); opacity: 0; pointer-events: none; transition: opacity 0.18s ease;
}
.drawer-backdrop.is-open { opacity: 1; pointer-events: auto; }
.day-drawer {
    position: fixed; top: 0; right: 0; z-index: 1310; height: 100vh; width: min(680px, 95vw);
    display: flex; flex-direction: column; background: #fffafc; border-left: 2px solid #ffd6e7;
    box-shadow: -12px 0 36px rgba(255, 130, 185, 0.24);
    transform: translateX(100%); transition: transform 0.22s ease;
}
.day-drawer.is-open { transform: translateX(0); }
.drawer-head {
    display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
    padding: 18px 20px; border-bottom: 1.5px solid #ffe0ec;
    background: linear-gradient(180deg, #fff0f6, #fffafc);
}
.drawer-head h3 { margin: 0; font-size: 19px; color: #5a3a4a; }
.drawer-sub { margin: 4px 0 0; font-size: 12.5px; color: var(--muted); }
.drawer-close {
    width: 34px; height: 34px; flex: none; border: 1px solid #ffd0e4; border-radius: 999px;
    background: #fff; color: #d63b6a; font-size: 18px; line-height: 1; cursor: pointer;
}
.drawer-close:hover { background: #ffe4ef; }
.drawer-body { flex: 1; overflow-y: auto; padding: 16px 20px 28px; }
.drawer-kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 16px; }
.drawer-kpi { padding: 10px 12px; border: 1px solid #ffe0ec; border-radius: 14px; background: #fff; text-align: center; }
.drawer-kpi-label { font-size: 11.5px; color: var(--muted); }
.drawer-kpi-val { margin-top: 4px; font-size: 17px; font-weight: 800; font-variant-numeric: tabular-nums; }
.drawer-section-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin: 16px 0 10px; }
.drawer-section-head h4 { margin: 0; font-size: 14px; color: #5a3a4a; }
.drawer-commit-list { display: grid; gap: 10px; }
.drawer-commit { border: 1.5px solid #ffe0ec; border-radius: 14px; background: #fff; overflow: hidden; }
.drawer-commit-head {
    width: 100%; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px;
    border: none; background: transparent; color: #4a3040; font-family: inherit; font-size: 13px;
    text-align: left; cursor: pointer; transition: background 0.12s ease;
}
.drawer-commit-head:hover { background: #fff5f9; }
.drawer-commit-time { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
.drawer-commit-sha { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; padding: 1px 6px; border-radius: 6px; background: #fff0f6; color: #c44b7e; }
.drawer-commit-subj { flex: 1; min-width: 160px; font-weight: 600; color: #4a3040; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.drawer-commit-meta { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 700; font-variant-numeric: tabular-nums; }
.drawer-commit-files { display: none; border-top: 1px solid #ffeaf2; background: #fffafd; padding: 6px 10px; }
.drawer-commit.is-expanded .drawer-commit-files { display: block; }
.drawer-file-row {
    display: grid; grid-template-columns: minmax(0, 1fr) auto 108px; gap: 8px; align-items: center;
    padding: 5px 4px; border-bottom: 1px dashed #ffe4ef; font-size: 12px;
}
.drawer-file-row:last-child { border-bottom: none; }
.drawer-file-path { overflow-wrap: anywhere; color: #5a3a4a; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; }
.drawer-file-mod { color: var(--muted); font-size: 11px; white-space: nowrap; }
.drawer-file-nums { display: flex; justify-content: flex-end; gap: 8px; font-weight: 700; font-variant-numeric: tabular-nums; white-space: nowrap; }
@media (max-width: 960px) {
    .daily-viz-grid { grid-template-columns: 1fr; }
    .mod-diff-row { grid-template-columns: 100px 1fr 130px; }
}
@media (max-width: 600px) {
    .drawer-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .drawer-file-row { grid-template-columns: 1fr auto; }
    .drawer-file-mod { display: none; }
}
@media (max-width: 1100px) {
    .hero, .dashboard-grid, .metrics, .insight-grid, .daily-summary-grid { grid-template-columns: 1fr 1fr; }
    .hero-stat { align-self: stretch; }
}
@media (max-width: 720px) {
    .page { width: min(100% - 28px, 1280px); margin: 0 auto; padding: 20px 0 32px; }
    .hero, .dashboard-grid, .metrics, .insight-grid, .daily-summary-grid { grid-template-columns: 1fr; }
    .daily-bar-row { grid-template-columns: 1fr; gap: 6px; }
    .daily-nums { justify-content: flex-start; }
    .daily-toolbar { align-items: stretch; }
    .hero { padding: 24px; }
    .hero-path, .hero-repository { width: 100%; border-radius: 14px; }
    .bar-row, .file-bar-row { grid-template-columns: 1fr; gap: 7px; }
    .bar-value, .bar-ratio { text-align: left; }
    .section-title { display: block; }
}
@media print {
    html, body { background: #ffffff; background-image: none; }
    .hero, .metric-card, .chart-card, .insights, .report-section { box-shadow: none; }
    .report-refresh-controls, .refresh-toast { display: none !important; }
}
/* 顶部粘性 Tab 栏与实时刷新按钮 */
.report-tabs {
    position: sticky; top: 10px; z-index: 100;
    backdrop-filter: blur(14px);
}
.report-refresh-controls {
    margin-left: auto; display: inline-flex; align-items: center; gap: 10px;
}
.refresh-meta {
    display: inline-flex; align-items: center; gap: 6px;
    font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap;
}
.refresh-dot {
    width: 8px; height: 8px; border-radius: 999px; background: #94a3b8;
    box-shadow: 0 0 0 3px rgba(148, 163, 184, 0.2); flex: none;
    transition: background 180ms ease, box-shadow 180ms ease;
}
.refresh-dot.is-live { background: #2f9d6a; box-shadow: 0 0 0 3px rgba(47, 157, 106, 0.2); }
.refresh-dot.is-busy { background: #ff7eb3; box-shadow: 0 0 0 3px rgba(255, 126, 179, 0.28); animation: dot-pulse 1s ease-in-out infinite; }
.refresh-dot.is-offline { background: #e09145; box-shadow: 0 0 0 3px rgba(224, 145, 69, 0.22); }
@keyframes dot-pulse {
    0%, 100% { transform: scale(1); opacity: 1; }
    50% { transform: scale(1.28); opacity: 0.72; }
}
.refresh-btn {
    display: inline-flex; align-items: center; gap: 7px; padding: 8px 15px;
    border: 1.5px solid #ff9ec8; border-radius: 999px;
    background: linear-gradient(135deg, #fff0f6, #ffe0ec);
    color: #c43a74; font-family: inherit; font-size: 13px; font-weight: 700;
    cursor: pointer; white-space: nowrap;
    box-shadow: 0 4px 12px rgba(255, 126, 179, 0.18);
    transition: transform 160ms ease, box-shadow 160ms ease, background 160ms ease, border-color 160ms ease, opacity 160ms ease;
}
.refresh-btn:hover:not(:disabled) {
    background: linear-gradient(135deg, #ff9ec8, #ff7eb3);
    border-color: #ff6aa8; color: #ffffff;
    transform: translateY(-1px);
    box-shadow: 0 8px 18px rgba(255, 126, 179, 0.34);
}
.refresh-btn:active:not(:disabled) { transform: translateY(0) scale(0.98); }
.refresh-btn:focus-visible { outline: 2px solid #d63b6a; outline-offset: 2px; }
.refresh-btn:disabled, .refresh-btn.is-busy {
    opacity: 0.88; cursor: wait;
    background: linear-gradient(135deg, #ff9ec8, #ff7eb3);
    border-color: #ff7eb3; color: #ffffff;
}
.refresh-icon { width: 15px; height: 15px; flex: none; }
.refresh-btn.is-busy .refresh-icon { animation: refresh-spin 0.85s linear infinite; }
@keyframes refresh-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
/* 增量变更动画 */
.bar-fill, .daily-bar-add, .daily-bar-del, .rhythm-bar {
    transition: width 550ms cubic-bezier(0.22, 1, 0.36, 1), height 420ms cubic-bezier(0.22, 1, 0.36, 1);
}
.hero-stat-value, .metric-value, .daily-stat-value { position: relative; }
.delta-pill {
    position: absolute; top: 10px; right: 12px; z-index: 5;
    display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px;
    font-size: 11.5px; font-weight: 800; line-height: 1.3; font-variant-numeric: tabular-nums;
    pointer-events: none; animation: delta-pop-fade 2.4s cubic-bezier(0.22, 1, 0.36, 1) forwards;
}
.hero-stat .delta-pill { top: 14px; right: 16px; }
.delta-pill.is-up { background: #d9f8e8; color: #167a4e; border: 1px solid #8ae0b8; box-shadow: 0 4px 10px rgba(47, 157, 106, 0.22); }
.delta-pill.is-down { background: #ffe0ec; color: #c43263; border: 1px solid #ffadc9; box-shadow: 0 4px 10px rgba(214, 59, 106, 0.22); }
@keyframes delta-pop-fade {
    0% { opacity: 0; transform: translateY(8px) scale(0.84); }
    14% { opacity: 1; transform: translateY(0) scale(1.04); }
    28% { transform: translateY(0) scale(1); }
    72% { opacity: 1; transform: translateY(-4px); }
    100% { opacity: 0; transform: translateY(-16px); }
}
.is-flash-up { animation: card-flash-up 1.15s ease-out; }
.is-flash-down { animation: card-flash-down 1.15s ease-out; }
@keyframes card-flash-up {
    0% { box-shadow: 0 0 0 0 rgba(72, 187, 120, 0.48), var(--shadow-soft); }
    35% { box-shadow: 0 0 0 6px rgba(72, 187, 120, 0.16), var(--shadow-soft); }
    100% { box-shadow: 0 0 0 0 rgba(72, 187, 120, 0), var(--shadow-soft); }
}
@keyframes card-flash-down {
    0% { box-shadow: 0 0 0 0 rgba(232, 90, 140, 0.45), var(--shadow-soft); }
    35% { box-shadow: 0 0 0 6px rgba(232, 90, 140, 0.16), var(--shadow-soft); }
    100% { box-shadow: 0 0 0 0 rgba(232, 90, 140, 0), var(--shadow-soft); }
}
.cell-changed-up { animation: cell-flash-up 1.3s ease-out; }
.cell-changed-down { animation: cell-flash-down 1.3s ease-out; }
@keyframes cell-flash-up {
    0% { background-color: rgba(125, 211, 176, 0.42); color: #136c46; }
    100% { background-color: transparent; }
}
@keyframes cell-flash-down {
    0% { background-color: rgba(255, 180, 200, 0.48); color: #b52a59; }
    100% { background-color: transparent; }
}
.row-enter { animation: row-slide-in 420ms cubic-bezier(0.22, 1, 0.36, 1) both; }
@keyframes row-slide-in {
    from { opacity: 0; transform: translateY(-6px); background-color: rgba(255, 224, 236, 0.45); }
    to { opacity: 1; transform: translateY(0); background-color: transparent; }
}
/* 刷新状态气泡 */
.refresh-toast {
    position: fixed; right: 20px; bottom: 20px; z-index: 1500;
    max-width: min(420px, calc(100vw - 32px));
    padding: 12px 16px; border-radius: 16px;
    background: rgba(255, 250, 253, 0.96); color: #4a3040;
    border: 1.5px solid #ffd0e4;
    box-shadow: 0 14px 34px rgba(255, 126, 179, 0.28);
    backdrop-filter: blur(12px);
    font-size: 13px; line-height: 1.5;
    display: flex; align-items: center; gap: 10px;
    opacity: 0; transform: translateY(14px) scale(0.96);
    pointer-events: none;
    transition: opacity 220ms ease, transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
}
.refresh-toast.is-visible { opacity: 1; transform: translateY(0) scale(1); pointer-events: auto; }
.refresh-toast.is-ok { border-color: #9be7c4; background: rgba(243, 255, 248, 0.97); }
.refresh-toast.is-warn { border-color: #ffc9a3; background: rgba(255, 249, 242, 0.97); }
.refresh-toast.is-err { border-color: #ffb4c8; background: rgba(255, 244, 248, 0.97); }
.refresh-toast-copy {
    margin-left: 6px; padding: 3px 10px; border-radius: 999px;
    border: 1px solid #ffb4c8; background: #fff; color: #c43a74;
    font-family: inherit; font-size: 12px; font-weight: 700; cursor: pointer; white-space: nowrap;
}
.refresh-toast-copy:hover { background: #ffe4ef; }
@media (max-width: 720px) {
    .report-refresh-controls { width: 100%; justify-content: space-between; margin-left: 0; padding-top: 4px; }
}
@media (prefers-reduced-motion: reduce) {
    .bar-fill, .daily-bar-add, .daily-bar-del, .rhythm-bar { transition: none !important; }
    .refresh-icon, .refresh-dot, .delta-pill, .is-flash-up, .is-flash-down, .cell-changed-up, .cell-changed-down, .row-enter { animation: none !important; }
}
"""


def render_daily_changes_section(result: dict) -> str:
    daily = result.get("daily_changes")
    if not daily:
        return ""
    days_window = int(daily.get("days") or 0)
    window_label = f"最近 {days_window} 天" if days_window > 0 else "全部历史"
    author = daily.get("author")
    subtitle = f"{window_label} Git diff +/- 与净增长趋势" + (f"（作者：{author}）" if author else "")
    today = daily.get("today") or {}
    last_7d = daily.get("last_7d") or {}
    wt = daily.get("working_tree") or {}
    total_net = int(daily.get("total_net", 0))
    today_net = int(today.get("net", 0))

    def _tone_cls(val: int) -> str:
        if val > 0:
            return "diff-pos"
        if val < 0:
            return "diff-neg"
        return "diff-zero"

    summary_html = f"""
<div class="daily-summary-grid" id="daily-summary">
<article class="daily-stat-card daily-stat-add">
<div class="daily-stat-label">累计新增 (+)</div>
<div class="daily-stat-value diff-pos">+{format_num(int(daily.get('total_added', 0)))}</div>
<div class="daily-stat-note">活跃 {daily.get('active_days', 0)} 天 · {daily.get('total_commits', 0)} 次提交</div>
</article>
<article class="daily-stat-card daily-stat-del">
<div class="daily-stat-label">累计删除 (-)</div>
<div class="daily-stat-value diff-neg">-{format_num(int(daily.get('total_deleted', 0)))}</div>
<div class="daily-stat-note">总变更 {format_num(int(daily.get('total_churn', 0)))} 行</div>
</article>
<article class="daily-stat-card daily-stat-net">
<div class="daily-stat-label">净增长 (新增 - 删除)</div>
<div class="daily-stat-value {_tone_cls(total_net)}">{format_signed_num(total_net)}</div>
<div class="daily-stat-note">近 7 天净增 {format_signed_num(int(last_7d.get('net', 0)))}</div>
</article>
<article class="daily-stat-card">
<div class="daily-stat-label">今日变更 ({escape(str(today.get('date', '-')))})</div>
<div class="daily-stat-value {_tone_cls(today_net)}">{format_signed_num(today_net)}</div>
<div class="daily-stat-note">+{format_num(int(today.get('added', 0)))} / -{format_num(int(today.get('deleted', 0)))}</div>
</article>
</div>
"""

    wt_html = ""
    if wt.get("files_changed"):
        wt_net = int(wt.get("net", 0))
        wt_files = wt.get("files") or []
        wt_rows = []
        for wf in wt_files:
            wnet = int(wf.get("net", 0))
            badge_cls = "badge-test" if wf.get("is_test") else "badge-prod"
            badge_txt = "TEST" if wf.get("is_test") else "PROD"
            wt_rows.append(
                "<tr>"
                f'<td class="drawer-file-path" style="text-align:left">{escape(str(wf.get("path", "")))}</td>'
                f'<td>{escape(str(wf.get("module", "")))}</td>'
                f'<td><span class="badge {badge_cls}">{badge_txt}</span></td>'
                f'<td class="diff-pos">+{format_num(int(wf.get("added", 0)))}</td>'
                f'<td class="diff-neg">-{format_num(int(wf.get("deleted", 0)))}</td>'
                f'<td class="{_tone_cls(wnet)}"><strong>{format_signed_num(wnet)}</strong></td>'
                "</tr>"
            )
        wt_table = (
            (
                '<div class="wt-files-wrap is-collapsed" id="wt-files-wrap">'
                '<table><thead><tr>'
                '<th style="text-align:left">文件路径</th><th>模块</th><th>类型</th><th>新增</th><th>删除</th><th>净增</th>'
                f'</tr></thead><tbody>{"".join(wt_rows)}</tbody></table></div>'
            )
            if wt_rows
            else ""
        )
        wt_toggle = (
            f'<button type="button" class="wt-toggle-btn" id="wt-toggle-btn">展开 {len(wt_rows)} 个改动文件</button>' if wt_rows else ""
        )
        wt_html = (
            '<div class="wt-box" id="daily-wt-box">'
            '<div class="wt-header">'
            f'<span>当前工作区未提交变更：<strong>{wt.get("files_changed", 0)}</strong> 个源码文件，'
            f'<span class="diff-pos">+{format_num(int(wt.get("added", 0)))}</span> / '
            f'<span class="diff-neg">-{format_num(int(wt.get("deleted", 0)))}</span>，'
            f'净增 <span class="{_tone_cls(wt_net)}"><strong>{format_signed_num(wt_net)}</strong></span>（不计入下方历史提交统计）。</span>'
            f'{wt_toggle}</div>{wt_table}</div>'
        )

    quick_buttons = [
        (7, "近 7 天"),
        (14, "近 14 天"),
        (30, "近 30 天"),
        (90, "近 90 天"),
        (0, "全部历史"),
    ]
    chip_html = "".join(
        f'<button type="button" class="daily-chip{" active" if days_window == val else ""}" data-days="{val}">{label}</button>'
        for val, label in quick_buttons
    )

    payload = build_daily_payload(result) or {}
    payload_json = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/").replace("<!--", "<\\!--")

    interactive_script = r"""
<script>
(function () {
  var dataEl = document.getElementById('daily-changes-data');
  if (!dataEl) return;
  var payload;
  try {
    payload = JSON.parse(dataEl.textContent || '{}');
  } catch (e) {
    return;
  }

  var allCommits = Array.isArray(payload.commits) ? payload.commits : [];
  var paths = Array.isArray(payload.paths) ? payload.paths : [];
  var modules = Array.isArray(payload.modules) ? payload.modules : [];
  var authorNames = Array.isArray(payload.author_names) ? payload.author_names : [];

  var TYPE_META = {
    'feat': { label: 'feat 新功能', cls: 'type-feat', color: '#48bb78' },
    'fix': { label: 'fix 修复', cls: 'type-fix', color: '#ff6b9d' },
    'refactor': { label: 'refactor 重构', cls: 'type-refactor', color: '#9f7aea' },
    'test': { label: 'test 测试', cls: 'type-test', color: '#5aa9e6' },
    'docs': { label: 'docs 文档', cls: 'type-docs', color: '#f6ad55' },
    'chore': { label: 'chore 杂项', cls: 'type-chore', color: '#94a3b8' },
    'ci/build': { label: 'ci/build 工程', cls: 'type-ci-build', color: '#38bdf8' },
    'other': { label: 'other 其他', cls: 'type-other', color: '#c084fc' }
  };
  var TYPE_ORDER = ['feat', 'fix', 'refactor', 'test', 'docs', 'ci/build', 'chore', 'other'];
  var WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  var HM_COLORS = ['#fff1f6', '#ffd6e7', '#ffaccf', '#ff7fb0', '#e83e7b'];

  var state = {
    days: Number(payload.default_days),
    from: '',
    to: '',
    author: payload.default_author || '',
    sort: 'date_desc',
    rhythmMode: 'hour',
    showAllBars: false,
    drawerDate: '',
    drawerExpandedAll: false
  };
  if (Number.isNaN(state.days) || state.days < 0) state.days = 30;

  var subtitleEl = document.getElementById('daily-subtitle');
  var summaryEl = document.getElementById('daily-summary');
  var heatmapEl = document.getElementById('daily-heatmap');
  var cumEl = document.getElementById('daily-cum-chart');
  var modDiffEl = document.getElementById('daily-module-diff');
  var rhythmEl = document.getElementById('daily-rhythm');
  var typesEl = document.getElementById('daily-commit-types');
  var barsEl = document.getElementById('daily-bars');
  var moreWrapEl = document.getElementById('daily-more-wrap');
  var tableWrapEl = document.getElementById('daily-table-wrap');
  var authorSel = document.getElementById('daily-author-select');
  var sortSel = document.getElementById('daily-sort-select');
  var fromInput = document.getElementById('daily-from');
  var toInput = document.getElementById('daily-to');
  var wtToggleBtn = document.getElementById('wt-toggle-btn');
  var wtFilesWrap = document.getElementById('wt-files-wrap');
  var tooltipEl = document.getElementById('daily-svg-tooltip');
  var drawerBackdrop = document.getElementById('daily-drawer-backdrop');
  var drawerEl = document.getElementById('daily-drawer');
  var drawerTitle = document.getElementById('daily-drawer-title');
  var drawerSub = document.getElementById('daily-drawer-sub');
  var drawerBody = document.getElementById('daily-drawer-body');
  var drawerCloseBtn = document.getElementById('daily-drawer-close');
  var chips = Array.prototype.slice.call(document.querySelectorAll('.daily-chip[data-days]'));
  var rhythmTabs = Array.prototype.slice.call(document.querySelectorAll('.viz-tab[data-rhythm]'));

  function esc(v) {
    return String(v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  function fmt(n) { return Number(n || 0).toLocaleString('en-US'); }
  function fmtSigned(n) {
    var num = Number(n || 0);
    if (num > 0) return '+' + fmt(num);
    if (num < 0) return '-' + fmt(Math.abs(num));
    return '0';
  }
  function tone(n) {
    var num = Number(n || 0);
    if (num > 0) return 'diff-pos';
    if (num < 0) return 'diff-neg';
    return 'diff-zero';
  }
  function shiftIsoDate(iso, deltaDays) {
    var parts = String(iso).split('-');
    var dt = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])));
    dt.setUTCDate(dt.getUTCDate() + deltaDays);
    return dt.getUTCFullYear() + '-' + String(dt.getUTCMonth() + 1).padStart(2, '0') + '-' + String(dt.getUTCDate()).padStart(2, '0');
  }
  function isoWeekday(iso) {
    var parts = String(iso).split('-');
    var dt = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])));
    return (dt.getUTCDay() + 6) % 7;
  }
  function authorName(idx) {
    return authorNames[idx] || 'Unknown';
  }
  function matchesAuthor(c) {
    if (!state.author) return true;
    var name = authorName(c.a);
    return name === state.author || name.toLowerCase().indexOf(state.author.toLowerCase()) !== -1;
  }
  function getAuthorCommits() {
    if (!state.author) return allCommits;
    return allCommits.filter(matchesAuthor);
  }
  function getFilteredCommits(authorCommits) {
    var today = payload.today_date || '';
    return authorCommits.filter(function (c) {
      if (state.from || state.to) {
        if (state.from && c.d < state.from) return false;
        if (state.to && c.d > state.to) return false;
        return true;
      }
      if (state.days > 0 && today) {
        return c.d >= shiftIsoDate(today, -(state.days - 1));
      }
      return true;
    });
  }
  function aggregateDaily(commits) {
    var map = {};
    commits.forEach(function (c) {
      var b = map[c.d];
      if (!b) {
        b = { date: c.d, commits: 0, fileSet: {}, added: 0, deleted: 0, prod_net: 0, test_net: 0 };
        map[c.d] = b;
      }
      b.commits += 1;
      b.added += Number(c.add || 0);
      b.deleted += Number(c.del || 0);
      b.prod_net += Number(c.pn || 0);
      b.test_net += Number(c.tn || 0);
      var fl = c.f || [];
      for (var i = 0; i < fl.length; i += 1) {
        b.fileSet[fl[i][0]] = 1;
      }
    });
    return Object.keys(map).sort().reverse().map(function (d) {
      var b = map[d];
      return {
        date: d,
        commits: b.commits,
        files_changed: Object.keys(b.fileSet).length,
        added: b.added,
        deleted: b.deleted,
        net: b.added - b.deleted,
        churn: b.added + b.deleted,
        prod_net: b.prod_net,
        test_net: b.test_net
      };
    });
  }
  function sortDailyRows(rows) {
    var out = rows.slice();
    out.sort(function (a, b) {
      switch (state.sort) {
        case 'date_asc': return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0);
        case 'net_desc': return (b.net - a.net) || (a.date < b.date ? 1 : -1);
        case 'added_desc': return (b.added - a.added) || (a.date < b.date ? 1 : -1);
        case 'deleted_desc': return (b.deleted - a.deleted) || (a.date < b.date ? 1 : -1);
        case 'churn_desc': return (b.churn - a.churn) || (a.date < b.date ? 1 : -1);
        default: return a.date < b.date ? 1 : (a.date > b.date ? -1 : 0);
      }
    });
    return out;
  }

  function showTooltip(ev, html) {
    if (!tooltipEl) return;
    tooltipEl.innerHTML = html;
    tooltipEl.classList.add('is-visible');
    var x = ev.clientX + 12;
    var y = ev.clientY - 12;
    var rect = tooltipEl.getBoundingClientRect();
    if (x + rect.width > window.innerWidth - 10) x = ev.clientX - rect.width - 12;
    if (y + rect.height > window.innerHeight - 10) y = window.innerHeight - rect.height - 10;
    if (y < 10) y = 10;
    tooltipEl.style.left = x + 'px';
    tooltipEl.style.top = y + 'px';
  }
  function hideTooltip() {
    if (tooltipEl) tooltipEl.classList.remove('is-visible');
  }

  function renderHeatmap(rows, allAuthorRows) {
    if (!heatmapEl) return;
    var byDate = {};
    allAuthorRows.forEach(function (r) { byDate[r.date] = r; });
    var today = payload.today_date || '';
    var endDate = state.to || today;
    if (!endDate) {
      heatmapEl.innerHTML = '<div class="empty-note">暂无日期数据。</div>';
      return;
    }
    var startDate = state.from;
    if (!startDate) {
      if (state.days > 0) {
        startDate = shiftIsoDate(endDate, -(Math.max(state.days, 112) - 1));
      } else if (rows.length) {
        startDate = rows[rows.length - 1].date;
        var minSpan = shiftIsoDate(endDate, -111);
        if (startDate > minSpan) startDate = minSpan;
      } else {
        startDate = shiftIsoDate(endDate, -111);
      }
    }
    var maxStart = shiftIsoDate(endDate, -370);
    if (startDate < maxStart) startDate = maxStart;
    var alignStart = shiftIsoDate(startDate, -isoWeekday(startDate));
    var endAlign = shiftIsoDate(endDate, 6 - isoWeekday(endDate));

    var maxChurn = 1;
    var activeDates = [];
    for (var cur = alignStart; cur <= endAlign; cur = shiftIsoDate(cur, 1)) {
      if (cur > endDate) break;
      var rec = byDate[cur];
      if (rec && rec.churn > maxChurn) maxChurn = rec.churn;
      activeDates.push(cur);
    }

    var cellSize = 13;
    var gap = 3;
    var step = cellSize + gap;
    var padLeft = 28;
    var padTop = 20;
    var numWeeks = Math.max(1, Math.ceil(activeDates.length / 7));
    var svgW = padLeft + numWeeks * step + 8;
    var svgH = padTop + 7 * step + 6;

    var dayLabels = '';
    [['一', 0], ['三', 2], ['五', 4], ['日', 6]].forEach(function (pair) {
      dayLabels += '<text x="2" y="' + (padTop + pair[1] * step + 10) + '" fill="#8b7380" font-size="10">' + pair[0] + '</text>';
    });

    var monthLabels = '';
    var lastMonth = '';
    var cells = '';
    var idx = 0;
    for (var w = 0; w < numWeeks; w += 1) {
      for (var d = 0; d < 7; d += 1) {
        if (idx >= activeDates.length) break;
        var iso = activeDates[idx];
        idx += 1;
        var x = padLeft + w * step;
        var y = padTop + d * step;
        if (d === 0) {
          var ym = iso.slice(0, 7);
          if (ym !== lastMonth && iso.slice(8, 10) <= '07') {
            lastMonth = ym;
            monthLabels += '<text x="' + x + '" y="12" fill="#8b7380" font-size="10">' + ym.slice(5) + '月</text>';
          } else if (!lastMonth) {
            lastMonth = ym;
            monthLabels += '<text x="' + x + '" y="12" fill="#8b7380" font-size="10">' + ym.slice(5) + '月</text>';
          }
        }
        var item = byDate[iso];
        var level = 0;
        if (item && item.churn > 0) {
          var ratio = Math.sqrt(item.churn / maxChurn);
          level = ratio >= 0.78 ? 4 : (ratio >= 0.52 ? 3 : (ratio >= 0.28 ? 2 : 1));
        }
        cells += '<rect class="hm-cell" data-date="' + iso + '" data-has="' + (item ? '1' : '0') +
          '" x="' + x + '" y="' + y + '" width="' + cellSize + '" height="' + cellSize +
          '" rx="3" fill="' + HM_COLORS[level] + '" stroke="' + (item ? 'rgba(232,62,123,0.12)' : 'rgba(255,182,213,0.22)') + '" stroke-width="0.6"></rect>';
      }
    }

    var legend = '<div class="heatmap-legend"><span>少</span>' +
      HM_COLORS.map(function (c) { return '<span class="hm-swatch" style="background:' + c + '"></span>'; }).join('') +
      '<span>多</span></div>';
    heatmapEl.innerHTML =
      '<div class="heatmap-scroll"><svg class="heatmap-svg" viewBox="0 0 ' + svgW + ' ' + svgH + '" width="' + svgW + '" height="' + svgH + '">' +
      monthLabels + dayLabels + cells + '</svg></div>' + legend;

    Array.prototype.slice.call(heatmapEl.querySelectorAll('.hm-cell')).forEach(function (rect) {
      var iso = rect.getAttribute('data-date');
      var item = byDate[iso];
      rect.addEventListener('mouseenter', function (ev) {
        if (item) {
          showTooltip(ev,
            '<strong>' + esc(iso) + '</strong><br>' +
            item.commits + ' 次提交 · ' + item.files_changed + ' 文件<br>' +
            '<span style="color:#7ef0b5">+' + fmt(item.added) + '</span> / ' +
            '<span style="color:#ff94b8">-' + fmt(item.deleted) + '</span> · 净增 ' + fmtSigned(item.net) +
            '<br><span style="opacity:.8">点击查看当日提交与文件明细</span>'
          );
        } else {
          showTooltip(ev, '<strong>' + esc(iso) + '</strong><br>当日无代码变更提交');
        }
      });
      rect.addEventListener('mousemove', function (ev) {
        if (tooltipEl && tooltipEl.classList.contains('is-visible')) {
          showTooltip(ev, tooltipEl.innerHTML);
        }
      });
      rect.addEventListener('mouseleave', hideTooltip);
      rect.addEventListener('click', function () {
        if (item) openDayDrawer(iso);
      });
    });
  }

  function renderCumulativeChart(chronRows) {
    if (!cumEl) return;
    if (!chronRows.length) {
      cumEl.innerHTML = '<div class="empty-note">当前筛选范围内暂无提交记录，无法绘制累计净增曲线。</div>';
      return;
    }
    var cum = 0;
    var pts = chronRows.map(function (r) {
      cum += Number(r.net || 0);
      return { date: r.date, daily: Number(r.net || 0), cum: cum, commits: r.commits };
    });
    var minY = 0;
    var maxY = 0;
    pts.forEach(function (p) {
      if (p.cum < minY) minY = p.cum;
      if (p.cum > maxY) maxY = p.cum;
    });
    if (maxY === minY) maxY = minY + 100;
    var padTop = 18;
    var padBottom = 28;
    var padLeft = 58;
    var padRight = 20;
    var W = 860;
    var H = 220;
    var plotW = W - padLeft - padRight;
    var plotH = H - padTop - padBottom;

    function xPos(i) {
      if (pts.length === 1) return padLeft + plotW / 2;
      return padLeft + (i / (pts.length - 1)) * plotW;
    }
    function yPos(v) {
      return padTop + (1 - (v - minY) / (maxY - minY)) * plotH;
    }

    var lineD = pts.map(function (p, i) {
      return (i === 0 ? 'M' : 'L') + xPos(i).toFixed(1) + ',' + yPos(p.cum).toFixed(1);
    }).join(' ');
    var zeroY = yPos(0);
    var areaD = lineD + ' L' + xPos(pts.length - 1).toFixed(1) + ',' + zeroY.toFixed(1) +
      ' L' + xPos(0).toFixed(1) + ',' + zeroY.toFixed(1) + ' Z';

    var grid = '';
    for (var g = 0; g <= 4; g += 1) {
      var val = minY + (maxY - minY) * (g / 4);
      var gy = yPos(val);
      grid += '<line x1="' + padLeft + '" y1="' + gy.toFixed(1) + '" x2="' + (W - padRight) + '" y2="' + gy.toFixed(1) +
        '" stroke="#f5d9e6" stroke-dasharray="' + (g === 0 ? 'none' : '3,3') + '"/>' +
        '<text x="' + (padLeft - 8) + '" y="' + (gy + 4).toFixed(1) + '" text-anchor="end" fill="#8b7380" font-size="11">' + fmtSigned(Math.round(val)) + '</text>';
    }

    var xLabels = '';
    var labelCount = Math.min(pts.length, 6);
    var used = {};
    for (var k = 0; k < labelCount; k += 1) {
      var li = labelCount === 1 ? 0 : Math.round((k / (labelCount - 1)) * (pts.length - 1));
      if (used[li]) continue;
      used[li] = 1;
      xLabels += '<text x="' + xPos(li).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" fill="#8b7380" font-size="10.5">' + pts[li].date.slice(5) + '</text>';
    }

    var dots = '';
    var dotStep = pts.length > 90 ? Math.ceil(pts.length / 90) : 1;
    pts.forEach(function (p, i) {
      if (i !== 0 && i !== pts.length - 1 && i % dotStep !== 0) return;
      dots += '<circle class="cum-dot" data-idx="' + i + '" cx="' + xPos(i).toFixed(1) + '" cy="' + yPos(p.cum).toFixed(1) +
        '" r="3.6" fill="#ff5c9a" stroke="#fff" stroke-width="1.6"></circle>';
    });

    cumEl.innerHTML =
      '<svg class="cum-svg" viewBox="0 0 ' + W + ' ' + H + '">' +
      '<defs><linearGradient id="cumAreaGrad" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="#ff8fbf" stop-opacity="0.42"/>' +
      '<stop offset="100%" stop-color="#ff8fbf" stop-opacity="0.03"/>' +
      '</linearGradient></defs>' +
      grid +
      '<path d="' + areaD + '" fill="url(#cumAreaGrad)"/>' +
      '<path d="' + lineD + '" fill="none" stroke="#ff5c9a" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>' +
      xLabels + dots + '</svg>';

    Array.prototype.slice.call(cumEl.querySelectorAll('.cum-dot')).forEach(function (dot) {
      var p = pts[Number(dot.getAttribute('data-idx'))];
      if (!p) return;
      dot.addEventListener('mouseenter', function (ev) {
        showTooltip(ev,
          '<strong>' + esc(p.date) + '</strong><br>' +
          '当日净增: ' + fmtSigned(p.daily) + '（' + p.commits + ' 次提交）<br>' +
          '累计净增: <strong>' + fmtSigned(p.cum) + '</strong>'
        );
      });
      dot.addEventListener('mouseleave', hideTooltip);
      dot.addEventListener('click', function () { openDayDrawer(p.date); });
    });
  }

  function renderModuleDiff(commits) {
    if (!modDiffEl) return;
    var map = {};
    commits.forEach(function (c) {
      var fl = c.f || [];
      for (var i = 0; i < fl.length; i += 1) {
        var mod = modules[fl[i][1]] || 'other';
        var b = map[mod];
        if (!b) { b = { mod: mod, added: 0, deleted: 0, days: {} }; map[mod] = b; }
        b.added += Number(fl[i][2] || 0);
        b.deleted += Number(fl[i][3] || 0);
        b.days[c.d] = 1;
      }
    });
    var list = Object.keys(map).map(function (k) {
      var b = map[k];
      return { mod: b.mod, added: b.added, deleted: b.deleted, net: b.added - b.deleted, churn: b.added + b.deleted, days: Object.keys(b.days).length };
    }).sort(function (a, b) { return b.churn - a.churn; }).slice(0, 10);
    if (!list.length) {
      modDiffEl.innerHTML = '<div class="empty-note">当前范围内无模块变更记录。</div>';
      return;
    }
    var maxMag = Math.max.apply(null, list.map(function (x) { return Math.max(x.added, x.deleted); })) || 1;
    modDiffEl.innerHTML = '<div class="mod-diff-list">' + list.map(function (item) {
      var addW = item.added > 0 ? Math.max(item.added / maxMag * 100, 2) : 0;
      var delW = item.deleted > 0 ? Math.max(item.deleted / maxMag * 100, 2) : 0;
      return '<div class="mod-diff-row" title="' + esc(item.mod) + ' · 活跃 ' + item.days + ' 天">' +
        '<div class="mod-diff-name">' + esc(item.mod) + '</div>' +
        '<div class="daily-tracks">' +
        '<div class="daily-track"><div class="daily-bar-add" style="width:' + addW.toFixed(1) + '%"></div></div>' +
        '<div class="daily-track"><div class="daily-bar-del" style="width:' + delW.toFixed(1) + '%"></div></div>' +
        '</div>' +
        '<div class="mod-diff-nums">' +
        '<span class="diff-pos">+' + fmt(item.added) + '</span>' +
        '<span class="diff-neg">-' + fmt(item.deleted) + '</span>' +
        '<span class="' + tone(item.net) + '">' + fmtSigned(item.net) + '</span>' +
        '</div></div>';
    }).join('') + '</div>';
  }

  function niceRhythmScale(maxVal) {
    if (maxVal <= 4) {
      var top = Math.max(maxVal, 2);
      var mid = Math.round(top / 2);
      var smallTicks = top === 2 ? [2, 1, 0] : [top, mid, 0];
      return { yMax: top, ticks: smallTicks.filter(function (v, i, a) { return a.indexOf(v) === i; }) };
    }
    var rawStep = maxVal / 4;
    var pow10 = Math.pow(10, Math.floor(Math.log(rawStep) / Math.LN10));
    var norm = rawStep / pow10;
    var cands = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    var niceNorm = 10;
    for (var ci = 0; ci < cands.length; ci += 1) {
      if (norm <= cands[ci]) {
        niceNorm = cands[ci];
        break;
      }
    }
    var step = Math.ceil(niceNorm * pow10);
    if (step * 4 < maxVal) step += 1;
    var yMax = step * 4;
    return { yMax: yMax, ticks: [yMax, step * 3, step * 2, step, 0] };
  }

  function renderRhythm(commits) {
    if (!rhythmEl) return;
    var isHour = state.rhythmMode === 'hour';
    var count = isHour ? 24 : 7;
    var buckets = [];
    for (var i = 0; i < count; i += 1) {
      buckets.push({ label: isHour ? String(i).padStart(2, '0') : WEEKDAY_LABELS[i], commits: 0, churn: 0 });
    }
    var totalCommits = 0;
    commits.forEach(function (c) {
      var idx = isHour ? Number(c.hr || 0) : Number(c.wd || 0);
      if (idx >= 0 && idx < count) {
        buckets[idx].commits += 1;
        buckets[idx].churn += Number(c.add || 0) + Number(c.del || 0);
        totalCommits += 1;
      }
    });
    var maxCommits = Math.max.apply(null, buckets.map(function (b) { return b.commits; })) || 0;
    if (!maxCommits) {
      rhythmEl.innerHTML = '<div class="empty-note">当前范围内无提交时段数据。</div>';
      return;
    }
    var scale = niceRhythmScale(maxCommits);
    var topUnitHtml = '<div class="rhythm-meta-top"><span class="rhythm-yunit">单位：次</span></div>';
    var yAxisHtml = '<div class="rhythm-yaxis">' +
      scale.ticks.map(function (t) {
        var topPct = (1 - t / scale.yMax) * 100;
        return '<span class="rhythm-ytick" style="top:' + topPct.toFixed(2) + '%">' + fmt(t) + '</span>';
      }).join('') + '</div>';
    var gridHtml = '<div class="rhythm-grid">' +
      scale.ticks.map(function (t) {
        var topPct = (1 - t / scale.yMax) * 100;
        return '<div class="rhythm-grid-line' + (t === 0 ? ' is-zero' : '') + '" style="top:' + topPct.toFixed(2) + '%"></div>';
      }).join('') + '</div>';
    var barsHtml = '<div class="rhythm-bars">' + buckets.map(function (b, idx) {
      var hPct = b.commits > 0 ? Math.max(b.commits / scale.yMax * 100, 3) : 1.5;
      var peak = b.commits > 0 && b.commits === maxCommits;
      var cls = 'rhythm-col' + (peak ? ' is-peak' : '') + (b.commits === 0 ? ' is-empty' : '');
      return '<div class="' + cls + '" data-ridx="' + idx + '">' +
        '<div class="rhythm-bar" style="height:' + hPct.toFixed(2) + '%"></div></div>';
    }).join('') + '</div>';
    var xAxisHtml = '<div class="rhythm-xaxis">' + buckets.map(function (b, idx) {
      var showLabel = isHour ? (idx % 2 === 0) : true;
      return '<div class="rhythm-xlabel" data-xidx="' + idx + '">' + (showLabel ? esc(b.label) : '&nbsp;') + '</div>';
    }).join('') + '</div>';
    var activeSlots = buckets.filter(function (b) { return b.commits > 0; }).length;
    var peakLabels = buckets.filter(function (b) { return b.commits === maxCommits; }).map(function (b) {
      return isHour ? (b.label + ':00') : b.label;
    }).join(' / ');
    var summaryHtml = '<div class="rhythm-summary">' +
      '<span class="rhythm-stat">峰值时段：<strong>' + esc(peakLabels) + '</strong>（' + fmt(maxCommits) + ' 次）</span>' +
      '<span class="rhythm-stat">活跃时段：<strong>' + activeSlots + '/' + count + '</strong></span>' +
      '<span class="rhythm-stat">合计：<strong>' + fmt(totalCommits) + '</strong> 次提交</span>' +
      '</div>';
    rhythmEl.innerHTML = topUnitHtml + '<div class="rhythm-wrap">' + yAxisHtml +
      '<div class="rhythm-main"><div class="rhythm-plot">' + gridHtml + barsHtml + '</div>' + xAxisHtml + '</div></div>' +
      summaryHtml;
    var cols = rhythmEl.querySelectorAll('.rhythm-col');
    var xLabels = rhythmEl.querySelectorAll('.rhythm-xlabel');
    Array.prototype.forEach.call(cols, function (col) {
      var idx = Number(col.getAttribute('data-ridx'));
      var b = buckets[idx];
      if (!b) return;
      var titleText = isHour ? (b.label + ':00 – ' + b.label + ':59') : b.label;
      var peak = b.commits > 0 && b.commits === maxCommits;
      var pct = totalCommits > 0 ? (b.commits / totalCommits * 100).toFixed(1) : '0.0';
      var tipHtml = '<strong>' + esc(titleText) + '</strong>' +
        (peak ? ' <span style="display:inline-block;padding:0 6px;border-radius:999px;background:#ff5c9a;color:#fff;font-size:10px;font-weight:700;vertical-align:middle">峰值</span>' : '') +
        '<br>提交：<strong>' + fmt(b.commits) + ' 次</strong>（占比 ' + pct + '%）' +
        '<br>代码变更：' + fmt(b.churn) + ' 行';
      col.addEventListener('mouseenter', function (ev) {
        if (xLabels[idx]) xLabels[idx].classList.add('is-active');
        showTooltip(ev, tipHtml);
      });
      col.addEventListener('mousemove', function (ev) {
        if (tooltipEl && tooltipEl.classList.contains('is-visible')) {
          showTooltip(ev, tipHtml);
        }
      });
      col.addEventListener('mouseleave', function () {
        if (xLabels[idx]) xLabels[idx].classList.remove('is-active');
        hideTooltip();
      });
    });
  }

  function renderCommitTypes(commits) {
    if (!typesEl) return;
    var map = {};
    TYPE_ORDER.forEach(function (k) { map[k] = { type: k, commits: 0, added: 0, deleted: 0 }; });
    commits.forEach(function (c) {
      var k = TYPE_META[c.tp] ? c.tp : 'other';
      map[k].commits += 1;
      map[k].added += Number(c.add || 0);
      map[k].deleted += Number(c.del || 0);
    });
    var total = commits.length || 1;
    var list = TYPE_ORDER.map(function (k) { return map[k]; }).filter(function (x) { return x.commits > 0; });
    if (!list.length) {
      typesEl.innerHTML = '<div class="empty-note">当前范围内无提交类型数据。</div>';
      return;
    }
    var stack = '<div class="type-stack">' + list.map(function (x) {
      var meta = TYPE_META[x.type];
      var pct = x.commits / total * 100;
      return '<div class="type-seg" style="width:' + pct.toFixed(2) + '%;background:' + meta.color +
        '" title="' + esc(meta.label) + ': ' + x.commits + ' 次 (' + pct.toFixed(1) + '%)"></div>';
    }).join('') + '</div>';
    var cards = '<div class="type-grid">' + list.map(function (x) {
      var meta = TYPE_META[x.type];
      var pct = x.commits / total * 100;
      var net = x.added - x.deleted;
      return '<div class="type-card">' +
        '<div><span class="type-pill ' + meta.cls + '">' + esc(meta.label) + '</span>' +
        '<div style="margin-top:4px;font-size:11.5px;color:#8b7380">' + x.commits + ' 次 · ' + pct.toFixed(1) + '%</div></div>' +
        '<div style="text-align:right;font-weight:700">' +
        '<div class="diff-pos">+' + fmt(x.added) + '</div>' +
        '<div class="diff-neg">-' + fmt(x.deleted) + '</div>' +
        '<div class="' + tone(net) + '" style="font-size:11px">净 ' + fmtSigned(net) + '</div></div></div>';
    }).join('') + '</div>';
    typesEl.innerHTML = stack + cards;
  }

  function renderDrawerContent(dateStr) {
    var dayCommits = getAuthorCommits().filter(function (c) { return c.d === dateStr; });
    var totalAdd = 0, totalDel = 0, prodNet = 0, testNet = 0;
    var fileSet = {};
    var modMap = {};
    dayCommits.forEach(function (c) {
      totalAdd += Number(c.add || 0);
      totalDel += Number(c.del || 0);
      prodNet += Number(c.pn || 0);
      testNet += Number(c.tn || 0);
      (c.f || []).forEach(function (f) {
        fileSet[f[0]] = 1;
        var mod = modules[f[1]] || 'other';
        var b = modMap[mod] || { mod: mod, added: 0, deleted: 0 };
        b.added += Number(f[2] || 0);
        b.deleted += Number(f[3] || 0);
        modMap[mod] = b;
      });
    });
    var net = totalAdd - totalDel;
    if (drawerTitle) drawerTitle.textContent = dateStr + ' 开发明细';
    if (drawerSub) {
      drawerSub.textContent = (state.author ? '作者：' + state.author + ' · ' : '全部作者 · ') +
        dayCommits.length + ' 次提交 · ' + Object.keys(fileSet).length + ' 个变更文件';
    }
    if (!drawerBody) return;

    var kpis = '<div class="drawer-kpis">' +
      '<div class="drawer-kpi"><div class="drawer-kpi-label">提交数</div><div class="drawer-kpi-val">' + dayCommits.length + '</div></div>' +
      '<div class="drawer-kpi"><div class="drawer-kpi-label">新增 (+)</div><div class="drawer-kpi-val diff-pos">+' + fmt(totalAdd) + '</div></div>' +
      '<div class="drawer-kpi"><div class="drawer-kpi-label">删除 (-)</div><div class="drawer-kpi-val diff-neg">-' + fmt(totalDel) + '</div></div>' +
      '<div class="drawer-kpi"><div class="drawer-kpi-label">净增长</div><div class="drawer-kpi-val ' + tone(net) + '">' + fmtSigned(net) + '</div></div>' +
      '</div>';

    var modList = Object.keys(modMap).map(function (k) { return modMap[k]; })
      .sort(function (a, b) { return (b.added + b.deleted) - (a.added + a.deleted); });
    var modHtml = '';
    if (modList.length) {
      var modMax = Math.max.apply(null, modList.map(function (m) { return Math.max(m.added, m.deleted); })) || 1;
      modHtml = '<div class="drawer-section-head"><h4>当日涉及模块（' + modList.length + '）</h4>' +
        '<span style="font-size:12px;color:#8b7380">生产 ' + fmtSigned(prodNet) + ' · 测试 ' + fmtSigned(testNet) + '</span></div>' +
        '<div class="mod-diff-list">' + modList.map(function (m) {
          var mnet = m.added - m.deleted;
          var aw = m.added > 0 ? Math.max(m.added / modMax * 100, 2) : 0;
          var dw = m.deleted > 0 ? Math.max(m.deleted / modMax * 100, 2) : 0;
          return '<div class="mod-diff-row">' +
            '<div class="mod-diff-name">' + esc(m.mod) + '</div>' +
            '<div class="daily-tracks">' +
            '<div class="daily-track"><div class="daily-bar-add" style="width:' + aw.toFixed(1) + '%"></div></div>' +
            '<div class="daily-track"><div class="daily-bar-del" style="width:' + dw.toFixed(1) + '%"></div></div>' +
            '</div>' +
            '<div class="mod-diff-nums">' +
            '<span class="diff-pos">+' + fmt(m.added) + '</span>' +
            '<span class="diff-neg">-' + fmt(m.deleted) + '</span>' +
            '<span class="' + tone(mnet) + '">' + fmtSigned(mnet) + '</span>' +
            '</div></div>';
        }).join('') + '</div>';
    }

    var commitsHtml = '';
    if (dayCommits.length) {
      commitsHtml = '<div class="drawer-section-head"><h4>当日提交明细（点击展开全部改动文件）</h4>' +
        '<button type="button" class="wt-toggle-btn" id="drawer-expand-all">' +
        (state.drawerExpandedAll ? '全部收起文件' : '全部展开文件') + '</button></div>' +
        '<div class="drawer-commit-list">' + dayCommits.map(function (c, ci) {
          var meta = TYPE_META[c.tp] || TYPE_META['other'];
          var fl = c.f || [];
          var filesHtml = fl.map(function (f) {
            var badgeCls = f[4] ? 'badge-test' : 'badge-prod';
            return '<div class="drawer-file-row">' +
              '<span class="drawer-file-path">' + esc(paths[f[0]] || '') + '</span>' +
              '<span class="drawer-file-mod">' + esc(modules[f[1]] || '') + ' <span class="badge ' + badgeCls + '" style="min-width:38px;padding:1px 6px;font-size:10px">' + (f[4] ? 'TEST' : 'PROD') + '</span></span>' +
              '<span class="drawer-file-nums"><span class="diff-pos">+' + fmt(f[2]) + '</span><span class="diff-neg">-' + fmt(f[3]) + '</span></span>' +
              '</div>';
          }).join('');
          return '<div class="drawer-commit' + (state.drawerExpandedAll ? ' is-expanded' : '') + '" data-cidx="' + ci + '">' +
            '<button type="button" class="drawer-commit-head">' +
            '<span class="drawer-commit-time">' + esc(c.t || '') + '</span>' +
            '<span class="drawer-commit-sha">' + esc(c.h || '') + '</span>' +
            '<span class="type-pill ' + meta.cls + '">' + esc(c.tp || 'other') + '</span>' +
            '<span class="drawer-commit-subj" title="' + esc(c.s || '') + '">' + esc(c.s || '(无提交说明)') + '</span>' +
            '<span class="drawer-commit-meta">' +
            '<span style="color:#8b7380;font-weight:500">' + fl.length + ' 文件</span>' +
            '<span class="diff-pos">+' + fmt(c.add) + '</span>' +
            '<span class="diff-neg">-' + fmt(c.del) + '</span>' +
            '</span></button>' +
            '<div class="drawer-commit-files">' + filesHtml + '</div></div>';
        }).join('') + '</div>';
    } else {
      commitsHtml = '<div class="empty-note">当日在当前作者筛选下无提交记录。</div>';
    }

    drawerBody.innerHTML = kpis + modHtml + commitsHtml;
    Array.prototype.slice.call(drawerBody.querySelectorAll('.drawer-commit-head')).forEach(function (btn) {
      btn.addEventListener('click', function () {
        btn.parentNode.classList.toggle('is-expanded');
      });
    });
    var expBtn = document.getElementById('drawer-expand-all');
    if (expBtn) {
      expBtn.addEventListener('click', function () {
        state.drawerExpandedAll = !state.drawerExpandedAll;
        Array.prototype.slice.call(drawerBody.querySelectorAll('.drawer-commit')).forEach(function (card) {
          card.classList.toggle('is-expanded', state.drawerExpandedAll);
        });
        expBtn.textContent = state.drawerExpandedAll ? '全部收起文件' : '全部展开文件';
      });
    }
  }

  function openDayDrawer(dateStr) {
    state.drawerDate = dateStr;
    state.drawerExpandedAll = false;
    renderDrawerContent(dateStr);
    if (drawerBackdrop) drawerBackdrop.classList.add('is-open');
    if (drawerEl) drawerEl.classList.add('is-open');
  }
  function closeDayDrawer() {
    state.drawerDate = '';
    if (drawerBackdrop) drawerBackdrop.classList.remove('is-open');
    if (drawerEl) drawerEl.classList.remove('is-open');
  }

  function render() {
    var authorCommits = getAuthorCommits();
    var filteredCommits = getFilteredCommits(authorCommits);
    var allAuthorRows = aggregateDaily(authorCommits);
    var dailyRows = aggregateDaily(filteredCommits);
    var chronRows = dailyRows.slice().reverse();
    var sortedRows = sortDailyRows(dailyRows);

    var today = payload.today_date || '-';
    var todayRow = allAuthorRows.find(function (r) { return r.date === today; }) || { added: 0, deleted: 0, net: 0 };
    var last7Cutoff = today !== '-' ? shiftIsoDate(today, -6) : '';
    var last7Net = allAuthorRows.reduce(function (acc, r) {
      return (last7Cutoff && r.date >= last7Cutoff) ? acc + Number(r.net || 0) : acc;
    }, 0);

    var totalAdded = 0, totalDeleted = 0, totalCommits = 0;
    dailyRows.forEach(function (r) {
      totalAdded += r.added;
      totalDeleted += r.deleted;
      totalCommits += r.commits;
    });
    var totalNet = totalAdded - totalDeleted;
    var totalChurn = totalAdded + totalDeleted;

    var rangeLabel = (state.from || state.to)
      ? ((state.from || '最早') + ' ~ ' + (state.to || '最新'))
      : (state.days > 0 ? ('最近 ' + state.days + ' 天') : '全部历史');
    if (subtitleEl) {
      subtitleEl.textContent = rangeLabel + ' Git diff +/- 与净增长趋势' + (state.author ? '（作者：' + state.author + '）' : '');
    }

    chips.forEach(function (btn) {
      var val = Number(btn.getAttribute('data-days'));
      btn.classList.toggle('active', !state.from && !state.to && val === state.days);
    });

    if (summaryEl) {
      summaryEl.innerHTML =
        '<article class="daily-stat-card daily-stat-add">' +
        '<div class="daily-stat-label">累计新增 (+)</div>' +
        '<div class="daily-stat-value diff-pos">+' + fmt(totalAdded) + '</div>' +
        '<div class="daily-stat-note">活跃 ' + dailyRows.length + ' 天 · ' + fmt(totalCommits) + ' 次提交</div>' +
        '</article>' +
        '<article class="daily-stat-card daily-stat-del">' +
        '<div class="daily-stat-label">累计删除 (-)</div>' +
        '<div class="daily-stat-value diff-neg">-' + fmt(totalDeleted) + '</div>' +
        '<div class="daily-stat-note">总变更 ' + fmt(totalChurn) + ' 行</div>' +
        '</article>' +
        '<article class="daily-stat-card daily-stat-net">' +
        '<div class="daily-stat-label">净增长 (新增 - 删除)</div>' +
        '<div class="daily-stat-value ' + tone(totalNet) + '">' + fmtSigned(totalNet) + '</div>' +
        '<div class="daily-stat-note">近 7 天净增 ' + fmtSigned(last7Net) + '</div>' +
        '</article>' +
        '<article class="daily-stat-card">' +
        '<div class="daily-stat-label">今日变更 (' + esc(today) + ')</div>' +
        '<div class="daily-stat-value ' + tone(todayRow.net) + '">' + fmtSigned(todayRow.net) + '</div>' +
        '<div class="daily-stat-note">+' + fmt(todayRow.added) + ' / -' + fmt(todayRow.deleted) + '</div>' +
        '</article>';
    }

    renderHeatmap(chronRows, allAuthorRows);
    renderCumulativeChart(chronRows);
    renderModuleDiff(filteredCommits);
    renderRhythm(filteredCommits);
    renderCommitTypes(filteredCommits);

    if (!sortedRows.length) {
      if (barsEl) barsEl.innerHTML = '<div class="empty-note">当前筛选条件下无符合源码过滤规则的 Git 提交记录。</div>';
      if (moreWrapEl) moreWrapEl.innerHTML = '';
      if (tableWrapEl) { tableWrapEl.innerHTML = ''; tableWrapEl.style.display = 'none'; }
      return;
    }

    var maxMag = 1;
    sortedRows.forEach(function (r) { maxMag = Math.max(maxMag, r.added, r.deleted); });
    var visibleBars = state.showAllBars ? sortedRows : sortedRows.slice(0, 30);
    if (barsEl) {
      barsEl.innerHTML = visibleBars.map(function (item) {
        var addW = item.added > 0 ? Math.max(item.added / maxMag * 100, 2) : 0;
        var delW = item.deleted > 0 ? Math.max(item.deleted / maxMag * 100, 2) : 0;
        return '<div class="daily-bar-row is-clickable" data-date="' + esc(item.date) + '" title="点击查看 ' + esc(item.date) + ' 提交与文件明细">' +
          '<div class="daily-date">' + esc(item.date) + '</div>' +
          '<div class="daily-tracks">' +
          '<div class="daily-track"><div class="daily-bar-add" style="width:' + addW.toFixed(2) + '%"></div></div>' +
          '<div class="daily-track"><div class="daily-bar-del" style="width:' + delW.toFixed(2) + '%"></div></div>' +
          '</div>' +
          '<div class="daily-nums">' +
          '<span class="diff-pos">+' + fmt(item.added) + '</span>' +
          '<span class="diff-neg">-' + fmt(item.deleted) + '</span>' +
          '<span class="' + tone(item.net) + '">' + fmtSigned(item.net) + '</span>' +
          '</div></div>';
      }).join('');
      Array.prototype.slice.call(barsEl.querySelectorAll('.daily-bar-row[data-date]')).forEach(function (rowEl) {
        rowEl.addEventListener('click', function () {
          openDayDrawer(rowEl.getAttribute('data-date'));
        });
      });
    }
    if (moreWrapEl) {
      if (sortedRows.length > 30) {
        moreWrapEl.innerHTML = '<button type="button" class="daily-more-btn" id="daily-more-btn">' +
          (state.showAllBars ? '收起条形图（仅显示前 30 行）' : '展开全部 ' + sortedRows.length + ' 天条形图') +
          '</button>';
        var moreBtn = document.getElementById('daily-more-btn');
        if (moreBtn) {
          moreBtn.addEventListener('click', function () {
            state.showAllBars = !state.showAllBars;
            render();
          });
        }
      } else {
        moreWrapEl.innerHTML = '';
      }
    }

    if (tableWrapEl) {
      tableWrapEl.style.display = '';
      var trs = sortedRows.map(function (item) {
        return '<tr data-date="' + esc(item.date) + '" title="点击查看 ' + esc(item.date) + ' 提交与文件明细">' +
          '<td><strong>' + esc(item.date) + '</strong></td>' +
          '<td>' + fmt(item.commits) + '</td>' +
          '<td>' + fmt(item.files_changed) + '</td>' +
          '<td class="diff-pos">+' + fmt(item.added) + '</td>' +
          '<td class="diff-neg">-' + fmt(item.deleted) + '</td>' +
          '<td class="' + tone(item.net) + '"><strong>' + fmtSigned(item.net) + '</strong></td>' +
          '<td class="' + tone(item.prod_net) + '">' + fmtSigned(item.prod_net) + '</td>' +
          '<td class="' + tone(item.test_net) + '">' + fmtSigned(item.test_net) + '</td>' +
          '<td>' + fmt(item.churn) + '</td>' +
          '</tr>';
      }).join('');
      tableWrapEl.innerHTML =
        '<table><thead><tr>' +
        '<th>日期</th><th>提交数</th><th>变更文件</th><th>新增 (+)</th><th>删除 (-)</th>' +
        '<th>净增长</th><th>生产净增</th><th>测试净增</th><th>总变更</th>' +
        '</tr></thead><tbody>' + trs + '</tbody></table>';
      Array.prototype.slice.call(tableWrapEl.querySelectorAll('tbody tr[data-date]')).forEach(function (tr) {
        tr.addEventListener('click', function () {
          openDayDrawer(tr.getAttribute('data-date'));
        });
      });
    }
  }

  function attachWDatePicker(inputEl, opts) {
    if (!inputEl) return null;
    var FULL_DATE = /^\d{4}-\d{2}-\d{2}$/;
    var WEEK_TITLES = ['日', '一', '二', '三', '四', '五', '六'];
    var MONTH_TITLES = ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'];
    var today = new Date();
    var opened = false;
    var panel = null;
    var viewYear = today.getFullYear();
    var viewMonth = today.getMonth();
    var picked = null;
    var lastValid = inputEl.value || '';

    function pad(n) { return String(n).padStart(2, '0'); }
    function parseDate(text) {
      var v = String(text || '').trim();
      if (!FULL_DATE.test(v)) return null;
      var parts = v.split('-').map(Number);
      var d = new Date(parts[0], parts[1] - 1, parts[2]);
      if (d.getFullYear() !== parts[0] || d.getMonth() !== parts[1] - 1 || d.getDate() !== parts[2]) return null;
      return d;
    }
    function formatDate(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
    function dayStart(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }
    function outOfRange(d) {
      var t = dayStart(d);
      var minD = opts.getMin ? parseDate(opts.getMin()) : null;
      var maxD = opts.getMax ? parseDate(opts.getMax()) : null;
      if (minD && t < dayStart(minD)) return true;
      if (maxD && t > dayStart(maxD)) return true;
      return false;
    }
    function positionPanel() {
      if (!panel) return;
      var rect = inputEl.getBoundingClientRect();
      var vw = window.innerWidth;
      var vh = window.innerHeight;
      var pw = 224;
      var ph = panel.offsetHeight || 260;
      var top = rect.bottom + 4;
      if (top + ph > vh - 8 && rect.top - ph - 4 >= 8) top = rect.top - ph - 4;
      var left = Math.min(Math.max(8, rect.left), Math.max(8, vw - pw - 8));
      panel.style.top = top + 'px';
      panel.style.left = left + 'px';
      panel.style.width = pw + 'px';
    }
    function renderPanel() {
      if (!panel) return;
      var first = new Date(viewYear, viewMonth, 1);
      var lead = first.getDay();
      var curVal = parseDate(inputEl.value);
      var todayTime = dayStart(today);
      var curTime = curVal ? dayStart(curVal) : null;
      var rowsHtml = [];
      for (var r = 0; r < 6; r += 1) {
        var tds = [];
        for (var c = 0; c < 7; c += 1) {
          var d = new Date(viewYear, viewMonth, 1 - lead + r * 7 + c);
          var cls = [];
          if (d.getMonth() !== viewMonth) cls.push('is-other');
          if (d.getDay() === 0 || d.getDay() === 6) cls.push('is-weekend');
          if (dayStart(d) === todayTime) cls.push('is-today');
          if (curTime !== null && dayStart(d) === curTime) cls.push('is-selected');
          if (outOfRange(d)) cls.push('is-disabled');
          tds.push('<td><a data-date="' + formatDate(d) + '" class="' + cls.join(' ') + '">' + d.getDate() + '</a></td>');
        }
        rowsHtml.push('<tr>' + tds.join('') + '</tr>');
      }
      var ths = WEEK_TITLES.map(function (t) { return '<th>' + t + '</th>'; }).join('');
      panel.innerHTML =
        '<div class="wdate-head">' +
        '<a class="wdate-btn" data-act="prev-y" title="上一年">«</a>' +
        '<a class="wdate-btn" data-act="prev-m" title="上一月">‹</a>' +
        '<span class="wdate-title">' + MONTH_TITLES[viewMonth] + ' ' + viewYear + '</span>' +
        '<a class="wdate-btn" data-act="next-m" title="下一月">›</a>' +
        '<a class="wdate-btn" data-act="next-y" title="下一年">»</a>' +
        '</div>' +
        '<table class="wdate-grid"><thead><tr>' + ths + '</tr></thead><tbody>' + rowsHtml.join('') + '</tbody></table>' +
        '<div class="wdate-foot"><a data-act="clear">清空</a><a data-act="today">今天</a><a data-act="confirm">确定</a></div>';
      positionPanel();
    }
    function close() {
      if (!opened) return;
      opened = false;
      if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
      panel = null;
      document.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('resize', positionPanel);
      window.removeEventListener('scroll', positionPanel, true);
    }
    function commit(val) {
      inputEl.value = val;
      lastValid = val;
      close();
      if (opts.onChange) opts.onChange(val);
    }
    function onOutside(ev) {
      if (!opened) return;
      if (ev.target === inputEl || (panel && panel.contains(ev.target))) return;
      close();
    }
    function open() {
      if (opened) return;
      var cur = parseDate(inputEl.value) || today;
      viewYear = cur.getFullYear();
      viewMonth = cur.getMonth();
      picked = parseDate(inputEl.value);
      panel = document.createElement('div');
      panel.className = 'wdate-panel';
      panel.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
      panel.addEventListener('click', function (ev) {
        var el = ev.target.closest('a');
        if (!el) return;
        var act = el.getAttribute('data-act');
        if (act === 'prev-y') { viewYear -= 1; renderPanel(); return; }
        if (act === 'next-y') { viewYear += 1; renderPanel(); return; }
        if (act === 'prev-m') { var pm = new Date(viewYear, viewMonth - 1, 1); viewYear = pm.getFullYear(); viewMonth = pm.getMonth(); renderPanel(); return; }
        if (act === 'next-m') { var nm = new Date(viewYear, viewMonth + 1, 1); viewYear = nm.getFullYear(); viewMonth = nm.getMonth(); renderPanel(); return; }
        if (act === 'clear') { picked = null; commit(''); return; }
        if (act === 'today') {
          if (outOfRange(today)) { viewYear = today.getFullYear(); viewMonth = today.getMonth(); renderPanel(); return; }
          commit(formatDate(today)); return;
        }
        if (act === 'confirm') {
          var cd = picked || parseDate(inputEl.value) || today;
          if (!outOfRange(cd)) commit(formatDate(cd));
          return;
        }
        var ds = el.getAttribute('data-date');
        if (ds) { var d = parseDate(ds); if (d && !outOfRange(d)) { picked = d; commit(formatDate(d)); } }
      });
      document.body.appendChild(panel);
      opened = true;
      renderPanel();
      document.addEventListener('pointerdown', onOutside, true);
      window.addEventListener('resize', positionPanel);
      window.addEventListener('scroll', positionPanel, true);
    }
    inputEl.addEventListener('click', open);
    inputEl.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && opened) { ev.preventDefault(); close(); } });
    inputEl.addEventListener('blur', function () {
      var text = String(inputEl.value || '').trim();
      if (!text) { if (lastValid !== '') { lastValid = ''; if (opts.onChange) opts.onChange(''); } return; }
      var d = parseDate(text);
      if (!d || outOfRange(d)) { inputEl.value = lastValid; return; }
      var norm = formatDate(d);
      inputEl.value = norm;
      if (norm !== lastValid) { lastValid = norm; if (opts.onChange) opts.onChange(norm); }
    });
    return { clear: function () { inputEl.value = ''; lastValid = ''; picked = null; close(); } };
  }

  function attachThemeSelect(rootEl, opts) {
    if (!rootEl) return null;
    var trigger = rootEl.querySelector('.theme-select-trigger');
    var labelEl = rootEl.querySelector('.theme-select-label');
    if (!trigger || !labelEl) return null;
    var options = Array.isArray(opts.options) ? opts.options : [];
    var value = opts.value !== undefined ? String(opts.value) : (options[0] ? String(options[0].value) : '');
    var opened = false;
    var highlight = -1;
    var menu = null;
    var owner = {};
    var listId = 'ts-menu-' + Math.random().toString(36).slice(2, 9);

    function syncTrigger() {
      var found = options.find(function (o) { return String(o.value) === value; });
      labelEl.textContent = found ? found.label : (options[0] ? options[0].label : '请选择');
    }
    function positionMenu() {
      if (!menu) return;
      var rect = trigger.getBoundingClientRect();
      var vw = window.innerWidth;
      var vh = window.innerHeight;
      var mw = Math.max(rect.width, 168);
      menu.style.minWidth = mw + 'px';
      var mh = Math.min(menu.scrollHeight || 200, 260);
      var top = rect.bottom + 4;
      if (top + mh > vh - 8 && rect.top - mh - 4 >= 8) top = rect.top - mh - 4;
      var left = Math.min(Math.max(8, rect.left), Math.max(8, vw - mw - 8));
      menu.style.top = top + 'px';
      menu.style.left = left + 'px';
      menu.style.maxHeight = Math.max(120, Math.min(260, vh - 16)) + 'px';
    }
    function renderOptions() {
      if (!menu) return;
      menu.innerHTML = options.map(function (opt, idx) {
        var cls = [];
        if (idx === highlight) cls.push('is-active');
        if (String(opt.value) === value) cls.push('is-selected');
        return '<li role="option" id="' + listId + '-' + idx + '" data-idx="' + idx + '" aria-selected="' +
          (String(opt.value) === value ? 'true' : 'false') + '" class="' + cls.join(' ') + '">' + esc(opt.label) + '</li>';
      }).join('');
    }
    function scrollActive() {
      if (!menu || highlight < 0) return;
      var row = menu.querySelector('[data-idx="' + highlight + '"]');
      if (!row) return;
      if (row.offsetTop < menu.scrollTop) menu.scrollTop = row.offsetTop;
      else if (row.offsetTop + row.offsetHeight > menu.scrollTop + menu.clientHeight) {
        menu.scrollTop = row.offsetTop + row.offsetHeight - menu.clientHeight;
      }
    }
    function close() {
      if (!opened) return;
      opened = false;
      trigger.classList.remove('is-open');
      trigger.setAttribute('aria-expanded', 'false');
      if (menu && menu.parentNode) menu.parentNode.removeChild(menu);
      menu = null;
      document.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('resize', positionMenu);
      window.removeEventListener('scroll', positionMenu, true);
      window.removeEventListener('theme-select-open', onAnother);
    }
    function choose(idx) {
      var opt = options[idx];
      if (!opt) return;
      value = String(opt.value);
      syncTrigger();
      close();
      trigger.focus({ preventScroll: true });
      if (opts.onChange) opts.onChange(value);
    }
    function onOutside(ev) {
      if (!opened) return;
      if (rootEl.contains(ev.target) || (menu && menu.contains(ev.target))) return;
      close();
    }
    function onAnother(ev) { if (ev.detail !== owner) close(); }
    function open() {
      if (opened || !options.length) return;
      window.dispatchEvent(new CustomEvent('theme-select-open', { detail: owner }));
      var idx = options.findIndex(function (o) { return String(o.value) === value; });
      highlight = idx >= 0 ? idx : 0;
      menu = document.createElement('ul');
      menu.className = 'theme-select-menu';
      menu.id = listId;
      menu.setAttribute('role', 'listbox');
      menu.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
      menu.addEventListener('mousemove', function (ev) {
        var li = ev.target.closest('[role="option"]');
        if (!li) return;
        var i = Number(li.getAttribute('data-idx'));
        if (i !== highlight) { highlight = i; renderOptions(); }
      });
      menu.addEventListener('click', function (ev) {
        var li = ev.target.closest('[role="option"]');
        if (!li) return;
        choose(Number(li.getAttribute('data-idx')));
      });
      document.body.appendChild(menu);
      opened = true;
      trigger.classList.add('is-open');
      trigger.setAttribute('aria-expanded', 'true');
      trigger.setAttribute('aria-controls', listId);
      renderOptions();
      positionMenu();
      scrollActive();
      document.addEventListener('pointerdown', onOutside, true);
      window.addEventListener('resize', positionMenu);
      window.addEventListener('scroll', positionMenu, true);
      window.addEventListener('theme-select-open', onAnother);
    }
    trigger.addEventListener('click', function () { if (opened) close(); else open(); });
    trigger.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && opened) { ev.preventDefault(); close(); return; }
      if (!opened && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); open(); return; }
      if (!opened) return;
      if (ev.key === 'ArrowDown') { ev.preventDefault(); highlight = (highlight + 1) % options.length; renderOptions(); scrollActive(); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); highlight = (highlight - 1 + options.length) % options.length; renderOptions(); scrollActive(); }
      else if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); choose(highlight >= 0 ? highlight : 0); }
    });
    syncTrigger();
    return {
      setValue: function (v) { value = String(v); syncTrigger(); },
      setOptions: function (nextOpts) {
        options = Array.isArray(nextOpts) ? nextOpts : [];
        if (value && !options.some(function (o) { return String(o.value) === value; })) {
          value = '';
        }
        syncTrigger();
        if (opened) renderOptions();
      }
    };
  }

  var fromPicker = attachWDatePicker(fromInput, {
    getMax: function () { return state.to; },
    onChange: function (v) { state.from = v; render(); }
  });
  var toPicker = attachWDatePicker(toInput, {
    getMin: function () { return state.from; },
    onChange: function (v) { state.to = v; render(); }
  });
  function buildAuthorOptions(list) {
    return [{ value: '', label: '全部作者' }].concat(
      (Array.isArray(list) ? list : []).map(function (a) {
        return { value: String(a.name || ''), label: String(a.name || '') + ' (' + Number(a.commits || 0) + ' 次提交)' };
      })
    );
  }
  var authorSelectApi = attachThemeSelect(authorSel, {
    options: buildAuthorOptions(payload.authors),
    value: state.author,
    onChange: function (v) { state.author = v || ''; state.showAllBars = false; render(); }
  });
  attachThemeSelect(sortSel, {
    options: [
      { value: 'date_desc', label: '按日期（最新）' },
      { value: 'date_asc', label: '按日期（最早）' },
      { value: 'net_desc', label: '按净增长（高→低）' },
      { value: 'added_desc', label: '按新增（高→低）' },
      { value: 'deleted_desc', label: '按删除（高→低）' },
      { value: 'churn_desc', label: '按总变更（高→低）' }
    ],
    value: state.sort,
    onChange: function (v) { state.sort = v || 'date_desc'; render(); }
  });

  chips.forEach(function (btn) {
    btn.addEventListener('click', function () {
      state.days = Number(btn.getAttribute('data-days'));
      state.from = '';
      state.to = '';
      if (fromPicker) fromPicker.clear();
      if (toPicker) toPicker.clear();
      state.showAllBars = false;
      render();
    });
  });
  rhythmTabs.forEach(function (btn) {
    btn.addEventListener('click', function () {
      state.rhythmMode = btn.getAttribute('data-rhythm') || 'hour';
      rhythmTabs.forEach(function (t) { t.classList.toggle('is-active', t === btn); });
      renderRhythm(getFilteredCommits(getAuthorCommits()));
    });
  });
  function bindWorkingTreeToggle() {
    var btn = document.getElementById('wt-toggle-btn');
    var wrap = document.getElementById('wt-files-wrap');
    if (btn && wrap) {
      btn.addEventListener('click', function () {
        var collapsed = wrap.classList.toggle('is-collapsed');
        btn.textContent = collapsed
          ? ('展开 ' + wrap.querySelectorAll('tbody tr').length + ' 个改动文件')
          : '收起工作区文件明细';
      });
    }
  }
  bindWorkingTreeToggle();
  function renderWorkingTreeBox(wt) {
    var slot = document.getElementById('daily-wt-slot');
    if (!slot) return;
    if (!wt || !wt.files_changed) {
      slot.innerHTML = '';
      return;
    }
    var prevWrap = document.getElementById('wt-files-wrap');
    var wasExpanded = prevWrap ? !prevWrap.classList.contains('is-collapsed') : false;
    var wtNet = Number(wt.net || 0);
    var wtFiles = Array.isArray(wt.files) ? wt.files : [];
    var rowsHtml = wtFiles.map(function (wf) {
      var wnet = Number(wf.net || 0);
      var bCls = wf.is_test ? 'badge-test' : 'badge-prod';
      var bTxt = wf.is_test ? 'TEST' : 'PROD';
      return '<tr>' +
        '<td class="drawer-file-path" style="text-align:left">' + esc(wf.path || '') + '</td>' +
        '<td>' + esc(wf.module || '') + '</td>' +
        '<td><span class="badge ' + bCls + '">' + bTxt + '</span></td>' +
        '<td class="diff-pos">+' + fmt(wf.added) + '</td>' +
        '<td class="diff-neg">-' + fmt(wf.deleted) + '</td>' +
        '<td class="' + tone(wnet) + '"><strong>' + fmtSigned(wnet) + '</strong></td>' +
        '</tr>';
    }).join('');
    var toggleHtml = wtFiles.length
      ? '<button type="button" class="wt-toggle-btn" id="wt-toggle-btn">' + (wasExpanded ? '收起工作区文件明细' : ('展开 ' + wtFiles.length + ' 个改动文件')) + '</button>'
      : '';
    var tableHtml = wtFiles.length
      ? '<div class="wt-files-wrap' + (wasExpanded ? '' : ' is-collapsed') + '" id="wt-files-wrap">' +
        '<table><thead><tr><th style="text-align:left">文件路径</th><th>模块</th><th>类型</th><th>新增</th><th>删除</th><th>净增</th></tr></thead>' +
        '<tbody>' + rowsHtml + '</tbody></table></div>'
      : '';
    slot.innerHTML =
      '<div class="wt-box" id="daily-wt-box"><div class="wt-header">' +
      '<span>当前工作区未提交变更：<strong>' + Number(wt.files_changed || 0) + '</strong> 个源码文件，' +
      '<span class="diff-pos">+' + fmt(wt.added) + '</span> / ' +
      '<span class="diff-neg">-' + fmt(wt.deleted) + '</span>，' +
      '净增 <span class="' + tone(wtNet) + '"><strong>' + fmtSigned(wtNet) + '</strong></span>（不计入下方历史提交统计）。</span>' +
      toggleHtml + '</div>' + tableHtml + '</div>';
    bindWorkingTreeToggle();
  }
  if (drawerBackdrop) drawerBackdrop.addEventListener('click', closeDayDrawer);
  if (drawerCloseBtn) drawerCloseBtn.addEventListener('click', closeDayDrawer);
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && state.drawerDate) closeDayDrawer();
  });

  render();

  window.__dailyReportUpdate = function (nextPayload, opts) {
    if (!nextPayload || typeof nextPayload !== 'object') return;
    var prevSummaryNums = [];
    if (summaryEl && opts && opts.animate) {
      Array.prototype.slice.call(summaryEl.querySelectorAll('.daily-stat-value')).forEach(function (el) {
        var m = String(el.textContent || '').replace(/,/g, '').match(/[+-]?\d+/);
        prevSummaryNums.push(m ? Number(m[0]) : 0);
      });
    }
    payload = nextPayload;
    allCommits = Array.isArray(payload.commits) ? payload.commits : [];
    paths = Array.isArray(payload.paths) ? payload.paths : [];
    modules = Array.isArray(payload.modules) ? payload.modules : [];
    authorNames = Array.isArray(payload.author_names) ? payload.author_names : [];
    if (authorSelectApi && authorSelectApi.setOptions) {
      authorSelectApi.setOptions(buildAuthorOptions(payload.authors));
    }
    renderWorkingTreeBox(payload.working_tree);
    render();
    if (state.drawerDate) {
      renderDrawerContent(state.drawerDate);
    }
    if (summaryEl && opts && opts.animate && typeof window.__reportFlashCard === 'function') {
      var nextEls = Array.prototype.slice.call(summaryEl.querySelectorAll('.daily-stat-value'));
      nextEls.forEach(function (el, idx) {
        var m = String(el.textContent || '').replace(/,/g, '').match(/[+-]?\d+/);
        var nextVal = m ? Number(m[0]) : 0;
        var prevVal = prevSummaryNums[idx] || 0;
        if (nextVal !== prevVal) {
          window.__reportFlashCard(el.parentNode, nextVal - prevVal);
        }
      });
    }
  };
})();
</script>
"""

    return f"""
<section class="report-section" id="daily-section">
<div class="section-title">
<div>
<h2>每日开发复盘（diff +/- 与净增长）</h2>
<p id="daily-subtitle">{escape(subtitle)}</p>
</div>
</div>
<div class="daily-toolbar" role="group" aria-label="每日代码变更筛选">
<div class="daily-chip-group">{chip_html}</div>
<label class="daily-control-label">日期
<span class="w-date-picker"><input type="text" class="Wdate" id="daily-from" autocomplete="off" placeholder="起始日期" aria-label="起始日期"></span>
<span>~</span>
<span class="w-date-picker"><input type="text" class="Wdate" id="daily-to" autocomplete="off" placeholder="结束日期" aria-label="结束日期"></span>
</label>
<label class="daily-control-label">作者
<span class="theme-select" id="daily-author-select">
<button type="button" class="theme-select-trigger" role="combobox" aria-label="筛选作者" aria-expanded="false" aria-haspopup="listbox">
<span class="theme-select-value"><span class="theme-select-label">{escape(author if author else '全部作者')}</span></span>
<svg class="theme-select-chevron" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
</button>
</span>
</label>
<label class="daily-control-label">排序
<span class="theme-select" id="daily-sort-select">
<button type="button" class="theme-select-trigger" role="combobox" aria-label="排序方式" aria-expanded="false" aria-haspopup="listbox">
<span class="theme-select-value"><span class="theme-select-label">按日期（最新）</span></span>
<svg class="theme-select-chevron" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
</button>
</span>
</label>
</div>
{summary_html}
<div id="daily-wt-slot">{wt_html}</div>
<div class="daily-viz-grid">
<article class="viz-card viz-card-full">
<div class="viz-head"><div><h3>开发活跃日历热力图</h3><p class="viz-sub">按日总变更行数着色，悬浮看概要，点击任意活跃格子打开当日提交与文件明细</p></div></div>
<div id="daily-heatmap"></div>
</article>
<article class="viz-card viz-card-full">
<div class="viz-head"><div><h3>累计代码净增曲线</h3><p class="viz-sub">按时间顺序累计（新增 - 删除）爬坡趋势，点击圆点可下钻查看当天明细</p></div></div>
<div id="daily-cum-chart"></div>
</article>
<article class="viz-card">
<div class="viz-head"><div><h3>按模块变更分布</h3><p class="viz-sub">当前区间 Top 10 模块的新增 / 删除 / 净增长</p></div></div>
<div id="daily-module-diff"></div>
</article>
<article class="viz-card">
<div class="viz-head">
<div><h3>高产开发时段</h3><p class="viz-sub">提交数量按小时 / 星期分布，亮粉色为峰值时段</p></div>
<div class="viz-tabs" role="tablist">
<button type="button" class="viz-tab is-active" data-rhythm="hour">24 小时</button>
<button type="button" class="viz-tab" data-rhythm="weekday">星期</button>
</div>
</div>
<div id="daily-rhythm"></div>
</article>
<article class="viz-card viz-card-full">
<div class="viz-head"><div><h3>提交类型分析</h3><p class="viz-sub">自动识别 feat / fix / refactor / test / docs / ci/build / chore 前缀</p></div></div>
<div id="daily-commit-types"></div>
</article>
</div>
<p class="daily-click-hint">点击下方任意日期行或条形图，可滑出右侧抽屉查看当天全部 commit 与改动文件明细。</p>
<div class="daily-bars" id="daily-bars"></div>
<div class="daily-more-wrap" id="daily-more-wrap"></div>
<div class="table-wrap" id="daily-table-wrap"></div>
</section>
<div class="svg-tooltip" id="daily-svg-tooltip"></div>
<div class="drawer-backdrop" id="daily-drawer-backdrop"></div>
<aside class="day-drawer" id="daily-drawer" aria-label="单日提交与文件明细">
<div class="drawer-head">
<div>
<h3 id="daily-drawer-title">单日开发明细</h3>
<p class="drawer-sub" id="daily-drawer-sub"></p>
</div>
<button type="button" class="drawer-close" id="daily-drawer-close" aria-label="关闭抽屉">×</button>
</div>
<div class="drawer-body" id="daily-drawer-body"></div>
</aside>
<script type="application/json" id="daily-changes-data">{payload_json}</script>
{interactive_script}
"""


def render_gates_banner(result: dict) -> str:
    gates = result.get("gates") or {}
    if not gates.get("enabled"):
        return ""
    passed = bool(gates.get("passed"))
    tone = "gate-pass" if passed else "gate-fail"
    title = "质量门禁：通过" if passed else "质量门禁：未通过"
    failures = gates.get("failures") or []
    if failures:
        items = "".join(f"<li>{escape(str(item))}</li>" for item in failures)
        body = f"<ul>{items}</ul>"
    else:
        body = "<p>已启用门禁检查，当前无违规项。</p>"
    return f"""
<section class="gate-banner {tone}">
<h2>{escape(title)}</h2>
{body}
</section>
"""


def render_optional_table(
    title: str,
    columns: list[tuple[str, str]],
    rows: list[list[object]],
    table_id: str = "",
) -> str:
    if not rows:
        return ""
    return render_table(title, columns, rows, table_id=table_id)


REFRESH_SCRIPT = r"""
<script>
(function () {
  var cfgEl = document.getElementById('report-refresh-config');
  var btn = document.getElementById('report-refresh-btn');
  var dot = document.getElementById('refresh-dot');
  var timeEl = document.getElementById('refresh-time');
  var toastEl = document.getElementById('refresh-toast');
  if (!btn || !cfgEl) return;

  var cfg = {};
  try {
    cfg = JSON.parse(cfgEl.textContent || '{}');
  } catch (e) {
    cfg = {};
  }

  var labelEl = btn.querySelector('.refresh-btn-label');
  var busy = false;
  var toastTimer = null;
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var donutDeg = Number((document.getElementById('donut-ring') || {}).getAttribute ? document.getElementById('donut-ring').getAttribute('data-deg') : 0) || 0;

  function fmt(n) { return Number(n || 0).toLocaleString('en-US'); }
  function fmtSigned(n) {
    var v = Number(n || 0);
    if (v > 0) return '+' + fmt(v);
    if (v < 0) return '-' + fmt(Math.abs(v));
    return '0';
  }
  function esc(v) {
    return String(v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function setStatus(mode, text) {
    if (dot) {
      dot.classList.remove('is-live', 'is-busy', 'is-offline');
      if (mode) dot.classList.add('is-' + mode);
    }
    if (timeEl && text) timeEl.textContent = text;
  }

  function showToast(html, tone, ttl) {
    if (!toastEl) return;
    toastEl.innerHTML = html;
    toastEl.className = 'refresh-toast is-visible' + (tone ? ' is-' + tone : '');
    if (toastTimer) clearTimeout(toastTimer);
    if (ttl !== 0) {
      toastTimer = setTimeout(function () {
        toastEl.classList.remove('is-visible');
      }, ttl || 4200);
    }
    var copyBtn = toastEl.querySelector('.refresh-toast-copy');
    if (copyBtn) {
      copyBtn.addEventListener('click', function () {
        var cmd = copyBtn.getAttribute('data-copy') || 'python count_code.py --open';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(cmd).then(function () {
            copyBtn.textContent = '已复制';
          }).catch(function () {});
        }
      });
    }
  }

  function flashCard(cardEl, delta) {
    if (!cardEl || !delta) return;
    var cls = delta > 0 ? 'is-flash-up' : 'is-flash-down';
    cardEl.classList.remove('is-flash-up', 'is-flash-down');
    void cardEl.offsetWidth;
    cardEl.classList.add(cls);
    var oldPill = cardEl.querySelector('.delta-pill');
    if (oldPill && oldPill.parentNode) oldPill.parentNode.removeChild(oldPill);
    var pill = document.createElement('span');
    pill.className = 'delta-pill ' + (delta > 0 ? 'is-up' : 'is-down');
    pill.textContent = fmtSigned(delta);
    cardEl.appendChild(pill);
    setTimeout(function () {
      if (pill.parentNode) pill.parentNode.removeChild(pill);
      cardEl.classList.remove(cls);
    }, 2500);
  }
  window.__reportFlashCard = flashCard;

  function tweenNumber(el, fromVal, toVal, formatter, duration) {
    if (!el) return;
    if (reduceMotion || fromVal === toVal) {
      el.textContent = formatter(toVal);
      el.setAttribute('data-num', String(toVal));
      return;
    }
    var start = performance.now();
    var dur = duration || 620;
    function step(now) {
      var t = Math.min(1, (now - start) / dur);
      var eased = 1 - Math.pow(1 - t, 3);
      var cur = fromVal + (toVal - fromVal) * eased;
      el.textContent = formatter(cur);
      if (t < 1) {
        requestAnimationFrame(step);
      } else {
        el.textContent = formatter(toVal);
        el.setAttribute('data-num', String(toVal));
      }
    }
    requestAnimationFrame(step);
  }

  function tweenDonut(nextDeg) {
    var ring = document.getElementById('donut-ring');
    if (!ring) return;
    var fromDeg = donutDeg;
    donutDeg = nextDeg;
    ring.setAttribute('data-deg', String(nextDeg));
    if (reduceMotion || Math.abs(nextDeg - fromDeg) < 0.05) {
      ring.style.setProperty('--test-deg', nextDeg + 'deg');
      return;
    }
    var start = performance.now();
    function step(now) {
      var t = Math.min(1, (now - start) / 620);
      var eased = 1 - Math.pow(1 - t, 3);
      var cur = fromDeg + (nextDeg - fromDeg) * eased;
      ring.style.setProperty('--test-deg', cur.toFixed(2) + 'deg');
      if (t < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  function parseNumericToken(text) {
    var s = String(text || '').trim().replace(/,/g, '');
    if (/^[+-]?\d+(\.\d+)?$/.test(s)) return Number(s);
    if (/^[+-]?\d+(\.\d+)?%$/.test(s)) return Number(s.slice(0, -1));
    return null;
  }

  function patchLanguageChart(rows) {
    var box = document.getElementById('lang-chart-body');
    if (!box) return;
    if (!Array.isArray(rows) || !rows.length) {
      box.innerHTML = '<div class="empty-note">暂无可统计的语言数据</div>';
      return;
    }
    var existing = {};
    Array.prototype.slice.call(box.querySelectorAll('.bar-row[data-key]')).forEach(function (el) {
      existing[el.getAttribute('data-key')] = el;
    });
    var empty = box.querySelector('.empty-note');
    if (empty && empty.parentNode) empty.parentNode.removeChild(empty);
    var seen = {};
    rows.forEach(function (row, idx) {
      var key = String(row.lang);
      seen[key] = true;
      var el = existing[key];
      var fillCls = 'bar-fill' + (idx === 0 ? ' bar-fill-primary' : '');
      if (!el) {
        el = document.createElement('div');
        el.className = 'bar-row row-enter';
        el.setAttribute('data-key', key);
        el.innerHTML =
          '<div class="bar-name">' + esc(key) + '</div>' +
          '<div class="bar-track"><div class="' + fillCls + '" style="width: 0%"></div></div>' +
          '<div class="bar-value" data-num="' + Number(row.code) + '">' + fmt(row.code) + '</div>' +
          '<div class="bar-ratio" data-num="' + Number(row.ratio).toFixed(1) + '">' + Number(row.ratio).toFixed(1) + '%</div>';
        box.appendChild(el);
        requestAnimationFrame(function () {
          var f = el.querySelector('.bar-fill');
          if (f) f.style.width = Number(row.width).toFixed(2) + '%';
        });
      } else {
        box.appendChild(el);
        var fill = el.querySelector('.bar-fill');
        if (fill) {
          fill.className = fillCls;
          fill.style.width = Number(row.width).toFixed(2) + '%';
        }
        var valEl = el.querySelector('.bar-value');
        var ratioEl = el.querySelector('.bar-ratio');
        var prevCode = valEl ? Number(valEl.getAttribute('data-num') || 0) : 0;
        var prevRatio = ratioEl ? Number(ratioEl.getAttribute('data-num') || 0) : 0;
        if (valEl) tweenNumber(valEl, prevCode, Number(row.code), function (v) { return fmt(Math.round(v)); });
        if (ratioEl) tweenNumber(ratioEl, prevRatio, Number(row.ratio), function (v) { return Number(v).toFixed(1) + '%'; });
      }
    });
    Object.keys(existing).forEach(function (k) {
      if (!seen[k] && existing[k].parentNode) existing[k].parentNode.removeChild(existing[k]);
    });
  }

  function patchLargestFilesChart(rows) {
    var box = document.getElementById('largest-chart-body');
    if (!box) return;
    if (!Array.isArray(rows) || !rows.length) {
      box.innerHTML = '<div class="empty-note">暂无大文件数据</div>';
      return;
    }
    var existing = {};
    Array.prototype.slice.call(box.querySelectorAll('.file-bar-row[data-key]')).forEach(function (el) {
      existing[el.getAttribute('data-key')] = el;
    });
    var empty = box.querySelector('.empty-note');
    if (empty && empty.parentNode) empty.parentNode.removeChild(empty);
    var seen = {};
    rows.forEach(function (row) {
      var key = String(row.path);
      seen[key] = true;
      var el = existing[key];
      var bCls = row.is_test ? 'badge-test' : 'badge-prod';
      if (!el) {
        el = document.createElement('div');
        el.className = 'bar-row file-bar-row row-enter';
        el.setAttribute('data-key', key);
        el.innerHTML =
          '<div class="file-label" title="' + esc(key) + '"><span class="file-name">' + esc(row.name) + '</span><span class="file-path">' + esc(key) + '</span></div>' +
          '<span class="badge ' + bCls + '">' + esc(row.type) + '</span>' +
          '<div class="bar-track"><div class="bar-fill bar-fill-file" style="width: 0%"></div></div>' +
          '<div class="bar-value" data-num="' + Number(row.total) + '">' + fmt(row.total) + '</div>';
        box.appendChild(el);
        requestAnimationFrame(function () {
          var f = el.querySelector('.bar-fill');
          if (f) f.style.width = Number(row.width).toFixed(2) + '%';
        });
      } else {
        box.appendChild(el);
        var fill = el.querySelector('.bar-fill');
        if (fill) fill.style.width = Number(row.width).toFixed(2) + '%';
        var valEl = el.querySelector('.bar-value');
        var prevTotal = valEl ? Number(valEl.getAttribute('data-num') || 0) : 0;
        if (valEl) tweenNumber(valEl, prevTotal, Number(row.total), function (v) { return fmt(Math.round(v)); });
      }
    });
    Object.keys(existing).forEach(function (k) {
      if (!seen[k] && existing[k].parentNode) existing[k].parentNode.removeChild(existing[k]);
    });
  }

  function patchInsights(cards) {
    var grid = document.getElementById('insights-grid');
    if (!grid || !Array.isArray(cards)) return;
    cards.forEach(function (card) {
      var el = grid.querySelector('[data-insight="' + card.key + '"]');
      if (!el) return;
      var valEl = el.querySelector('.insight-value');
      var msgEl = el.querySelector('p');
      var prevVal = valEl ? valEl.textContent : '';
      var prevTone = el.className;
      el.className = 'insight-card insight-' + card.tone;
      el.setAttribute('title', String(card.title || ''));
      if (valEl) valEl.textContent = String(card.value);
      if (msgEl) msgEl.textContent = String(card.message);
      if (prevVal !== String(card.value) || prevTone !== el.className) {
        el.classList.remove('is-flash-up');
        void el.offsetWidth;
        el.classList.add('is-flash-up');
      }
    });
  }

  var BADGE_MAP = { TEST: 'badge-test', PROD: 'badge-prod', RISK: 'badge-risk', WATCH: 'badge-watch', OK: 'badge-ok' };
  function rowKeyFor(tableId, row, idx) {
    if (!row || !row.length) return String(idx);
    if (tableId === 'complexity' && row.length >= 4) return String(row[2]) + '@' + String(row[3]);
    return String(row[0]);
  }
  function renderCellContent(value) {
    var text = String(value);
    return BADGE_MAP[text] ? '<span class="badge ' + BADGE_MAP[text] + '">' + esc(text) + '</span>' : esc(text);
  }
  function patchTable(tableId, title, headers, rows, slotId) {
    var section = document.querySelector('section.report-section[data-table="' + tableId + '"]');
    var hasRows = Array.isArray(rows) && rows.length > 0;
    if (!hasRows) {
      if (section && section.parentNode) section.parentNode.removeChild(section);
      return;
    }
    if (!section && slotId) {
      var slot = document.getElementById(slotId);
      if (!slot) return;
      var ths = headers.map(function (h) {
        var isPath = h === '文件' || h === '位置' || h === '路径';
        return '<th class="center' + (isPath ? ' path' : '') + '">' + esc(h) + '</th>';
      }).join('');
      slot.innerHTML =
        '<section class="report-section row-enter" data-table="' + esc(tableId) + '">' +
        '<h2>' + esc(title) + '</h2><div class="table-wrap"><table><thead><tr>' + ths + '</tr></thead><tbody></tbody></table></div></section>';
      section = slot.querySelector('section.report-section');
    }
    if (!section) return;
    var tbody = section.querySelector('tbody');
    if (!tbody) return;
    var existing = {};
    Array.prototype.slice.call(tbody.querySelectorAll('tr[data-row-key]')).forEach(function (tr) {
      existing[tr.getAttribute('data-row-key')] = tr;
    });
    var seen = {};
    rows.forEach(function (row, ridx) {
      var key = rowKeyFor(tableId, row, ridx);
      seen[key] = true;
      var tr = existing[key];
      if (!tr) {
        tr = document.createElement('tr');
        tr.setAttribute('data-row-key', key);
        tr.className = 'row-enter';
        tr.innerHTML = row.map(function (val, cidx) {
          var isPath = headers[cidx] === '文件' || headers[cidx] === '位置' || headers[cidx] === '路径';
          var titleAttr = isPath ? ' title="' + esc(String(val)) + '"' : '';
          return '<td class="center' + (isPath ? ' path' : '') + '"' + titleAttr + '>' + renderCellContent(val) + '</td>';
        }).join('');
        tbody.appendChild(tr);
      } else {
        tbody.appendChild(tr);
        var tds = tr.querySelectorAll('td');
        row.forEach(function (val, cidx) {
          var td = tds[cidx];
          if (!td) return;
          var nextText = String(val);
          var prevText = td.textContent;
          if (prevText !== nextText) {
            var prevNum = parseNumericToken(prevText);
            var nextNum = parseNumericToken(nextText);
            td.innerHTML = renderCellContent(val);
            if (headers[cidx] === '文件' || headers[cidx] === '位置' || headers[cidx] === '路径') {
              td.setAttribute('title', nextText);
            }
            var flashCls = (prevNum !== null && nextNum !== null)
              ? (nextNum >= prevNum ? 'cell-changed-up' : 'cell-changed-down')
              : 'cell-changed-up';
            td.classList.remove('cell-changed-up', 'cell-changed-down');
            void td.offsetWidth;
            td.classList.add(flashCls);
          }
        });
      }
    });
    Object.keys(existing).forEach(function (k) {
      if (!seen[k] && existing[k].parentNode) existing[k].parentNode.removeChild(existing[k]);
    });
  }

  function patchGates(gates) {
    var slot = document.getElementById('slot-gates-banner');
    if (!slot) return;
    if (!gates || !gates.enabled) {
      slot.innerHTML = '';
      return;
    }
    var passed = Boolean(gates.passed);
    var tone = passed ? 'gate-pass' : 'gate-fail';
    var title = passed ? '质量门禁：通过' : '质量门禁：未通过';
    var failures = Array.isArray(gates.failures) ? gates.failures : [];
    var body = failures.length
      ? '<ul>' + failures.map(function (f) { return '<li>' + esc(String(f)) + '</li>'; }).join('') + '</ul>'
      : '<p>已启用门禁检查，当前无违规项。</p>';
    slot.innerHTML = '<section class="gate-banner ' + tone + '"><h2>' + esc(title) + '</h2>' + body + '</section>';
  }

  function applySnapshot(snapshot) {
    var summaryParts = [];
    // 1. Hero
    var heroEl = document.getElementById('hero-effective-loc');
    if (heroEl && snapshot.hero) {
      var prevHero = Number(heroEl.getAttribute('data-num') || 0);
      var nextHero = Number(snapshot.hero.effective_loc || 0);
      tweenNumber(heroEl, prevHero, nextHero, function (v) { return fmt(Math.round(v)); });
      if (nextHero !== prevHero) {
        flashCard(heroEl.closest('.hero-stat'), nextHero - prevHero);
      }
    }
    // 2. KPI cards
    var kpiLabels = {
      code_files: '代码文件',
      total_lines: '总行数',
      effective_loc: '有效代码',
      test_code: '测试代码',
      test_cases: '测试用例'
    };
    if (snapshot.kpis) {
      Object.keys(kpiLabels).forEach(function (key) {
        var card = document.querySelector('.metric-card[data-kpi="' + key + '"]');
        if (!card) return;
        var valEl = card.querySelector('.metric-value');
        if (!valEl) return;
        var prevVal = Number(valEl.getAttribute('data-num') || 0);
        var nextVal = Number(snapshot.kpis[key] || 0);
        tweenNumber(valEl, prevVal, nextVal, function (v) { return fmt(Math.round(v)); });
        if (nextVal !== prevVal) {
          flashCard(card, nextVal - prevVal);
          summaryParts.push(kpiLabels[key] + ' ' + fmtSigned(nextVal - prevVal));
        }
      });
    }
    // 3. Donut
    if (snapshot.donut) {
      var d = snapshot.donut;
      tweenDonut(Number(d.test_deg || 0));
      var dRatio = document.getElementById('donut-test-ratio');
      var pLines = document.getElementById('donut-prod-lines');
      var pRatio = document.getElementById('donut-prod-ratio');
      var tLines = document.getElementById('donut-test-lines');
      var tRatio = document.getElementById('donut-test-ratio-legend');
      if (dRatio) tweenNumber(dRatio, Number(dRatio.getAttribute('data-num') || 0), Number(d.test_ratio || 0), function (v) { return Number(v).toFixed(1) + '%'; });
      if (pLines) tweenNumber(pLines, Number(pLines.getAttribute('data-num') || 0), Number(d.prod_code || 0), function (v) { return fmt(Math.round(v)) + ' 行'; });
      if (pRatio) tweenNumber(pRatio, Number(pRatio.getAttribute('data-num') || 0), Number(d.prod_ratio || 0), function (v) { return Number(v).toFixed(1) + '%'; });
      if (tLines) tweenNumber(tLines, Number(tLines.getAttribute('data-num') || 0), Number(d.test_code || 0), function (v) { return fmt(Math.round(v)) + ' 行'; });
      if (tRatio) tweenNumber(tRatio, Number(tRatio.getAttribute('data-num') || 0), Number(d.test_ratio || 0), function (v) { return Number(v).toFixed(1) + '%'; });
    }
    // 4. Charts & insights
    patchLanguageChart(snapshot.languages_chart || []);
    patchLargestFilesChart(snapshot.largest_files_chart || []);
    patchInsights(snapshot.insights || []);
    // 5. Tables
    var t = snapshot.tables || {};
    patchTable('totals', '总览：含测试 / 排除测试 / 仅测试', ['统计口径', '代码文件数', '总行数', '空行数', '注释行数', '有效代码行数'], t.totals, '');
    patchTable('languages', '按语言统计：全部 / 排除测试 / 测试', ['语言', '全部文件', '全部行', '全部代码', '生产代码', '测试代码', '测试文件'], t.languages, '');
    patchTable('modules', '按模块统计', ['模块', '文件数', '总行数', '有效代码', '占比'], t.modules, 'slot-table-modules');
    patchTable('suites', '测试套件分布', ['套件', '文件数', '用例数', '总行数', '有效代码', '占比'], t.suites, 'slot-table-suites');
    patchTable('complexity', '代码复杂度热点 Top 20', ['复杂度', '模块', '符号', '位置'], t.complexity, 'slot-table-complexity');
    patchTable('surface', '项目表面（package.json）', ['项', '值'], t.surface, 'slot-table-surface');
    patchTable('delta', '与历史快照对比', ['指标', '上次', '本次', '变化', '变化率'], t.delta, 'slot-table-delta');
    patchGates(snapshot.gates);
    // 6. Daily tab badge & daily dashboard
    if (snapshot.daily_changes) {
      var badge = document.getElementById('daily-tab-badge');
      if (badge && snapshot.daily_changes.today) {
        badge.textContent = '今日 ' + fmtSigned(snapshot.daily_changes.today.net || 0);
      }
      if (typeof window.__dailyReportUpdate === 'function') {
        window.__dailyReportUpdate(snapshot.daily_changes, { animate: true });
      }
    }
    return summaryParts;
  }

  function showOfflineHint() {
    setStatus('offline', '后台服务未启动');
    showToast(
      '未连接到本地刷新服务，请运行 <code>python count_code.py --open</code>' +
      '<button type="button" class="refresh-toast-copy" data-copy="python count_code.py --open">复制命令</button>',
      'warn',
      8000
    );
  }

  function probeHealth() {
    if (!cfg.health) {
      setStatus('offline', '静态快照');
      return;
    }
    fetch(cfg.health, { method: 'GET', cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (d && d.ok) {
          setStatus('live', '更新于 ' + (cfg.updated_time || '--:--:--'));
        } else {
          setStatus('offline', '后台服务未启动');
        }
      })
      .catch(function () { setStatus('offline', '后台服务未启动'); });
  }

  function triggerRefresh() {
    if (busy) return;
    if (!cfg.endpoint || !cfg.token) {
      showOfflineHint();
      return;
    }
    busy = true;
    btn.disabled = true;
    btn.classList.add('is-busy');
    if (labelEl) labelEl.textContent = '静默扫描中…';
    setStatus('busy', '后台静默重跑中…');

    fetch(cfg.endpoint, {
      method: 'POST',
      headers: { 'X-Report-Token': cfg.token },
      cache: 'no-store'
    })
      .then(function (resp) {
        return resp.json().catch(function () { return {}; }).then(function (data) {
          if (!resp.ok || !data.ok) {
            throw new Error(data.error || ('HTTP ' + resp.status));
          }
          return data;
        });
      })
      .then(function (data) {
        var snap = data.snapshot || {};
        var changed = applySnapshot(snap);
        var dur = snap.duration_ms ? (' · ' + (snap.duration_ms / 1000).toFixed(2) + 's') : '';
        setStatus('live', '更新于 ' + (snap.updated_time || '--:--:--'));
        if (changed.length) {
          showToast('✓ 已增量更新：<strong>' + esc(changed.slice(0, 4).join(' · ')) + '</strong>' + esc(dur), 'ok', 5000);
        } else {
          showToast('✓ 扫描完成，数据已是最新' + esc(dur), 'ok', 3500);
        }
      })
      .catch(function (err) {
        var msg = String(err && err.message ? err.message : err);
        if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
          showOfflineHint();
        } else {
          setStatus('offline', '刷新失败');
          showToast('刷新失败：' + esc(msg), 'err', 6000);
        }
      })
      .finally(function () {
        busy = false;
        btn.disabled = false;
        btn.classList.remove('is-busy');
        if (labelEl) labelEl.textContent = '刷新数据';
      });
  }

  btn.addEventListener('click', triggerRefresh);
  document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'r' && ev.key !== 'R') return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    var tag = (ev.target && ev.target.tagName) ? ev.target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (ev.target && ev.target.isContentEditable)) return;
    triggerRefresh();
  });

  probeHealth();
})();
</script>
"""


def save_report_html(
    result: dict,
    output_path: str | Path = "code_report.html",
    *,
    refresh_config: dict | None = None,
) -> Path:
    result = ensure_report_result(result)
    totals = result["totals"]
    all_totals = totals["all"]
    prod_code = totals["prod"]["code"]
    test_code = totals["test"]["code"]
    root_path = Path(str(result.get("root") or "."))
    updated_time = datetime.now().strftime("%H:%M:%S")
    kpi_cards = [
        render_kpi_card("代码文件数", result["code_files"], "纳入统计的源代码文件", "✦", "strawberry", key="code_files"),
        render_kpi_card("总行数", all_totals["total"], "包含空行与注释", "Σ", "peach", key="total_lines"),
        render_kpi_card("有效代码行数", all_totals["code"], "排除空行与注释", "</>", "mint", key="effective_loc"),
        render_kpi_card("测试代码行数", test_code, "识别为测试文件的有效代码", "★", "sky", key="test_code"),
        render_kpi_card(
            "测试用例数",
            result["test_cases"],
            "静态识别的测试用例定义",
            "♡",
            "lavender",
            key="test_cases",
        ),
    ]
    daily_data = result.get("daily_changes")
    daily_tab_html = ""
    if daily_data:
        today_net_val = int((daily_data.get("today") or {}).get("net", 0))
        daily_tab_html = (
            f'<button type="button" class="report-tab" role="tab" data-tab="daily" aria-selected="false">'
            f'每日开发复盘 <span class="report-tab-badge" id="daily-tab-badge">今日 {escape(format_signed_num(today_net_val))}</span>'
            f'</button>'
        )
    refresh_controls_html = (
        '<div class="report-refresh-controls">'
        f'<span class="refresh-meta" id="refresh-meta"><span class="refresh-dot" id="refresh-dot"></span>'
        f'<span id="refresh-time">更新于 {escape(updated_time)}</span></span>'
        '<button type="button" class="refresh-btn" id="report-refresh-btn" title="后台静默重跑并增量刷新 (快捷键 R)">'
        '<svg class="refresh-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" '
        'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
        '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>'
        '</svg>'
        '<span class="refresh-btn-label">刷新数据</span>'
        '</button>'
        '</div>'
    )
    tab_bar_html = (
        '<nav class="report-tabs" role="tablist" aria-label="报告视图切换">'
        '<button type="button" class="report-tab is-active" role="tab" data-tab="overview" aria-selected="true">代码规模总览</button>'
        f'{daily_tab_html}'
        '<button type="button" class="report-tab" role="tab" data-tab="quality" aria-selected="false">工程质量与明细</button>'
        f'{refresh_controls_html}'
        '</nav>'
    )
    refresh_payload = {
        "endpoint": str(refresh_config["endpoint"]) if refresh_config else "",
        "health": str(refresh_config["health"]) if refresh_config else "",
        "token": str(refresh_config["token"]) if refresh_config else "",
        "updated_time": updated_time,
    }
    refresh_config_json = json.dumps(refresh_payload, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    tab_script = """
<script>
(function () {
  var tabs = Array.prototype.slice.call(document.querySelectorAll('.report-tab[data-tab]'));
  var panels = Array.prototype.slice.call(document.querySelectorAll('.tab-panel[data-panel]'));
  if (!tabs.length || !panels.length) return;
  var valid = {};
  tabs.forEach(function (t) { valid[t.getAttribute('data-tab')] = true; });
  function activate(name, syncHash) {
    if (!valid[name]) name = 'overview';
    tabs.forEach(function (t) {
      var on = t.getAttribute('data-tab') === name;
      t.classList.toggle('is-active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    panels.forEach(function (p) {
      p.classList.toggle('is-hidden', p.getAttribute('data-panel') !== name);
    });
    if (syncHash && window.history && window.history.replaceState) {
      window.history.replaceState(null, '', '#' + name);
    }
  }
  tabs.forEach(function (t) {
    t.addEventListener('click', function () {
      activate(t.getAttribute('data-tab'), true);
    });
  });
  function fromHash() {
    var h = String(window.location.hash || '').replace(/^#/, '');
    activate(valid[h] ? h : 'overview', false);
  }
  window.addEventListener('hashchange', fromHash);
  fromHash();
})();
</script>
"""

    html = f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>项目代码量统计报告</title>
{render_report_favicon(root_path)}
<style>
{REPORT_CSS}
{render_report_background_css(root_path)}
</style>
</head>
<body>
<main class="page" id="report-top">
<section class="hero" aria-label="报告概览">
<div class="hero-content">
<h1 class="hero-title">项目代码量统计报告</h1>
<p class="hero-subtitle">静态代码规模、模块分布、测试占比、复杂度热点与大文件风险概览</p>
<div class="hero-meta">
<div class="hero-path">{escape(str(result["root"]))}</div>
{render_repository_link(str(result.get("repository_url") or ""))}
</div>
</div>
<aside class="hero-stat">
<div class="hero-stat-label">Effective LOC</div>
<div class="hero-stat-value" id="hero-effective-loc" data-num="{int(all_totals["code"])}">{format_num(all_totals["code"])}</div>
<div class="hero-stat-note">有效代码行数</div>
</aside>
</section>
{tab_bar_html}
<div class="tab-panel" data-panel="overview">
<section class="metrics">
{''.join(kpi_cards)}
</section>
<section class="dashboard-grid">
{render_donut_card(prod_code, test_code)}
{render_language_chart(build_language_chart_rows(result))}
{render_largest_files_chart(build_largest_chart_rows(result))}
</section>
{render_insights(result)}
{
        render_table(
            "总览：含测试 / 排除测试 / 仅测试",
            [
                ("统计口径", "center"),
                ("代码文件数", "center"),
                ("总行数", "center"),
                ("空行数", "center"),
                ("注释行数", "center"),
                ("有效代码行数", "center"),
            ],
            build_total_rows(result),
            table_id="totals",
        )
    }
{
        render_table(
            "按语言统计：全部 / 排除测试 / 测试",
            [
                ("语言", "center"),
                ("全部文件", "center"),
                ("全部行", "center"),
                ("全部代码", "center"),
                ("生产代码", "center"),
                ("测试代码", "center"),
                ("测试文件", "center"),
            ],
            build_language_rows(result),
            table_id="languages",
        )
    }
<div id="slot-table-modules">{
        render_optional_table(
            "按模块统计",
            [
                ("模块", "center"),
                ("文件数", "center"),
                ("总行数", "center"),
                ("有效代码", "center"),
                ("占比", "center"),
            ],
            build_module_rows(result),
            table_id="modules",
        )
    }</div>
</div>
<div class="tab-panel is-hidden" data-panel="daily">
{render_daily_changes_section(result)}
</div>
<div class="tab-panel is-hidden" data-panel="quality">
<div id="slot-gates-banner">{render_gates_banner(result)}</div>
<div id="slot-table-suites">{
        render_optional_table(
            "测试套件分布",
            [
                ("套件", "center"),
                ("文件数", "center"),
                ("用例数", "center"),
                ("总行数", "center"),
                ("有效代码", "center"),
                ("占比", "center"),
            ],
            build_suite_rows(result),
            table_id="suites",
        )
    }</div>
<div id="slot-table-complexity">{
        render_optional_table(
            f"代码复杂度热点 Top {COMPLEXITY_HOTSPOT_LIMIT}",
            [
                ("复杂度", "center"),
                ("模块", "center"),
                ("符号", "center"),
                ("位置", "center"),
            ],
            build_complexity_rows(result),
            table_id="complexity",
        )
    }</div>
<div id="slot-table-surface">{
        render_optional_table(
            "项目表面（package.json）",
            [
                ("项", "center"),
                ("值", "center"),
            ],
            build_surface_rows(result),
            table_id="surface",
        )
    }</div>
<div id="slot-table-delta">{
        render_optional_table(
            "与历史快照对比",
            [
                ("指标", "center"),
                ("上次", "center"),
                ("本次", "center"),
                ("变化", "center"),
                ("变化率", "center"),
            ],
            build_delta_rows(result),
            table_id="delta",
        )
    }</div>
</div>
</main>
<div class="refresh-toast" id="refresh-toast" role="status" aria-live="polite"></div>
<script type="application/json" id="report-refresh-config">{refresh_config_json}</script>
{tab_script}
{REFRESH_SCRIPT}
</body>
</html>
"""

    path = Path(output_path)
    if not path.is_absolute():
        path = Path.cwd() / path
    _atomic_write_text(path, html, encoding="utf-8")
    return path.resolve()


def print_report(result: dict) -> None:
    result = ensure_report_result(result)
    print_total_report(result)
    print_language_report(result)
    print_module_report(result)
    print_suite_report(result)
    print_complexity_report(result)
    print_surface_report(result)
    print_delta_report(result)
    print_daily_changes_report(result)
    print_gates_report(result)


REFRESH_SERVER_PORT_BASE = 18760
REFRESH_SERVER_PORT_SPAN = 1000
DEFAULT_IDLE_TIMEOUT = 3600


def _server_state_path(project_root: Path) -> Path:
    digest = hashlib.sha256(str(project_root.resolve()).lower().encode("utf-8")).hexdigest()[:12]
    return Path(tempfile.gettempdir()) / f"patmail-count-code-server-{digest}.json"


def _default_server_port(project_root: Path) -> int:
    digest = hashlib.sha256(str(project_root.resolve()).lower().encode("utf-8")).digest()
    offset = int.from_bytes(digest[:4], "big") % REFRESH_SERVER_PORT_SPAN
    return REFRESH_SERVER_PORT_BASE + offset


def _read_server_state(project_root: Path) -> dict | None:
    state_path = _server_state_path(project_root)
    if not state_path.is_file():
        return None
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _write_server_state(project_root: Path, payload: dict) -> None:
    with contextlib.suppress(OSError):
        _atomic_write_text(_server_state_path(project_root), json.dumps(payload, ensure_ascii=False))


def _clear_server_state(project_root: Path, pid: int | None = None) -> None:
    state_path = _server_state_path(project_root)
    if pid is not None:
        current = _read_server_state(project_root)
        if current and int(current.get("pid") or 0) != pid:
            return
    with contextlib.suppress(OSError):
        state_path.unlink(missing_ok=True)


def _probe_refresh_server(port: int, timeout: float = 0.6) -> dict | None:
    url = f"http://127.0.0.1:{port}/api/health"
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 - loopback only
            if resp.status != 200:
                return None
            data = json.loads(resp.read().decode("utf-8"))
    except (OSError, ValueError, urllib.error.URLError):
        return None
    return data if isinstance(data, dict) and data.get("ok") else None


def _build_refresh_config(port: int, token: str) -> dict:
    base = f"http://127.0.0.1:{port}"
    return {
        "port": port,
        "token": token,
        "endpoint": f"{base}/api/refresh",
        "health": f"{base}/api/health",
        "url": f"{base}/",
    }


def _find_existing_refresh_config(project_root: Path, html_path: Path) -> dict | None:
    state = _read_server_state(project_root)
    if not state:
        return None
    port = int(state.get("port") or 0)
    token = str(state.get("token") or "")
    if port <= 0 or not token:
        return None
    health = _probe_refresh_server(port)
    if not health:
        return None
    same_root = Path(str(health.get("root") or "")).resolve() == project_root.resolve()
    same_html = Path(str(health.get("html_path") or "")).resolve() == html_path.resolve()
    if not (same_root and same_html):
        return None
    expected_fp = _script_fingerprint()
    running_fp = str(health.get("script_fingerprint") or "")
    if expected_fp and running_fp != expected_fp:
        # 旧版守护进程仍在后台跑（例如更新了 count_code.py），主动请求其优雅退出并重启新版
        shutdown_req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/shutdown",
            method="POST",
            headers={"X-Report-Token": token},
        )
        with (
            contextlib.suppress(OSError, urllib.error.URLError),
            urllib.request.urlopen(shutdown_req, timeout=1.0),  # noqa: S310 - loopback only
        ):
            pass
        time.sleep(0.15)
        return None
    return _build_refresh_config(port, token)


class ReportRefreshServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_class: type[BaseHTTPRequestHandler],
        *,
        project_root: Path,
        html_path: Path,
        token: str,
        scan_options: dict,
        json_path: Path | None = None,
        idle_timeout: int = DEFAULT_IDLE_TIMEOUT,
    ) -> None:
        self.project_root = project_root.resolve()
        self.html_path = html_path.resolve()
        self.token = token
        self.scan_options = dict(scan_options)
        self.json_path = json_path.resolve() if json_path is not None else None
        self.idle_timeout = int(idle_timeout)
        self.refresh_lock = threading.Lock()
        self.last_activity = time.monotonic()
        self.stopping = False
        self.file_cache: dict[Path, tuple[int, int, bool, dict]] = {}
        self.git_cache: dict = {}
        self.repository_url = detect_repository_url(self.project_root)
        super().__init__(server_address, handler_class)

    @property
    def bound_port(self) -> int:
        return int(self.server_address[1])

    def refresh_config(self) -> dict:
        return _build_refresh_config(self.bound_port, self.token)


def create_refresh_server(
    project_root: Path,
    html_path: Path,
    *,
    port: int | None = None,
    token: str | None = None,
    scan_options: dict | None = None,
    json_path: Path | None = None,
    idle_timeout: int = DEFAULT_IDLE_TIMEOUT,
) -> ReportRefreshServer:
    resolved_root = project_root.resolve()
    resolved_html = html_path.resolve()
    resolved_token = token or secrets.token_urlsafe(18)
    opts = dict(scan_options or {})

    class RefreshRequestHandler(BaseHTTPRequestHandler):
        server: ReportRefreshServer

        def log_message(self, format: str, *args: object) -> None:
            return

        def _send_cors_headers(self) -> None:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Report-Token")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Cache-Control", "no-store")

        def _send_json(self, status: int, payload: dict) -> None:
            body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self._send_cors_headers()
            self.end_headers()
            self.wfile.write(body)

        def _check_token(self) -> bool:
            provided = str(self.headers.get("X-Report-Token") or "")
            return bool(provided) and secrets.compare_digest(provided, self.server.token)

        def do_OPTIONS(self) -> None:
            self.server.last_activity = time.monotonic()
            self.send_response(204)
            self._send_cors_headers()
            self.end_headers()

        def do_GET(self) -> None:
            self.server.last_activity = time.monotonic()
            route = urlsplit(self.path).path
            if route == "/api/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "root": str(self.server.project_root),
                        "html_path": str(self.server.html_path),
                        "pid": os.getpid(),
                        "busy": self.server.refresh_lock.locked(),
                        "script_fingerprint": _script_fingerprint(),
                    },
                )
                return
            if route in {"/", "/code_report.html", f"/{self.server.html_path.name}"}:
                if not self.server.html_path.is_file():
                    self._send_json(404, {"ok": False, "error": "report_not_found"})
                    return
                try:
                    data = self.server.html_path.read_bytes()
                except OSError as exc:
                    self._send_json(500, {"ok": False, "error": str(exc)})
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self._send_cors_headers()
                self.end_headers()
                self.wfile.write(data)
                return
            self._send_json(404, {"ok": False, "error": "not_found"})

        def do_POST(self) -> None:
            self.server.last_activity = time.monotonic()
            route = urlsplit(self.path).path
            if route == "/api/shutdown":
                if not self._check_token():
                    self._send_json(403, {"ok": False, "error": "forbidden"})
                    return
                self.server.stopping = True
                self._send_json(200, {"ok": True})
                threading.Thread(target=self.server.shutdown, daemon=True).start()
                return
            if route != "/api/refresh":
                self._send_json(404, {"ok": False, "error": "not_found"})
                return
            if not self._check_token():
                self._send_json(403, {"ok": False, "error": "forbidden"})
                return
            if not self.server.refresh_lock.acquire(blocking=False):
                self._send_json(409, {"ok": False, "error": "refresh_in_progress"})
                return
            try:
                started = time.perf_counter()
                result = collect_report_result(
                    self.server.project_root,
                    analyze_complexity=bool(self.server.scan_options.get("analyze_complexity", True)),
                    excluded_paths=frozenset(
                        p
                        for p in (self.server.html_path, self.server.json_path, self.server.scan_options.get("history_path"))
                        if p is not None
                    ),
                    no_git_daily=bool(self.server.scan_options.get("no_git_daily", False)),
                    days=int(self.server.scan_options.get("days", 30)),
                    author=self.server.scan_options.get("author"),
                    history_path=self.server.scan_options.get("history_path"),
                    prod_max_lines=self.server.scan_options.get("prod_max_lines"),
                    test_ratio_min=self.server.scan_options.get("test_ratio_min"),
                    file_cache=self.server.file_cache,
                    git_cache=self.server.git_cache,
                    repository_url=self.server.repository_url,
                )
                duration_ms = int((time.perf_counter() - started) * 1000)
                save_report_html(
                    result,
                    self.server.html_path,
                    refresh_config=self.server.refresh_config(),
                )
                if self.server.json_path is not None:
                    save_report_json(result, self.server.json_path)
                snapshot = build_live_snapshot(result, duration_ms=duration_ms)
                self.server.last_activity = time.monotonic()
                self._send_json(200, {"ok": True, "snapshot": snapshot})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            finally:
                self.server.refresh_lock.release()

    if port is not None:
        return ReportRefreshServer(
            ("127.0.0.1", port),
            RefreshRequestHandler,
            project_root=resolved_root,
            html_path=resolved_html,
            token=resolved_token,
            scan_options=opts,
            json_path=json_path,
            idle_timeout=idle_timeout,
        )

    preferred = _default_server_port(resolved_root)
    try:
        return ReportRefreshServer(
            ("127.0.0.1", preferred),
            RefreshRequestHandler,
            project_root=resolved_root,
            html_path=resolved_html,
            token=resolved_token,
            scan_options=opts,
            json_path=json_path,
            idle_timeout=idle_timeout,
        )
    except OSError:
        return ReportRefreshServer(
            ("127.0.0.1", 0),
            RefreshRequestHandler,
            project_root=resolved_root,
            html_path=resolved_html,
            token=resolved_token,
            scan_options=opts,
            json_path=json_path,
            idle_timeout=idle_timeout,
        )


def _start_idle_watchdog(server: ReportRefreshServer) -> None:
    if server.idle_timeout <= 0:
        return

    def _watch() -> None:
        while not server.stopping:
            time.sleep(30)
            if server.stopping:
                return
            if not server.refresh_lock.locked() and (time.monotonic() - server.last_activity > server.idle_timeout):
                server.stopping = True
                server.shutdown()
                return

    threading.Thread(target=_watch, daemon=True).start()


def ensure_refresh_daemon(
    project_root: Path,
    html_path: Path,
    *,
    port: int | None = None,
    json_path: Path | None = None,
    history_path: Path | None = None,
    no_complexity: bool = False,
    no_git_daily: bool = False,
    days: int = 30,
    author: str | None = None,
    gates: bool = False,
    gate_prod_max_lines: int | None = None,
    gate_test_ratio_min: float | None = None,
    idle_timeout: int = DEFAULT_IDLE_TIMEOUT,
) -> dict | None:
    """Reuse a healthy local refresh daemon or spawn a silent detached one."""
    resolved_root = project_root.resolve()
    resolved_html = html_path.resolve()
    existing = _find_existing_refresh_config(resolved_root, resolved_html)
    if existing is not None:
        return existing

    token = secrets.token_urlsafe(18)
    script_path = Path(__file__).resolve()
    executable = Path(sys.executable)
    if os.name == "nt":
        pythonw = executable.with_name("pythonw.exe")
        if pythonw.is_file():
            executable = pythonw

    cmd = [
        str(executable),
        str(script_path),
        "--serve-daemon",
        "--root",
        str(resolved_root),
        "--html",
        str(resolved_html),
        "--token",
        token,
        "--days",
        str(days),
        "--idle-timeout",
        str(idle_timeout),
    ]
    if port is not None:
        cmd.extend(["--port", str(port)])
    if json_path is not None:
        cmd.extend(["--json", str(json_path.resolve())])
    if history_path is not None:
        cmd.extend(["--history", str(history_path.resolve())])
    if no_complexity:
        cmd.append("--no-complexity")
    if no_git_daily:
        cmd.append("--no-git-daily")
    if author:
        cmd.extend(["--author", author])
    if gates:
        cmd.append("--gates")
    if gate_prod_max_lines is not None:
        cmd.extend(["--gate-prod-max-lines", str(gate_prod_max_lines)])
    if gate_test_ratio_min is not None:
        cmd.extend(["--gate-test-ratio-min", str(gate_test_ratio_min)])

    popen_kwargs: dict = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
        "cwd": str(resolved_root),
    }
    if os.name == "nt":
        popen_kwargs["creationflags"] = (
            getattr(subprocess, "CREATE_NO_WINDOW", 0)
            | getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        )
    else:
        popen_kwargs["start_new_session"] = True

    try:
        subprocess.Popen(cmd, **popen_kwargs)  # noqa: S603 - launches current script
    except OSError:
        return None

    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        state = _read_server_state(resolved_root)
        if state and state.get("token") == token:
            bound_port = int(state.get("port") or 0)
            if bound_port > 0 and _probe_refresh_server(bound_port, timeout=0.4):
                return _build_refresh_config(bound_port, token)
        time.sleep(0.1)
    return None


def run_refresh_server(server: ReportRefreshServer) -> None:
    _write_server_state(
        server.project_root,
        {
            "pid": os.getpid(),
            "port": server.bound_port,
            "token": server.token,
            "root": str(server.project_root),
            "html_path": str(server.html_path),
        },
    )
    _start_idle_watchdog(server)
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        server.stopping = True
        server.server_close()
        _clear_server_state(server.project_root, pid=os.getpid())


def open_report_html(report_path: str | Path, live_url: str | None = None) -> bool:
    """使用系统默认浏览器打开生成后的报告（优先使用本地实时刷新服务 URL）。"""
    try:
        if live_url:
            url = f"{live_url.rstrip('/')}/?v={time.time_ns()}#report-top"
        else:
            path = Path(report_path).expanduser().resolve()
            # 唯一 query 避免沿用旧会话滚动缓存；#report-top 定位报告顶部
            url = f"{path.as_uri()}?v={time.time_ns()}#report-top"
        return bool(webbrowser.open_new_tab(url))
    except (OSError, ValueError, webbrowser.Error):
        return False


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="统计当前项目代码量")
    parser.add_argument(
        "--root",
        default=".",
        metavar="PATH",
        help="待统计的项目根目录；默认使用当前工作目录",
    )
    parser.add_argument(
        "--html",
        nargs="?",
        default=None,
        metavar="PATH",
        help="导出 HTML 报告；默认生成项目根目录下的 code_report.html",
    )
    parser.add_argument(
        "--json",
        nargs="?",
        const=HISTORY_DEFAULT_NAME,
        default=None,
        metavar="PATH",
        help=f"导出 JSON 快照；省略路径时默认写入 {HISTORY_DEFAULT_NAME}",
    )
    parser.add_argument(
        "--history",
        default=None,
        metavar="PATH",
        help="读取上一份 JSON 报告并生成规模变化对比",
    )
    parser.add_argument(
        "--no-complexity",
        action="store_true",
        help="跳过复杂度热点分析以加快扫描",
    )
    parser.add_argument(
        "--gates",
        action="store_true",
        help=(f"启用默认质量门禁（生产文件 >{DEFAULT_GATE_PROD_MAX_LINES} 行，测试占比 <{DEFAULT_GATE_TEST_RATIO_MIN:.0f}%%）"),
    )
    parser.add_argument(
        "--gate-prod-max-lines",
        type=int,
        default=None,
        metavar="N",
        help="生产文件总行数上限；超过则门禁失败",
    )
    parser.add_argument(
        "--gate-test-ratio-min",
        type=float,
        default=None,
        metavar="PCT",
        help="测试有效代码占比下限（百分比）；低于则门禁失败",
    )
    parser.add_argument(
        "--days",
        type=int,
        default=30,
        metavar="N",
        help="统计最近 N 天的每日 Git diff（默认 30；0 表示全部历史）",
    )
    parser.add_argument(
        "--author",
        default=None,
        metavar="PATTERN",
        help="仅统计匹配指定作者的每日 Git diff（透传给 git log --author）",
    )
    parser.add_argument(
        "--no-git-daily",
        action="store_true",
        help="跳过每日 Git diff 变更统计",
    )
    parser.add_argument(
        "--open",
        action="store_true",
        help="生成报告后立即使用默认浏览器打开 HTML",
    )
    parser.add_argument(
        "--serve",
        action="store_true",
        help="启动前台本地刷新服务，支持网页按钮后台静默重跑与增量动画更新",
    )
    parser.add_argument(
        "--no-server",
        action="store_true",
        help="仅生成静态 HTML，不自动启动后台刷新服务",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=None,
        metavar="PORT",
        help="本地刷新服务端口（默认按项目路径确定性分配）",
    )
    parser.add_argument(
        "--idle-timeout",
        type=int,
        default=DEFAULT_IDLE_TIMEOUT,
        metavar="SECONDS",
        help=f"后台刷新服务空闲自动退出秒数（默认 {DEFAULT_IDLE_TIMEOUT}，0 表示不自动退出）",
    )
    parser.add_argument("--serve-daemon", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--token", default=None, help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if args.days < 0:
        parser.error("--days 必须大于或等于 0")
    if args.gate_prod_max_lines is not None and args.gate_prod_max_lines < 0:
        parser.error("--gate-prod-max-lines 必须大于或等于 0")
    if args.gate_test_ratio_min is not None and not 0 <= args.gate_test_ratio_min <= 100:
        parser.error("--gate-test-ratio-min 必须在 0 到 100 之间")
    if args.port is not None and not 1 <= args.port <= 65535:
        parser.error("--port 必须在 1 到 65535 之间")
    if args.idle_timeout < 0:
        parser.error("--idle-timeout 必须大于或等于 0")
    return args


def main(argv: Sequence[str] | None = None) -> int:
    reconfigure_console_output()
    args = parse_args(argv)
    project_root = Path(args.root).expanduser().resolve()
    if not project_root.is_dir():
        print(f"项目目录不存在或不是目录：{project_root}", file=sys.stderr)
        return 2

    html_path = (Path(args.html).expanduser() if args.html else project_root / "code_report.html").resolve()
    json_path = Path(args.json).expanduser().resolve() if args.json else None
    history_path = Path(args.history).expanduser().resolve() if args.history else None
    if html_path in (json_path, history_path):
        print("HTML 输出路径必须与 JSON 输出及历史快照路径不同。", file=sys.stderr)
        return 2

    prod_max_lines = args.gate_prod_max_lines
    test_ratio_min = args.gate_test_ratio_min
    if args.gates:
        if prod_max_lines is None:
            prod_max_lines = DEFAULT_GATE_PROD_MAX_LINES
        if test_ratio_min is None:
            test_ratio_min = DEFAULT_GATE_TEST_RATIO_MIN

    scan_options = {
        "analyze_complexity": not args.no_complexity,
        "no_git_daily": bool(args.no_git_daily),
        "days": args.days,
        "author": args.author,
        "history_path": history_path,
        "prod_max_lines": prod_max_lines,
        "test_ratio_min": test_ratio_min,
    }

    if args.serve_daemon:
        server = create_refresh_server(
            project_root,
            html_path,
            port=args.port,
            token=args.token,
            scan_options=scan_options,
            json_path=json_path,
            idle_timeout=args.idle_timeout,
        )
        run_refresh_server(server)
        return 0

    try:
        result = collect_report_result(
            project_root,
            analyze_complexity=scan_options["analyze_complexity"],
            excluded_paths=frozenset(path for path in (html_path, json_path, history_path) if path is not None),
            no_git_daily=scan_options["no_git_daily"],
            days=scan_options["days"],
            author=scan_options["author"],
            history_path=scan_options["history_path"],
            prod_max_lines=scan_options["prod_max_lines"],
            test_ratio_min=scan_options["test_ratio_min"],
        )
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 2

    print_report(result)

    if args.serve:
        server = create_refresh_server(
            project_root,
            html_path,
            port=args.port,
            scan_options=scan_options,
            json_path=json_path,
            idle_timeout=args.idle_timeout,
        )
        refresh_config = server.refresh_config()
        try:
            html_path = save_report_html(result, html_path, refresh_config=refresh_config)
            print(f"HTML 报告已生成：{html_path}")
            if json_path is not None:
                json_path = save_report_json(result, json_path)
                print(f"JSON 报告已生成：{json_path}")
            print(f"实时刷新服务已启动：{refresh_config['url']} （按 Ctrl+C 退出）")
        except OSError as error:
            server.server_close()
            print(f"无法写入报告：{error}", file=sys.stderr)
            return 1
        if args.open and not open_report_html(html_path, live_url=refresh_config["url"]):
            print(f"无法自动打开浏览器，请手动打开：{refresh_config['url']}", file=sys.stderr)
        run_refresh_server(server)
        return 0

    refresh_config: dict | None = None
    if not args.no_server:
        if args.open or sys.stdout.isatty():
            refresh_config = ensure_refresh_daemon(
                project_root,
                html_path,
                port=args.port,
                json_path=json_path,
                history_path=history_path,
                no_complexity=bool(args.no_complexity),
                no_git_daily=bool(args.no_git_daily),
                days=args.days,
                author=args.author,
                gates=bool(args.gates),
                gate_prod_max_lines=args.gate_prod_max_lines,
                gate_test_ratio_min=args.gate_test_ratio_min,
                idle_timeout=args.idle_timeout,
            )
        else:
            refresh_config = _find_existing_refresh_config(project_root, html_path)

    try:
        html_path = save_report_html(result, html_path, refresh_config=refresh_config)
        print(f"HTML 报告已生成：{html_path}")
        if refresh_config is not None:
            print(f"后台实时刷新已就绪：{refresh_config['url']}")
        if json_path is not None:
            json_path = save_report_json(result, json_path)
            print(f"JSON 报告已生成：{json_path}")
    except OSError as error:
        print(f"无法写入报告：{error}", file=sys.stderr)
        return 1
    live_url = refresh_config["url"] if refresh_config is not None else None
    if args.open and not open_report_html(html_path, live_url=live_url):
        print(f"无法自动打开浏览器，请手动打开：{live_url or html_path}", file=sys.stderr)
        return 1

    gates = result.get("gates") or {}
    if gates.get("enabled") and not gates.get("passed"):
        return 3
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
