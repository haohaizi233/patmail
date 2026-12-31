#!/usr/bin/env python3
"""结构化 Python 测试运行器（P1-06：零测试/全跳过不得放行）。

替代脆弱的控制台正则解析：基于 unittest.TestLoader/TestSuite/TextTestRunner/TestResult
产生结构化结果，写入 unittest-structured.json，并强制：

  - 发现测试数量为 0 → 失败（exit 1）
  - 执行测试数量为 0（全部跳过等价于零执行）→ 失败
  - 发现异常（导入错误等）→ 失败
  - unexpected success（预期失败却通过）按失败处理
  - 退出码与结构化报告一致
  - 测试总数低于 ci/python/test-baseline.json 的 minTests 下限 → 失败（防范围意外缩减；
    下限调整必须显式修改基线文件并说明原因，不得静默）

用法：
  python scripts/quality/python_test_runner.py --start-dir tests --pattern "*bridge_test.py" \
      --report test-results/python/unittest-structured.json [--baseline ci/python/test-baseline.json]
"""

from __future__ import annotations

import argparse
import datetime as _dt
import io
import json
import sys
import unittest
from pathlib import Path
from typing import Any


class StructuredResult(unittest.TextTestResult):
    """捕获逐项结果的结构化 TestResult。"""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.cases: list[dict[str, str]] = []
        self.whole_test_skips = 0
        self.active_test: unittest.TestCase | None = None

    def startTest(self, test: unittest.TestCase) -> None:
        super().startTest(test)
        self.active_test = test

    def stopTest(self, test: unittest.TestCase) -> None:
        super().stopTest(test)
        self.active_test = None

    def addSuccess(self, test: unittest.TestCase) -> None:
        super().addSuccess(test)
        self.cases.append({"name": str(test), "status": "passed"})

    def addError(self, test: unittest.TestCase, err: Any) -> None:
        super().addError(test, err)
        self.cases.append({"name": str(test), "status": "error"})

    def addFailure(self, test: unittest.TestCase, err: Any) -> None:
        super().addFailure(test, err)
        self.cases.append({"name": str(test), "status": "failed"})

    def addSkip(self, test: unittest.TestCase, reason: str) -> None:
        super().addSkip(test, reason)
        if test is self.active_test:
            self.whole_test_skips += 1
        self.cases.append({"name": str(test), "status": "skipped", "reason": reason})

    def addSubTest(self, test: unittest.TestCase, subtest: unittest.TestCase, err: Any) -> None:
        super().addSubTest(test, subtest, err)
        if err is not None:
            status = "failed" if issubclass(err[0], test.failureException) else "error"
            self.cases.append({"name": str(subtest), "status": status})

    def addExpectedFailure(self, test: unittest.TestCase, err: Any) -> None:
        super().addExpectedFailure(test, err)
        self.cases.append({"name": str(test), "status": "expected_failure"})

    def addUnexpectedSuccess(self, test: unittest.TestCase) -> None:
        super().addUnexpectedSuccess(test)
        self.cases.append({"name": str(test), "status": "unexpected_success"})


def main() -> int:
    parser = argparse.ArgumentParser(description="结构化 Python 测试运行器")
    parser.add_argument("--start-dir", required=True)
    parser.add_argument("--pattern", required=True)
    parser.add_argument("--top-level-dir", default=None)
    parser.add_argument("--report", required=True)
    parser.add_argument("--baseline", default=None, help="测试数量下限基线 JSON（minTests）")
    args = parser.parse_args()

    started_at = _dt.datetime.now(_dt.timezone.utc).isoformat()
    report: dict[str, Any] = {
        "schemaVersion": 1,
        "tool": "python-test-runner",
        "command": f"python_test_runner --start-dir {args.start_dir} --pattern {args.pattern}",
        "startedAt": started_at,
    }

    loader = unittest.TestLoader()
    try:
        suite = loader.discover(
            start_dir=args.start_dir,
            pattern=args.pattern,
            top_level_dir=args.top_level_dir or args.start_dir,
        )
    except Exception as exc:  # 发现异常：导入错误等
        report["discoveryError"] = str(exc)
        report["exitCode"] = 1
        report["finishedAt"] = _dt.datetime.now(_dt.timezone.utc).isoformat()
        Path(args.report).parent.mkdir(parents=True, exist_ok=True)
        Path(args.report).write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"测试发现异常：{exc}", file=sys.stderr)
        return 1
    discovery_errors = list(loader.errors)
    discovered = suite.countTestCases()

    runner_stream = io.StringIO()
    runner = unittest.TextTestRunner(stream=runner_stream, resultclass=StructuredResult, verbosity=1)
    result: StructuredResult = runner.run(suite)

    executed = result.testsRun - result.whole_test_skips
    passed = sum(1 for c in result.cases if c["status"] == "passed")
    failed = len(result.failures)
    errors = len(result.errors)
    skipped = len(result.skipped)
    expected_failures = len(result.expectedFailures)
    unexpected = len(result.unexpectedSuccesses)

    problems: list[str] = []
    if discovery_errors:
        problems.append(f"测试发现存在收集错误：{discovery_errors}")
    if discovered == 0 or executed == 0:
        problems.append("发现/执行的测试数量为 0，不得放行")
    if failed + errors > 0:
        problems.append(f"存在 {failed} 失败 / {errors} 错误")
    if unexpected > 0:
        problems.append(f"存在 {unexpected} 个 unexpected success（预期失败却通过，按失败处理）：{result.unexpectedSuccesses}")

    if args.baseline:
        baseline_path = Path(args.baseline)
        if not baseline_path.exists():
            problems.append(f"测试数量下限基线缺失：{baseline_path}")
        else:
            try:
                baseline = json.loads(baseline_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError as exc:
                problems.append(f"测试基线损坏：{exc}")
            else:
                min_tests = baseline.get("minTests")
                if not isinstance(min_tests, int) or min_tests <= 0:
                    problems.append("测试基线缺少合法 minTests")
                elif discovered < min_tests:
                    problems.append(f"测试数量 {discovered} 低于下限 {min_tests}（测试范围意外缩减；调整需显式更新 {baseline_path}）")

    finished_at = _dt.datetime.now(_dt.timezone.utc).isoformat()
    report.update(
        {
            "discoveredTests": discovered,
            "executedTests": executed,
            "passedTests": passed,
            "failedTests": failed,
            "errors": errors,
            "skippedTests": skipped,
            "expectedFailures": expected_failures,
            "unexpectedSuccesses": unexpected,
            "discoveryErrors": discovery_errors,
            "problems": problems,
            "cases": result.cases,
            "exitCode": 1 if problems else 0,
            "finishedAt": finished_at,
        }
    )
    Path(args.report).parent.mkdir(parents=True, exist_ok=True)
    Path(args.report).write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if problems:
        details = runner_stream.getvalue()
        if details.strip():
            print(details, file=sys.stderr, end='' if details.endswith('\n') else '\n')
        for problem in problems:
            print(f'✗ {problem}', file=sys.stderr)
        return 1
    print(f"结构化测试通过：{executed} 项执行 / {passed} 通过 / {skipped} 跳过 / {expected_failures} 预期失败")
    return 0


if __name__ == "__main__":
    sys.exit(main())
