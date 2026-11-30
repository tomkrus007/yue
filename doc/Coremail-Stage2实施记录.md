# Coremail Stage 2 实施记录（日历 + iMIP）

- 分支：`feat/stage2-calendar`（worktree：`../yue-stage2`）
- 基线：`stage1-ready`（`b25bdbe`，Stage 1 邮件 MVP + 传输层抽取）
- 日期：2026-11-30
- 关联：`doc/Coremail接入路线决策.md` §5 Stage 2、`doc/Coremail并行开发规划.md` W1

## 1. 结论

Stage 2 的 CalDAV 主体已落地并在真实账号上完成创建 / 读取 / 更新 / 删除与 iMIP
`REQUEST` 发信验证；**iMIP `REPLY` 的自动入站处理尚未接入邮件正文**，Round-Trip
（收件人接受/拒绝后回写）目前只提供解析与 `calendar_apply_reply` 命令，留作下一步。

| 能力 | 状态 | 证据 |
| --- | --- | --- |
| CalDAV 发现（principal / home / 日历集合） | 完成 | 真实账号返回 1 个集合、737 个事件 |
| `ctag` + 每事件 `etag` 增量 | 完成 | 第二次同步 `unchanged=true`，只拉变化 href |
| `calendar-multiget` 批量取正文 | 完成 | 3 条样例 207，解析出主题/时间/参会人 |
| 本地 `calendar.db`（独立库，v1） | 完成 | 737 行，`user_version=1` |
| 月视图 / 周视图 | 完成（周视图为看板式，非小时网格） | 真机切换、事件渲染 |
| 新建 / 编辑 / 删除事件 | 完成 | UI 操作 + 服务端 200/204/404 复核 |
| iMIP `REQUEST` 发送 | 完成 | Sent Items 收到 `text/calendar; method=REQUEST` |
| iMIP `REPLY` 解析 + PARTSTAT 更新 | 完成（命令级） | 单测覆盖；尚未自动从收件箱触发 |
| RRULE 系列展开 | 未做 | 保留 RRULE，按主实例展示，UI 明示 |
| CANCEL / 更新邀请的收件人侧处理 | 未做 | 下一阶段 |
| 参会人补全（企业通讯录） | 未做 | 依赖 Stage 3 `oab` |

## 2. 实现

### 2.1 Rust

| 文件 | 内容 |
| --- | --- |
| `src-tauri/src/calendar.rs` | CalDAV 客户端（发现、`PROPFIND`、`calendar-multiget`、PUT/DELETE）、ICS 解析与生成、同步、命令、iMIP 发送/回复 |
| `src-tauri/src/calendar_store.rs` | 独立 `calendar.db`：`calendar_events`、`calendar_sync`，迁移 v1 |
| `src-tauri/src/mail_transport.rs` | Stage 1 已抽出的 IMAP/SMTP 传输层，iMIP 直接复用 `smtp_transport` |
| `src-tauri/src/lib.rs` | 注册 `CalendarDb` 状态与 8 个命令 |

命令：

- `calendar_verify`：发现集合并统计每个集合的事件数；
- `calendar_sync`：按 `ctag` 判断是否同步，按 `etag` 只拉变化项，按 href 对齐删除；
- `calendar_events`：按时间窗查本地事件；
- `calendar_create` / `calendar_update` / `calendar_delete`：写服务端并维护本地；
- `calendar_send_invite`：把事件重新包装成 `METHOD:REQUEST`，走 SMTP；
- `calendar_apply_reply`：解析 `METHOD:REPLY`，按 UID + 邮箱更新 `PARTSTAT`。

### 2.2 前端

- `src/services/calendar.ts`：命令封装与类型；
- `src/views/CalendarView.vue`：月/周切换、月网格、周看板、事件详情、参会人状态、
  新建/编辑表单、删除二次确认（3 秒）、邀请发送、同步状态与错误提示；
- `src/components/SideNav.vue`：新增「日程」入口；
- `src/main.ts`：新增 `/calendar` 路由（`requiresAuth`，沿用 `lastRoute` 记忆）。

账号与密码完全复用邮件：`mail.account` 的邮箱/服务器 + 系统钥匙串
（`com.tom.YX.mail`）。没有新增密码落盘位置。

## 3. Coremail 实测结论（2026-11-30）

1. **发现路径**
   - `PROPFIND https://mail.yuexiu-finance.com/.well-known/caldav` → 207；
   - principal：`/coremail/dav/users/<email>/`；
   - home：`/coremail/dav/users/<email>/cas/`；
   - 日历：`/coremail/dav/users/<email>/cas/default/`（737 个 `.ics`）。
2. **批量读取可用**：`REPORT calendar-multiget` 返回 207，`calendar-data` 正常；
   `calendar-query + time-range` 仍不可用（Stage 0 已确认），因此同步走
   `PROPFIND Depth:1 getetag` + `multiget`。
3. **`If-Match` 不可用**：对已有资源带 `If-Match: "<etag>"` 的 PUT 返回
   403（响应体是 nginx 的 `412 Precondition Failed`）。更新/删除改为不带条件头，
   以“最后写入胜出”承担冲突；新建仍用 `If-None-Match: *`。
4. **列表有缓存延迟**：PUT 成功后立刻 `GET` 200、单资源 `PROPFIND` 有 etag，
   但集合 `PROPFIND Depth:1` 可能还看不到新 href。同步删除逻辑因此加了 600 秒
   宽限期（`remove_missing(..., 600)`），避免刚建的事件被下一轮同步误删。
5. **Cookie 亲和**：前置代理按 `tgw_l7_route` 做后端亲和，写请求必须复用发现阶段
   拿到的 Cookie；`CaldavClient` 手工保存 `Set-Cookie` 并回传。
6. **时区**：Coremail 存 `DTSTART;TZID=Asia/Shanghai:...`，响应对已有事件可能额外
   注入一条 `DTSTART:19700101T000000`；解析按“后出现的 DTSTART 覆盖”处理，
   实测时间正确。新建事件统一用 UTC `Z` 写入，网页版可正常显示。

## 4. 真机验收（`pnpm tauri dev` + Accessibility）

| # | 检查项 | 实测结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 打开日程页并同步 | 通过：自动发现 1 个日历，`calendar.db` 写入 737 条；页头显示「已同步 HH:mm」 | `stage2-calendar-month.png` |
| 2 | 月视图渲染 | 通过：2026 年 11 月显示真实事件（如 11-30 的 4 场培训，前 3 条 + 更多） | `stage2-calendar-month.png` |
| 3 | 事件详情 | 通过：显示时间、地点、组织者、正文、参会人与「待回复」状态 | `stage2-calendar-detail.png` |
| 4 | 周视图 | 通过：切换到「2026 年 10 月 26 日 - 11 月 1 日」，事件按列展开 | `stage2-calendar-week.png` |
| 5 | 新建 | 通过：创建「YX Stage2 验收测试（可删除）」，本地 etag 回填；服务端 `GET` 200，返回 `SUMMARY`/`LOCATION`/`DTSTART` | 服务端 GET 输出 |
| 6 | 编辑 | 通过：UI 改为「（UI已更新·可删除）」；服务端 `SUMMARY` 更新、`SEQUENCE:1`，etag 变化 | 服务端 GET 输出 |
| 7 | 删除 | 通过：详情内两次点击「删除 → 确认删除」，提示「日程已删除」，本地 0 条，服务端 `GET` 404 | 服务端 GET 输出 |
| 8 | iMIP 发送 | 通过：参会人填自己后发送，Sent Items 出现「邀请：YX Stage2 iMIP 测试（可删除）」，`Content-Type: text/calendar; method=REQUEST`，含 `METHOD:REQUEST`、`UID`、`ORGANIZER`、`ATTENDEE` | IMAP 原文 |
| 9 | 外部变更回灌 | 通过：Python 直接 PUT 改主题后，应用重启同步拉到新 etag 与主题 | `calendar_events.summary` |

自动化回归（真实账号，默认忽略）：

```bash
CM_USER=... CM_PASSWORD=... cargo test --lib calendar::tests::live_caldav_discover_and_sync -- --ignored --nocapture
# principal/home/collections=1，events=737，multiget=3

CM_USER=... CM_PASSWORD=... cargo test --lib calendar::tests::live_caldav_write_roundtrip -- --ignored --nocapture
# created=true read=true indexed=true deleted=true gone=true
```

测试清理：两个用例都会在结束时删除自己创建的事件；iMIP 验收产生的 2 封邀请邮件
（Sent Items 与 INBOX 各 2 封）已用 IMAP `\Deleted` + `EXPUNGE` 清除。

## 5. 已知限制

- **iMIP 入站未自动处理**：邮件正文中的 `text/calendar` 附件目前仍按普通附件展示；
  `calendar_apply_reply` 已具备解析能力，下一步在 `mail_body` 命中 `METHOD:REPLY`
  时调用它，并处理 `CANCEL`。
- **RRULE 只显示主实例**：重复会议不展开，UI 已提示；日历视图点开只看到首次时间。
- **周视图是看板式**：7 列按天罗列事件，没有小时刻度网格；月视图是主视图。
- **冲突策略**：更新不带 `If-Match`，多端同时编辑是最后写入胜出。
- **列表缓存**：新建事件在 600 秒内即使服务端列表暂时看不到也不会被本地删除；
  远端删除也需要等下一轮同步超过宽限期才消失。
- **附件/大日程**：`calendar-data` 整条拉取，未做单事件分段；737 条约 5 MB，首轮可接受。

## 6. 下一步

1. 把 `text/calendar` 接入邮件正文解析：`REPLY` → `calendar_apply_reply`，
   `CANCEL` → 标记事件取消，`REQUEST` → 导入本地；
2. 重复会议：按 `RRULE` 展开当前视图窗口（先支持 `FREQ=DAILY/WEEKLY/MONTHLY`）；
3. 周视图小时网格与拖拽改期；
4. 参会人补全接 Stage 3 `oab:searchEx`；
5. 提醒/通知接 Stage 4 通知中心。
