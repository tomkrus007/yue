# Coremail 接入路线决策

状态：**已决定（2026-11-30）**
决策：**走路线 1——YX 接入 IMAP/SMTP + CalDAV + iMIP；企业通讯录单独后期。路线 2 不做产品化。**

相关材料：

- [`Coremail-Web版技术分析与接入评估.md`](./Coremail-Web版技术分析与接入评估.md)：实例身份、私有 RPC、IMAP/SMTP 端口探测。
- [`Coremail日程与通讯录接入实测.md`](./Coremail日程与通讯录接入实测.md)：CalDAV 读写、iMIP 闭环、`oab:*` 实测。
- [`Pebble邮件客户端移植可行性研究.md`](./Pebble邮件客户端移植可行性研究.md)：Rust 邮件核心复用与 AGPL 边界。
- [`../coremail/03-邮件引擎与协议栈.md`](../coremail/03-邮件引擎与协议栈.md)：官方客户端四套协议与私有协议优先级。
- [`../coremail/06-账号登录与SSO.md`](../coremail/06-账号登录与SSO.md)：登录、2FA、CMS SOO。
- [`../coremail/09-本地MCP服务.md`](../coremail/09-本地MCP服务.md)、[`../coremail/10-本地HTTP-SDK与Skills.md`](../coremail/10-本地HTTP-SDK与Skills.md)：官方客户端本地 SDK/MCP 的真实能力。
- [`../coremail/11-插件体系与IM.md`](../coremail/11-插件体系与IM.md)：`Plugin_*` 是编译期静态扩展，无动态插件加载。
- [`../coremail/15-反编译发现-Ghidra.md`](../coremail/15-反编译发现-Ghidra.md)：本地服务鉴权空转、SDK/MCP 同源、IMAP 未用 IDLE 的静态证据。

---

## 0. 一句话结论

**路线 1 是唯一能同时满足“邮件收发 + 日程收发 + 企业通讯录”且能产品化的路线；路线 2 要么平台不允许，要么能力不全，要么是寄生依赖。**

路线 1 也要缩范围：先交付“邮件 + 日程读写 + 会议邀请”，企业通讯录放到最后，因为它是唯一必须依赖私有接口的部分。

---

## 1. 问题与范围

要回答的是：在已经完成 Coremail Web 版、CalDAV/通讯录、官方 Mac 客户端三份研究之后，应该选哪条路把邮箱能力接进 YX。

两条候选：

1. **路线 1**：YX 自己接入标准协议——IMAP/SMTP 收发邮件，CalDAV 读写日程，iMIP 收发会议邀请，`oab:*` 查看企业通讯录。
2. **路线 2**：依赖 Mac 侧现成客户端——Apple Mail + 逆向 Coremail 插件，或官方 Coremail Mac 客户端 + 它的本地插件/SDK。

“Mac mail”在本文按三种可能拆开分析：Apple Mail、官方 Coremail Mac 客户端、官方客户端的插件体系。三者都不成立，但理由不同。

> 本决策只针对 Coremail 邮箱接入，不改变 YX 现有“不复刻 BingoLink 原版日程”的结论；Coremail 日程走 CalDAV，是新增业务域，不是复刻原版日程。

---

## 2. 路线 2 为什么不成立

### 2.1 Apple Mail + 逆向 Coremail 的 Mail 插件

| 事实 | 影响 |
|---|---|
| Coremail 官方“企业通讯录插件”只覆盖 Foxmail/Outlook，没有 Apple Mail 版本 | 没有可逆向的 Mac Mail 插件成品 |
| macOS Sonoma 起不再支持 legacy Mail 插件；MailKit 只允许写信工具栏、收信动作、S/MIME、内容拦截 | 不能新增账号类型、通讯录源、日历 |
| 本租户没有 EWS/OWA/ActiveSync：`/owa/`、`/EWS/Exchange.asmx` 404，`/autodiscover/*` 501 | Apple Mail 只能走 IMAP，拿不到 Exchange 的日历/目录能力 |
| 原生 Calendar 依赖 CalDAV scheduling，而 Coremail 没有 `schedule-inbox/outbox` | 邀请不能作为原生日历能力的前提 |
| 原生 Contacts 依赖 CardDAV/LDAP，而本租户 CardDAV 为空、LDAP 未配置 | 企业通讯录在原生 Contacts 里拿不到 |

强行注入 Mail.app 插件只能关 SIP/库验证、改签名，企业 Mac 无法分发，系统升级即失效。**这不是工时问题，是平台和能力双重不可行。**

> 公开依据：[Coremail 下载中心](https://www.coremail.cn/download.html)（企业通讯录插件写明适用于 Foxmail/Outlook）；[WWDC21: Build Mail app extensions](https://developer.apple.com/videos/play/wwdc2021/10168/)（legacy 插件将停止，MailKit 只提供写信、收信动作、安全邮件、内容拦截四类扩展）。

### 2.2 官方 Coremail Mac 客户端 + 本地插件/SDK

官方客户端确实有 `127.0.0.1:11328` 的本地 HTTP SDK，15 个接口里 `listMails`、`readMail`、`searchMail`、`listCalendar`、`listAddressBook`、`searchAddressBook` 看起来正好覆盖需求，但：

| 限制 | 证据/后果 |
|---|---|
| 只能“看”，不能“发/建/回” | `startCompose` 只唤起写信窗口，不发送；`listCalendar` 只列日程，没有建日程/改日程/回执 |
| 默认关闭 | `EnableAIMCP=0`，要用户手动打开“AI 能力扩展” |
| 鉴权空转 | `loadAuthSetting()` 是空函数，key 表为空时直接放行；同机任意进程/网页可读全部邮件 |
| 只读本地索引 | MCP 的 `mail_search` / `get_mail` 走本地 Xapian 索引，未同步的邮件读不到 |
| 未公开内部接口 | 绑定 4.2.3 行为，客户端升级就可能断；没有兼容承诺 |

补齐写能力后，仍然要回到 IMAP/SMTP + iMIP。**它只适合做只读 demo 或临时桥，不能作为正式架构。**

### 2.3 逆向官方客户端的“插件体系”

`coremail/11` 已确认：`Plugin_*` 是**编译期静态扩展点**，没有任何 `dlopen`/动态库加载。官方客户端不提供第三方插件机制；逆向它只能得到“如何 patch 二进制”，不是“如何扩展客户端”。

→ 不可分发、不可维护。

### 2.4 路线对比

| 维度 | 路线 1：YX 自建 | 路线 2a：Apple Mail + 插件 | 路线 2b：官方客户端 + 本地 SDK |
|---|---|---|---|
| 邮件收发 | 可（IMAP/SMTP） | 可（IMAP/SMTP），Sent 行为待验证 | 只读 + 唤起写信，不能后台发 |
| 日程读写 | 可（CalDAV） | 读可；写可；邀请依赖未验证的调度/回退 | 只能列表，不能建/改/回执 |
| 会议邀请 | 可（iMIP，已闭环） | 不可作为前提 | 不可 |
| 企业通讯录 | 条件可（`oab:*` + sid） | 不可（CardDAV 空、LDAP 未配、无插件 API） | 可列表/搜索，但依赖官方客户端 |
| 平台可行性 | 高 | 低（Sonoma 起无 legacy 插件；MailKit 能力不足） | 中（未公开内部接口） |
| 产品形态 | 融入 YX 工作台 | 邮件在外部 App，YX 无感 | YX 变成官方客户端的壳 |
| 维护 | 协议稳定；`oab` 有漂移 | 平台/插件随时断 | 版本升级即可能断 |
| 安全合规 | 可控（专用密码、正文沙箱） | 需注入，SIP/签名问题 | 本地无鉴权接口，任何进程可读 |

### 2.5 唯一保留的“路线 2”形态

如果目标只是“让员工在 Mac 上先用起来”，**不写代码**：把官方 `.mobileconfig` 发给用户，配置 IMAP + CalDAV，通讯录引导到网页版。它是过渡方案，不是 YX 产品；解决不了企业通讯录，也不能保证邀请闭环。

---

## 3. 路线 1 的可行边界

| 能力 | 结论 | 依据/限制 |
|---|---|---|
| 邮件收发 | **可做（已实测）** | `993` IMAPS / `465` SMTPS，TLS 证书校验通过；客户端专用密码可 `LOGIN`，也可 SMTP 发信。capability：`XLIST SPECIAL-USE ID LITERAL+ UIDPLUS APPENDLIMIT=20MB`，**无 `IDLE`、无 `MOVE`** |
| 邮件同步 | **可做** | IMAP UID/UIDVALIDITY + 旗标；服务端无 `IDLE`（与官方客户端静态证据一致），YX 首期用轮询 |
| 已发送 | **可做，但服务端延迟** | SMTP 发信后服务端自动写入 `Sent Items`（带 `\Sent`），实测约 20s 可见；不需要客户端 `APPEND`，但 UI 要容忍延迟 |
| 日程读取 | **可做** | CalDAV `PROPFIND Depth:1` 列 etag + 逐个 `GET`；737 条冷启动约 8–10 分钟 |
| 日程写入 | **可做（已实测）** | `MKCALENDAR` 200（无 `Location`）；必须写到 `cas/<数字 fid>/<UID>.ics`，写到 `cas/<名字>/` 会 500；`PUT` 201、`GET` 200、`DELETE` 204；**必须保持 `tgw_l7_route` Cookie 的后端亲和** |
| 会议邀请 | **可做，已闭环** | iMIP `text/calendar; method=REQUEST` 经 SMTP 发出，收件人网页版出现“接受/暂定/拒绝”；REPLY 按 UID 回写 |
| 企业通讯录 | **条件可做** | 只能 `oab:getDirectories` / `oab:searchEx` + Web 会话 `sid`；LDAP 未配、CardDAV 为空 |
| 循环会议 | **有限支持** | 服务端无 `RRULE`，循环被展开为独立实例；只能按实例处理 |
| 标签/撤回/共享文件夹 | **不承诺** | 这些是私有协议能力，IMAP 是降级路径 |
| EWS/OWA/ActiveSync | **不存在** | `/owa/`、`/EWS/Exchange.asmx` 404，`/autodiscover/*` 501 |

必须提前接受的五个限制：

1. **`calendar-query + time-range` 不可用**：实测三种时间窗都返回全量 737 条事件（旧记录是“只回一条”），过滤行为不可依赖，不能拿来做时间窗拉取。
2. **没有 `sync-token`**：只能靠 `ctag` + `etag` 做增量。
3. **没有 `RRULE`**：系列会议在服务端已展开，写系列要客户端自己展开。
4. **两个实例不互通**：`mail.yuexiu-finance.com` 与 `coremail.yuexiu.com` 是不同部署，凭据和 SSO 都要按实例分别处理。
5. **CalDAV 写依赖代理后端亲和**：必须保存并回传 `tgw_l7_route` Cookie，否则 `PUT` 随机 500、`GET` 404、`cas/` 列表出现各后端不一致的缓存（含已删除集合）。

---

## 4. 目标架构

```
┌──────────────────────────── YX (Tauri v2 + Vue 3) ────────────────────────────┐
│ MailView / CalendarView / ContactPicker                                      │
│        │ Tauri commands（mail_* / cal_* / contact_*）                        │
│ ┌──────┴──────────┐  ┌──────────────────┐  ┌──────────────────────────────┐  │
│ │ mail core (Rust)│  │ calendar (Rust)  │  │ contacts (TS/Rust)           │  │
│ │ IMAP/SMTP       │  │ CalDAV + iMIP    │  │ oab:* + WebView sid          │  │
│ │ MIME/附件/同步   │  │ etag/ctag 增量   │  │ 组织树/搜索/缓存              │  │
│ └──────┬──────────┘  └────────┬─────────┘  └──────────────┬───────────────┘  │
│        │ SQLite mail.db       │ SQLite calendar.db         │ 会话过期提示       │
└────────┼──────────────────────┼────────────────────────────┼──────────────────┘
         │ TCP/TLS              │ HTTPS                      │ HTTPS + sid
   mail.yuexiu-finance.com   同域 CalDAV                同域 webmail
```

设计要点：

- **独立数据库**：`mail.db` / `calendar.db` 与 YX 现有 `yx.db` 分离，避免迁移互相污染。
- **账号绑定**：邮箱账户绑定发起时的 YX 用户身份；退出/切换账号先停同步，防止迟到事件写入新账号。
- **网络边界**：IMAP/SMTP/CalDAV 是 TCP/TLS 或 HTTPS，不走 `@tauri-apps/plugin-http`；纯 TCP 由 Rust 直接连，CalDAV/`oab` 的 HTTP 若在前端发起则必须进 capability 白名单，建议统一放 Rust。
- **正文安全**：邮件 HTML 用无脚本沙箱文档渲染，远程图片默认阻断，外链由宿主校验后打开。
- **零信任**：IMAP/CalDAV 走系统路由，官方零信任客户端的 utun 覆盖；不需要在 YX 里自研隧道。

---

## 5. 分期计划与验收

人日为粗略估算，含联调，不含长期运维。

| 阶段 | 交付 | 估算 | 验收门槛 |
|---|---|---|---|
| Stage 0 | 接入验证（本文第 6 节） | 3–5 人日 | IMAP 认证、SMTP 发信/Sent、CalDAV 读写、`oab` 会话四项有结论 |
| Stage 1 | 邮件 MVP | 20–30 人日 | 收发、附件、文件夹、已读/移动/删除、本地草稿、未读聚合、重启续读、切号不串（**已完成**，见 `doc/Coremail-Stage1验收报告.md`） |
| Stage 2 | 日程 + 邀请 | 17–23 人日 | Webmail 事件同步到 YX；YX 事件进 Webmail；iMIP 邀请/回执闭环 |
| Stage 3 | 企业通讯录 | 4–6 人日 + 会话维护 | 组织树、搜索、写信补全；会话过期可重登；失败可降级 |
| Stage 4 | 硬化 | 10–15 人日 | 搜索索引、通知、零信任 E2E、大附件、离线补偿、更新兼容 |

### Stage 0：接入验证（先做，不写产品代码）

用专用测试账号完成：

1. IMAP `LOGIN`/`AUTHENTICATE PLAIN` + `LIST` + `FETCH` 一封；
2. SMTP 发一封给自己，确认 **Sent 是否自动保存**；不自动保存就准备 IMAP `APPEND`；
3. CalDAV 在临时日历 `PUT` 一个事件再删除，抽样 GET 测耗时（建议 `--limit 100`）；
4. 内嵌 WebView 登录一次，拿 `sid` 调 `oab:getDirectories` / `oab:searchEx`，看会话能活多久。

**门槛**：

- IMAP 认证失败 → 停下来重新评估（可能只能走 WebView/官方 SDK）；
- `oab` 拿不到 `sid` → 企业通讯录移出首期，不阻塞邮件和日程；
- CalDAV 写失败 → 日程降级为只读，先交付邮件。

### Stage 1：邮件 MVP（已完成，2026-11-30）

验收报告：`doc/Coremail-Stage1验收报告.md`（门槛 → 实现 → 证据逐条对应）。

已落地（2026-11-30，`src-tauri/src/mail.rs` + `mail_store.rs` + `src/views/MailView.vue`）：

- 账号设置：邮箱与云上越秀登录共用同一套账号密码（登录页登录成功后自动同步，`bindLoginPassword` 按登录名推导 `@yuexiu-finance.com` 邮箱并写钥匙串）；邮箱设置弹窗只改邮箱地址/服务器/端口，不再单独填密码，默认 `mail.yuexiu-finance.com:993/465`；
- 密码写系统钥匙串（`keyring`），前端只存账号元信息，退出/换机后重新登录云上越秀即自动刷新；
- 文件夹列表（modified UTF-7 解码）、按序列号倒序分页、`BODY.PEEK` 读信不误标已读；
- MIME 解析（中文主题正常），HTML 在 sandbox iframe + CSP 内渲染，远程图片默认阻断；
- 发信（纯文本 + 抄送 + `In-Reply-To`），Sent 由服务端自动保存（约 20s）。
- 本地缓存：独立 `mail.db`，列表头/正文/同步游标分表；打开文件夹先出缓存再增量同步（`mail_sync` 按 UIDVALIDITY + last_uid 拉新，UIDVALIDITY 变化整体重建）；
- 离线可读：同步失败自动回落到 `mail_cached_page` / `mail_cached_body`，顶部提示「离线」；
- 未读聚合：从缓存按文件夹统计，侧栏显示徽标；打开邮件后 `mail_mark_seen` 回写服务端 `\Seen` 与本地；
- 全局未读角标：`src/stores/badges.ts` 负责把 IM 与邮件未读合成一个总数写托盘标题与 Dock 角标（两边只上报自己的数，避免互相覆盖）；`src/stores/mailUnread.ts` 后台每 3 分钟对 INBOX 做一次小批量增量同步并重算未读，邮件页打开时让位给页面的 60 秒轮询；侧栏邮件入口与邮件页文件夹徽标共用同一份统计；
- 打开页面期间每 60 秒增量同步一次（正文打开时暂停）；
- 草稿：独立 `mail_drafts` 表，写信期间 1.5 秒防抖自动保存，侧栏列出可续写/删除，发送成功后自动清除。首期只做本地草稿，不做 `APPEND` 到服务端 `Drafts`（避免重复草稿与 UID 冲突）。
- 附件：`mail_body` 返回附件元数据（名称/MIME/大小/是否内联）并随正文缓存；`mail_attachment_save` 用系统保存对话框落盘；写信用文件选择器把本地路径交给 Rust，由 `lettre` 直接读文件拼 `multipart/mixed`，前端不读字节。限制：取附件要拉整封原始邮件（64 MB 上限），未做 IMAP `BODY[part]` 分段。
- 回复/转发：回复带原文引用（HTML-only 邮件保守去标签），并写 `In-Reply-To` + `References`（最近 20 个 id），对方客户端能正确串会话；转发用 `Fwd:` 前缀、附原邮件头，不带线程头；草稿会保存线程头，续写后仍能串上。`build_message` 与 SMTP 解耦，单测直接校验头部。
- 编码：发信必须显式 `Content-Type: text/plain; charset=utf-8`。`lettre` 的 `builder.body(String)` 只写 `Content-Transfer-Encoding`、不写 `Content-Type`，接收端按 us-ascii 解码，中文正文会变成 `åœ¨…` 这类乱码。纯文本走 `SinglePart::plain`，带附件时 `MultiPart::mixed + SinglePart::plain` 同理。
- 会话聚合：`mail.db` v7。同步时算两种会话键：`thread_id` 来自 `References`/`In-Reply-To`/`Message-ID`（归一化），`thread_index` 来自 Exchange `Thread-Index` 前 22 位（转发会继承原会话）。前端对两类键做并查集合并，因此「转发不带引用链」也能并回原会话；若两者都没有，退回按去前缀主题合并，且仅当页内确实存在无引用链的转发时启用，避免同名独立会话被误并。列表折叠后显示条数徽标，点开就地展开；跨页/跨文件夹的会话由下一节的 `mail_thread` 回查补齐。旧缓存行（`thread_id` 为空）由 `mail_sync` 每轮最多 10 批 × 300 条回填，取不到头部（服务端已删除）的用 `uid:<n>` 占位，避免每轮重复失败。v7 用 `PRAGMA table_info` 按列补齐 `threaded`/`thread_index`：v6 曾只加 `threaded` 就打了版本号，继续复用 v6 会因列缺失导致同步写入失败（见 `LESSONS.md`）。
- 跨页/跨文件夹会话回查：列表刷新或翻页后，前端把当前页的会话键（`thread_id` / `thread_index`）交给 `mail_thread` 查本地 `mail.db`，把更早的分页、以及「已发送」等其它文件夹里已缓存同会话邮件补进同一组（按 `mailbox + uid` 去重），展开时在条目上标注文件夹名。只查已同步过的数据，不额外建 IMAP 连接；`mail_thread` 对账号隔离、空键不查全表，单次上限 200 条。

- 已读 / 未读：`mail_set_seen` 同时改服务端 `\Seen` 与本地；正文工具栏可在「标记已读 / 标记未读」之间切换，邮件页与侧栏未读同步重算。
- 移动 / 删除：`mail_move` 先看 `CAPABILITY`，有 `MOVE` 用 `UID MOVE`，否则 COPY + `\Deleted` + `UID EXPUNGE`；`mail_delete` 优先移入 `\Trash`（特殊用途或常见名称），没有回收站才原地删除。列表支持勾选多封批量删除（`mail_delete_many`，同一文件夹一次连接）与垃圾箱一键清空（`mail_clear_trash`，只清 `\Trash`），删除前走应用内确认弹窗。Coremail 实测不广告 `MOVE`，且同一会话 `EXPUNGE` 后 UID SEARCH 有可见性延迟，验收须重连确认——细节见验收报告 §3。
- 重启续读：路由 `afterEach` 记录 `lastRoute`，登录成功后回到上次页面；`MailView` 按账号记录 `mail.mailbox.<email>`，启动时优先恢复上次文件夹（不存在则回落 INBOX）。
- 真机 UI 验收（2026-11-30）：§6 六项（标记未读/已读、移动、二次确认删除与 `Trash` 永久删除、退出重登不串、重启回到原文件夹）已在 `pnpm tauri dev` 中用 macOS Accessibility 点验并截图留证，结果见验收报告 §6。

已归入 Stage 4（硬化，不阻塞 Stage 1 验收）：

- 邮件到达的桌面通知（当前只合并进托盘/Dock 角标，不弹单封通知）；
- 前端：附件拖拽、图片内联预览（离线发件箱 2026-12-01 已完成）；
- 可用性修复（2026-12-01，真机反馈）：文件夹显示名中文化、草稿合并进「草稿箱」并按
  `serverUid` 去重、本地发件队列改名「待发送」、收件箱/垃圾箱多选批量删除、垃圾箱一键清空
  （`mail_delete_many` / `mail_clear_trash`）、邮件页按钮底色；日程只对组织者显示「发送邀请」、
  收到的日程支持弹窗转发（`calendar_forward`，保留原组织者）、CalDAV 发现阶段过滤
  「同步问题/冲突/本地失败/服务器失败」系统集合；
- 服务端草稿 `APPEND`（需定义 id 与 UID 的映射，避免本地/服务端双份）——2026-12-01 已完成：
  显式「存草稿」才推，固定 `Message-ID` 覆盖旧副本，`mail_drafts` v9 记服务端位置；
- IMAP 分段取附件（`BODY.PEEK[part]`），绕开 64 MB 整封限制（2026-12-01 已实现探测式版本）。

已完成（2026-12-01）：IMAP 连接池（`ImapPool`，按账号复用 + `NOOP` 探活）；
分段取附件（`BODYSTRUCTURE` 定位分片 + `BODY.PEEK[<分片>]`，失败回落整封）。
- **不要直接复制 Pebble 代码**（AGPL-3.0）。用 `async-imap`、`lettre`、`mail-parser` 等宽松许可 crate 独立实现，或先谈许可。

验收结果（全部通过）：

- 重启可续读（`reopens_file_and_resumes_sync_state`）；切换账号不串号（列表/未读/正文/草稿/`thread_items` 均按 `account_id` 隔离）；
- 一次发信只产生一封（真实账号 Sent=1 / INBOX=1）；
- Sent 由服务端自动保存；大附件只在 Rust 读取，不进 WebView；
- 断线回落缓存、UIDVALIDITY 变化重建、发送结果未知提示先查「已发送」且不自动重试。

### Stage 2：日程 + 邀请（MVP 已完成，2026-11-30）

实施记录：`doc/Coremail-Stage2实施记录.md`（协议结论 → 实现 → 真机证据）。

已完成：CalDAV 发现与 `ctag`/`etag` 增量、`calendar-multiget`、独立 `calendar.db`、
月/周看板、事件详情与新建/编辑/删除（二次确认）、iMIP `REQUEST` 发送、
`REPLY`/`CANCEL`/`REQUEST` 入站自动处理、`RRULE` 常用子集展开、参会人补全。
真实账号 737 个事件同步通过，写入/删除在服务端复核。

待续（不阻塞主线）：

- 周视图小时网格与拖拽改期；
- `RRULE` 补 `YEARLY` / `BYMONTH` / `BYSETPOS` 与单次改期的系列语义。

范围：

- CalDAV：`ctag`/`etag` 增量、本地日程库、月/周视图、事件详情、增删改；
- iMIP：`REQUEST` 发送、`REPLY`/`CANCEL` 解析、按 UID + `PARTSTAT` 更新本地状态；
- 循环会议在查询窗口内展开实例；编辑/删除作用于整个系列，单次改期暂不承诺。

验收：

- 网页版新建的事件能同步到 YX；YX 新建的事件能在网页版看到；
- 收件人能看到接受/暂定/拒绝；REPLY 能回写 YX；
- 冷启动有进度，不阻塞主界面；增量只拉变化的 `etag`。

### Stage 3：企业通讯录

状态：代码已完成，真机会话待人工登录后复验（`doc/Coremail-Stage3验收报告.md`）。

范围：

- `oab:getDirectories` 组织树 + `oab:searchEx` 搜索 + 本地缓存 + 写信收件人补全；
- 部门成员按 `listEx` 翻页取全（上限 5000 人）；
- `sid` 生命周期：内嵌 WebView 登录一次、定期续期、过期提示重登；失败时降级为“在网页版中搜索”；
- 明确不存主密码，只用专用密码/会话。

验收：

- 组织树可展开；搜索返回邮箱；写信能选人；
- 会话过期有明确提示，不静默失败；
- 私有接口变更时只影响通讯录模块，不拖垮邮件/日程。

### Stage 4：硬化

搜索索引、通知、零信任端到端、大附件、离线补偿、更新兼容。

---

## 6. Stage 0 验证脚本

脚本在 `scripts/coremail-probe/`，说明见 [`../scripts/coremail-probe/README.md`](../scripts/coremail-probe/README.md)。

> 脚本只做过本地语法检查，尚未对生产账号执行；Stage 0 结果以实际运行后填写的 §6.5 为准。

| 脚本 | 用途 | 默认行为 |
|---|---|---|
| `imap_smtp_probe.py` | IMAP 登录/LIST/FETCH；SMTP 自发自收；检查 Sent | 只读；加 `--send` 才发信 |
| `caldav_probe.py` | `.well-known` 发现、principal、日历集合、事件统计、抽样 GET、写测试 | 只读；加 `--write --yes` 才写临时日历 |
| `oab_probe.js` | 浏览器 Console 调 `oab:getDirectories` / `oab:searchEx` | 只读 |

运行前：

```bash
export CM_USER='you@yuexiu-finance.com'
export CM_PASSWORD='<客户端专用密码>'
```

### 6.1 IMAP / SMTP

```bash
python3 scripts/coremail-probe/imap_smtp_probe.py \
  --host mail.yuexiu-finance.com

python3 scripts/coremail-probe/imap_smtp_probe.py \
  --host mail.yuexiu-finance.com --send
```

要记录：登录方式、文件夹名、FETCH 结果、SMTP 是否成功、Sent 是否自动保存、自发自收延迟。

### 6.2 CalDAV

```bash
python3 scripts/coremail-probe/caldav_probe.py \
  --host mail.yuexiu-finance.com --limit 10

python3 scripts/coremail-probe/caldav_probe.py \
  --host mail.yuexiu-finance.com --write --yes
```

要记录：服务发现 302、`calendar-home-set`、`schedule-inbox/outbox` 是否缺失、`ctag`、事件总数、平均 GET 耗时、`calendar-query` 的负向结果、`MKCALENDAR/PUT/GET/DELETE` 状态码、PUT 后 `METHOD` 是否被改写。

### 6.3 企业通讯录

自动方式（macOS + 本机 Chrome，已登录网页版邮箱）：

```bash
python3 scripts/coremail-probe/oab_rpc_probe.py
```

脚本读取 Chrome Cookies，用 Keychain 的 `Chrome Safe Storage` 解密，带完整 Cookie
调 `POST /coremail/s?func=oab:xxx&sid=<sid>`；只读，不打印 Cookie 值。

手工方式：浏览器 Console 粘贴 `oab_probe.js` 内容。

要记录：组织树节点数、`searchEx` 命中数、`autoMatch` 结果、调用耗时、`sid` 前缀；5/15/30 分钟后重试，记录会话寿命与过期行为。

### 6.4 验收清单

- [ ] 专用密码生成成功，记录有效期
- [ ] IMAP 993 TLS 证书校验通过
- [ ] IMAP `LOGIN` 或 `AUTHENTICATE PLAIN` 成功
- [ ] `LIST` 返回 INBOX / Sent / Drafts / Trash
- [ ] `FETCH` 能读到一封邮件头
- [ ] SMTP 465 发送给自己成功
- [ ] Sent 自动保存？是/否；否的话确认 `APPEND` 可行
- [ ] 自发自收延迟可接受
- [ ] `/.well-known/caldav` 302 到 principal
- [ ] principal 有 `calendar-home-set`
- [ ] `schedule-inbox/outbox` 缺失（与预期一致）
- [ ] `cas/default` 存在，`ctag`/`etag` 可取
- [ ] 抽样 GET 耗时已记录（建议 `--limit 100`），全量推算可接受
- [ ] `calendar-query + time-range` 只回一条（负向验证）
- [ ] 临时日历 `MKCALENDAR/PUT/GET/DELETE` 全通
- [ ] PUT 后 `METHOD` 被改写为 `PUBLISH`，且没有邀请邮件
- [x] `oab:getDirectories` 返回组织树（3865 节点，仅部门）
- [x] `oab:searchEx` 返回邮箱（需 `dn` + `recursive`）
- [x] `sid` 会话寿命已记录（30 分钟仍有效；长超时未定）
- [ ] 清理：测试邮件、临时日历、专用密码

### 6.5 验证记录（2026-11-30 实测）

| 项 | 结果 | 证据/命令 | 日期 |
|---|---|---|---|
| IMAP 认证 | **通过** | `LOGIN` 成功；capability `XLIST SPECIAL-USE ID LITERAL+ UIDPLUS APPENDLIMIT=20971520`，无 `IDLE`/`MOVE` | 2026-11-30 |
| 文件夹 | **13 个** | `INBOX` / `Drafts` / `Sent Items`(`\Sent`) / `Trash` / `Junk E-mail` / `Virus Items` / `Archive` / `personal` + 中文名 5 个 | 2026-11-30 |
| SMTP 发信 | **通过** | `465` SSL + 专用密码，自发自收成功 | 2026-11-30 |
| Sent 自动保存 | **通过（延迟约 20s）** | `Sent Items` 搜到 1 封；INBOX 同时到达；无需 `APPEND` | 2026-11-30 |
| CalDAV 读 | **通过** | `default` 737 条事件；抽样 GET 0.47–0.50 s/条，全量约 6 分钟 | 2026-11-30 |
| CalDAV 写 | **通过（有坑）** | `MKCALENDAR` 200 → 按 displayname 找到 `cas/<fid>/` → `PUT` 201 → `GET` 200 → `DELETE` 204；需带 `tgw_l7_route` Cookie | 2026-11-30 |
| `calendar-query + time-range` | **确认不可用** | 三个时间窗均返回 738 个 response（全量） | 2026-11-30 |
| `METHOD` 改写 | **确认** | `REQUEST` 写入后读回 `PUBLISH`，无邀请邮件 | 2026-11-30 |
| iMIP 邀请 | **已闭环** | 收件人网页版可接受；REPLY 按 UID 回写 | 2026-11-30 |
| `oab:getDirectories` | **通过** | `{recursive:true, attrIds:['email'], needChildCount:true, depth:6}` → 3 个根目录 / 3865 节点 / 135ms / 约 403KB；树里只有部门，无成员邮箱 | 2026-11-30 |
| `oab:searchEx` | **通过** | 必须带 `dn:'a'` + `recursive:true`；`conditions:[{field:'@general',operator:'contains',operand:'peng.zhiqiang'}]` → 1 条（87ms）；不存在的 key 返回 0 条 | 2026-11-30 |
| `oab:autoMatch` | **通过** | `{keyword, limit, returnLimit, attrId}` → 彭志强 <peng.zhiqiang@yuexiu-finance.com> type=U（75ms） | 2026-11-30 |
| `oab:listEx` | **通过** | `{dn, returnAttrs, start, limit}` 按部门列直属成员；根目录 `a` 为 0，需下钻 | 2026-11-30 |
| `oab` 认证 | **确认** | 端点 `POST /coremail/s?func=oab:xxx&sid=`；必须带完整 Cookie，只带 sid 报 `FA_SECURITY: Cookie not matched!` | 2026-11-30 |
| `@type` 合法值 | **确认** | 只有 `U`（内部用户）/`X`（外部联系人）；`XUL`/`XURL`/`G`/`O` 被拒 | 2026-11-30 |
| `sid` 会话寿命 | **30 分钟仍有效** | 同为 `EAXFaR…`，`getDirectories` 142ms 成功；但 Chrome 标签页一直开着，可能有前端轮询保活，服务端绝对超时仍未定 | 2026-11-30 |

已清理：本次产生的测试邮件（INBOX / Sent Items 各 2 封）已删除；`yx-probe-*` / `YX Probe*` 临时日历已删除，`cas/` 只剩 `default`。

---

## 7. 成本与风险

### 7.1 成本

- Stage 0：3–5 人日；
- 邮件 MVP：20–30 人日；
- 日程 + 邀请：17–23 人日；
- 企业通讯录：4–6 人日 + 会话维护；
- 硬化：10–15 人日。

**到可用 MVP 约 45–70 人日**，硬化另计。路线 2 的“低工时”是假象：读能力可以借，写能力和企业目录仍然要自己做。

### 7.2 风险

| 风险 | 影响 | 应对 |
|---|---|---|
| 主密码不能用于 IMAP Basic | 必须引导用户生成专用密码 | 首期就做“生成/吊销专用密码”的引导；失败则降级 WebView |
| IMAP 认证被租户策略限制 | 邮件链路不成立 | Stage 0 先验证；失败则暂停邮件 MVP，改评估 WebView/官方 SDK |
| SMTP 不自动存 Sent | 已发送缺失/重复 | Stage 0 验证；必要时 IMAP `APPEND` |
| CalDAV 冷启动 8–10 分钟 | 首屏体验差 | 后台同步 + 进度 + 本地缓存；按 `ctag`/`etag` 增量 |
| 无 `RRULE` | 循环会议只能按实例 | UI 明示限制，不承诺系列编辑 |
| `oab` 会话漂移 | 企业通讯录随时可能失效 | 独立模块 + 降级入口，不阻塞邮件/日程 |
| Pebble AGPL | 许可合规 | 不复制代码；用宽松许可 crate 或谈许可 |
| HTML 正文安全 | 宿主权限风险 | 无脚本沙箱、CSP、外链拦截、远程图片默认阻断 |
| 两个 Coremail 实例 | 凭据/SSO 不通用 | 账户配置按实例区分，不假设一套账号两边通用 |

---

## 8. 什么情况下改判

- **目标只是“让员工在 Mac 上收邮件”**：两条路线都别做，直接发官方 `.mobileconfig`（IMAP + CalDAV），通讯录引导到网页版。零代码。
- **IMAP 认证被租户策略封死，只能走 Web SSO**：路线 1 的邮件部分退化为 WebView/会话适配，需要重新评估；路线 2 仍然不成立。
- **管理员开放了 LDAP 或 EAS**：原生 Mail/Calendar/Contacts 会变好用，但那是 IT 方案，不是 YX 产品；路线 2a 可以作为“给 IT 的推荐配置”，仍不值得逆向。
- **Coremail 提供有稳定性承诺的官方 API**：再回头评估是否替换 `oab` 和 IMAP。

---

## 9. 不做清单

- ❌ 不做 Apple Mail 插件，也不做 Mail.app 注入。
- ❌ 不逆向 Coremail 私有协议去补标签/撤回/共享文件夹；IMAP 降级能接受就先接受。
- ❌ 不用主密码做后台同步。
- ❌ 不把 Webmail 整体塞进 WebView 当长期方案。
- ❌ 不依赖官方客户端本地 SDK/MCP 作为正式后端。
- ❌ 不用 `calendar-query + time-range` 做增量。
- ❌ 不指望 `PUT` 自动发邀请。
- ❌ 不用 LDAP 拿企业通讯录（本租户未配置）。

---

## 10. 附录：证据索引

| 结论 | 出处 |
|---|---|
| IMAP 993 / SMTP 465 可用，TLS1.3、证书有效；143/25/587/110/995 不可用 | `Coremail-Web版技术分析与接入评估.md` §6 |
| 无 OWA/EWS/ActiveSync | 同上 §6 |
| CalDAV 读写可用；资源名 = UID；`PUT` 不发邀请；`METHOD` 改写为 `PUBLISH` | `Coremail日程与通讯录接入实测.md` §1–§4 |
| 无 `schedule-inbox/outbox`，邀请必须 iMIP | 同上 §1.2、§4 |
| iMIP 闭环：发送 → 网页版渲染 → 收件人可接受 | 同上 §4.2、§10 |
| 无 `RRULE`，循环会议已展开 | 同上 §2.2 |
| `calendar-query + time-range` 只回一条 | 同上 §2.4 |
| CardDAV 为空、LDAP 未配置，企业通讯录只能 `oab:*` | 同上 §5 |
| 专用密码同时用于 IMAP/SMTP/CalDAV/CardDAV | 同上 §6.1 |
| 官方客户端插件是编译期静态扩展，无动态加载 | `coremail/11-插件体系与IM.md` §1 |
| 本地 SDK 15 接口、`startCompose` 只唤起写信、`listCalendar` 只读 | `coremail/10-本地HTTP-SDK与Skills.md` §3 |
| 本地服务默认关闭、鉴权空转 | `coremail/15-反编译发现-Ghidra.md`；`coremail/10` §2.2 |
| IMAP 未实现 IDLE 的静态证据 | `coremail/15-反编译发现-Ghidra.md` §8.3 |
| Pebble AGPL 与移植边界 | `Pebble邮件客户端移植可行性研究.md` §许可证边界 |

---

## 11. 下一步

1. ~~Stage 0：IMAP/SMTP、CalDAV、`oab` + sid 四项验证~~ —— 全部通过（见 §6.5）。
2. ~~吊销测试专用密码~~ —— Stage 0 结束后由账号本人在网页版「设置 → 客户端/安全」吊销（脚本侧不再使用）。
3. ~~Stage 1：邮件 MVP~~ —— **已完成并验收**（`doc/Coremail-Stage1验收报告.md`，含真机 UI 六项点验）：账号 + 钥匙串密码、文件夹、分页、正文、发信、本地缓存/离线、未读聚合、草稿、附件、回复线程头、会话折叠、跨页会话回查、已读/未读、移动、删除（含 `\Trash` 与 3 秒二次确认）、重启回到上次页面/文件夹。`mail.db` 为 v7，新增 `mail_set_seen` / `mail_move` / `mail_delete`。
4. Stage 4（硬化）待办，不阻塞主线：桌面通知、附件拖拽/图片内联预览；连接池、IMAP 分段取附件、服务端草稿 `APPEND`、离线队列（侧栏「待发送」）已于 2026-12-01 完成；同日补齐文件夹中文化、草稿合并、批量删除/清空垃圾箱、邮件按钮底色、日程组织者判断与转发、CalDAV 系统集合过滤。
5. 并行开发按 `doc/Coremail并行开发规划.md` 执行：Stage 2 与 Stage 3 并行，Stage 4 先开「邮件专属硬化」；W0a（传输层）已完成并打 `stage1-ready`，W2/W3 分叉前还需完成 W0b（路由骨架、写信组件拆分、分库登记）。
6. Stage 2 MVP 已在 `feat/stage2-calendar` 完成（见 `doc/Coremail-Stage2实施记录.md`）；下一步补 iMIP 入站自动处理与 `RRULE` 展开，同时可由另一条线推进 Stage 3（`oab` 通讯录）。任何一项失败按 §8 改判，不硬推。
