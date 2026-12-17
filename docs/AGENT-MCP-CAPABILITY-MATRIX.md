# 8 个 agent app 的 mesh 适配审计（0.5.118，2026-12-17）

审计目标：以 **dsh-desktop** 为基线（双向全双工、页面管理、定时任务、交互确认），逐 app 看
`dsh-plugin-mesh` 的 MCP 适配完整度，并落地可行改进。

证据分级：**[本机实测]**（配置/日志/会话）、**[官方文档]**（URL 见文末）、
**[社区]**（issue / 逆向，标注来源）、**UNKNOWN**（官方没说 → 不是「不支持」）。

审计用的 8 个身份（`agent-apps.json`）：
`claude-code:desktop_code`、`codex:desktop`、`copilot:desktop`、`opencode:desktop`、
`cursor:desktop`、`antigravity:desktop`、`workbuddy:desktop`、`gemini:cli`。

---

## 0. 结论速览

- **dsh-desktop 仍是唯一有「原生 Web GUI 页面管理 + 定时任务 + 审批/交互」的完整形态**；
  其它 app 全部只是 **MCP 客户端**，我们能在协议内做到的最多是：工具 / 资源 / prompts /
  elicitation 表单 / progress 通知，加上 app 自带的会话/定时/审批能力。
- **双向 + 全双工**：8 个 app 都实现了（`mesh_run` 双向、`mesh_inbox_wait` 长等、
  `mesh_run wait:false` + `mesh_wait` 分段；节点侧投递是长连接 push / 收件箱队列）。
  **但「空闲时被瞬时唤醒」只有 Claude Code CLI（hook + 常驻 waiter）是原生**；其它 app 没有
  hook 或 hook 未接 mesh → 靠 app 自带的定时（Automations / scheduled tasks / /every）或主动拉。
- **流式进度**：0.5.118 起服务端在请求带 `_meta.progressToken` 时发
  `notifications/progress`。官方明确消费 progress 的：Claude Code、Copilot CLI、Gemini CLI；
  其余 UNKNOWN。
- **交互确认**：0.5.118 起 `mesh_run({confirm:true})` 走 MCP `elicitation`——客户端声明了才
  `elicitation/create` 弹表单，decline 不发送；未声明返回 `needsConfirmation` 让模型回对话里问。
  已确认支持 elicitation 的：Claude Code、Copilot CLI、OpenCode、Cursor（Codex 走 app-server
  opt-in、WorkBuddy 社区证据）。Gemini CLI **不支持**。
- **sampling**：官方明确不支持的有 Claude Code / OpenCode / Gemini CLI；MCP 规范 2026-07-28
  已把 sampling 标 deprecated。**不做**（缺口清单里写「受规范/客户端限制」）。
- **不能**像 DSH 面板那样在别的 app 里「有一个 mesh 面板页」：面板是 DSH client 插件
  （`client/client.js`），只有 DSH Web GUI 渲染它。其它 app 只能通过 **MCP resources/tools**
  读同一份数据：`mesh://workbench`、`mesh://peers/<machine>`、`mesh_peers`、`mesh_sessions`、
  `mesh_tasks`、`mesh_profile`（0.5.118 起 daemon 模式也能读到 workbench）。
- **不能**远程看/操作这 8 个 app 自己的窗口：mesh 没有暴露它们的 UI；CLI 无 UI；Electron
  的 CDP 需重启加 debug flag（且属于绕过宿主 UI，不建议/未做）。详见 §5。
- 0.5.118 实测：`e2e:agents` **35 通过 / 0 失败 / 0 跳过**（原 25 个用例 + 适配层 8 + 交互协商 2）。
  - 真实 Claude Code CLI 会话 `claude -p` 调 `mesh_profile` 成功（返回 `claude-code:cli` /
    `tier=full` / `elicitation=supported`）；
  - 真实 WorkBuddy Electron 桌面重启后 `mcp-tool-list.json` 的 mesh 工具 **11 → 14**；
  - Gemini CLI / Codex / Copilot / OpenCode 的真实模型轮次被本机 auth / 模型 / DB 问题挡住
    （细节见 §8）；Antigravity 被账号/地区政策挡住。

---

## 1. 0.5.118 后 8 个身份的共同能力（全部已实现）

| 维度 | 状态 | 说明 |
|---|---|---|
| 消息双向 | ✅ | `mesh_run` 派发 + `answers=` 回执；本机/远端/本机 agent 互发；thread/from_session/to_session 会话寻址 |
| 全双工 | ✅（协议层） | 节点收件箱 + `mesh_inbox_wait` 长等；`mesh_run wait:false` + `mesh_wait` 分段；长连接 push / poll 两种投递 |
| 主动推送（被唤醒） | ⚠️ 分 app | 只有 Claude Code CLI 有 hook + waiter；其余靠 app 自带定时/主动拉（见矩阵） |
| 流式进度 | ✅ 协议层 | 请求带 `_meta.progressToken` → `notifications/progress`（单调递增）；客户端是否显示看 app |
| 交互确认 | ✅ 协议层 | `mesh_run confirm:true` → `elicitation/create`（客户端声明才弹）；没声明 → `needsConfirmation` 回退 |
| 会话/历史 | ✅ mesh 层 | `mesh_sessions`（thread/sessionId 归并）、`mesh_tasks`（inbound/outbound）、`mesh_run new_session/to_session/thread`；`mesh://workbench` 含最近 50 条 |
| 定时入口 | ✅ 协议层 + app 自带 | `mesh_schedule` prompt 按 kind 定制；能否真周期执行看各 app（见矩阵） |
| 身份/self 描述 | ✅ | `mesh_profile`：kind 画像 + 客户端协商结果 + 政策/限制/证据 |
| 配置/存在感 | ✅ | 全部 `[本机实测]` 写入各自配置；`agent-apps.json` + `app-presence` 常驻 mcp-daemon 保活；0.5.118 `presence` 仍在 |
| 断线重连 | ✅ | 0.5.118 shim：daemon 断线不退出，指数退避重连 40 次（≤30s 间隔）+ 期间 stdin 排队重发 + 失败才落 `--upstream` 直连 |
| 节点重连 | ✅ | mcp-core 每 5s 重试 `ensureRegistered`（节点后启动也能恢复） |
| 工作台资源 | ✅ | 0.5.118 修：daemon-node 传 `onWorkbench`，`mesh://workbench` 桥接下不再为空；`/mesh/v1/tasks` 也带 outbound |
| 结果元数据 | ✅ | 0.5.118 修：`prompts/list`、`resources/templates/list` 补 `ttlMs`/`cacheScope`（OpenCode 实测报错的那个 bug） |

工具数：**14**（原 11 + `mesh_profile` / `mesh_sessions` / `mesh_tasks`）。工具在所有 kind 上
暴露（向后兼容；e2e 也按这个查），差异体现在 instructions / tool 描述 / 协商行为里。

---

## 2. 能力矩阵（逐 app）

列缩写：**消息**=方向与实时性（双向/全双工/流式进度/主动推送）；**会话**=列表/新建/切换/续接/
页面呈现/历史；**定时**=被 schedule 触发 / 自己周期触发；**交互**=MCP 协商(tools/resources/
prompts/elicitation/sampling/notifications)+审批+进度+回写；**形态/限制**=运行形态、配置、env、
shim、presence、政策。

| app / agentId | 消息（方向/实时性） | 会话 / 页面管理 | 定时 / 周期触发 | 交互能力（MCP 协商/审批/进度/回写） | 运行形态 / 限制（配置、env、shim、presence、政策） | 现状（已实现/缺失/受限） |
|---|---|---|---|---|---|---|
| **claude-code:desktop_code**<br>Claude.app 19.9903.1 + CC 2.1.33x | 双向 ✅；全双工 ✅；progress ✅（`[本机实测]` elicitation=supported）；**主动推送**：CLI 有 hook+waiter；桌面 Code 会话 tier=dispatch（无 hook，不能空闲秒醒） | 列表 `~/.claude` 会话 / `/resume`；新建 `-p` 新会话 / mesh `new_session`；跨会话 **ListAgents / SendMessage**（唯一官方证实）；`--continue/--resume/--fork-session`；历史=app 自己的 transcript；页面呈现=只有 CC 自己的 UI（mesh 无页面） | **有**：Desktop scheduled tasks、`/loop`、cron tools、Cloud routines；本机 `~/.claude/scheduled-tasks/mesh-inbox-poll` 已放 | tools ✅ resources ✅（`@server:…`）prompts ✅（`/`）；elicitation ✅(form+URL)；sampling ❌；notifications list_changed ✅；审批=CC 自己的 permission prompt；progress ✅ | stdio `~/.claude.json mcpServers.mesh`（CLI 与 app 共用；surface 由 `CLAUDE_CODE_ENTRYPOINT` 判）→ shim → 本机 mcp-daemon（presence 保活）；政策：managed allow/deny MCP、项目 `.mcp.json` 需 trust；**MCP Apps 不在 CC 渲染**（Claude Desktop 才渲染） | **已实现**：14 tools、kind instructions、elicit/progress、shim 重连。CLI `[本机实测]` `claude -p` 调 `mesh_profile` 成功。**受限**：desktop_code 无 hook；`/` prompts 与 resources 可用但无面板 UI |
| **codex:desktop**<br>ChatGPT.app=Codex 桌面 26.1120 / CLI 0.172.0 | 双向 ✅；全双工 ✅；progress UNKNOWN；主动推送：无 hook 到 mesh → 靠 Automations/主动拉 | app 会话列表 + `codex resume` / `codex exec resume`；**app-server** JSON-RPC：`thread/list`、`thread/start`、`thread/resume`、`thread/fork`、`turn/start`（可外部驱动，未接）；mesh `new_session/thread` | **有**：Codex 桌面 App 的 **Automations**（cron/事件触发，新会话）；hooks 存在（SessionStart/Stop 等，可另接）；DSH schedule 可触发 | tools ✅；resources ✅（内置 `list_mcp_resources`/`read_mcp_resource`）；prompts ❌（open #5059）；elicitation ✅（app-server API，form 需 opt-in；CLI 未证实）；sampling UNKNOWN；notifications list_changed 收到但**不刷新**（#37417）；审批=Codex 自己的 approval；timeout 默认 60s | stdio `~/.codex/config.toml [mcp_servers.mesh]` + `MESH_AGENT_TYPE=Codex_desktop`；shim+presence；也支持 Streamable HTTP；政策：本地 stdio 可用；**ChatGPT 聊天版 Connectors 只收远程 MCP（另一产品）** | **已实现**：14 tools / kind instructions / workbench。**实测受阻**：`codex exec` 缺 `DEEPSEEK_API_KEY`（环境变量，非 mesh 问题）。**缺失**：MCP prompts；空闲唤醒需自动任务 |
| **copilot:desktop**<br>GitHub Copilot CLI 1.0.126-4 / app 1.8.0 | 双向 ✅；全双工 ✅；progress ✅（官方：progress 会续命到 10×timeout）；timeout 默认 **30s** → 长任务要 wait:false 分段 | `copilot -p` / `--resume` / `--continue` / `--session-id` / `sessions list`；无已证实的跨会话消息工具；页面=app 自己的 UI | **有**：`/every <interval> <prompt>`（10s–1 天）、`/after`；hooks（sessionStart 等）；或 DSH schedule | tools ✅；resources ❌（open #1518/#1803「只支持 tools」）；prompts ❌；elicitation ✅（form）；sampling ✅（1.0.13+，需用户批准）；progress ✅；审批=`--allow-tool` / tools allowlist | stdio `~/.copilot/mcp-config.json`（`type:"local"`, `tools:["*"]`, env `Copilot_desktop`）→ shim+presence；企业 org MCP policies；`--allow-all-mcp-server-instructions` 才把 instructions 一次注入 | **已实现**：14 tools / elicitation / progress / kind instructions。**实测受阻**：`copilot -p` 报 “No supported model available”（模型/账号，非 mesh）。**缺失**：resources/prompts 不支持 |
| **opencode:desktop**<br>OpenCode.app 2.4.3 / CLI 1.19.6 | 双向 ✅；全双工 ✅；progress UNKNOWN；timeout 默认 execution **12h**；Automations 可指定唤醒哪个 session | `opencode run --continue/--session/--fork`；`opencode session list`；`opencode serve` HTTP **session API**；`opencode acp`；没有跨会话 SendMessage（Automations 可唤醒指定 session 进） | **有**：v2.4.3 **Automations**（侧边栏/Home，定时/事件驱动，能选 session）；本机 automation 表 0 行 | tools ✅；resources ✅（内置 `list_mcp_resources`/`read_mcp_resource`）；prompts ✅（`<server>:<prompt>` slash）；elicitation ✅（form+URL）；sampling ❌；progress UNKNOWN；MCP Apps 仅 `experimental.mcp_apps`（默认关）；权限=permission 模型 | stdio `~/.config/opencode/opencode.json`（V2 `mcp.servers.mesh`，`type:"local"` + **argv 数组** + `environment`）；shim+presence；**0.5.118 修了它实测的 prompts/list、resources/templates/list 元数据校验失败**（缺 `ttlMs`/invalid `cacheScope`，日志 6+4 次） | **已实现**：14 tools；元数据 bug 修复。**实测受阻**：`opencode run` 报 “Database is not empty and has no session table”（本机 DB 旧 schema，与 mesh 无关）。**缺失**：无 hook/watcher |
| **cursor:desktop**<br>Cursor.app 3.35.4 | 双向 ✅；全双工 ✅；progress UNKNOWN；timeout 官方未公布（社区 ~60s）；无 hook 到 mesh | Cursor CLI：`agent -p` / `--resume` / `--continue` / `agent ls` / `agent resume`；桌面 chat/agent tabs、Background Agents；无已证实的跨会话消息 | **有**：Cursor **Automations**（云 agent，cron/事件触发）；hooks（sessionStart/End 等，可另接） | tools ✅；resources ✅；prompts ✅；elicitation ✅；sampling UNKNOWN；MCP Apps ✅（支持表）；审批=Auto-run / 工具许可 / 企业 allowlist | stdio `~/.cursor/mcp.json` → shim+presence；企业可用 `permissions.json` 管 MCP allowlist；**Grok Build 也走 Cursor 这条**（同一 bundle） | **已实现**：14 tools / kind instructions。0.5.117 日志 “Connected, 11 tools”（升级后需重启 app 取新列表）；**缺失**：无 hook；审批可能每次弹 |
| **antigravity:desktop**<br>Antigravity.app 2.41.1 / IDE 2.10.0 / agy 1.5.32 | 双向 ✅（协议层）；全双工 ✅；progress UNKNOWN；timeout 默认 **180s/工具调用、300s/连接**；notifications tools/list_changed ✅；无 hook 到 mesh | `agy -p / --continue / --conversation <id>`；`/resume`；`agy conversations list`；无已证实的跨会话消息 | **有**：`/schedule`（一次性或 cron）、`/automation`（后台自动化）；hooks（SessionStart 等） | tools ✅；resources ✅；prompts UNKNOWN；elicitation UNKNOWN；sampling UNKNOWN；MCP Apps ✅；未配置的 MCP 工具默认 **Ask** 模式（需用户点允许） | stdio `~/.gemini/config/mcp_config.json`（与 Gemini CLI 的 `~/.gemini/settings.json` 是两份）→ shim+presence；**政策：账号须在 Antigravity 可用国家/地区 + 18+**；本机日志 23 次 `not eligible ... not currently available in your location` + 5 次 account verification required；MCP 连接曾 closed unexpectedly | **受限**：配置已写、工具缓存已加载，但本机账号/地区不满足 → 真实 agent 轮次跑不起来（**不可绕过**）。**已实现**：14 tools / kind instructions（不启用真实 turn 也能读） |
| **workbuddy:desktop**<br>WorkBuddy.app 5.13.1 (Electron) | 双向 ✅；全双工 ✅；progress UNKNOWN；timeout 官方未公布；无 hook 到 mesh | 桌面 app UI 会话（列表/新建/切换/历史）；WorkBuddy Code CLI：`-p` / `-r/--resume` / `-c` / `--session-id`；桌面无已证实的跨会话消息 | **有**：桌面 **Automation**（定时/间隔任务）；CLI 有 CronCreate/CronList/CronDelete；或 DSH schedule | tools ✅（`[本机实测]` 工具列表从 11 → **14**）；resources/prompts/elicitation/sampling **UNKNOWN**（桌面官方文档只讲连接器，未讲 MCP 协议；社区逆向称 resources + elicitation form/url）；审批=连接器**信任** + 工具调用确认 | stdio `~/.workbuddy/mcp.json`（`type:"stdio"`）+ `MESH_AGENT_TYPE=WorkBuddy_desktop`；**信任门槛**：在「专家·技能·连接器 → 连接器 → 自定义连接器 → MCP 服务管理」点一次「信任」（本机已信任，`mcp-approvals.json`）；shim+presence | **已实现**：14 tools（**真实 Electron 重启实测**）；`mcp__mesh__mesh_peers` 已成功调用；Automation 可选。**受限**：信任需用户点一次；桌面 MCP 协议细节未官方披露 |
| **gemini:cli**<br>Gemini CLI 0.71.1 | 双向 ✅；全双工 ✅；**progress ✅**（源码处理 ProgressNotification）；timeout 默认 **600000ms（10 分钟）**；无 hook 到 mesh | `gemini -p` / `--resume latest\|index\|UUID` / `--list-sessions` / `--delete-session` / `--session-id`；`--acp`；无跨会话消息工具 | **无内置定时** → OS cron / GitHub Actions / DSH schedule 触发 `gemini -p`；hooks 存在（SessionStart 等） | tools ✅；resources ✅（`@server://…`）；prompts ✅（slash）；**elicitation ❌**（issue #28074：只声明 roots）；**sampling ❌**（#10704 not planned）；notifications list_changed ✅；审批=settings `trust:true` 才免确认 | stdio `~/.gemini/settings.json mcpServers.mesh`（`trust:true`，env `Gemini_cli`）→ shim+presence；`mcp.allowed/excluded` 可限；folder trust | **已实现**：14 tools / kind instructions。**实测受阻**：`gemini -p` 报需要设置 Auth method（本机未登录，非 mesh）。**缺失**：elicitation/sampling；无内置定时 |

---

## 3. 逐 app 证据索引（关键几条）

- **配置**（全部 `[本机实测]`，user=zhanglipeng）：
  `~/.claude.json`、`~/.codex/config.toml`、`~/.copilot/mcp-config.json`、
  `~/.config/opencode/opencode.json`、`~/.gemini/settings.json`、`~/.cursor/mcp.json`、
  `~/.gemini/config/mcp_config.json`、`~/.workbuddy/mcp.json`；统一
  `command=/Users/zhanglipeng/sdk/node/bin/node`、`mcp-server.js --profile desktop --kind <kind>`。
- **已加载证据**：WorkBuddy `mcp-tool-list.json` mesh 桶 **14 工具**（重启后实测）；
  Cursor `molten/logs/mcp/user-mesh.log` “Connected, 11 tools”（0.5.117 时）；
  OpenCode log `mcp connected tools=11`（0.5.117 时）+ prompts/list 校验失败；
  Antigravity 工具缓存 11 个 json + instructions.md；Copilot `session-state/*/events.jsonl`
  已调用 `mesh_peers`/`mesh_inbox_peek`；Codex rollout 有 `mcp__mesh` 调用。
- **官方文档**：
  - Claude Code MCP：https://code.claude.com/docs/en/mcp （resources `@`、prompts `/`、elicitation）
    · cross-session：https://code.claude.com/docs/en/cross-session-messaging
    · scheduled：https://code.claude.com/docs/en/scheduled-tasks
  - Codex MCP：https://developers.openai.com/codex/mcp · config：https://developers.openai.com/codex/config-reference
    · Automations：https://learn.chatgpt.com/docs/automations?surface=cli
  - Copilot MCP：https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers
    · schedule prompts：https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/schedule-prompts
  - OpenCode MCP：https://opencode.ai/docs/mcp-servers/ · changelog 2.4.3：https://opencode.ai/changelog/v2.4.3
  - Cursor MCP：https://cursor.com/docs/mcp · Automations：https://cursor.com/docs/cloud-agent/automations.md
  - Antigravity MCP：https://antigravity.google/docs/mcp/ · schedule：https://antigravity.google/docs/commands/schedule
  - WorkBuddy Connector：https://www.workbuddy.ai/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Connector
    · Automation：https://www.workbuddy.ai/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Automation
  - Gemini CLI MCP：https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md

---

## 4. 缺口清单

### 4.1 未实现（可做）

| # | 缺口 | 涉及 app | 证据 | 建议 / 量级 |
|---|---|---|---|---|
| G1 | **MCP Apps / `ui://` 交互面板**（在宿主里渲染 mesh 面板） | Cursor（支持表）、Antigravity（支持）、OpenCode（`experimental.mcp_apps`）、Claude Desktop 连接器、WorkBuddy Enterprise | Cursor docs “Apps (extension) — Supported”；Antigravity MCP docs；OpenCode PR 说默认关 | 写一个 `ui://mesh/panel` resource + `tools/call` 返回 ui resource；提供 HTML/JS 读 `/mesh/v1/ui/data`。**中**（2–4 人日），需逐 app 实测 |
| G2 | **app 原生 hook 接 mesh**（空闲自动唤醒） | Codex（hooks）、Copilot（sessionStart/…）、Cursor（hooks）、Antigravity（hooks）、Gemini（hooks）、OpenCode（plugins）、WorkBuddy（未知） | 各官方 docs（见 §3）；目前只有 Claude Code 的 hook+waiter 接了 | 照 CC 的 `mesh-hook-inbox` 给每个 app 做 hook 脚本 + setup；**中–大**（每个 0.5–1 人日，需读各自 hook 输出注入格式） |
| G3 | **app 会话 API 桥**（列表/新建/切换/续接/发消息） | Codex app-server（thread/*）、OpenCode serve HTTP、Claude Agent SDK、Copilot/Gemini/Antigravity `--acp`、Cursor CLI | 官方 docs + 本机 `--help`（见 §6） | 做 `mesh_app_session` 工具，按 kind 调各自 API；**中–大**（逐 app） |
| G4 | **standalone 只读面板 URL（带 token）** | 全部 | daemon 已有 `/mesh/v1/ui` + `/mesh/v1/ui/data`，但只允许 loopback（daemon-node 里 `isLoopback` 检查）；插件 `/mesh/api/*` 在 DSH web auth 后面 | 给 daemon 的 ui/data 路由加 token（配对 secret）校验 + ui.html 传 token；**小–中（~0.5 人日）**；此轮仅评估，未实现（见 §5） |
| G5 | **resources/subscribe、list_changed 通知** | 全部 | 我们的 server capabilities 仍是静态 `{tools:{},resources:{},prompts:{}}`；没有任何 list_changed 通知 | 可加 `resources/subscribe` + 在任务/对端变化时发 `notifications/resources/updated`；**小–中** |
| G6 | **App→App 的主动「会话消息」** | 除 Claude Code 外的 7 个 | 只有 Claude Code 官方有 ListAgents/SendMessage；其余 UNKNOWN | 没有官方 API 的做不了；有 ACP/app-server 的可用 G3 近似实现；**受能力限制为主** |
| G7 | **远程/多机可观测更多**：`mesh_tasks` 分页、`mesh_sessions` 全量（仅最近 50 条工作台） | 全部 | daemon-node 的 inbound/outbound 日志只留内存最近 200、workbench 只发最近 50 | 持久化账本 / 分页；**小** |
| G8 | **MCP prompts 在 Codex / Copilot 不可用**（它们不支持） | codex, copilot | Codex #5059；Copilot #1518/#1803 | 无法服务端补；把同样内容用 tool（`mesh_profile` / `mesh_schedule` 文本）给；**已用 tools 兜底** |
| G9 | **sampling 摘要** | Copilot 支持，其余多数不支持/已弃 | 2026-07-28 spec 已 deprecate sampling | 不做；如实标 ⚠️ |

### 4.2 未实现 / 不可做（受技术政策限制）

| 限制 | 证据 | 说明 |
|---|---|---|
| **Antigravity 账号/地区资格** | 本机 `~/Library/Logs/Antigravity/language_server.log`：`PERMISSION_DENIED (403) … not eligible … not currently available in your location`（23 次）+ `Account verification is required …`（5 次）；官方 FAQ “account must be associated with a country…”; 18+ | mesh 无法也不会绕过；账号/地区不满足时 app 内 agent 轮次不可用。MCP 配置/工具缓存仍可加载 |
| **WorkBuddy 连接器信任** | 本机 `~/.workbuddy/mcp-approvals.json`（已 trust）；官方文档「点击信任才能使用」 | 首次必须用户在 UI 点一次；我们不做绕过。本机已点过 |
| **ChatGPT 聊天版 remote-MCP-only** | help.openai.com：ChatGPT connects to remote MCP servers; cannot connect to local MCP servers | 与本机 Codex 桌面（com.openai.codex，可用 stdio）是**另一个产品**；要接得另做 remote MCP HTTP 端点 |
| **不能注入/控制 app 的 UI** | 各 app 没有给 MCP server 「打开/操作窗口」的接口；MCP Apps 只在支持的宿主渲染 | 我们只能提供 elicitation 表单 / prompts / resources；不能替用户点界面。CDP 需重启带 `--remote-debugging-port`，属绕过宿主 UI，**不做** |
| **MCP Apps 不在 Claude Code / Gemini CLI / Copilot CLI 渲染** | 各官方支持表（Claude Code 只列 Claude Desktop 渲染；Gemini CLI 无；Copilot CLI 文档无 MCP Apps） | 这些 app 里无法做「真面板」，只能 tools/resources/文本 |
| **Gemini CLI 不支持 elicitation/sampling** | #28074（只声明 roots）；#10704 not planned | 我们的 `confirm:true` 会走回退：返回 `needsConfirmation`，让模型回对话里问用户 |
| **Codex MCP prompts 不支持** | #5059 open | 同上，用 tools 兜底 |
| **Copilot MCP resources/prompts 不支持** | #1518/#1803 open | 同上 |
| **sampling 已 deprecated** | 2026-07-28 changelog（SEP-2577） | 不做 sampling 摘要 |
| **没有 hook 的 app 不能「空闲瞬时唤醒」** | 各官方 docs：hook 是 app 自己的；我们只在 Claude Code 接了 | 用 app 自带定时（Automations/scheduled tasks/`/every`）或 `mesh_inbox_wait` 主动拉 |

---

## 5. 追问 A/B：远程看/操作 app 界面 · app 能否看 mesh 面板

### A) 从 mesh/DSH 面板远程看或操作这 8 个 app 自己的界面？

**结论：不能。** 目前 mesh 只代理 DSH 自己的 Web GUI（「访问 Web」= `lib/web-target.js` 的
DSH Web 目标），8 个 app 的窗口/页面**完全没有被 mesh 暴露**。

- **CLI（Codex/Copilot/OpenCode/Gemini/Claude Code CLI）**：没有 UI 可看；只有 headless
  （`-p` / `run` / `exec`）与各自的会话 API（见 §6）。这不是「缺实现」，而是形态本身没有页面。
- **Electron 桌面（Claude.app、Codex、Copilot.app、OpenCode、Cursor、Antigravity、WorkBuddy）**：
  - mesh 只把它们当标准 stdio MCP server 的宿主，**看不到也不控制它们的窗口**；没有任何 app
    提供「被 MCP server 远程驱动 UI」的接口。
  - 理论上 CDP / `--remote-debugging-port` 可以读 Chromium 页面，但需要**重启 app 并加调试
    flag**，会绕过 app 自己的 UI 与权限边界（且多数 app 不承诺支持、存在安全风险）。**我们不做，
    也不建议**——这属于绕过宿主 UI 的策略。
  - app 自带的本地 API（Codex app-server / OpenCode serve / Claude Agent SDK / `--acp`）
    可以管**会话**，不是「看/点界面」；需要单独适配（G3，未实现）。
- 政策明确不可做的：绕过 Antigravity 地区/账号资格、绕过 WorkBuddy 信任、给 remote-MCP-only 的
  ChatGPT 推本地服务、向其它 app 注入任意 UI。都如实标受限。

### B) 这 8 个 app 里能看到 mesh 控制面板吗？

**不能看到 DSH 面板本身**：面板是 DSH client 插件（`client/client.js`，由 DSH Web GUI 渲染），
其它 app 没有这个前端。

**能看同一份数据（MCP resources/tools）**——0.5.118 起补齐：
- `resources/list` → `mesh://workbench`（本机+对端+本机 agent+最近任务）、`mesh://peers/<machine>`
- `mesh_peers`（含本机 agent）、`mesh_profile`（能力）、`mesh_sessions`（会话/历史）、
  `mesh_tasks`（inbound/outbound）
- 支持 resources 的：Claude Code、Codex（内置资源工具）、Cursor、OpenCode、Antigravity、Gemini CLI。
  **不支持 resources 的**：Copilot CLI（用 tools 读）、WorkBuddy（未知，tools 可用）。
- 0.5.118 修了 **bridge/daemon 模式下 `mesh://workbench` 为空** 的 bug（daemon-node 没传
  `onWorkbench`），所以现在桥接下也能读到工作台。

**独立只读面板 URL（带 token）的可行性与工作量**：**可行，未在本轮实现。**
- daemon 已经有独立页面 `GET /mesh/v1/ui` 和数据 `GET /mesh/v1/ui/data`（与 DSH 面板同源的
  JSON，`buildUiData`），但两者目前**只允许 loopback**（`isLoopback(req.socket.remoteAddress)`
  → 非回环 403）。插件侧 `/mesh/api/*` 在 DSH web auth 后面。
- 方案：在 daemon 的这两个 GET 路由上允许 `?token=<state.secret>`（或 `x-dsh-mesh-token`）访问，
  ui.html 的 fetch 带上 token；**只做只读 GET**（POST 仍走原有 pairing 校验）。
  约 **0.5 人日 + 测试**；安全上 token 会进 URL/日志 → 建议只在内网/tsnet 用或换一次性签名。
- 另一条更轻的路：直接让某 app 用 tools/resources 读工作台 JSON（已可用）——不用新端口。

---

## 6. 追问2：其它 app 能否得到「类似 DSH Web GUI」的 mesh 交互

结论：**没有哪个 app 能拿到 DSH 那种「带页面管理的完整 Web GUI」；但大部分能拿到「MCP 交互」层**
（工具/资源/prompts/elicitation/进度），多模态不同。

| app | 宿主可交互 UI 扩展点（本机版本） | 本地会话/页面 API / SDK | 能否承载 mesh 面板 / 独立只读 URL / 全双工+流式 | 优先级 / 最省事路径 / 工作量 |
|---|---|---|---|---|
| **Claude Code**（desktop_code / cli） | ✅ prompts（slash）✅ resources（@）✅ elicitation（form+URL）✅ progress；❌ MCP Apps（Claude Desktop 才渲染）；hooks（CLI） | ✅ Claude Agent SDK（`claude -p` + `--output-format stream-json`）、`--resume/--continue`、`ListAgents/SendMessage`、scheduled tasks | 面板：❌ 宿主内没有任意 HTML panel；只能用 prompts/resources/elicitation 表单。只读 URL：用系统浏览器打开（可行）。全双工+流式：✅ progress + wait:false/`mesh_wait` | **可直接做**（我们已做：elicitation 确认、progress、resources/prompts、session prompt）。下一步 G4（独立 URL）/G5。工作量：小 |
| **Codex** | resources ✅；elicitation（app-server）✅；prompts ❌；progress UNKNOWN；MCP Apps UNKNOWN/❌（ChatGPT 的 Apps 不是 Codex）；hooks ✅ | ✅ **app-server JSON-RPC**（thread/list/start/resume/fork、turn/start）；`codex exec` / `codex resume`；`app-server` 是官方 documented | 面板：❌（无 UI 扩展）；只读 URL：外部浏览器；全双工+流式：✅ 协议层，客户端进度待证 | **需适配**：G3 用 app-server 接管会话/新建/续接；工作量 1–2 人日；否则用 Automations + tools |
| **Copilot CLI** | ✅ elicitation（form）✅ sampling ✅ progress；❌ resources/prompts；hooks ✅；✅ `--acp` | ✅ ACP（`--acp`）、copilot-sdk、`-p`/`--resume`/sessions list | 面板：❌；只读 URL：外部浏览器；全双工+流式：✅ progress（timeout 30s → 必须分段） | **需适配**：30s 超时已用 wait:false/mesh_wait 兜底；G3 用 ACP/SDK 做会话；工作量 1 人日 |
| **OpenCode** | ✅ resources ✅ prompts ✅ elicitation ✅；progress UNKNOWN；MCP Apps 仅 experimental；plugins（events/hooks）✅；Automations | ✅ `opencode serve` HTTP **session API**；`opencode acp`；`run --session/--continue`；Automations | 面板：能（若开 `experimental.mcp_apps`，MCP Apps 可做）；只读 URL：可；全双工+流式：✅ | **可直接做**：MCP Apps（实验 flag）或继续 resources/prompts/elicitation；G3 用 serve API（0.5 人日）；先修完元数据（已修） |
| **Cursor** | ✅ resources ✅ prompts ✅ elicitation ✅；✅ **MCP Apps**；hooks ✅ | ✅ Cursor CLI（`agent -p/--resume/--continue/agent ls`）；Background Agents；Automations（云） | **面板：能**（MCP Apps 支持表）；只读 URL：可；全双工+流式：✅ | **可直接做**（最有希望做宿主内面板）：写 `ui://mesh/panel` resource（G1）；工作量 2–3 人日 |
| **Antigravity** | ✅ resources；✅ **MCP Apps**；prompts/elicitation/sampling UNKNOWN；hooks ✅；/schedule /automation | ✅ `agy` CLI（-p/--continue/--conversation/conversations list）；`~/.gemini/bin/agy` | **面板：能**（MCP Apps）；但**当前账号/地区政策**导致 agent 轮次被拒 | **受限**：账号/地区资格是硬门槛（不能绕过）；资格满足后再做 G1（1–2 人日） |
| **WorkBuddy** | tools ✅（实测）；resources/elicitation UNKNOWN（社区说有）；无 MCP Apps 官方证据（Enterprise 才有）；桌面 Automation ✅ | 桌面 UI 会话；CLI（WorkBuddy Code CLI）`-p/--resume/--session-id`、`--acp`（社区）；desktop 内部 API 未公开 | 面板：❌（桌面无 MCP Apps 官方）；只读 URL：外部浏览器可；全双工+流式：✅ 协议层，进度待证 | **需适配**：先吃信任（已做）；用 tools + Automation；G3 只能靠 CLI/`--acp`（未公开桌面 API，风险高） |
| **Gemini CLI** | resources ✅ prompts ✅ progress ✅；❌ elicitation ❌ sampling；无 MCP Apps；hooks ✅ | ✅ `gemini -p` / `--resume` / `--list-sessions`；`--acp`；`gemini hooks` | 面板：❌（无 UI 扩展）；只读 URL：外部浏览器；全双工+流式：✅ progress | **需适配**：elicitation 不支持 → confirm 回退对话确认；G3 用 `--acp`（0.5–1 人日） |

> 汇总优先级：
> **可直接做（低门槛）**：Claude Code（confirm/progress/resources/prompts 已完成）、OpenCode（MCP Apps 实验 + serve API）、Cursor（MCP Apps）。
> **需适配（中）**：Codex / Copilot / Gemini CLI（app-server / ACP / SDK 接管会话），WorkBuddy（现状 tools+Automation）。
> **受政策/能力限制**：Antigravity（地区/账号）、ChatGPT 聊天版 remote-only、无 MCP Apps 的 app 里做不了 HTML 面板。
> 统一可做的公共底座：G4 独立只读 URL（~0.5d）→ 所有 app 用外部浏览器都能看面板；G1 MCP Apps（Cursor/Antigravity/OpenCode，2–4d）→ 宿主内面板；G3 会话 API（逐 app 0.5–2d）。

### 6.1 补充证据（2026-12-17 二次核实，社区矩阵标 [社区]）

- **MCP Apps 矩阵**（社区维护 https://modelcontextprotocol.io/extensions/client-matrix）：
  Claude Desktop ✓ / **Claude Code ✗**；Cursor ✓；GitHub Copilot（VS Code）✓；Claude web ✓；
  ChatGPT ✓；Codex、Copilot CLI、Gemini CLI、OpenCode 无行（UNKNOWN）。
- **Claude Code**：MCP Apps 在 Claude Code CLI / Claude Desktop Code tab **不支持**
  （issue #116997，2.1.345 仍在；官方 blog 只说 Claude on mobile/web/desktop 与 Cowork）。
  Code tab 的 elicitation 有社区 issue #112451 说没声明（我们实测的是 `claude -p` CLI：
  supported）。**Agent SDK 官方**（https://code.claude.com/docs/en/agent-sdk/overview）支持
  sessions / resume / fork；`--output-format stream-json` 流式；`claude agents --json`。
  桌面 Code tab 有 **Browser pane** 可开任意 URL（可承载独立只读面板）。
- **Codex 桌面**：MCP Apps **自 26.616 起支持**（issue #21019 + app-server README
  `mcpAppUi`）；本机 CLI `codex 0.172.0` 的 `enable_mcp_apps` 是 “under development, false”
  → **桌面可、CLI 不可**。app-server 仍是 **experimental**（thread/start、turn/start 官方文档）。
  有 in-app browser（enterprise 帮助文档）。
- **Copilot**：GitHub Copilot **App** 自 2026-12-16 公开预览 **MCP Apps**（changelog：可在
  conversation 或 session side panel 渲染）；CLI 无 MCP Apps。`--acp` 官方；
  Copilot SDK 有 createSession/resumeSession/listSessions/send；MCP Apps 需 flag
  `COPILOT_MCP_APPS=true`。`/every` 只在交互 session 活着时触发（官方 docs 明说）。
- **OpenCode**：MCP Apps **仅桌面 app + `mcp_apps` flag 实验**（PR #68890/#69209）；官方 docs
  “Requires the mcp_apps flag. Experimental”。`opencode serve` 有 OpenAPI、`/api/session`；
  `opencode acp`；`opencode web` 自带 web 界面（v2.4.0 内置桌面浏览器）。
- **Cursor**：编辑器 **MCP Apps ✓**（docs: “supports the MCP Apps extension”），CLI 只 MCP tools；
  CLI `agent acp`（官方 ACP）、SDK（TypeScript Agent.create/resume）。Automations 是云 agent。
- **Antigravity**：**MCP Apps App-only（v2.34.0+）**，有 inline chat / `aux_pane` 侧栏 /
  `global` 全页 / custom file viewer 扩展点，`ui/message`、`aux_pane` 自动展开
  （https://antigravity.google/docs/mcp-apps/）；本机 2.41.1 ✓。`agy acp` 官方；
  Python SDK alpha；**Remote Control 可用任意浏览器驱动桌面/CLI 会话**（对承载独立 mesh 面板很关键）。
  `/schedule` 是 conversation-scoped；长任务用 automation。
- **WorkBuddy**：MCP Apps 在 **CodeBuddy Code Web UI（`--serve`）✓**，TUI/`-p` 自动文本降级；
  **WorkBuddy 桌面 app 的 MCP Apps 官方 UNKNOWN**。**Mods** 是强扩展点（同一 Mod 运行于
  TUI/Web UI/Desktop/ACP 客户端，可做“持续操作面板”）；ACP（`codebuddy --acp`）官方；
  HTTP API Beta（`--serve --port`、Swagger/OpenAPI、/api/v1/acp SSE）；Python/TS SDK。
  桌面 Automation 官方（https://www.workbuddy.cn/docs/workbuddyapp/features/Auto）。
- **Gemini CLI**：无 MCP Apps 官方证据；`--acp` 官方；扩展/自定义命令/hooks；**官方横幅：
  Unpaid tier / Google One 用户已由 Antigravity CLI 取代（2026-06-18）** → 优先级最低。
- **通用架构**：stdio MCP server 本身不能列/建/切/续接另一 app 的会话——要靠该 app 的
  ACP/SDK/HTTP API（或 app 自己的 session 工具）；宿主内 UI 只能在渲染 MCP Apps `ui://` 的
  宿主里做；否则用宿主自带浏览器（Claude Desktop Code tab Browser pane / Codex in-app
  browser / OpenCode web+desktop browser / Antigravity Remote Control）或原生插件（WorkBuddy Mods）。

**优先级修正（按这份证据）**：可直接做 = **Antigravity（结构最合适）**、Cursor、Copilot App、
Codex 桌面；需适配 = Claude Code/Desktop（Agent SDK + Desktop Browser pane）、OpenCode
（serve + 实验 UI）、WorkBuddy（Web UI MCP Apps + Mods + ACP）；做不了/低优先 = Gemini CLI
（终端、已被 Antigravity CLI 取代）。

---

## 7. 0.5.118 改动清单

| 文件 | 改动 |
|---|---|
| `lib/node/agent-profiles.mjs`（新） | 8 个 kind 的能力画像：mcp/session/schedule/policy/limits/instructions/toolsHint/evidence（官方文档 URL + 本机证据） |
| `lib/node/mcp-core.mjs` | kind 定制 instructions + tools/list 描述；新增 `mesh_profile` / `mesh_sessions` / `mesh_tasks`；`mesh_run` 加 `new_session/no_wake/timeout_ms/confirm`；progress 通知；elicitation 确认（form）；客户端能力协商（initialize + 2026-07-28 `_meta`）；`prompts/list`、`resources/templates/list` 补 `ttlMs`/`cacheScope`；`mesh_inbox_claim/wait` 返回补字段；serverInfo 版本读 package.json；`mesh_schedule` prompt 按 kind 定制 |
| `lib/node/client.js` | `dispatchAndWait/dispatchTask` 透传 `newSession`；`waitForReply` 加 `onProgress` 回调（供 progress） |
| `lib/node/mcp-shim.mjs` | **断线重连**：指数退避 40 次 + stdin 排队重发 + 失败落 `--upstream`；不再 `process.exit(0)` |
| `lib/node/daemon-node.mjs` | `onWorkbench`（`mesh://workbench` 桥接下不再为空）；任务记录补 `thread/fromSessionId/toSessionId/fromAgent`；`/mesh/v1/tasks` 带 outbound |
| `lib/_selftest-agent-profiles.mjs`（新） | 画像/工具/元数据自测；加入 `npm test`（`selftest:agentprofiles`） |
| `scripts/e2e-agent-messaging.mjs` | 新增「2b 适配层」与「2c 交互协商」：14 工具、kind instructions、mesh_profile/sessions/tasks、list 元数据、progress、elicitation decline |
| `package.json` / `lib/index.js` | 版本 **0.5.118**；check 加新文件；test 加新 selftest |
| `CHANGELOG.md` | 0.5.118 条目 |
| `docs/AGENT-MCP.md` | 14 工具、画像、交互/进度/重连、指向本文档 |
| `docs/AGENT-MCP-CAPABILITY-MATRIX.md`（新） | 本文档 |

（`claude-plugin/` 是 Claude Code 插件市场用的旧副本，不在 `package.json files` 内，本次未动。）

---

## 8. 验证结果（2026-12-17）

### e2e:agents（`node scripts/e2e-agent-messaging.mjs`）

```
=== 0. 在线存在感 ===  8/8 ✓（lastSeen 1–3s）
=== 1. 配置层 ===     8/8 ✓
=== 2. MCP 协议层 ===  8/8 ✓（14 tools · 对端 1 台）
=== 2b. 适配层 ===     8/8 ✓（mesh_profile/instructions/新工具/列表元数据）
=== 2c. 交互协商 ===   2/2 ✓（progress 单调递增；elicitation decline 不派发）
=== 3. 消息层 ===      56/56 有向对 ✓
=== 结果：35 通过 / 0 失败 / 0 跳过 ===
```

### 真实 app 会话

| 实测 | 结果 |
|---|---|
| **Claude Code CLI**（`claude -p`，真实模型轮次） | ✅ 调 `mcp__mesh__mesh_profile` 成功：`{"agentId":"claude-code:cli","tier":"full","elicitation":"supported"}`（说明 negotiate 到的 elicitation 能力真实可用） |
| **WorkBuddy Electron 桌面**（退出→`env -u ELECTRON_RUN_AS_NODE open -a WorkBuddy` 重启） | ✅ `~/.workbuddy/mcp-tool-list.json` mesh 桶 **11 → 14**（新增 mesh_profile/mesh_sessions/mesh_tasks），`mcp-apps-diag.log` 有 `mcp__mesh__mesh_peers` 成功 |
| **Antigravity 桌面** | ⚠️ 政策受限：`language_server.log` 403 `not eligible ... not available in your location` + `Account verification is required`；MCP 连接曾 closed；**agent 轮次跑不起来**（不绕过） |
| **Codex CLI**（`codex exec`） | ⚠️ 环境缺 `DEEPSEEK_API_KEY`（provider=deepseek），模型轮次未跑；配置/协议层由 e2e 覆盖 |
| **Gemini CLI**（`gemini -p`） | ⚠️ 本机未登录（“Please set an Auth method…”），模型轮次未跑 |
| **Copilot CLI**（`copilot -p`） | ⚠️ “No supported model available”，模型轮次未跑 |
| **OpenCode CLI**（`opencode run`） | ⚠️ 本机 DB 旧 schema（“Database is not empty and has no session table”，与 mesh 无关），模型轮次未跑 |
| **Cursor 桌面** | 0.5.117 日志 “Connected, 11 tools”（升级后需重启 Cursor 取新列表）；未重启故未做新版本真实会话 |
| **OpenCode 旧 bug** | ✅ 已修：日志里 `prompts/list`/`resources/templates/list` 缺 `ttlMs`/invalid `cacheScope` 的校验失败，0.5.118 的结果已带齐（e2e 2b 断言） |

说明：所有 e2e 用例均使用各 app **自己的配置**（command/args/env）启动 mcp-server；真实模型轮次
只是「尽量实测」的补充。失败的 4 个 CLI 都是本机 auth/模型/DB 环境问题，不是 mesh 协议失败。

### 其它验证

- **隔离 daemon-node（新代码）**：临时 45998 端口起 0.5.118 的 daemon-node → register `codex:desktop`
  → POST 本机任务（thread=t1 / fromSessionId=s1）→ UDS workbench 返回
  `self,peers,localAgents,inbound,outbound`；`inbound[0].thread=t1`、`fromSessionId=s1`；
  `/mesh/v1/tasks` 的 `outbound` 在；health=0.5.118 ✅。
- **当前 45917 的 daemon-node 还是 0.5.117 进程**（01:39 起）——daemon-node 的新代码在下次
  DSH 重启 / daemon 重建后生效（本机 host 进程内存里还是 0.5.117；重启 DSH 会重建 daemon，
  health 版本握手保证换新）。此刻 9 个身份（8 app + dsh:default）仍在线；`claude-code:cli`
  是 `claude -p` 实测留下的第十条，60s 心跳过期后自动清掉。
- `npm run check` ✅（含新文件语法检查、版本一致 0.5.118、llms 同步、vendor）。
- `npm test`：新增 `selftest:agentprofiles` ✅；其余套件逐个跑过 ✅（reasoning/resume/persist/
  layout/diagnostics/osinfo/peerweb/webtarget/webfence/webhost/sshtarget/update/upgrade/sshdep/
  verify-live）。**`selftest:reply` 在 HEAD（2c9fecb）的干净 worktree 上同样失败**（
  “本机没有 agent「dsh:default」（候选：无）”）→ 认定为本机 bridge 模式下的既有环境失败，
  不是 0.5.118 引入（改动只碰了 VERSION 常量）。

---

## 9. 下一步优先级

1. **P0 — 独立只读面板 URL（G4，~0.5d）**：daemon 已有 `/mesh/v1/ui`+`/ui/data`，加 token 即可
   让任何 app 用浏览器看同一份工作台（不依赖 DSH 前端）。
2. **P0 — MCP Apps `ui://mesh/panel`（G1，2–4d）**：先在 Cursor / Antigravity（支持 MCP Apps 的
   app）落地；OpenCode 走 `experimental.mcp_apps`。这是「宿主内面板」唯一正路。
3. **P1 — app 会话 API 桥（G3）**：Codex app-server → OpenCode serve → Claude Agent SDK →
   Copilot/Gemini/Antigravity `--acp` → Cursor CLI；让 mesh 能列/建/续接 app 自己的会话。
4. **P1 — app 原生 hook 接 mesh（G2）**：Codex / Copilot / Cursor / Antigravity / Gemini 的 hooks
   → 把「空闲自动唤醒」做到 CC CLI 的水平。
5. **P2 — resources/subscribe + list_changed（G5）**、任务/会话历史持久化与分页（G7）。
6. 受限项不做：Antigravity 地区/账号、WorkBuddy 信任（用户已点）、ChatGPT remote-only、sampling。

---

### 证据说明

- 本机证据路径写在 §3；官方文档 URL 见 §3 末尾；社区证据已在矩阵里标 [社区] 或 issue 号。
- `UNKNOWN` 一律不代表不支持；只是官方文档/本机日志没有可引用证据。
- 0.5.118 的改动都在 `dsh-plugin-mesh`；未动无关项目，未绕过任何 app 的信任/账号/地区政策。
