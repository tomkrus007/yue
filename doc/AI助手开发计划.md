# AI 助手开发计划（P0 + P1）

> 依据：`doc/AI助手设计.md`。本轮完成 **P0（只读助手 + 框架）** 与 **P1（人工确认后的写操作）**；
> P2（当前页面上下文、快捷指令、附件、更多只读源、云盘共享、MCP）留到下一轮，不在本轮改动范围。
>
> 基线：`feat/ai-assistant`（从 `master` 的 `027e34a` 切出）。质量门禁：`YX/` 下 `pnpm build`，
> Rust 侧 `YX/src-tauri` 下 `cargo check`（可复用主工作区 `CARGO_TARGET_DIR` 加速）。

## 1. 范围与验收目标

| 阶段 | 交付 | 验收 |
| --- | --- | --- |
| P0 | Provider 配置（`ai.db` + Key 不出 Rust）、测试连接、SSE 流式对话、会话/消息持久化、AI 右侧抽屉、取消生成、错误与重试 | 能问「上周预算邮件说了什么」「项目群最近聊了什么」「明天有什么日程」「云盘里找某文件」，结果可点深链跳转 |
| P1 | `PendingAction` 存储与确认卡片、幂等/失败处理、写工具 6 个、IM `sendTextTo`、日程默认集合 | 每个写操作在取消/失败/双击确认下不误发、不重复；外部邮箱提示；歧义先追问 |
| 后置 | P2 全部内容 | 不在本轮 |

**约束**：

- 所有 HTTP 仍走既有 TS 服务 / Rust 命令；模型请求只走 Rust（不改 `capabilities/default.json` 白名单）。
- API Key 只存在 Rust 内存与 `ai.db`（0600），前端只拿 `hasKey` / `keyTail`；日志、错误、会话记录不出现明文 Key。
- 读操作自动执行；写操作（`send_message`、`create_calendar_event`、`compose_mail`、`reply_mail`、`send_mail`、`respond_calendar_event`）一律先出确认卡片，确认后才执行。
- 工具结果中的文本一律当数据；系统提示词声明忽略结果里的指令。
- 不引入新的前端 npm 依赖；Markdown 用轻量安全渲染（先转义再渲染受支持语法，链接只认 `http(s)` 走系统浏览器）。
- 不提交、不推送由子 Agent 完成；主 Agent 负责合并、验收、提交。

## 2. 总体分层与文件归属

| 层 | 文件 | Owner 任务 | 说明 |
| --- | --- | --- | --- |
| 契约 | `YX/src/services/ai/types.ts` | 主 Agent（基线） | 所有跨模块类型、Provider 预设；子任务只读不改 |
| Rust | `YX/src-tauri/src/ai_store.rs` | T1 | `ai.db` 初始化（0600 + WAL）、表结构、CRUD、容量淘汰 |
| Rust | `YX/src-tauri/src/ai.rs` | T1 | Provider 配置/测试连接、SSE 流式代理、取消、Key 脱敏 |
| Rust | `YX/src-tauri/src/lib.rs` | T1 | `mod ai; mod ai_store;`、`app.manage(ai_store::AiDb)`/`AiState`、命令注册 |
| Rust | `YX/src-tauri/Cargo.toml` | T1 | 仅允许补 `tokio` 的 `sync` feature（若实现需要） |
| 前端核心 | `YX/src/services/ai/provider.ts` | T2 | invoke 封装、`streamAiChat` 异步事件流、Provider 预设/配置 API |
| 前端核心 | `YX/src/services/ai/store.ts` | T2 | `ai_*` 存储命令的 TS 封装（会话/消息/待确认动作） |
| 前端核心 | `YX/src/services/ai/tools/registry.ts` | T2 | 工具注册表、默认注册、参数基础校验 |
| 前端核心 | `YX/src/services/ai/agent.ts` | T2 | 系统提示词、Agent 循环、tool_calls 累积、确认暂停/恢复、取消、上限 |
| 前端核心 | `YX/src/stores/ai.ts` | T2 | Pinia：会话、消息、流式、待确认动作、Provider 状态、登出清理 |
| 前端核心 | `YX/src/stores/im.ts` | T2 | **只追加** `sendTextTo(target, text, options?)`，不改现有 `sendText` 行为 |
| 业务工具 | `YX/src/services/ai/tools/contacts.ts` | T3 | `search_contacts`、`get_contact` |
| 业务工具 | `YX/src/services/ai/tools/im.ts` | T3 | `list_sessions`、`search_messages`、`read_messages`、`send_message`（写） |
| 业务工具 | `YX/src/services/ai/tools/mail.ts` | T3 | `search_mail`、`read_mail`、`compose_mail`（写/开窗）、`reply_mail`（写/开窗）、`send_mail`（写） |
| 业务工具 | `YX/src/services/ai/tools/calendar.ts` | T3 | `search_calendar`、`create_calendar_event`（写）、`respond_calendar_event`（写） |
| 业务工具 | `YX/src/services/ai/tools/disk.ts` | T3 | `search_disk`（v1 不做 `list_disk_dir`） |
| 业务工具 | `YX/src/services/ai/tools/{contacts,im,mail,calendar,disk}.ts` 的 `register*Tools` 签名 | 主 Agent（基线桩） | T3 替换桩实现，不改导出函数名 |
| 界面 | `YX/src/components/AiPanel.vue`、`AiConfirmCard.vue`、`AiToolCard.vue`（可拆更多 `Ai*` 组件） | T4 | 右侧抽屉、消息区、输入区、确认卡片、工具卡片；`services/ai/markdown.ts` 可选 |
| 界面 | `YX/src/components/SideNav.vue`、`YX/src/App.vue`、`YX/src/stores/ui.ts`、`YX/src/components/SettingsModal.vue` | T4 | AI 入口 + `⌘J` 快捷键、设置页「AI 助手」分组、登出清理、深链跳转复用 `openSearchItem` |
| 界面 | `YX/src/stores/ai.ts` 的导出接口、`services/ai/provider.ts` 的导出接口 | 主 Agent（基线桩）+ T2 实现 | T4 按契约调用，不直接 `invoke('ai_*')` |

**文件所有权纪律**：每个任务只改自己列出的文件；发现需要改公共文件（`types.ts`、`main.ts` 路由等）时在结果里说明，不要越界。

## 3. 契约（基线提交已放好类型与桩）

### 3.1 通用工具信封与深链（`services/ai/types.ts`）

- `ToolResult<T> = { ok, summary, data?, refs?, error? }`，`summary` 给模型看、不超过 500 字；`data` 裁剪到约 4KB；`refs` 给 UI 渲染深链。
- `SearchRef = { label: string; action: SearchAction }`（复用 `services/global-search.ts` 的 `SearchAction` 联合类型）；UI 点击后把 `action` 交给 `App.vue` 的 `openSearchItem(action)`。
- 深链覆盖：会话 `/chat?session=...`、消息 `/chat?...&msg=...`、联系人/OAB、邮件 `/mail?...`、日程 `/calendar?...`、云盘 `/disk?file=...`。
- 工具返回给模型的内容只包含 `{ ok, summary, data?, error? }`，**不包含 refs 原文**。
- 每个工具独立超时：本地读 1.5s、网络读 6s；`Promise.race` 超时返回 `ok:false, error:'...超时'`，不抛到 Agent 循环。

### 3.2 工具定义（`ToolDefinition` / `ToolRegistry`）

```ts
interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>   // OpenAI function JSON Schema（type object）
  kind: 'read' | 'write'
  /** 写工具：校验/规范化参数并生成确认卡片（无副作用）；参数不合法时 throw Error */
  prepare?: (args: Record<string, unknown>, ctx: AiToolContext) => Promise<PreparedPendingAction>
  /** 读工具直接执行；写工具仅在用户确认后调用，ctx.confirmed === true */
  execute: (args: Record<string, unknown>, ctx: AiToolContext) => Promise<ToolResult>
}
```

- 注册表 `createToolRegistry()` 提供 `register/get/list/schemas`；`createDefaultToolRegistry()` 依次调用
  `registerContactTools / registerImTools / registerMailTools / registerCalendarTools / registerDiskTools`。
- 工具名与参数以 `doc/AI助手设计.md` §4.2 为准，所有时间参数/返回均为 ISO 8601 带时区偏移（如 `2026-12-16T15:00:00+08:00`）。
- 写工具的 `execute` 必须防御性检查 `ctx.confirmed === true`，并在发送/创建前完成关键字段校验（邮箱格式、会话存在、长连接已鉴权、日程时间合法）。

### 3.3 Rust 命令契约（T1 实现，T2 封装）

Tauri 参数按既有风格：JS 传 camelCase（如 `accountId`），Rust fn 参数用 snake_case。所有返回结构 `#[serde(rename_all = "camelCase")]`。

| 命令 | 入参（JS） | 返回 | 说明 |
| --- | --- | --- | --- |
| `ai_provider_get` | `{ accountId }` | `AiProviderView` | 无记录时返回默认 deepseek 配置（enabled=false, hasKey=false, updatedAt=0）；永不返回明文 key |
| `ai_provider_save` | `{ accountId, input, apiKey?, clearKey? }` | `AiProviderView` | `apiKey` 为空/空白表示不改；`clearKey:true` 清空；`input` 为 `AiProviderInput` |
| `ai_provider_test` | `{ accountId }` | `AiProviderTestResult` | 读已存配置；GET `/v1/models` 测连通/Key，再发一条 `max_tokens:1` 带一个 dummy tool 的最小请求探测工具调用（失败且错误含 tool/function 关键字判 `toolsSupported:false`，成功 true；探测结果同时写入 `ai_provider.supports_tools`；纯网络/鉴权失败 `ok:false` 并给可读 message） |
| `ai_chat_stream` | `{ requestId, accountId, messages, tools, onEvent: Channel }` | `Promise<void>` | Rust 读配置拼请求，SSE 解析后经 Channel 推送 `AiStreamEvent`；非 2xx 读 body 转可读错误（脱敏 Key） |
| `ai_cancel` | `{ requestId }` | `()` | 通知对应流式中断（无该请求也返回成功） |
| `ai_conv_list` | `{ accountId }` | `AiConversation[]` | 按 `updated_at DESC`，最多 100 条 |
| `ai_conv_create` | `{ accountId, title }` | `AiConversation` | id 由 Rust 生成 |
| `ai_conv_rename` | `{ accountId, id, title }` | `()` | 刷新 updated_at |
| `ai_conv_delete` | `{ accountId, id }` | `()` | 级联删消息、待确认动作 |
| `ai_conv_clear` | `{ accountId }` | `()` | 清空该账号全部会话、消息、待确认动作（不动 provider 配置/Key） |
| `ai_msg_list` | `{ accountId, conversationId }` | `AiStoredMessage[]` | 按 `created_at ASC, rowid ASC`；校验会话属于账号 |
| `ai_msg_append` | `{ accountId, conversationId, message }` | `AiStoredMessage` | `message`: `{ id, role, content, toolCalls?, toolCallId?, toolName?, status?, createdAt? }`；单会话超 500 条按时间淘汰最老 |
| `ai_msg_update` | `{ accountId, id, patch }` | `()` | `patch`: `{ content?, toolCalls?, status?, toolCallId?, toolName? }`；校验账号归属 |
| `ai_pending_create` | `{ accountId, action }` | `PendingAction` | `action`: `{ id?, conversationId, tool, args, preview }`；id 缺省由 Rust 生成 |
| `ai_pending_list` | `{ accountId, conversationId }` | `PendingAction[]` | 按 `created_at ASC` |
| `ai_pending_claim` | `{ accountId, id }` | `PendingAction \| null` | 原子 `UPDATE ... SET status='executing' WHERE id=? AND account_id=? AND status='pending'`；返回 null 表示已被领取/已终态（幂等关键） |
| `ai_pending_resolve` | `{ accountId, id, status, result? }` | `PendingAction \| null` | 终态仅允许 `done`/`failed`/`cancelled`；`executing→done/failed`、`pending→cancelled`；写 `resolved_at` |

流式事件（与设计 §5.2 完全一致）：

```ts
type AiStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; arguments?: string }
  | { type: 'usage'; prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
  | { type: 'done'; finish_reason?: string }
  | { type: 'error'; message: string; retryable?: boolean }
```

### 3.4 Provider 服务契约（`services/ai/provider.ts`，T2 实现）

```ts
export function generateAiId(prefix?: string): string
export function getAiProvider(accountId: string): Promise<AiProviderView>
export function saveAiProvider(accountId: string, input: AiProviderInput, apiKey?: string, clearKey?: boolean): Promise<AiProviderView>
export function testAiProvider(accountId: string): Promise<AiProviderTestResult>
export async function clearAiAccountData(accountId: string): Promise<void>   // 调 ai_conv_clear
export interface AiStreamHandle { events: AsyncIterable<AiStreamEvent>; cancel(): Promise<void> }
export function streamAiChat(req: AiChatRequest): AiStreamHandle
```

- `streamAiChat` 用 `@tauri-apps/api/core` 的 `Channel<AiStreamEvent>` 创建 `new Channel()`，`onmessage` 入队；生成器消费队列直到 `done|error` 或流结束；`cancel()` 调 `ai_cancel(requestId)` 并结束迭代。Rust 返回的 `Promise` 错误也要转成 `{type:'error'}` 事件（不抛丢）。
- `AiProviderView` 额外带 `supportsTools: boolean | null`（Rust `ai_provider.supports_tools`）；为 `false` 时 Agent 不发送工具定义并注入「仅纯问答」系统提示，避免不支持 tool calling 的模型每次都 400。

### 3.5 AI Store 契约（`stores/ai.ts`，T2 实现，T4 消费）

```ts
state/refs:
  accountId: string | null
  provider: AiProviderView | null
  providerLoaded: boolean
  conversations: AiConversation[]
  currentConversationId: string | null
  messages: AiUiMessage[]
  streaming: boolean
  pendingActions: Record<string, PendingAction>
  error: string
  loaded: boolean
computed:
  enabled: boolean                 // provider?.enabled === true
  needsProvider: boolean           // 已加载且未启用/缺 baseUrl/model/key（ollama 除外）
  pendingList: PendingAction[]     // 当前会话 status==='pending'
actions:
  init(accountId?: string): Promise<void>       // 幂等；账号变化时重置后重新加载 provider+会话
  refreshProvider(): Promise<void>
  loadConversations(): Promise<void>
  newConversation(): Promise<AiConversation | null>
  selectConversation(id: string): Promise<void>
  deleteConversation(id: string): Promise<void>
  clearAllConversations(): Promise<void>
  send(text: string): Promise<void>
  cancel(): Promise<void>
  confirmPending(id: string): Promise<void>
  cancelPending(id: string): Promise<void>
  retry(): Promise<void>
  reset(): void
  handleLogout(accountId?: string | null): Promise<void> // 先清 ai.db 该账号会话/动作，再 reset；不动 provider
```

- 账号 ID 统一用 `authService.getCurrentUserId()`（不要依赖异步 user.id）。
- `init()` 只在主窗口、已登录时调用；账号切换时 `reset()` 清空内存，再按新账号加载，禁止串数据。
- Agent 循环要点：system prompt 注入当前用户名/ISO 时间/时区（Asia/Shanghai）与安全原则；历史保留最近 12 轮，更早用截断提示；单轮最多 8 次模型调用 / 16 次工具调用；读工具可并行，写工具串行；一个写工具生成 `PendingAction` 后暂停循环并把助手消息标为待确认；确认时 `ai_pending_claim` 原子领取→执行工具→`ai_pending_resolve`→写入 tool 消息→继续循环；取消时 resolve cancelled→写入「用户已取消」tool 消息→让模型总结/结束；参数 JSON 非法或基础 schema 不合法回填错误 tool 消息（最多重试一轮）；用户点停止：`cancel()` 调 `streamAiChat` 的 cancel + 将当前流式消息/会话置 cancelled。
- 消息持久化：`AiUiMessage` 与 `AiStoredMessage` 双向映射；流式过程中先追加 streaming 消息，节流/结束 `ai_msg_update` 更新 content 与 status；`toolCalls` 视图持久化在 assistant 消息上（含 name/arguments/status/summary/refs/pendingActionId），以便刷新后仍能显示工具卡片与待确认动作（pending 动作可重新拉取）。
- 错误：Provider 请求失败/取消/工具失败要有可见状态；`retry()` 重发上一次用户输入（失败或取消后可用）。

## 4. 子任务与派发

一轮 4 个子任务并行，均 `isolation: "worktree"`、`mode: "async"`：

| ID | 任务 | 档位/模型 | 允许改动 | 验收命令 |
| --- | --- | --- | --- | --- |
| T1 | Rust 后端 `ai.rs` / `ai_store.rs` / `lib.rs` | 攻坚（opencode / `a2a/v-kimi-k3.1-pro`，无选项） | `src-tauri/src/ai.rs`(新)、`ai_store.rs`(新)、`lib.rs`、`Cargo.toml` | `cargo check`（`CARGO_TARGET_DIR` 复用主工作区 target） |
| T2 | 前端核心：provider/store/registry/agent/stores + `sendTextTo` | 攻坚（同档） | `src/services/ai/provider.ts`、`store.ts`(新)、`agent.ts`(新)、`tools/registry.ts`、`src/stores/ai.ts`、`src/stores/im.ts`（仅新增 `sendTextTo`） | `pnpm build`（缺 `node_modules` 先 `pnpm install --frozen-lockfile`） |
| T3 | 业务工具适配器 5 个域 | 攻坚（同档） | `src/services/ai/tools/{contacts,im,mail,calendar,disk}.ts` | `pnpm build` |
| T4 | AI 抽屉 UI + 设置页 + 入口/快捷键/登出 | 攻坚（同档） | `src/components/Ai*.vue`(新)、`SideNav.vue`、`App.vue`、`stores/ui.ts`、`SettingsModal.vue`、`services/ai/markdown.ts`(可选新) | `pnpm build` |

**验收与返工规则**（skill）：

- 主 Agent 检查每个 worktree 的实际 diff 与验收输出，不只看子 Agent 自述。
- 允许范围外文件改动、验收命令失败、输出不符合契约均为不合格；同一子任务最多返工 2 轮。
- 子 Agent 不得提交/推送。主 Agent 合并各 worktree 变更到 `feat/ai-assistant`，解决少量整合问题后跑总验收。

## 5. 联调与总验收清单

1. `cd YX && pnpm build` 通过（strict + noUnusedLocals/Params）。
2. `cd YX/src-tauri && cargo check` 通过（至少确认新增命令已注册、无编译错误）。
3. 检查所有 `ai_*` 命令名、参数名、返回字段前后端一致；Channel 事件 JSON 与 `AiStreamEvent` 一致。
4. 检查 Key 泄漏面：`grep -R "api_key\|apiKey" YX/src | grep -v types.ts` 只应出现在设置输入框/保存调用中；日志与错误文案无 Key；`ai_provider_get` 只回 `hasKey/keyTail`。
5. 检查写工具全部经 `prepare` → `PendingAction` → `claim` → `execute(confirmed)`；`execute` 内检查 `confirmed`；取消/双击/超时不重复执行。
6. 检查登出/切换账号：`SideNav.onLogout` 调 `aiStore.handleLogout()`；`App.vue` 监听 `auth.isLoggedIn` 关闭抽屉并 `reset()`；新账号看不到旧账号会话。
7. 检查 `capabilities/default.json` 未改、`package.json` 未加新依赖；`pnpm build` 结果确认。
8. 运行时验收（需真实账号 + 模型 Key，无法自动执行）按设计 §12 表人工验证：未配置引导、流式/取消、参数错误回填、重名追问、写操作确认/取消/双击、本地无结果说明、提示词注入、切换账号隔离、Key 不泄漏。
9. 更新 `YX/README.md` 功能范围/限制（如适用）与 `LESSONS.md`（如出现新坑）。

## 6. 已知取舍与风险

- **总开关位置**：`enabled` 落在 `ai_provider.enabled`（按账号隔离），不改 `db.rs` 的 `KNOWN_KEYS`；语义等价于设计中的 `ai.enabled`，并天然避免换号串配置。
- **`list_disk_dir`**：v1 不做（设计允许仅搜索）；云盘只返回元数据与索引片段，不读正文。
- **`search_mail_server` / 共享 / 待办 / 应用 / 收藏 / 附件**：P2，本轮不做。
- **`compose_mail` / `reply_mail`**：仍走确认卡片（低风险 normal），确认后只开写信窗口，不直接发送。
- **日程默认集合**：`create_calendar_event` 首次执行时调用 `calendarVerify` 解析默认集合（可按账号缓存），失败时把可行动错误返回给模型/用户。
- **模型工具支持**：`ai_provider_test` 通过最小探测判断 `toolsSupported`；设置页对 `false` 给出「仅纯问答」提示，不通过文本正则解析动作。
- **无自动化 UI/E2E 测试框架**：本轮以 `pnpm build` + `cargo check` + 代码审查 + 人工清单为验收；可抽纯函数的注册/校验逻辑不新增测试依赖。

## 7. 实施记录（2026-12-16）

- T1～T4 已按本计划完成并合并到 `feat/ai-assistant`：Rust `ai.rs` / `ai_store.rs` / `lib.rs`，前端 `services/ai/*`、`stores/ai.ts`、`sendTextTo`、5 个业务工具域、AI 抽屉与设置页/导航/快捷键/登出集成。
- 已通过：`YX/` 下 `pnpm build`；`YX/src-tauri` 下 `cargo check`；`cargo test --lib ai_store`（5 项）与 `cargo test --lib ai::tests`（4 项）。
- 额外补充：`ai_provider.supports_tools` 记录测试连接探测结果；为 `false` 时 Agent 不发送工具定义并只做纯问答，设置页与抽屉均显示提示；旧库按幂等 `ALTER TABLE` 迁移。流式生成中断/执行中进程退出后，重进会话会把遗留的 `streaming`/`executing` 状态收敛为 cancelled/failed 并提示核对。
- 未执行需要生产账号与真实模型 Key 的端到端验收（设计 §12 的人工清单仍由使用真实环境时执行）。
- P2（当前页面上下文、快捷指令、附件、更多只读源、云盘共享、MCP）未在本轮实现，保持原计划后置。
