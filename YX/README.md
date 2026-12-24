# YX

云上越秀（品高 BingoLink）桌面端的 IM 通信 + 云盘功能复刻客户端。

- **技术栈**：Tauri v2 + Vue 3 + TypeScript + Pinia + Vue Router
- **目标服务端**：直连真实越秀生产环境（纯客户端，不自建服务端）
  - IM：配置中心下发的 `embWebSocketUri`（生产为 `wss://…:443`）
  - 网盘：`https://streamapi.bingolink.biz/openapi`
  - 登录：`https://www.bingolink.biz/sso/oauth2/token`（OAuth2 password 模式 + RSA 密码加密）
- **不复刻**：日程、红包等重业务（日程计划改由 CalDAV 接入 Coremail，见 `doc/Coremail接入路线决策.md`）；视频会议直接复用官方腾讯会议 SDK（TMSDK）的原生窗口，不在本仓库重写会议 UI；零信任不自研隧道，只驱动本机官方零信任客户端的登录接口

## 功能范围

### IM 通信
- OAuth2 登录 → 配置中心 → WebSocket 连接 → 鉴权（Cmd.uAuth=11）
- 心跳保活（Cmd.uBeats=6 / dBeats=16，30 秒间隔，3 次丢失重连）
- 收发文本 / 图片 / 文件消息（Cmd.uSendMsg=3 / dRecMsg=3）
- 附件上传 `store/putFile`，支持多选、粘贴、拖拽；图片内联显示
- 文字 + 图片一起发送时合并成一条富文本消息（96），图片先上传再一次性发块数组；回执消息／无痕消息仍只支持纯文字
- 大文件上传走 Rust 流式链路（前端 8MB 分片写临时文件，Rust 读文件发 multipart），600MB+ 文件不再撑爆 WebView 内存
- 离线消息拉取（Cmd.uOfflineStart=102 / dEOFoffline=97 / dEOFonline=101）
- 消息与 IM 状态（未读、回应/撤回/已读、待发阅读确认、焚毁截止、回执名单、@提醒）落在应用数据目录的 `yx.db`（SQLite），按行 upsert，不再整块重写 `localStorage`；升级/重启保留，退出登录删除本账号数据。旧 `localStorage` 消息不迁移，历史按需从服务端重拉。
- 全局综合搜索：`⌘K` 或左侧导航的搜索按钮随时打开，检索聊天记录（正文、附件文件名、发送人）、会话、联系人、邮件通讯录、邮件（本地邮件头、已打开正文、归档、草稿、待发送）、日程、云盘文件（文件名 + 正文）、云盘共享、待办、应用和收藏；数据源按注册表并行搜索、单源独立超时，结果先到先显示，单个源失败不影响其它分组。中文按子串匹配，3 字以上走 FTS5 trigram，2 字词自动回退 `LIKE`；消息结果直接定位原消息，邮件/日程/通讯录/应用/共享/收藏都有对应深链。本地搜不到消息时可在面板内确认后「拉取全部历史」，按会话翻页补全并建索引，可随时取消。各数据源的覆盖范围与限制见 `../doc/全局搜索可接入数据研究.md`。
- 历史消息（`get/history/date`）与继续往前翻页
- REST 会话列表（`emb/sessions/latest`）、未读数、置顶（置顶/取消置顶、置顶优先排序）、折叠、免打扰
- 富文本 / 复杂消息（type 0/1）与合并转发的文本与 HTML 白名单渲染；普通文本消息按字面显示，标签不会被解析掉；正文中的 http/https 地址会变成可点击链接，点击交给系统浏览器打开（`src/services/im/autolink.ts`）
- 待办通知卡片展示标题、摘要与更多信息；点击「查看待办／待阅／已办」直接在系统浏览器打开对应详情
- 消息无直链时，先用通知消息 ID 反查列表项 `notifyLog` 精确定位，再按来源与完整标题做唯一匹配；同名歧义、缺少链接或仅移动端可办时在消息下提示原因，不执行快捷审批
- 直接使用系统默认浏览器打开待办原始链接，不尝试 AccessToken／CAS 自动登录，也不提前访问认证页；登录由浏览器和业务系统处理
- 会话已读回执（Cmd.uReadedSession=19）
- Token 续期：到期前 60 秒主动刷新；收到 `Cmd.dRefreshToken=99` 时先刷新再在原连接重新鉴权，网络失败延后重试、不直接登出（与原版一致）
- 自定义二进制帧协议（非 protobuf）
- 内容"加密"：按位取反 + Base64（伪加密，已还原）
- 记住密码 / 自动登录（Base64 混淆，不是加密）
- 通讯录创建群组（`v2/groups/create`，自己为群主）：建群成功后本地补会话并直接打开聊天，不发 IM 帧
- 群管理（对齐官方群设置面板）：群资料（改名/群介绍/公开设置/群内昵称）、成员管理（添加/移除/邀请入群/管理员/转让）、群公告（发布/编辑/置顶/删除）、全员禁言+禁言与白名单名单（配置中心 `IS_ENABLE_GROUP_SILENT` 开启且群主可见）、4 位入群码与群二维码、退出/解散；非成员与「自己被禁言」时输入区禁用。接口契约见 `doc/官方客户端群管理实现分析.md`，端点实现见 `src/services/group-client.ts`

### 邮件（IMAP/SMTP）
- 直连 `mail.yuexiu-finance.com`：IMAP 993 隐式 TLS + SMTP 465 隐式 TLS，客户端专用密码
- Rust 侧 `src-tauri/src/mail.rs`：`mail_verify` / `mail_list` / `mail_body` / `mail_send`，全部在 `spawn_blocking` 里跑，WebView 不碰裸 TCP
- 邮箱密码由 Rust 按邮箱写入应用数据目录下的 `yx.db`，以明文保存在数据库中。旧版用户重新登录云上越秀后会写入本地库，`mail_clear_password` 可清除本地凭据
- 读取统一用 `BODY.PEEK[...]`，看信不会误标已读；列表按序列号倒序分页
- 正文：`mail-parser` 解析 MIME，优先 HTML；HTML 在 `sandbox` iframe 里渲染，并注入 CSP 默认阻断远程图片与脚本；正文里裸露的 `http(s)://` / `www.` 网址会自动识别成可点击链接（点链接交给系统浏览器），纯文本邮件同样支持
- 三列布局：文件夹 / 邮件列表 / 正文详情同时可见，两条分隔条可拖动调整前两列宽度（默认 200px / 330px，可拖动范围带正文最小 320px 约束；列宽、排序、密度等视图偏好按本机 `localStorage` 持久化）
- 列表与阅读区：文件夹侧栏顶部「写邮件」主按钮、文件夹图标与未读胶囊；邮件列表支持当前文件夹搜索、未读筛选、最新/最早排序、紧凑/标准密度、首字母头像、未读点与日期分组、悬停快捷标已读/删除以及 `↑/↓`、`j/k`、`Enter`、`/`、`u` 键盘导航；阅读区标题、发件人卡片、操作工具栏分组与附件条样式整理，并保留原有会话聚合、拖选多选、归档/移动/删除与 iframe 沙箱、链接桥全部逻辑
- 写信窗口：顶栏发送主按钮、统一带标签字段（收件人保留 `RecipientField` 联想与拖拽排序）、粘性格式工具栏、附件 chip 与底部保存状态栏；支持 `⌘/Ctrl+Enter` 发送快捷键（输入法合成中或 busy 时不触发）
- 文件夹名按 IMAP modified UTF-7 解码（`utf7-imap`），并把 `INBOX` / `Sent Items` / `Drafts` / `Trash` / `Junk` 等常见英文名统一显示为「收件箱 / 已发送 / 草稿箱 / 已删除 / 垃圾邮件」，自定义目录保持原名；发信后服务端约 20 秒写入「已发送」
- 本地缓存：独立 `mail.db`（`mail_store.rs`），列表头/正文/同步游标分表；打开文件夹先出缓存再增量同步，UIDVALIDITY 变化整体重建。进入页面时先用上次的文件夹列表（`mail.folders.<email>`）+ 本地缓存把侧栏和邮件列表画出来，连接邮箱（`mail_folders`，不重复测 SMTP）与增量同步放后台，首屏不用等 IMAP 握手
- 重启续读：路由记录 `lastRoute`，登录后回到上次页面；邮件页按账号记录 `mail.mailbox.<email>`，恢复上次文件夹（不存在则回落 INBOX）
- 离线可读：同步失败回落到缓存并提示「离线」；打开邮件会回写服务端 `\Seen` 并更新本地
- 未读聚合：按文件夹统计并在侧栏显示徽标；页面打开期间每 60 秒增量同步；正文工具栏可「标记已读 / 标记未读」，同时改服务端 `\Seen` 与本地缓存
- 移动 / 删除：`mail_move` 优先 `UID MOVE`，服务端不支持时降级为 COPY + `\Deleted` + `UID EXPUNGE`；`mail_delete` 优先移入 `\Trash`（识别特殊用途或常见名称），没有回收站才原地删除；列表支持勾选多封后批量删除（`mail_delete_many`，同一文件夹只连一次），「已删除」文件夹另有「清空垃圾箱」（`mail_clear_trash`，只清该文件夹）；草稿箱、已发送、已删除等所有文件夹删除都直接执行，不再弹确认窗口
- 一键已读：`mail_mark_all_seen` 先 `UID SEARCH UNSEEN`，按 200 个 UID 一批 `+FLAGS (\Seen)`（一次塞几千个会被服务端拒），再统一刷本地缓存；列表工具栏在任何非草稿文件夹都能用，收件箱与已删除是最常用的两个
- 文件夹管理：`mail_folder_create/rename/delete` 只作用于自定义文件夹，系统文件夹（收件箱/已发送/草稿/已删除/垃圾/归档）由 `is_system_folder` 按 `\Inbox` 等特殊用途 + 中文显示名拦下；界面上的名称按 `/` 分层、逐段编码成 modified UTF-7，改名/删除会同步清掉旧名字的本地缓存
- 隐藏客户端垃圾文件夹：`is_hidden_mailbox` 把 `同步问题` / `Sync Issues` 整棵子树（本地故障、冲突、服务器故障）以及 `发件箱` / `Outbox` / `personal` / `Virus Items` 等从列表和未读角标里一并过滤；服务端数据不动，只是不展示、不计未读
- 到达规则：`mail_rules.rs` 纯匹配逻辑 + `mail.rs::apply_rule` 执行，规则存 `mail.db`，只对收件箱增量同步到的新信执行一次，按 `position` 取首条命中的启用规则；动作有移动到文件夹 / 移到已删除 / 移到垃圾邮件 / 直接删除 / 只标记已读，可顺带打 `\Seen`；条件为空、目标缺失等配置不完整时跳过（宁可漏判也不误删）
- 本地归档：`mail_archive` 逐封 `BODY.PEEK[]` 取原文（上限 64 MB）写 `mail_archive` 表，**先写本地再删服务端**；`UNIQUE(account_id, mailbox, uid)` 让重试只补删不产生副本。归档列表走 `mail_archive_page`（`uid` 实为归档自增主键），正文/附件由 `mail_archive_body` / `mail_archive_attachment` 离线解析，侧栏「本地归档」独立入口，轮询与 IMAP 文件夹列表里都不出现
- 本地缓存：独立 `mail.db`（`mail_store.rs`），列表头/正文/同步游标分表；打开文件夹先出缓存再增量同步，UIDVALIDITY 变化整体重建
- 全局未读角标：邮件未读与 IM 未读合并后写托盘标题与 Dock 角标（`stores/badges.ts`），侧栏邮件入口同步显示；不在邮件页时后台每 3 分钟对 INBOX 做一次小批量同步（`stores/mailUnread.ts`），仅合并角标、不弹单封通知
- 写信独立窗口：写信 / 回复 / 转发 / 编辑草稿都在单独的 Tauri 窗口（`WebviewUrl::App("index.html#/compose")`）里完成，不再用模态弹窗挡住主窗口，写邮件和 IM 操作互不影响；预填内容（引用正文等）由主窗口经 `mail_compose_open` 暂存在 Rust 侧、按窗口标签取回，不依赖跨窗口 `localStorage`；同一封草稿重复点击只聚焦已开的窗口。写信窗口只加载编辑器，`App.vue` 里 IM 连接、邮件角标、更新检查都只在主窗口跑一份
- 富文本正文：写信窗口正文可在「纯文本 / HTML」间切换，HTML 模式提供加粗/斜体/下划线/删除线、列表、引用、链接和清除格式，按 `multipart/alternative` 发送（HTML + 纯文本备选）；纯文本模式按 `text/plain` 发送。正文格式随草稿和「待发送」一起保存；Tab 键在两种模式下都是正文缩进，不会把焦点移出编辑框。回复/转发时原邮件若是 HTML，会先净化（去掉脚本、表单、iframe、`javascript:` 链接和远程图片，只留排版标签与安全行内样式）再以引用块嵌入，保留原排版；粘贴外部内容同样先净化（`services/mailHtml.ts`）
- 草稿：`mail.db` 的 `mail_drafts` 表，写信窗口里改内容 1.5 秒防抖自动保存；本地草稿直接显示在「草稿箱」文件夹顶部，不再在侧栏另开一份，已同步的副本按 `serverUid` 去重；点「存草稿」会额外把草稿 `APPEND` 到服务端草稿箱（同一份用固定 `Message-ID` 覆盖，不会越推越多），列表里带 ☁ 标记；关窗（含点红叉）先落本地草稿再销毁窗口，主窗口收到 `mail:compose-result` 事件后刷新草稿/待发送
- 附件：收信时解析附件元数据（随正文缓存，离线可见）。附件条上点文件名：图片（`image/*` 或图片后缀）在独立预览窗口打开，其它格式落 `app_cache_dir/mail-preview/` 后用系统默认程序打开；点右侧保存按钮仍走系统保存对话框。在线邮件按 `BODYSTRUCTURE` 只取那一个分片，归档邮件从 `mail.db` 原文解析。写信用文件选择器添加，Rust 直接读文件拼 MIME multipart（前端不读字节，也不走 WebView IPC）
- 已知限制：分段取附件失败时会回落整封下载（上限 64 MB）；Coremail 不广告 `MOVE`，移动/删除走 COPY 降级；同一会话 `EXPUNGE` 后 UID SEARCH 有可见性延迟，重连后确认；归档只存在本机（换机/重装即丢），规则只对收件箱增量同步到的新信生效、不改历史邮件
- 回复带原文引用并写 `In-Reply-To` / `References`（最近 20 个），对方客户端能串会话；转发用 `Fwd:` 并附原邮件头，不带线程头；草稿保留线程头
- 收件人标签拖拽：收件人 / 抄送栏内的邮箱标签可拖动调整顺序，也可在收件人↔抄送之间拖拽搬运；按窗口/字段隔离，输入法合成阶段不会误把上屏动作当成删标签或提交
- 回复所有：收件人＝原发件人 + 原收件人，抄送保持原抄送不变
- 正文头部：发件人 / 收件人 / 抄送按本地邮件通讯录（`oab_names`，只查 `contacts.db` 不联网）换成姓名，只占一行；折叠几个按当前列宽实测（隐藏量具量每个姓名宽度，窗口或分栏变宽变窄自动重算），放不下的在行末显示「还有 N 个」，点姓名切回邮箱地址（`components/MailAddresses.vue`）
- 自定义签名：账号设置里按邮箱保存所见即所得签名（本机 `localStorage`，存 HTML），支持加粗/斜体/下划线/删除线、对齐、链接和图片；图片可粘贴、拖入或从文件选择，大图自动缩到 640px 宽。写信时加在正文末尾、回复/转发时加在引用内容之前；签名随正文一起存草稿，不会重复追加。发送时 Rust 把正文里的 `data:` 图片转成 `multipart/related` 的 inline 部件（`cid:` 引用），多数客户端才会显示
- 发信显式声明 `text/plain; charset=utf-8`（`lettre` 的 `builder.body()` 不带 `Content-Type`，会让中文正文在接收端乱码）；HTML 正文发成 `multipart/alternative`（HTML + 由 HTML 转出的纯文本备选），带附件时再套一层 `multipart/mixed`
- 会话折叠：同步时按 `References`/`In-Reply-To`/`Message-ID` 算会话根，并额外记录 Exchange `Thread-Index`（转发会继承）；前端把两类键并查集合并，转发也能并回原会话，两者都没有时退回按去前缀主题合并；列表刷新/翻页后按会话键回查本地 `mail.db`（`mail_thread`），把更早分页与「已发送」等其它文件夹里已缓存的同会话邮件并入同一组，条目标注来源文件夹
- 待发送：发送失败（断网/超时）时写信窗口里可「存入发件箱」；整封信落 `mail.db` 的 `mail_outbox`，侧栏显示为「待发送」（与「已发送」区分），点条目手动重试，成功即移出。**不做自动重试**——「发送结果未知」时邮件可能已投递，自动重发会重复发信
- 待办（Stage 4 硬化）：邮件到达弹系统通知、写信附件拖拽；连接池、IMAP 分段取附件、服务端草稿 `APPEND`、离线发件箱、收信附件图片内联预览与系统程序打开已完成，详见 `doc/Coremail并行开发规划.md` W3

### 日程（CalDAV / iMIP）
- 账号与密码复用邮件：`mail.account` 的邮箱/服务器 + 本地邮箱凭据，不新增密码存储
- 发现走 `PROPFIND /.well-known/caldav` → principal → `calendar-home-set` → 日历集合；Coremail 的 `cas/default` 实测可读
- 增量同步：集合级 `ctag` 相同直接复用缓存；变化时 `PROPFIND Depth:1` 取每事件 `etag`，只对变化项发 `calendar-multiget`
- 本地库独立 `calendar.db`（`calendar_store.rs`，v3），与 `mail.db` / `yx.db` 分开；v2 迁移清理历史重复日程，新建日程 href 按服务端 `%40` 路径段编码，避免同一事件按两个 href 各存一条；v3 新增 `invite_html` 列保存会议邀请正文（与 ICS 的 `X-YX-INVITE-HTML` 属性折行/解析往返，旧事件为空）
- 日历侧栏 + 周/月/日程三视图：侧栏含「新建日程」、迷你月历与「我的日历」列表、同步状态；周视图为 24 小时时间网格（全天行、重叠事件分栏、当前时间线与点击空白时段预填新建），月视图保留 `+N` 弹层与右键菜单并美化，选中日期单元格有橙色框与日期高亮（不再固定在今天），侧栏「新建日程」按选中单元格日期预填；另提供按日期分组的 Agenda 视图（当前为日程列表，跨天/多天标注，空态提示）；顶栏范围标题、周数、上一段/今天/下一段与「周 / 月 / 日程」切换，支持 `←/→`、`t`、`1/2/3` 快捷键与视图模式持久化
- 新建/编辑弹窗补齐全天开关、开始/结束日期与时间、地点、参会人，支持跨天校验；参会人拆分为「必需参会人」「可选参会人」两组，保留邮件通讯录联想，跨列表重复邮箱按必需优先去重并提示，编辑时按原角色回填，详情显示角色标签（旧事件 `role` 为空按必需处理）。**邀请正文是主字段**：用 `InviteBodyEditor.vue` 富文本编辑（`contenteditable` + `execCommand`，无第三方依赖；支持加粗/斜体/下划线/删除线/列表/链接/清除格式），不再单独提供「说明」输入框；展示/保存前经 `sanitizeMailHtml` 净化，转发弹窗附言同为富文本；保存时自动从邀请正文去 HTML 标签生成纯文本 `description`/ICS `DESCRIPTION`（旧事件只有 `description` 时编辑会转成 HTML 回填，旧 AI 工具只传 `description` 的调用仍兼容），`X-YX-INVITE-HTML` 保存原始净化富文本，详情抽屉有富文本正文时显示「邀请正文」，否则回退显示旧事件「说明」且网址可点击打开；保留转发、编辑、接受/拒绝、撤销会议（二段确认）与删除（3 秒内二次确认）逻辑，去掉别人发来的日程底部说明文字。在日期单元格上右键新建（带入该日日期，默认 09:00–10:00）继续保留；填了参会人时主按钮为「发送邀请」（保存后发 iMIP），没有参会人时是「保存」
- 日程只显示当前选中日历集合的事件（邮件里临时导入的 `imip:` 副本始终显示）；Coremail/Exchange 暴露的「同步问题 / 冲突 / 本地失败 / 服务器失败」系统集合在发现阶段直接过滤，不进入选择器
- 收到的日程不显示「编辑」，改为「接受 / 拒绝」：给组织者发 iMIP `METHOD:REPLY`（`calendar_respond`，只带自己的参会人行），发送成功后再回写本地 `PARTSTAT`；发送失败不改本地状态，避免组织者不知情；详情页「转发」会弹出新窗口选择收件人，保留原组织者发送 iMIP 邀请。给自己组织的日程补参会人/重发邀请统一走「编辑 → 填写参会人 → 发送邀请」，详情面板不再单独放邀请入口
- 撤销会议（`calendar_cancel`）：自己组织的日程可「撤销会议」（同样 3 秒内二次确认）：事件置 `STATUS:CANCELLED`、`SEQUENCE` 递增写回 CalDAV，并给参会人发 iMIP `METHOD:CANCEL`（`Content-Type` 的 `method=CANCEL`），返回实际通知人数；事件保留在日历里显示为已取消（便于对上晚到的回复），要清干净再点删除。删除不会通知参会人，详情里会提示用撤销；撤销整个循环系列，单次改期的撤销未做
- iMIP：可把事件作为 `text/calendar; method=REQUEST` 邀请发给参会人；打开邮件时自动识别 `text/calendar`，`REPLY` 回写 `PARTSTAT`、`CANCEL` 标记取消、`REQUEST` 导入本地日程。邀请/转发/取消邮件带富文本时用 `multipart/mixed` 包裹 `multipart/alternative`（`text/plain` + `text/html`）与 `text/calendar`，无富文本保持原 `text/plain` + `text/calendar` 结构；Rust 发送前再按白名单净化 HTML（移除脚本、事件属性、危险链接/样式）。`calendar_send_invite` 优先本次传入的富文本，否则沿用日程已保存的邀请正文；`calendar_forward`/`calendar_cancel` 支持 `htmlMessage?`。数据契约 `CalendarDraft.attendees` 与 `calendarSendInvite/forward` 支持 `string | { email, role? }`，旧 `string[]` 调用兼容；新建/更新/邀请/转发/取消/回复统一保留 `ROLE=REQ-PARTICIPANT|OPT-PARTICIPANT`，`calendar_update` 未带参会人时保留原名单与角色；`DESCRIPTION` 仍保持纯文本转义（优先由邀请正文去标签生成，确保其他标准日历客户端不出现 HTML 标签）
- 日程提醒：登录后后台每 30 秒检查本地 `calendar.db` 中即将开始的日程（含循环日程实例，跳过全天、已取消和自己已拒绝的日程），默认提前 15 分钟提醒；每个到点日程弹出独立提醒窗口（不同日程互不覆盖），窗口内可「取消提醒」「推迟提醒」（下拉选项为 5/10/15/30 分钟等，均不大于设置中的提前时间，选择后到点再次弹窗）或「查看日程」；已提醒/取消/推迟记录按事件实例持久化到 localStorage，重启不重复弹；提前时间与开关可在设置里调整（1–10080 分钟）
- 循环会议：查询窗口内展开 `DAILY`/`WEEKLY`/`MONTHLY`（含 `INTERVAL`/`COUNT`/`UNTIL`/`BYDAY`/`BYMONTHDAY`），`RECURRENCE-ID` 可覆盖或取消单次实例；编辑仍作用于整个系列
- 已知限制：`If-Match` 在 Coremail 上返回 412，更新/删除不带条件头（最后写入胜出）；集合列表有缓存，新建事件 600 秒内不会被同步误删；不支持拖拽改期与循环规则编辑；`YEARLY/BYMONTH/BYSETPOS` 未展开；真实账号下 CalDAV 是否保留自定义属性 `X-YX-INVITE-HTML`、Coremail/Outlook 对富文本邀请的显示效果及 SMTP 实际投递仍需真机验证
- 实施与真机证据：`doc/Coremail-Stage2实施记录.md`

### 云越通讯录（企业组织架构）
- 入口：通讯录页顶部「云越通讯录」分栏，页内子标签「组织架构 / 好友 / 群组」，默认组织架构（`components/OrgDirectory.vue`）
- 组织树：`GET /v1/organizations/list` 一次拉全（生产上万条）拿 12 个顶层板块并缓存；**层级按 `GET /v2/organizations/{orgId}/suborgs?limit=500` 懒加载**——`list` 里有一批节点的 `parentId` 指向列表不存在的部门，直接拍树会冒出几百个顶层节点，`suborgs` 才能返回缺失的中间机构；首请求与原版一致带 `limit=500`（避开默认只回 10 个），响应明确还有下一页时才追加 `offset`
- 组织树缓存按账号存在 `yx.db` 的 `im_state`（scope `org`，v2 带 `fullCode`/`isBranch`）；打开先读缓存秒开，点「刷新」才回源
- 部门成员：`GET /v1/organizations/users?orgId=&offset=1&limit=800&isCount=true`（官方单页 800 人），点部门按需拉取并留内存；超过一页可「加载更多」
- 搜索：部门走 `v1/organizations/search`（能搜到列表里缺的中间机构）+ 本地树过滤，同事走 `v1/users/search`；点同事复用「好友」的完整资料卡（账号/手机/部门/公司/岗位/邮箱，可「发消息 / 写邮件」）
- 打开时默认展开并选中自己的部门（`CurrentUserOrgId`），右栏直接列出同事
- 好友 / 群组沿用原「我的联系人」逻辑（`im.loadContacts()`）；「创建群组」入口放在「群组」子页内

### 邮件通讯录（Coremail OAB）
- 入口：通讯录页顶部「邮件通讯录」分栏（`components/EnterpriseContacts.vue`），组织树 + 全公司搜索 + 成员详情
- 会话：不自己收密码，点「登录」弹出内嵌窗口登录**网页版邮箱**，Rust 侧用 `WebviewWindow::cookies()` 取整份会话 Cookie（`Coremail.sid` / `uid` / `JSESSIONID` 等），之后所有 `oab:*` 请求在 Rust 里直发（`src-tauri/src/oab.rs`）；`sid` 只存内存，不落盘、不回传前端、不进日志
- 窗口「关闭」= 隐藏：WebView 一销毁 Cookie 就读不到，所以 `CloseRequested` 里 `prevent_close()` + `hide()`，并关掉后台节流让页面保活；真正的退出是「退出会话」（销毁窗口 + 清内存 + 清缓存）
- 组织树：`oab:getDirectories`（`recursive` + `needChildCount` + `depth:6`，3 个根目录约 3881 个节点），节点懒加载成员走 `oab:listEx`（不递归，按 `start` 自动翻页，单部门上限 5000 人）
- **成员 dn 只认两段**：`oab:listEx` 要的是 `<根目录>/<部门 id>`（与网页版 `ztFmt` 一致），本地存的完整路径要先经 `remote_dn` 折算；按完整路径请求不报错、只回空数组
- 搜索：先查本地 `contacts.db`（姓名/邮箱/账号，离线可用、覆盖全公司）；本地没命中才回 `oab:searchEx`（必须带 `dn` + `recursive`，`searchKey` 无效，每根最多 30 条）
- 写信补全：`oab:autoMatch`（单数 `attrId`）+ `components/RecipientField.vue`，键盘 ↑↓/Enter/Tab 选择、退格删标签、粘贴自动拆分；补全不可用时静默降级成普通输入框，不阻塞写信
- 缓存：独立 `contacts.db`（`contacts_store.rs`，schema v2），本地优先——页面默认只读本地，点「同步」才回源
- 同步：`oab_sync_all` 一次拉「组织树 + 所有部门直属成员」（4 路并发，实测约 2 分钟 / 3881 个部门），进度推 `oab-sync-progress`，`oab_cancel_sync` 可中途停并保留已拉到的部分；结束后记 `membersSyncedAt` 与成员总数
- 会话只影响「能不能同步」：过期时本地数据照旧可看、可搜、可补全
- 写邮件入口支持 `/mail?to=<邮箱>`（通讯录点「写邮件」即走这里），供后续日程邀请复用
- 会话链路已于 2026-12-01 人工登录复验通过；冷启动仍需要点一次「登录」让内嵌窗口打开，见 `doc/Coremail-Stage3验收报告.md`

### 本地设置
- 入口在左侧导航「更多 → 设置」，配置存本机 SQLite（`settings` 表），重启保留，退出登录不清除
- 「@ 提醒中心」开关：关闭后隐藏导航栏 @ 入口，不再接收/统计待处理提醒；历史提醒保留，重新开启即恢复
- 「消息提示音」开关：由 Rust 原生进程播放，关闭后收到新消息不响铃
- 「日程提醒」开关与提前时间：日程开始前弹出独立提醒窗口（默认提前 15 分钟），窗口内可取消提醒、推迟提醒或查看日程；可在设置里自定义 1–10080 分钟，关闭后不再提醒
- 「下载目录」：聊天附件与云盘文件的落地目录，可自行选择或恢复系统默认
- 「用系统浏览器打开应用」：默认在应用窗口内打开；个别只兼容浏览器的应用可打开此开关（原版标记 `openMode=1` 的应用始终走系统浏览器）
- 「导航栏」：可勾选显示/隐藏左侧导航图标，并用上/下箭头调整顺序；设置保存在本机 `yx.db` 的 `settings` 表，立即生效，支持「恢复默认」，新增图标会自动按默认顺序补齐

### AI 助手（P0 / P1）
- 右侧 AI 抽屉（左侧导航 AI 按钮或 ⌘J / Ctrl+J），会话按账号隔离，本地 `ai.db` 持久化；模型请求由 Rust 代理，API Key 只在 Rust/`ai.db`（0600），前端只显示是否已保存与尾号
- 只接 OpenAI 兼容的 `/v1/chat/completions` + `/v1/models`，支持 DeepSeek / 通义 / Moonshot / OpenAI / Ollama / 自定义；设置页「AI 助手」分组可启用、测试连接、清除 Key 与清空本账号会话。探测到模型不支持 tool calling 时只做纯问答
- 读工具：联系人（OAB + IM）、会话、聊天记录、邮件、日程、云盘索引；结果带可点击深链，回到对应页面。写工具：发消息、建日程（含邀请）、写邮件/回复（打开写信窗口）、直接发信、回复日程邀请；全部先出确认卡片，取消/双击/重试不会误发
- 限制：邮件/日程搜索只覆盖本地缓存；云盘只搜索引元数据不读正文；附件发送、日程修改/撤销、云盘共享不在本轮
- 设计见 `../doc/AI助手设计.md`，排期与验收见 `../doc/AI助手开发计划.md`

### 扩展面板
- 我的应用：按原版应用桌面渲染（`appApiUri/v2/desk/list` + `/v2/desk/{deskId}/details`，多桌面切换、文件夹分组），「全部应用」抽屉与原版一致读 PC 应用目录：`/escategory/get` 取分类、`/escategory/{categoryId}/appItem?deskId=` 取分类应用（不再用移动端授权列表 `/v2/es/authorized?terminalType=1`，那边的条目没有 PC 地址，会把会议这类应用误判成「仅支持移动端」），每个应用都可「+」通过 `v2/desk/app` 添加到桌面；会议（`[OpenApp] appCode=linkMeeting`、`[StartWeMeet]`、`[JoinWeMeet]`）直接跳会议模块，`[OpenApp]` 带 `pcHomeUrl` 或 `appCode` 的按原版规则解析（后者回查 `esapp?terminalCode=1&code=`）。应用地址按官方 `getFormatHref` 从 `deployTemplateDescription` 解析（`href` 多为空）。免二次登录：`authType=1` 的应用先调 `oauth2/authorize?response_type=create_session` 拿应用会话 Cookie（`www.bingolink.biz` / `linksso.yuexiu.com`），由 Rust 写进 WebView 再加载应用；E-HR、主数据这类集团 CAS 应用另走一条：用桌面端 `loginTicket` 静默完成 CAS 扫码登录换 TGT，再以 `CASTGC` Cookie 写入窗口（见 `casTgt`）；系统浏览器设置不了 Cookie，退回官方 `login_token` 桥
- 团队任务（`taskUri`，团队群 → 分组 → 任务树）
- 团队文档（品高云盘目录、新建目录、上传、下载、预览、在线编辑、重命名、移动、复制、删除）
- 仅 `templateCode = workGroupDefault` 的团队群显示任务/文档抽屉

待办通知通常只带 `[UnityTodo]` 入口，不带条目 ID 或详情地址。客户端优先用通知消息 ID 匹配列表项的 `notifyLog`（同一条通知生成的唯一待办），匹配不到时再在消息指定分类中跨页匹配来源与完整标题；没有匹配时才查询其他分类，避免无关接口故障阻断打开。同名待办（例如同一流程被重复发起）只能靠 `notifyLog` 区分，不能直接按标题取第一条。卡片标题是「您有一条新的待办」时，用卡片摘要中的实际标题匹配。点击过程不弹出待办列表。待办列表接口依据 `doc/官方客户端待办与待阅实现分析.md` 实现。`node scripts/check-todo.cjs` 可执行文档样例与模拟响应的离线回归，覆盖卡片字段、动作参数、来源过滤、`notifyLog` 精确匹配、详情定位、直接外部打开和失败处理；质量门禁仍为 `pnpm build`。

### 零信任
- 用当前云上越秀 AccessToken 调本机官方客户端 SDK（`127.0.0.1:35440-35443/trustagent`）完成登录
- 展示状态（online/offline）、网关认证方式（YX_TOKEN / AD / LOCAL_UP），支持注销
- 按需启动：平时不驻留，点登录才拉起官方客户端进程，注销即退出（`launchctl kickstart` 失败时直接 spawn 二进制兜底）
- 隧道与内网路由由官方客户端负责；与 Clash 共存需删掉零信任抢占的默认路由（页面内有命令）
- 不自研隧道、不做系统级 DNS/路由注入

#### 按需启动

`YX` 只在点击「用登录态登录零信任」时拉起官方客户端，注销时 `bootout` 用户级 agent 并结束进程。

只有 SDK 的 plist 需要手工改一次（root 所有，客户端不会覆盖）：

```bash
sudo /usr/libexec/PlistBuddy -c "Set :RunAtLoad false" -c "Set :KeepAlive false" \
  /Library/LaunchAgents/com.legendsec.trustagentsdk.plist
```

`trustagentservice`、`trustdservice` 的 plist 会被客户端每次启动时改回 `RunAtLoad`/`KeepAlive=true`，
改了也会被还原；`YX` 注销时用 `launchctl bootout` 解除用户级任务，所以不依赖改这两个文件。
`trustdservice` 是 root 守护进程，要彻底停住（重启前）需手工执行：

```bash
sudo launchctl bootout system/com.legendsec.trustdservice
```

另外在「系统设置 → 通用 → 登录项」里关掉 `TrustAgentLauncher` 的开机自启。
`jobblesshelper` / `trustuninstall` 平时不驻留，可以保留。

### 云盘
- 列表与导航：列目录 / 进入 / 返回 / 刷新（`panServerUri /v1/directories/{dirId}/items`，列表以 pan 返回为准，不再合并旧 `/openapi/file/list`）；按名称/修改时间/大小切换升降序（服务端 `sortField`，持久化 `yx.disk.sort`）；目录分页每页 100 条（`listTotal/hasMore/loadMore` + 列表底部「加载更多」）；前进/后退/上一级导航历史栈（`DiskNavSnapshot` + `store.restoreNav`）；列表 / 图标（网格）/ 三栏（3 列卡片网格）视图（`DiskFileCard.vue`，持久化 `yx.disk.view.mode`）；目录内即时筛选（按名称/扩展名过滤文档与子目录，不区分大小写，显示条目总数及目录/文件数量）
- 搜索：云盘搜索（`panIndexServerUri /v2/search`，支持文件名/全文、整个云盘/当前文件夹；结果显示所在位置、支持加载更多，目录可打开，文件和目录都能定位到所在文件夹）；高级搜索筛选面板（扩展名/开始结束日期/大小范围 MB→`greaterThan/lessThan`/创建人/更新人，透传 pan-index `filters`，含启用计数与清除）；搜索分页保留
- 批量操作：全选 / 行内 checkbox / 卡片选择；批量下载（`/v1/sign/download/zip` + `zipResourceId`）、批量删除、批量移动/复制（复用目标树弹窗）、批量分享、批量收藏；共享目录内容同样支持多选批量下载/收藏等
- 文件管理：创建目录 / 删除 / 重命名 / 移动 / 复制（`/v1/directories|files/*`、`/v1/resources/copy`，与「任务与文档 → 团队文档」同一套接口）；文件/目录行内提供「重命名」「移动」「复制」入口，重命名校验空名/非法字符，移动/复制目标目录树懒加载并禁止选自身或其子目录，复制支持进度轮询与取消（复制接口为静态证据，待生产联调）
- 内部剪贴板与拖拽：剪切/复制到剪贴板/粘贴到当前目录/取消（基于 move/copy，剪切后清空、复制保留，切换盘/账号清空）；普通盘列表行/卡片可拖到目录（默认移动，按住 Shift/Alt/Ctrl/Meta 复制），使用自定义 `application/x-yx-disk-item`，不影响系统文件拖入上传
- 回收站：顶栏「回收站」入口（个人盘 rootId 为 `private`、公开文档用分类 id、团队/部门进入具体根或按入口列表多根 Tab），支持分页/排序、到期提示、多选恢复与永久删除（应用内二次确认）、权限判断；接口走 `panServerUri /pan/v2/trash/*`（静态证据，rootId 与字段待生产联调）
- 上传：选择/拖拽/上传目录（递归扫描并保留相对路径，逐级创建子目录后复用上传队列）；浮动窗口显示进度；支持取消排队中/进行中的上传（前端 `AbortSignal` + Rust 取消标记并清理 spool）。File 分片上传用 `UploadPauseGate` 在写下一分片/commit 前等待；路径直传（Rust 流式）也支持真正暂停/继续：`store_upload.rs` 的 multipart 改为 `futures_util::stream::unfold` 自定义异步流，每 512KB 异步读文件，暂停时在块间轮询等待、不关闭连接不丢进度，取消立即中断，并保留 `Content-Length` 与进度回调；`store_upload_commit` 的流式上传同样可暂停/限速。新增并注册 `store_upload_pause`、`store_upload_resume`、`store_upload_set_rate_limit`（0=不限），`UploadControl` 统一管理 cancel/paused/rate_limit 并支持命令先于上传到达的预登记。重名冲突策略：`disk-upload.ts` 导出 `checkUploadConflict`（优先 `POST {panServerUri}/v1/files/upload/valid` JSON `{dirId,name,size}`，业务码 430031 判同名，其他失败回退 `listDir` 同名比较），支持 `duplicatePolicy: 'ask'|'overwrite'|'skip'|'rename'` 与 `onConflict` 回调、`UploadSkippedError`；目录上传 `createUploadDirectoryResolver` 按策略处理顶层/子目录同名（overwrite 合并已有目录不递归删除、skip 跳过、rename 生成 `目录 (1)`）；覆盖流程为「临时名上传→删除旧文件（进入回收站）→重命名回原名」，失败清理临时文件。store 增加 `duplicatePolicy`（localStorage `yx.upload.duplicatePolicy`，默认 `ask`）、任务状态 `conflict`/`skipped`、`resolveConflict`，`UploadProgress.vue`/`DiskTransferCenter.vue` 显示冲突面板（覆盖/跳过/自动重命名）与重名处理下拉。队列级「全部暂停/全部继续」；并发数 1–4 可设并持久化 `yx.upload.concurrency`；失败/已取消/跳过/完成任务保留并可重试/清除，历史记录按账号 localStorage 持久化（路径任务可重建重试，File 任务提示重新选择），账号切换/登出立即中止并隔离旧账号任务
- 下载与打包：单文件下载（`/openapi/stream/download`，302 到 S3 签名地址）；目录下载递归列出目录树后逐文件保存到「下载目录/YX/<目录名>/…」，带进度/取消/失败计数，完成后可打开落地文件夹，chunk 写入按 `yx.transfer.downloadRateKbps` 节流（等待可取消）；多选/批量打包下载（`GET /v1/sign/download/zip` 预检查 + 最终 `?resourceIds=...&accessToken=` 地址，`services/disk-misc.ts`）
- 预览与视频：普通目录、搜索结果与共享文件统一按权限（`permissions.previewable !== false`）和扩展名显示「预览」入口（覆盖文档/PDF/文本/图片，统一走 `services/disk-preview.ts`）；在线编辑与历史版本入口并存；非文档类后端可能返回 430601，由错误条提示；视频行支持「视频预览」（`getVideoStatus` → `POST {panConvertUri}/v1/videos/status`，`resolveVideoPreview`，`DiskVideoPreviewDialog.vue` 通过 plugin-http 带鉴权头拉流生成 Blob URL 在 `<video>` 播放，含加载进度/取消/重试/大文件内存提示；配置 `panConvertUri` 可用时显示）
- 本地打开 / 本地编辑：行内「本地打开」（`openFileLocally`：候选地址 → `attachment_download_*` 保存到下载目录/YX/本地打开 → `attachment_download_open` 打开系统默认应用，共享带分享头/401 刷新/账号隔离/脱敏）。「本地编辑」（D6）支持保存后自动回传：Rust 新增 `local_file_stat(path) -> Option<{size, mtime}>`（Unix 毫秒；缺失返回 None，空路径/符号链接报错）；`services/disk-replace.ts` `replaceRemoteFileFromLocal` 按「临时名上传（`uploadLocalFileToDir`）→ `listDir` 重试查找新文件 id → `deleteFiles([oldId])` → `renameItem` 回原名」安全替换，支持账号/abort 校验、错误脱敏、失败清理临时文件，返回 `{id,name,trashedOldId?}`；`services/disk-local-edit.ts` 提供 `startLocalEditWatch`/`stopLocalEditWatch`/`stopAllLocalEditWatches`/`listLocalEditWatches`，轮询 `local_file_stat`（默认约 1s）、基线对比、约 800ms debounce 稳定判定、单上传串行、上传期间再变 dirty 继续回传、失败 3 秒冷却重试、账号切换/登出/卸载停止，回调 onSaved/onError/onStatus。`disk-advanced.ts` `openFileForLocalEdit` 下载并打开后，普通盘文件带 `dirId` 且非共享则启动监听并返回 `canUploadBack:true` + `watchId`，缺少目录或共享上下文返回 `canUploadBack:false` + 原因。`DiskView.vue` 传入 `dirId/updatedAt`、维护监听 map、提示「保存后自动回传，旧云端文件进入回收站」，行内提供「停止本地编辑」，回调后刷新列表并在删除/账号切换/卸载时清理。**限制**：替换语义为旧云端文件进回收站 + 新文件 id，不保留原文件 id/历史版本；轮询监听非内核 fs watch；上传后列表可见延迟/删除重命名非原子，待生产账号联调
- 历史版本：文件行内「历史版本」按 `panServerUri /v1/files/{fileId}/versions` 分页列出（版本号、操作、操作人、时间、大小、备注，首行为当前版本），支持历史版本预览、下载、还原（二次确认覆盖当前版本）、删除单个版本（二次确认，当前版本不可删）、编辑版本备注，以及显示/修改保留版本数（需相应权限；扩展接口来自静态证据，待联调）
- 在线编辑：优先 `panDocUri /v1/doc/open`（Office 与 PDF 均支持，仅旧 openapi 的历史文件退回 `driveWpsUri /v1/api/file/wps3rd`）
- 新建空白文档：顶栏「新建文档」（`services/disk-misc.ts` + `DiskBlankDocDialog.vue`，`POST /v1/files/create/blank` JSON `{name,dirId}`，扩展名 `.doc/.xls/.ppt`）
- 文件/目录属性与快捷链接：行内/共享行属性入口（`disk-misc.ts` `fileInfo`/`folderInfo`/`dirStatistics` + `DiskPropertiesDialog.vue`，`/v1/files/{id}/info`、`/v1/directories/{id}/info|statistics`）；行内「复制链接」写剪贴板（`shortcutLink` + `shortcutResourceId`，`F`/`D` 前缀，`GET /v1/share/{resourceId}/shortcut`）
- 最近使用 / 收藏 / 配额：顶栏入口，分别由 `services/disk-space.ts` 与 `DiskRecentDialog.vue`（`panLogsServerUri /v1/recentuse`、删除 `recentUseIdList`、清空 GET `/v1/recentuse/remove`，排序/分页/打开/定位/删除/清空）、`DiskCollectDialog.vue`（`/v1/collections/add|cancel|batch_cancel|list`、`/v1/collection_groups/list|create|delete|rename`，行内/批量收藏、分组切换/管理/取消）、`DiskQuotaDialog.vue`（`/v1/quota/{rootId}/query|calibration`、`/v1/quota/dilatation/apply`、`/v1/quota/apply/list`，展示/校准/扩容申请/申请记录；按当前盘推导 rootId：个人用户 id、团队/部门具体根、公开 classId，入口列表多根时禁用并提示）
- 授权管理：普通盘行内入口（`services/disk-permissions.ts` + `DiskPermissionDialog.vue`，`/v1/permissions/resource?resourceId=&resourceType=`、`/definitions?scope=1`、`/roles?scope=1`、`/grant`、`/revoke`；当前授权/拥有者/继承权限展示、用户/团队/部门搜索、角色/自定义权限授权、撤销二次确认）
- 同步到本地（双向模式 / 单向下行）：目录行「同步到本地/已同步」与顶栏「本地同步」入口（`DiskSyncDialog.vue`，`App.vue` 全局挂载并初始化调度器）。Rust `disk_sync.rs` 维护独立 `disk_sync.db`（`sync_tasks`/`sync_entries`/`sync_runs`，v2 迁移新增 `ignore_patterns`/`max_file_size_mb`），负责任务管理、差异计划、结构动作（建目录/重命名/删除）、原始字节分片写盘（`disk_sync_file_chunk` 走 `Request`/`InvokeBody::Raw`）、原子 commit 与跨卷回退、冲突备份、路径安全（拒绝 `..`/绝对路径/符号链接穿越）、打开本地文件夹，启动时清理残留 `.yx-sync-part`。第三轮起 `mode` 支持 `download_only`（旧行为不变）与 `bidirectional`；`conflict_policy` 支持 `backup_and_overwrite`（云端覆盖本地，先备份本地）、`skip`、`local_overwrite_cloud`（本地覆盖云端，旧云端文件由前端删除进回收站）；`SyncTaskPatch` 与 `disk_sync_add_task` 支持 `mode`（缺省/null 为 `download_only`）；`SyncAction` 新增 `upload_new_file`、`upload_replace_file`、`delete_remote`、`delete_remote_dir`、`create_remote_dir`（JSON camelCase `relPath/remoteId/size/localMtime`），`SyncPlan` 新增 `uploadCount`/`remoteDeleteCount`，动作顺序为本地结构→`create_remote_dir`（父先子后）→上传新增/替换→远端删除→下载；新增 `disk_sync_reconcile_entries(taskId, accountId, remoteItems) -> {taskId,entryCount,removedCount}` 对账 entries（清理旧 remote id、更新本地 mtime/size/synced_updated_at、保留 skipped 条目、不改本地文件）。双向计划覆盖本地新增文件/空目录、本地修改上传替换、双侧修改三策略、本地删除传播远端、本地删除+远端变化冲突、同名新文件冲突、过滤/大小上限（本地被过滤不上传不删除不冲突）、权限 skipped 保留、远端删除后本地修改三策略。前端 `services/disk-sync-upload.ts` `executeSyncUploadAction` 执行 `create_remote_dir`（`createDirectoryResolver`）、`upload_new_file`（本地路径拼接/父目录解析/`uploadLocalFileToDir`；0 字节文件明确报错暂不支持）、`upload_replace_file`（临时名上传→查找新 id→删旧→重命名，失败清理）、`delete_remote`（`deleteFiles`）、`delete_remote_dir`（`deleteItem`），全程账号/取消校验与脱敏；`services/disk-sync.ts` 保留完整 plan、下载限速读取 `yx.transfer.downloadRateKbps`（同步下载与传输设置统一按 KB/s 折算，1 KB/s=1024 B/s，0 不限，分段节流且检查取消/账号），新增 `reconcileSyncEntries` 等封装；`stores/diskSync.ts` 进度增加 uploaded/uploadCount/remoteDeleted/remoteDeleteCount，phase 增 uploading/reconciling，执行顺序 structural→下载→上传/远端删除→有写动作时重新拉远端树并 reconcile→摘要（`download_only` 无新动作不额外 reconcile）；`DiskSyncDialog.vue` 新建默认「双向同步」可选「单向下载」，三种冲突策略（单向下载隐藏本地覆盖云端），任务卡片模式标签、设置展开可编辑模式/冲突策略、进度展示上传/云端删除数量。支持首次/手动/自动同步（默认每 15 分钟，可选 5/15/30/60 分钟或关闭）、暂停/继续、取消同步（可选同时删除本地）、失败重试、权限受限条目保留本地不误删、账号切换中止与隔离、同步摘要；高级选项支持忽略规则（默认 `.DS_Store;.saving;.partial;.download;.tmp;~$`，后缀/前缀/通配符过滤）与单文件大小上限（超限跳过、不误删本地、不产生下载动作，计划返回 `filteredCount/filtered` 摘要），创建/任务「过滤设置」可编辑。**限制/说明**：这是 Tauri 客户端等价双向同步方案，不移植原版 `ftp-fs`/`pan-sync`/FUSE 虚拟盘；调度仍为手动/定时而非 `pan-sync` WebSocket 实时；应用进程存活时运行，退出后不后台；本地覆盖云端同样通过「临时名上传→删除旧云端文件（进回收站）→重命名」实现，新文件 id 变化、不保留历史版本；0 字节文件暂不支持上传；增量基于 `size + updatedAt`（未做 sha256）；跨卷与真实生产账号待验证
- 传输中心 / 限速与并发（F3）：新增 `services/transferSettings.ts` 统一读写 localStorage `yx.transfer.uploadRateKbps` / `yx.transfer.downloadRateKbps`（0/空/非法=0 不限）与并发（复用 `yx.upload.concurrency`，1–4 默认 2），变更派发事件供运行中刷新；目录下载（`disk-download.ts`）按下载限速对 chunk 写入节流，同步下载（`disk-sync.ts`）按 `yx.transfer.downloadRateKbps` 分块节流（可取消、动态生效）。新增 `stores/transferCenter.ts` 与 `components/DiskTransferCenter.vue`，`App.vue` 全局挂载 `<DiskTransferCenter />`，`UploadProgress.vue` 提供始终可见的紧凑「传输中心」浮动按钮；面板统一展示上传队列（任务/历史/进度/暂停/继续/取消/重试/移除/清除及重名冲突处理）、同步任务（打开同步管理/立即同步/暂停/继续/重试/打开本地/移除）、目录下载（进度/取消/打开文件夹/关闭）及设置区（上传并发 1–4、上传/下载限速 KB/s、重名处理下拉），空态完整、无原生 `confirm`。**限制**：目录下载仍为单任务串行，无多下载任务并发队列；单文件「直接打开/另存」链路不在 `disk-download.ts` 节流范围内（目录下载与同步下载已限速）；未做独立 UI 自动化或真机联调
- 共享协作：左侧「共享给我」按 `panServerUri /v1/share/2/list` 列出别人分享的文件/目录，支持进入目录浏览、下载、预览、转存、删除共享；「我的共享」按 `/v1/share/1/list` 列出我发出的分享，支持复制链接、编辑有效期/权限/提取码、取消共享、清理失效、发邮件（`openShareLinkCompose` 用现有写信窗口 `openComposeWindow`+`loadAccount`+签名，HTML 含链接/提取码，不调用旧 `/openapi/file/share/sendMail`）；发起分享：文件/目录行内「分享」，可创建外链（可选 4-8 位提取码）或内部共享（搜索用户/团队/部门），权限含预览/下载/编辑/上传及次数上限，有效期支持 7 天/30 天/永久/指定日期
- 分享增强：转存目标选择/部分转存（`DiskTransferDialog.vue` + `disk-share-extra.ts`/`disk-pan.ts` `listShareResources`/`transferShare(..., resources, whole)`，目标目录树懒加载、整体/勾选部分资源、转存进度；共享列表/共享目录入口替换旧固定转存）；批量分享（`DiskBatchShareDialog.vue` + `createShareBatch`，`/v1/share/batch/create`，不支持时降级单条 `createShare`，结果链接/提取码可复制）；分享内子项完整管理（`DiskShareItemsDialog.vue` + `disk-share-extra.ts`：`listMyShareChildren` 根 `/v1/share/resources`，way=1 优先普通 `listDir`，遇 404/空结果带分享头用 `listSharedDir` 重试；way=2 带分享头。目录行支持下载（`downloadDiskTree` 递归下载，带进度/取消/失败数/打开文件夹/关闭）、进入、移动、重命名；文件行（含文件分享根）支持下载 `sharedDownloadUrl`、预览 `sharedPreviewUrl`（权限 previewable）、在线编辑 `shareItemEditUrl`（`{panDocUri}/v1/doc/open?fileId=&behavior=1` + 分享头，401 刷新，权限 onlineEditable）、移动、重命名；新增 `renameShareItem`/`moveShareItem`（`/v1/files|directories/rename|move` + `xShareId`/`x-share-id`）、`DiskShareMoveDialog.vue`（懒加载目录树、禁止移动到自身/子目录、当前目录标记、失败重试、操作禁用）；应用内重命名小弹窗，失效分享禁用操作，保留 `changed` 事件 `'refresh'|'copy-link'|'open-page'` 兼容，无原生 confirm）；外链分享页/保存（`DiskSharePageDialog.vue` + `openSharePage`，GET `/v1/sharePage/{id}/open` query password，`saveShareResource` `/v1/share/save`，`buildSharePageUrl`；支持输入提取码打开、勾选资源保存到个人盘/指定根）
- 空间菜单与盘入口：启动 best-effort 读取 `getSpaceMenu`/`getSpaceInfo`（`/v1/space/menu`、`/v1/space/{spaceId}/info`）按菜单重排/重命名/隐藏盘（失败静默保持原样）；团队盘入口按 `taskUri /v1/group/formal/page` 列出全部正式团队群（分页拉全），进入后按 groupId 浏览；部门盘按 `panServerUri /v1/principals/departments` 列出可见部门链；公开文档按 `/openapi/public/list_class` 列出文档库分类；个人/团队/部门/公开四类盘目录 id：`CurrentUserId` / groupId / orgId / classId
- 知识化 / 隔离区 / 团队管理：知识化（`vectorizeFiles`，`POST {ragExtendUri}/pan/vectorized/vectorized`，body `{traverseSubfolder:true,itemList:[{id,type}],ownerId,type:1}`，配置可用时行内/批量入口）；隔离区（`listIsolateItems`/`deleteIsolateItem`/`recallDeleteIsolateItem`，`panSecurityUri /v1/isolate/list|file/delete|file/recalldelete`，`DiskIsolationDialog.vue` 敏感词/病毒 Tab、分页、删除/撤回二次确认，配置可用时顶栏入口）；团队管理（`services/disk-team.ts` + `DiskTeamManageDialog.vue`，UAM `/v3/groups/formal/page`、`/v2/groups/{id}/details|update|members|members/delete|admin/set|admin/cancel|transfer|dismiss`、`/v1/groups/{id}/users`、`/v1/ms_template/global/details`、`/v3/groups/create`、`/v3/groups/{id}/update` sceneType 2/1 Pin/取消 Pin；顶栏「团队管理」+ 团队入口行「管理」，覆盖列表/新建/详情/重命名/成员添加移除/管理员/转让/解散/Pin）
- 配置：`ServerPaths` 新增可选 `ragExtendUri`、`panConvertUri`（未改运行时默认）；`ragExtendUri`/`panConvertUri` 未配置时对应入口隐藏，`ragExtendUri` 主机可能不在 capabilities http 白名单（未改权限）

### 会议（腾讯会议）
- 直接链接官方 `TMSDK.framework`（C++ 接口），没有 Electron/Node 中间层；`src-tauri/wemeet/` 是唯一的原生桥
- 入口在左侧导航「会议」：打开会前界面（设置／预约／历史都在这里）、快速会议、按会议号加入
- 加入会议支持直接粘贴日程/邀请文本：前端 `services/wemeet-code.ts` 从「#腾讯会议：123-456-789」「会议号：…」、分组数字、多行邀请或会议链接中提取纯数字会议号（8–15 位），Rust `wemeet_join` 与 C++ shim `yx_wemeet_join` 再各校验一次，绝不把带中文/换行/前缀的原始文本传给 TMSDK，避免原生层解析异常闪退
- 账号配置走配置中心 `rtcUri` 的 `v1/tencent/meeting/config`（`sdkKey/sdkToken/ssoUrlPrefix/idToken`），登录态与 YX 登录绑定
- 首次操作才初始化（约 3–10 秒）；退出登录或退出应用时释放 SDK，避免 `TMSDKHelper` 残留
- 缓存按账号隔离：`{app_cache_dir}/{Uid}/wemeet_cache`（与官方一致）；退出登录会删掉当前账号的缓存
- `OnSDKTokenExpired` 时自动重新拉配置并 `RefreshSDKToken`
- 响铃邀请默认开启：SDK 自绘接听窗口，会议页「连接状态」可关闭；邀请始终以 IM 消息为主通道
- 会议 UI 全部是腾讯原生窗口，不受 YX 主题影响；入会默认关麦克风、关摄像头（与官方一致）
- macOS 权限：`Entitlements.plist` 必须包含 `com.apple.security.device.audio-input` / `camera` 以及 `allow-jit` / `allow-unsigned-executable-memory` / `allow-dyld-environment-variables`（与官方客户端对齐），否则 hardened runtime 下 TCC 会直接拒绝麦克风/摄像头、连授权弹窗都不弹；屏幕录制/麦克风/摄像头授权绑定 ad-hoc 签名，重装或重签 app 后需要在「系统设置 → 隐私与安全性」重新打开
- TMSDK 3.21.303 在非 Electron 宿主里打开会前界面时，会用隐藏 `WKWebView` 预加载 `meeting.tencent.com/v2/service-worker/webview-startup`，但导航会被其 delegate 判成 Ignore 并死循环重试（主线程 100%+、内存暴涨直到被系统杀掉）。`native/wemeet_mac.m` 在运行时把 `WebPreloadServiceWrapper startOrStopServiceWorker:` 替换为空实现来关闭这项预热，不改 TMSDK 二进制；音视频/共享屏幕不依赖它
- TMSDK 内置 Qt 5.15 的 `QNSView` 没有实现 `paste:/copy:/cut:/selectAll:/undo:/redo:`，而 Tauri 默认 macOS 菜单的「编辑」快捷键会把 `Cmd+V` 等以这些 selector 派发给第一响应者；在 TMSDK 原生窗口里粘贴会抛 `NSInvalidArgumentException`（`-[QNSView paste:]: unrecognized selector`），异常穿过 Tao 的 `TaoApp sendEvent:` 触发 Rust abort。`native/wemeet_mac.m` 在 TMSDK 的 Qt 视图类加载后动态补上这些方法，转换为对应 Cmd 按键事件交给 `QNSView keyDown:` 处理，让 Qt 自己完成粘贴/复制/撤销；不改 TMSDK 二进制，也不影响 YX 主 WebView 的编辑快捷键
- IM 联动：邀请消息（`msg_type 15`，以及官方「分享到聊天」的 `99/type 3`）在会话里显示为会议卡片，点「加入会议」直接入会；收到实时邀请还会弹一次全局「加入会议」窗口（离线补发的旧邀请、会议中都不弹）；卡片指令 `[JoinWeMeet]`、`[StartWeMeet]`、`[OpenApp appCode=linkMeeting]` 都走会议模块
- 聊天顶部「视频会议」：单聊直接邀请对方，群/部门会话先选人；先开快速会议，拿到 `OnJoinMeeting` 回调里的会议号后再逐个发邀请（15 触发弹窗 + 99 卡片留记录，与官方 `joinWeMeetCallback` 一致），会议页也能「邀请同事」；收到官方邀请时会把配套的 99 卡片去重，只显示一张会议卡片
- 会议中关闭 YX 主窗口只会隐藏窗口，会议继续；从托盘恢复后可点「回到会议」把会中窗口置前

## 目录结构

```
YX/
├── src/
│   ├── components/
│   │   ├── MessageContent.vue   # 文本/图片/文件/合并转发渲染
│   │   ├── MessageImage.vue     # 图片 blob 加载与大图
│   │   ├── HistoryModal.vue     # 历史消息
│   │   ├── ChatDrawer.vue       # 团队任务 / 文档抽屉
│   │   ├── UploadProgress.vue   # 上传进度浮窗
│   │   ├── MeetingInvitePrompt.vue # 会议邀请弹窗
│   │   ├── ShareDialog.vue      # 网盘共享（外链/内部/权限/有效期）
│   │   └── TaskNode.vue         # 任务树节点
│   ├── services/
│   │   ├── im/
│   │   │   ├── cmd.ts           # IM 命令码表
│   │   │   ├── types.ts         # 消息类型/会话类型
│   │   │   ├── protocol.ts      # 帧编解码 + 内容编解码
│   │   │   ├── content.ts       # 消息归一/HTML 净化
│   │   │   ├── media.ts         # 附件上传/图片获取
│   │   │   ├── prefs.ts         # 免打扰/折叠/置顶/团队群
│   │   │   ├── session-api.ts   # 会话列表/历史
│   │   │   ├── wemeet-invite.ts # 腾讯会议邀请消息解析/构造
│   │   │   └── im-client.ts     # WebSocket 客户端
│   │   ├── auth.ts              # OAuth2 + RSA + 配置中心
│   │   ├── http.ts              # 统一 HTTP + 401 续期
│   │   ├── config.ts            # 服务端点配置
│   │   ├── credentials.ts       # 记住密码
│   │   ├── mail.ts              # 邮件命令封装（IMAP/SMTP/缓存/草稿）
│   │   ├── mailHtml.ts          # 写信 HTML：文本互转 + 引用邮件净化
│   │   ├── mailAddressBook.ts   # 邮件头地址解析 + 本地通讯录姓名缓存
│   │   ├── app-client.ts        # 我的应用（es/authorized 目录与回退）
│   │   ├── app-desk.ts          # 应用桌面（v2/desk）+ 应用打开/单点登录桥
│   │   ├── task-client.ts       # 团队任务
│   │   ├── pan-client.ts        # 团队文档
│   │   ├── zt.ts                # 零信任 SDK 调用（状态/登录/注销）
│   │   ├── disk-pan.ts          # 网盘文档接口（/pan/v1）
│   │   ├── disk-upload.ts       # 网盘/团队文档上传（store → 文档服务）
│   │   └── disk-client.ts       # 网盘 REST 客户端（/openapi 元数据）
│   ├── stores/
│   │   ├── auth.ts              # 登录态
│   │   ├── im.ts                # 会话/消息/未读/上传
│   │   ├── badges.ts            # 托盘/Dock 未读合计（IM + 邮件）
│   │   ├── mailUnread.ts        # 邮件未读统计与后台 INBOX 同步
│   │   ├── uploads.ts           # 上传队列/进度/重试
│   │   ├── orgDirectory.ts      # 云越通讯录组织树（UAM organizations）
│   │   ├── wemeet.ts            # 会议状态机/邀请/生命周期
│   │   └── disk.ts              # 文件列表
│   ├── views/
│   │   ├── LoginView.vue        # 登录页
│   │   ├── ChatView.vue         # 聊天页
│   │   ├── ContactsView.vue     # 通讯录
│   │   ├── DiskView.vue         # 网盘页
│   │   ├── AppsView.vue         # 我的应用
│   │   ├── WemeetView.vue       # 会议（会前/快速会议/入会/邀请）
│   │   ├── MailView.vue         # 邮件（列表/正文/附件/草稿/写信/归档）
│   │   ├── ComposeView.vue      # 独立写信窗口（写信/回复/转发/编辑草稿）
│   │   ├── ImagePreviewView.vue # 独立图片预览窗口（窗口自己按元数据取图）
│   │   └── ZtView.vue           # 零信任（登录/状态）
│   ├── assets/styles.css
│   ├── App.vue
│   └── main.ts
└── src-tauri/
    ├── src/zt_sdk.rs            # 零信任：驱动官方客户端 SDK 的 JSON-RPC
    ├── src/mail.rs              # 邮件：IMAP/SMTP/解析（附件、引用、线程头、文件夹、归档）
    ├── src/mail_store.rs        # 邮件本地库 mail.db（列表/正文/草稿/同步游标/规则/归档）
    ├── src/mail_rules.rs        # 邮件到达规则：纯匹配逻辑（字段/操作/动作，可单测）
    ├── src/wemeet.rs            # 腾讯会议：Tauri 命令 + 主线程投递 + 事件
    ├── wemeet/                  # 腾讯会议 C++ 桥（框架缺失时走 stub）
    ├── src/store_upload.rs      # 附件上传：Rust 流式读临时文件发 multipart（大文件不占 WebView 内存）
    ├── src/app_window.rs        # 应用窗口：写会话 Cookie 后加载应用（免二次登录）
    ├── src/compose_window.rs    # 独立写信窗口：建窗 + 按窗口标签暂存预填内容
    ├── src/preview_window.rs    # 独立图片预览窗口：建窗/复用 + 暂存图片元数据
    ├── tauri.conf.json          # CSP 允许 blob/ws/wss/http/https
    └── capabilities/default.json  # http 域名白名单 *.bingolink.biz *.yuexiu.com
```

## 开发

```bash
pnpm install
pnpm tauri dev    # 启动开发（首次编译 Rust 较慢）
pnpm tauri build  # 打包
```

## 在线更新

- 客户端：`tauri-plugin-updater`，更新源为 GitHub Release 上的 `latest.json`（`releases/latest/download/latest.json`）。
- 入口：左侧导航「更多 → 检查更新」打开窗口时会立即检查。启动时默认自动检查一次，之后默认每 1 小时检查一次；间隔在更新窗口里按小时填写，支持小数（0.25 = 15 分钟、0.5 = 半小时），范围 0.1–24。发现新版本默认弹窗确认，也可选择后台静默下载安装或仅红点提醒；同一版本只会自动弹一次窗。关闭更新窗口后，待安装版本的红点会保留。
- 签名：更新包用 ed25519 私钥签名，公钥内嵌在 `tauri.conf.json`；私钥只放 GitHub Secret `TAURI_SIGNING_PRIVATE_KEY`，CI 打包时注入。本地 `pnpm tauri build` 不产出更新包，也不依赖私钥。
- 更新包本身不含会议组件（TMSDK）：更新会整包替换 `YX.app`，已装组件按既有逻辑从本地缓存离线回装。
- 发版：CI 先建草稿 Release 传包，`manifest` job 挂完 `latest.json` 才把 Release 转正，所以 `releases/latest` 只会指向「清单已就绪」的版本；打包失败时停在草稿，客户端继续看到上一版。
- 报错文案：插件的英文原文（如 `Could not fetch a valid release JSON from the remote`）只进控制台，界面显示「暂时无法获取更新信息，请稍后重试」这类可行动提示。
- 机制与风险见 `../doc/在线更新机制与实现设计.md`。

## 协议要点

帧格式（8 字节头 + payload）：
```
[header:1][command:1][number:1][operation:1][length:4 BE][payload: UTF-8 JSON]
```
- `operation=0` 表示无负载（心跳）
- `length` 为 payload 字节数，big-endian
- payload 是 JSON，其中 `content` 字段会被 `encryptContent`（取反 + Base64）编码

详见同目录的 `../doc/云上越秀_技术规格_深挖版.md`。

## 系统托盘与消息提醒

- 启动后显示系统托盘图标，macOS 菜单栏在图标旁显示未读消息总数；为零时隐藏数字。点击图标恢复并聚焦主窗口。
- macOS Dock 图标同步显示同一份未读总数角标；未读清零（阅读、退出登录、移除会话等）后自动消失。
- 该总数是 **IM + 邮件** 的合计：IM 只统计未免打扰、未折叠的会话，邮件统计各文件夹未读（打开邮件后回写 `\Seen` 并重算）；两边只上报自己的数，由 `stores/badges.ts` 合成，避免互相覆盖。
- 不在邮件页时，后台每 3 分钟同步一次 INBOX 并更新邮件未读；邮件页打开时由页面自己的 60 秒轮询接管，后台暂停，避免重复建 IMAP 连接。
- 当前会话仅在消息窗口位于前台时自动已读；关闭隐藏窗口或切换到其他窗口后，新消息仍累计未读，返回消息窗口时仅清除当前会话未读。
- 托盘与 Dock 的 IM 未读数仅统计同时未免打扰、未折叠的会话；阅读消息、修改会话设置或退出登录后自动更新。免打扰会话的 @ 消息也不计入 IM 的未读数。
- macOS 收到上述会话的他人实时未读消息时播放系统 Glass 提示音，当前打开的会话同样提醒；离线补发、历史加载、重复消息及本机发送的消息不响铃，连续消息最多每秒响一次。自聊（文件传输助手）里由其他设备发来的消息按“他人消息”处理，会响铃并累计未读。
- 当消息不在当前会话或窗口不在前台时，macOS 还会发送系统通知（标题为会话名，正文为发送人和消息预览）；免打扰、折叠和服务号不通知，@我 的消息即使免打扰也提醒。首次登录后申请一次通知权限，拒绝后不重复弹窗。受保护消息只显示“[受保护消息]”，通知内容不落盘。
- 点击通知会把主窗口带回前台，跳到对应会话并定位高亮那条消息，同时把这条通知从通知中心移除（不再需要单独点「显示」）；通知已被系统回收时只唤起窗口。同一会话 5 秒内只弹一条、全局 30 秒最多 10 条，避免消息轰炸时刷屏。
- 打包后的 `.app` 用原生 `NSUserNotificationCenter` 发通知（展示即返回，不占等待线程）；`pnpm tauri dev` 的裸二进制没有 bundle id，通知中心不投递，仍走插件。
- 数字展示、Dock 角标和原生提醒目前面向 macOS；Windows 托盘仅显示图标及未读数量悬浮提示，尚未实现声音提醒。声音受系统音量控制。

## 已知限制

- macOS 包只有 ad-hoc 签名（无 Developer ID、不公证）：首次打开需在 系统设置 → 隐私与安全性 里点「仍要打开」。v0.1.27 及更早的包没有整体签名，会提示「“YX.app”已损坏」，先执行 `xattr -cr /Applications/YX.app` 再打开
- 在线更新在 ad-hoc 签名下理论可用（updater 校验的是更新包自己的 ed25519 签名，不校验 Apple 代码签名），但「替换 → 重启 → 新包可启动」全链路仍需真实设备验证；首次发版前需先把 `TAURI_SIGNING_PRIVATE_KEY` 配成 GitHub Secret
- 网盘旧的 `/openapi/file/*` 写接口已被服务端以 `app.ex.666` 退役，目录与写操作统一走 `panServerUri /pan/v1`
- 上传走对象存储 `store/putFile` + `v2/{id}/share/document`（与聊天附件保存到云盘一致），写入文档服务；云盘列表以 pan `/v1/directories/{dirId}/items` 为准，不再合并旧 `/openapi/file/list`
- 回收站、重命名/移动/复制、预览入口、历史版本增强、上传取消/暂停/并发/历史/路径直传暂停/限速/重名策略、传输中心、排序/分页/高级搜索筛选、多选批量/打包下载、视图切换/前进后退/内部剪贴板与拖拽、最近使用/收藏/配额/授权管理、转存目标选择/批量分享/分享内子项完整管理（重命名/移动/下载/预览/在线编辑）/分享页保存、空白文档/属性/快捷链接、空间菜单/本地打开/本地编辑自动回传、知识化/隔离区/视频预览/邮件发送分享链接/团队管理与「同步到本地（双向/单向下行等价实现，含过滤与大小上限）」均已实现（见「云盘」章节）
- 云盘仍未完成/受限：
  - 旧 `/openapi` 写接口已退役（`app.ex.666`），锁定/解锁（C10）、标签（C12）、发送到聊天/同事（C15）、下载日志（D8）、公开文档管理员/拥有者管理（F7）无法复刻；原版新文档模块已移除或未提供等价入口，YX 不调用旧接口
  - 覆盖/替换语义（C9 重名覆盖、D6 本地编辑回传、F2 本地覆盖云端）统一走「临时名上传→删除旧文件（进入回收站）→重命名回原名」：新文件 id 会变化、旧文件进回收站、不保留原文件 id 与历史版本；`upload/valid` 430031 判定、重命名/删除后列表可见延迟待生产账号验证；同批目录冲突由首个任务询问，首个任务取消时其余等待任务可能报取消需重试
  - 本地编辑（D6）：监听为轮询 `local_file_stat`（默认约 1s + 800ms debounce）而非原生文件系统事件；替换非原子，上传后列表可见延迟，共享文件或缺少 `dirId` 时降级为手动上传；未真实账号联调
  - 分享内子项（E4）：重命名/移动带分享头、`listMyShareChildren` 的 way 选择（way=1 先普通 `listDir`，404/空结果再带分享头重试）、目录下载分享头、在线编辑依赖 `panDocUri` 且无 `identitySign`/`xShareSign`，移动带分享头原版未明示，均待生产账号联调
  - 同步到本地（F2）：Tauri 客户端等价双向同步方案，不移植原版 `ftp-fs`/`pan-sync`/FUSE 虚拟盘；调度仍为手动/定时（默认 15 分钟，可选 5/15/30/60 或关闭）而非 `pan-sync` WebSocket 实时；应用进程存活时运行，退出后不后台；本地覆盖云端同样走临时名替换（新 id、无历史版本）；0 字节文件暂不支持上传；增量基于 `size + updatedAt`（未做 sha256），跨卷与真实账号待验证
  - 传输队列/限速（F3）：目录下载仍为单任务串行，无多下载任务并发队列；单文件「直接打开/另存」链路不在 `disk-download.ts` 节流范围内（目录下载与同步下载已限速，统一按 1 KB/s=1024 B/s 折算）；未独立 UI 自动化/真机联调
  - 视频预览整段视频进内存生成 Blob，大文件有内存风险；`ragExtendUri`/`panConvertUri` 未配置时对应入口隐藏；`ragExtendUri` 主机可能不在 capabilities http 白名单（未改权限）
- 所有新 pan 接口（最近/收藏/配额/授权/属性/快捷链接/打包下载/分享页/保存/团队/隔离区/视频/知识化/本地打开等）、第三轮新接口（`upload/valid` 重名校验、分享内子项重命名/移动/在线编辑的分享头与 way 语义、本地编辑替换链路、双向同步上传/远端删除/对账）与同步下载链路（openapi stream + pan sign 回退）均只完成静态契约 + 构建/单测验证，尚未用真实生产账号联调；原版 `pan-index` 筛选字段、回收站 rootId、复制进度、历史版本扩展等也待联调；同步增量未做 sha256
- 群管理已实现（见上文「核心能力」）；已知边界：审批入群无 REST 列表接口（官方经 IM 系统消息卡片审批），群机器人的机器人/模板/工作区归档能力未做，公告附件（resources）未做
- 团队任务/文档依赖配置中心下发对应地址；部分账号可能没有权限
- 零信任需要本机已安装官方客户端（`/Applications/TrustAgentLauncher.app`），不需要它常驻；未登录时 SDK 报 `offline`
- 官方客户端升级会重写 launchd plist（恢复 `RunAtLoad`/`KeepAlive`），需要重新关闭才能保持按需启动
- 图片/附件下载走带 `access_token` 的 query，链接有时效性
- 设备序列号用随机 UUID 替代（原版用 serial-number 模块）
- 会议组件（TMSDK.framework，355 MB）不随安装包分发：安装包只有约 5 MB，首次进会议页点「从地址下载」或「选择本地组件包」安装，装完立即生效。
  覆盖安装新版本会换掉 app 包内的组件，但组件包会留档在本地缓存，下次启动自动回装（不走网络）；缓存可在会议页清理。
  本地打包组件包用 `scripts/pack-tmsdk.sh`，发到 GitHub Release 即可（默认地址在 `src-tauri/components.json`，运行时可改）。
  开发态把框架装进 `.app` 用 `scripts/install-wemeet.sh`（`scripts/sync-wemeet.sh` 仍用于把官方 DMG 里的框架拷到 `vendor/`）
- TMSDK 要求进程运行在 `.app` 内（依赖 `CFBundleIdentifier`），所以会议只能用 `pnpm tauri build --debug` 出的 `YX.app` 验证，`pnpm tauri dev` 下调用会被前置检查拦下
- 收到会议邀请时会弹全局「加入会议」窗口（离线补发的旧邀请不弹，会议中也不弹）；响铃邀请走 SDK 原生接听窗口（默认开，可在会议页关闭），官方客户端没有启用这套通道，因此只能按 IM 邀请联调
- 会中/会前「邀请」按钮仍是腾讯原生 UI；已评估接管方案（`EnableInviteCallback` 等），因增量收益有限且会丢掉复制链接/PSTN/Rooms 入口，暂不实施，见 `doc/腾讯会议邀请按钮接管方案.md`
- 会议只有 arm64；TMSDK 3.21.303 由腾讯提供，服务端升级后需同步换框架
- 邮件通讯录走 Coremail 的私有 `oab:*` 接口（无版本承诺），失败只降级不阻塞邮件；冷启动后需要重新打开一次会话窗口（Cookie 还在，点「登录」直接就是已登录态）；部门成员只能逐层展开，不支持一次列出全公司所有人


## 消息与文件转发

- 聊天顶部点击“多选转发”，或点击消息旁的“…”后选择“更多”，勾选多条文本、图片、文件、富文本或聊天记录；可混选、全选。工具条的“转发”可直接转发单条消息。
- “逐一转发”按原消息时间顺序保留内容和类型；“合并转发”按原版大小限制拆成一条或多条聊天记录，保留原发送人、时间、附件及引用快照；已有明细默认展开，缺少明细时展开后补载。接收人弹窗中也可切换转发方式，开始发送后锁定。接收人可从已有会话、已加载通讯录及全员目录搜索并多选，支持未聊过的个人；多次搜索的选择持续保留在“已选”区域，可单独移除。个人同时展示子公司（address）与组织（orgName），缺失信息会自动查询补齐，接口未提供时明确标注。
- 文件转发复用原附件地址，不重新上传。原附件失效或接收人没有访问权限时，转发不能恢复其可访问性。
- 逐一和合并转发均逐个接收人发送；中途失败时，弹窗保留剩余发送任务，可重试，已提交的任务不会重复发送。开始发送后锁定接收人选择。已提交发送只代表写入 WebSocket，最终投递仍依赖服务端回执。
- 当前范围是聊天内已有的消息与文件消息；不包含从云盘文件列表直接转发。更多历史消息可先通过“历史”加载，再回聊天区多选。
- 合并转发先按原版协议向 `{embHttpUri}/emb/upload/forwardMsgDetail` 提交表单 `forwardMsgDetail=JSON.stringify(msgs)`，再携带 `forwardMsgDetailId` 发送；传输时去掉内嵌明细，本机仍保留明细。按原版限制，每条合并内容不得超过 20000 个字符；发送前自动按原顺序分批，单条超限会提示切换逐一转发。相同批次向多个接收人发送时复用已上传明细 ID。服务端是否向接收端补齐明细仍需生产账号验证；只有详情 ID 且未下发明细的消息可通过已核实的历史接口重新获取；服务端历史仍未返回明细时明确提示，不猜测独立详情接口。

## 消息展示、引用与回应

- 每条普通消息的“…”提供复制、转发、引用、删除、收藏、更多；自己的消息提供撤回，群管理员另有管理撤回。删除仅在本机隐藏；撤回等待服务端确认后替换原文。
- 他人发来的用户消息在“…”里提供“联系人”，直接打开该发送人的联系人详情；会话列表的“…”也提供“查看联系人详情”（单聊／群聊／服务号）。群聊和部门群中他人消息左侧显示发送人头像，双击头像打开或新建与他的单聊。
- 引用使用独立引用栏，发送携带 `reply_msg_id`，不再把原文拼进输入框。群聊回复他人自动插入带用户 ID 的 @；引用草稿按会话保存，切换会话不会串用。接收端显示原消息摘要，点击查看讨论；原消息缺失时可向前补载历史。打开回复详情后自动扫描当前时间上界前的会话历史，补齐原文与关联回复；显示进度，可暂停并继续。服务端忽略 `skip`，所以用含上界的 `dateTime` 一页页往前翻并按 `msg_id` 去重；重复页会停止推进而不是报错，扫描未完成时不会冒充全量回复数。
- 别人 @ 自己或 @所有人的普通消息下方显示“收到／回复”。“收到”按官方 CTRL `1000/1001` 添加／取消表情回应，成功回执后显示表情与人员姓名；可以取消自己的回应，不可取消他人的回应。消息有突出边框和 @ 标识；会话有“有人@我”标识，侧栏“@”打开提醒中心，待处理状态独立于会话未读数。支持定位、上一条／下一条、去回复、手动处理及重新待处理；“收到”或结构化回复确认成功后自动处理，撤回不会被旧历史重新加回。
- 成功发送回执使用原版 `{success:true,content:消息ID,time}`，失败使用 `{success:false,msg_id,content,errorCode}`。普通消息等待确认 15 秒后复用原编号重试，含首次最多三次；断线挂起、重连离线同步后恢复，待确认状态可跨重启保存。明确拒绝不自动重发，迟到成功纠正超时失败且不会被旧失败反转。界面区分等待恢复、等待确认、重试中、已发送与发送失败；回应与撤回提交超时或拒绝会提示，不先伪造成功状态。
- 收藏通过用户中心 `/v1/favorites` 全量分页同步，完整成功后原子更新星标，部分失败不会误清未看到的收藏；窗口恢复焦点时重新同步。未知状态先同步再由用户选择收藏／取消。收藏弹窗支持搜索、分类、取消和定位原消息，同内容多次发送会列候选，不随意猜一条。历史版本本机收藏标记不自动上传，也不冒充服务端收藏。
- 消息和编辑器使用原版 133 个图片表情与别名；未知别名保留原文，旧有 Unicode 别名兼容保留。独立表情消息使用原版 v1 存储取图接口。
- 音频、语音、视频通过本机 Range 代理流式播放，支持拖动定位；外部 HTTP 仍由 `plugin-http.fetch` 的响应流读取，再以原始字节 IPC 回传，本机代理不向外部发 HTTP。附件支持分块下载、进度、取消、失败重试和打开成品，保存到系统“下载／YX”，同名不覆盖。WebView 不支持的编码可在本机已有 ffmpeg 时由用户选择转 AAC／H264 播放，否则明确提供系统播放器降级，不自动安装工具。图片查看器在独立窗口里打开（不遮挡主窗口，看大图时 IM 照常可用；重复点图复用同一个窗口），顶部工具栏与图片两侧悬浮按钮都可上一张／下一张，顶部还提供缩放、复位与旋转，也支持方向键、Esc，底色跟随系统深浅色，范围为当前已加载的非保护消息。
- 个人／群／服务号名片可打开对应详情页，服务号使用真实详情接口并以会话类型 5 发消息；分享与日程卡片显示标题、摘要及可用的 HTTP(S) 链接。完整日程管理不在本轮范围。
- 自适应／模板卡片（27、29、31）按需加载官方 SDK，支持标准文本、列、事实列表、图片、输入、模板数据展开、动态查询及 HTTP(S) 打开链接／提交；模板服务使用配置中心的 `cardUri`。网络图片转为 Blob，提交只在用户点击后执行，失败提示业务原因；刷新失败禁用旧动作。已接入核实的 `[]` 打开网页、授权应用、会话／名片、待办、请求、消息、收藏等指令及带明确 URL 的 Action.Link 兼容；执行仅由用户点击触发，保留原消息上下文。会议、动态、本机专有插件、缺少电脑端地址的目标及自定义皮肤仍有边界，会提示具体原因，不猜接口。
- 历史弹窗支持正文、发送人、附件名称及内嵌合并记录搜索，以及消息类型和 @我 筛选；搜索限当前已加载消息，可继续加载更早记录；回复补全后取得的历史也参与搜索。主聊天每次渲染最多 300 条，按消息 ID 锚定窗口；历史筛选结果分批显示，避免大群补全后一次渲染全部消息。阅读旧消息时，新消息不强制滚到底部，消息区右侧用上下双尖括号图标按钮回到最新消息或顶部（有新消息时角标提示条数）。
- 输入区的特殊消息按官方规则提供：群聊/部门可选「回执消息」「回执卡片」，单聊可选「无痕消息」。选中后输入框上方出现蓝色浮动条（`[回执消息]`／`[回执卡片]`／`[无痕消息]` + 取消按钮），发送一次后自动取消；三种模式互斥、仅支持文字，已有附件或拖入/粘贴附件时不能开启。回执消息按原版在正文前加 U+200C：接收端消息进入可视区就自动回 95（cmd=2）；回执卡片不带该标记，需要接收人点「确认已读并查看」，确认前不展示正文。收到的保护消息点开后发送原版 95 阅读确认，成功回执后才标已确认，未确认命令可靠重试并跨重启恢复；无痕消息在 30 秒到期、关闭阅读框或离开聊天页时本机销毁。历史与回复详情共用保护组件，保护图片不进入独立画廊。已读名单及时间来自本端收到的阅读确认；单聊、群聊和已核实部门范围捕获接收人快照，完整性不足时说明原因，当前参考名单不覆盖历史快照。尚未收到回执不等于尚未阅读；未使用未知的全量服务端回执接口。打开过的焚毁消息重启后不会复活正文。
- 群聊普通文字没有逐条阅读回执：官方客户端只对单聊消息、要求回执的消息和屏幕上自动下载的文件回传 95 确认，群聊文字发送后不会有人回执。因此群聊气泡只在真正收到确认（或消息要求回执）时显示「N 人已读」，不再固定显示「0 人已读」；群文件等实际收到确认的消息仍照常显示人数。
- Office/PDF 仍在系统浏览器打开服务端预览页；已按原版企业信息接口的 `indiviConfig` 应用 `ReplaceRequestUri`，页面地址与 `furl` 都按前缀映射（与原版 `openBrowserUrl → formatUrl` 一致），按账号与企业缓存；配置查询失败或超过 4 秒继续打开原预览地址。端到端互通、撤回时限／权限、阅读回执和收藏同步需在 `pnpm tauri dev` 使用生产账号验证。

离线回归脚本位于 `YX/scripts/check-*`，覆盖协议、状态、分页、收藏、卡片、转发及下载；运行真实实现并模拟账号、连接和服务响应，不访问生产服务。原生本机 Range／下载测试使用 `cargo test --lib`，生产零信任测试保持忽略；质量门禁仍为 `pnpm build`。本轮功能状态与统一 P0 验收步骤见 [消息 P1–P3 实现与统一验收](../doc/消息P1-P3实现与统一验收.md)。新增下载和媒体原生模块后需重启 Tauri 进程。

## 关闭窗口与退出应用

点击窗口关闭按钮会隐藏主窗口，应用继续在后台运行，保留消息连接、未读提醒和输入草稿。点击托盘图标或托盘菜单“显示主窗口”恢复窗口；macOS 也可点击 Dock 图标恢复。需要结束进程时，使用托盘菜单“退出应用”或 macOS 系统退出操作。开发模式同样适用，修改 Rust 代码后需重启应用生效。
