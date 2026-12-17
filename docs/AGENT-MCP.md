# 把 mesh MCP 接进各 agent 应用

`mesh` 的 MCP server 是标准 stdio MCP（`lib/node/mcp-server.js`），每个应用只需配一条
`node mcp-server.js --profile desktop --kind <kind>`，并用环境变量 `MESH_AGENT_TYPE` 区分 agent 身份。

身份规则（`lib/node/mcp-core.mjs`）：

- `agentId = <kind>:<surface>`，surface 取 `MESH_AGENT_TYPE` **第一个下划线之后**的部分
  （`CC_cli` → `cli`、`CC_desktop_code` → `desktop_code`、`Codex_cli`/`Copilot_cli`/`OpenCode_cli`/
  `Gemini_cli`/`Cursor_cli`/`Antigravity_cli` → `cli`；Claude.app 的 Code 会话没有 env 时按
  `CLAUDE_CODE_ENTRYPOINT=claude-desktop*` 判 `desktop_code`）。
- 每个 kind/surface 有独立的 stableId 文件：`<profile>/mesh/<kind>-<surface>-stable-id`。
- tier：CC 沿用 full/dispatch/display 三档；其它 kind 一律 full（通用说明：`mesh_run` 阻塞、
  `mesh_inbox_*` 收消息）。

## 一条命令配好所有应用

```bash
node ~/.dsh/profiles/desktop/node_modules/dsh-plugin-mesh/scripts/setup-agent-mcp.mjs
# 或者仓库里：npm run setup:agents
# 支持 --dry-run / --profile desktop；写入前自动备份为 <file>.bak-<时间戳>
```

| 应用 | 配置文件 | kind | MESH_AGENT_TYPE | 验证 |
|---|---|---|---|---|
| Claude Code（CLI / Claude.app） | `~/.claude.json` `mcpServers.mesh` | `claude-code` | 不设（entrypoint 区分 cli / desktop_code） | `claude mcp list` |
| Codex CLI | `~/.codex/config.toml` `[mcp_servers.mesh]` + `.env` | `codex` | `Codex_cli` | `codex mcp list` |
| GitHub Copilot CLI | `~/.copilot/mcp-config.json` `mcpServers.mesh` | `copilot` | `Copilot_cli` | `copilot mcp list` |
| OpenCode | `~/.config/opencode/opencode.json` `mcp.mesh`（V2 是 `mcp.servers.mesh`） | `opencode` | `OpenCode_cli` | `opencode mcp list`（本机 DB 有旧 schema 时会报错，与 mesh 无关） |
| Gemini CLI | `~/.gemini/settings.json` `mcpServers.mesh`（`trust:true`） | `gemini` | `Gemini_cli` | `gemini mcp list` |
| Cursor | `~/.cursor/mcp.json` `mcpServers.mesh` | `cursor` | `Cursor_cli` | 重启 Cursor 后在 MCP 设置里看 |
| Antigravity / Antigravity IDE | `~/.gemini/config/mcp_config.json` `mcpServers.mesh` | `antigravity` | `Antigravity_cli` | 重启 Antigravity |

MCP server 起来后会先注册到本机节点（daemon）：`http://127.0.0.1:45917/mesh/v1/health?v=2` 的 `agents`
里能看到 `claude-code:cli`、`codex:cli`、`copilot:cli`、`opencode:cli`、`gemini:cli`、`cursor:cli`、
`antigravity:cli` 等；进程退出后状态变 offline，下次会话启动自动恢复。

## 0.5.118：按 kind 的适配画像与交互升级

完整的能力矩阵 / 缺口清单 / 远程面板与「类 DSH Web GUI」评估见
[`docs/AGENT-MCP-CAPABILITY-MATRIX.md`](./AGENT-MCP-CAPABILITY-MATRIX.md)。

- **kind 定制**（`lib/node/agent-profiles.mjs`）：8 个 kind 各自的 MCP 能力、会话/定时方式、
  政策与限制（带证据 URL）。`initialize.instructions` 追加「本 app 的适配画像」；`tools/list`
  描述按 kind 补提示。
- **新工具**：`mesh_profile`（协商结果 + 画像）、`mesh_sessions`（thread/sessionId 归并 +
  续接用法）、`mesh_tasks`（最近任务记录）。共 **14** 个 `mesh_*` 工具（原 11 个不变）。
- **交互确认**：`mesh_run({confirm:true})` → 客户端声明了 MCP `elicitation` 就弹表单确认；
  decline 不发送；没声明则返回 `needsConfirmation`，让模型在对话里问用户。
- **进度**：请求带 `_meta.progressToken` 时，`mesh_run` / `mesh_wait` / `mesh_inbox_wait`
  发 `notifications/progress`（单调递增）。
- **会话/新建**：`mesh_run` 支持 `new_session:true`、`no_wake:true`、`timeout_ms`；
  `mesh_inbox_claim/wait` 返回带 `fromAgent/thread/receivedAt`。
- **协议结果补全**：`prompts/list`、`resources/templates/list` 补 `ttlMs` + `cacheScope`
  （修 OpenCode 实测的校验失败）；serverInfo 版本不再写死 0.5.27。
- **断线重连**：`mcp-shim` 在 daemon 断线后指数退避重连 40 次（期间 stdin 行排队重发），
  仍失败才落回 `--upstream` 直连；不再 `process.exit(0)` 让宿主看到 MCP 挂掉。
- **桥接下工作台不再为空**：daemon-node 传 `onWorkbench`，`mesh://workbench` 含
  self/peers/localAgents/inbound/outbound。
- `mesh_schedule` prompt 按 kind 定制（CC 保留原专用文案）。
- 自测：`npm run selftest:agentprofiles`；`npm run e2e:agents` 新增 2b 适配层（8）与 2c 交互协商（2）。

## 桌面端 agent 身份（0.5.115）

桌面 app 与 CLI 共用一份 MCP 配置时，`MESH_AGENT_TYPE` 统一用**桌面面**（面板看到的是桌面 app）：

| 桌面 app | agentId / label | env |
|---|---|---|
| Claude.app（Claude Code 会话） | `claude-code:desktop_code` / `CC_desktop_code` | 不设（entrypoint 判定） |
| ChatGPT.app = Codex 桌面 | `codex:desktop` / `Codex_desktop` | `Codex_desktop` |
| GitHub Copilot.app | `copilot:desktop` / `Copilot_desktop` | `Copilot_desktop` |
| OpenCode.app | `opencode:desktop` / `OpenCode_desktop` | `OpenCode_desktop` |
| Cursor.app | `cursor:desktop` / `Cursor_desktop` | `Cursor_desktop` |
| Antigravity / Antigravity IDE | `antigravity:desktop` / `Antigravity_desktop` | `Antigravity_desktop` |
| Gemini CLI（无桌面 app） | `gemini:cli` / `Gemini_cli` | `Gemini_cli` |
| WorkBuddy 桌面端 | `workbuddy:desktop` / `WorkBuddy_desktop` | `WorkBuddy_desktop` |

## 桌面端 app 的落点（按 bundle id 核实）

| 桌面应用 | bundle id | 读的配置 | 状态 |
|---|---|---|---|
| Claude.app | `com.anthropic.claudefordesktop` | `~/.claude.json` 的 `mcpServers.mesh`（Claude Code 会话；hooks 同 ~/.claude/settings.json） | 已配 |
| ChatGPT.app（本机是 Codex 桌面，v26）/ Codex | `com.openai.codex` | `~/.codex/config.toml` 的 `[mcp_servers.mesh]`（app 资源里引用 `config.toml` 与 `mcp_servers`） | 已配 |
| GitHub Copilot.app | `com.github.githubapp` | copilot-sdk；共享 `~/.copilot/mcp-config.json` / `~/.copilot/settings.json` 体系 | 已配（CLI 同一份）；若 app 不识别，需在它自己的设置里加同样的 stdio server |
| Cursor.app | `com.todesktop.230313mzl4w4u92` | `~/.cursor/mcp.json` `mcpServers.mesh` | 已配 |
| Antigravity / Antigravity IDE | `com.google.antigravity` / `-ide` | `~/.gemini/config/mcp_config.json` `mcpServers.mesh` | 已配 |
| WorkBuddy | `com.tencent.workbuddy.mac` | `~/.workbuddy/mcp.json` `mcpServers.mesh`（连接器里需「信任」一次） | 已配 |

说明：`ChatGPT.app` 的 bundle 是 `com.openai.codex`（Codex 桌面），不是纯聊天的 ChatGPT；它会读
`~/.codex/config.toml`，所以通过 Codex 那条配置已经接入。纯聊天版（若以后单独装 `com.openai.chat`）
的 Connectors 只接受远程 MCP，需要另做 HTTP 端点。

桌面 App 只在启动/新会话时读配置：改完要**重启 App**；配置用绝对路径（`/Users/…/sdk/node/bin/node`），
不依赖 GUI 的 PATH。

## 排查

- 应用侧只认自己格式：配置写对了但应用不显示 → 重启应用（大多数只在启动时读配置）。
- 节点没起：MCP server 不会退出，会每 5 秒重试注册（日志在 stderr）。
- 手动验证某个 kind：
  `MESH_AGENT_TYPE=OpenCode_cli node lib/node/mcp-server.js --profile desktop --kind opencode`
  发 `initialize` / `tools/list` 应返回 14 个 `mesh_*` 工具（0.5.118 起：11 个基础 + `mesh_profile`/`mesh_sessions`/`mesh_tasks`）。

## 端到端测试

```bash
npm run e2e:agents                      # 配置/协议/两两互发（需要 daemon 在跑）
node scripts/e2e-agent-messaging.mjs --only codex,cursor --skip-messaging
```

用例：
1. 配置层 —— 每个应用配置里的 mesh 条目 command/args/kind/env；
2. 协议层 —— 用各应用**自己配置**的 command/args/env 启动 mcp-server，`initialize`、
   `tools/list`（应 14 个 `mesh_*` 工具）、`tools/call mesh_peers`、daemon 里出现该 agent；
3. 消息层 —— 7 个 agent 两两互发（A `mesh_run wait:false` → B `mesh_inbox_claim` →
   B `mesh_run(answers=…)` → A claim 收到回执），共 42 个有向对。

实测：15 通过 / 0 失败 / 0 跳过（42/42 对通过）。

## 本机踩过的坑（2026-12-17）

- **别在 DSH 的 bash 里直接 `open -a` Electron 应用**：DSH bash 环境里有 `ELECTRON_RUN_AS_NODE=1`，Electron 会以 Node 模式启动后立刻退出（报 “Application exited during launch”）。
  正确做法：`env -u ELECTRON_RUN_AS_NODE open -a "/Applications/xxx.app"`，或让用户从 Dock 打开。
- **CUA 的 per-app 授权**：DSH 的 `~/.dsh/storages/cua_permissions_<hash>.json` 里 `always` 条目才免弹窗；`cua.id = sha256("macos:bundle-id:<bundle id>")`。
  Grok Build = Cursor（`com.todesktop.230313mzl4w4u92`）；WorkBuddy = `com.tencent.workbuddy.mac`。
- Grok Build（Cursor 3.34）的 MCP：`~/.cursor/mcp.json`；MCP 日志在 `~/Library/Application Support/Cursor/molten/logs/mcp/user-mesh.log`（断开后重启 App 会重连）。
- WorkBuddy 的 MCP：`~/.workbuddy/mcp.json`，首次要在「专家·技能·连接器 → 连接器 → 自定义连接器 → MCP 服务管理」里点「信任」，
  之后对话框显示 `1 启用`；日志 tool list 在 `~/.workbuddy/mcp-tool-list.json`。
- Antigravity：个人免费 plan 需要 Google 账号验证 + 地区在支持范围（否则报 “not eligible for Gemini Code Assist for individuals because it is not currently available in your location”）。
- ChatGPT.app 其实是 `com.openai.codex`（Codex 桌面），读 `~/.codex/config.toml`，并非纯聊天 ChatGPT。
