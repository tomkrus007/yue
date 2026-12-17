# LESSONS

记录在本项目中反复出现、值得复用的问题与结论。

## 关闭窗口与退出应用应分开处理

- **旧行为**：未拦截关闭事件时，关闭最后一个窗口会让应用和 `tauri dev` 进程正常退出，不代表崩溃。
- **当前行为**：主窗口通过 `CloseRequested` 隐藏并阻止销毁，保留 WebView、IM 连接及后台服务；开发模式和打包版本均适用。
- **恢复与退出**：托盘点击或“显示主窗口”菜单恢复窗口；macOS 点击 Dock 图标也能恢复。托盘“退出应用”和 macOS 的系统退出操作用于真正结束进程，不拦截应用退出事件。
- **验证**：Rust 改动需要重启原生进程后生效。关闭窗口后应仍有进程，恢复后会话和草稿应保留；明确退出后进程才结束。

## 登录后在"用户信息接口"上阻塞导致不跳转

- **现象**：登录成功但页面不跳转。
- **原因**：store 中 `await authService.getCurrentUser()` 阻塞；当该接口慢或挂起时登录 Promise 永不 resolve。
- **应对**：登录主流程只依赖 token 获取，用户信息等附加请求一律异步/带超时，不得阻塞路由跳转。

## 登录成功后被弹回登录页（自动登录时无限循环）

- **现象**：账号密码验证通过、token 已写入，但页面立刻回到登录页；勾选“自动登录”时登录页反复闪现。
- **原因**：`useAuthStore` 里 `isLoggedIn = computed(() => authService.isLoggedIn())`，computed 内部只读 localStorage、没有任何响应式依赖。`App.vue` 启动时先读了一次（此时未登录）→ 结果被永久缓存为 `false`；登录成功后 `ChatView`/`DiskView` 再读仍是 `false`，于是 `router.replace('/login')`，自动登录又发起下一次登录，形成死循环。
- **应对**：登录态必须存成 `ref`（见 `stores/auth.ts` 的 `token`/`expiresAt` + `syncSession()`），登录、退出、刷新 token 后同步；不要在 computed 里直接读 localStorage。另：`expires_in` 缺失时 `expires_at` 要写 0（视为未知），不能写 `Date.now()`，否则会被当成已过期。
## 应用图标设计与开发模式验证

- 用户提供明确的 SVG 参考时，以该 SVG 为源文件，仅修改指定图形；字母标识使用路径，避免字体依赖。
- 应用图标源文件为 `YX/app-icon.svg`，通过 `pnpm tauri icon` 导出 PNG、ICNS、ICO；系统托盘使用默认窗口图标，也应同步更新。
- macOS 开发模式将 ICNS 嵌入可执行文件。仅更新图片、运行 `cargo check` 或前端构建不足以确认生效；`build.rs` 必须追踪 `icons` 目录，并通过 `cargo build` 验证新 ICNS 已嵌入程序。

## 云盘写操作必须走 panServerUri（`/pan/v1`）

- **现象**：`/openapi/file/delete`、`/file/mkdirs`、`/file/move`、`/file/copy` 返回 `400 app.ex.666`「您当前使用的客户端版本需要升级」，而 `file/list`、`file/info` 等读接口正常。
- **原因**：旧 openapi 写接口已退役；改 `appVersion`/`Pan-Version`/`appId`/UA/IP 等请求头均无效，不是参数问题。
- **做法**：目录与写操作改走 `panServerUri`（`https://pan.bingolink.biz/pan`）的 `/v1/directories/*`、`/v1/files/*`；`access_token` 放 query。个人/团队/部门/公开文档的 `dirId` 分别是 `CurrentUserId` / teamId / orgId / classId。该接口与「群聊 → 任务与文档 → 团队文档」相同。
- **参数坑**：文件与目录的写接口参数不统一——删除目录是 query `dirId`，删除文件是 JSON `{ids:[fileId]}`；重命名目录 `{dirId,name}`，重命名文件 `{id,name}`；移动目录 `{dirId,targetParentId}`，移动文件 `{ids:[fileId],targetParentId}`。文件接口传错字段会报 `Parameter parsing failed` 或 430004。

## 云盘上传走对象存储 + share/document

- 官方磁盘上传走本地 Go 服务或 `/v1/sign/upload`，签名 URL 指向 `zs3.yuexiu.com`（内网域名，当前网络不可解析）。
- 复刻版改用与聊天附件相同的存储链路：`POST {storeUri}/store/putFile?module=message&security=0` 拿 `r.fileId`，再 `POST {storeUri}/v2/{fileId}/share/document` 表单提交 `id` + `dirId`，文件即出现在目标文档目录。
- `share/document` 必须用 `application/x-www-form-urlencoded`；JSON 会返回 `api.params.invalid`（HTTP 仍是 200，需解析 body 的 `code`）。

## 执行命令前固定工作目录

- 仓库根目录与 `YX/` 的相对路径不可混用：在 `YX/` 执行命令时，文件路径应为 `src/...`、`scripts/...`，不要再加 `YX/` 前缀。
- 编辑与验证分开执行，并给每次命令显式指定工作目录；`pnpm build` 和前端回归脚本统一在 `YX/` 运行，避免生成嵌套目录或在根目录找不到脚本。
- 并行子任务也必须独立确认工具调用的工作目录，不继承另一个任务最近使用的目录；命令路径按本次明确指定的 `workdir` 编写。

## 待办动作解析与禁用状态

- 消息中的「查看待办」按用户要求直接打开该条详情，不照搬官方的列表入口。没有直链或条目 ID 时，在后台按来源与完整标题唯一匹配；同名歧义时明确提示，不能随意打开第一条。
- 官方待办的 `action` 解析兼容 JSON 和对象字面量，不能仅用 `JSON.parse`；接口已返回对象时也应直接解析其 `pc` / `android`。对象字面量使用 JSON5 数据解析，不复制官方的 `eval` 回退。
- 仅以标准 JSON 字符串作为模拟响应，会漏掉「列表加载成功、打开按钮却被禁用」的问题。离线回归需覆盖对象、JSON、对象字面量、真实及字面量换行，并检查列表项最终能生成地址。
- 缺少可用链接时显示原因；不要只把按钮置灰，让用户无法判断是数据缺失还是功能故障。离线回归通过不代表生产 CAS 链路已验证。
- 待办查询与 SSO 建会话的 query 凭证需在每次请求时生成；401 刷新后同时更新请求头和 `access_token` 参数，不能重用带旧 token 的 URL。失败提示应区分详情查询、登录票据兑换和浏览器打开阶段，并隐藏请求地址中的凭证。
- `plugin-opener.openUrl` 已调用系统默认浏览器；浏览器没出现也可能是前置 CAS 请求失败。已解析出详情地址时，自动登录失败应降级为外部打开原始详情，并提示可能需要登录，不能让票据错误阻断打开页面。
- 通知指定分类中已唯一匹配时立即使用该详情，不再强制查询其他分类；仅在找不到时回退到待阅／已办。离线回归应覆盖「待办已找到、后续无关接口返回 HTTP 500」的阻断场景，接口错误需标明具体路径。

## 待办 CAS 免登录在本部署不可行

- 现象：按官方 `create_session → TGT → POST {casTicketUrl}{TGT} → login?token=ST` 实现后，点击「查看待办」只弹「自动登录未完成」。
- 实测：`oauth2/authorize` 只有用 `Basic clientId:clientSecret` 才成功（Bearer 必 401）；但返回的 token 域固定是 `www.bingolink.biz` 与 `linksso.yuexiu.com`，与 `/jump/cache` 给的 `casUrl`（`sso1.yuexiu.com` / `sso1.yuexiuproperty.cn`）不一致，官方 `getAppCookies(casHost)` 同样取不到值。
- 实测：两套 `casTicketUrl` 拿 JWT 当 TGT POST 都是 401；直接 `POST https://sso1.yuexiu.com/cas/v1/tickets` 返回 `Restlet-Framework` 的 400（未按 Apereo 默认方式开放 REST）；`{casUrl}/login?token=<JWT>` 的 `#STAUTHENTICATE#` 只认真实 ST，JWT / `oauth2/logintoken` 全部回「验证ST票据失败」。
- 做法：只在 token 域与 `casUrl` 主机匹配时才尝试兑换，避免发注定 401 的请求；否则直接打开该租户的 `{casUrl}/login?service=<详情>`，由浏览器复用已有 CAS 会话。整段自动登录最多等 4 秒，失败不阻止打开，也不要再复现 TGT 方案。

## 待办直接外部打开优先

- 用户已明确放弃客户端 AccessToken／CAS 免登录。解析出详情地址后立即用系统浏览器打开原始链接；不再查询 CAS 配置、创建 SSO 会话、兑换票据或预先跳转认证页。此前免登录与降级策略仅为历史记录，不应恢复。

## 卡片结构与业务数据必须分开处理

- 自适应卡片中的图片转换、过期动作禁用仅遍历 `body/items/columns/images/actions/card/selectAction/inlineAction` 等已知结构字段，不遍历 `Action.Submit.data`、`params` 或输入值。业务数据也可能包含 `type/url/actions`，通用递归会悄悄改坏提交参数。
- 卡片查询与提交都要检查 HTTP 200 中的业务失败；刷新失败时保留原内容并禁用嵌套动作。回归同时覆盖嵌套布局、失败响应以及与卡片字段同名的业务数据。

## 消息确认必须接受迟到成功并保持幂等

- 确认超时结束重试后仍保留消息 ID 与本机对象的关联，迟到的成功回执可以纠正超时失败。已确认成功是单调终态，后来的失败回执不能反转它，重复成功不能再次执行“完成提醒”等副作用。
- 重试始终复用原消息 ID；普通消息与 95 阅读确认均保存待确认状态，断线后挂起，在重连鉴权和离线同步完成后恢复。服务端明确拒绝时不自动反复发送。
- 缓存最近消息的数量上限不能淘汰仍待确认或失败待重试的消息；打开过的阅后即焚消息须持久化销毁状态，重启不能复活正文。

## 异步任务必须绑定发起时的账号会话

- 下载、媒体租约和上传完成后的发送都核对发起账号；401 刷新前后、分片写入前后及租约后续 Range 请求不能借用新账号凭据。退出只取消对应账号的活动分片，保留已保存成品。
- token 刷新按账号与 refreshToken 合并并发请求，写回前再次核对二者，旧响应不能覆盖新登录。IM 的刷新 Promise 回调及后续延迟重连定时器都检查会话代数；只检查第一层回调仍会让旧定时器干扰新连接。

## 回执名单快照不等于当前群成员

- 发送时名单快照与之后查询的参考名单分开保存，不能用当前群成员覆盖历史接收人。只有分页去重数量与已核实总数一致才标完整；未知总数或部门范围必须明确说明。
- 超时、账号切换和清理应阻止后续分页请求，不能只丢弃最终响应。尚未收到回执只能表示本机未收到确认，不能当成服务端判定的“未阅读”。

## 合并转发也要递归清理本机状态

- 顶层消息、嵌套记录和引用快照都只能携带协议字段，不得把 `__delivery`、`__error`、`__sent` 等本机状态放进明细上传；附件正文与业务参数保持原样。
- `forwardMsgDetail` 的每条内层消息要按原版 `getMultiSelMsgs` 的形态上传：`content` 一律是**字符串**（图片/文件/富文本/卡片等对象先 `JSON.stringify`），并带上 `brief`（`发送人:摘要`）。此前复刻版直接传对象、且省略 `brief`，生产合并转发报 HTTP 400；官方代码与已落库的明细都只出现字符串 `content`+`brief`，排查时不要再改回对象。
- 该接口的失败响应是品高网关的 `{success:false,err:…}`（如「参数缺失！Required String parameter …」）。`postForm` 必须把 `err` 一起带出来，否则界面上只剩「HTTP 400」，看不到真实原因。
- 内层卡片的会话身份来自内层原消息，个人、群聊和服务号按真实 `from_type/to_type` 区分；不能借用外层接收会话，也不能把服务号默认为个人。

## 大文件上传不能把文件内容拼进 WebView 的请求体

- **现象**：聊天窗口发送 600MB+ 文件，进度条停在「上传中 · 0%」，随后界面卡死，`tauri://localhost` 进程 CPU 100%。
- **原因**：XHR 上传一失败就回退到 `@tauri-apps/plugin-http` 的 `fetch`，而它的实现是 `await req.arrayBuffer()` 后 `Array.from(new Uint8Array(buffer))`——把整个 body 变成「一个字节一个 JS 数字」的数组再走 IPC。600MB 就是 6 亿个元素，WebView 进程内存暴涨 + 主线程长时间 GC，表现为卡死。
- **另一个坑**：`invoke` 若把分片塞进普通对象参数（`{ data: Uint8Array }`），`processIpcMessage` 同样 `Array.from` 化成数字数组；必须用 `invoke(cmd, uint8, { headers })` 的原始字节通道，且 CSP `connect-src` 要放行 `ipc:`，否则自定义协议 IPC 失败会整体退化成 JSON 字符串。
- **做法**：`src-tauri/src/store_upload.rs` 提供 `store_upload_begin/chunk/commit/cancel`：前端 `file.slice()` 按 8MB 分片写临时文件，Rust 用 `reqwest` 从临时文件流式发 multipart（`Part::stream_with_length` 保证 Content-Length），进度经 `Channel` 回传。内存与文件大小无关；上传成功/失败都 `store_upload_cancel` 删临时文件，启动时清理残留。官方客户端也是走本机 Go 服务读文件，而不是浏览器直传。
- **验证**：`cargo test store_upload` 用本地假存储服务校验 multipart 字段（`file/fileName/size`）、`Content-Length`、Bearer 头与正文完整性；`pnpm build` 只做类型检查，抓不到这类运行时卡死。

## 「团队文档」列表要认新文档模块，不是旧云盘团队

- **现象**：复刻客户端的「云盘 → 团队文档」只有 10 个团队，原版能列出 40+ 个。
- **原因**：原版 5.2.97 的 `imlayout.tab` 含 `Document`，`homeHasTab("Document")` 为真，云盘实际走新文档模块 `link-module-document`；它的团队文档是「正式团队群空间」，数据来自 `{taskUri}/v1/group/formal/page?scope=1&isCount=true`，按 `offset/limit` 分页。旧云盘 `/openapi/team/list?filter={"onlyMember":true}` 只返回单独创建的云盘团队，和群空间不是同一批数据。
- **做法**：团队文档统一用 task 接口拉全正式团队群，条目 id 用 `groupId`，目录内容仍走 `panServerUri /v1/directories/{groupId}/items`。不要再用 IM 最近会话（`/emb/sessions/latest`）推导团队文档，它只包含有消息往来的群，也不要再保留重复的「群文档」入口。
- **部门/个人/公共**：部门列表用 `panServerUri /v1/principals/departments`（实测 4 个），旧 `/openapi/org/list?filter={"fileNotEmpty":true}` 只有 3 个，会漏掉仍有文档的上级部门；个人根目录 id 取自 `principals/info` 的 `rootId`（实测等于 `CurrentUserId`）；公共文档分类仍可用 `/openapi/public/list_class`，导航项与名称的原版来源是 `/v1/space/menu`。
- **排查**：先看原版 `web/config.json` 的 `imlayout` 是否启用 `Document`，再对照新模块 bundle 里 `getAllSpace` / `groupsList` 的接口，避免继续在旧云盘接口上找原因。

## 团队文档数量仍偏少：taskapi 忽略 pinToPan，要补 uam 的云盘可见空间

- **现象**：换成另一个账号（非群主、只被授权了部分团队文档）后，团队文档只有 23 个，官方能看到 30+，云盘里创建的「团队空间」一个都不出现。
- **原因**：`{taskUri}/v1/group/formal/page` 会忽略 `pinToPan`，实际只返回「我加入的正式群」；云盘里用「团队空间」模板创建的空间、以及别人 Pin 到云盘/授权给我的团队，成员关系上查不到，taskapi 就漏掉了。`{uamApiUri}/v3/groups/formal/page?scope=1&isCount=true&pinToPan=true` 才返回「云盘可见的团队文档空间」（含 `typeName=团队空间` 与 `memberRole=0` 的被授权团队）。
- **实测**：账号 A taskapi 43 / uam-pin 34 / 并集 51；账号 B taskapi 23 / uam-pin 33 / 并集 37（差的 14 个里 5 个是团队空间、9 个是被授权的团队协作群模版）。两个接口结果互不包含，`pinToPan=false` 的 uam 结果与 taskapi 一致。
- **做法**：`listTeamSpaces()` 先拉 taskapi，再用 `uamApiUri /v3/groups/formal/page?pinToPan=true` 追加并按 `groupId` 去重；uam 失败只告警，不影响主列表。不要只换成 uam（会丢掉 17 个未 Pin 但我加入的群）。

## macOS 分发包必须整体 codesign，否则下载后报「已损坏」

- **现象**：CI 打出的 dmg 装到 `/Applications` 后双击提示「“YX.app”已损坏，无法打开。你应该将它移到废纸篓」，右键「打开」也不给机会。
- **原因**：没有签名身份时，`pnpm tauri build` 只保留链接器自动加在可执行文件上的 ad-hoc 签名（`flags=adhoc,linker-signed`、`Info.plist=not bound`、`Sealed Resources=none`），bundle 的 Info.plist 与资源没有 seal，`codesign -v --deep --strict` 直接报 `code has no resources but signature indicates they must be present`。这不算「未识别开发者」（那种还能去隐私与安全性里放行），macOS 判定为签名损坏，所以只给「已损坏」。
- **做法**：打包时设 `APPLE_SIGNING_IDENTITY=-`（Tauri 用 `-` 表示 ad-hoc）。它会在生成 dmg 之前先签主程序、再签整个 `.app`，得到 `Identifier=com.tom.YX` 和完整 seal。校验要 `hdiutil attach` 看 dmg 里的 app——`--bundles dmg` 打完会删掉 `bundle/macos/YX.app`，直接查那个路径是空跑。
- **遗留**：ad-hoc + 未公证仍过不了 Gatekeeper 的「已识别开发者」检查，首次打开要在 系统设置 → 隐私与安全性 里点「仍要打开」；已经下发的坏包可以 `xattr -cr /Applications/YX.app` 解除隔离后启动。要去掉这一步只能上 Developer ID 证书 + `APPLE_ID`/`APPLE_PASSWORD`/`APPLE_TEAM_ID`（Tauri 自动公证）；那时装 TMSDK 的运行时重签不能再写死 `--sign -`，否则外层签名会降级成 ad-hoc。

## 会议组件切分：打包要落 tar 再压，装回 app 必须整体重签

- **压缩**：`tar -cf - … | zstd -19` 比先 `tar -cf package.tar` 再压大 **9%**（129 MB vs 118 MB）。管道喂给 zstd 时它不知道输入总长度，会按块切窗口。分发包固定用「tar 落文件 → zstd -19 → 删 tar」。
- **落位**：TMSDK 只能装回 `YX.app/Contents/Frameworks/TMSDK.framework`（124 处 `LC_RPATH` 写死 `@executable_path/../Frameworks`），所以「装组件」= 改 app 包 = bundle seal 失效，必须 `codesign --force --sign - --options runtime --entitlements Entitlements.plist` 重签外层 app；嵌套框架的腾讯签名保持原样，`--deep --strict` 能过。
- **校验锚点**：来源可信只看腾讯 `TeamIdentifier=5PMRFKHZTP`，压缩包的 sha256 只做记录（截断包解压后 `codesign --deep --strict` 必然失败）。签名校验要在**解压到临时目录之后、落位之前**做。
- **更新丢失**：覆盖安装 app 会整体换掉 `Contents/Frameworks`。组件包留档在 `app_cache_dir/components/`，进会议时用同一安装器本地回装（约 2–4 秒）；不要在启动时无条件回装，那是给从不开会的人白占 355 MB。
- **默认地址**：`components.json` 提供 URL，启动时种子进 `settings`，同时在 `schema_meta` 记一份种子值——库里等于种子值说明用户没改过，换版本可跟随；用户改过就永不覆盖。
- **下载**：GitHub 在国内代理下 TLS 握手约两成概率被掐断（`client error (Connect)：connection closed via error`），必须重试 2–3 次；`reqwest::Error` 的 `Display` 只有「error sending request」，要把 `source()` 链拼进错误文案才有排查价值。
- **半截包要续传**：组件包 118 MB，重下代价太高。缓存目录固定留一份 `.download.part`（来源 URL 记在同名 `.json` 里，换地址就不续），按 `Range: bytes=<已有长度>-` 接着拉；服务器回 416 且 `Content-Range` 的总长等于本地长度就说明上次其实已经下完，直接用；服务器不认 Range 回 200 时截断重写。老版本遗留的 `.download-<pid>.part` 会被认领改名。只有解压阶段报错（包本身坏了）才丢掉半截包，取消/签名不符/落位失败都留着，省一次下载。
- **解压不能调系统 tar**：macOS 的 `/usr/bin/tar`（bsdtar）没链 libzstd，遇到 `.tar.zst` 会去 `PATH` 找外部 `zstd`，报 `Can't initialize filter; unable to run program "zstd -d -qq"`。app 由 Finder/launchd 启动时 `PATH` 只有 `/usr/bin:/bin:/usr/sbin:/sbin`，Homebrew 的 zstd 不在其中；而干净机器根本装不了。安装器用 `zstd` + `tar` crate 在进程内解码（保留权限位与符号链接，`..` 路径直接拒绝）。

## 历史消息翻页不能依赖 skip

- **现象**：回复详情一直提示「历史尚未全部扫描」并报「服务端历史分页未推进」，只能识别到 1 条回复。
- **原因**：`GET {embQueryUri}/get/history/date` 的 `skip` 在服务端无效（传 0 与非 0 返回同一页）；原实现固定 `dateTime` 递增 `skip`，第二页必然拿到重复页。
- **做法**：`dateTime` 是毫秒时间戳且为**含上界**，翻页要把 `dateTime` 退到上一页最早一条 `send_time`（含）再查，按 `msg_id` 去重；同一毫秒消息多于一页且服务端忽略更早上界时，退一毫秒强制前进并结束，不要再抛重复页错误。回归脚本 `YX/scripts/check-history-pager.cjs`。

## 「我的应用」是个人桌面，不是 `es/authorized` 列表

- **现象**：按 `{appApiUri}/es/authorized?terminalType=4` 平铺出来的应用和原版对不上（本账号 56 个 vs 原版桌面 26 个），点开还会在应用里要求重新登录。
- **原因**：原版「应用」页读的是用户自己维护的应用桌面：`GET {appApiUri}/v2/desk/list` 拿桌面，`GET /v2/desk/{deskId}/details` 拿文件夹与应用；`es/authorized` 只是「全部可授权应用」的目录来源（消息右键、搜索结果）。桌面应用的 `href` 实测全为 `null`，真实地址在 `deployTemplateDescription` 的 `urlParams`/`otherParams`，必须复刻官方 `getFormatHref`（含 `uam` 前缀替换、`{web}`/`{analysisstatic}` 占位符、非 http 补 `http://`）才能打开。
- **添加/移除**：都是 `POST {appApiUri}/v2/desk/app`，添加体 `{deskId, apps:[{appId}]}`（可选 `folderId`），移除再加 `folderId` 与 `isDeleted:true`；「全部应用」的分类与搜索走 `escategory/get`、`escategory/{id}/appItem?deskId=`、`escategory/{关键词}/search`。
- **别再换成移动端授权列表**：一度把「全部应用」改成 `/v2/es/authorized?terminalType=1`（手机端目录），结果会议这类地址是 `[OpenApp] appCode=linkMeeting` 的客户端动作应用在手机端没有 PC 地址，按名称去 `terminalType=4` 找 PC 版本又对不上，统一误报「该应用仅支持移动端打开」。原版桌面端只认 `escategory` 这套 PC 目录；`[OpenApp]`/`[StartWeMeet]`/`[JoinWeMeet]` 要路由到会议模块，其余 `[OpenApp] appCode=` 用 `esapp?terminalCode=1&code=` 回查地址。
- **免二次登录靠 Cookie，不是靠 code**：只把窗口导航到 `{ssoUri}/oauth2/authorize?...&login_token=<票据>` 时，服务端确实 302 到应用并带上 `code`/`openid.ex.service_ticket`，但实测大部分应用仍跳登录页——应用真正认的是自己的 SSO（如会议一体化的 `config.json` 里 `oauth2.serverUrl=https://linksso.yuexiu.com`），它去校验会话时没有 Cookie 就判未登录。原版的做法是 `GET {ssoUri}/oauth2/authorize?client_id=link_desktop&response_type=create_session&redirect_uri=<ssoUri>&logout_uri=&responseJson=true&access_token=<AT>`（Basic 认证头），返回 `tokens[]`（实测两条：`www.bingolink.biz` 的 `auth_token_saaslink_sso_cookie`、`linksso.yuexiu.com` 的 `auth_token_yuexiu.linksso_cookie`，均 HttpOnly、path=/），由原生层写进 WebView 的 Cookie 仓库再加载应用。Tauri 里用 `Webview::set_cookie`（wry 走 `WKHTTPCookieStore`，能写 HttpOnly），所以建窗、写 Cookie、导航都放 Rust（`src-tauri/src/app_window.rs`），窗口先挂 `about:blank`，Cookie 写完再 `navigate`，否则应用会先判未登录。系统浏览器设置不了 Cookie，仍只能用 login_token 桥兜底。
- **坑**：`http://{web}/xxx` 这种写法在官方只替换开头一个占位符（`^\$?\{...}`），实际拼不出合法地址；复刻时先去掉占位符前的 `http://` 再替换。哈希路由应用（`.../#/path`）追加参数要按官方 `UrlAddParam` 规则接在 `?`/`&` 后面，不要用 `URL.searchParams`（会把参数塞到 `#` 之前，应用读不到）。

## 集团 CAS 应用（E-HR、主数据）要 CASTGC，linksso Cookie 对它们无效

- **现象**：`create_session` 的 linksso Cookie 写进 WebView 后，`link.yuexiu.com` 系应用都能免登录，但 E-HR、主数据仍停在 `sso1.yuexiu.com/cas/login`。
- **原因**：这些应用走集团 CAS（`sso1.yuexiu.com`），和 linksso OAuth 是两套会话。实测把 `login_token` 桥、`code`、`openid.ex.service_ticket` 喂给 `ehr.yuexiu.com/ehrAuthService/sso` 都会被无视并 302 回 CAS 登录页；原版桌面端也没有任何 CAS 处理代码。
- **打通点**：linksso 与 CAS 共用同一套扫码会话（`casSessionManager/qrcode` 的 key 空间）。用桌面端 `loginTicket` 代替「手机扫码人」，就能静默走完 CAS 扫码登录：
  1. `GET https://ssoser.yuexiu.com/casSessionManager/qrcode/GetQRCodeUUID?t=` → 纯文本 32 位 key；
  2. `POST https://linksso.yuexiu.com/qrcode/create`，表单 `key` + `loginTicket` → JSON 带 `nonce`；
  3. `POST https://linksso.yuexiu.com/qrcode/confirm?key=&nonce=` → `{"status":1}`，CAS 侧 `Check?key=` 同步变成 1；
  4. `GET https://ssoser.yuexiu.com/casSessionManager/qrcode/Await?key=` → `loginTicket`（CAS 票据，异步落库，可能要轮询几次）；
  5. `GET .../qrcode/LoginAuthorize?redirect_uri=<encode(sso1/cas/login)>&response_type=id_token&login_token=<上一步>` → **单引号 JS 对象**（不是 JSON）`{idToken, username}`，idToken 约 5 分钟过期；
  6. `POST https://sso1.yuexiu.com/cas/v1/tickets`，表单 `username=<username>&password=#QRCODE#<idToken>` → `201` + `Location: .../cas/v1/tickets/TGT-xxx`（正文 `form action` 里也有同一个地址）。
- **用法**：把 `TGT-...` 当作 `CASTGC` Cookie（domain `sso1.yuexiu.com`、path `/cas/`、Secure、HttpOnly）写进应用窗口，应用跳 CAS 时直接 302 回 `service?ticket=ST`。实测 E-HR 落 `EHR_TOKEN`、主数据落 `mdm` 会话，都不再要密码。
- **坑**：`#QRCODE#` 前缀是 CAS 登录 webflow 的约定；标准 CAS REST 用同一前缀也能过认证处理器。`/cas/v1/tickets` 用 OAuth JWT 当密码是 400，必须是 `#QRCODE#<idToken>` 或真实密码。Cookie 属性按 CAS 自己下发的写：domain `sso1.yuexiu.com`、path `/cas/`、Secure、HttpOnly。
- **边界**：系统浏览器写不了 Cookie，只能人工登录；TGT 30 分钟内复用（`app-desk.ts` 的 `casTgt`），过期或换账号后重开窗口会重新换一次。

## 检查更新报「Could not fetch a valid release JSON」先看发版时序，不要先改客户端

- **现象**：设置里点「检查更新」报错 `Could not fetch a valid release JSON from the remote`，但浏览器/curl 能拉到 `releases/latest/download/latest.json`。
- **原因**：这句是 `tauri-plugin-updater` 的 `Error::ReleaseNotFound`，条件是端点返回**非 2xx**（网络/TLS 失败会另报 reqwest 错误）。Release 一旦被 build job 公开就成了 `releases/latest`，而 `latest.json` 要等 `manifest` job 跑完才挂上去，中间这几分钟端点就是 404；任一平台打包失败导致 `manifest` 被 skip 时，这个 404 会永久存在。
- **做法**：CI 改「草稿 → 发布」两段式（build job `draft: true`，manifest job 挂完清单再 `draft: false`），`releases/latest` 永远只在清单就绪后才切过去；客户端把该文案译成「暂时无法获取更新信息，请稍后重试」，原文只打控制台。
- **排查顺序**：先看 `gh run list` / Actions 里 build 与 manifest 的时间差、`releases?per_page=5` 的 asset `created_at`，再看本机网络。curl 通 ≠ 客户端当时通。

## 已发布的 SQLite 迁移版本号不能再往里加列

- **现象**：邮件同步报 `table mail_messages has no column named thread_index`，但代码里明明有 `ALTER TABLE ... ADD COLUMN thread_index`。
- **原因**：`mail.db` 的 v6 迁移最初只加 `threaded`，跑过一次后 `user_version` 已是 6；后来需要 `thread_index` 时直接改 v6 的语句，版本号没变，`if version < 6` 不再成立，列永远加不上，写入直接失败。
- **做法**：迁移以发布过的版本号为界只增不改；需要补列时新开版本（如 v7）并用 `PRAGMA table_info` 检查列是否存在再 `ADD COLUMN`（SQLite 没有 `ADD COLUMN IF NOT EXISTS`），让「版本已打标但列缺失」的库自愈。
- **自测**：加一个用旧 schema + 新 `user_version` 建库、再跑 `migrate` 的单测，断言缺的列被补上、版本号前进。

## Coremail 不支持 IMAP MOVE，且 EXPUNGE 后 UID SEARCH 有可见性延迟

- **现象**：`mail_move` 直接调 `uid_mv` 报 `BAD command not support`；降级 COPY + `\Deleted` + `UID EXPUNGE` 返回 OK，但同一条连接里 `UID SEARCH ALL` 仍能看到刚删的 UID。
- **原因**：Coremail 的 `CAPABILITY` 只广告 `IMAP4REV1 XLIST SPECIAL-USE ID LITERAL+ STARTTLS APPENDLIMIT=20971520 UIDPLUS`，没有 `MOVE`；`UID EXPUNGE` 在当前会话的 SEARCH 视图里有延迟，重连后立即正确。`SELECT` 返回的 `EXISTS` 对刚 COPY 过的文件夹也可能短暂为 0，但 `UID SEARCH` 正常。
- **做法**：移动前先读 `CAPABILITY`，有 `MOVE` 才用 `UID MOVE`，否则固定 COPY + `\Deleted` + `UID EXPUNGE`（`UID EXPUNGE` 失败再退回全文件夹 `EXPUNGE`）。验收/自测不要在同一条连接里断言删除生效：操作后 `logout`，新连接再 `SELECT` + `UID SEARCH` 确认；也不要只信 `SELECT EXISTS`，它对新建/刚写入的文件夹会短暂报 0。真实演练见 `mail.rs` 的 `live_move_delete_in_temp_mailbox`（默认 `#[ignore]`）。

## 用 macOS Accessibility 自动点验 Tauri WebView 的注意点

- **窗口可能“存在但拿不到”**：重启后 `System Events` 一开始 `count of windows` 为 0，用 `AXUIElementCreateApplication(pid)` 直接读 `AXWindows` 也是 0；窗口真正挂好后再读即可。托盘/隐藏逻辑下不要用「0 窗口」判定应用没启动。
- **用 Swift + `AXUIElement` 而不是 AppleScript 深路径**：WebView 层级深且会随页面切换变化，内联长路径很容易 `-1719/-10003`；写一个小工具按 role/title/description 递归找元素，稳定得多。AppleScript 里 `row` 是保留字，变量不要叫 `row`。
- **AX 树只暴露部分文本**：邮件列表行通常只有发送人/时间，主题在更深层或被合并；`AXStaticText` 的 `AXValue` 往往是实际文案，`AXTitle` 为空。
- **HTML `<select>` 不能靠 `AXValue` 赋值**：`AXPopUpButton` 的 `AXValue` 可写但不会生效；要先对控件做真实鼠标点击（`CGEvent`）展开菜单，再对 `AXMenuItem` 执行 `AXPress`，最后点「移动」等提交按钮。`AXMenuItem` 需要单独一次点击，不会自动提交表单。
- **二次确认按钮有时限**：删除确认 3 秒过期，必须在同一条命令里连续点「删除 → 确认删除」，分两次工具调用通常来不及。

## Coremail CalDAV 实测坑（Stage 2）

- **`If-Match` 不可用**：对已有事件带 `If-Match: "<etag>"` 的 PUT/DELETE 会被 nginx 回 `412 Precondition Failed`，前端表现为 403 + HTML 错误页。只能不带条件头做最后写入胜出；新建可用 `If-None-Match: *`。
- **重复 `Content-Type` 会被 WAF 拦成 403**：PUT 请求同时经 `extra` 头和 body 的 `content_type` 参数设了 `Content-Type`，线上就出现两个同名头，Coremail WAF 回 `403 Forbidden`（HTML 页，底部 `Request ID: waf_transaction_id`）。客户端只设一次即可；同一个头在 `reqwest` 里用 `.header()` 是追加不是覆盖。
- **集合列表有缓存**：PUT 成功后立刻 `GET` 单事件是 200、单资源 `PROPFIND` 也有 etag，但集合 `PROPFIND Depth:1` 可能暂时看不到新 href。同步删除必须加宽限期（本项目 600 秒），否则刚建的事件会被下一轮“对齐删除”掉。
- **`calendar-multiget` 可用，`calendar-query + time-range` 不可用**：增量同步用 `ctag` + 每事件 `etag`，只对变化 href 发 multiget，不要按时间窗查询服务端。
- **Cookie 亲和**：前置代理按 `tgw_l7_route` 做后端亲和，写请求要复用发现阶段的 Cookie；新连接只读可能正常，写会随机 500/404。
- **重复 DTSTART**：Coremail 可能给同一个 VEVENT 写两条 DTSTART（一条 1970 占位、一条真实 TZID）。解析时按“后出现的覆盖前面的”，并允许 DTSTART 重复。

## 用 Accessibility 填 Chromium 表单的坑

- **`AXValue` 写不进去不等于失败**：`AXDateTimeArea`（HTML `input[type=date/time]`）执行 `AXUIElementSetAttributeValue(kAXValue)` 返回 0，但值不变；日期/时间要先用 `AXPress` + `AXFocused=true` 聚焦，再模拟键盘，或改用“点日期格子预填”的方式绕开。
- **写 AXValue 会写到当前焦点元素**：对未聚焦的输入框设 `AXValue`，值可能落到别的已聚焦输入框（本次表现为地点写进了主题）。正确顺序是：先 `AXPress` 目标输入框，再 `AXFocused=true`，再 `AXValue`；每步之间留 100–200ms。
- **按钮 `contains` 匹配会误点**：事件卡片的 accessible name 里含主题，按“删除”“取消”做 contains 会先命中卡片或“已取消”事件。自动化工具应优先精确匹配 `AXTitle`，找不到再退回 contains。
- **二次确认计时器**：删除“确认”只有 3 秒，必须在同一条脚本里连续点击两次，跨工具调用通常已过期。

## Coremail 企业通讯录（`oab:*`）只能靠内嵌 WebView 拿会话

- **现象**：`POST https://mail.yuexiu-finance.com/coremail/oab:getDirectories` 是 404；改成
  `/coremail/s?func=oab:getDirectories&sid=<sid>` 只带 `Coremail.sid` 又返回
  `FA_SECURITY: Cookie not matched!`（HTTP 202）。用 Chrome 复用整份 Cookie 能通，但会话一过期就
  只能报 `FA_INVALID_SESSION`，看不出是过期还是协议错。
- **原因**：端点是 Coremail 的通用 RPC 网关（`?func=` 指定方法），网关要求**完整 Web 会话
  Cookie**（`Coremail.sid`、`uid`、`JSESSIONID`、`tgw_l7_route`、`X-BackEndCookie` …），
  少一个就判 `FA_SECURITY`。`uid` 的值是 URL 编码的邮箱（`%40`），解码后才能当账号标识。
- **做法**：`sid`/Cookie 是 HttpOnly，页面 JS 读不到，浏览器外也拼不出。所以开一个**内嵌
  WebView 窗口**让用户登录一次网页版邮箱，Rust 侧 `WebviewWindow::cookies()`（wry 走
  `WKHTTPCookieStore.getAllCookies`）整份读出，之后所有 `oab:*` 请求都在 Rust 里用 `reqwest`
  发（不进前端、不用加 capability 白名单）。请求头照探测脚本：`Accept: text/x-json`、
  `Content-Type: text/x-json; tz="Asia/Shanghai"`、`Referer: .../coremail/XT/index.jsp?sid=`。

## Tauri 的 `cookies()` 挂在 webview 上，窗口一销毁会话就没了

- **现象**：会话窗口第一次关闭后 `oab_status` 立刻变 `closed`；`destroy` 后再想读 Cookie 无从读起。
- **原因**：`WebviewWindow::cookies()` / `cookies_for_url()` 是 webview 的方法，没有「拿 AppHandle
  读 WebKit Cookie 仓库」的公开 API；窗口销毁 = webview 销毁。
- **做法**：会话窗口的 `CloseRequested` 里 `prevent_close()` + `hide()`，并加
  `background_throttling(BackgroundThrottlingPolicy::Disabled)` 让隐藏后页面心跳继续跑；
  只有「退出会话」才 `destroy()`。冷启动后由于没有窗口，状态只能是 `closed`，但 Cookie 在
  WebKit 仓库里是持久的，点一次「登录」会直接落到已登录首页。
- **验收技巧**：WKWebView 的 Cookie 存在 `~/Library/HTTPStorages/<bundle-id>.binarycookies`，
  **不加密**（与 Chrome 的 v10 不同）。`scripts/coremail-probe/oab_rpc_probe.py --from-app`
  就靠解析它来复验「应用内登录得到的会话」，不用碰钥匙串。
  binarycookies 格式：`cook` + 页数（大端）+ 每页大小（大端）+ 每页（cookie 数 + 偏移表，
  小端），每条记录里 domain/name/path/value 是相对记录起点的偏移 + NUL 结尾字符串。

## Coremail 自动登录：用系统钥匙串密码在隐藏 WebView 里填表

- **前提**：YX 登录时 `bindLoginPassword` 已把邮箱密码写进系统钥匙串（`mail_save_password`），
  Rust 侧 `mail::resolve_password(email, None)` 能取到；账号就是 `deriveMailAccount` 的
  `<登录名>@yuexiu-finance.com`。没保存过密码就只能回退手动窗口。
- **做法**：`oab_auto_login` 建一个**隐藏**的 `oab-session` 窗口，循环 `eval` 一段填表脚本
  （`#uid` / `#password` / `#fakePassword` 赋值后点 `button.j-submit`），页面自己走 SM2
  加密提交；检测到 `Coremail.sid` Cookie 后再 `oab:autoMatch` probe 一次，成功就隐藏窗口。
- **坑 1：登录页首次访问只设 `tgw_l7_route`，没有 `Coremail.sid`**。所以「`read_jar` 能
  读到 `Coremail.sid`」就是登录成功的可靠信号，不会在填表前误判。
- **坑 2：必须等 `document.readyState === 'complete'` 再点**。Coremail 的登录按钮事件由
  bundle 脚本在 `ready` 里绑定，页面没加载完点击无效；而 `__oabAutoLogin` 标志一旦置位就
  不会重填，会卡死。
- **坑 3：probe 失败要区分**。`FA_NEED_VERIFY_CODE` 是二次验证（立刻亮窗口）；其余
  （重定向中途 / 网络）先当「还没好」，同一份 sid 不重复打服务端，超时再亮窗口。

## 组织树与搜索的接口形状（别按直觉改）

- `getDirectories` 的 `depth` 必须是 6：`depth:3` 只回 746 个节点，6 才有 3865 个（约
  403 KB / 150 ms），耗时几乎不变。
- 树里**没有成员**，成员只能按 `dn` 走 `listEx`（不递归，`start/limit`）。全量镜像就是
  3881 次请求：4 路并发约 2 分钟，落 `contacts.db` 后本地搜索与写信补全都读它，「同步」
  按钮才回源。别把全量同步放进页面加载路径。
- `searchEx` 必须带 `dn` + `recursive`，且没有「全库」模式：组织树有三个并列根目录
  （越秀资本 / 集团通讯录 / 特殊账号），要按根逐个查再合并去重。`searchKey` 是**无效参数**
  （会回一批无关的 `gzf.*` 账号）。
- 返回形状不统一：`searchEx` 回**纯邮箱字符串**数组，`listEx`/`autoMatch` 回**对象**
  （`@id`/`@type`/`email`/`true_name`）。`autoMatch` 的参数是单数 `attrId`，`getDirectories`
  是复数 `attrIds`。
- 会话失效时常返回整张 HTML 登录页（HTTP 200/202 都可能）：非 JSON 响应一律按服务端错误报，
  并把状态码和片段带上，否则只会得到「未知错误」。
- 部门成员 `listEx` 单页上限 200，但 `start` 可用：要按 `start += 200` 翻页并**按邮箱去重**。
  服务端一旦忽略 `start`，翻页会原地返回同一页；用“去重后没有新增”作为停止条件，
  不要只靠 `total`，异常 `total` 会把请求拖死（本项目上限 5000 人）。

## `listEx` 只认 `<根>/<部门 id>` 两段 dn（「只有目录没有人员」就是它）

- 组织树里我们存的是**完整路径**（`b/0141d233…/2ed94c40…`，面包屑与主键都靠它），但
  `oab:listEx` 的 `dn` 只认**两段**：`<根目录>/<部门 id>`，第 7 层的部门也一样。
- 依据：网页版 `X.fe3ef.js` 里的 `ztFmt` —— 递归时把前缀写成 `_.fn([[/\/.*/,'']])`
  （取第一段），所以 `id = 根 + '/' + 子id`，`te()` 再把 `e.id` 当 `dn` 传给 `listEx`。
  按完整路径请求不报错、只回空数组，于是界面上「部门全是空的」，很容易误判成权限问题。
- 现在的做法：`oab::remote_dn(dn, DnScheme::Flat)` 折算；交互式展开时 Flat 空结果再退回
  Full 试一次，全量同步则先用几个叶子部门探测，整轮 0 人就换另一种形状重跑。
- 顺带：`listEx` 的 `returnAttrs` 对象数组、不带 `order`/`condition` 也能拿到人，不要为了
  「跟网页版一致」硬加 `condition: {field:'@type', operand:['XUL'|'XURL']}`（实测会被
  `FA_INVALID_PARAMETER` 拒）。
- 部门 id 在树里不唯一（455 个 id 挂在不同父节点下），所以本地主键必须是 `dn` 全路径，
  不能拿末段 id 当 `listEx` 的部门标识以外的东西用。

## iMIP 入站与 RRULE 展开

- `mail-parser` 的 `attachments()` 会包含 `text/calendar`，但“整封就是日历”的邮件会落在
  `text_bodies()` 里；两个入口都要看，且只把 `trim_start()` 后以 `BEGIN:VCALENDAR` 开头的
  文本当日历，避免把正文里引用的邀请当成入站回执。
- 入站处理放在打开邮件（`mail_body`）时最省事：同步列表只拉 `BODY.PEEK[HEADER]`，不预取正文；
  要在同步时自动处理就必须额外拉全信，成本和阻塞都更高。
- `REQUEST` 导入本地用 `href = imip:<uid>` 临时副本，CalDAV 同步拿到真实 href 后按 UID 清理；
  否则会跟服务端事件重复显示。
- `build_ics` 必须回写 `RRULE`，否则“编辑一次循环会议”就会把系列规则悄悄删掉。
- `RECURRENCE-ID` 的原实例时间要用同一套 TZID 解析，才能和展开出来的实例对齐；
  单次取消（`STATUS:CANCELLED`）应跳过该实例，不能把整条系列标成取消。
- 展开必须同时受 `COUNT`/`UNTIL`/查询窗口约束，并设迭代上限；否则无 `COUNT`/`UNTIL` 的
  系列会把查询拖成死循环。

## IMAP 连接复用

- 池化后命令末尾必须去掉 `session.logout()`：它会主动断开并在服务端登出，池里只剩死连接。
  连接由 `PooledSession` 的 `Drop` 归还，别再手工关。
- 借出前用 `NOOP` 探活最省事：服务端的 idle 超时通常比本地判断短，只按自己设的空闲时间
  判断会拿到“看起来还在、其实已断”的连接；探活失败就丢弃重连。
- 命令失败时不要自动重放动作。错误到业务层已经变成字符串，分不清「业务失败」和「连接断了」，
  重放 `MOVE`/删除可能产生重复副作用；让坏连接在下一次 `NOOP` 时被淘汰即可。
- 密码指纹只用来判断“要不要复用”，不是安全边界，也不落盘；改密码后必须重建会话。

## IMAP 分段取附件

- 分片编号不能自己拍：先 `FETCH ... (BODYSTRUCTURE)`，把叶子按 MIME 文档顺序摊平，
  `multipart` 的第 N 个子部件编号就是 `N`，单部件邮件整体是 `1`；嵌套时逐层拼 `1.3`。
- `mail-parser` 的 `attachments()` 与 IMAP 叶子不是一一对应（内嵌图片、`multipart/related`
  的 inline 部件归类不同）。所以别拿 `index` 直接当分片号，用缓存的附件名去匹配；
  同名多个再按「传输编码后的长度」排序；实在不确定就回落整封下载，不要猜。
- 参数里的文件名可能是 RFC 2047 编码字或 RFC 2231 扩展，直接比较会全部错过。
  借 `mail-parser` 同一个解码器（塞一个假的 `Content-Type` 头再取 `attachment_name()`），
  才能和界面上显示的名字对上。
- 分段取到的是**未解码**的传输编码字节，必须按 `BODYSTRUCTURE` 里的 `transfer_encoding`
  自己解（base64 / quoted-printable）；忘了解就会存出一个带换行的 base64 文本文件。

## 服务端草稿 APPEND

- IMAP 没有「替换」：改草稿只能先删旧副本再 `APPEND`。别存 UID 就完事——一旦本地映射丢了
  就会在草稿箱堆多份。做法是给草稿一个**由本地 id 推导的固定 `Message-ID`**，每次推送先
  `UID SEARCH HEADER Message-ID` 把旧的删掉，映射只当加速用。
- `lettre` 的 `Message::builder()` 不设 `Message-ID` 时会自动生成一个，所以推草稿必须在
  builder 阶段 `message_id(Some(...))` 覆盖；拼好的 `Message` 不能再改头。
- `APPEND` 要带 `\Draft` 标志，否则 Coremail 网页端不会把它当草稿。`\Seen` 一起给上，
  免得草稿箱冒出未读数。
- 删旧副本只用 `UID EXPUNGE`，**不要**退回整文件夹 `EXPUNGE`：别的客户端可能已经给
  其它邮件打了 `\Deleted`，全量清理会连它们一起删掉。服务器不支持就留着标记。
- `imap` crate 的 `append` 不返回 `APPENDUID`，UID 只能 `APPEND` 后自己 `SEARCH` 回来；
  搜不到（服务器不认 `SEARCH HEADER`）时返回 0、不写映射，功能不受影响。

## 离线发件箱

- **不要自动重试发信**。lettre 的 `is_transient()/is_timeout()/is_transport_shutdown()` 只说明
  「结果未知」，服务器可能已经投递；自动重发必然产生重复邮件。只能让用户手动点重试，
  并保留「先查已发送」的提示。
- 队列里存整封信（正文 + 附件本地路径 + 线程头），不要只存一个 draft id：草稿会被改、
  会被删，发件箱必须是一份不会再变的快照。转移进发件箱后要把对应草稿删掉，否则两处都有。

## 邮件 UI 与批量操作

- 全局 `button { background: var(--primary); color: #fff }` 会让所有只写了 `color` 的局部按钮
  继承橙底；`ghost` / `icon-btn` / `draft-remove` / `link` / `back` / `attach-chip` 这类
  看起来「没有背景」的类，必须在自己的 scoped 样式里显式 `background` 和 `padding`，
  否则文字会和底色撞在一起。
- 批量删除只在同一文件夹内合并 UID，别把跨文件夹补齐的会话成员一起删；「清空垃圾箱」
  要服务端 `UID SEARCH ALL` 拿全量 UID，不能只清当前已加载的几页。
- 有回收站时批量删除仍然走「移入 Trash」；只有当前文件夹本身就是 Trash 才打 `\Deleted`
  并 `UID EXPUNGE`，且仍然不要整文件夹 `EXPUNGE`。

## 日历集合与转发

- `calendar_events` 必须按当前选中的集合过滤，否则选择器只是摆设、系统日历里的事件会混进来；
  邮件里临时导入的 `imip:` 副本没有真实集合，过滤时要显式带上。
- Coremail/Exchange 会把「同步问题 / 冲突 / 本地失败 / 服务器失败」也暴露成 CalDAV 集合，
  发现阶段就要跳过；客户端没有安全的删除这些服务端系统集合的接口，隐藏比删除稳。
- iMIP 的 `ORGANIZER` 常只有 `CN`，邮箱在原始 ICS 的 `ORGANIZER:mailto:` 里；判断「是不是
  自己组织的」和转发时保留组织者，都要从原始 ICS 补邮箱，不能拿 `CN` 和登录邮箱直接比。
- 收到的邀请只有组织者能发 `REQUEST`；转发要用独立命令并保留原组织者，不能复用
  「发送邀请」把自己写成组织者。
- **新建事件的 href 必须与 CalDAV 返回的编码一致**：本地按原始 UID 拼成 `.../18f1...@yx.ics`，
  服务端 PROPFIND/MULTIGET 返回 `.../18f1...%40yx.ics`；etag 相同也认不出是同一资源，
  同步后会按两个 href 各存一条，日程里看到两条（`calendar_create` 用路径段编码，同步拿到
  规范 href 后按 UID + 集合清理旧行；`calendar.db` v2 迁移清历史重复）。

## 删除日程 ≠ 撤销会议：iMIP CANCEL 的三个必填项

- **现象**：组织者删除日程后，参会人那边毫无变化，会议照旧留在他们的日历里；自己写一封
  `METHOD:CANCEL` 的邮件发出去，Outlook 却当成新邀请处理。
- **原因**：`DELETE` 只删组织者自己的资源，服务端不会代发任何通知。取消语义必须显式实现：
  `STATUS:CANCELLED`、`SEQUENCE` 递增、`METHOD:CANCEL`，并且 MIME 头的
  `Content-Type: text/calendar; method=CANCEL` 要与 ICS 里的 `METHOD` 一致——客户端按
  MIME 参数决定把邮件当邀请还是当取消，两处不一致就会被当成新邀请。
- **做法**：`calendar_cancel` 先把取消写回 CalDAV（保证走 CalDAV 的客户端也能看到），再发
  iMIP；通知失败只降级成 `warning`（日程已经取消了，报错会让人以为没撤销而重复操作）。
  `SEQUENCE` 取原值 +1，邮件里也用同一个值，否则客户端会因为序号更小而丢掉 CANCEL。
- **边界**：撤销作用于整个系列（CANCEL 带主实例、不带 `RECURRENCE-ID`）；单次改期的撤销
  需要 `EXDATE` + 带 `RECURRENCE-ID` 的 CANCEL，未实现。

## 邮件规则、归档与文件夹管理

- **规则 id 不能用毫秒时间戳**：同一毫秒内连续建两条规则会得到同一个 `id`，`ON CONFLICT`
  直接把第二条覆盖掉（单测 `rules_keep_insertion_order_and_update_in_place` 会偶发
  `rules.len() == 1`）。改为 `r{millis}{进程内自增序号}`，重启后仍然唯一。
  更新规则时 `position` 不参与 `DO UPDATE SET`，所以编辑/停用不会把规则挪到队尾。
- **规则只在收件箱增量同步时执行一次**，并且按 `position` 取首条命中就停：多条规则命中同一
  封邮件时，第二条会拿已经搬走的 UID 去 STORE/MOVE 而报错。搬到 `INBOX` 自身直接视为不处理，
  否则 UID 白变一次、客户端还会重复看到它。
- **规则失败不拖垮整次同步，但要能重试**：单封 `apply_rule` 出错就把它留在收件箱，宁可漏判
  也不误删；`move` 没选目标的规则在 `first_hit` 里直接跳过。只「等下一轮」不够——游标已经
  越过它，下一轮根本不会再看到这封。失败时记下最小 UID，`last_uid` 停在它前面；本批被
  `limit` 截断时按到达顺序先处理最旧的、游标钉在未处理起点，别只取最新一批（被挤掉的中间
  部分会每轮都轮不到）。积压期间不为失败退游标，否则一条永远失败的规则会把同步卡死。
- **同步游标只能由 `mail_sync` 推进**：`mail_list` 按序列号翻页，窗口会随新邮件到达整体后移，
  同一页里会混进还没跑过规则的新邮件；以前它在写缓存后顺手把 `last_uid` 推到本页最大 UID，
  这些邮件就被规则永久跳过。用户看到的现象是「规则偶尔不生效」，根因却是那封邮件先在列表页
  里露过一次脸。`mail_list` 现在只写缓存，规则留给下一次增量同步补。已经踩过坑的库靠 v13
  迁移清掉收件箱游标重拉（只清 `lower(mailbox)='inbox'`，别的文件夹不受影响）。
- **已读状态必须和「取 FLAGS → 写缓存」串行**：`mail_sync`/`mail_list` 先取服务端旗标再写库，
  `mail_mark_seen` 先改服务端再写库。用户点开新邮件时后台同步可能正好在跑，它拿到的旧旗标
  （未读）会在已读写入之后落库，把未读写回去；增量同步只拉 `last_uid` 之后的邮件，旧邮件的
  旗标不会回读，这条未读就永久留着，托盘/Dock/侧栏角标一直不消失（再点一次才恢复）。
  现在四条链路都取 `MailDb::lock_sync()`，把「取旗标 → 写缓存」整体串起来；`mail_list` 的翻页
  窗口会随新邮件整体后移、同一页可能包含刚点开的那封，所以也要加锁。
- **前端未读统计的读库请求要串行**：后台轮询、页面同步、点开邮件后重算都会调
  `refreshMailUnread()`，并发 IPC 的返回顺序不保证，早发出的旧计数晚到会把刚清掉的角标写回去。
  `stores/mailUnread.ts` 用一条 promise 链排队，最后一次读库的结果最后落地。
- **归档是先写本地再删服务端**：反过来一旦写库失败邮件就彻底没了。`UNIQUE(account_id,
  mailbox, uid)` 让重试只补删、不产生副本；本地列表的 `uid` 用的是 `mail_archive.id`
  自增主键，与 IMAP UID 解耦，别再把它当 UID 传给 IMAP 命令。
- **系统文件夹判断只放 Rust 一处**：`MailFolder` 直接带 `system: bool`，前端靠它决定是否
  显示改名/删除入口。之前前端抄了一份「`\Trash` + 中文名」的判断，两边一旦漂移，用户点了
  删除按钮才被后端拒绝。
- **文件夹改名/删除必须清缓存**：`mail.db` 按文件夹名索引，不清掉旧名字的话未读角标会永远
  多一块；改名后旧名与新名都要清，让下一次同步重新拉。
- **「同步问题 / 发件箱 / personal / Virus Items」是服务端真实存在的文件夹**：不放进
  `is_hidden_mailbox` 的过滤里，用户就能看到角标却打不开（`select` 正常但没有有效邮件）。
  过滤只影响展示与未读统计，服务端数据不动，之后要真删可以再单独加清理入口。
- **全局 `input, textarea { width: 100% }` 会撑爆勾选框**：规则列表的勾选框只写了
  `flex-shrink: 0`，宽度仍是 100%，结果整行被勾选框占满，规则名/描述被挤成 0 宽，看起来像
  「只有一个勾选框」。组件里所有 `input[type='checkbox']` 都要显式 `flex: 0 0 14px; width:
  14px; height: 14px; margin: 0; padding: 0`。
- **批量删除要用 UID 集合，不要逐封命令**：Coremail 不支持 `MOVE`，逐封删除是
  `COPY + STORE + UID EXPUNGE` × N 个往返，几十封就能等出好几秒。`mail_delete_many` 改为
  一次 `UID COPY/STORE/EXPUNGE <set>`，失败就不动本地缓存，由页面重新同步。
- **收件人联想不能把「通讯录会话不可用」当成「不能搜」**：`offline` 只该跳过
  `oab:autoMatch` 回源，本地 `contacts.db` 始终要查；否则第一次远程失败后，后面再输入就完全
  不出联想。另外中文输入法合成阶段（拼音）的 `input` 事件不能触发查询，要等
  `compositionend` 后按上屏文本查一次，否则每个拼音字母都会过滤一遍。
- **读信正文的链接不能在宿主里挂监听**：`<iframe sandbox srcdoc>` 里，宿主对
  `contentDocument` 调 `addEventListener` 是无效的——WKWebView 在「脚本被沙箱禁用」的文档里
  不会执行任何 JS 监听器（实测 `contentDocument` 能拿到、`<a>` 也能拿到，但 click/contextmenu
  一次都不触发，`sandbox="allow-same-origin"` 也一样）。邮件正文必须用 `sandbox="allow-scripts"`
  （不给 `allow-same-origin`，保持不透明源、拿不到宿主 DOM），在正文里注入自己的桥脚本，用
  `postMessage` 把链接点击/右键坐标回传给宿主；宿主用每次渲染随机生成的 token 校验来源。
  注入桥脚本前必须净化邮件 HTML（`src/services/mailReader.ts`），否则等于执行邮件里的脚本。
  另外，沙箱里不做 `allow-popups` 时 `target=_blank` 和原生右键「Open Link in New Window」
  都不会有反应，宿主只能自己接管点击与右键菜单。
- **打包版 CSP 会忽略 `'unsafe-inline'`**：Tauri 构建时会把 dist 里每个 JS 产物的
  `'sha256-...'` 追加进响应头的 `script-src`；按 CSP 规则，`script-src` 一旦出现 hash/nonce，
  `'unsafe-inline'` 就整体失效。开发时（dev URL 没这条响应头）邮件正文的桥脚本能跑，打包后
  却被静默拦截，表现为点链接/右键都只弹原生菜单、什么也不发生。桥脚本因此不能带每次渲染的
  token 插值，必须是固定文本（token 放在 `body[data-yx-mail-token]` 里），并把这段固定脚本的
  sha256 写进 `src-tauri/tauri.conf.json` 的 `script-src`；改桥脚本文本必须同步重算 hash。
- **独立窗口里的右键菜单必须自绘**：图片预览窗口（`image-preview`）没有系统菜单栏，
  WebView 自带的右键菜单（复制/存储图片等）在这里不可靠，⌘C 之类的快捷键也没人转发。
  凡是开在独立窗口里的页面，右键菜单一律用前端 DOM 菜单实现（配遮罩层防穿透），并在
  `keydown` 里自己补 ⌘C / ⌘S，不要依赖原生菜单。
