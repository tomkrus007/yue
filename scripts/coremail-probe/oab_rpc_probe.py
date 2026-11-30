#!/usr/bin/env python3
"""Coremail Stage 0：企业通讯录 oab:* 验证（macOS，走本机 Chrome 会话）。

原理：
  1. 从 Chrome 的 Cookies 库读出 mail.<host> 的会话 Cookie；
  2. 用 Keychain 里的 "Chrome Safe Storage" 派生密钥解密（v10，AES-128-CBC，
     明文前 32 字节是 Chrome 的域哈希，需要剥掉）；
  3. 带完整 Cookie 调 POST /coremail/s?func=oab:xxx&sid=...。

只读：仅调用 getDirectories / searchEx / listEx，不做任何写操作。
不打印 Cookie 值，只打印名字、长度和 sid 前缀。

用法：
  python3 scripts/coremail-probe/oab_rpc_probe.py
  python3 scripts/coremail-probe/oab_rpc_probe.py --host mail.yuexiu-finance.com

  # 验证 YX 自己内嵌 WebView 拿到的会话（Stage 3 验收用）
  python3 scripts/coremail-probe/oab_rpc_probe.py --from-app

前提：
  - 默认模式：Chrome 已登录网页版邮箱；首次运行可能弹 Keychain 授权。
  - `--from-app`：在 YX 里「通讯录 → 企业通讯录 → 登录」登录过一次（窗口可以关掉/隐藏）。
    读的是 WKWebView 自己的 Cookie 仓库（未加密），不需要密码、不碰钥匙串。
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import getpass
import hashlib
import json
import os
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import caldav_probe as transport  # 复用 http_request / report

PASS = "PASS"
FAIL = "FAIL"
WARN = "WARN"
report = transport.report

CHROME_COOKIE = os.path.expanduser(
    "~/Library/Application Support/Google/Chrome/{profile}/Cookies"
)
# WKWebView（Tauri）的持久 Cookie：macOS 存在 HTTPStorages 下的 binarycookies 里。
APP_COOKIE = os.path.expanduser("~/Library/HTTPStorages/com.tom.YX.binarycookies")


def keychain_password(item: str) -> str:
    proc = subprocess.run(
        ["security", "find-generic-password", "-w", "-s", item, "-a", "Chrome"],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        raise RuntimeError(f"读不到 Keychain 里的 {item}（可能需要点“允许”）")
    return proc.stdout.strip()


def decrypt(enc: bytes, key: bytes) -> str | None:
    if not enc.startswith(b"v10"):
        return None
    proc = subprocess.run(
        [
            "openssl", "enc", "-aes-128-cbc", "-d", "-nopad",
            "-K", key.hex(), "-iv", "20" * 16,
        ],
        input=enc[3:],
        capture_output=True,
    )
    raw = proc.stdout
    if not raw:
        return None
    pad = raw[-1]
    if 0 < pad <= 16:
        raw = raw[:-pad]
    if len(raw) > 32:  # Chrome 新格式：32 字节域哈希前缀
        raw = raw[32:]
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return None


def chrome_epoch(micros: int) -> dt.datetime | None:
    if not micros:
        return None
    return dt.datetime(1601, 1, 1) + dt.timedelta(microseconds=micros)


def load_chrome_cookies(host: str, profile: str, item: str) -> tuple[dict[str, str], dict[str, tuple[int, bool]]]:
    path = CHROME_COOKIE.format(profile=profile)
    if not os.path.exists(path):
        raise RuntimeError(f"找不到 Chrome Cookies：{path}")

    tmp = os.path.join(tempfile.gettempdir(), "yx_chrome_cookies.db")
    shutil.copyfile(path, tmp)
    try:
        con = sqlite3.connect(tmp)
        rows = con.execute(
            "select name, encrypted_value, expires_utc, is_persistent "
            "from cookies where host_key=?",
            (host,),
        ).fetchall()
        con.close()
    finally:
        os.unlink(tmp)

    if not rows:
        raise RuntimeError(f"Chrome 里没有 {host} 的 Cookie；请先登录网页版邮箱")

    key = hashlib.pbkdf2_hmac(
        "sha1", keychain_password(item).encode(), b"saltysalt", 1003, 16
    )
    jar: dict[str, str] = {}
    meta: dict[str, tuple[int, bool]] = {}
    for name, enc, expires, persistent in rows:
        value = decrypt(enc, key)
        if value:
            jar[name] = value
            meta[name] = (expires or 0, bool(persistent))
    return jar, meta


def load_app_cookies(host: str, path: str = APP_COOKIE) -> tuple[dict[str, str], dict[str, tuple[int, bool]]]:
    """从 YX 内嵌 WebView 的 Cookie 仓库读会话。

    为什么这条路径值得留：Stage 3 的会话就是「用户在内嵌窗口里登录一次」得到的，这里读的
    正是同一份 Cookie；能读通就说明 `oab_status` 的取 Cookie 逻辑和服务端会话都对得上。

    WKWebView 的 binarycookies 不加密（和 Chrome 的 v10 不同），格式：
    `cook` + 页数 + 每页大小 + 每页（cookie 数 + 偏移表），每条记录里 domain/name/path/value
    都是相对记录起点的偏移 + NUL 结尾字符串。
    """
    if not os.path.exists(path):
        raise RuntimeError(f"找不到 WebView Cookie 仓库：{path}（先在 YX 里打开一次企业通讯录登录窗口）")

    with open(path, "rb") as handle:
        data = handle.read()
    if data[:4] != b"cook":
        raise RuntimeError("不是 binarycookies 格式")

    pages = struct.unpack(">I", data[4:8])[0]
    sizes = [struct.unpack(">I", data[8 + 4 * i:12 + 4 * i])[0] for i in range(pages)]
    offset = 8 + 4 * pages
    host_key = host.lower()
    jar: dict[str, str] = {}
    meta: dict[str, tuple[int, bool]] = {}
    for size in sizes:
        page = data[offset:offset + size]
        offset += size
        count = struct.unpack("<I", page[4:8])[0]
        for index in range(count):
            start = struct.unpack("<I", page[8 + 4 * index:12 + 4 * index])[0]
            record = page[start:]

            def text(at: int) -> str:
                end = record.index(b"\x00", at)
                return record[at:end].decode("utf-8", "replace")

            domain_at, name_at, path_at, value_at = struct.unpack("<IIII", record[16:32])
            domain = text(domain_at).lstrip(".").lower()
            if not domain:
                continue
            if not (domain == host_key or host_key.endswith("." + domain)):
                continue
            name = text(name_at)
            jar[name] = text(value_at)
            expires = struct.unpack("<d", record[40:48])[0]
            meta[name] = (int(expires) if expires > 0 else 0, True)
    if not jar:
        raise RuntimeError(f"WebView 里没有 {host} 的 Cookie；请在 YX 里登录一次企业通讯录")
    return jar, meta


class Oab:
    def __init__(self, host: str, jar: dict[str, str], timeout: int = 30):
        self.host = host
        self.jar = jar
        self.timeout = timeout
        self.sid = jar.get("Coremail.sid")
        if not self.sid:
            raise RuntimeError("会话里没有 Coremail.sid")
        self.base = f"https://{host}"
        self.referer = f"{self.base}/coremail/XT/index.jsp?sid={self.sid}"

    def call(self, method: str, params: dict | None = None) -> dict:
        url = f"{self.base}/coremail/s?func={method}&sid={self.sid}"
        cookie = "; ".join(f"{k}={v}" for k, v in self.jar.items())
        started = time.perf_counter()
        r = transport.http_request(
            "POST",
            url,
            json.dumps(params or {}).encode(),
            {
                "Accept": "text/x-json",
                "Content-Type": 'text/x-json; tz="Asia/Shanghai"',
                "Referer": self.referer,
                "Cookie": cookie,
            },
            timeout=self.timeout,
        )
        elapsed = time.perf_counter() - started
        try:
            body = json.loads(r.text)
        except json.JSONDecodeError:
            raise RuntimeError(f"{method} 返回非 JSON：{r.status} {r.text[:120]}")
        body["_elapsed_ms"] = round(elapsed * 1000)
        body["_status"] = r.status
        return body

    @staticmethod
    def error(body: dict) -> str:
        msgs = body.get("messages") or []
        summary = msgs[0].get("summary") if msgs else ""
        return f"{body.get('code')}: {summary}"


def flatten(node: dict, prefix: str, out: list[dict]) -> None:
    dn = f"{prefix}/{node['id']}" if prefix else (node.get("dn") or node["id"])
    out.append(
        {
            "dn": dn,
            "name": node.get("name"),
            "childCount": node.get("childCount"),
            "email": node.get("email"),
            "hasOu": bool(node.get("ou")),
        }
    )
    for child in node.get("ou") or []:
        flatten(child, dn, out)


def probe(api: Oab, search_key: str) -> int:
    problems = 0

    # 1) 组织树（depth 6 才能拿全；746→3865 节点只多 38ms）
    started = time.perf_counter()
    tree = api.call(
        "oab:getDirectories",
        {"recursive": True, "attrIds": ["email"], "needChildCount": True, "depth": 6},
    )
    tree_ms = round((time.perf_counter() - started) * 1000)
    if tree.get("code") != "S_OK":
        report(FAIL, f"getDirectories 失败：{Oab.error(tree)}")
        return 1
    nodes: list[dict] = []
    for root in tree.get("var") or []:
        flatten(root, "", nodes)
    payload = json.dumps(tree)
    report(
        PASS,
        f"getDirectories：{len(tree['var'])} 个根目录 / {len(nodes)} 个节点 / "
        f"{tree_ms}ms / 约 {len(payload) // 1024}KB",
    )
    for node in nodes[:4]:
        print(
            f"       {node['dn']} | {node['name']} | "
            f"childCount={node['childCount']}"
        )

    # 2) 关键词搜索：searchEx 必须带 dn + recursive，否则永远空
    for key in (search_key, "zzzz-no-such-key"):
        body = api.call(
            "oab:searchEx",
            {
                "dn": "a",
                "recursive": True,
                "conditions": [
                    {"field": "@general", "operator": "contains", "operand": key}
                ],
                "limit": 20,
            },
        )
        if body.get("code") != "S_OK":
            report(FAIL, f"searchEx {key} 失败：{Oab.error(body)}")
            problems += 1
            continue
        values = body.get("var") or []
        hits = [v if isinstance(v, str) else v.get("email") for v in values]
        expect_hit = key != "zzzz-no-such-key"
        ok = bool(hits) == expect_hit
        report(
            PASS if ok else WARN,
            f"searchEx @general={key}：{len(hits)} 条（{body['_elapsed_ms']}ms）{hits[:3]}",
        )
        if not ok:
            problems += 1

    # 3) 写信补全用 autoMatch（不需要 @type）
    body = api.call(
        "oab:autoMatch",
        {
            "keyword": search_key,
            "limit": 5,
            "returnLimit": 5,
            "attrId": ["@id", "@type", "email", "true_name"],
        },
    )
    if body.get("code") == "S_OK" and body.get("var"):
        first = body["var"][0]
        report(
            PASS,
            f"autoMatch：{len(body['var'])} 条（{body['_elapsed_ms']}ms）"
            f"{first.get('true_name')} <{first.get('email')}> type={first.get('@type')}",
        )
    else:
        report(WARN, f"autoMatch 未返回结果：{Oab.error(body)}")
        problems += 1

    # 4) 按部门列成员：先在根目录的直属部门里找一个非空集合
    candidates = [n["dn"] for n in nodes if n["dn"].count("/") == 1][:20]
    listed = False
    for dn in candidates:
        body = api.call(
            "oab:listEx",
            {
                "dn": dn,
                "returnAttrs": ["@id", "@type", "email", "true_name"],
                "start": 0,
                "limit": 3,
            },
        )
        if body.get("code") == "S_OK" and (body.get("total") or 0) > 0:
            sample = body["var"][0]
            report(
                PASS,
                f"listEx dn={dn}：total={body.get('total')}（{body['_elapsed_ms']}ms）"
                f"{sample.get('true_name')} <{sample.get('email')}> "
                f"type={sample.get('@type')}",
            )
            listed = True
            break
    if not listed:
        report(WARN, "listEx 在根目录直属部门里没找到非空集合（可能成员都在更深层）")
        problems += 1

    # 5) @type 合法值：U=内部用户，X=外部联系人；G/O 应被拒
    accepted, rejected = [], []
    for cand in ("U", "X", "G", "O"):
        body = api.call(
            "oab:searchEx",
            {
                "dn": "a",
                "recursive": True,
                "conditions": [
                    {"field": "@general", "operator": "contains", "operand": search_key},
                    {"field": "@type", "operator": "in", "operand": [cand]},
                ],
                "limit": 3,
            },
        )
        (accepted if body.get("code") == "S_OK" else rejected).append(cand)
    report(
        PASS if accepted == ["U", "X"] and rejected == ["G", "O"] else WARN,
        f"@type 接受 {accepted}，拒绝 {rejected}",
    )

    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description="Coremail oab:* RPC probe（读取本机 Chrome 会话）")
    parser.add_argument("--host", default="mail.yuexiu-finance.com")
    parser.add_argument("--profile", default="Default")
    parser.add_argument("--keychain-item", default="Chrome Safe Storage")
    parser.add_argument("--search-key", default="peng.zhiqiang")
    parser.add_argument("--timeout", type=int, default=30)
    parser.add_argument(
        "--from-app",
        action="store_true",
        help="从 YX 内嵌 WebView 的 Cookie 仓库读会话（Stage 3 验收用，不需要钥匙串）",
    )
    parser.add_argument("--app-cookie", default=APP_COOKIE, help="WebView binarycookies 路径")
    args = parser.parse_args()

    try:
        if args.from_app:
            jar, meta = load_app_cookies(args.host, args.app_cookie)
        else:
            jar, meta = load_chrome_cookies(args.host, args.profile, args.keychain_item)
        sid = jar.get("Coremail.sid", "")
        expires, persistent = meta.get("Coremail.sid", (0, False))
        when = chrome_epoch(expires)
        report(
            PASS,
            f"读到 {len(jar)} 个 Cookie；sid 前缀 {sid[:6]}，"
            f"有效期 {'会话级' if not when else when.isoformat()}",
        )
        api = Oab(args.host, jar, args.timeout)
        problems = probe(api, args.search_key)
    except (RuntimeError, OSError, ValueError) as exc:
        report(FAIL, f"{type(exc).__name__}: {exc}")
        return 2

    print()
    print("结论：oab 读取链路通过。" if not problems else f"结论：有 {problems} 项待确认。")
    return 0 if not problems else 2


if __name__ == "__main__":
    sys.exit(main())
