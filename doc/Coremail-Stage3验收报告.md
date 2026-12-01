# Coremail Stage 3（企业通讯录 W2）验收报告

- 验收日期：2026-11-30（代码与自动化部分）
- 分支：`feat/stage3-contacts`（worktree `../yue-stage3`，基点 `stage1-ready` = `b25bdbe`）
- 验收对象：`YX/` 企业通讯录（`oab:*` 私有 RPC）+ 写信收件人补全
- 账号：`peng.zhiqiang@yuexiu-finance.com`（唯一可用账号）
- 结论：**代码、单测、构建门禁全部通过**；真机会话链路在合并前未实测（当时唯一的会话来源
  Chrome 网页版已过期 `FA_INVALID_SESSION`），**2026-12-01 已人工登录内嵌窗口复验通过**——
  会话、组织树、搜索与写信联想均可用（用户确认，未附截图）。

本轮**没有**新增任何密码/凭据入口：登录用的仍是官方网页版，YX 不接触密码，也不保存 `sid`。

## 1. 交付内容

| 层 | 文件 | 说明 |
| --- | --- | --- |
| 协议 + 会话 | `src-tauri/src/oab.rs`（新增，约 900 行含测试） | Cookie 取会话、`oab:*` 四个接口、会话状态机、错误码映射 |
| 缓存库 | `src-tauri/src/contacts_store.rs`（新增） | 独立库 `contacts.db`，组织树 + 部门成员 + 同步时间，`user_version = 2`（v1 → v2 只加列/索引） |
| 注册 | `src-tauri/src/lib.rs` | `ContactsDb` / `OabState` 托管 + 9 个命令注册 |
| 前端协议 | `src/services/oab.ts`（新增） | 命令封装、`OabError`（带 `needsLogin`） |
| 前端状态 | `src/stores/contactsOab.ts`（新增） | 会话轮询、树/成员缓存、搜索、展开态持久化 |
| UI | `src/components/EnterpriseContacts.vue`、`OrgTreeNode.vue`（新增） | 通讯录页的「企业通讯录」分栏：会话横幅 + 组织树 + 全公司搜索 + 详情 |
| UI | `src/components/RecipientField.vue`（新增） | 写信收件人/抄送的多值输入 + 姓名联想 |
| 改造 | `src/views/ContactsView.vue` | 顶部加「我的联系人 / 企业通讯录」两个分栏 |
| 改造 | `src/views/MailView.vue` | 收件人/抄送换成 `RecipientField`；支持 `/mail?to=<邮箱>` 直达写信 |
| 探测 | `scripts/coremail-probe/oab_rpc_probe.py` | 新增 `--from-app`：读 YX 自己 WebView 的 Cookie 仓库 |

### 1.1 会话是怎么来的（关键设计）

网页版企业通讯录的端点不是 `/coremail/oab:xxx`（404），而是
`POST /coremail/s?func=oab:<method>&sid=<sid>`，并且**必须带完整 Web 会话 Cookie**
（`Coremail.sid` / `uid` / `JSESSIONID` / `tgw_l7_route` / `X-BackEndCookie` …）；
只带 `Coremail.sid` 会被判 `FA_SECURITY: Cookie not matched!`（实测，见
`doc/Coremail日程与通讯录接入实测.md` §5.2）。

因此实现路径是：

1. 用户点「登录」→ 打开一个**内嵌 WebView 窗口**（标签 `oab-session`）到
   `https://mail.yuexiu-finance.com/`，在里面像平时一样登录（可过二次验证）；
2. `WebviewWindow::cookies()`（wry 走 `WKHTTPCookieStore.getAllCookies`）把该域下的
   Cookie 整体读出来，筛出目标 host 的那一份，拼成 `Cookie` 头；
3. 之后所有 `oab:*` 请求都在 **Rust 侧**用 `reqwest` 直发：不经 WebView（前端拿不到
   Cookie，也避开 CSP/白名单），请求头与 Stage 0 探测脚本一致；
4. `sid`/Cookie 只活在内存（`OabState`），不落盘、不回传前端、不进日志；前端只拿到
   `session` 状态和账号邮箱（`uid` Cookie 解出来的）。

几个必须记住的取舍：

- **关窗 = 隐藏**：WebView 一旦 `destroy`，Cookie 就读不到了，所以 `CloseRequested`
  里 `prevent_close()` + `hide()`；真正的退出走「退出会话」（`oab_sign_out`）。
- **隐藏期间关掉后台节流**：`BackgroundThrottlingPolicy::Disabled`，让页面自己的保活
  心跳继续跑；能保活多久取决于服务端策略（未实测），所以「过期」被当成常态路径处理。
- **登录瞬间不误报过期**：窗口开着时探测失败（典型是用户刚提交登录、页面还在
  「登录页 → 邮箱首页」的重定向里，Cookie 没换全，服务端回 `FA_SECURITY`）一律报
  `pending` 而不是 `expired`，且 pending 的探测缓存只有 3 秒（正常是 30 秒），避免用户
  刚登进去就看到「会话已过期」。
- **窗口没有 IPC 权限**：`capabilities/default.json` 只授权 `main`，远程页面调不到任何命令。
- **HTTP 白名单不用加域名**：请求在 Rust 侧发，`capabilities` 的 http 白名单只影响前端插件。

## 2. 门槛 → 实现 → 证据

规划 §7「W2 通讯录」的验收条目逐条对账：

| 门槛 | 实现 | 证据 |
| --- | --- | --- |
| `sid` 获取与续期：内嵌 WebView 登录一次 | `oab_open_window` / `oab_status` / `oab_sign_out`；Cookie 每次现读，天然跟随重新登录 | 单测 `jar_takes_only_the_target_host_and_extracts_account`、`jar_accepts_parent_domain_cookies`；真机待 §6 |
| 失败要有明确提示，不静默 | 状态机 `closed/pending/ready/expired/error` + 横幅文案 + `OabError{code,message}` | `EnterpriseContacts.vue` 四种横幅分支；单测覆盖错误码映射 |
| `oab:getDirectories` 组织树 + `oab:searchEx` 搜索 + 本地缓存 | `oab_sync_tree`（`depth:6`、`recursive`、`needChildCount`）、`oab_search`（多根目录合并去重）、`contacts_store.rs` | 单测 `flatten_tree_builds_dn_paths_like_the_probe`、`parse_envelope_reads_tree_payload`、`tree_round_trips_in_insert_order`、`replace_tree_drops_removed_nodes` |
| `oab:listEx` 按部门列成员 | `oab_members`（`start/limit`、`returnAttrs`） | 单测 `parse_list_ex_members`、`members_round_trip_and_keep_total`、`empty_department_is_cached_but_missing_is_none` |
| 写信收件人补全 | `oab_auto_match` + `RecipientField.vue`（键盘 ↑↓/Enter/Tab/Esc、退格删标签、粘贴拆分） | 单测 `parse_auto_match_objects_without_ids`；`pnpm build` 通过 |
| 组织树可展开 | `OrgTreeNode.vue` 递归 + 部门懒加载 + 展开态本地持久化 | `pnpm build`；真机待 §6 |
| 会话过期有明确提示 | `expired` 横幅 + 保留缓存只读 + 「重新登录」 | 单测 `session_codes_map_to_session_expired`、`parse_envelope_maps_security_rejection` |
| 私有接口漂移的降级 | 非 JSON 响应（登录页 HTML）报 `server` 并带状态码与片段；`session` 类错误统一引导重新登录；缓存不清空 | 单测 `parse_envelope_rejects_html_login_page` |
| 缓存按账号隔离 | 所有 SQL 带 `account_id`（优先 `uid` Cookie） | 单测 `accounts_are_isolated`、`clear_removes_tree_and_members_for_one_account` |
| 迁移只增不改 | `contacts.db` v1 建表；`migrate` 幂等 | 单测 `migrate_is_idempotent_and_survives_reopen` |

## 3. 自动化证据

```bash
cd YX && pnpm build                 # vue-tsc --noEmit + vite build，通过
cd YX/src-tauri && cargo test --lib # 70 passed, 6 ignored（其中新增 25 项）
cd YX/src-tauri && cargo check      # 无 error
```

新增单测分布：`oab` 17 项（Cookie/`uid` 转义 4、组织树压平 2、成员与搜索解析 3、错误码与
`total` 解析 3、响应体解析 4、TTL 约束 1）、`contacts_store` 8 项（组织树 2、成员 3、
账号隔离 2、清理与迁移 1）。

本轮还修了一个真问题：Chrome 会话过期后 `oab_rpc_probe.py` 只报 `FA_INVALID_SESSION`，
看不出是「会话过期」还是「协议不对」。现在同一脚本可以读 **YX 自己的** WebView Cookie
仓库（`~/Library/HTTPStorages/com.tom.YX.binarycookies`，WKWebView 不加密），
用 `--from-app` 复验的就是应用内登录得到的会话。

## 4. 与 Stage 0 实测的对齐（协议参数逐项核对）

| 接口 | Stage 0 实测参数 | 本实现参数 |
| --- | --- | --- |
| `oab:getDirectories` | `{recursive:true, attrIds:['email'], needChildCount:true, depth:6}` | 完全一致（`depth` 必须是 6：3 只有 746 个节点，6 才拿到 3865 个） |
| `oab:searchEx` | `{dn, recursive:true, conditions:[{field:'@general', operator:'contains', operand}], limit}` | 一致；额外按组织树**全部根目录**逐个查再按邮箱去重（三个根：越秀资本 / 集团通讯录 / 特殊账号） |
| `oab:listEx` | `{dn, returnAttrs:['@id','@type','email','true_name'], start, limit}` | 一致（`limit=200`） |
| `oab:autoMatch` | `{keyword, limit, returnLimit, attrId:[…]}` | 一致（注意这里是单数 `attrId`，与 `getDirectories` 的 `attrIds` 不同） |
| `@type` | `U` 内部用户、`X` 外部联系人；`G`/`O` 被拒 | 只把 `U`/`X` 当成员写库，界面给 `X` 标「外」 |
| 响应解析 | `code === 'S_OK'`；`searchEx` 回**邮箱字符串**，`listEx`/`autoMatch` 回**对象** | `parse_people` 两种形状都吃（各自有单测） |

## 5. 已知限制

1. **重启后要重开一次登录窗口**：Cookie 在 WebKit 仓库里是持久的，但 `oab_status`
   只有在会话窗口存在时才能读到它们，所以冷启动后状态是 `closed`；点「登录」会直接
   落到已登录的邮箱首页，`ready` 只需一两秒。没有做「无窗口读 Cookie」是因为 Tauri 的
   `cookies()` 挂在 webview 上，绕开它就得自己解析 WebKit 的 `binarycookies`（探测脚本
   里做了，但那是验收工具，不该进产品）。
2. **成员只列直属成员**：`listEx` 不递归，深部门要一层层展开；单页 200 人已改为按
   `start` 自动翻页，最多取 5000 人，超过才提示「用搜索查其他人」。
3. **全公司视图靠本地索引**：`getDirectories` 只给部门，成员必须按 `dn` 拉；现在用
   「同步」把 3881 个部门的直属成员全量镜像到 `contacts.db`（4 路并发约 2 分钟），之后
   搜索/补全都读本地。离线可用，但首次同步前本地是空的。
4. **私有接口无版本承诺**：整套能力只挂在通讯录页与写信补全，失败只降级不阻塞邮件；
   会话过期时本地数据继续可用，只影响「同步」。
5. **服务端搜索只做备用**：`searchEx` 每个根目录最多 30 条；本地库里一条都没命中时才
   回源，结果会标成「无部门」。

## 6. 真机验收（需要人在场，约 3 分钟）

> 注意：Vite 端口固定 1420（`strictPort`），且 W1 的 `feat/stage2-calendar` 正在另一个
> worktree 里跑 `pnpm tauri dev` 时，必须先停掉它再起本分支，否则 Vite 直接失败。

```bash
cd YX && pnpm tauri dev
```

1. 通讯录 → **企业通讯录** 分栏 → 点「登录」→ 在弹出的窗口里登录邮箱（该窗口可以关掉，
   它会隐藏而不是销毁）；横幅应变成「已连接 peng.zhiqiang@yuexiu-finance.com」。
2. 观察组织树：应出现 3 个根目录（越秀资本 / 集团通讯录 / 特殊账号），展开任意部门能
   看到直属成员姓名 + 邮箱；搜索「peng」能出结果；点成员 → 「写邮件」应跳到邮件页并
   填好收件人；写信框里输入 `peng` 应弹出联想。
3. 复验服务端（可选，证明是 YX 自己的会话在工作）：

```bash
python3 scripts/coremail-probe/oab_rpc_probe.py --from-app
# 期望：getDirectories 3 个根目录 / 3865 个节点；searchEx / autoMatch / listEx 全部 PASS
```

4. 过期路径：等会话自然过期（或退出会话后直接点搜索），横幅应变「网页会话已过期」，
   组织树仍可浏览，点「重新登录」恢复。

## 6.1 合并回 stage1 后补齐（2026-11-30）

- **部门成员翻页**：`oab_members` 原来只取 `listEx` 第一页（200 人），现在按 `start` 翻页、
  按邮箱去重，`total` 取服务端返回值；服务端忽略 `start` 时靠去重结果为空立即停止，
  上限 5000 人，避免异常 `total` 拖死请求。
- **日程参会人补全**：Stage 2 的新建/邀请表单已复用 `RecipientField`，与本线共用
  `oab:autoMatch`；没有新增会话或缓存入口。
- **`MailComposer.vue` 拆分**：合并时未做，2026-12-01 已作为 W3 起手提交完成（只搬写信区
  UI，草稿/发送逻辑仍留在 `MailView`）。`notify`/`search` 接口占位仍随 W4 统一设计，
  暂不引入空实现。

## 7. 偏差与后续

- **W0b 三项现状**（规划 §6.1 第 2/3/5 条）：
  - `/calendar` 路由与导航：已由 Stage 2 分支落地，合并后生效；
  - `MailComposer.vue` 拆分：2026-12-01 已在 W3 起手提交完成，行为不变（组件只负责渲染与
    回传编辑，草稿落盘与发送仍在 `MailView`）。
  - `notify`/`search` 接口空实现：暂不引入。通知与搜索的入口 UI 同时服务邮件/日程/通讯录，
    等 W4 统一设计后再定签名，避免先写空壳后返工。
- **写邮件入口**新增了 `/mail?to=<邮箱>` 约定（`MailView.onMounted` 读 query 后立即
  `router.replace` 清掉参数），后续「日程邀请参会人 → 写邮件」可以复用。
- **未做的降级**：「在网页版中搜索」的按钮没加，因为同一窗口已经在那儿了（横幅里
  「显示窗口」即是），再加一个跳外链反而更绕。

## 7.1 补丁：只能看目录、看不到人 → 本地全量镜像（2026-12-01）

验收后发现的三个问题（目录能展开但成员全空、邮件/日程选人依赖联网、页面每次进来都回源）
一起改掉了：

1. **根因：`listEx` 的 dn 形状**。我们一直把组织树的完整路径（`b/<dept>/<sub>`）当 `dn`
   发给 `oab:listEx`，而它只认**两段** `<根目录>/<部门 id>`——网页版 `X.fe3ef.js` 的
   `ztFmt` 就是取 dn 第一段做前缀（`id = 根 + '/' + 子id`）。完整路径不报错、只回空数组，
   所以界面像是「部门里没有人」。`oab::remote_dn(dn, DnScheme::Flat)` 现在负责折算；
   交互式展开遇到空结果会退回 `Full` 再试，全量同步则先探几个叶子部门，整轮 0 人换形状重跑。
2. **本地全量镜像**。新命令 `oab_sync_all`：组织树（`getDirectories`）+ 3881 个部门逐个
   `listEx` 翻页，4 路并发写 `contacts.db`，进度走 `oab-sync-progress` 事件（按完成部门数
   每 8 个推一次），`oab_cancel_sync` 可中途停（已拉到的保留）；结束时
   `finalize_members` 清掉已不在树里的部门成员并记 `members_synced_at` / 成员总数。
   服务端 4 路并发实测约 2 分钟。
3. **本地优先**。页面默认只读 `contacts.db`（`oab_tree`，秒开、离线可用），只有点「同步」
   才回源；部门成员展开也读本地（`oab_members` 不再按 24 小时过期自动回源，详情页
   「从服务器刷新本部门」才 `force`）。新增 `oab_search_local`：按姓名/邮箱/账号子串匹配，
   `oab_member` 上建了 `(account_id, name, email)` 索引；`RecipientField`（写信、抄送、
   日程参会人）先查本地，本地没命中才回 `oab:autoMatch`，两边都不可用就退化成纯输入框。

`contacts.db` v2 迁移：`oab_meta` 加 `members_synced_at` / `member_total`（默认 0，
旧库打开即补列），新增索引 `oab_member_search`。单测覆盖 v1 → v2 升级、成员清理收尾、
本地搜索（含通配符转义、账号回退）与 `remote_dn` 折算。

## 8. 迁移登记

| 库 | 版本 | 归属 | 内容 |
| --- | --- | --- | --- |
| `mail.db` | 1…8（v8 = iMIP 正文缓存列） | W1 / W3 | 不得修改已发布版本，只增 |
| `contacts.db` | **v1 → v2 / W2** | W2 独占 | v1：`oab_meta`、`oab_directory`、`oab_member_meta`、`oab_member`；v2：`oab_meta.members_synced_at` / `member_total` + 索引 `oab_member_search` |
| `yx.db` | 现状 | IM / 配置 | W2 不碰 |
| `calendar.db` | **v1 / W1** | W1 独占 | `calendar_events`、`calendar_sync` |

下一个可用的 `contacts.db` 版本号：**v3**（W2 内需要改表时新开，不改 v1/v2）。
