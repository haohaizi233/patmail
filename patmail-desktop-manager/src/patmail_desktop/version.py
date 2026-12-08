import tomllib
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path
from typing import cast


def desktop_version() -> str:
    # A source checkout can be newer than an editable package installed elsewhere.
    source_config = Path(__file__).resolve().parents[2] / "pyproject.toml"
    if source_config.is_file():
        project = tomllib.loads(source_config.read_text(encoding="utf-8")).get("project", {})
        if project.get("name") == "patmail-desktop-manager":
            return cast(str, project["version"])
    try:
        return version("patmail-desktop-manager")
    except PackageNotFoundError:
        return ""
