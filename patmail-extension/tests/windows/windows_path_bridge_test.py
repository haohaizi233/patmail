"""Windows 路径与持久化专项测试（仅在 Windows CI Job 单独运行）。

覆盖范围：中文/空格/特殊字符目录、原子替换与文件句柄释放、journal 持久化、
任务 ID 的路径穿越防护。全部在隔离临时目录内执行，不访问真实共享盘或客户文件。
说明：模拟 Windows 路径语义不等于真实 SMB/企业共享盘集成测试。
"""

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

_BRIDGE = Path(__file__).parents[2] / "scripts" / "download" / "bridge" / "stream-download-bridge.py"
_SPEC = importlib.util.spec_from_file_location("patmail_windows_bridge", _BRIDGE)
bridge = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(bridge)


class WindowsPathBridgeTests(unittest.TestCase):
    def test_unicode_and_space_directory_atomic_json(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / "下载 缓存 · 中文" / "子 目录"
            directory.mkdir(parents=True)
            target = directory / "task.json"
            payload = {"fileName": "专利证书 · 副本.pdf", "nested": ["中文", "with space"]}
            bridge.atomic_json(target, payload)
            self.assertEqual(json.loads(target.read_text("utf-8")), payload)
            # 原子替换后临时文件不残留、句柄已释放。
            self.assertFalse(target.with_suffix(".tmp").exists())
            bridge.atomic_json(target, {"fileName": "第二版.pdf"})
            self.assertEqual(json.loads(target.read_text("utf-8"))["fileName"], "第二版.pdf")

    def test_journal_roundtrip_in_unicode_directory(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / "缓存 目录"
            directory.mkdir()
            journal = directory / "task.log"
            bridge.ensure_journal(journal)
            record = json.dumps({"op": "追加", "value": "值"}).encode("utf-8")
            bridge.append_journal(journal, record)
            # 协议以 ensure_ascii 转义字节持久化；按 JSON 解析验证语义等价。
            self.assertEqual(json.loads(journal.read_text("utf-8")), {"op": "追加", "value": "值"})

    def test_task_id_rejects_path_traversal(self):
        traversal = ["../../etc/passwd", "..\\..\\windows\\system32", "a" * 36, "not-a-uuid", "../" + "a" * 36]
        for value in traversal:
            self.assertIsNone(bridge.TASK_ID.fullmatch(value), f"不应接受 {value!r}")

    def test_atomic_replace_releases_handle(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / "句柄 测试"
            directory.mkdir()
            source = directory / "source.bin"
            target = directory / "target.bin"
            source.write_bytes(b"content")
            handle = source.open("rb")
            self.assertEqual(handle.read(), b"content")
            handle.close()
            bridge.durable_replace(source, target)
            self.assertEqual(target.read_bytes(), b"content")
            self.assertFalse(source.exists())


if __name__ == "__main__":
    unittest.main()
