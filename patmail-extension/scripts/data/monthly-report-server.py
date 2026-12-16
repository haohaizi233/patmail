#!/usr/bin/env python3
"""Read-only SQL Server aggregation service for PatMail 大客户月度报表.

Implements the calibrated 11-metric口径 from zdh_month1/fill_october_final.py
across IPEasy-D and IPEasy-X without storing any credentials in source control.

Usage:
  1) Start HTTP server (for local PatMail or FRP forwarding):
     python monthly-report-server.py --env-file path/to/config.env --host 127.0.0.1 --port 18790

  2) Export JSON offline for direct import into PatMail:
     python monthly-report-server.py --env-file path/to/config.env --month 2026-11 --out report-2026-11.json
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
import sys
from typing import Any
from urllib.parse import parse_qs, urlparse

DONE = "AND p.proc_status_id='3490D238-E99B-48E7-B0B9-46BF43A7C07F'"
EXCL = "AND cs.case_status_zh_cn NOT IN ('撤案','未递交')"
CN = "AND cc.country_id='CN'"
YANG_FILTER = (
    "AND EXISTS (SELECT 1 FROM p_applicant_list pa "
    "JOIN i_applicant ap ON ap.applicant_id=pa.applicant_id "
    "WHERE pa.obj_id=cc.case_id AND ap.applicant_name_cn LIKE '%阳光%')"
)

SUBS = ("发明", "实用新型", "外观设计")

D_GROUPS: dict[str, list[str]] = {
    "东风日产": ["=东风汽车有限公司东风日产乘用车公司"],
    "中国移动": ["中国移动%"],
    "中建科工": ["中建%"],
    "中煤科工": ["中煤科工"],
    "中邮消费金融": ["中邮消费金融"],
    "云南电网": ["云南电网"],
    "南方电网": ["南方电网%"],
    "地质大学": ["中国地质大学%"],
    "特变电工": ["特变电工"],
    "特检院": ["特种设备安全检验研究院"],
    "美的置业": ["美的置业%"],
    "运达能源": ["运达能源%"],
    "马上消费金融": ["马上消费%"],
    "鹏新旭": ["鹏新旭"],
    "美的集团": [
        "=美的集团",
        "美的家用空调",
        "美的厨房和热水",
        "美的工业技术",
        "美的小家电",
        "合肥美的",
        "美的中央研究院",
        "美的安得智联",
        "麦克罗",
        "美的电商",
        "美的创新平台",
        "美的总部IP",
        "美的AI创新中心",
        "美的洗衣机",
        "美的新能源",
        "美的智能制造研究院",
        "美的美智光电",
        "科陆",
    ],
    "OPPO": ["OPPO"],
    "中兴通讯": ["中兴通讯"],
    "中电数据": ["中电数据"],
    "中电金信": ["中电金信"],
    "五菱": ["五菱%"],
    "传音": ["传音"],
    "创维": ["创维%"],
    "北京大学": ["=北京大学"],
    "元鼎": ["%元鼎%"],
    "吉利": ["浙江吉利%"],
    "宁德时代": ["宁德时代%"],
    "招商银行": ["招商银行%", "招银理财%"],
    "汇川": ["汇川"],
    "研祥": ["研祥"],
    "赛力斯": ["赛力斯"],
    "阳光电源": ["%阳光电源%"],
    "中石油": ["中石油%"],
    "公牛集团": ["公牛%"],
    "前海微众": ["%微众%"],
    "国科大杭高院": ["国科大%"],
    "歌尔": ["歌尔%"],
    "海康威视": ["海康威视"],
    "爱奇迹": ["爱奇迹"],
    "荣耀终端": ["荣耀终端"],
    "莫界": ["莫界"],
    "360": ["360-%"],
    "TCL": ["TCL%"],
    "华润怡宝": ["华润怡宝"],
    "小鹏汽车": ["小鹏%"],
    "广和通": ["广和通"],
    "广汽丰田": ["广汽丰田"],
    "恒洁卫浴": ["恒洁%"],
    "惠科": ["惠科%"],
    "汇天": ["汇天"],
    "深圳先进院": ["深圳先进技术研究院"],
}

X_GROUPS: dict[str, list[str]] = {
    "阿维塔": ["%阿维塔%"],
    "菲亚兰德": ["%菲亚兰德%"],
}


def load_env_file(path: str | None) -> dict[str, str]:
    env: dict[str, str] = {}
    if path and os.path.isfile(path):
        with open(path, "r", encoding="utf-8") as fh:
            for raw in fh:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    for key in ("SLAVE_SERVER", "SLAVE_PORT", "SLAVE_USER", "SLAVE_PASSWORD", "DB_SERVER", "DB_PORT", "DB_USER", "DB_PASSWORD"):
        if os.environ.get(key):
            env[key] = os.environ[key]
    return env


def resolve_db_config(env: dict[str, str]) -> dict[str, str]:
    server = env.get("SLAVE_SERVER") or env.get("DB_SERVER") or ""
    port = env.get("SLAVE_PORT") or env.get("DB_PORT") or "8097"
    user = env.get("SLAVE_USER") or env.get("DB_USER") or ""
    password = env.get("SLAVE_PASSWORD") or env.get("DB_PASSWORD") or ""
    if not server or not user or not password:
        raise RuntimeError("Missing SLAVE_SERVER / SLAVE_USER / SLAVE_PASSWORD in env or --env-file")
    return {"server": server, "port": port, "user": user, "password": password}


def open_connection(cfg: dict[str, str], db_name: str) -> tuple[Any, str]:
    try:
        import pyodbc  # type: ignore

        conn = pyodbc.connect(
            f"DRIVER={{ODBC Driver 18 for SQL Server}};SERVER={cfg['server']},{cfg['port']};DATABASE={db_name};"
            f"UID={cfg['user']};PWD={cfg['password']};TrustServerCertificate=yes;Encrypt=no;",
            timeout=20,
        )
        return conn, "pyodbc"
    except ImportError:
        import pytds  # type: ignore

        conn = pytds.connect(
            server=cfg["server"],
            port=int(cfg["port"]),
            database=db_name,
            user=cfg["user"],
            password=cfg["password"],
            timeout=20,
            login_timeout=20,
        )
        return conn, "pytds"


def ids_for(cur: Any, kws: list[str], placeholder: str) -> list[str]:
    ids: list[str] = []
    for kw in kws:
        if kw.startswith("="):
            cur.execute(f"SELECT customer_id FROM c_customer WHERE customer_name = {placeholder}", (kw[1:],))
        else:
            pat = kw if "%" in kw else f"%{kw}%"
            cur.execute(f"SELECT customer_id FROM c_customer WHERE customer_name LIKE {placeholder}", (pat,))
        ids.extend(r[0] for r in cur.fetchall())
    return list(dict.fromkeys(ids))


def at3(d: dict[str, int]) -> list[int]:
    return [int(d.get("发明", 0) or 0), int(d.get("实用新型", 0) or 0), int(d.get("外观设计", 0) or 0)]


def extract_metrics(cur: Any, ids: list[str], ym: str, placeholder: str, cert_mode: str = "reg", yang: bool = False) -> dict[str, Any]:
    z: dict[str, Any] = {
        "申请": [0, 0, 0],
        "OA": [0, 0, 0],
        "授权": [0, 0, 0],
        "驳回": [0, 0, 0],
        "复审": [0, 0, 0],
        "PCT": [0, 0, 0],
        "海外": [0, 0, 0],
        "委CN": [0, 0, 0],
        "委WO": [0, 0, 0],
        "委涉外": [0, 0, 0],
        "委CN全": 0,
        "委WO全": 0,
        "委涉外全": 0,
        "撰写初稿": {},
        "答复初稿OA": {},
        "答复初稿复审": {},
    }
    if not ids:
        return z
    ph = ",".join([placeholder] * len(ids))
    yangc = YANG_FILTER if yang else ""

    def g(sql: str, params: list[Any]) -> list[int]:
        cur.execute(sql, tuple(params))
        return at3(dict(cur.fetchall()))

    z["申请"] = g(
        f"""SELECT at.apply_type_zh_cn, COUNT(DISTINCT p.case_id) FROM p_proc_info p
        JOIN p_case_info cc ON cc.case_id=p.case_id JOIN i_apply_type at ON at.apply_type_id=cc.apply_type_id
        LEFT JOIN i_case_status cs ON cs.case_status_id=cc.case_status_id
        WHERE cc.customer_id IN ({ph}) AND p.ctrl_proc_id IN (SELECT ctrl_proc_id FROM i_ctrl_proc WHERE ctrl_proc_code='AP')
          AND CONVERT(char(7),p.finish_date,120)={placeholder} {CN} {DONE} {EXCL} GROUP BY at.apply_type_zh_cn""",
        ids + [ym],
    )
    z["OA"] = g(
        f"""SELECT at.apply_type_zh_cn, COUNT(DISTINCT p.case_id) FROM p_proc_info p
        JOIN p_case_info cc ON cc.case_id=p.case_id JOIN i_apply_type at ON at.apply_type_id=cc.apply_type_id
        WHERE cc.customer_id IN ({ph}) AND p.ctrl_proc_id IN (SELECT ctrl_proc_id FROM i_ctrl_proc WHERE ctrl_proc_zh_cn='处理审查意见')
          AND CONVERT(char(7),p.finish_date,120)={placeholder} {CN} GROUP BY at.apply_type_zh_cn""",
        ids + [ym],
    )
    if cert_mode == "cert":
        z["授权"] = g(
            f"""SELECT at.apply_type_zh_cn, COUNT(DISTINCT p.case_id) FROM p_proc_info p
            JOIN p_case_info cc ON cc.case_id=p.case_id JOIN i_apply_type at ON at.apply_type_id=cc.apply_type_id
            LEFT JOIN i_business_type bt ON bt.business_type_id=cc.business_type_id
            WHERE cc.customer_id IN ({ph}) AND p.ctrl_proc_id IN (SELECT ctrl_proc_id FROM i_ctrl_proc WHERE ctrl_proc_zh_cn='取得证书')
              AND CONVERT(char(7),p.finish_date,120)={placeholder} {CN} {yangc}
              AND (bt.business_type_zh_cn IS NULL OR bt.business_type_zh_cn='普通新申请')
            GROUP BY at.apply_type_zh_cn""",
            ids + [ym],
        )
    else:
        z["授权"] = g(
            f"""SELECT at.apply_type_zh_cn, COUNT(DISTINCT o.case_id) FROM p_oa_info o
            JOIN p_case_info cc ON cc.case_id=o.case_id JOIN i_apply_type at ON at.apply_type_id=cc.apply_type_id
            WHERE cc.customer_id IN ({ph}) AND o.TongZhiShuMC='办理登记手续通知书'
              AND CONVERT(char(7),o.FaWenRQ,120)={placeholder} {CN} {yangc} GROUP BY at.apply_type_zh_cn""",
            ids + [ym],
        )
    z["驳回"] = g(
        f"""SELECT at.apply_type_zh_cn, COUNT(DISTINCT o.case_id) FROM p_oa_info o
        JOIN p_case_info cc ON cc.case_id=o.case_id JOIN i_apply_type at ON at.apply_type_id=cc.apply_type_id
        WHERE cc.customer_id IN ({ph}) AND o.TongZhiShuMC LIKE '%驳回决定%'
          AND CONVERT(char(7),o.FaWenRQ,120)={placeholder} {CN} GROUP BY at.apply_type_zh_cn""",
        ids + [ym],
    )
    for idx, sub in enumerate(SUBS):
        cur.execute(
            f"""SELECT COUNT(DISTINCT o.case_id) FROM p_oa_info o
            JOIN p_case_info cc ON cc.case_id=o.case_id JOIN i_apply_type at ON at.apply_type_id=cc.apply_type_id
            WHERE cc.customer_id IN ({ph}) AND o.TongZhiShuMC LIKE '复审请求受理通知书'
              AND CONVERT(char(7),o.FaWenRQ,120)={placeholder} {CN} AND at.apply_type_zh_cn={placeholder}""",
            tuple(ids + [ym, sub]),
        )
        z["复审"][idx] = int(cur.fetchone()[0] or 0)

    for key, btname in (("PCT", "PCT国际阶段"), ("海外", "PCT案件进入国家阶段")):
        z[key] = g(
            f"""SELECT at.apply_type_zh_cn, COUNT(*) FROM p_case_info cc
            JOIN i_apply_type at ON at.apply_type_id=cc.apply_type_id
            LEFT JOIN i_business_type bt ON bt.business_type_id=cc.business_type_id
            WHERE cc.customer_id IN ({ph}) AND bt.business_type_zh_cn={placeholder}
              AND CONVERT(char(7),cc.app_date,120)={placeholder} GROUP BY at.apply_type_zh_cn""",
            ids + [btname, ym],
        )

    for key, cond in (
        ("委CN", CN),
        ("委WO", "AND cc.country_id='WO'"),
        ("委涉外", "AND cc.country_id NOT IN ('CN','WO') AND cc.country_id IS NOT NULL"),
    ):
        z[key] = g(
            f"""SELECT at.apply_type_zh_cn, COUNT(DISTINCT p.case_id) FROM p_proc_info p
            JOIN p_case_info cc ON cc.case_id=p.case_id JOIN i_apply_type at ON at.apply_type_id=cc.apply_type_id
            LEFT JOIN i_case_status cs ON cs.case_status_id=cc.case_status_id
            WHERE cc.customer_id IN ({ph}) AND p.ctrl_proc_id IN (SELECT ctrl_proc_id FROM i_ctrl_proc WHERE ctrl_proc_code='AP')
              AND CONVERT(char(7),p.create_time,120)={placeholder} {cond} {EXCL} GROUP BY at.apply_type_zh_cn""",
            ids + [ym],
        )
        cur.execute(
            f"""SELECT COUNT(DISTINCT p.case_id) FROM p_proc_info p
            JOIN p_case_info cc ON cc.case_id=p.case_id
            LEFT JOIN i_case_status cs ON cs.case_status_id=cc.case_status_id
            WHERE cc.customer_id IN ({ph}) AND p.ctrl_proc_id IN (SELECT ctrl_proc_id FROM i_ctrl_proc WHERE ctrl_proc_code='AP')
              AND CONVERT(char(7),p.create_time,120)={placeholder} {cond} {EXCL}""",
            tuple(ids + [ym]),
        )
        z[key + "全"] = int(cur.fetchone()[0] or 0)

    def avg_diff(conds: str, base: str = "p.create_time") -> dict[str, float]:
        cur.execute(
            f"""SELECT at.apply_type_zh_cn,
            CASE WHEN p.back_date IS NOT NULL AND {base} IS NOT NULL THEN DATEDIFF(DAY, {base}, p.back_date) END
            FROM p_proc_info p
            JOIN p_case_info cc ON cc.case_id=p.case_id JOIN i_apply_type at ON at.apply_type_id=cc.apply_type_id
            WHERE cc.customer_id IN ({ph}) {conds} AND CONVERT(char(7),p.back_date,120)={placeholder}
              AND p.back_date IS NOT NULL AND {base} IS NOT NULL""",
            tuple(ids + [ym]),
        )
        vals: dict[str, list[int]] = {}
        for sub, dd in cur.fetchall():
            if dd is None:
                continue
            vals.setdefault(sub, []).append(int(dd))
        return {k: round(sum(v) / len(v), 2) for k, v in vals.items() if v}

    z["撰写初稿"] = avg_diff("AND p.ctrl_proc_id IN (SELECT ctrl_proc_id FROM i_ctrl_proc WHERE ctrl_proc_code='AP')")
    z["答复初稿OA"] = avg_diff(
        "AND p.ctrl_proc_id IN (SELECT ctrl_proc_id FROM i_ctrl_proc WHERE ctrl_proc_zh_cn='处理审查意见')",
        base="p.doc_date",
    )
    z["答复初稿复审"] = avg_diff(
        "AND p.ctrl_proc_id IN (SELECT ctrl_proc_id FROM i_ctrl_proc WHERE ctrl_proc_zh_cn IN ('请求复审','复审意见陈述'))",
        base="p.doc_date",
    )
    return z


def build_monthly_payload(cfg: dict[str, str], ym: str) -> dict[str, Any]:
    if not re.fullmatch(r"\d{4}-\d{2}", ym):
        raise ValueError("month must be YYYY-MM")
    customers: dict[str, Any] = {}

    conn_d, driver = open_connection(cfg, "IPEasy-D")
    placeholder = "?" if driver == "pyodbc" else "%s"
    try:
        cur = conn_d.cursor()
        for name, kws in D_GROUPS.items():
            customers[name] = extract_metrics(
                cur,
                ids_for(cur, kws, placeholder),
                ym,
                placeholder,
                cert_mode="cert" if name == "美的集团" else "reg",
                yang=(name == "阳光电源"),
            )
    finally:
        conn_d.close()

    conn_x, _ = open_connection(cfg, "IPEasy-X")
    try:
        cur = conn_x.cursor()
        for name, kws in X_GROUPS.items():
            customers[name] = extract_metrics(cur, ids_for(cur, kws, placeholder), ym, placeholder, cert_mode="reg")
    finally:
        conn_x.close()

    return {
        "version": 1,
        "month": ym,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "source": f"{cfg['server']}:{cfg['port']} ({driver})",
        "customers": customers,
    }


def make_handler(cfg: dict[str, str]):
    class MonthlyReportHandler(BaseHTTPRequestHandler):
        def _send_json(self, code: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self) -> None:  # noqa: N802
            self._send_json(200, {"ok": True})

        def do_GET(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            if parsed.path == "/health":
                try:
                    conn, driver = open_connection(cfg, "IPEasy-D")
                    conn.close()
                    self._send_json(200, {"ok": True, "server": f"{cfg['server']}:{cfg['port']}", "driver": driver})
                except Exception as exc:
                    self._send_json(503, {"ok": False, "error": str(exc)})
                return

            if parsed.path == "/api/monthly-report":
                qs = parse_qs(parsed.query)
                month = (qs.get("month") or [""])[0].strip()
                try:
                    payload = build_monthly_payload(cfg, month)
                    self._send_json(200, {"ok": True, "data": payload})
                except Exception as exc:
                    self._send_json(500, {"ok": False, "error": str(exc)})
                return

            self._send_json(404, {"ok": False, "error": "Not found"})

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            sys.stderr.write(f"[monthly-report] {self.address_string()} - {format % args}\n")

    return MonthlyReportHandler


def main() -> int:
    parser = argparse.ArgumentParser(description="PatMail 大客户月度报表只读 SQL 聚合服务")
    parser.add_argument("--env-file", default="", help="Optional .env / config.env path")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default 127.0.0.1)")
    parser.add_argument("--port", type=int, default=18790, help="Bind port (default 18790)")
    parser.add_argument("--month", default="", help="Export JSON for YYYY-MM instead of serving HTTP")
    parser.add_argument("--out", default="", help="Output JSON file path when --month is used")
    args = parser.parse_args()

    cfg = resolve_db_config(load_env_file(args.env_file or None))
    if args.month:
        payload = build_monthly_payload(cfg, args.month)
        raw = json.dumps(payload, ensure_ascii=False, indent=2)
        if args.out:
            with open(args.out, "w", encoding="utf-8") as fh:
                fh.write(raw)
            print(f"Exported {len(payload['customers'])} customers for {args.month} -> {args.out}")
        else:
            print(raw)
        return 0

    server = ThreadingHTTPServer((args.host, args.port), make_handler(cfg))
    print(f"PatMail monthly-report server listening on http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
