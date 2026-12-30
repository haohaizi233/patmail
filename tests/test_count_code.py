import io
import json
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import warnings
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from count_code import (
    _hidden_subprocess_kwargs,
    build_live_snapshot,
    classify_module,
    classify_test_suite,
    collect_daily_git_changes,
    create_refresh_server,
    evaluate_gates,
    main,
    normalize_repository_url,
    save_report_html,
    save_report_json,
    scan_project,
)


class ProductionFileGateTest(unittest.TestCase):
    def test_checks_production_files_outside_the_report_top_five(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tests = root / "tests"
            tests.mkdir()
            for index in range(5):
                (tests / f"test_{index}.py").write_text("pass\n" * 12, encoding="utf-8")
            for index in range(10):
                (root / f"prod_{index}.py").write_text("pass\n" * 10, encoding="utf-8")

            result = scan_project(root, analyze_complexity=False)
            gate = evaluate_gates(result, prod_max_lines=9, test_ratio_min=None)
            self.assertFalse(gate["passed"])
            self.assertEqual(len(gate["failures"]), 9)
            self.assertEqual(gate["failures"][-1], "另有 2 个生产大文件超限")

            path = save_report_json(result, root / "code_report.json")
            largest = json.loads(path.read_text(encoding="utf-8"))["largest_files"]
            self.assertEqual(len(largest), 5)
            self.assertTrue(all(item["is_test"] for item in largest))


class ReportOutputTest(unittest.TestCase):
    def test_remote_address_omits_userinfo_and_query_from_both_reports(self):
        remote = "https://fixture-user:fixture-password@example.test/org/project.git?key=fixture-query"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            html, snapshot = root / "report.html", root / "snapshot.json"
            response = subprocess.CompletedProcess([], 0, stdout=remote)
            with patch("count_code.subprocess.run", return_value=response), redirect_stdout(io.StringIO()):
                self.assertEqual(main(["--root", directory, "--html", str(html), "--json", str(snapshot)]), 0)
            for path in (html, snapshot):
                output = path.read_text(encoding="utf-8")
                self.assertTrue("https://example.test/org/project" in output, "sanitized link missing")
                self.assertFalse("fixture-password" in output or "fixture-query" in output, "credentials in report")
        self.assertEqual(normalize_repository_url("git@example.test:org/project.git"), "https://example.test/org/project")
        self.assertEqual(normalize_repository_url("ssh://git@example.test:2222/org/project.git"), "https://example.test/org/project")

    def test_default_report_and_custom_snapshot_do_not_pollute_counts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for branch in (root, root / "patmail-extension"):
                inventory = branch / "docs" / "architecture" / "dependency-inventory.json"
                inventory.parent.mkdir(parents=True)
                inventory.write_text("{}", encoding="utf-8")
            (root / "service.py").write_text("pass\n", encoding="utf-8")
            snapshot = root / "snapshot.json"
            caller = root / "caller"
            caller.mkdir()
            script = Path(__file__).resolve().parents[1] / "count_code.py"
            args = [sys.executable, str(script), "--root", directory, "--json", str(snapshot), "--no-complexity"]
            for _ in range(2):
                subprocess.run(args, cwd=caller, capture_output=True, check=True)
            self.assertTrue((root / "code_report.html").is_file())
            result = json.loads(snapshot.read_text(encoding="utf-8"))
            self.assertEqual(result["code_files"], 1)
            self.assertEqual(result["total_files"], 1)

    def test_invalid_history_and_colliding_outputs_fail_without_overwriting(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            snapshot = root / "report.json"
            snapshot.write_text('{"totals": "invalid"}', encoding="utf-8")
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                self.assertEqual(main(["--root", directory, "--history", str(snapshot)]), 2)
                self.assertEqual(main(["--root", directory, "--html", str(snapshot), "--json", str(snapshot)]), 2)
            self.assertEqual(snapshot.read_text(encoding="utf-8"), '{"totals": "invalid"}')

    def test_architecture_modules_get_their_own_buckets(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for layer in ("application", "infrastructure"):
                source = root / "patmail-extension" / "src" / layer / "billing" / "index.ts"
                source.parent.mkdir(parents=True)
                source.write_text("export {}\n", encoding="utf-8")
            result = scan_project(root, analyze_complexity=False)
            self.assertEqual(list(result["by_module"]), ["src/application", "src/infrastructure"])

    def test_excludes_dist_variants_delivery_and_diag_while_keeping_test_build_dir(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for ignored in (
                root / "patmail-extension" / "dist-chrome108" / "chunk.js",
                root / "patmail-extension" / "dist-firefox" / "app.js",
                root / "patmail-extension" / "delivery" / "bundle.js",
                root / "_diag" / "ssh_run.py",
            ):
                ignored.parent.mkdir(parents=True, exist_ok=True)
                ignored.write_text("console.log(1)\n", encoding="utf-8")

            kept_test = root / "patmail-extension" / "tests" / "unit" / "build" / "verify.test.ts"
            kept_test.parent.mkdir(parents=True, exist_ok=True)
            kept_test.write_text("it('ok', () => {})\n", encoding="utf-8")

            result = scan_project(root, analyze_complexity=False)
            self.assertEqual(result["code_files"], 1)
            self.assertEqual(result["totals"]["prod"]["files"], 0)
            self.assertEqual(result["totals"]["test"]["files"], 1)

    def test_classifies_desktop_manager_new_src_modules_and_test_suites(self):
        self.assertEqual(classify_module("patmail-desktop-manager/src/daemon.py"), "desktop-manager")
        self.assertEqual(classify_module("patmail-desktop-manager/native_host/host.py"), "desktop-manager")
        self.assertEqual(classify_module("patmail-desktop-manager/.github/workflows/ci.yml"), "ci")
        self.assertEqual(classify_module("patmail-desktop-manager/tests/test_bridge.py"), "tests")
        self.assertEqual(classify_module("patmail-extension/public/background.js"), "public")

        for bucket in ("schema", "case-contact", "popup", "services", "storage", "rules"):
            self.assertEqual(classify_module(f"patmail-extension/src/{bucket}/index.ts"), f"src/{bucket}")

        self.assertEqual(classify_test_suite("patmail-desktop-manager/tests/test_bridge.py", is_test=True), "desktop")
        self.assertEqual(classify_test_suite("patmail-desktop-manager/tests/windows/ps.ps1", is_test=True), "windows")
        self.assertEqual(classify_test_suite("patmail-extension/tests/architecture/deps.test.ts", is_test=True), "architecture")
        self.assertEqual(classify_test_suite("patmail-extension/tests/workflow/drag.ts", is_test=True), "workflow")
        self.assertEqual(classify_test_suite("patmail-extension/tests/windows/smoke.ps1", is_test=True), "windows")

    def test_excludes_venv_variants_and_pyvenv_cfg_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for ignored in (
                root / "patmail-desktop-manager" / ".venv-ci" / "Lib" / "site-packages" / "pkg.py",
                root / "venv-dev" / "lib.py",
                root / "custom_env" / "site.py",
            ):
                ignored.parent.mkdir(parents=True, exist_ok=True)
                ignored.write_text("x = 1\n", encoding="utf-8")
            (root / "custom_env" / "pyvenv.cfg").write_text("home = C:\\Python\n", encoding="utf-8")

            kept = root / "patmail-desktop-manager" / "src" / "app.py"
            kept.parent.mkdir(parents=True, exist_ok=True)
            kept.write_text("def main():\n    return 1\n", encoding="utf-8")

            result = scan_project(root, analyze_complexity=False)
            self.assertEqual(result["code_files"], 1)

    def test_python_ast_parsing_suppresses_syntax_warnings(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            test_file = root / "test_escape.py"
            test_file.write_text('def test_escape():\n    return "\\;"\n', encoding="utf-8")

            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always")
                result = scan_project(root, analyze_complexity=True)

            syntax_warnings = [w for w in caught if issubclass(w.category, SyntaxWarning)]
            self.assertEqual(syntax_warnings, [])
            self.assertEqual(result["test_cases"], 1)

    def test_classifies_telemetry_observability_and_deploy_modules(self):
        self.assertEqual(classify_module("patmail-extension/src/telemetry/core/sdk.ts"), "src/telemetry")
        self.assertEqual(classify_module("patmail-telemetry-server/app/main.py"), "telemetry-server")
        self.assertEqual(classify_module("patmail-telemetry-server/migrations/001_initial_schema.sql"), "telemetry-server")
        self.assertEqual(classify_module("patmail-telemetry-server/tests/test_telemetry_server.py"), "tests")
        self.assertEqual(classify_module("patmail-telemetry-server/docs/api.md"), "docs")
        self.assertEqual(classify_module("patmail-observability-web/src/App.vue"), "observability-web")
        self.assertEqual(classify_module("patmail-observability-web/tests/app.test.ts"), "tests")
        self.assertEqual(classify_module("deploy/observability/docker-compose.yml"), "deploy")

        self.assertEqual(
            classify_test_suite("patmail-telemetry-server/tests/test_telemetry_server.py", is_test=True),
            "telemetry-server",
        )
        self.assertEqual(
            classify_test_suite("patmail-telemetry-server/tests/integration/test_pg.py", is_test=True),
            "integration",
        )
        self.assertEqual(
            classify_test_suite("patmail-observability-web/tests/app.test.ts", is_test=True),
            "observability-web",
        )

    def test_scans_all_four_subprojects_and_skips_telemetry_runtime_dirs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            kept_files = (
                root / "patmail-extension" / "src" / "telemetry" / "index.ts",
                root / "patmail-desktop-manager" / "src" / "app.py",
                root / "patmail-telemetry-server" / "app" / "main.py",
                root / "patmail-telemetry-server" / "tests" / "test_health.py",
                root / "patmail-observability-web" / "src" / "main.ts",
                root / "patmail-observability-web" / "tests" / "app.test.ts",
            )
            for path in kept_files:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("x = 1\n", encoding="utf-8")

            ignored_files = (
                root / "patmail-telemetry-server" / "static" / "assets" / "index.js",
                root / "patmail-telemetry-server" / "data" / "seed.sql",
                root / "patmail-observability-web" / "dist" / "assets" / "index.js",
            )
            for path in ignored_files:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("console.log(1)\n", encoding="utf-8")

            result = scan_project(root, analyze_complexity=False)
            self.assertEqual(result["code_files"], len(kept_files))
            self.assertEqual(
                set(result["by_module"]),
                {"src/telemetry", "desktop-manager", "telemetry-server", "observability-web", "tests"},
            )
            self.assertEqual(set(result["by_suite"]), {"telemetry-server", "observability-web"})

    def test_excludes_artifacts_docs_evidence_and_generated_catalog_without_skipping_src_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ignored_files = (
                root / "artifacts" / "knowledge-ocean" / "graph.json",
                root / "artifacts" / "observability" / "benchmark-results.json",
                root / "patmail-desktop-manager" / "docs" / "evidence" / "phase3b-install-flow.json",
                root / "patmail-telemetry-server" / "app" / "catalog" / "measurement-catalog.json",
                root / "data" / "runtime.json",
            )
            for path in ignored_files:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('{"generated": true}\n', encoding="utf-8")

            kept_files = (
                root / "patmail-extension" / "src" / "hague" / "diagnostics" / "evidence" / "model.ts",
                root / "patmail-extension" / "scripts" / "ci" / "evidence" / "verify.mjs",
                root / "patmail-extension" / "scripts" / "data" / "helper.mjs",
            )
            for path in kept_files:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("export const ok = true\n", encoding="utf-8")

            result = scan_project(root, analyze_complexity=False)
            self.assertEqual(result["code_files"], len(kept_files))
            self.assertEqual(result["totals"]["prod"]["files"], len(kept_files))


class LiveRefreshServerTest(unittest.TestCase):
    def test_live_snapshot_contains_expected_sections(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "app.py").write_text("def hello():\n    return 1\n", encoding="utf-8")
            result = scan_project(root, analyze_complexity=False)
            snapshot = build_live_snapshot(result, duration_ms=123)
            self.assertEqual(snapshot["duration_ms"], 123)
            self.assertEqual(snapshot["kpis"]["code_files"], 1)
            self.assertEqual(snapshot["hero"]["effective_loc"], 2)
            self.assertIn("totals", snapshot["tables"])
            self.assertIn("languages", snapshot["tables"])
            self.assertIn("donut", snapshot)
            self.assertEqual(len(snapshot["insights"]), 4)

    def test_refresh_server_health_auth_cors_and_incremental_refresh(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            html_path = root / "code_report.html"
            (root / "app.py").write_text("x = 1\n", encoding="utf-8")
            initial = scan_project(root, analyze_complexity=False)
            test_token = f"tok-{root.name}"
            server = create_refresh_server(
                root,
                html_path,
                port=0,
                token=test_token,
                scan_options={"analyze_complexity": False, "no_git_daily": True},
                idle_timeout=0,
            )
            cfg = server.refresh_config()
            save_report_html(initial, html_path, refresh_config=cfg)
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
            thread.start()
            try:
                base = cfg["url"].rstrip("/")
                with urllib.request.urlopen(f"{base}/api/health", timeout=2) as resp:  # noqa: S310
                    self.assertEqual(resp.status, 200)
                    health = json.loads(resp.read().decode("utf-8"))
                    self.assertTrue(health["ok"])
                    self.assertEqual(Path(health["root"]).resolve(), root.resolve())

                options_req = urllib.request.Request(f"{base}/api/refresh", method="OPTIONS")  # noqa: S310
                with urllib.request.urlopen(options_req, timeout=2) as resp:  # noqa: S310
                    self.assertEqual(resp.status, 204)
                    self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "*")
                    self.assertEqual(resp.headers.get("Access-Control-Allow-Private-Network"), "true")

                with urllib.request.urlopen(f"{base}/", timeout=2) as resp:  # noqa: S310
                    self.assertEqual(resp.status, 200)
                    html = resp.read().decode("utf-8")
                    self.assertIn('id="report-refresh-btn"', html)
                    self.assertIn('id="report-refresh-config"', html)
                    self.assertIn(test_token, html)

                bad_req = urllib.request.Request(f"{base}/api/refresh", method="POST", headers={"X-Report-Token": "wrong"})  # noqa: S310
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(bad_req, timeout=2)  # noqa: S310
                self.assertEqual(ctx.exception.code, 403)

                (root / "extra.py").write_text("a = 1\nb = 2\n", encoding="utf-8")
                ok_req = urllib.request.Request(  # noqa: S310
                    f"{base}/api/refresh",
                    method="POST",
                    headers={"X-Report-Token": test_token},
                )
                with urllib.request.urlopen(ok_req, timeout=5) as resp:  # noqa: S310
                    self.assertEqual(resp.status, 200)
                    body = json.loads(resp.read().decode("utf-8"))
                    self.assertTrue(body["ok"])
                    self.assertEqual(body["snapshot"]["kpis"]["code_files"], 2)
                    self.assertEqual(body["snapshot"]["hero"]["effective_loc"], 3)

                updated_html = html_path.read_text(encoding="utf-8")
                self.assertIn('id="hero-effective-loc" data-num="3"', updated_html)
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)

    def test_hidden_subprocess_kwargs_suppresses_console_on_windows(self):
        with patch("count_code.os.name", "nt"):
            kwargs = _hidden_subprocess_kwargs()
            expected_flag = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            self.assertEqual(kwargs.get("creationflags"), expected_flag)
            if hasattr(subprocess, "STARTUPINFO"):
                self.assertIn("startupinfo", kwargs)

    def test_scan_project_file_cache_reuses_unchanged_and_invalidates_modified_or_deleted(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            f1 = root / "a.py"
            f2 = root / "b.py"
            f1.write_text("x = 1\n", encoding="utf-8")
            f2.write_text("y = 2\n", encoding="utf-8")
            file_cache = {}
            call_count = 0
            import count_code as cc

            real_count_lines = cc.count_lines

            def counting_count_lines(path):
                nonlocal call_count
                call_count += 1
                return real_count_lines(path)

            with patch.object(cc, "count_lines", side_effect=counting_count_lines):
                r1 = scan_project(root, analyze_complexity=False, file_cache=file_cache, repository_url="")
                self.assertEqual(r1["totals"]["all"]["code"], 2)
                self.assertEqual(call_count, 2)

                r2 = scan_project(root, analyze_complexity=False, file_cache=file_cache, repository_url="")
                self.assertEqual(r2["totals"]["all"]["code"], 2)
                self.assertEqual(call_count, 2)

                f1.write_text("x = 1\nx2 = 2\n", encoding="utf-8")
                r3 = scan_project(root, analyze_complexity=False, file_cache=file_cache, repository_url="")
                self.assertEqual(r3["totals"]["all"]["code"], 3)
                self.assertEqual(call_count, 3)

                f2.unlink()
                r4 = scan_project(root, analyze_complexity=False, file_cache=file_cache, repository_url="")
                self.assertEqual(r4["totals"]["all"]["code"], 2)
                self.assertEqual(len(file_cache), 1)

    def test_collect_daily_git_changes_reuses_git_log_cache_when_head_unchanged(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            git_cache = {}
            log_calls = 0

            diff_calls = 0

            def fake_git(_root, args, **_kwargs):
                nonlocal log_calls, diff_calls
                if args[:2] == ["rev-parse", "--is-inside-work-tree"]:
                    return "true\nabcdef123456\n"
                if args[0] == "log":
                    log_calls += 1
                    return "__COMMIT__\t2026-12-29T10:00:00+08:00\tabcdef123456\tDev\tfeat: init\n10\t2\tapp.py\n"
                if args[:2] == ["diff", "HEAD"]:
                    diff_calls += 1
                    return "3\t1\tapp.py\n" if diff_calls == 1 else "5\t1\tapp.py\n"
                return None

            with patch("count_code._run_git_command", side_effect=fake_git):
                d1 = collect_daily_git_changes(root, days=30, git_cache=git_cache)
                self.assertIsNotNone(d1)
                self.assertEqual(log_calls, 1)
                self.assertEqual(d1["working_tree"]["added"], 3)

                d2 = collect_daily_git_changes(root, days=30, git_cache=git_cache)
                self.assertIsNotNone(d2)
                self.assertEqual(log_calls, 1)
                self.assertEqual(d2["working_tree"]["added"], 5)
