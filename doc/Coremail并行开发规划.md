# Coremail 并行开发规划（Stage 2 / 3 / 4）

- 基线分支：`stage1`
- 基线提交：`0ac6c14 feat(mail): Coremail Stage 1 邮件 MVP`（2026-11-30）
- 适用对象：后续接手 Coremail 日程 / 通讯录 / 硬化的并行 agent 与人
- 关联文档：`doc/Coremail接入路线决策.md`（范围与验收）、`doc/Coremail-Stage1验收报告.md`（已完成证据）、`LESSONS.md`（踩坑）

## 1. 一句话结论

**Stage 2（日程 + iMIP）与 Stage 3（企业通讯录）可以整体并行；Stage 4 只有「邮件专属硬化」能同时开，
通知 / 搜索 / 零信任 E2E 必须等 2/3 收口。** 真正需要串行的不是业务功能，而是共享代码、数据库迁移和
路由/导航骨架。

## 2. 基线状态（开工前先确认）

```bash
git switch stage1
git log --oneline -1        # 应为 0ac6c14
cd YX && pnpm build         # 质量门禁：vue-tsc strict + vite build
cd YX/src-tauri && cargo test --lib && cargo check
```

已具备、可直接复用：

- IMAP/SMTP 传输、MIME 拼装、附件收发、本地 `mail.db`、未读统计、会话折叠；
- 本地邮箱凭据（`yx.db` 的 `mail_credentials`，库文件权限 0600）与登录后自动同步；
- 路由 `lastRoute` / 邮件文件夹记忆；
- Stage 0 探测脚本：`scripts/coremail-probe/`（IMAP/SMTP、CalDAV、OAB）。

硬约束：

- 账号密码只从环境变量或本地凭据库取，**不得**写入仓库、前端存储或日志；
- 当前只有一个可用账号 `peng.zhiqiang@yuexiu-finance.com`，涉及“第二账号”的验收只能用自动化隔离断言替代；
- 文档一律中文；提交前必须过上面的门禁。

## 3. 工作流划分

| 工作流 | 分支 | 范围 | 依赖 | 建议 |
| --- | --- | --- | --- | --- |
| W0a 分叉前置（Stage 2） | 直接在 `stage1` 上提交 | 抽取 IMAP/SMTP 传输层 `mail_transport.rs` | 无 | **已完成**（2026-11-30），标记 `stage1-ready` |
| W0b 并行前置（W2/W3） | `stage1-ready` 之后 | 路由/导航骨架、写信组件拆分、数据库分库与迁移登记、通知/搜索接口 | W0a | 路由与分库登记已完成；写信已从 `MailComposer.vue` 改为独立窗口 `views/ComposeView.vue`（2026-12-01）；`notify`/`search` 接口留到 W4 |
| W1 日程 | `feat/stage2-calendar` | CalDAV 增量、本地日程库、月/周视图、事件增删改 → iMIP 收发与 PARTSTAT | W0 | **已合并到 `stage1`**（2026-11-30），含 iMIP 入站、RRULE 常用子集与参会人补全 |
| W2 通讯录 | `feat/stage3-contacts` | `sid` 生命周期、`oab:getDirectories` / `oab:searchEx`、组织树、写信补全 | W0（补全另需 OAB 服务先完成） | **已合并到 `stage1`**（2026-11-30），部门成员支持翻页；真机会话已于 2026-12-01 人工复验通过，见 `doc/Coremail-Stage3验收报告.md` |
| W3 邮件硬化 | `feat/stage4-mail-hard` | 分段取附件、服务端草稿 `APPEND`、连接池、离线发件队列、可用性修复 | W0 | 代码已完成（2026-12-01）：写信拆分、连接池、分段附件、服务端草稿、离线队列，以及真机反馈的文件夹中文化/草稿合并/批量删除/清空垃圾箱/按钮样式、日程组织者与转发、系统日历过滤；待真机复验 |
| W4 共享层收口 | `feat/stage4-shared` | 桌面通知中心、全局搜索、零信任 E2E、更新兼容 | W1 + W2 + W3 | **暂不开**，等前三线合并后再排 |

## 4. 依赖关系

```text
stage1
  └─ W0 串行前置（传输层 / 骨架 / 分库）
       ├─ W1 日程核心(CalDAV) ──► iMIP（阶段内串行：先有事件模型与 UID/PARTSTAT）
       ├─ W2 sid + OAB 服务 ────► 写信收件人补全（阶段内串行：先有 OAB 查询）
       └─ W3 邮件硬化（四项彼此独立，可同分支内并行）
                                   │
W1 + W2 + W3 ─────────────────────► W4 通知 / 搜索 / 零信任 E2E / 更新兼容
```

要点：

- **iMIP 依赖日程事件模型**：没有 `UID`、`SEQUENCE`、`PARTSTAT` 与本地事件表，不要先写 iMIP 解析。
- **写信补全依赖 OAB 服务**：`MailView.vue` 的收件人输入框只接一个“查询接口”，接口没定之前不要改 UI。
- **W4 的通知中心同时服务邮件与日程提醒**，在 Stage 2 提醒模型确定前做会返工。
- **W4 的搜索**若限定“只搜邮件”，技术上可提前；但搜索入口 UI 会与通讯录/日程共用，建议等 W1/W2。

## 5. 必须串行的共享资源

### 5.1 代码热点

| 文件/模块 | 谁会改 | 冲突原因 | 规则 |
| --- | --- | --- | --- |
| `YX/src-tauri/src/mail.rs` | W1（iMIP 发信/收信）、W3（分段附件、连接池） | 单文件已超千行，函数级改动易冲突 | W0 先抽出 `mail_transport.rs`；之后 iMIP 只调用接口，W3 只在 `mail.rs` 内改邮件专属逻辑 |
| `YX/src-tauri/src/mail_store.rs` / `mail.db` | W1（识别 `text/calendar`）、W3（草稿、离线队列） | 同一套迁移版本号 | 迁移只增不改；W0 约定序列后各自新开版本号，禁止改已发布版本 |
| `YX/src/views/MailView.vue` | W2（收件人补全）、W3（离线队列/附件 UI） | 组件大、状态多 | 指定单一 owner；写信区已迁到独立窗口 `views/ComposeView.vue`，W2/W3 改写信只动那里，`MailView` 只维护 seed 组装 |
| `YX/src/main.ts` / `SideNav.vue` | W1、W2、W3、W4 | 路由与导航都在这两处加行 | W0 一次性加好 `/calendar`、`/contacts` 骨架与导航项，后续只改各自视图 |
| `YX/src/App.vue` / `stores/badges.ts` / `stores/mailUnread.ts` | W3、W4 | 全局启停、角标、通知入口 | W0 只定义接口；W4 统一实现，其他线不直接改 |
| `YX/src-tauri/src/lib.rs` | 所有线 | 命令注册表 | 每条线只追加自己的 `invoke_handler` 行；合并时按分支顺序解决 |
| `YX/src-tauri/Cargo.toml` / `Cargo.lock` | W1、W2、W3 | 依赖增删 | 只加本线必需依赖；`Cargo.lock` 冲突以 `cargo check` 为准重新生成 |
| `YX/src-tauri/capabilities/default.json` | W2（webmail 域名）、W1（CalDAV 域名） | HTTP 白名单 | 新增域名必须同步；一次只加本线域名 |

### 5.2 数据库

- `mail.db`：邮件专属，W1/W3 共用；迁移版本号串行分配（W0 在文档里登记下一个可用版本）。
- 日程：**新建 `calendar.db`**（建议），不要塞进 `mail.db` 或 `yx.db`。
- 通讯录缓存：**独立 `contacts.db`**（W2 独占，`user_version = 1/2`）；不要与别的线混用同一 `user_version`。
- 任何跨库查询只在 Rust 侧做，前端不直连数据库。

## 6. W0 前置（分批）

### 6.0 状态

- **W0a（已完成）**：`YX/src-tauri/src/mail_transport.rs` 抽出 `connect_imap` / `smtp_transport` / `ImapSession`，
  `mail.rs` 改为复用；`cargo check`、`cargo test --lib mail` 通过。日程的 iMIP 发信直接复用该层。
- **W0b（已完成 5 项中的 4 项）**：路由/导航骨架随 W1 落地，数据库分库与迁移登记随 W2 补上
  （`contacts.db` v1 归 W2，`calendar.db` v1 归 W1），写信区已在 W3 起手提交拆成
  `MailComposer.vue`（只搬 UI，行为不变）；`notify`/`search` 签名等 W4 统一设计。

### 6.1 明细

1. **抽取传输层** `YX/src-tauri/src/mail_transport.rs`
   - 移出 `connect_imap`、SMTP 发送、MIME 基础拼装；
   - `mail.rs` 与未来的 `calendar.rs` 都只调用它；
   - 验收：`cargo test --lib` 全绿，真实账号发信仍只落 1 封。
2. **补齐路由与导航骨架**
   - `main.ts` 增加 `/calendar`（占位页）、`/contacts` 已有；`SideNav.vue` 增加日程入口（未实现时显示占位）；
   - 验收：`pnpm build` 通过，重启后 `lastRoute` 能落到占位页。
3. **拆分写信组件**
   - 把 `MailView.vue` 的写信区拆为 `MailComposer.vue`（不改行为）；
   - 验收：写信、草稿、附件、发送回归通过。
   - 现状：2026-12-01 已完成（W3 起手提交）；`MailView` 保留草稿/发送逻辑，组件只做渲染与回传。
   - 现状（同日后续）：写信又改成**独立窗口**——`views/ComposeView.vue` + `src-tauri/src/compose_window.rs`，
     预填内容由 Rust 按窗口标签暂存，`MailView` 只负责组装 seed 与刷新列表；`components/MailComposer.vue`
     已删除。W2/W3 若要改写信区，改 `ComposeView.vue`，不要再引用 `MailComposer`。
4. **数据库归属与迁移登记**
   - 在本文档维护“下一个可用 `user_version`”；
   - 创建 `calendar.db` 初始化骨架（可选）；
   - 验收：`mail.db` 现有数据不受影响。
   - 现状：`mail.db` 1…7 已发布；`contacts.db` v1/v2 已发布（v2 = 全量成员同步的列与索引，下一个可用 v3）；`calendar.db` 由 W1 开局登记。
5. **定义通知与搜索接口（只定接口，不实现）**
   - `notify(kind, title, body, action)`、`search(query, scope)` 的最小签名；
   - 验收：接口文档 + 空实现，`pnpm build` 通过。

完成后在 `stage1` 打标记：`git tag stage1-ready`，三条并行线从该标记切出。

## 7. 各工作流任务与验收

### W1 日程（`feat/stage2-calendar`）

状态：**MVP 已完成**（2026-11-30）。实施记录与真机证据见 `doc/Coremail-Stage2实施记录.md`。

- 已完成：CalDAV 发现、`ctag` + 每事件 `etag` 增量、`calendar-multiget` 批量取正文、
  独立 `calendar.db`、月视图 + 周看板、事件详情、新建/编辑/删除（二次确认）、
  iMIP `REQUEST` 发送、`METHOD:REPLY` 解析与 `PARTSTAT` 回写命令。
- 实测结论：Coremail 不支持 `If-Match`（nginx 412 包成 403），更新/删除不带条件头；
  集合 `Depth:1` 列表有缓存，远端对齐删除加 600 秒宽限期。
- 待续（不阻塞 W2/W3）：邮件正文 `text/calendar` 自动接入（`REPLY`/`CANCEL`）、
  `RRULE` 展开、周视图小时网格、参会人补全接 Stage 3。

顺序：

1. CalDAV 客户端（`ctag`/`etag` 增量、`calendar-query` 不可用时的回落策略，见 Stage 0 结论）；
2. `calendar.db` 事件表 + 同步游标；
3. 月/周视图、事件详情、增删改；
4. iMIP：`REQUEST` 发送 → `REPLY`/`CANCEL` 解析 → 按 `UID + PARTSTAT` 更新本地状态。

验收（来自路线文档）：

- 网页版新建事件能同步到 YX，YX 新建能在网页版看到；
- 收件人能看到接受/暂定/拒绝，REPLY 能回写；
- 冷启动有进度、不阻塞主界面，增量只拉变化 `etag`。

禁止：把日程状态写进 `mail.db`；在 `mail.rs` 里复制一套 IMAP 连接代码。

### W2 通讯录（`feat/stage3-contacts`）

顺序：

1. `sid` 获取与续期（内嵌 WebView 登录一次，可复用现有登录窗口能力；失败要明确提示，不静默）；
2. `oab:getDirectories` 组织树 + `oab:searchEx` 搜索 + 本地缓存；
3. 写信收件人补全（调用第 2 步接口）；
4. 私有接口变化时的降级（“在网页版中搜索”）。

验收：

- 组织树可展开，搜索返回邮箱，写信能选人；
- 会话过期有明确提示；
- 通讯录故障不影响邮件/日程。

禁止：保存主密码；把 `sid` 持久化到明文文件或日志。

### W3 邮件硬化（`feat/stage4-mail-hard`）

按独立性从高到低：

1. 连接池（只影响 `mail.rs`，先做可减少后续建连开销）；
   - 现状：2026-12-01 已完成。`mail_transport::ImapPool` 按账号复用一条连接，借出前
     `NOOP` 探活，密码变化/空闲超 10 分钟直接丢弃重建；命令中不再 `LOGOUT`。
2. 分段取附件 `BODY.PEEK[part]`（需先探测 Coremail 行为，失败则保留整封 64 MB 上限）；
   - 现状：2026-12-01 已完成。先用 `BODYSTRUCTURE` 按文件名（同名时比长度）定位分片，
     再 `BODY.PEEK[<分片>]` 只拉这一个；任何一步对不上都回落整封下载。真机上是否
     Coremail 的 `BODYSTRUCTURE` 与部分取法完全可用，需人工保存一次附件确认。
3. 服务端草稿 `APPEND`（需定义本地 id ↔ 服务端 UID 映射，避免双份）；
   - 现状：2026-12-01 已完成（显式「存草稿」才推）。草稿 `Message-ID` 由本地 id 推导，
     重复推送先删旧副本再 `APPEND`；本地表 `mail_drafts` 用 v9 记 `server_uid`/`server_mailbox`。
     取舍：本地草稿已合并进「草稿箱」文件夹视图（按 `serverUid` 去重），侧栏不再单列。
4. 离线发件队列（`mail_store` + 写信 UI，最后做）。
   - 现状：2026-12-01 已完成。发送失败时弹窗里多一个「存入待发送」，整封信落 `mail_outbox`
     （v10），侧栏「待发送」点条目手动重试，成功即移出。**刻意不做自动重试**：结果未知
     （超时/连接中断）时邮件可能已投递，自动重发会造成重复发信。
   - 「待发送」与 IMAP 的「已发送」是两回事，命名上必须分开，避免误以为服务端已有记录。
5. 可用性修复（2026-12-01，真机反馈后补）：
   - 文件夹显示名在 Rust 侧统一中文化（`folder_display`）：优先 IMAP 特殊用途属性，
     再按 `INBOX`/`Sent Items`/`Drafts`/`Trash`/`Junk` 等常见英文名兜底，自定义目录保留原名。
   - 草稿合并：本地草稿直接显示在「草稿箱」文件夹顶部，已推送的服务端副本按 `serverUid`
     去重，侧栏不再单列「草稿」；没有与其对应的服务端文件夹时仍保留侧栏兜底。
   - 批量删除 `mail_delete_many`（按文件夹合并 UID，一次连接处理多封）与「清空垃圾箱」
     `mail_clear_trash`（`UID SEARCH ALL` 拿全量 UID，只清 `\Trash`）。
   - 按钮底色：全局 `button` 默认橙底会让 `ghost`/`icon-btn`/`link` 等类文字看不清，
     各组件显式声明 `background`/`padding`，不改全局主题。

验收：每项单独可回滚；`cargo test --lib` 全绿；真实账号发信仍只落 1 封；大附件不再整封下载。

禁止：改 iMIP 相关接口；改 `ComposeView` 的 `ComposeSeed` / `mail:compose-result` 契约（W2 可能同时在用）。

### W4 共享层（暂不开）

桌面通知中心、全局搜索、零信任 E2E、更新兼容。等 W1+W2+W3 合并后再排。

## 8. 分支、合并与协作规则

```bash
# 每条并行线独立 worktree，避免互相踩工作区
git worktree add ../yue-stage2 -b feat/stage2-calendar stage1-ready
git worktree add ../yue-stage3 -b feat/stage3-contacts stage1-ready
git worktree add ../yue-stage4 -b feat/stage4-mail-hard stage1-ready
```

- 合并顺序：`stage4-mail-hard` → `stage2-calendar` → `stage3-contacts` → `stage4-shared`
  （W3 改动最集中、冲突最少，先合可减少后续 rebase 面积）。
- 每周至少 rebase 一次 `stage1`；共享文件冲突由“该文件 owner”解决，另一线配合。
- 单次提交保持小步：一个提交只做一件事，提交信息用中文，写清“为什么”。
- 禁止跨线顺手重构无关代码；发现共享层缺陷先记 issue，由 owner 改。
- 每条线完成即更新：`YX/README.md` 功能清单、`doc/Coremail接入路线决策.md` 对应 Stage、
  `LESSONS.md`（可复用教训）。

## 9. 风险与改判

- CalDAV `calendar-query + time-range` 不可用（Stage 0 已实测），必须按全量/`ctag` 回落，不要把时间花在重试。
- Coremail 不广告 `MOVE`，删除/移动仍走 COPY + `\Deleted` + `UID EXPUNGE`；验收需重连确认。
- `sid` 会过期且失效方式可能不明确；W2 必须有超时与重登入口。
- 分段取附件在 Coremail 上未验证；若 `BODY.PEEK[part]` 不可用，W3 保留整封方案并记录限制。
- 单账号环境：涉及多账号的验收用 DB 隔离断言替代，不要伪造第二账号数据。
- 任一阶段核心验收失败，按 `doc/Coremail接入路线决策.md` §8 改判，不硬推。

## 10. 并行 agent 操作约定

1. 开工前读：`AGENTS.md` → 本文档 → `doc/Coremail接入路线决策.md` → `LESSONS.md`。
2. 先 `git switch` 到自己的分支并确认基线提交；不要直接在 `stage1` 上开发。
3. 只改自己工作流范围内的文件；跨线改动先在提交信息/文档里说明理由。
4. 凭据只从 `MAIL_KEY` / `CM_PASSWORD` 等环境变量取，禁止回显、落盘。
5. 完成前必跑：`pnpm build`、`cargo check`、`cargo test --lib`；UI 变更补真机点验记录。
6. 交付说明按“门槛 → 实现 → 证据”组织，附命令输出与文件路径，不写“应该可以”。
