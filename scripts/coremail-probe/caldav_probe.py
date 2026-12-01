#!/usr/bin/env python3
"""Coremail Stage 0：CalDAV 接入验证。

默认只读：发现 principal、列日历集合、统计事件数、抽样 GET。
加 --write --yes 才会在临时日历里 MKCALENDAR / PUT / GET / DELETE，
并在结束时删除临时日历。

用法：
  export CM_USER='you@yuexiu-finance.com'
  export CM_PASSWORD='<客户端专用密码>'
  python3 scripts/coremail-probe/caldav_probe.py --host mail.yuexiu-finance.com
  python3 scripts/coremail-probe/caldav_probe.py --host mail.yuexiu-finance.com --write --yes

注意：
  - 只用客户端专用密码，不用主密码。
  - --write 会写生产日历；脚本只操作自己新建的 yx-probe-* 日历，并在 finally 清理。
  - 不要用 calendar-query + time-range 做增量，服务端会忽略时间窗。
"""

from __future__ import annotations

import argparse
import base64
import getpass
import http.client
import os
import ssl
import sys
import time
import urllib.parse
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone

NS = {
    "d": "DAV:",
    "c": "urn:ietf:params:xml:ns:caldav",
    "cs": "http://calendarserver.org/ns/",
}

PASS = "PASS"
FAIL = "FAIL"
WARN = "WARN"

# Coremail 前置代理按 tgw_l7_route Cookie 做后端亲和；丢掉 Cookie 会把
# 后续请求打到别的节点（表现为 PUT 500、列表各有各的版本、GET 404）。
_COOKIE_JAR: dict[str, str] = {}


def report(level: str, message: str) -> None:
    print(f"[{level}] {message}")


def _absorb_cookies(headers: dict[str, str]) -> None:
    raw = headers.get("set-cookie")
    if not raw:
        return
    for part in raw.split(","):
        pair = part.split(";", 1)[0].strip()
        if "=" in pair:
            key, value = pair.split("=", 1)
            _COOKIE_JAR[key.strip()] = value.strip()


class HttpResult:
    def __init__(self, status: int, headers: dict[str, str], body: bytes, url: str):
        self.status = status
        self.headers = headers
        self.body = body
        self.url = url

    @property
    def text(self) -> str:
        return self.body.decode("utf-8", "replace")


def http_request(
    method: str,
    url: str,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: int = 30,
    redirects: int = 5,
) -> HttpResult:
    headers = dict(headers or {})
    for _ in range(redirects + 1):
        parts = urllib.parse.urlsplit(url)
        if parts.scheme not in ("http", "https"):
            raise ValueError(f"不支持的 URL：{url}")

        if parts.scheme == "https":
            conn = http.client.HTTPSConnection(
                parts.hostname,
                parts.port,
                timeout=timeout,
                context=ssl.create_default_context(),
            )
        else:
            conn = http.client.HTTPConnection(
                parts.hostname, parts.port, timeout=timeout
            )

        path = parts.path or "/"
        if parts.query:
            path += "?" + parts.query

        attempt_headers = dict(headers)
        if _COOKIE_JAR:
            cookie = "; ".join(f"{k}={v}" for k, v in _COOKIE_JAR.items())
            prior = attempt_headers.get("Cookie")
            attempt_headers["Cookie"] = (
                f"{prior}; {cookie}" if prior else cookie
            )

        conn.request(method, path, body=body, headers=attempt_headers)
        response = conn.getresponse()
        data = response.read()
        result = HttpResult(
            response.status,
            {key.lower(): value for key, value in response.getheaders()},
            data,
            url,
        )
        conn.close()
        _absorb_cookies(result.headers)

        location = result.headers.get("location")
        if result.status in (301, 302, 303, 307, 308) and location:
            url = urllib.parse.urljoin(url, location)
            if result.status == 303:
                method = "GET"
                body = None
            continue
        return result

    raise RuntimeError("重定向次数过多")


def basic_auth(user: str, password: str) -> dict[str, str]:
    token = base64.b64encode(f"{user}:{password}".encode()).decode("ascii")
    return {"Authorization": f"Basic {token}"}


def propfind_body(props: str) -> bytes:
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" '
        'xmlns:cs="http://calendarserver.org/ns/">\n'
        f"  <d:prop>{props}</d:prop>\n"
        "</d:propfind>\n"
    ).encode()


def propfind(
    url: str,
    props: str,
    depth: int,
    auth: dict[str, str],
    timeout: int,
) -> HttpResult:
    return http_request(
        "PROPFIND",
        url,
        propfind_body(props),
        {
            "Depth": str(depth),
            "Content-Type": "application/xml; charset=utf-8",
            **auth,
        },
        timeout=timeout,
    )


def parse_xml(result: HttpResult) -> ET.Element | None:
    try:
        return ET.fromstring(result.body)
    except ET.ParseError:
        return None


def find_href(root: ET.Element, prop_path: str) -> str | None:
    node = root.find(prop_path + "/d:href", NS)
    if node is not None and node.text:
        return node.text.strip()
    return None


def response_href(resp: ET.Element) -> str:
    return resp.findtext("d:href", default="", namespaces=NS).strip()


def as_absolute(base: str, href: str) -> str:
    return urllib.parse.urljoin(base, href)


def discover(base: str, auth: dict[str, str], timeout: int) -> str:
    result = propfind(base + "/.well-known/caldav", "", 0, auth, timeout)
    if result.status == 401:
        raise RuntimeError("CalDAV 认证失败（401）；确认使用的是客户端专用密码")
    if result.status not in (200, 207, 301, 302, 303, 307, 308):
        raise RuntimeError(f".well-known/caldav 返回 {result.status}")

    principal = result.url
    root = parse_xml(result)
    if root is not None:
        href = find_href(root, ".//d:current-user-principal")
        if href:
            principal = as_absolute(result.url, href)
    report(PASS, f"服务发现成功：{principal}")
    return principal


def read_principal(
    principal: str, auth: dict[str, str], timeout: int
) -> tuple[str, dict[str, str | None]]:
    props = (
        "<d:current-user-principal/>"
        "<c:calendar-home-set/>"
        "<c:schedule-inbox-URL/>"
        "<c:schedule-outbox-URL/>"
        "<d:displayname/>"
    )
    result = propfind(principal, props, 0, auth, timeout)
    if result.status != 207:
        raise RuntimeError(f"principal PROPFIND 返回 {result.status}")
    root = parse_xml(result)
    if root is None:
        raise RuntimeError("principal 响应不是合法 XML")

    home = find_href(root, ".//c:calendar-home-set")
    if not home:
        raise RuntimeError("principal 没有 calendar-home-set")
    home_url = as_absolute(principal, home)

    schedule = {
        "inbox": find_href(root, ".//c:schedule-inbox-URL"),
        "outbox": find_href(root, ".//c:schedule-outbox-URL"),
    }
    report(PASS, f"calendar-home-set：{home_url}")
    if schedule["inbox"] or schedule["outbox"]:
        report(WARN, f"服务端声明了调度端点：{schedule}")
    else:
        report(
            WARN,
            "没有 schedule-inbox-URL / schedule-outbox-URL；按实测预期，"
            "CalDAV 不承担会议邀请，必须自建 iMIP",
        )
    return home_url, schedule


def list_calendars(
    home_url: str, auth: dict[str, str], timeout: int
) -> list[dict[str, str]]:
    props = (
        "<d:resourcetype/>"
        "<d:displayname/>"
        "<cs:getctag/>"
        "<c:supported-calendar-component-set/>"
    )
    result = propfind(home_url, props, 1, auth, timeout)
    if result.status != 207:
        raise RuntimeError(f"calendar home PROPFIND 返回 {result.status}")
    root = parse_xml(result)
    if root is None:
        raise RuntimeError("calendar home 响应不是合法 XML")

    calendars: list[dict[str, str]] = []
    for resp in root.findall("d:response", NS):
        resourcetype = resp.find(".//d:resourcetype", NS)
        if resourcetype is None:
            continue
        if resourcetype.find("c:calendar", NS) is None:
            continue
        href = response_href(resp)
        calendars.append(
            {
                "url": as_absolute(home_url, href),
                "name": resp.findtext(
                    ".//d:displayname", default="", namespaces=NS
                ).strip(),
                "ctag": resp.findtext(
                    ".//cs:getctag", default="", namespaces=NS
                ).strip(),
            }
        )

    if not calendars:
        raise RuntimeError("没有找到 calendar 集合")

    # 代理列表会残留已删除集合的缓存条目，必须逐个 Depth:0 校验存活
    alive: list[dict[str, str]] = []
    for calendar in calendars:
        check = propfind(calendar["url"], "<d:resourcetype/>", 0, auth, timeout)
        if check.status == 207:
            alive.append(calendar)
        else:
            report(
                WARN,
                f"跳过失效的缓存条目（PROPFIND {check.status}）："
                f"{calendar['name'] or '(unnamed)'} {calendar['url']}",
            )
    if not alive:
        raise RuntimeError("所有 calendar 集合都不可访问")
    for calendar in alive:
        report(
            PASS,
            f"日历集合：{calendar['name'] or '(unnamed)'} "
            f"ctag={calendar['ctag'] or '(none)'} {calendar['url']}",
        )
    return alive


def pick_primary_calendar(
    calendars: list[dict[str, str]], wanted: str | None
) -> dict[str, str]:
    if wanted:
        for item in calendars:
            if wanted in (item["url"], item["name"]):
                return item
        raise RuntimeError(f"找不到日历：{wanted}")
    for item in calendars:
        if urllib.parse.urlsplit(item["url"]).path.rstrip("/").endswith(
            "/default"
        ):
            return item
    return calendars[0]


def list_events(
    calendar_url: str,
    auth: dict[str, str],
    timeout: int,
    sample_limit: int,
) -> list[str]:
    result = propfind(calendar_url, "<d:getetag/>", 1, auth, timeout)
    if result.status != 207:
        raise RuntimeError(f"事件列表 PROPFIND 返回 {result.status}")
    root = parse_xml(result)
    if root is None:
        raise RuntimeError("事件列表响应不是合法 XML")

    calendar_path = urllib.parse.urlsplit(calendar_url).path.rstrip("/")
    events: list[str] = []
    for resp in root.findall("d:response", NS):
        href = response_href(resp)
        if not href:
            continue
        url = as_absolute(calendar_url, href)
        if urllib.parse.urlsplit(url).path.rstrip("/") == calendar_path:
            continue
        events.append(url)

    report(PASS, f"事件资源共 {len(events)} 条（PROPFIND Depth:1）")

    if sample_limit > 0 and events:
        sample = events[:sample_limit]
        started = time.perf_counter()
        ok = 0
        for url in sample:
            got = http_request("GET", url, headers=auth, timeout=timeout)
            if got.status == 200:
                ok += 1
        elapsed = time.perf_counter() - started
        average = elapsed / len(sample)
        projected = average * len(events) / 60
        report(
            PASS,
            f"抽样 GET {len(sample)} 条：成功 {ok}，耗时 {elapsed:.1f}s，"
            f"平均 {average:.2f}s/条；全量约 {projected:.1f} 分钟",
        )

    return events


def check_calendar_query(
    calendar_url: str, auth: dict[str, str], timeout: int
) -> None:
    # 负向验证：服务端会忽略 time-range，只回集合自身 + 第一条资源
    body = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<c:calendar-query xmlns:d="DAV:" '
        'xmlns:c="urn:ietf:params:xml:ns:caldav">\n'
        "  <d:prop><d:getetag/></d:prop>\n"
        "  <c:filter><c:comp-filter name=\"VCALENDAR\">"
        "<c:comp-filter name=\"VEVENT\">"
        "<c:time-range start=\"20260101T000000Z\" end=\"20270101T000000Z\"/>"
        "</c:comp-filter></c:comp-filter></c:filter>\n"
        "</c:calendar-query>\n"
    ).encode()
    result = http_request(
        "REPORT",
        calendar_url,
        body,
        {
            "Depth": "1",
            "Content-Type": "application/xml; charset=utf-8",
            **auth,
        },
        timeout=timeout,
    )
    if result.status != 207:
        report(WARN, f"calendar-query 返回 {result.status}，不作为增量方案")
        return
    root = parse_xml(result)
    count = len(root.findall("d:response", NS)) if root is not None else -1
    report(
        WARN,
        f"calendar-query + time-range 返回 {count} 个 response；"
        "实测时间窗被完全忽略（返回全量事件），不要用它做增量",
    )


def find_calendar_by_name(
    home_url: str,
    auth: dict[str, str],
    timeout: int,
    display_name: str,
    attempts: int = 10,
    delay: float = 1.5,
) -> dict[str, str]:
    """MKCALENDAR 不返回 Location，且不同后端的 cas/ 列表缓存不一致；
    只能轮询 plain PROPFIND，按唯一 displayname 找到实际 fid。"""
    for _ in range(attempts):
        for item in list_calendars_quiet(home_url, auth, timeout):
            if item["name"] != display_name:
                continue
            # 同名条目可能来自其它后端的缓存，必须存活且为空
            check = propfind(item["url"], "<d:resourcetype/>", 0, auth, timeout)
            if check.status != 207:
                continue
            events = propfind(item["url"], "<d:getetag/>", 1, auth, timeout)
            if events.status != 207:
                continue
            root = parse_xml(events)
            if root is None:
                continue
            path = urllib.parse.urlsplit(item["url"]).path.rstrip("/")
            children = [
                resp
                for resp in root.findall("d:response", NS)
                if urllib.parse.urlsplit(
                    as_absolute(item["url"], response_href(resp))
                ).path.rstrip("/")
                != path
            ]
            if not children:
                return item
        time.sleep(delay)
    raise RuntimeError(f"MKCALENDAR 后找不到 displayname={display_name!r} 的日历")


def list_calendars_quiet(
    home_url: str, auth: dict[str, str], timeout: int
) -> list[dict[str, str]]:
    props = "<d:resourcetype/><d:displayname/>"
    result = propfind(home_url, props, 1, auth, timeout)
    if result.status != 207:
        raise RuntimeError(f"calendar home PROPFIND 返回 {result.status}")
    root = parse_xml(result)
    if root is None:
        raise RuntimeError("calendar home 响应不是合法 XML")
    calendars: list[dict[str, str]] = []
    for resp in root.findall("d:response", NS):
        resourcetype = resp.find(".//d:resourcetype", NS)
        if resourcetype is None or resourcetype.find("c:calendar", NS) is None:
            continue
        href = response_href(resp)
        calendars.append(
            {
                "url": as_absolute(home_url, href),
                "name": resp.findtext(
                    ".//d:displayname", default="", namespaces=NS
                ).strip(),
            }
        )
    return calendars


def find_event_href(
    calendar_url: str, auth: dict[str, str], timeout: int, uid: str
) -> dict[str, str] | None:
    """返回服务端真实存储的 href（含百分号编码）和 etag，删除必须用它。"""
    result = propfind(calendar_url, "<d:getetag/>", 1, auth, timeout)
    root = parse_xml(result)
    if root is None:
        return None
    calendar_path = urllib.parse.urlsplit(calendar_url).path.rstrip("/")
    for resp in root.findall("d:response", NS):
        href = response_href(resp)
        if not href:
            continue
        url = as_absolute(calendar_url, href)
        if urllib.parse.urlsplit(url).path.rstrip("/") == calendar_path:
            continue
        if uid.split("@")[0] in href:
            return {
                "href": href,
                "url": url,
                "etag": resp.findtext(".//d:getetag", default="", namespaces=NS).strip(),
            }
    return None


def write_probe(
    home_url: str,
    auth: dict[str, str],
    timeout: int,
    user: str,
) -> None:
    timestamp = time.strftime("%Y%m%d%H%M%S")
    display_name = f"YX Probe {timestamp}"
    collection_url = as_absolute(home_url, f"yx-probe-{timestamp}/")
    uid = f"yx-probe-{timestamp}@yuexiu-finance.com"

    collection_created = False
    calendar_url: str | None = None

    mkcalendar = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<c:mkcalendar xmlns:d="DAV:" '
        'xmlns:c="urn:ietf:params:xml:ns:caldav">\n'
        "  <d:set><d:prop>\n"
        f"    <d:displayname>{display_name}</d:displayname>\n"
        "    <c:supported-calendar-component-set>"
        '<c:comp name="VEVENT"/></c:supported-calendar-component-set>\n'
        "  </d:prop></d:set>\n"
        "</c:mkcalendar>\n"
    ).encode()

    try:
        created = http_request(
            "MKCALENDAR",
            collection_url,
            mkcalendar,
            {
                "Content-Type": "application/xml; charset=utf-8",
                **auth,
            },
            timeout=timeout,
        )
        if created.status not in (200, 201):
            raise RuntimeError(
                f"MKCALENDAR 返回 {created.status}：{created.text[:200]}"
            )
        collection_created = True
        report(PASS, f"MKCALENDAR 成功（{created.status}）：{collection_url}")

        calendar = find_calendar_by_name(home_url, auth, timeout, display_name)
        calendar_url = calendar["url"]
        report(
            PASS,
            f"新日历实际资源（数字 fid，MKCALENDAR 不返回 Location）：{calendar_url}",
        )

        now = datetime.now(timezone.utc)
        start = (now + timedelta(days=1)).replace(
            hour=2, minute=0, second=0, microsecond=0
        )
        end = start + timedelta(minutes=30)
        fmt = "%Y%m%dT%H%M%SZ"
        ics = "\r\n".join(
            [
                "BEGIN:VCALENDAR",
                "VERSION:2.0",
                "PRODID:-//YX//Stage0 Probe//CN",
                "METHOD:REQUEST",
                "BEGIN:VEVENT",
                f"UID:{uid}",
                f"DTSTAMP:{now.strftime(fmt)}",
                f"DTSTART:{start.strftime(fmt)}",
                f"DTEND:{end.strftime(fmt)}",
                "SUMMARY:YX CalDAV probe (safe to delete)",
                f"ORGANIZER:mailto:{user}",
                f"ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:{user}",
                "END:VEVENT",
                "END:VCALENDAR",
                "",
            ]
        ).encode()

        # 必须写到 cas/<fid>/<uid>.ics；写到 cas/<集合名>/ 会 500
        event_url = as_absolute(calendar_url, f"{uid}.ics")
        put = http_request(
            "PUT",
            event_url,
            ics,
            {
                "Content-Type": "text/calendar; charset=utf-8",
                "If-None-Match": "*",
                **auth,
            },
            timeout=timeout,
        )
        if put.status not in (200, 201, 204):
            raise RuntimeError(f"PUT 返回 {put.status}：{put.text[:200]}")
        report(PASS, f"PUT 事件成功（{put.status}）：{event_url}")

        stored = find_event_href(calendar_url, auth, timeout, uid)
        if stored is None:
            raise RuntimeError("PUT 成功但 PROPFIND 找不到事件资源")
        report(PASS, f"事件真实 href：{stored['href']} etag={stored['etag'] or '(none)'}")

        # 部分后端的 GET 会短暂 404，重试几次
        get = None
        for attempt in range(6):
            get = http_request("GET", stored["url"], headers=auth, timeout=timeout)
            if get.status == 200:
                break
            time.sleep(1)
        assert get is not None
        if get.status != 200:
            raise RuntimeError(
                f"GET 事件返回 {get.status}（href={stored['href']}；"
                "若 PUT 写到了残留 fid，GET 会 404）"
            )
        report(PASS, "GET 事件成功")
        method = next(
            (
                line.strip()
                for line in get.text.splitlines()
                if line.strip().upper().startswith("METHOD:")
            ),
            "(none)",
        )
        if method.upper() == "METHOD:PUBLISH":
            report(
                PASS,
                "读回 METHOD:PUBLISH；确认 REQUEST 被服务端改写，"
                "PUT 不会发邀请，邀请必须走 iMIP",
            )
        else:
            report(WARN, f"读回 {method}，与预期 PUBLISH 不一致")

        deleted = http_request(
            "DELETE",
            stored["url"],
            headers={**auth, **({"If-Match": stored["etag"]} if stored["etag"] else {})},
            timeout=timeout,
        )
        report(
            PASS if deleted.status in (200, 204) else WARN,
            f"DELETE 事件（用百分号编码 href）：{deleted.status}",
        )
    finally:
        if collection_created and calendar_url:
            deleted = http_request(
                "DELETE", calendar_url, headers=auth, timeout=timeout
            )
            report(
                PASS if deleted.status in (200, 204, 404) else WARN,
                f"清理临时日历（会连带删除未删掉的事件）：{deleted.status}",
            )


def main() -> int:
    parser = argparse.ArgumentParser(description="Coremail CalDAV Stage 0 probe")
    parser.add_argument("--host", default="mail.yuexiu-finance.com")
    parser.add_argument("--user", default=os.environ.get("CM_USER"))
    parser.add_argument("--password", default=os.environ.get("CM_PASSWORD"))
    parser.add_argument("--calendar", help="指定日历的 URL 或 displayname")
    parser.add_argument("--limit", type=int, default=10, help="抽样 GET 条数")
    parser.add_argument("--timeout", type=int, default=60)
    parser.add_argument("--write", action="store_true", help="写入临时日历做写测试")
    parser.add_argument("--yes", action="store_true", help="跳过 --write 的交互确认")
    args = parser.parse_args()

    if not args.user:
        parser.error("缺少 --user 或 CM_USER")
    password = args.password or getpass.getpass("客户端专用密码: ")
    auth = basic_auth(args.user, password)
    base = f"https://{args.host}"

    try:
        principal = discover(base, auth, args.timeout)
        home_url, _schedule = read_principal(principal, auth, args.timeout)
        calendars = list_calendars(home_url, auth, args.timeout)

        calendar = pick_primary_calendar(calendars, args.calendar)

        list_events(calendar["url"], auth, args.timeout, args.limit)
        check_calendar_query(calendar["url"], auth, args.timeout)

        if args.write:
            if not args.yes:
                answer = input("将新建临时日历并写入一条事件，输入 yes 继续：")
                if answer.strip().lower() != "yes":
                    report(WARN, "已取消写测试")
                    return 0
            write_probe(home_url, auth, args.timeout, args.user)
    except (RuntimeError, OSError, ValueError) as exc:
        report(FAIL, f"{type(exc).__name__}: {exc}")
        return 2

    print()
    print("结论：CalDAV 读取链路通过。" + (" 写测试已执行并清理。" if args.write else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
