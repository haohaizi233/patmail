"""启动器在下载间桥接退出后恢复服务；使用独立端口，不碰用户下载。"""

import importlib.util
import io
import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('patmail_launcher', Path(__file__).parents[2] / 'start.py')
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class LauncherSnapshotTests(unittest.TestCase):
    def test_refresh_uses_current_script_path_with_user_environment_fallback(self):
        with (
            patch.dict(os.environ, {}, clear=True),
            patch.object(launcher, 'user_env_value', return_value='fixture-only') as user_env,
            patch.object(launcher, 'tool_env', return_value={}),
            patch.object(launcher.subprocess, 'run') as run,
        ):
            run.return_value.returncode = 0
            launcher.pull_sme_customers()

        user_env.assert_called_once_with('DB_PWD')
        run.assert_called_once_with(
            [sys.executable, str(launcher.EXTENSION / 'scripts' / 'data' / 'pull-sme-customers.py')],
            cwd=launcher.EXTENSION,
            env={'DB_PWD': 'fixture-only'},
            check=False,
        )

    def test_missing_snapshot_script_is_reported_separately(self):
        with (
            tempfile.TemporaryDirectory() as empty_extension,
            patch.object(launcher, 'EXTENSION', Path(empty_extension)),
            patch.dict(os.environ, {'DB_PWD': 'fixture-only'}),
            patch.object(launcher.subprocess, 'run') as run,
            redirect_stdout(io.StringIO()) as output,
        ):
            launcher.pull_sme_customers()

        run.assert_not_called()
        self.assertIn('找不到中小客户快照脚本', output.getvalue())


class StructuredRunnerTests(unittest.TestCase):
    def test_subtest_failure_is_not_reported_as_pass(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'test_sample.py').write_text(
                'import unittest\n'
                'class Sample(unittest.TestCase):\n'
                '    def test_failure(self):\n'
                '        with self.subTest(index=1):\n'
                '            self.assertTrue(False)\n'
                '    @unittest.skip("fixture")\n'
                '    def test_skipped(self):\n'
                '        pass\n',
                encoding='utf-8',
            )
            report_path = root / 'report.json'
            runner_path = launcher.EXTENSION / 'scripts' / 'quality' / 'python-test-runner.py'
            result = launcher.subprocess.run(
                [
                    sys.executable,
                    str(runner_path),
                    '--start-dir',
                    str(root),
                    '--pattern',
                    'test_sample.py',
                    '--report',
                    str(report_path),
                ],
                capture_output=True,
                check=False,
            )
            report = json.loads(report_path.read_text(encoding='utf-8'))

        self.assertEqual(result.returncode, 1)
        self.assertEqual(report['failedTests'], 1)
        self.assertEqual(report['discoveredTests'], 2)
        self.assertEqual(report['executedTests'], 1)


class LauncherBridgeTests(unittest.TestCase):
    def test_recovers_bridge_lost_between_downloads(self):
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        stop = threading.Event()
        # 使用真实的解释器进程，避免 Windows venv 转发器代替被测桥接持有 Popen 句柄。
        bridge_python = getattr(sys, '_base_executable', None) or sys.executable
        with (
            tempfile.TemporaryDirectory() as cache_root,
            patch.dict(os.environ, {'LOCALAPPDATA': cache_root}),
            patch.object(launcher.sys, 'executable', bridge_python),
            patch.object(launcher, 'STREAM_BRIDGE_PORT', port, create=True),
        ):
            monitor = threading.Thread(target=launcher.monitor_stream_bridge, args=(stop, 0.05), daemon=True)
            try:
                launcher.start_stream_bridge()
                first = launcher.processes[-1]
                monitor.start()
                first.terminate()
                first.wait(timeout=3)
                deadline = time.monotonic() + 8
                restored = False
                while time.monotonic() < deadline:
                    try:
                        with urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=0.3) as response:
                            restored = json.load(response)['protocol'] == 'patmail-stream-v1'
                        if restored:
                            break
                    except (OSError, ValueError):
                        pass
                    time.sleep(0.05)
                self.assertTrue(restored, '桥接退出后应恢复，下一次下载无需手动重启')
                self.assertIsNot(launcher.processes[-1], first)
            finally:
                stop.set()
                if monitor.is_alive():
                    monitor.join(timeout=8)
                for process in launcher.processes:
                    if process.poll() is None:
                        process.terminate()
                    process.wait(timeout=3)
                launcher.processes.clear()


if __name__ == '__main__':
    unittest.main()
