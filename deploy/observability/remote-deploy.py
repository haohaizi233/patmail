#!/usr/bin/env python3
"""Reusable .env-driven remote deploy and SSH port-forwarding tunnel helper."""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import select
import signal
import socket
import socketserver
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any

import paramiko

REPO_ROOT = Path(__file__).resolve().parents[2]
ENV_PATH = REPO_ROOT / ".env"
STATE_DIR = REPO_ROOT / "log" / "ssh-tunnel"
STATE_FILE = STATE_DIR / "tunnel.json"
LOG_FILE = STATE_DIR / "tunnel.log"


def _load_dotenv(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key:
            values[key] = val
    return values


def _cfg() -> dict[str, Any]:
    file_env = _load_dotenv(ENV_PATH)

    def get(key: str, default: str = "") -> str:
        return os.environ.get(key) or file_env.get(key) or default

    host = get("DEPLOY_SSH_HOST")
    user = get("DEPLOY_SSH_USER")
    password = get("DEPLOY_SSH_PASSWORD")
    if not host or not user or not password:
        raise SystemExit("Missing SSH config in root .env (required: DEPLOY_SSH_HOST, DEPLOY_SSH_USER, DEPLOY_SSH_PASSWORD).")
    return {
        "host": host,
        "port": int(get("DEPLOY_SSH_PORT", "22")),
        "user": user,
        "password": password,
        "remote_dir": get("DEPLOY_REMOTE_DIR", "/Users/mac/patmail-observability").rstrip("/"),
        "remote_port": int(get("DEPLOY_REMOTE_PORT", "8795")),
        "local_host": get("DEPLOY_TUNNEL_LOCAL_HOST", "127.0.0.1"),
        "local_port": int(get("DEPLOY_TUNNEL_LOCAL_PORT", "5433")),
        "tunnel_remote_host": get("DEPLOY_TUNNEL_REMOTE_HOST", "127.0.0.1"),
        "tunnel_remote_port": int(get("DEPLOY_TUNNEL_REMOTE_PORT", "5432")),
    }


def _connect_ssh(cfg: dict[str, Any]) -> paramiko.SSHClient:
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())  # noqa: S507 - intranet LAN deploy host configured in local .env
    client.connect(
        cfg["host"],
        port=cfg["port"],
        username=cfg["user"],
        password=cfg["password"],
        timeout=15,
        look_for_keys=False,
        allow_agent=False,
    )
    transport = client.get_transport()
    if transport is not None:
        transport.set_keepalive(30)
    return client


def _ssh_run(client: paramiko.SSHClient, cmd: str, *, check: bool = True, timeout: int = 90) -> str:
    _, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode("utf-8", "replace")
    err = stderr.read().decode("utf-8", "replace")
    rc = stdout.channel.recv_exit_status()
    if check and rc != 0:
        raise RuntimeError(f"remote command failed (rc={rc}): {cmd}\nSTDOUT:\n{out}\nSTDERR:\n{err}")
    return out


def _port_open(host: str, port: int, timeout: float = 0.8) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _pid_alive(pid: int | None) -> bool:
    if not pid or pid <= 0:
        return False
    if os.name == "nt":
        res = subprocess.run(  # noqa: S603
            ["tasklist", "/FI", f"PID eq {pid}", "/NH"],  # noqa: S607
            capture_output=True,
            text=True,
            check=False,
        )
        return str(pid) in res.stdout
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _read_state() -> dict[str, Any]:
    if not STATE_FILE.is_file():
        return {}
    try:
        data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_state(state: dict[str, Any]) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")


def cmd_deploy() -> int:
    cfg = _cfg()
    remote_base = cfg["remote_dir"]
    remote_port = cfg["remote_port"]
    server_dir = REPO_ROOT / "patmail-telemetry-server"
    web_dist = REPO_ROOT / "patmail-observability-web" / "dist"
    if not (web_dist / "index.html").is_file():
        raise SystemExit("patmail-observability-web/dist/index.html missing; run web build first.")
    local_index = (web_dist / "index.html").read_text(encoding="utf-8").strip()

    with tempfile.TemporaryDirectory() as tmp_dir:
        tar_path = Path(tmp_dir) / "deploy_bundle.tar.gz"
        print("[1/5] Packing server app, migrations, pyproject.toml, and web dist...")
        with tarfile.open(tar_path, "w:gz") as tf:
            for item in ("app", "migrations", "pyproject.toml"):
                tf.add(
                    server_dir / item,
                    arcname=item,
                    filter=lambda ti: None if ("__pycache__" in ti.name or ti.name.endswith(".pyc")) else ti,
                )
            tf.add(web_dist, arcname="static")
        print(f"    Bundle packed: {tar_path.stat().st_size:,} bytes")

        print(f"[2/5] Connecting & uploading to {cfg['user']}@{cfg['host']}:{remote_base}...")
        client = _connect_ssh(cfg)
        try:
            sftp = client.open_sftp()
            remote_tar = f"{remote_base}/deploy_bundle.tar.gz"
            sftp.put(str(tar_path), remote_tar)
            sftp.close()

            ts = datetime.now().strftime("%Y%m%d%H%M%S")
            bak_dir = f"{remote_base}/server.bak-deploy-{ts}"
            print(f"[3/5] Backing up to {bak_dir} & swapping code/static (preserving data/)...")
            _ssh_run(client, f"cp -a {remote_base}/server {bak_dir}")
            _ssh_run(
                client,
                f"mkdir -p {remote_base}/server_new && "
                f"tar -xzf {remote_tar} -C {remote_base}/server_new && "
                f"rm -rf {remote_base}/server/app {remote_base}/server/migrations {remote_base}/server/static && "
                f"mv {remote_base}/server_new/app {remote_base}/server/app && "
                f"mv {remote_base}/server_new/migrations {remote_base}/server/migrations && "
                f"mv {remote_base}/server_new/pyproject.toml {remote_base}/server/pyproject.toml && "
                f"mv {remote_base}/server_new/static {remote_base}/server/static && "
                f"rm -rf {remote_base}/server_new {remote_tar}",
            )

            print(f"[4/5] Restarting uvicorn on 127.0.0.1:{remote_port}...")
            old_pid = _ssh_run(client, f"cat {remote_base}/server.pid 2>/dev/null || true", check=False).strip()
            if old_pid.isdigit():
                _ssh_run(client, f"kill {old_pid} 2>/dev/null || true", check=False)
                for _ in range(20):
                    alive = _ssh_run(client, f"kill -0 {old_pid} 2>/dev/null && echo yes || echo no", check=False).strip()
                    if alive == "no":
                        break
                    time.sleep(0.3)

            _ssh_run(
                client,
                f"cd {remote_base}/server && "
                f"set -a && source {remote_base}/.env && set +a && "
                f"nohup {remote_base}/.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port {remote_port} "
                f">> {remote_base}/logs/server.log 2>&1 </dev/null & "
                f"echo $! > {remote_base}/server.pid",
            )
            new_pid = _ssh_run(client, f"cat {remote_base}/server.pid", check=False).strip()
            print(f"    Started new PID: {new_pid}")

            print("[5/5] Verifying live endpoints...")
            healthy = False
            for _ in range(20):
                probe = _ssh_run(
                    client,
                    f"curl -fsS http://127.0.0.1:{remote_port}/healthz 2>/dev/null || true",
                    check=False,
                ).strip()
                if '"ok"' in probe:
                    healthy = True
                    break
                time.sleep(0.5)
            if not healthy:
                tail = _ssh_run(client, f"tail -n 40 {remote_base}/logs/server.log", check=False)
                raise RuntimeError(f"Server did not become healthy.\n{tail}")

            print("    /healthz:", _ssh_run(client, f"curl -fsS http://127.0.0.1:{remote_port}/healthz").strip())
            print("    /readyz: ", _ssh_run(client, f"curl -fsS http://127.0.0.1:{remote_port}/readyz").strip())
            print(
                "    /config: ",
                _ssh_run(client, f"curl -fsS http://127.0.0.1:{remote_port}/api/v1/telemetry/config").strip(),
            )
            remote_index = _ssh_run(client, f"curl -fsS http://127.0.0.1:{remote_port}/").strip()
            print("    static index matches local:", remote_index == local_index)
            if remote_index != local_index:
                raise RuntimeError("Deployed static index.html does not match local dist/index.html")
        finally:
            client.close()
    print("DEPLOY COMPLETE!")
    return 0


class _ThreadingForwardServer(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True


def _cmd_tunnel_run() -> int:
    cfg = _cfg()
    stop_event = threading.Event()
    client_lock = threading.Lock()
    state: dict[str, Any] = {"client": None}

    def _get_transport() -> paramiko.Transport:
        with client_lock:
            cur: paramiko.SSHClient | None = state["client"]
            if cur is not None:
                t = cur.get_transport()
                if t is not None and t.is_active():
                    return t
                with contextlib.suppress(Exception):
                    cur.close()
            nxt = _connect_ssh(cfg)
            state["client"] = nxt
            t = nxt.get_transport()
            if t is None:
                raise RuntimeError("SSH transport unavailable")
            return t

    class Handler(socketserver.BaseRequestHandler):
        def handle(self) -> None:
            try:
                transport = _get_transport()
                chan = transport.open_channel(
                    "direct-tcpip",
                    (cfg["tunnel_remote_host"], cfg["tunnel_remote_port"]),
                    self.request.getpeername(),
                )
            except Exception:
                return
            try:
                while not stop_event.is_set():
                    r, _, _ = select.select([self.request, chan], [], [], 1.0)
                    if self.request in r:
                        data = self.request.recv(16384)
                        if not data:
                            break
                        chan.sendall(data)
                    if chan in r:
                        data = chan.recv(16384)
                        if not data:
                            break
                        self.request.sendall(data)
            finally:
                chan.close()
                self.request.close()

    def _handle_stop(_signum: int, _frame: Any) -> None:
        stop_event.set()

    signal.signal(signal.SIGTERM, _handle_stop)
    signal.signal(signal.SIGINT, _handle_stop)

    # Establish initial SSH session before binding so bad credentials fail fast.
    _get_transport()
    server = _ThreadingForwardServer((cfg["local_host"], cfg["local_port"]), Handler)
    _write_state(
        {
            "pid": os.getpid(),
            "localHost": cfg["local_host"],
            "localPort": cfg["local_port"],
            "remoteHost": cfg["tunnel_remote_host"],
            "remotePort": cfg["tunnel_remote_port"],
            "sshHost": cfg["host"],
            "startedAt": datetime.now().isoformat(),
        }
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        while not stop_event.is_set():
            time.sleep(0.5)
    finally:
        server.shutdown()
        server.server_close()
        with client_lock:
            cur = state["client"]
            if cur is not None:
                cur.close()
    return 0


def cmd_tunnel(action: str) -> int:
    cfg = _cfg()
    if action == "run":
        return _cmd_tunnel_run()

    st = _read_state()
    pid = int(st["pid"]) if isinstance(st.get("pid"), int) else None
    alive = _pid_alive(pid)
    listening = _port_open(cfg["local_host"], cfg["local_port"])

    if action == "status":
        print(
            json.dumps(
                {
                    "pid": pid,
                    "alive": alive,
                    "listening": listening,
                    "local": f"{cfg['local_host']}:{cfg['local_port']}",
                    "remote": f"{cfg['tunnel_remote_host']}:{cfg['tunnel_remote_port']}",
                    "sshHost": cfg["host"],
                },
                indent=2,
            )
        )
        return 0 if (alive and listening) else 1

    if action == "stop":
        if pid and alive:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, check=False)  # noqa: S603, S607
            else:
                os.kill(pid, signal.SIGTERM)
        if STATE_FILE.is_file():
            STATE_FILE.unlink()
        print(json.dumps({"stopped": True, "pid": pid}))
        return 0

    if action == "start":
        if alive and listening:
            print(
                json.dumps(
                    {
                        "reused": True,
                        "pid": pid,
                        "local": f"{cfg['local_host']}:{cfg['local_port']}",
                        "remote": f"{cfg['tunnel_remote_host']}:{cfg['tunnel_remote_port']}",
                    }
                )
            )
            return 0
        if listening and not alive:
            print(
                json.dumps(
                    {
                        "reused": True,
                        "pid": None,
                        "note": "port already listening externally",
                        "local": f"{cfg['local_host']}:{cfg['local_port']}",
                    }
                )
            )
            return 0
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        log_fh = LOG_FILE.open("ab")
        flags = 0
        if os.name == "nt":
            flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
        proc = subprocess.Popen(  # noqa: S603
            [sys.executable, str(Path(__file__).resolve()), "tunnel", "run"],
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=log_fh,
            creationflags=flags,
            close_fds=True,
        )
        log_fh.close()
        for _ in range(30):
            if _port_open(cfg["local_host"], cfg["local_port"]):
                print(
                    json.dumps(
                        {
                            "started": True,
                            "pid": proc.pid,
                            "local": f"{cfg['local_host']}:{cfg['local_port']}",
                            "remote": f"{cfg['tunnel_remote_host']}:{cfg['tunnel_remote_port']}",
                        }
                    )
                )
                return 0
            if proc.poll() is not None:
                break
            time.sleep(0.25)
        raise SystemExit(f"Failed to start SSH tunnel; see {LOG_FILE}")

    raise SystemExit(f"Unknown tunnel action: {action}")


def main() -> int:
    parser = argparse.ArgumentParser(description="PatMail reusable SSH deploy & tunnel helper")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("deploy", help="Deploy server & web dist to test host configured in root .env")
    t = sub.add_parser("tunnel", help="Manage reusable SSH tunnel configured in root .env")
    t.add_argument("action", choices=("start", "status", "stop", "run"))
    args = parser.parse_args()
    if args.cmd == "deploy":
        return cmd_deploy()
    return cmd_tunnel(args.action)


if __name__ == "__main__":
    raise SystemExit(main())
