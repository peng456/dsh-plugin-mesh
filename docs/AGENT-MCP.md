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

## 不能直接接的

- **ChatGPT.app**：Connectors 只接受远程 MCP（HTTPS），不能拉起本地 stdio。要接需要把 mesh MCP
  包成 Streamable HTTP 端点并暴露到公网/隧道（加鉴权），然后在 ChatGPT 设置里加 connector —— 未做。
- **GitHub Copilot.app（桌面应用）**：未发现本机 MCP 配置文件入口；CLI 那条已配好。
  如果桌面版复用 `~/.copilot/mcp-config.json` 则自动生效。

## 排查

- 应用侧只认自己格式：配置写对了但应用不显示 → 重启应用（大多数只在启动时读配置）。
- 节点没起：MCP server 不会退出，会每 5 秒重试注册（日志在 stderr）。
- 手动验证某个 kind：
  `MESH_AGENT_TYPE=OpenCode_cli node lib/node/mcp-server.js --profile desktop --kind opencode`
  发 `initialize` / `tools/list` 应返回 11 个 `mesh_*` 工具。
