#!/usr/bin/env python3
"""Coremail Stage 0：IMAP / SMTP 接入验证。

默认只读：连接 IMAPS、登录、列文件夹、读一封邮件头。
加 --send 才会通过 SMTPS 发一封测试邮件（默认只发给自己），
并检查「已发送」是否自动保存、收件箱是否收到。

用法：
  export CM_USER='you@yuexiu-finance.com'
  export CM_PASSWORD='<客户端专用密码>'
  python3 scripts/coremail-probe/imap_smtp_probe.py --host mail.yuexiu-finance.com
  python3 scripts/coremail-probe/imap_smtp_probe.py --host mail.yuexiu-finance.com --send

注意：
  - 不要用主密码；在网页版「设置 → 客户端专用密码」生成专用密码，测完吊销。
  - 脚本不落盘、不回显密码。
  - 只建立 TLS 连接，不提供关闭证书校验的开关。
"""

from __future__ import annotations

import argparse
import getpass
import imaplib
import os
import re
import smtplib
import ssl
import sys
import time
from email.message import EmailMessage
from email.utils import formatdate, make_msgid
from typing import Optional

PASS = "PASS"
FAIL = "FAIL"
WARN = "WARN"


def report(level: str, message: str) -> None:
    print(f"[{level}] {message}")


def connect_imap(host: str, port: int, timeout: int) -> imaplib.IMAP4_SSL:
    context = ssl.create_default_context()
    return imaplib.IMAP4_SSL(host, port, ssl_context=context, timeout=timeout)


def login(imap: imaplib.IMAP4_SSL, user: str, password: str) -> str:
    try:
        imap.login(user, password)
        return "LOGIN"
    except imaplib.IMAP4.error as exc:
        report(WARN, f"LOGIN 失败，尝试 AUTHENTICATE PLAIN：{exc}")
        imap.authenticate(
            "PLAIN", lambda _challenge: f"\0{user}\0{password}".encode()
        )
        return "AUTHENTICATE PLAIN"


def mailbox_from_list_line(line: str) -> Optional[str]:
    quoted = re.search(r'"([^"]*)"\s*$', line)
    if quoted:
        return quoted.group(1)
    parts = line.split()
    return parts[-1] if parts else None


def list_folders(imap: imaplib.IMAP4_SSL) -> list[str]:
    status, data = imap.list()
    if status != "OK":
        raise RuntimeError(f"LIST 失败：{status}")
    return [
        item.decode("utf-8", "replace") if isinstance(item, bytes) else str(item)
        for item in data
    ]


def pick_sent(folders: list[str]) -> Optional[str]:
    # 优先使用 \Sent 属性；其次按名字猜（Sent / 已发送 的 IMAP UTF-7 形式可能不同）
    for line in folders:
        if re.search(r"\\Sent\b", line, re.I):
            name = mailbox_from_list_line(line)
            if name:
                return name
    for line in folders:
        if re.search(r"\bsent\b", line, re.I):
            name = mailbox_from_list_line(line)
            if name:
                return name
    return None


def fetch_latest_header(imap: imaplib.IMAP4_SSL) -> None:
    status, _ = imap.select("INBOX", readonly=True)
    if status != "OK":
        raise RuntimeError("SELECT INBOX 失败")
    status, data = imap.search(None, "ALL")
    if status != "OK":
        raise RuntimeError("SEARCH INBOX 失败")
    ids = data[0].split()
    if not ids:
        report(WARN, "INBOX 为空，跳过 FETCH")
        return
    status, data = imap.fetch(
        ids[-1], "(BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)])"
    )
    if status != "OK":
        raise RuntimeError("FETCH 失败")
    header = b""
    for part in data:
        if isinstance(part, tuple):
            header += part[1]
    text = header.decode("utf-8", "replace").strip()
    report(PASS, f"读取最新邮件头成功（INBOX 共 {len(ids)} 封，取最后一封）")
    for line in text.splitlines()[:6]:
        print(f"       {line}")


def send_probe(args: argparse.Namespace, user: str, password: str) -> str:
    subject = f"YX IMAP/SMTP probe {int(time.time())}"
    recipient = args.to or user
    message = EmailMessage()
    message["From"] = user
    message["To"] = recipient
    message["Subject"] = subject
    message["Date"] = formatdate(localtime=True)
    message["Message-ID"] = make_msgid(domain=user.split("@")[-1])
    message.set_content("YX Stage 0 IMAP/SMTP probe. Safe to delete.\n")

    context = ssl.create_default_context()
    with smtplib.SMTP_SSL(
        args.host, args.smtp_port, context=context, timeout=args.timeout
    ) as smtp:
        smtp.login(user, password)
        smtp.send_message(message)
    report(PASS, f"SMTP 发送成功：{user} -> {recipient}，主题 {subject}")
    return subject


def count_subject(
    imap: imaplib.IMAP4_SSL, mailbox: str, subject: str
) -> Optional[int]:
    status, _ = imap.select(mailbox, readonly=True)
    if status != "OK":
        return None
    status, data = imap.search(None, "SUBJECT", f'"{subject}"')
    if status != "OK":
        return None
    return len(data[0].split())


def main() -> int:
    parser = argparse.ArgumentParser(description="Coremail IMAP/SMTP Stage 0 probe")
    parser.add_argument("--host", default="mail.yuexiu-finance.com")
    parser.add_argument("--imap-port", type=int, default=993)
    parser.add_argument("--smtp-port", type=int, default=465)
    parser.add_argument("--user", default=os.environ.get("CM_USER"))
    parser.add_argument("--password", default=os.environ.get("CM_PASSWORD"))
    parser.add_argument("--sent-folder", help="已发送文件夹名；不传则自动识别")
    parser.add_argument(
        "--send", action="store_true", help="发送一封测试邮件（默认只发给自己）"
    )
    parser.add_argument("--to", help="测试收件人；默认等于登录账号")
    parser.add_argument(
        "--wait",
        type=int,
        default=60,
        help="发信后轮询 Sent/INBOX 的上限秒数（默认 60，实测 10–30s 可见）",
    )
    parser.add_argument("--timeout", type=int, default=30)
    args = parser.parse_args()

    if not args.user:
        parser.error("缺少 --user 或 CM_USER")
    password = args.password or getpass.getpass("客户端专用密码: ")

    failures = 0
    imap = None
    try:
        imap = connect_imap(args.host, args.imap_port, args.timeout)
        report(
            PASS,
            f"IMAPS 连接成功：{args.host}:{args.imap_port}，TLS 证书校验通过",
        )
        print(f"       capabilities: {' '.join(imap.capabilities)}")

        method = login(imap, args.user, password)
        report(PASS, f"IMAP 登录成功（{method}）")

        folders = list_folders(imap)
        report(PASS, f"LIST 成功，共 {len(folders)} 个文件夹")
        for line in folders:
            print(f"       {line}")

        fetch_latest_header(imap)

        if args.send:
            subject = send_probe(args, args.user, password)
            sent = args.sent_folder or pick_sent(folders)
            if not sent:
                report(
                    WARN,
                    "未识别到「已发送」文件夹，请用 --sent-folder 指定后重跑",
                )
                failures += 1

            # Coremail 落库/投递有延迟（实测约 10–30s），必须轮询而不是固定睡一次
            started_at = time.monotonic()
            deadline = started_at + args.wait
            sent_count = 0
            inbox_count = 0
            while True:
                if sent:
                    sent_count = count_subject(imap, sent, subject) or 0
                inbox_count = count_subject(imap, "INBOX", subject) or 0
                elapsed = time.monotonic() - started_at
                if sent_count or inbox_count or time.monotonic() >= deadline:
                    break
                report(
                    WARN,
                    f"等待落库/投递中：Sent={sent_count} INBOX={inbox_count}"
                    f"（已等 {elapsed:.0f}s / 上限 {args.wait}s）",
                )
                time.sleep(10)

            if sent:
                if sent_count > 0:
                    report(
                        PASS,
                        f"已发送自动保存：{sent} 中找到 {sent_count} 封"
                        f"（发信后约 {elapsed:.0f}s 可见）",
                    )
                else:
                    report(
                        WARN,
                        f"已发送未自动保存（{sent} 中 0 封，已等 {elapsed:.0f}s）；"
                        "实现时需 IMAP APPEND",
                    )
                    failures += 1

            if inbox_count:
                report(
                    PASS,
                    f"收件箱已收到测试邮件（{inbox_count} 封，"
                    f"发信后约 {elapsed:.0f}s 可见）",
                )
            else:
                report(
                    WARN,
                    f"收件箱 {elapsed:.0f}s 内未收到；检查投递延迟或垃圾邮件规则",
                )
    except (imaplib.IMAP4.error, smtplib.SMTPException, ssl.SSLError, OSError) as exc:
        report(FAIL, f"{type(exc).__name__}: {exc}")
        failures += 1
    finally:
        if imap is not None:
            try:
                imap.logout()
            except Exception:
                pass

    print()
    if failures:
        print(f"结论：有 {failures} 项未通过/待确认，见上面的 WARN/FAIL。")
        return 2
    print("结论：IMAP/SMTP 基础链路通过。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
