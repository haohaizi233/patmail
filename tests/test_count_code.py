import io
import json
import subprocess
import sys
import tempfile
import unittest
import warnings
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from count_code import (
    classify_module,
    classify_test_suite,
    evaluate_gates,
    main,
    normalize_repository_url,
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
