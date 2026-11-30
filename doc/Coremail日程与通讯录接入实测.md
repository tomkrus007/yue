# Coremail 日程与通讯录接入实测（CalDAV / CardDAV / iMIP / oab）

实测日期：2026-11-30。对象：`https://mail.yuexiu-finance.com/` 的生产账号 `peng.zhiqiang@yuexiu-finance.com`，经账号本人授权，使用其生产账号完成读写验证。

**证据等级**：**实测**＝本轮直接发请求看到的结果；**静态**＝前端代码的直接事实；**推断**＝由实测/静态推导；**待验证**＝需对方确认或需额外授权动作。

**本次动作与清理**：全程只读为主，写操作仅限一个临时新建日历（`fid=101`），结束后已删除；临时「客户端专用密码」已删除；共三处落库动作可审计（新建日历一次、写入事件一次、发送两封测试邮件）。详见第 8 节。

相关文档：
- `doc/Coremail-Web版技术分析与接入评估.md`（实例身份、IMAP/SMTP 端口、私有 HTTP-RPC 规则）
- `doc/Pebble邮件客户端移植可行性研究.md`（IMAP/SMTP 复用与许可风险）
- `coremail/07-业务功能面.md`（日历/联系人符号量；第 242 行「未发现 caldav 字符串」）

---

## 0. 结论摘要

1. **CalDAV 真实可用**（读 + 写都通），不需要逆向私有 `cal:*`。端点由 `/.well-known/caldav` 服务发现，认证是 **Basic + 客户端专用密码**（完整邮箱地址作用户名）。
2. **CalDAV 不承担会议邀请**：主资源没有 `schedule-inbox-URL` / `schedule-outbox-URL`，`PUT` 事件不会触发任何邀请邮件。邀请必须由客户端自己发 **iMIP（RFC 6047）** 邮件。
3. **iMIP 可行且被正确解析**：SMTP 465 发出的 `text/calendar; method=REQUEST` 到达后，Coremail 的 `mbox:readMessage` 返回 `calendar.meetingRequestMethod="request"`、`meetingRequest.name`、`organizer` 均正确，说明第三方生成的 iTIP 邀请能被识别（**实测**）。收件人侧已在网页版确认看到「接受 / 暂定 / 拒绝」按钮 —— **发送→渲染→回执整条链路已验证闭合**。
4. **循环会议没有 RRULE**：737 条事件中 `RRULE` 命中 0，循环会议被服务端展开为独立实例（仅 3 条带 `RECURRENCE-ID`）。读只能得到实例，写循环会议要自己展开（**实测**）。
5. **`REPORT calendar-query` 不可靠**：带 `time-range` 的查询只返回集合内的第一条资源，时间过滤被忽略。可用同步路径只有「`PROPFIND Depth:1` 列 etag + 逐个 `GET`」，737 条约 8–10 分钟（约 0.65 s/条），必须做本地缓存与 etag 增量（**实测**）。
6. **企业通讯录不在 CalDAV/CardDAV 里**：CardDAV `/abs/default/` 存在但为空；同实例生成的 LDAP 配置里 `LDAPAccountHostName` 是空串（本租户未配 LDAP）。企业目录只能走私有 RPC `oab:getDirectories` / `oab:searchEx`，需要 Web 会话（**实测**）。
7. 对 `YX` 的形态建议：**日程与邀请 = CalDAV（读）+ 本地日程库 + 自建 iMIP（写邀请）；通讯录 = `oab:*` 另立一项独立工程**。日程+邀请可下调到 10–13 人日，通讯录 4–6 人日且需承担会话维护成本（见第 9 节）。

---

## 1. 端点与能力（实测）

### 1.1 服务发现

```
PROPFIND https://mail.yuexiu-finance.com/.well-known/caldav
Authorization: Basic base64(<邮箱>:<客户端专用密码>)
Depth: 0
```

| 请求 | 结果 |
| --- | --- |
| 未认证 `/.well-known/caldav` | `401` + `WWW-Authenticate: Basic realm="mail.yuexiu-finance.com"`（站点级 catch-all，**不能**据此判断有无 CalDAV） |
| 已认证 `/.well-known/caldav` | `302` → `/coremail/dav/users/peng.zhiqiang%40yuexiu-finance.com/` |
| 已认证 `/.well-known/carddav` | `302` → 同一 principal |
| `/.well-known/cardDAV` | `404`（路径大小写敏感） |
| `/caldav/`、`/dav/`、`/principals/` | `405 Not Allowed`，响应体署名 `cmproxy` |
| `/coremail/caldav/` | `501`（服务临时不可用页） |

结论：**不要猜路径**，唯一权威入口是 `.well-known` 的 302，或「设置 → 客户端设置 → Mac 配置」生成的 `.mobileconfig`。

### 1.2 Principal 与集合

`PROPFIND <principal>` 返回：

- `d:current-user-principal` → `/coremail/dav/users/peng.zhiqiang@yuexiu-finance.com/`
- `c:calendar-home-set` → `/coremail/dav/users/peng.zhiqiang@yuexiu-finance.com/cas/`
- `card:addressbook-home-set` → `/coremail/dav/users/peng.zhiqiang@yuexiu-finance.com/abs/default/`
- `c:calendar-user-address-set` → `mailto:peng.zhiqiang@yuexiu-finance.com`
- `c:schedule-inbox-URL` / `c:schedule-outbox-URL` / `d:supported-report-set` → 全部 `404 Not Found`（即**未实现 CalDAV 调度**）

`PROPFIND .../cas/ Depth:1` 得到唯一日历集合 `cas/default/`：

```
<d:resourcetype><d:collection/><cal:calendar/></d:resourcetype>
<d:displayname>Calendar</d:displayname>
<cal:supported-calendar-component-set><cal:comp name="VEVENT"/></cal:supported-calendar-component-set>
<cs:getctag>177105ccf3d03f4e40fe230954f5e370</cs:getctag>
<d:current-user-privilege-set> write / write-content / write-properties / read / read-acl / read-current-user-privilege-set
```

`c:calendar-description`、`d:sync-token` 为 `404`（**无 sync-collection**，只能靠 etag + ctag 做增量）。

### 1.3 DAV 能力头

```
OPTIONS .../cas/        200
DAV: 1,2,addressbook,calendar-access,calendar-schedule,calendar-auto-schedule
Allow: OPTIONS, GET, HEAD, POST, DELETE, TRACE, PROPPATCH, COPY, MOVE, LOCK, UNLOCK, PROPFIND, REPORT
```

注意：`Allow` 里**没有 PUT / MKCALENDAR**，但实际 `PUT`、`MKCALENDAR` 均可用（**实测**，见第 3 节）。`DAV` 头声明了 `calendar-schedule`，但 `schedule-inbox/outbox` 为空、`PUT` 不发邀请 —— **该声明不构成 iTIP 调度能力**。

### 1.4 配置描述文件（权威端点来源）

Web 端「Mac 配置」按钮走 `X.wmURL({func:'mobileConfig', template:'<可选项>'})`（**静态**，`bundle/X.fe3ef.js`）：

- 模板合法值：`imap` / `pop` / `calDav` / `cardDav` / `ldap`，多选用逗号拼接；`mailbox` 会返回 `202 {"code":"FA_UNSUPPORTED"}`。
- `template=calDav` 返回 `200`、`Content-Type: application/x-apple-aspen-config`、`Content-Disposition: inline; filename="cn.coremail.<账号>-a.mobileconfig"`，内含：

```
CalDAVAccountDescription  Coremail专业邮件系统
CalDAVHostName            mail.yuexiu-finance.com
CalDAVPort                443
CalDAVUseSSL              true
CalDAVUsername            <完整邮箱>
CalDAVPassword            (空，需用户另填客户端专用密码)
PayloadIdentifier         cn.coremail.<账号>-a.caldav
```

- **没有 `CalDAVPrincipalURL`**，客户端只能靠 `.well-known` 发现。
- `template=ldap` 返回 `LDAPAccountHostName` 为空串、`LDAPAccountUserName=uid=<邮箱>`、搜索基 `o=yuexiu-finance.com` —— 即**本租户未配置 LDAP 服务器**，与之前 389/636 无协议应答的结论一致。

---

## 2. 数据实测（只读，737 条全量）

### 2.1 枚举

```
PROPFIND .../cas/default/ Depth:1    →  207，共 737 条 .ics（外加集合自身）
GET       .../cas/default/<name>.ics →  全部 200
```

- 集合内共 **737** 个 `.ics`，最早事件 2018 年。
- 单文件 1.0–26 KB，平均约 4.6 KB。
- 串行 `GET` 737 条约 **8–10 分钟**（≈0.65 s/条），首次同步必须放后台并给进度。

### 2.2 字段完整性

```
BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Mailtech Inc//Coremail Calendar V1//EN
METHOD:PUBLISH
X-WR-CALNAME:Calendar
BEGIN:VTIMEZONE
TZID:China Standard Time
BEGIN:STANDARD
DTSTART:16010101T000000
TZOFFSETFROM:+0800
TZOFFSETTO:+0800
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
ORGANIZER;CN=廖均龙:mailto:liao.junlong@yuexiu-finance.com
ATTENDEE;ROLE=REQ-PARTICIPANT;CUTYPE=INDIVIDUAL;PARTSTAT=NEEDS-ACTION;RSVP=
 TRUE;CN=鄢勇:mailto:yan.yong@yuexiu-finance.com
DTSTART;TZID=China Standard Time:20200423T160000
DTSTAMP:20200423T045053Z
DTEND;TZID=China Standard Time:20200423T170000
LAST-MODIFIED:20200423T045053Z
SEQUENCE:0
LOCATION:钉钉视频会议
SUMMARY:4月23日架构师周例会
UID:040000008200E00074C5B7101A82E008000000000045DED26D19D601...
DESCRIPTION:各位架构师：\n计划2020-4-23（周四）16:00-17:00...
ATTACH;FILENAME=央行数字货币浅析（尚华益）.ppt:cid:6dfbe6111b73f1d85c56074fe512e6b5
URL:
TRANSP:OPAQUE
CATEGORIES:MEETING
CLASS:PUBLIC
STATUS:CONFIRMED
X-MICROSOFT-CDO-BUSYSTATUS:BUSY
X-MICROSOFT-CDO-APPT-SEQUENCE:0
X-MICROSOFT-DISALLOW-COUNTER:FALSE
END:VEVENT
END:VCALENDAR
```

字段统计（737 条样本）：

| 属性 | 命中数 | 说明 |
| --- | --- | --- |
| `UID` / `SEQUENCE` / `VTIMEZONE` / `ORGANIZER` | 737 | 全部齐备 |
| `ATTENDEE` | 725 | 含 `ROLE` / `PARTSTAT` / `RSVP` / `CN` |
| `STATUS:CONFIRMED` | 737 | 另有 `STATUS:TENTATIVE` 204 处 |
| `ATTACH` | 251 | 全部是 `cid:` 引用，正文在关联邮件里 |
| `VALARM` | 4 | 提醒极少落库 |
| `RECURRENCE-ID` | 3 | 循环实例 |
| **`RRULE`** | **0** | **循环会议被展开为独立实例** |

### 2.3 结论性限制

- **无 `RRULE`**：不能通过 CalDAV 还原「系列会议」，也无法用一次 `PUT` 写系列。要做循环会议只能客户端展开成多个实例（并自行维护 `RECURRENCE-ID` / `SEQUENCE`）。
- **附件只给引用**：`ATTACH;...:cid:xxx` 需要回到对应邮件取附件，CalDAV 单独拿不到文件。
- **时区值不统一**：中文 `TZID:中国标准时间` 与英文 `TZID:China Standard Time` 同时存在，解析需按 `VTIMEZONE` 实际内容而非按名称匹配。
- **会议内容含外部预订链接**：腾讯会议 `...@meeting.tencent.com` 的 UID 与预订链接出现在 `LOCATION` / `DESCRIPTION` 中，说明会议是「日历事件 + 第三方链接」，没有结构化会议室字段。

### 2.4 REPORT 不可靠（重要）

```
REPORT .../cas/default/
  calendar-query + comp-filter VEVENT + time-range 20261101T000000Z/20261201T000000Z
→ 207，但只返回 2 条 response：集合本身（calendar-data 404）+ 集合的第一个 .ics（一条 2020 年的事件）
```

即 `time-range` 被忽略、且只回一条。**不要用 `calendar-query` 做增量或时间窗拉取**，实测可行的只有：

1. `PROPFIND Depth:1` 取全部 `href + getetag`；
2. 与本地 etag 比对，只对变化的资源 `GET`；
3. `cs:getctag` 变化时再走一次步骤 1。

> **2026-11-30 复测补充**：同样在 `cas/default/`（737 条事件）上，用
> `<d:prop><d:getetag/></d:prop>` + `time-range` 分别查
> `2017-01-01~01-02`、`2026-11-01~12-01`、`2026-11-30~12-01`，
> 三次都返回 **738 个 response**（集合自身 + 全部 737 条），说明该请求形态下
> 时间窗被完全忽略，而不是"只回一条"。结论不变且更强：**`calendar-query`
> 的过滤行为不可依赖**，无论返回一条还是全量，都不能作为增量或时间窗来源。


---

## 3. 写入实测

在 `cas/` 下新建独立日历，避免污染默认日历：

| 操作 | 请求 | 结果 |
| --- | --- | --- |
| 新建日历 | `MKCALENDAR .../cas/yxtest-probe/` | `200`（非 201），webmail 立刻出现 `fid=101`「YX Probe」 |
| 写事件 | `PUT .../cas/101/<name>.ics` + `If-None-Match: *` | `201`，空响应体 |
| 读回 | `GET .../cas/101/<UID>.ics` | `200`，内容被规范化：`METHOD:REQUEST` → **`METHOD:PUBLISH`** |
| 删除事件 | `DELETE .../cas/101/<UID>.ics` | `204` |
| 删除日历 | `DELETE .../cas/101/` | `204`，`PROPFIND` 变 `404` |

两个必须记住的细节：

1. **资源名必须等于 UID**。PUT 到 `yx-caldav-probe-20261130.ics` 时返回 201，但服务端按 UID 存成 `yx-caldav-probe-20261130@yuexiu-finance.com.ics`，原路径 `GET` 是 404。
2. **PUT 不发邀请**。事件里带了 `ORGANIZER` + `ATTENDEE(RSVP=TRUE)`，Sent 里搜不到任何邀请邮件；`METHOD` 还被改写成 `PUBLISH`。这符合 1.2 的结论（无 outbox）。

> **2026-11-30 复测补充（写路径的三个坑）**：
>
> - `MKCALENDAR` 返回 `200` 且**没有 `Location`**，请求路径 `cas/<自取名字>/` 事后
>   `PROPFIND` 是 404；事件必须写到 `cas/<数字 fid>/<UID>.ics`，写到
>   `cas/<自取名字>/` 会 `500`。fid 只能从 `cas/` 的 `Depth:1` 列表里按
>   `displayname` 反查。
> - 前置代理按 `tgw_l7_route` Cookie 做后端亲和。丢掉 `MKCALENDAR` 响应下发的
>   这个 Cookie，后续 `PUT` 会随机 `500`、`GET` 会 `404`、`cas/` 列表会返回
>   不同后端各自的版本（已删除的集合仍留在缓存里）。客户端必须做 cookie jar。
> - 删除事件必须用 `PROPFIND` 返回的**百分号编码 href**（`%40`），用自己拼的
>   未编码 URL 会 `404`；`DELETE` 成功是 `204`。


---

## 4. 会议邀请：iMIP（实测）

### 4.1 发送方式

SMTP `465`（SSL）+ 客户端专用密码，MIME 结构：

```
Content-Type: multipart/alternative; boundary=...
  ├─ text/plain; charset=UTF-8
  └─ text/calendar; charset=UTF-8; method=REQUEST; name="meeting.ics"
     Content-Disposition: attachment; filename="meeting.ics"
     Content-Transfer-Encoding: base64
```

`text/calendar` 部分要求：

```
BEGIN:VCALENDAR
PRODID:-//YX//Custom Calendar//CN
VERSION:2.0
METHOD:REQUEST
BEGIN:VTIMEZONE
TZID:Asia/Shanghai
BEGIN:STANDARD
DTSTART:19700101T000000
TZOFFSETFROM:+0800
TZOFFSETTO:+0800
TZNAME:CST
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
UID:<唯一>
DTSTAMP:<UTC>
DTSTART;TZID=Asia/Shanghai:...
DTEND;TZID=Asia/Shanghai:...
SUMMARY:...
ORGANIZER;CN=...:mailto:<组织者>
ATTENDEE;CN=...;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:<参会人>
SEQUENCE:0
STATUS:CONFIRMED
TRANSP:OPAQUE
CLASS:PUBLIC
BEGIN:VALARM ... END:VALARM
END:VEVENT
END:VCALENDAR
```

### 4.2 到达后的解析结果

对自测邮件（发给自己）调用 `mbox:readMessage`，返回对象里出现 `calendar` 字段：

```
calendar.isOrganizer           = true
calendar.meetingRequestMethod  = "request"
calendar.meetingRequestPartId  = 2
calendar.meetingRequest.name   = "YX iMIP 自测（可删除）"
calendar.meetingRequest.organizer = '"Peng Zhiqiang" <peng.zhiqiang@yuexiu-finance.com>'
calendar.deletedStatus         = 1
```

结论：**Coremail 能把第三方客户端生成的 iTIP REQUEST 解析成会议邀请**，与会者是 Outlook 无关。

注意两点：
- `isOrganizer=true` 是因为发信人等于组织者，此时前端不显示「接受/暂定/拒绝」按钮；收件人视角才会出现。**已确认**：2026-11-30 向 `YAN.YONG@YUEXIU-FINANCE.COM` 发出的联调邀请，收件人在网页版看到了「接受 / 暂定 / 拒绝」按钮。iMIP 闭环至此打通（发送 → 邮件送达 → 收件端渲染邀请卡片 → 可回执）。
- `deletedStatus=1` 出现在自己发自己的场景，语义未确认（可能是「未加入日历」），不影响对方侧判断。

### 4.3 回执（REPLY）

同账号 Sent 里有一封 Outlook 生成的 `method=REPLY`（`Subject: 已接受: test`），结构为 `multipart/alternative` + `text/calendar;method=REPLY`，`VEVENT` 内 `ATTENDEE;PARTSTAT=ACCEPTED`、组织者是原邀请人、`UID` 与原邀请一致。

即：**参会人的接受/拒绝是通过 REPLY 邮件回来的**，YX 需要在收信流程里识别 `method=REPLY` 并按 `UID` + `ATTENDEE.PARTSTAT` 更新本地事件状态（`METHOD:CANCEL` 同理）。

---

## 5. 企业通讯录

### 5.1 标准协议不可用（实测）

| 途径 | 结果 |
| --- | --- |
| LDAP 389 / 636 | TCP 可连，发送 bind 后**无协议应答**；且 `mobileConfig&template=ldap` 的 `LDAPAccountHostName` 为空 → 本租户未配置 |
| CardDAV `.../abs/default/` | 集合存在，`Depth:1` 只返回集合自身 → **空集合**，仅个人联系人（个人通讯录为空） |
| CalDAV | 与通讯录无关 |

### 5.2 私有 `oab:*` 可用（实测，需 Web 会话）

端点不是 `/coremail/oab:xxx`（404），而是 `POST /coremail/s?func=oab:<method>&sid=<sid>`，
且**必须带完整 Cookie 会话**：`Coremail.sid` / `uid` / `Coremail` / `CoremailReferer` /
`JSESSIONID` / `tgw_l7_route` / `X-BackEndCookie` 等。只带 `Coremail.sid` 会
`FA_SECURITY: Cookie not matched!`（HTTP 202）。实测 2026-11-30 用脚本
`scripts/coremail-probe/oab_rpc_probe.py` 读取本机 Chrome 会话后全部通过。

| 接口 | 正确参数（实测） | 结果 |
| --- | --- | --- |
| `oab:getDirectories` | `{recursive:true, attrIds:['email'], needChildCount:true, depth:6}` | 3 个根目录（`越秀资本`/`集团通讯录`/`特殊账号`），**3865 个节点**、135ms、约 403KB；`ou` 递归嵌套（公司 → 部门 → 小组）；**节点只有部门，没有成员邮箱** |
| `oab:listEx` | `{dn, returnAttrs:['@id','@type','email','true_name'], start, limit}` | 只返回某部门**直属成员**；根目录 `a` 和多数中间层是 0，需下钻到有成员的部门 |
| `oab:searchEx` | `{dn, recursive:true, conditions:[{field:'@general', operator:'contains', operand:<关键词>}], limit}` | **必须带 `dn` + `recursive`**，否则永远返回空；`@general` 按姓名/邮箱模糊匹配，返回邮箱字符串 |
| `oab:autoMatch` | `{keyword, limit, returnLimit, attrId:['@id','@type','email','true_name']}` | 直接可用，返回 `{true_name, email, @type}`，是写信补全实际用的接口 |
| `oab:*` 的 `@type` | `U` = 内部用户，`X` = 外部联系人 | `XUL`/`XURL`/`G`/`O`/小写均被拒：`FA_INVALID_PARAMETER` |

典型调用（页面上下文，`X.wmCall`）：

```js
// 全量组织树
await X.wmCall('oab:getDirectories', {
  recursive: true, attrIds: ['email'], needChildCount: true, depth: 6,
});
// 全局搜索（dn + recursive 必填）
await X.wmCall('oab:searchEx', {
  dn: 'a', recursive: true,
  conditions: [{ field: '@general', operator: 'contains', operand: 'peng' }],
  limit: 20,
});
// 写信补全
await X.wmCall('oab:autoMatch', {
  keyword: 'peng.zhiqiang', limit: 5, returnLimit: 5,
  attrId: ['@id', '@type', 'email', 'true_name'],
});
```

关键坑：

1. **`searchKey` 不是 `searchEx` 的参数**。早期文档里的
   `{searchKey, start, limit}` 会被忽略，返回一批无关的 `gzf.*` 账号（看起来“能搜”其实是
   默认列表），不同关键词返回同一批结果就是证据。
2. `getDirectories` 的树里**没有成员**，`attrIds:['email']` 也不给部门邮箱；
   成员必须按 `dn` 用 `listEx` 拉，或直接用 `searchEx`/`autoMatch` 搜。
3. `listEx` 不传 `condition` 时会同时返回 `U` 和 `X`，按 `@type` 区分。
4. `depth:3` 只有 746 个节点，`depth:6` 才拿到全部 3865 个，耗时只多约 38ms，直接用 6。

结论：**企业通讯录只有私有接口路径**，需要 `sid` 会话。可选方案（按可靠性排序）：

1. 官方 SSO 换 `sid`（`coremail.yuexiu.com/cmcuapi/yxsso/oauth2`，但那是另一实例，账号不保证互通）；
2. YX 内嵌 webview 让用户登录一次，从页面取 `sid` 并定期续期；
3. 由浏览器 Cookie 复用（`Coremail.sid`），但需处理过期与多设备。

无论哪条，都要承受「私有接口随版本漂移」的风险，与 CalDAV 的稳定性不在一个量级。

---

## 6. 认证细节

### 6.1 客户端专用密码（实测）

- 列出现有：`X.wmCall('!altpwd')` → 数组，元素含 `id` / `name` / `create` / `expire` / `access`。
- 新建：`X.wmCall('user:addAppPwd', {name:'<备注>', logintype:'default'})` → 返回 `{pwd:'<明文密码>'}`，**只在这一次返回，之后不可见**。
- 删除：`X.wmCall('user:deleteAppPwds', {ids:[...]})`（`ids` 为空时是「全部删除」，注意别误调）。
- 上限：`X.S.altPwdCnt = 50`（本账号）。

用途：该密码同时用于 IMAP / SMTP / **CalDAV** / CardDAV（i18n 明确列出 `POP、IMAP、SMTP、Pushmail、CalDAV、CardDAV`）。

安全提醒：删除后短时间内旧密码仍可通过认证（实测删除后立即请求仍 `207`，服务端有认证缓存），而错误密码是 `401`。做凭据轮换时不要假设「删除即立刻失效」。

### 6.2 会话 Cookie 不能用于 CalDAV（实测）

带 `Coremail.sid` + `uid` 等 Cookie 的 `PROPFIND` 仍返回 `401`，必须在 `Authorization` 头里放 Basic。即 **CalDAV 与会话体系是两套认证**。

### 6.3 主密码是否可替代专用密码

**待验证**：本次只用专用密码测；是否允许主密码直接做 Basic 认证取决于租户策略（若禁用，则必须引导用户创建专用密码）。

---

## 7. 对 YX 的落地建议

| 能力 | 结论 | 实现要点 |
| --- | --- | --- |
| 日程读取 | CalDAV 可用 | `PROPFIND` 列 etag → 增量 `GET`；首同步 737 条约 8–10 分钟，需后台任务 + 进度条；不要用 `calendar-query` |
| 日程写入 | CalDAV 可用 | 资源名 = UID；`MKCALENDAR` 建独立日历可选；循环会议自己展开 |
| 会议邀请 | 自建 iMIP | 复用现有 SMTP；`multipart/alternative` + `text/calendar;method=REQUEST`；收到 REPLY 按 UID 更新状态 |
| 参会状态回写网页版 | 需 `cal:respond`（会话） | 若只维护本地状态则不需要；`cal:respond` 用 `{fid, eventId, type:2\|3\|4}`（2 暂定 / 3 接受 / 4 拒绝） |
| 企业通讯录 | `oab:*` + 会话 | 独立工程，需 sid 生命周期管理，建议单独排期 |
| 个人通讯录 | CardDAV 可用（空） | 若后续要同步个人联系人可走 `/abs/default/` |

不建议做的事（本次实测排除）：
- ❌ 用 `calendar-query + time-range` 做时间窗拉取（只回一条）；
- ❌ 依赖 `PUT` 自动发邀请（不会发）；
- ❌ 依赖 CalDAV 还原循环会议（无 `RRULE`）；
- ❌ 用 LDAP 拿企业通讯录（本租户未配）；
- ❌ 用会话 Cookie 认证 CalDAV（401）。

---

## 8. 本次测试的落库动作与清理

| 动作 | 对象 | 状态 |
| --- | --- | --- |
| 新建客户端专用密码 `yx-caldav-probe` | 账号凭据 | **已删除**（`!altpwd` 返回 0） |
| `MKCALENDAR` 新建日历 `fid=101 YX Probe` | 生产日历 | **已删除**（`DELETE` 204，`cal:listCalFolder` 只剩 `fid=1`） |
| `PUT` 测试事件 `yx-caldav-probe-...` | 上述日历 | **已删除** |
| 发送 iMIP 自测邮件 | 自己 | 已送达（留在 INBOX / Sent，可自行删除） |
| 发送 iMIP 联调邮件 | `YAN.YONG@YUEXIU-FINANCE.COM`（2026-12-02 14:00–14:30） | 已送达；**收件人已确认网页版出现「接受 / 暂定 / 拒绝」按钮** |
| 探测浏览器（9223 端口 + 临时 profile） | 本地 | 已杀进程，会话 Cookie 文件已删除 |

未触及：默认日历 `cas/default/`（只读 737 条，未做任何写入）、邮件收发以外的任何写接口。

---

## 9. 成本重估

| 工作项 | 原估 | 本次后 | 说明 |
| --- | --- | --- | --- |
| 日程（读 + 本地库 + 视图） | 12–16 人日 | **10–13 人日** | 免逆向 `cal:*`；新增 etag 增量与首同步体验成本 |
| 会议邀请（iMIP 收发） | 7–10 人日 | **7–10 人日** | 结论不变，已验证协议可通 |
| 循环会议 | 含在上面 | **+3–5 人日** | 服务端无 `RRULE`，展开/合并逻辑需自建 |
| 企业通讯录 | 未定 | **4–6 人日** | 只能 `oab:*`，需 sid 生命周期与降级方案 |

主要风险从「协议能不能通」变成「同步性能与凭据生命周期」：737 条 × 0.65 s 的冷启动、按 etag 的增量策略、专用密码的创建/轮换/失效缓存。

---

## 10. 已验证关闭 / 待验证清单

**已关闭**

- ✅ 收件人（`YAN.YONG@YUEXIU-FINANCE.COM`）网页版出现「接受 / 暂定 / 拒绝」按钮 —— 2026-11-30 确认，iMIP 闭环成立。

**待验证**

1. 主密码能否直接用于 CalDAV Basic 认证（取决于租户策略）。
2. `cal:respond` 是否会同步网页版参会状态（需会话，本次未测）。
3. `oab:listEx` 的分页语义（`start`/`limit`）与 `total` 是否可信（本次只验证了取前几条）。
4. 在 `cas/default/` 里 `PUT` 一个 `RRULE` 事件后，webmail 是否保留系列语义（本次只在临时日历写了单次事件）。
5. `sid` 的**绝对**服务端超时（实测 30 分钟仍有效，但标签页常开可能有前端轮询保活）。
