"""Phase 11.1 W2 tests: Nginx/FRP template rendering and route/role matrix."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app

REPO_ROOT = Path(__file__).resolve().parents[2]
PILOT_PATH = REPO_ROOT / "deploy" / "observability" / "pilot.py"
FRPC_TEMPLATE = REPO_ROOT / "deploy" / "observability" / "frpc.toml.template"


def _load_pilot() -> Any:
    spec = importlib.util.spec_from_file_location("pilot_cli", PILOT_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_nginx_and_frpc_templates_parameterized_and_scoped() -> None:
    pilot = _load_pilot()

    intranet = pilot.render_nginx_config(
        topology="intranet-direct",
        server_name="telemetry.internal.test",
        upstream="127.0.0.1:8790",
        admin_cidrs=["10.20.0.0/16"],
    )
    assert "location = /healthz" in intranet
    assert "location = /api/v1/installations/enroll" in intranet
    assert "location /api/v1/telemetry/" in intranet
    assert "location = /readyz" in intranet
    assert "location /api/" in intranet
    assert "location /assets/" in intranet
    assert "allow 10.20.0.0/16;" in intranet
    assert "proxy_pass_header ETag;" in intranet
    assert "Content-Encoding" in intranet
    assert "18790" not in intranet

    cross = pilot.render_nginx_config(
        topology="controlled-cross-net",
        server_name="telemetry.edge.test",
        upstream="127.0.0.1:18790",
    )
    assert "http://127.0.0.1:18790" in cross

    frpc_text = FRPC_TEMPLATE.read_text(encoding="utf-8")
    assert "43.138.138.200" not in frpc_text
    assert "{{ .Envs.FRP_SERVER_ADDR }}" in frpc_text
    assert "{{ .Envs.FRP_REMOTE_PORT }}" in frpc_text
    assert "{{ .Envs.FRP_AUTH_TOKEN }}" in frpc_text


def test_api_errors_never_return_html_200(tmp_path: Path) -> None:
    db_url = f"sqlite:///{(tmp_path / 'route.db').as_posix()}"
    app = create_app(
        Settings(
            database_url=db_url,
            environment="production",
            admin_api_key="prod-admin-key-123456",
            allow_dev_header_auth=False,
            allow_public_enroll=False,
            allow_auto_enroll=False,
            max_batch_events=500,
            max_batch_bytes=2_048_000,
            max_decompressed_bytes=4_096_000,
            default_org_id="org-route",
        )
    )
    client = TestClient(app)

    r_unauth = client.get("/api/v1/metrics/overview")
    assert r_unauth.status_code == 401
    assert "application/json" in r_unauth.headers.get("content-type", "")

    r_missing = client.get("/api/v1/does-not-exist")
    assert r_missing.status_code == 404
    assert "application/json" in r_missing.headers.get("content-type", "")
