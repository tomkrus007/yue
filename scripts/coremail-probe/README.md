# Coremail Stage 0 验证脚本

配套文档：`doc/Coremail接入路线决策.md`。

这些脚本只用于接入验证，不属于 YX 应用代码，不参与 `pnpm build`。

> 2026-11-30 已用专用测试账号对 `mail.yuexiu-finance.com` 执行过 IMAP/SMTP 与 CalDAV；`oab` 仍需在浏览器登录态下手动执行。结果见 `doc/Coremail接入路线决策.md` §6.5。

## 安全约定

1. **只用客户端专用密码**：网页版「设置 → 客户端专用密码」生成，测完立即吊销；不要用主密码。
2. **默认只读**：`imap_smtp_probe.py` 不加 `--send` 不发信；`caldav_probe.py` 不加 `--write` 不写日历。
3. **写入只碰临时对象**：CalDAV 写测试只新建 `yx-probe-<时间戳>` 日历，结束时删除。
4. **不落盘**：脚本不保存密码、sid、Cookie、邮件内容。
5. **不要把 sid / Cookie 贴进工单或提交到仓库**。
6. 生产环境操作前先确认账号授权与测试窗口；首次跑建议在非高峰期。

## 依赖

Python 3.9+，只用标准库（`imaplib`、`smtplib`、`http.client`、`ssl`）。
`oab_probe.js` 在浏览器 DevTools Console 里运行，不需要 Node。

## 1. IMAP / SMTP

```bash
export CM_USER='you@yuexiu-finance.com'
export CM_PASSWORD='<客户端专用密码>'

# 只读：TLS、登录、LIST、读一封邮件头
python3 scripts/coremail-probe/imap_smtp_probe.py \
  --host mail.yuexiu-finance.com

# 发信：只发给自己，并检查「已发送」是否自动保存
python3 scripts/coremail-probe/imap_smtp_probe.py \
  --host mail.yuexiu-finance.com --send

# 如果自动识别不到已发送文件夹，手动指定
python3 scripts/coremail-probe/imap_smtp_probe.py \
  --host mail.yuexiu-finance.com --send --sent-folder 'Sent'
```

要记录的结果：

- TLS 证书是否校验通过；
- 登录走 `LOGIN` 还是 `AUTHENTICATE PLAIN`；
- `LIST` 返回的文件夹名（尤其是 Sent / Drafts / Trash）；
- `FETCH` 是否能读到邮件头；
- SMTP 是否发送成功；
- 「已发送」是否自动保存；不自动保存就要在实现里做 IMAP `APPEND`；
- 自发自收的投递延迟。

实测（2026-11-30）：

- 登录走 `LOGIN` 即可，无需 `AUTHENTICATE PLAIN`；
- 13 个文件夹，已发送是 `Sent Items`（带 `\Sent`），不是 `Sent`；
- capability 无 `IDLE`、无 `MOVE`，`APPENDLIMIT=20MB`；
- SMTP 发信成功后**会自动写 `Sent Items`**，但落库约 20s，轮询上限默认 60s；
- 不需要客户端 `APPEND`，UI 要容忍 20s 的可见延迟。

> `coremail.yuexiu.com` 是另一个实例，参数要换成对应账号单独验证。

## 2. CalDAV

```bash
export CM_USER='you@yuexiu-finance.com'
export CM_PASSWORD='<客户端专用密码>'

# 只读：服务发现、principal、日历集合、事件统计、抽样 GET
python3 scripts/coremail-probe/caldav_probe.py \
  --host mail.yuexiu-finance.com --limit 10

# 写测试：临时日历 + 一条事件，结束后自动删除
python3 scripts/coremail-probe/caldav_probe.py \
  --host mail.yuexiu-finance.com --write --yes
```

要记录的结果：

- `/.well-known/caldav` 是否 302 到 `/coremail/dav/users/<账号>/`；
- `calendar-home-set` 是否指向 `.../cas/`；
- `schedule-inbox-URL` / `schedule-outbox-URL` 是否缺失（预期缺失）；
- 日历集合的 `ctag`、事件总数；
- 抽样 GET 的平均耗时，按全量推算冷启动时间；
- `calendar-query + time-range` 是否被忽略（实测返回全量，负向验证）；
- `MKCALENDAR` / `PUT` / `GET` / `DELETE` 的状态码；
- PUT 后读回的 `METHOD` 是否被改写成 `PUBLISH`。

实测（2026-11-30）：

- 737 条事件，抽样 GET 0.47–0.50 s/条，全量约 6 分钟；
- `calendar-query + time-range` 三个时间窗都返回 738 个 response，过滤完全不可用；
- `MKCALENDAR` 返回 200 且无 `Location`，事件必须写到 `cas/<数字 fid>/<UID>.ics`；
- 写操作必须保持 `tgw_l7_route` Cookie（脚本已内置 cookie jar），否则 PUT 随机 500、GET 404；
- `DELETE` 事件要用 `PROPFIND` 返回的百分号编码 href，返回 204；
- `REQUEST` 写入后读回 `PUBLISH`，不发邀请。

## 3. 企业通讯录

### 3.1 自动方式（macOS + 本机 Chrome，推荐）

```bash
python3 scripts/coremail-probe/oab_rpc_probe.py
```

脚本会：读 Chrome 的 Cookies 库 → 用 Keychain 的 `Chrome Safe Storage` 解密 v10
（明文前 32 字节是域哈希，需剥掉）→ 带完整 Cookie 调
`POST /coremail/s?func=oab:xxx&sid=<sid>`。只读，不打印 Cookie 值。

前提：Chrome 已登录网页版邮箱；首次运行会弹 Keychain 授权。

### 3.2 手工方式（任意浏览器）

1. 浏览器登录网页版邮箱；
2. 打开 DevTools Console；
3. 粘贴执行 `scripts/coremail-probe/oab_probe.js` 的内容（不是文件路径）。

### 3.3 实测结论（2026-11-30，本租户）

| 项 | 结论 |
|---|---|
| 端点 | `POST /coremail/s?func=oab:<method>&sid=<sid>`；`/coremail/oab:xxx` 是 404 |
| 认证 | 必须带完整 Cookie（`Coremail.sid` / `uid` / `Coremail` / `CoremailReferer` / `JSESSIONID` / `tgw_l7_route` / `X-BackEndCookie`）；只带 sid 会 `FA_SECURITY: Cookie not matched!` |
| `getDirectories` | `{recursive:true, attrIds:['email'], needChildCount:true, depth:6}` → 3 个根目录 / 3865 节点 / 135ms / 约 403KB；**节点只有部门，没有成员邮箱** |
| `listEx` | `{dn, returnAttrs:['@id','@type','email','true_name'], start, limit}`；只对有直属成员的部门非空；`a`（越秀资本根）和多数部门是 0 |
| `searchEx` | **必须带 `dn` + `recursive:true`**，否则永远返回空；条件用 `{field:'@general', operator:'contains', operand:<关键词>}` |
| `autoMatch` | `{keyword, limit, returnLimit, attrId:[...]}` 直接可用，返回 `{true_name, email, @type}`，适合写信补全 |
| `@type` | 合法值只有 `U`（内部用户）和 `X`（外部联系人）；`XUL`/`XURL`/`G`/`O` 都会被拒 |
| sid | **会话级 Cookie**（`expires_utc=0`），关浏览器即失效；实测 30 分钟后仍可用（标签页一直开着，可能有前端轮询保活），服务端绝对超时未定 |

关键坑：

1. 旧文档里的 `oab:searchEx({searchKey, start, limit})` 是错的——`searchKey` 不在参数表里，
   会被忽略并返回无关结果（或空）。
2. `getDirectories` 的组织树只有部门，成员要按 `dn` 用 `listEx` 拉；根目录 `a` 没有直属成员。
3. `listEx` 不做过滤时会同时返回 `U` 和 `X`，按 `@type` 区分。

私有接口没有版本承诺，只用于验证，不要写进正式客户端。

## 清理

- 删除测试邮件（自发自收的那封）；
- 确认临时日历 `yx-probe-*` 已删除（`PROPFIND` 返回 404）；
- 吊销客户端专用密码；
- 关闭 DevTools，清除复制过的 sid。
