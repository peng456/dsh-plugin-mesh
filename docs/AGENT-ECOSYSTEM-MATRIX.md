# 主流 Agent 生态通信能力调研矩阵（海外 + 国内）

调研日期：2026-12-21 · 分支：`feat/desktop-agents-mcp`
目标：为 `dsh-plugin-mesh` 统一规划 **全双工（Full-duplex）** 与 **半双工（Half-duplex）** 接入路线，覆盖海外主流及中国高用户量桌面端 / CLI agent。

> 证据分级：**[本机实测]**（已安装/配置/跑通）、**[npm/官方]**（官方文档或 npm registry 核实）、**[社区]**（社区文档/issue，待本机安装验证）、**UNKNOWN**（未核实）。

---

## 0. 通信分层定义（统一口径）

| 层级 | 定义 | 典型机制 | Mesh `delivery` / `presence` |
| :--- | :--- | :--- | :--- |
| **全双工 · 原生推送** | A ↔ B 双向随时主动发消息，空闲也能秒醒 | 宿主原生桥（`ctx.agents`）、Sidecar + `agentapi --as-user`、CLI hook + 常驻 waiter | `delivery: "push"` / `"hook"`，`presence: "connected"` |
| **全双工 · ACP/RPC 桥** | 通过标准 JSON-RPC（`--acp` / `--mode rpc` / `app-server` / `serve` HTTP API）由 `bridge.mjs` 托管子进程实现双向推拉 | `agy acp`、`codebuddy-acp-server`、`qwen --acp`、`kimi --acp`、`qodercli --acp`、`opencode acp`、`copilot --acp`、`gemini --acp`、`kiro-cli acp`、`pi --mode rpc`、`codex app-server` | 接桥后升级为 `delivery: "push"`；未接桥时为 `poll` |
| **半双工（Inbox）** | A 能主动 `mesh_run` 并阻塞等回执；入站任务进 daemon 收件箱，靠用户触发、定时任务或 shell 长轮询拉取 | 标准 stdio MCP (`mesh_inbox_claim` / `peek` / `wait` / `ack`) + 宿主 Automations/cron | `delivery: "poll"`，`presence: "standby"`（仅 `app-presence` 保活）或 `"connected"` |

---

## 1. 全量矩阵（按生态分组）

### 1.1 中国国内主流 Agent（重点覆盖）

| 产品 / 厂商 | 形态 | 本机状态 | 通信分层 | MCP 配置路径 | 主动唤醒 / 会话控制 | 证据 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **DSH Desktop**（DeepSeek） | 桌面 + Web GUI | ✅ 已装 | **全双工（原生）** | 内置插件 | `bridge.mjs` + `ctx.agents` | [本机实测] |
| **WorkBuddy**（腾讯） | 桌面 Electron | ✅ 已装 & 已接 | **半双工** | `~/.workbuddy/mcp.json`（需首次「信任」） | 桌面 Automation；桌面无已证实跨会话唤醒 API | [本机实测] |
| **CodeBuddy Code**（腾讯，`@tencent-ai/codebuddy-code`） | CLI / IDE | 未装（npm `2.191.3`） | **全双工（ACP/HTTP）** | `~/.codebuddy/mcp.json`（`codebuddy mcp add`） | **`codebuddy-acp-server`** / `--acp` / `--serve` HTTP API + Mods + hooks | [npm/官方] |
| **Qwen Code**（阿里通义，`@qwen-code/qwen-code`） | CLI（Apache-2.0） | 未装（npm `0.30.9`） | **全双工（ACP/Hook）** | `~/.qwen/settings.json`（`mcpServers`） | `--acp` + 生命周期 hooks（`SessionStart`/`UserPromptSubmit`/`PreToolUse`/`PostToolUse`/`Stop`） | [npm/官方] |
| **Kimi Code**（月之暗面 Moonshot） | CLI / IDE 扩展 | 未装 | **全双工（ACP/Hook）** | `~/.kimi-code/mcp.json`（旧版 `~/.kimi/mcp.json`） | `kimi --acp` + **16 事件 hooks**（`~/.kimi-code/config.toml` `[[hooks]]`） | [官方] |
| **Qoder CLI**（阿里，`@qoder-ai/qodercli`） | CLI / 桌面 | 未装（npm `1.2.2`） | **全双工（ACP/Hook）** | `~/.qoder/settings.json`（`mcpServers` + `hooks`） | `-p` 无头、ACP 协议、`SessionStart`/`PreToolUse` hooks | [npm/官方] |
| **Trae IDE**（字节跳动） | 桌面 IDE | 未装 | **半双工** | 项目级 `.trae/mcp.json` + 全局 Settings > MCP JSON | 无已证实外部唤醒 API | [官方] |
| **ZCode / GLM**（智谱 AI） | CLI | 未装 | **半双工**（待验证） | `~/.zcode/cli/config.json` | hooks/plugins 待本机安装验证 | [社区] |
| **通义灵码 Lingma**（阿里） | IDE 插件 | 未装 | **半双工** | `~/.lingma/` | 正向演进至 Qoder；以 Qoder 适配为主 | [官方] |
| **MiniMax Code**（MiniMax） | CLI | 未装 | **半双工**（待验证） | `~/.minimax/mcp.json` | 待本机安装验证 | [社区] |
| **MarsCode / Cosine**（字节） | IDE / CLI | 未装 | **半双工**（待验证） | `~/.cosine/mcp.json`（Cosine 变体） | 待核实官方 CLI 形态 | [社区] |

### 1.2 海外主流 Agent

| 产品 / 厂商 | 形态 | 本机状态 | 通信分层 | MCP 配置路径 | 主动唤醒 / 会话控制 | 证据 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Antigravity (`agy`)**（Google） | 桌面 + IDE + CLI | ✅ 已装 & **已适配** | **全双工（Sidecar）** | `~/.gemini/config/mcp_config.json` | **Sidecar + `agentapi send-message --as-user`**（`lib/node/agy-bridge.mjs`）+ `agy acp` | [本机实测] |
| **Claude Code CLI**（Anthropic） | CLI | ✅ 已装 & 已接 | **全双工（Hook/跨会话）** | `~/.claude.json` | hook + waiter + `ListAgents` / `SendMessage` | [本机实测] |
| **Claude Desktop (Code tab)** | 桌面 Electron | ✅ 已装 & 已接 | **半双工** | `~/.claude.json` | scheduled tasks (`mesh-inbox-poll`) | [本机实测] |
| **Pi CLI**（Coding Agent） | CLI | ✅ 已装（待写入配置） | **全双工（RPC）** | `~/.pi/agent/mcp.json`（`pi mcp add`） | `--mode rpc` / `--mode json` / `-p` / `--session-id` / `--fork` | [本机实测] |
| **Codex**（OpenAI / ChatGPT.app） | 桌面 + CLI | ✅ 已装 & 已接 | **全双工（app-server）** / 桌面半双工 | `~/.codex/config.toml` | `app-server` JSON-RPC（`thread/*`, `turn/start`）；桌面 Automations | [本机实测] |
| **GitHub Copilot** | CLI + App | ✅ 已装 & 已接 | **全双工（ACP）** | `~/.copilot/mcp-config.json` | `--acp`、`/every`（会话内定时）、hooks | [本机实测] |
| **OpenCode** | 桌面 + CLI | ✅ 已装 & 已接 | **全双工（ACP/HTTP）** | `~/.config/opencode/opencode.json` | `opencode acp`、`opencode serve` HTTP session API、Automations | [本机实测] |
| **Cursor** | 桌面 IDE + CLI | ✅ 已装 & 已接 | **全双工（ACP）** | `~/.cursor/mcp.json` | CLI `agent acp`、MCP Apps 支持 | [本机实测] |
| **Gemini CLI**（Google） | CLI | ✅ 已装 & 已接 | **全双工（ACP）** | `~/.gemini/settings.json` | `--acp`、`--resume`、progress 支持；个人免费端逐步由 `agy` 替代 | [本机实测] |
| **Kiro CLI**（AWS） | CLI + IDE | 未装 | **全双工（ACP/Hook）** | `~/.kiro/settings/mcp.json` | `kiro-cli acp`、`chat --no-interactive`、hooks | [官方] |
| **Goose**（Block 开源） | CLI + 桌面 | 未装 | **半双工** | `~/.config/goose/config.yaml`（YAML） | 非交互安装 (`CONFIGURE=false`)；需 YAML 写入器 | [官方] |
| **Cline**（VS Code / CLI） | 扩展 + CLI | 未装 | **半双工** | `~/.cline/data/settings/cline_mcp_settings.json` | `.clinerules/hooks/PreToolUse`（偏向门控而非唤醒） | [官方] |
| **Windsurf**（Codeium） | 桌面 IDE | 未装 | **半双工** | `~/.codeium/windsurf/mcp_config.json` | 无已证实外部唤醒 API | [官方] |
| **Kilo Code**（开源） | 扩展 + CLI | 未装 | **半双工** | `~/.config/kilo/kilo.jsonc`（顶级键 `mcp`） | 暂无已证实外部唤醒 API | [官方] |
| **Factory Droid** | CLI + 桌面 | 未装 | **半双工** | `~/.factory/mcp.json` | 待核实 | [官方] |
| **Zed** | 桌面编辑器 | 未装 | **ACP 宿主** | `~/.config/zed/settings.json` | 可作为 ACP 客户端挂载其他 agent | [官方] |

---

## 2. 统一接入架构（一份代码库支持全部）

```text
mesh daemon-node (UDS, 45917)
   │
   ├── 1. 全双工 · 原生桥：lib/node/bridge.mjs（DSH、Antigravity Sidecar agy-bridge.mjs）
   ├── 2. 全双工 · ACP/RPC 通用桥（下一切片）：一个 acp-bridge.mjs 驱动 10+ 支持 --acp/--mode rpc 的 CLI
   ├── 3. 全双工 · Hook + Waiter：Claude Code CLI（已通）、可复制到 Qwen / Kimi / Qoder / Kiro
   └── 4. 半双工 · MCP + setup-agent-mcp.mjs：统一写入各宿主配置（未装跳过），靠 mesh_inbox_claim 兜底
```

---

## 3. 本轮建议的落地顺序

1. **P0（本机已装，立即可测）**：给 **`pi`** 写入 `~/.pi/agent/mcp.json` 并跑协议验证；评估 **`pi --mode rpc`** / **`opencode acp`** 作为第一个通用全双工桥原型。
2. **P0（国内用户量最高、npm 直接可装）**：实测安装 **`@tencent-ai/codebuddy-code`**（含 `codebuddy-acp-server`）与 **`@qwen-code/qwen-code`**（Apache-2.0，多模型免绑定）。
3. **P1（国内高热度）**：**Kimi Code**（16 事件 hook + `--acp`）、**Qoder CLI**（`--acp` + hooks）、**Trae**。
4. **P1（通用 ACP 桥）**：写一个 `lib/node/acp-bridge.mjs`，复用 `bridge.mjs` 与 `thread ↔ sessionId` 持久化，一次解锁 Qwen / Kimi / CodeBuddy / Qoder / Kiro / OpenCode / Copilot / Gemini / Cursor CLI。
5. **P2（YAML / JSONC 特殊配置器）**：补 `Goose`（YAML）和 `Kilo`（JSONC）。
