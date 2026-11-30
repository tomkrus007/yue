# Coremail Stage 1（邮件 MVP）验收报告

- 验收日期：2026-11-30
- 验收对象：`YX/`（Tauri v2 + Vue 3）邮件模块，直连 `mail.yuexiu-finance.com`
- 账号：`peng.zhiqiang@yuexiu-finance.com`（客户端专用密码，仅从环境变量读取，不落盘、不回显）
- 结论：**Stage 1 门槛全部通过**。§6 六项 UI 交互已在 `pnpm tauri dev` 真机点验完成；剩余项已重新归类为 Stage 4 硬化项，不阻塞本轮验收。

## 1. 验收口径

按 `doc/Coremail接入路线决策.md` §5「Stage 1 验收」逐条核对：

1. 重启可续读；
2. 切换账号不串号；
3. 一次发信只产生一封；
4. Sent 行为符合 Stage 0 结论（服务端自动保存）；
5. 大附件不撑爆 WebView；
6. 断线、UIDVALIDITY 变化、发送结果未知不造成丢信或重复发送。

功能门槛为：收发、附件、文件夹、已读/移动/删除、本地草稿、未读聚合、重启续读、切号不串。

## 2. 门槛 → 实现 → 证据

| 门槛 | 实现位置 | 验证证据 |
| --- | --- | --- |
| IMAP 收信 / 读信 | `src-tauri/src/mail.rs` `mail_list` / `mail_body`，`BODY.PEEK` 不误标已读，8 MB 正文上限 | 真实账号探测读到 INBOX 1256 封及最新邮件头；`cargo test --lib mail` 通过 |
| SMTP 发信 | `mail.rs` `mail_send` → `lettre` 465 隐式 TLS；`build_message` 显式 `text/plain; charset=utf-8` | 探测脚本 `--send` 发给自己：Sent=1、INBOX=1，10 秒可见，未重复 |
| 文件夹列表 | `mail_list`，modified UTF-7 解码（`utf7-imap`） | 真实账号 `LIST` 返回 13 个文件夹，含 `\Sent` / `\Trash` / `\Drafts` 特殊用途 |
| 已读 / 未读 | `mail_set_seen` → `apply_seen(..., true/false)` + 本地 `mark_seen` | `mail_store` 单测覆盖标记已读、标记未读后未读计数回调；真实服务器 `\Seen` 增删成功 |
| 移动 | `mail_move`：先探 `CAPABILITY` 是否有 `MOVE`，有则 `UID MOVE`，否则 COPY + `\Deleted` + `UID EXPUNGE` | 真机 `live_move_delete_in_temp_mailbox` 在临时文件夹完成 A→B 移动，源清空、目标有 1 封 |
| 删除 | `mail_delete`：优先移入 `\Trash`（特殊用途或常见名称），没有回收站才原地 `\Deleted` + 清理 | 同上用例验证目标邮件永久删除后新会话确认文件夹为空；`\Trash` 识别断言通过 |
| 本地草稿 | `mail_store.rs` `mail_drafts` 表；前端 1.5 秒防抖 | `drafts_roundtrip_and_update_in_place`、`reopens_file_and_resumes_sync_state` 通过 |
| 附件收 | `mail_body` 解析附件元数据并随正文缓存；`mail_attachment_save` 系统保存对话框 | `body_cache_keeps_attachment_metadata` 通过；真实账号附件元数据解析正常 |
| 附件发 | 前端只传本地路径，Rust `std::fs::read` 后拼 `multipart/mixed`，WebView 不读字节 | `build_message` 单测 + `guess_mime` 单测通过；探测发信走真实 SMTP |
| 未读聚合 | `mail_unread` 按 `account_id` + `seen = 0` 统计；`stores/mailUnread.ts`；`stores/badges.ts` 与 IM 合计写托盘/Dock | `unread` 单测；账号隔离断言 |
| 重启续读 | `mail_sync` 按 `UIDVALIDITY + last_uid` 增量；`MailDb::from_path` 文件库测试；前端记录 `lastRoute` 与按账号的 `mail.mailbox.<email>` | `reopens_file_and_resumes_sync_state` 通过；真机重启后回到「邮件 / Trash」并直接显示 100 封（§6 第 6 项） |
| 切号不串 | 全部查询按 `account_id` 过滤；路由/邮箱选择按账号记忆 | `pages_newest_first_and_counts_unread` 与正文缓存用例断言：`other` 账号的列表、未读、正文、草稿、`thread_items` 均为空；真机退出重登后计数一致（§6 第 5 项） |
| 会话折叠 / 跨页回查 | `thread_id` + `thread_index` + 前端并查集；`mail_thread` 回查本地库 | 单测 `thread_items_spans_mailboxes_and_matches_ti`；真实 INBOX 400 封抽样验证 |
| 离线回落 | 同步失败回 `mail_cached_page` / `mail_cached_body`，顶部提示「离线」 | 前端 `MailView.vue` 回落分支；本地库测试覆盖缓存读取 |
| 发送结果未知 | `mail_send` 区分永久/暂时错误；暂时错误提示「可能已发出，先查已发送」；前端 `busy` 期间禁用发送 | 代码路径 + `mail.rs` 错误分支；真机一次发送只落 1 封 |
| 大附件不撑爆 WebView | 附件只在 Rust 读取与拼装，前端不读字节 | 架构约束；`mail_send` 实现 |
| UIDVALIDITY 变化 | `clear_mailbox` + 重建同步游标 | `clears_mailbox_on_uidvalidity_reset` 通过 |

## 3. 真实服务器实测补充

### 3.1 能力与特殊文件夹

```
capabilities: IMAP4REV1 XLIST SPECIAL-USE ID LITERAL+ STARTTLS APPENDLIMIT=20971520 UIDPLUS
LIST (\Drafts) "/" "Drafts"
LIST (\Sent) "/" "Sent Items"
LIST (\Trash) "/" "Trash"
```

Coremail **不广告 `MOVE`**，`UID MOVE` 返回 `BAD command not support`，因此生产代码固定走
COPY + `\Deleted` + `UID EXPUNGE` 降级路径。真实用例已连续多次通过。

### 3.2 一个必须知道的服务端行为

同一 IMAP 会话里执行 `UID EXPUNGE` 后，再用 `UID SEARCH` 仍可能看到刚删除的 UID；
新建会话后即可确认已删除。验收用例因此分三阶段：操作 → 重连确认源/目标 → 再重连确认删除。
这是服务端延迟可见，不是客户端逻辑错误。

### 3.3 发信只产生一封

```
SMTP 发送成功：peng.zhiqiang@yuexiu-finance.com -> peng.zhiqiang@yuexiu-finance.com
[PASS] 已发送自动保存：Sent Items 中找到 1 封（发信后约 10s 可见）
[PASS] 收件箱已收到测试邮件（1 封，发信后约 10s 可见）
```

## 4. 自动化证据

```text
$ cd YX/src-tauri && cargo test --lib
running 51 tests
test result: ok. 45 passed; 0 failed; 6 ignored; 0 measured; 0 filtered out

$ cd YX/src-tauri && cargo test --lib mail
running 18 tests
test result: ok. 17 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out

$ cd YX/src-tauri && cargo check
Finished `dev` profile [unoptimized + debuginfo] target(s)

$ cd YX && pnpm build
✓ built in 366ms
```

本节数据为补完 §6 真机点验后的复跑结果（2026-11-30 22:20 左右）。

其中被忽略的 1 个邮件用例是真实账号演练：

```bash
CM_USER=... CM_PASSWORD=... cargo test --lib live_move_delete -- --ignored
# test result: ok. 1 passed; 0 failed
```

## 5. 已知限制（不属于 Stage 1 阻塞项，归入 Stage 4）

- 取附件仍拉整封原始邮件（64 MB 上限），未做 IMAP `BODY.PEEK[part]` 分段；
- 服务端草稿 `APPEND` 未做，草稿仅本地，换机不可见；
- 邮件到达不弹系统通知，只更新托盘/Dock 角标；
- 每次命令独立建立 IMAP 连接，暂无连接池；
- 无离线发件队列；
- 前端附件拖拽、图片内联预览未做。

## 6. 真机 UI 验收（已完成）

验收方式：`cd YX && pnpm tauri dev` 启动真实应用，用 macOS Accessibility（`AXUIElement`）定位并点击控件，
每步截图留证；邮件与文件夹状态同时用只读 IMAP 会话复核。截图保留在验收机 `/tmp/ui-*.png`
（含个人邮件内容，未入库），下文只引用文件名与观测值。

| # | 检查项 | 实测结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 打开邮件 →「标记未读」，侧栏未读 +1 | 通过：新到邮件本身未读（侧栏 1）；先点「标记已读」归零验证反向，再点「标记未读」回到 1，按钮文案在「标记未读 / 标记已读」间正确切换 | `ui-04/05-inbox-unread*.png` |
| 2 | 再点「标记已读」，未读 −1 | 通过：点「标记已读」后按钮变回「标记未读」，INBOX 未读数从 `1` 归零 | `ui-04/05-inbox-unread*.png` |
| 3 | 选目标文件夹 →「移动」，当前列表消失、目标可见 | 通过：INBOX → Archive，提示「已移动到「Archive」」，INBOX 恢复 41 封；Archive 打开后显示该邮件（首次 0 封是缓存优先的缓存快照，同步完成后为 1 封） | `ui-07/08-moved.png`、`ui-09-archive.png`；IMAP 复核 Archive 有该 UID、INBOX 无 |
| 4 | 「删除」两次（3 秒内）执行；有回收站时进 `Trash` | 通过：Archive 中两次点击后提示「已删除」、Archive 归零、Trash 变 101 封；再在 Trash 中两次点击，Trash 变 100 封且 IMAP 复查该主题已不存在（永久删除） | `ui-10-archived.png`、`ui-11-trash.png`、`ui-12-trash-purged.png` |
| 5 | 切账号（或退出重登）后列表、未读、草稿不串 | 通过（单账号环境，采用「退出重登」）：退出后登录页账号/密码已回填、自动登录按设计关闭；重新登录后自动回到邮件页并恢复 100 封的 Trash，草稿仍为 3 封，`mail_messages` 各文件夹计数与登录前一致，无重复/缺失 | `ui-16-login.png`、`ui-17-relogin.png`；SQLite 计数对照 |
| 6 | 关闭应用再打开，停在原文件夹并继续缓存 + 增量同步 | 通过：重启 4.99s 后自动落到「邮件 / Trash」并渲染 29 行（缓存先出），5.13s 后 `mail_sync.synced_at` 才前移（增量同步后到），全程未手动刷新 | `ui-18-final-restart.png`；`mail_sync` 前后对比 |

补充说明：

- 第 5 项当前只有 `peng.zhiqiang` 一个可用账号，无法真正切到第二账号；跨账号隔离由自动化断言覆盖
  （`body_cache_keeps_attachment_metadata`：`other` 账号的列表、未读、正文、草稿、`thread_items` 全为空），
  真机侧验证的是「退出重登后状态一致、不重复、不丢」。
- 第 6 项验收中发现原实现重启固定回聊天页、邮件页固定回 INBOX，不满足「停在原页面/原文件夹」。
  已补最小实现：路由 `afterEach` 记录 `yx.lastRoute`，登录成功回到上次页面；`MailView` 按账号记录
  `yx.mail.mailbox.<email>`，启动时优先恢复上次文件夹（文件夹不存在则回落 INBOX）。
- 退出登录会关闭「自动登录」（既有设计），重开应用会先停在登录页；重新登录后同样回到上次页面与文件夹
  （2026-11-30 22:27 实测：登录后直接落在「邮件 / Trash」，100 封）。

## 7. 与 Stage 2 / 3 的边界

Stage 1 只交付邮件。日程（CalDAV + iMIP）与通讯录（`oab:*`）仍按路线文档后置，
不因本轮验收扩大范围。
