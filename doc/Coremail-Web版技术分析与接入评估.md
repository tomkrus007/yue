# Coremail Web 版（XT5）技术分析与接入评估

分析日期：2026-11-30。对象：`https://mail.yuexiu-finance.com/`（登录页 `coremail/common/index_cmxt50.jsp`，登录后 SPA `coremail/XT/index.jsp`），对照站点 `https://coremail.yuexiu.com/`。

**证据等级说明**：本轮用 REA 的只读浏览器能力（`list_browser_targets` / `inspect_web_page` / `observe_web_session`）确认在线页面身份，结论主体来自**公开静态资源**（登录页 HTML、`/coremail/bundle/*.js`）的静态阅读，外加**端口与 TLS 探测**。全程**没有发送邮件、没有调用写接口、没有点击页面、没有在 IMAP/SMTP 上做认证**；端口探测只做 TCP 建连、TLS 握手和读取欢迎语。为取得登录态，使用了一份 Chrome 配置副本另起带 CDP 的实例，结束后已杀进程并删除副本（副本内含会话 Cookie）。

文中标注：**实测**＝本轮直接观测；**静态**＝前端代码/页面的直接事实；**推断**＝由静态与实测推导；**待验证**＝需要测试账号或授权动作。

---

## 0. 结论摘要

1. 产品是 **Coremail XT5 Webmail**：登录页 `index_cmxt50`，登录后 SPA 为 `XT/index.jsp?sid=…#<路由>`，页面文案 `Copyright 2000 - 2026 Mailtech`，应用代码内含 `XT5.State` / `XT5/` 标识（模板层已出现 `cmXT6` 背景图，属模板版本混用）。
2. **`mail.yuexiu-finance.com` 与 `coremail.yuexiu.com` 是两个不同实例**：资源版本 `befe507d` vs `db8dcd3d`、分包 hash `fe3ef` vs `d48e2`、主域 `yuexiu-finance.com` vs `yuexiu.com`、前置网关 `cmproxy` vs `BingoCloud`。**不能假定账号/会话互通**（推断）。
3. 前端是 webpack 多分包 SPA，jQuery + underscore + Handlebars，全局运行时对象 `window.X`（登录页内联脚本直接给出 `X.r='/coremail'`、`X.p='/coremail/bundle/'`、`X.s=<sid>`）。
4. 接口是**私有 HTTP-RPC**：`POST /coremail/<模块>:<动作>?sid=…`，`Accept: text/x-json`，响应 `{"code":"S_OK","var":…}`；另有 `/coremail/XT/jsp/*.jsp` 与 `/coremail/common/*.jsp` 两类服务端拼接入口。
5. 登录密码在提交前用 **SM2** 加密（服务端公钥由 `user:passKey` 下发），另有 `accessToken + timestamp + signature` 免密模式、短信/2FA、扫码登录。
6. 唯一存在的 SSO 入口是 `https://coremail.yuexiu.com/cmcuapi/yxsso/oauth2`，它 302 到集团 `linksso.yuexiu.com` 的**标准 OAuth2 授权码**流程（`client_id=SPPiBYMoa8sWgtRytYGc4L`）。`mail.yuexiu-finance.com` **没有**该路由（404）。
7. **IMAP/SMTP 实际可用**：`mail.yuexiu-finance.com` 的 `993` 返回 `* OK Coremail System IMap Server Ready(…)`，`465` 返回 `220 … Anti-spam GT for Coremail System (…)`，均为 TLS1.3、证书 `*.yuexiu-finance.com` 校验通过。`coremail.yuexiu.com` 的 993/465 端口也开放（未取 banner）。
8. `143 / 25 / 587 / 110 / 995` 只有 TCP 建连、无协议欢迎语（995 的 TLS 握手直接 EOF），按**不可用**处理；`/owa/` 404、`/EWS/Exchange.asmx` 404、`/autodiscover/*` 与 `/Microsoft-Server-ActiveSync` 返回 501，**没有 Exchange 协议面**。
9. 对 `YX` 的接入判断不变且更明确：**首选 IMAP/SMTP（993/465）+ 客户端专用密码**；Web API 只能作备选（会话制私有接口，无版本承诺）；SSO 需按域名分别处理。
10. 安全面值得注意：Web 端「记住密码」用**硬编码 SM2 私钥**解密 `#!<cipher>`；`sid` 同时出现在 URL、表单 action 和每个接口的 query 中。

---

## 1. 部署与身份

| 项目 | `mail.yuexiu-finance.com` | `coremail.yuexiu.com` |
| --- | --- | --- |
| 页面标题 | Coremail邮件系统 | 越秀集团企业邮箱 |
| 登录页模板 | `coremail/common/index_cmxt50.jsp` | 同左 |
| 资源版本 `X.v` | `befe507d` | `db8dcd3d` |
| 分包 hash | `fe3ef` | `d48e2` |
| `primaryDomain` | `yuexiu-finance.com` | `yuexiu.com` |
| `Server` 响应头 | `cmproxy` | `BingoCloud` |
| 负载均衡 Cookie | `tgw_l7_route` | `BINGOCLOUDLB-tg-*` |
| `/cmcuapi/yxsso/oauth2` | **404** | **302 → linksso** |
| HSTS | `max-age=31536000` | `max-age=31536000` |

补充观察：

- `mail.yuexiu-finance.com` 的 Cookie 库里除 `Coremail` / `Coremail.sid` / `uid` / `locale` / `PrivateComputer` / `saveUsername` 外，还残留 `X-BackEndCookie`、`logondata`（作用域 `/owa`、`/owa/auth`）等 **OWA/Exchange 时代**的 Cookie；但 `/owa/`、`/EWS/Exchange.asmx` 现在都是 404。判断为历史遗留，不代表当前有 Exchange 服务（实测 + 推断）。
- 两个站点的登录页都配置 `extLogin: null`、`sidAuthMode: 0`，即**页面上没有配置第三方登录按钮**；SSO 只能从 `cmcuapi` 路由进入。

---

## 2. 前端架构

登录页内联脚本（可直接复核）暴露了运行时：

```js
var $, _, I, X = {
  $: 'login', v: 'befe507d', L: 'zh_CN',
  s: '<sid>',
  r: '/coremail',
  p: '/coremail/bundle/',
  C: Object.assign({user:{}, mail:{}, contact:{pab:{},oab:{}}, setting:{}}, { /* 服务端下发配置 */ })
};
```

- **接口基址 `X.r = '/coremail'`、静态基址 `X.p = '/coremail/bundle/'` 是页面自述的**，不是从请求猜测。
- 登录后路由是 hash：`#mail.welcome`、`#mail.list`、`#setting.folder.folder`、`#calendar`、`#file.transitcenter`、`#logs.login` 等。
- 分包（登录首屏实际加载的）：

| 分包 | 角色 | 备注 |
| --- | --- | --- |
| `X.fe3ef.js` | 主应用（约 2.1 MB） | 邮件列表/阅读/日历等主体逻辑 |
| `C.fe3ef.js` | 写信（约 1.4 MB） | 编辑器、附件、发信、日程发送 |
| `S.fe3ef.js` | 设置（约 309 KB） | 账号、显示、投递、安全、文件夹、日历 |
| `M.fe3ef.js` | 欢迎页 | |
| `522.fe3ef.js` | 列表批量操作 | 回复/转发/标签/删除 |
| `$.fe3ef.js` | 基础运行时 | 请求封装 `wmCall/wmBind/wmURL`、登录模块、socket.io、SM2 |
| `addon` / `preview` / `login` / `loginXTO` | 附加、预览、两种登录页 | `loginXTO` 走 `/login.jsp` |

- 国际化资源在 `/coremail/I/<locale>/$.fe3ef.js`；`assets/index_cmxt50/` 是登录页皮肤资源。
- 内部事件总线（`dispatcher`、`view:changed`、`tab:change`、`fdr:changed:*`）是**前端 pubsub**，不要当成 HTTP 接口。

---

## 3. 会话与认证

### 3.1 sid 与会话

- 初次访问即分配一个登录前 `sid`：登录表单 `action="/coremail/index.jsp?cus=1&sid=<sid>"`。
- 登录后 SPA 地址为 `/coremail/XT/index.jsp?sid=<sid>#…`，且**每个接口 query 都带 `sid`**。
- Cookie 侧存在 `Coremail.sid`、`Coremail`、`uid`、`locale`、`PrivateComputer`（值为加密存储，本轮未解密）。
- 会话标识同时出现在 URL、表单、接口 query、Cookie 四处，会进入浏览器历史、Referer 与访问日志。

### 3.2 密码登录（SM2）

登录提交链路（静态，`$.fe3ef.js` 的 `22881` / `5361` / `75321` 模块）：

1. 提交时若存在 `#fakePassword`（口令显示框），先回填到真实 `#password`；
2. 调 `user:passKey` 取得 `{ key: { q }, sid }`；
3. 用 **SM2**（`sm-crypto` 实现，`sm3` 派生，`doEncrypt`）以 `key.q` 加密密码，写回 `password` 字段；
4. 表单 `POST /coremail/index.jsp?cus=1&sid=<sid>`，隐藏字段包括 `locale`、`destURL`、`accessToken`、`timestamp`、`signature`、`nonce`、`device`、`authorizeDevice`、`loginType`、`lookupCallback`。

值得注意的是：`user:passKey` 在**未登录**状态下即可调用，用于下发本次登录用的密码公钥。

### 3.3 accessToken 免密模式

`module 19499` 的 `sign()`：

```js
signature = Base64(SHA1("accessToken=" + enc(token) + "&timestamp=" + t + "&secret=" + enc(secret)))
```

- token/secret 存于本地 `Coremail.auth.<uid>`（另有 `Coremail.token.*` / `Coremail.secret.*` / `Coremail.nonce.*`），过期后清除；
- 结果填入登录表单的 `accessToken` / `timestamp` / `signature` 隐藏字段，随 `index.jsp` 一起 POST。
- 这是**前置系统做免登录的天然接入点**：只要能让页面在提交前带上合法的三元组即可，无需走密码登录（推断）。

### 3.4 二次验证、短信与扫码

| 能力 | 接口 |
| --- | --- |
| 取临时会话 | `user:getTempSession` |
| 校验二次验证码 | `user:validateSecondAuth` |
| 查询/准备/更新 2FA | `user:querySecondAuth`、`user:prepareUpdateSecondAuth`、`user:updateSecondAuth`、`user:querySecondAuthValidateStage` |
| 短信登录 / 发验证码 | `user:login`（`smsaddr` + `verifyCellCode` / `verifyCode`、`supportSms:2`） |
| 扫码登录 | `!qrSession` → 二维码 `/coremail/qr/<sid>` → socket 订阅 `onstat/mail/<sid>/op_app_qrcode_login`；无 WebSocket 时轮询 `getProcessStatus.jsp` |
| 切换账号 | `user:switches` → `/coremail/sso/main.jsp?sid=` |

扫码链路说明服务端对「新 sid + 频道推送」的模型已经通用化，可作为自动化登录的参考，但本轮没有实际扫码。

### 3.5 「记住密码」的实现（安全观察）

- 登录成功后可在 URL fragment 拼接 `#!<cipher>`：`hashPassword` 用**硬编码 SM2 公钥** `04896de2…` 加密；
- 下次登录 `loadPassword` 用**硬编码 SM2 私钥** `a1904760…` 解密并回填。
- 也就是说，该功能下的口令可由任何持有前端 bundle 的人还原。它只在用户主动使用「记住密码/免密链接」时生效，但属于明确的可逆存储。

---

## 4. HTTP API 协议

### 4.1 URL 生成规则

所有请求由 `wmCall / wmBind / wmURL` 统一生成，基址为 `X.r`：

| 写法 | 实际请求 | 说明 |
| --- | --- | --- |
| `wmCall('mbox:listMessages', p)` | `POST /coremail/mbox:listMessages?sid=…` | 模块 RPC |
| `wmCall('!mail:getAllFolders', p)` | `POST /coremail/XT/jsp/mail.jsp?func=getAllFolders&stats=true&sid=…` | `!模块:动作` → `XT/jsp/<模块>.jsp?func=<动作>` |
| `wmCall({url:'!readMessage'}, p)` | `POST /coremail/XT/jsp/readMessage.jsp?…&sid=…` | `!名字` → `XT/jsp/<名字>.jsp` |
| `wmCall({url:'%mbox/packMessages'}, p)` | `/coremail/common/mbox/packMessages.jsp?…` | `%` 前缀 → `common/` |

`sid` 统一由 `wmURL()` 合并进 query（`a({sid:X.s}, …)`）。

### 4.2 请求与响应约定

```http
POST /coremail/mbox:listMessages?sid=<sid> HTTP/2
Accept: text/x-json
Content-Type: text/x-json; tz="Asia/Shanghai"   ← 对象体；否则 application/x-www-form-urlencoded
```

```json
{ "code": "S_OK", "var": [ /* 业务数据 */ ] }
```

- 部分成功：`code = "S_PARTIAL_OK"`；
- 业务错误：`code` 形如 `FA_*`（`FA_NEED_VERIFY_CODE`、`FA_USER_LOCKED`、`FA_MTO_*`、`FA_MBOX_*` 等），前端按 code 映射提示；
- 一律 POST，包括「读」操作。

### 4.3 命名空间

| 命名空间 | 领域 | 代表动作 |
| --- | --- | --- |
| `mbox` | 邮件本体 | `listMessages`、`listThreads`、`getMessageInfos`、`readMessage`、`deleteMessages`、`moveMessageArea`、`updateMessageInfos`、`compose`、`saveAttach` |
| `mail` | 账号/文件夹/搜索 | `!mail:getAllFolders`、`!mail:getAllAccounts`、`!mail:searchMessages`、`!mail:setFolderPositions` |
| `user` | 用户与安全 | `getAttrs`、`setAttrs`、`getFaces`、`getPOPAccounts`、`getTempSession`、`validateSecondAuth`、`getHitCounter` |
| `cal` | 日历 | `listCalFolder`、`compose`、`respond`、`checkConflicts`、`getMeetingRooms`、`readEvent` |
| `pab` / `oab` | 个人/组织通讯录 | `getContacts`、`searchContacts`、`createContacts`、`updateContacts`、`oab:autoMatch`、`oab:getDirectories` |
| `nf` / `xnf` | 网盘/文件中转 | `nf:listFiles`、`nf:getFileData`、`xnf:list`、`xnf:saveFromMessage` |
| `sms` | 短信 | `getAttrs`、`setAttrs`、`isCellnumberBinded`、`!setting:sms:sendVerifyCode` |
| `mr` / `mq` / `global` / `pub` / `upload` | 会议室、消息队列、欢迎页、审计、上传 | `mr:list`、`mq:historyQuery`、`global:getWelcomePageBulletin`、`upload:prepare` |

### 4.4 核心邮件接口

| 功能 | 接口 | 关键参数（静态推断） |
| --- | --- | --- |
| 文件夹树 | `!mail:getAllFolders` | `stats:true`、`threads` |
| 邮件列表 | `mbox:listMessages` / `mbox:listThreads` | `fid`/`mboxa`、`start`、`limit`、`mode:'count'`、`order`、`filterFlags`、`tags` |
| 列表摘要 | `mbox:getMessageInfos` | `ids`、`mboxa`、`returnTag`、`pattern` |
| 读信 | `!readMessage` | `mboxa`、`mid`/`id`、`part`；返回 `mail`、`mailInfo`、`smimeStatus` 等 |
| 正文/附件数据 | `mbox:getMessageData` | `mid`、`part` |
| 标记/移动/删除 | `mbox:updateMessageInfos`、`mbox:moveMessageArea`、`mbox:deleteMessages` | `ids`、`fid`、`flags` |
| 写信/发信 | `mbox:compose` | `id`、`attrs{to,cc,bcc,subject,content,isHtml,…}`、`action`：`continue`/`save`/`deliver`/`schedule` |
| 带正文的表单发信 | `mbox:composeF` | multipart，`uploadMode:'preEncodedData'` |
| 附件 | `mbox:listAttachments`、`mbox:saveAttach`、`upload:prepare`、`upload:getTasks` | `composeId`、`attachId` |
| 搜索 | `!mail:searchMessages` | `pattern`、`fid`、`from`/`to`、`sentDate`、`flagType`、`tagType`、`read`、`size` |
| 已读回执 | `mbox:sendMDN` | `id`、`dispositionInfo` |
| 撤回 | `mbox:recallMessage2` | `id`、`mboxa` |
| 标签 | `mbox:listTags`、`mbox:updateMessageTags` | `mboxa`、`ids` |

附件上传分两条：普通附件走 `upload:*` + `mFormData`（multipart）；大附件/网盘走 `nf:*` 与 `upload:moveToNetFolder`。

### 4.5 实时通道

- 客户端是 socket.io（默认 `path:'/socket.io'`），连接 `X.U.onlineHost`；
- 建连后 `emit('auth', { clientId:'webmail:'+sid, sid, username })`（未登录扫码场景用 `TmpSes:1`）；
- 之后按频道推送，例如 `onstat/mail/<sid>/op_app_qrcode_login`、`fdr:changed:<fid>`；
- `enablePushNotify`、`X.S.WS.defaultEnabled` 控制是否启用。

---

## 5. 集团 SSO 链路

**实测**（只发 GET，不跟随）：

```
GET https://coremail.yuexiu.com/cmcuapi/yxsso/oauth2
302 https://linksso.yuexiu.com/sso/oauth2/authorize
      ?response_type=code
      &client_id=SPPiBYMoa8sWgtRytYGc4L
      &logout_uri=https://coremail.yuexiu.com
      &redirect_uri=https%3A%2F%2Fcoremail.yuexiu.com%2Fcmcuapi%2Fyxsso%2Foauth2
```

结论：

1. 这是**标准授权码流程**，`redirect_uri` 与入口同址，说明由 Coremail 服务端用 code 换票并建立邮箱会话。
2. 只要浏览器里有有效的 **linksso 会话**，打开该 URL 即可无感进入集团邮箱 Web 版（待验证：linksso 侧是否还有额外的 `client_id` 授权确认页）。
3. `mail.yuexiu-finance.com` 同路径返回 404，说明 **SSO 只覆盖 `coremail.yuexiu.com`**，另一个实例仍走密码/扫码/accessToken。
4. 本仓库已实现的 linksso 免登能力可望复用：[`集团CAS应用免登录打通记录.md`](./集团CAS应用免登录打通记录.md) 里的 `oauth2/logintoken` + `qrcode/create|confirm` 与 `oauth2/authorize?response_type=create_session`（`YX/src/services/app-desk.ts`）。Coremail 这个 client 是否能被同一条链路换出会话，**未验证**；若 `SPPiBYMoa8sWgtRytYGc4L` 在应用列表里是 `authType=1`，则理论上可用 `create_session` 拿 Cookie 后直接跳转授权页。
5. YX 自己的 `AccessToken` 与该 OAuth `code` 不是同一种凭证，**不能直接互换**（推断）。

---

## 6. 邮件传输通道探测

只做 TCP/TLS 握手与读欢迎语，**未提交任何凭据**。

| 主机 | 端口 | 结果 | 结论 |
| --- | --- | --- | --- |
| `mail.yuexiu-finance.com` | 993 | `* OK Coremail System IMap Server Ready(mispb-…-yuexiu-finance.com[…])`，TLS1.3，证书 `*.yuexiu-finance.com` OK | IMAPS 可用 |
| `mail.yuexiu-finance.com` | 465 | `220 yuexiu-finance.com Anti-spam GT for Coremail System (…)`，TLS1.3，证书 OK | SMTPS 可用 |
| `mail.yuexiu-finance.com` | 143 / 25 / 587 | TCP 可建连，无协议欢迎语 | 按不可用处理 |
| `mail.yuexiu-finance.com` | 110 / 995 | 110 无欢迎语；995 TLS 握手 EOF | POP3 不可用 |
| `mail.yuexiu-finance.com` | `/owa/`、`/EWS/Exchange.asmx` | 404 | 无 OWA/EWS |
| `mail.yuexiu-finance.com` | `/autodiscover/*`、`/Microsoft-Server-ActiveSync` | 501 | 无 Exchange 协议面 |
| `coremail.yuexiu.com` | 993 / 465 | 端口开放（未取 banner） | 大概率同样可用 |

配套线索：Web 设置里存在「**客户端专用密码**」相关文案（`pref/password`：立刻生成 / 取消密码 / 密码有效期），说明服务端具备为第三方客户端单独签发密码的能力。

**仍未知（需测试账号）**：993/465 的 `AUTH` 是否接受邮箱密码或客户端专用密码、是否限制 IP/设备、是否强制国密套件。本轮没有做认证尝试。

---

## 7. 对 YX 的接入建议

### 7.1 首选：IMAP + SMTP

- 端点：`mail.yuexiu-finance.com:993`（IMAPS）与 `:465`（SMTPS），隐式 TLS，证书由 `*.yuexiu-finance.com` 覆盖且链校验通过。
- 凭据：优先使用设置页生成的**客户端专用密码**，不要用主密码做自动化。
- 与 [`Pebble邮件客户端移植可行性研究.md`](./Pebble邮件客户端移植可行性研究.md) 的结论对齐：那份文档把「IMAP/SMTP 是否开放」列为决定性缺口，本轮已给出正面证据；下一步只需用测试账号验证「认证 + `LIST` + 读一封」。
- 注意：`mail.yuexiu-finance.com` 与 `coremail.yuexiu.com` 是不同实例，凭据要按实例分别配置，不能假设一套账号两边通用。

### 7.2 备选：Web 私有 API

- 可行但代价高：会话是 `sid` + Cookie，不是 OAuth；要复用得持有用户口令/专用密码去换 `sid`，并自行维护会话续期。
- 接口无版本承诺（构建 hash 变化即可能调整），且所有域名要进 `src-tauri/capabilities/default.json` 的 HTTP 白名单，CSP `connect-src` 也要放行。
- 适合做的只读能力：文件夹树、列表、读信、搜索；写能力（发信/删除/移动）建议仍走 IMAP/SMTP。
- 若要长期稳定，应先向 Coremail/信息化部门确认是否有官方开放接口；本轮在站点上未发现开放平台入口。

### 7.3 SSO 分域

- `coremail.yuexiu.com`：可走 linksso OAuth2，前提是 linksso 会话有效；是否可复用 `create_session` 需实测。
- `mail.yuexiu-finance.com`：没有 SSO 路由，只能用密码、扫码或 accessToken 免密；若要在 YX 里无感登录，需要单独与邮箱管理员确认接入方式。

### 7.4 不推荐

- 把 Webmail 整体塞进 WebView 当长期方案：第三方 Cookie、登录态续期、写操作与生产数据混在一起，风险和维护成本都高。
- 用主密码做后台同步：应使用客户端专用密码，并支持随时吊销。

---

## 8. 安全观察

1. **可逆的「记住密码」**：`#!<cipher>` 用硬编码 SM2 私钥解密，bundle 内即可还原口令。
2. **sid 暴露面大**：URL、表单 action、每个接口 query、Cookie 都有会话标识，容易进入历史记录与代理日志。
3. **响应头**：`X-XSS-Protection: 0`；本轮未见应用侧 CSP 响应头（页面内部是否用其它机制未验证）。
4. **登录前即可调用** `user:passKey` 与 `user:login`（短信），说明登录前会话具备有限能力，做自动化时可利用但也要注意速率限制（`smsSendFreq`、`authCodeSendFreq` 等配置）。
5. **生产环境操作纪律**：本轮未发信、未改数据、未认证邮件协议；后续做认证验证时建议使用专用测试账号，并在完成后吊销客户端专用密码。

---

## 9. 未知与验证清单

| 项目 | 状态 | 验证方式 |
| --- | --- | --- |
| IMAP/SMTP 认证方式（密码 or 专用密码） | 待验证 | 测试账号 `AUTH`/`LOGIN` + `LIST`，只读 |
| 是否强制国密 TLS / 特殊套件 | 待验证 | 观察服务端允许的套件与认证机制 |
| 两个实例是否共享账号库 | 推断不共享 | 用同一账号分别尝试 |
| 私有 API 参数全集与稳定性 | 静态提取 | 抓包 + 逐接口实测（只读优先） |
| linksso 能否为 Coremail 直接换会话 | 待验证 | 用现有 `loginTicket`/`create_session` 走一次授权码 |
| 会话有效期、单点登出、并发登录策略 | 未知 | 登录/登出/换设备观察 |

---

## 10. 证据与复现

**REA（只读）**：

- `list_browser_targets` → `ev_50edd560…`：确认在线页面为 `https://mail.yuexiu-finance.com/`（Chrome 158，CDP）。
- `inspect_web_page` → `ev_cd05a48b…`：登录后目标 URL、17 个资源、6 个脚本（含 `X/M/522/addon/$` 分包与 `XT/index.jsp`）。
- `observe_web_session` → `ev_de2f6125…`：12 秒时间线，无导航事件。

**静态资源**（公网可复核，无需登录）：

```bash
curl -s https://mail.yuexiu-finance.com/ -o index.html            # 登录页内联 X 配置
for n in X M 522 addon login loginXTO S C preview; do
  curl -s "https://mail.yuexiu-finance.com/coremail/bundle/$n.fe3ef.js" -o "$n.js"
done
curl -s "https://mail.yuexiu-finance.com/coremail/I/zh_CN/\$.fe3ef.js" -o base.js
```

关键代码位置（`$.fe3ef.js`）：

- `wmCall/wmURL` 与 URL 规则：`p.wmCall`、`p.wmURL`、`function m(e,t){return X.R(e||'s/json',t)}`
- 密码加密：模块 `5361`（`encKeyQ`、`hashPassword`、`loadPassword`）、模块 `75321`（SM2 `doEncrypt`）
- accessToken 签名：模块 `19499`（`sign()`）
- 登录表单处理：模块 `22881`（`user:passKey` → 加密 → 提交）
- 实时通道：模块 `68205`（`connect(X.U.onlineHost)` + `emit('auth', …)`）

**端口探测**：

```bash
python3 - <<'PY'
import socket, ssl
s = socket.create_connection(('mail.yuexiu-finance.com', 993), timeout=6)
s = ssl.create_default_context().wrap_socket(s, server_hostname='mail.yuexiu-finance.com')
print(s.recv(200))
PY
openssl s_client -connect mail.yuexiu-finance.com:465 -servername mail.yuexiu-finance.com -brief </dev/null
```

**SSO 探测**：

```bash
curl -sSI https://coremail.yuexiu.com/cmcuapi/yxsso/oauth2   # 302 → linksso …/sso/oauth2/authorize
curl -sSI https://mail.yuexiu-finance.com/cmcuapi/yxsso/oauth2  # 404
```

> 说明：本文不记录本轮观察到的实际 `sid` 与会话 Cookie 值；Chrome 配置副本已删除，未保留任何登录态材料。
