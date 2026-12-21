/**
 * 每个 agent 应用（kind）的 mesh 适配画像。
 *
 * 为什么需要它：dsh-plugin-mesh 用同一套 stdio MCP server 接入 8 个 app，但它们的
 * 宿主能力、会话/页面管理方式、定时能力、MCP 协商能力、技术政策完全不同。
 * 同一段 instructions 教 CC「用 ListAgents/SendMessage」对 WorkBuddy 就是错话；
 * 把「可以做 elicitation 确认」写给不支持 elicitation 的客户端，模型只会反复失败。
 *
 * 这里只放**有证据**的结论：本机配置/日志/实测，以及官方文档 URL（见 evidence）。
 * 查不到的就写 unknown，不要猜。官方文档细节与证据全文见 docs/AGENT-MCP-CAPABILITY-MATRIX.md。
 *
 * 注意：这份数据是给**模型看**的指导，不是访问控制。所有工具仍在所有 kind 上
 * 暴露（向后兼容：e2e 与老用户都按 11 个基础工具检查）。各客户端不支持的能力，
 * 由 mcp-core 在运行时按 MCP 协商结果（client capabilities）再判定。
 */

/** @typedef {{tools:boolean|string,resources:boolean|string,prompts:boolean|string,elicitation:string,sampling:string,progress:string,notifications:string}} McpSupport */

export const AGENT_PROFILES = {
  "claude-code": {
    app: "Claude Code / Claude.app（Code 会话）",
    label: "CC",
    duplex: "full",
    surfaces: ["desktop_code", "cli", "desktop_home"],
    transport: "stdio：~/.claude.json mcpServers.mesh（CLI 与 Claude.app 共用同一份）；Claude Code 也支持 HTTP/SSE/WebSocket MCP",
    mcp: {
      tools: true, resources: true, prompts: true,
      elicitation: "yes（form+URL；v2.1.287+）", sampling: "no", progress: "yes（官方超时文档按 progress 判活）",
      notifications: "tools/list_changed yes",
    },
    session: "CLI：claude -p / --resume / --continue / --session-id / --fork-session；/resume、/list-agents。跨会话：ListAgents / SendMessage（同机 socket；接收方 idle 时会被唤醒）——8 个 app 里唯一已证实的跨会话消息。",
    schedule: "有：Desktop scheduled tasks、/loop、cron scheduling tools、Cloud routines；本机 ~/.claude/scheduled-tasks 已放 mesh-inbox-poll。",
    policy: "本地 stdio MCP 可用；企业有 managed allowedMcpServers/deniedMcpServers；项目 .mcp.json 需 workspace trust。-p 模式不弹 workspace trust。MCP Apps UI 只有 Claude Desktop 渲染，Claude Code 不渲染（@ 列表也不出现）。",
    limits: "单次 MCP 调用：本机 skill 记 ~60s；官方 per-server timeout / MCP_TOOL_TIMEOUT（未设≈28h），MCP_TIMEOUT 默认 60s 是启动响应。保守做法：mesh_run wait:false + mesh_wait 分段等。desktop_code 没有 hook，空闲不会自动醒。",
    instructions: [
      "你的宿主是 Claude Code / Claude.app。MCP prompts 出现在 / 菜单（mesh_send、mesh_peers、mesh_schedule），MCP resources 可在 @ 里引用（mesh://workbench、mesh://peers/<机器>）。",
      "CLI（full tier）有 hook + 常驻等待器，空闲也能被唤醒；桌面 Code 会话（dispatch tier）没有——用定时任务兜底：mesh_inbox_claim → ListAgents / SendMessage（或 ccd_session_mgmt.send_message）投递到会话 → mesh_inbox_ack。",
      "单次 MCP 调用保守按 60s 算：等回执用 mesh_run wait:false 拿 task_id，再 mesh_wait 分段等。",
    ],
    toolsHint: {
      mesh_inbox_claim: "CC 定时兜底时先 claim（带租约）再投递；CLI 有 hook 时由等待器处理。",
    },
    evidence: [
      "https://code.claude.com/docs/en/mcp",
      "https://code.claude.com/docs/en/cross-session-messaging",
      "https://code.claude.com/docs/en/scheduled-tasks",
      "https://code.claude.com/docs/en/hooks",
      "本机 ~/.claude.json mcpServers.mesh；~/.claude/scheduled-tasks/mesh-inbox-poll/SKILL.md",
    ],
  },

  codex: {
    app: "Codex 桌面（ChatGPT.app, com.openai.codex）/ Codex CLI",
    label: "Codex",
    duplex: "acp",
    surfaces: ["desktop", "cli"],
    transport: "stdio：[mcp_servers.mesh] in ~/.codex/config.toml（桌面 app 与 CLI 共用；ChatGPT.app 的 bundle 就是 Codex）；也支持 Streamable HTTP",
    mcp: {
      tools: true, resources: "yes（内置 list_mcp_resources/read_mcp_resource 工具）", prompts: "no（open issue #5059）",
      elicitation: "yes（app-server API；form 需 opt-in；CLI 未证实）", sampling: "unknown", progress: "unknown",
      notifications: "list_changed 收到但不刷新（#37417）",
    },
    session: "codex exec / codex resume / codex exec resume --last；app-server thread/list、thread/start、thread/resume、thread/fork、turn/start。无已证实的跨会话 SendMessage。",
    schedule: "有：Codex 桌面 App 的 Automations（cron/事件触发，新会话）；CLI 没有调度 UI。也可由 DSH schedule 派发到 codex:desktop。",
    policy: "本地 stdio + Streamable HTTP 可用；[mcp_servers.mesh] 无需信任字段；权限确认走 Codex 自己的审批。ChatGPT 聊天版 Connectors 只接受远程 MCP（另一个产品；本地要 Secure MCP Tunnel）。",
    limits: "tool_timeout_sec 默认 60s；startup_timeout_sec 默认 10s；没有 hook 时需要定时任务/主动拉。",
    instructions: [
      "你的宿主是 Codex（ChatGPT.app 内的 Codex 桌面 / Codex CLI）。配置来自 ~/.codex/config.toml 的 [mcp_servers.mesh]。",
      "没有 hook：用 mesh_inbox_claim/peek 主动拉，或建一个 Automations 周期任务（提示词：mesh_inbox_claim → 处理 → mesh_run answers=… 回执 → mesh_inbox_ack）。",
      "长任务用 mesh_run wait:false + mesh_wait 分段（tool_timeout_sec 默认 60s）。Codex 能读 MCP resources，但没有 MCP prompts；续接旧会话是用户的 codex resume。",
    ],
    toolsHint: {
      mesh_run: "先看 mesh_profile 的 kind 画像；长任务传 wait:false。",
    },
    evidence: [
      "https://developers.openai.com/codex/mcp",
      "https://developers.openai.com/codex/config-reference",
      "https://learn.chatgpt.com/docs/automations?surface=cli",
      "本机 ~/.codex/config.toml [mcp_servers.mesh]；~/.codex/sessions 2026-12-16 rollout（mcp__mesh 调用）",
    ],
  },

  copilot: {
    app: "GitHub Copilot CLI / GitHub Copilot.app",
    label: "Copilot",
    duplex: "acp",
    surfaces: ["desktop", "cli"],
    transport: "stdio：~/.copilot/mcp-config.json mcpServers.mesh（type local，tools:['*']）；也支持 HTTP/SSE",
    mcp: {
      tools: true, resources: "no（open #1518/#1803：只支持 tools）", prompts: "no",
      elicitation: "yes（form；URL 走 SDK）", sampling: "yes（1.0.13+，需用户批准）", progress: "yes",
      notifications: "unknown",
    },
    session: "copilot -p / --resume / --continue / --session-id / --name；sessions list。无已证实的跨会话消息工具。",
    schedule: "有：/every <interval> <prompt>（min 10s / max 1 天）、/after；也有 hooks（sessionStart 等）。",
    policy: "org MCP policies + 每 server tools allowlist（本机 tools:['*']）、--allow-tool；--allow-all-mcp-server-instructions 才会一次性注入所有 server instructions（否则可能只读 allowlist 内的）。",
    limits: "timeout 默认 30000ms（工具发现+调用）；持续发 progress 的调用会在 10×timeout 后被取消。桌面 app 是否与 CLI 共用同一份 mcp-config 未证实。",
    instructions: [
      "你的宿主是 GitHub Copilot（CLI / 桌面 app，共用 ~/.copilot/mcp-config.json 的 mesh 条目）。",
      "Copilot 支持 MCP elicitation（表单）与 sampling；不支持 MCP resources/prompts。单次调用 timeout 默认 30s——长任务务必 mesh_run wait:false + mesh_wait 分段。",
      "有 /every（会话内定时）与 hooks：可 `/every 10s 检查 mesh 收件箱…`；或由 DSH schedule 派给 copilot:desktop。",
    ],
    evidence: [
      "https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers",
      "https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/schedule-prompts",
      "本机 ~/.copilot/mcp-config.json；~/.copilot/session-state/*/events.jsonl（mesh_peers/inbox_peek 已调用）",
    ],
  },

  opencode: {
    app: "OpenCode 桌面（ai.opencode.desktop）/ OpenCode CLI",
    label: "OpenCode",
    duplex: "acp",
    surfaces: ["desktop", "cli"],
    transport: "stdio：~/.config/opencode/opencode.json mcp.servers.mesh（V2）或 mcp.mesh（V1）；type local + command 数组 + environment；远程是 Streamable HTTP",
    mcp: {
      tools: true, resources: true, prompts: true,
      elicitation: "yes（form+URL）", sampling: "no", progress: "unknown", notifications: "unknown",
    },
    session: "opencode run --continue / --session ses_… / --fork；opencode session list；opencode serve 有 session API。无已证实的跨会话 SendMessage；Automations 可指定唤醒哪个 session。",
    schedule: "有：v2.4.3 Automations（侧边栏/Home，定时或事件驱动，能选唤醒哪个 session）；本机 automation 表 0 行。",
    policy: "permissions 模型；MCP Apps 只有 experimental.mcp_apps 开关才开（默认关）；本地 stdio 可用。",
    limits: "默认 timeout：startup 30s / catalog 30s / execution 12h，可按 server 配。**本机已知 bug**：prompts/list 与 resources/templates/list 因缺 ttlMs/invalid cacheScope 校验失败（0.5.118 修）。没有 hook/常驻等待器。",
    instructions: [
      "你的宿主是 OpenCode（桌面 app 或 CLI）。配置是 ~/.config/opencode/opencode.json 的 mcp.servers.mesh（V2）或 mcp.mesh（V1）。",
      "OpenCode 支持 MCP tools/resources/prompts 与 elicitation（表单）；不支持 sampling。用 mesh_profile 看协商结果。",
      "没有 hook/内置等待器：用 mesh_inbox_claim/peek 主动拉；周期任务用 OpenCode Automations（能指定唤醒的 session），或 DSH schedule。",
    ],
    evidence: [
      "https://opencode.ai/docs/mcp-servers/",
      "https://opencode.ai/changelog/v2.4.3",
      "本机 ~/.config/opencode/opencode.json；~/.local/share/opencode/log/opencode.log（mcp connected tools=11；prompts/list 校验失败）",
    ],
  },

  cursor: {
    app: "Cursor（com.todesktop.230313mzl4w4u92；Grok Build 也走这条）",
    label: "Cursor",
    duplex: "acp",
    surfaces: ["desktop", "cli"],
    transport: "stdio：~/.cursor/mcp.json mcpServers.mesh；也支持 SSE / Streamable HTTP",
    mcp: {
      tools: true, resources: true, prompts: true,
      elicitation: "yes", sampling: "unknown（支持表未列，社区称未支持）", progress: "unknown", notifications: "unknown",
    },
    session: "Cursor CLI：agent -p / --resume / --continue / agent ls / agent resume；桌面 chat/agent tab、Background Agents。无已证实的跨会话消息工具。",
    schedule: "有：Cursor Automations（云 agent，cron/事件触发）。",
    policy: "企业可控制允许的 MCP server/tool（permissions.json）；MCP Apps 支持；本地 stdio 可用。工具执行受 Auto-run/审批设置影响。",
    limits: "官方未公布 per-server 超时；社区反馈 MCP SDK 默认 60s。工具审批可能每次弹确认。",
    instructions: [
      "你的宿主是 Cursor。MCP 来源是 ~/.cursor/mcp.json 的 mcpServers.mesh（Grok Build 也走 Cursor 这条）。",
      "Cursor 支持 MCP tools/resources/prompts 与 elicitation；可能在每次工具调用前要用户点允许——遇到 pending 就告诉用户去 Cursor 设置里允许，不要重试到超时。",
      "没有 hook：周期收件箱用 Cursor Automations（云 agent，指不到本机）或 DSH schedule 派给 cursor:desktop。",
    ],
    evidence: [
      "https://cursor.com/docs/mcp",
      "https://cursor.com/docs/cli/reference/parameters",
      "https://cursor.com/docs/cloud-agent/automations.md",
      "本机 ~/.cursor/mcp.json；~/Library/Application Support/Cursor/molten/logs/mcp/user-mesh.log（Connected, 11 tools）",
    ],
  },

  antigravity: {
    app: "Antigravity / Antigravity IDE / agy CLI（com.google.antigravity）",
    label: "Antigravity",
    duplex: "full",
    surfaces: ["desktop"],
    transport: "stdio：~/.gemini/config/mcp_config.json mcpServers.mesh（与 Gemini CLI 的 ~/.gemini/settings.json 是两份）；也支持 Streamable HTTP（不支持 legacy SSE）",
    mcp: {
      tools: true, resources: true, prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown",
      notifications: "tools/list_changed yes",
    },
    session: "agy -p / --continue / --conversation <id>；/resume；agy conversations list。托管 Sidecar 内可用 `agentapi send-message --as-user` / `new-conversation`（见 lib/node/agy-bridge.mjs）实现实时 push 唤醒。",
    schedule: "有：/schedule（一次性或 cron）、/automation（后台自动化，原 Scheduled Tasks），以及 Sidecar 托管的 push 唤醒桥（lib/node/agy-bridge.mjs）。",
    policy: "**政策限制**：账号必须是 Antigravity 可用国家/地区 + 18+；未配置的 MCP 工具默认 Ask 模式（要用户点允许）；MCP Apps 支持。`agentapi send-message --as-user` 仅在 Antigravity 托管的 Sidecar 内可用。",
    limits: "timeoutSeconds 默认单次工具调用 180s、连接 300s；未启用 Sidecar 桥时退化为 poll/standby 收件箱；启用 lib/node/agy-bridge.mjs 后升级为 push/connected（agentapi 退出 0 仅代表入队，结果仍经 mesh_run answers=… 回执）。",
    instructions: [
      "你的宿主是 Antigravity（MCP 配置在 ~/.gemini/config/mcp_config.json，改完要重启 app）。",
      "Antigravity 支持 tools/resources、/schedule、/automation 与 Sidecar push 桥（lib/node/agy-bridge.mjs）；未配置的 MCP 工具默认 Ask 模式——需要用户点允许。",
      "若收到带有 `任务 ID` 与 `mesh_run({ peer: \"local\", ..., answers: \"...\" })` 提示的 [Mesh 任务]，完成后请调用该 mesh_run 回执。",
      "若你的账号/地区不在 Antigravity 支持范围（个人免费 plan 的地区资格），app 自身不可用——如实告诉用户，不要尝试绕过。",
    ],
    evidence: [
      "https://antigravity.google/docs/mcp/",
      "https://antigravity.google/docs/commands/schedule",
      "https://antigravity.google/docs/faq",
      "本机 ~/.gemini/config/mcp_config.json；~/Library/Logs/Antigravity/language_server.log（403 not eligible；MCP connection closed）",
    ],
  },

  workbuddy: {
    app: "WorkBuddy 桌面（腾讯，com.tencent.workbuddy.mac）",
    label: "WorkBuddy",
    duplex: "half",
    surfaces: ["desktop"],
    transport: "stdio：~/.workbuddy/mcp.json mcpServers.mesh（type stdio）；首次需在连接器里「信任」一次",
    mcp: {
      tools: true, resources: "unknown（桌面官方文档未讲协议细节）", prompts: "unknown（WorkBuddy Code CLI 支持 slash prompts）",
      elicitation: "unknown（社区逆向称 form+url）", sampling: "unknown", progress: "unknown", notifications: "unknown",
    },
    session: "桌面端会话在 app UI 里新建/切换/历史；WorkBuddy Code CLI 有 -p / -r/--resume / -c / --session-id。桌面无已证实的跨会话消息工具。",
    schedule: "有：桌面 Automation（定时/间隔任务）；CLI 有 CronCreate / CronList / CronDelete。",
    policy: "**信任门槛**：首次要在「专家·技能·连接器 → 连接器 → 自定义连接器 → MCP 服务管理」点「信任」；本机已信任（~/.workbuddy/mcp-approvals.json）。",
    limits: "桌面官方未公布 MCP 协议细节与超时。本机实测：11 个 mesh 工具加载成功、mcp__mesh__mesh_peers 已调用、MCP 连接 92ms ready。没有 hook。",
    instructions: [
      "你的宿主是 WorkBuddy（腾讯桌面端）。MCP 来源 ~/.workbuddy/mcp.json；首次要在连接器管理里点「信任」后 11 个 mesh_* 工具才出现。",
      "WorkBuddy 有桌面 Automation（定时/间隔）可用：把「检查 mesh 收件箱并回执」做成周期任务。用 mesh_profile 看当前协商到的 MCP 能力。",
      "没有 hook：实时性靠主动拉或 Automation；作业里用 mesh_inbox_claim → 处理 → mesh_run answers=… → mesh_inbox_ack。",
    ],
    evidence: [
      "https://www.workbuddy.ai/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Connector",
      "https://www.workbuddy.ai/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Automation",
      "本机 ~/.workbuddy/mcp-tool-list.json（11 工具）；mcp-approvals.json；logs/mcp-apps-diag.log（mesh_peers 调用成功）",
    ],
  },

  gemini: {
    app: "Gemini CLI（无桌面 app；桌面的是 Antigravity）",
    label: "Gemini",
    duplex: "acp",
    surfaces: ["cli"],
    transport: "stdio：~/.gemini/settings.json mcpServers.mesh（trust:true）；也支持 SSE / Streamable HTTP",
    mcp: {
      tools: true, resources: true, prompts: true,
      elicitation: "no（issue #28074：initialize 只声明 roots）", sampling: "no（#10704 not planned）",
      progress: "yes（源码处理 ProgressNotification）", notifications: "list_changed yes",
    },
    session: "gemini -p / --resume latest|index|UUID / --list-sessions / --delete-session / --session-id；无跨会话消息工具。",
    schedule: "无内置定时（命令行工具）；用 OS cron / GitHub Actions / DSH schedule 触发 gemini -p。",
    policy: "settings.json 里 mcpServers.<n>.trust:true 绕过工具确认；mcp.allowed/excluded 可限制；folder trust。本地 stdio 可用。",
    limits: "timeout 默认 600000ms（10 分钟）；--timeout 控制连接；没有 hook 自动化。",
    instructions: [
      "你的宿主是 Gemini CLI（~/.gemini/settings.json mcpServers.mesh，trust:true 才免确认）。Gemini CLI 支持 MCP resources（@server://…）与 prompts（斜杠命令）、progress 通知；不支持 elicitation 与 sampling。",
      "没有内置定时：用系统 cron/launchd 的 gemini -p，或 DSH schedule 派给 gemini:cli；收消息用 mesh_inbox_claim/peek。",
    ],
    evidence: [
      "https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md",
      "https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md",
      "本机 ~/.gemini/settings.json mcpServers.mesh（trust:true, MESH_AGENT_TYPE=Gemini_cli）",
    ],
  },

  pi: {
    app: "Pi Coding Agent CLI（本机已装）",
    label: "Pi",
    duplex: "acp",
    surfaces: ["cli"],
    transport: "stdio：~/.pi/agent/mcp.json mcpServers.mesh（项目级 .pi/mcp.json）；可用 `pi mcp add` 管理",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "pi -p / --continue / --resume / --session-id / --fork；支持 `--mode rpc`（JSON-RPC 长连接全双工驱动）和 `--mode json`。",
    schedule: "无内置定时 → 可用 `--mode rpc` 桥接成全双工，或由 OS cron / DSH schedule 触发 `pi -p`。",
    policy: "本地 stdio MCP 可用；支持 `--approve` / `--no-approve` 控制项目文件信任；支持 `--no-mcp` 关闭。",
    limits: "默认 exposure 为 codemode；如需直曝工具可配 exposure=direct。",
    instructions: [
      "你的宿主是 Pi CLI（~/.pi/agent/mcp.json）。支持 `--mode rpc` 与 `--session-id` 续接。",
      "未接 RPC 桥时按半双工处理：派活可用 mesh_run，收消息用 mesh_inbox_peek/claim/ack。",
    ],
    toolsHint: {},
    evidence: ["本机实测 /Users/zhanglipeng/sdk/node/bin/pi --help 与 pi mcp --help"],
  },

  qwen: {
    app: "Qwen Code CLI（阿里通义，Apache-2.0）",
    label: "Qwen",
    duplex: "acp",
    surfaces: ["cli"],
    transport: "stdio：~/.qwen/settings.json mcpServers.mesh（`qwen mcp add --transport stdio`）",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "支持 `--acp`（Agent Client Protocol）与无头模式；支持多模型（Qwen / OpenAI 兼容 / Anthropic / 本地 Ollama）。",
    schedule: "无内置 GUI 定时；支持生命周期 hooks（SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / Stop）。",
    policy: "开源 CLI（@qwen-code/qwen-code），本地 stdio MCP 可用。",
    limits: "未接 ACP/hook 桥时为半双工（mesh_inbox_claim/peek）。",
    instructions: [
      "你的宿主是 Qwen Code（~/.qwen/settings.json）。支持 --acp 与 hooks。",
      "收消息用 mesh_inbox_claim/peek，回执用 mesh_run answers=… 后 mesh_inbox_ack。",
    ],
    toolsHint: {},
    evidence: ["https://github.com/QwenLM/qwen-code", "https://www.npmjs.com/package/@qwen-code/qwen-code"],
  },

  kimi: {
    app: "Kimi Code CLI（月之暗面 Moonshot）",
    label: "Kimi",
    duplex: "acp",
    surfaces: ["cli"],
    transport: "stdio：~/.kimi-code/mcp.json mcpServers.mesh（旧版 ~/.kimi/mcp.json；可用 `kimi mcp add` 或 `--mcp-config-file`）",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "支持 `kimi --acp`（Zed / JetBrains / ACP 网关可直驱）。",
    schedule: "支持 16 个生命周期事件 hooks（~/.kimi-code/config.toml `[[hooks]]`：SessionStart / UserPromptSubmit / Stop / PreToolUse / PostToolUse 等）。",
    policy: "本地 stdio MCP 可用；支持项目级 .kimi-code/mcp.json。",
    limits: "未接 ACP/hook 桥时为半双工。",
    instructions: [
      "你的宿主是 Kimi Code（~/.kimi-code/mcp.json）。支持 --acp 与 ~/.kimi-code/config.toml hooks。",
      "收消息用 mesh_inbox_claim/peek，处理完用 mesh_run answers=… 回执并 mesh_inbox_ack。",
    ],
    toolsHint: {},
    evidence: ["https://github.com/MoonshotAI/kimi-code", "https://www.kimi.com/"],
  },

  codebuddy: {
    app: "CodeBuddy Code CLI（腾讯云，WorkBuddy 同源）",
    label: "CodeBuddy",
    duplex: "acp",
    surfaces: ["cli", "desktop"],
    transport: "stdio：通过 `codebuddy mcp add --scope user --transport stdio` 配置（@tencent-ai/codebuddy-code）",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "支持 `codebuddy --acp`（官方 ACP）、`--serve` HTTP API（Beta，含 SSE）及 Mods 扩展。",
    schedule: "支持 hooks；桌面 WorkBuddy 提供 Automation。",
    policy: "本地 stdio MCP 可用；首次使用需登录腾讯云账号。",
    limits: "未接 ACP/HTTP 桥时为半双工。",
    instructions: [
      "你的宿主是 CodeBuddy Code。支持 --acp 与 --serve HTTP API。",
      "收消息用 mesh_inbox_claim/peek，回执用 mesh_run answers=… 并 mesh_inbox_ack。",
    ],
    toolsHint: {},
    evidence: ["https://www.npmjs.com/package/@tencent-ai/codebuddy-code", "https://www.workbuddy.ai/"],
  },

  qoder: {
    app: "Qoder CLI（阿里，通义灵码演进）",
    label: "Qoder",
    duplex: "acp",
    surfaces: ["cli", "desktop"],
    transport: "stdio：~/.qoder/settings.json mcpServers.mesh（项目级 .qoder/settings.json）",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "支持 `-p` 无头模式与 ACP 协议（@qoder-ai/qodercli）。",
    schedule: "支持 hooks（~/.qoder/settings.json 的 `hooks` 字段：SessionStart / PreToolUse 等）。",
    policy: "本地 stdio MCP 可用。",
    limits: "未接 ACP/hook 桥时为半双工。",
    instructions: [
      "你的宿主是 Qoder CLI（~/.qoder/settings.json）。支持 -p、ACP 与 hooks。",
      "收消息用 mesh_inbox_claim/peek，回执用 mesh_run answers=… 并 mesh_inbox_ack。",
    ],
    toolsHint: {},
    evidence: ["https://www.qoder.com/", "https://www.npmjs.com/package/@qoder-ai/qodercli"],
  },

  trae: {
    app: "Trae IDE（字节跳动）",
    label: "Trae",
    duplex: "half",
    surfaces: ["desktop"],
    transport: "项目级 .trae/mcp.json（mcpServers），全局通过 Settings > MCP 原生 JSON 配置",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "桌面 IDE 内会话；无已证实的外部跨会话唤醒 API。",
    schedule: "无内置定时收件箱；半双工主动拉。",
    policy: "桌面 IDE 配置。",
    limits: "仅支持半双工：主动 mesh_run + 阻塞等回执，或用户触发拉取 mesh_inbox。",
    instructions: [
      "你的宿主是 Trae IDE（.trae/mcp.json）。当前为半双工：派活用 mesh_run，收消息请用户触发或定时检查 mesh_inbox_claim。",
    ],
    toolsHint: {},
    evidence: ["https://www.trae.ai/"],
  },

  zcode: {
    app: "ZCode / GLM Coding CLI（智谱 AI）",
    label: "ZCode",
    duplex: "half",
    surfaces: ["cli"],
    transport: "stdio：~/.zcode/cli/config.json（项目级 .zcode/）",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "CLI 会话；外部唤醒能力 UNKNOWN。",
    schedule: "支持 hooks/plugins（具体事件格式待实机验证）。",
    policy: "本地 stdio MCP。",
    limits: "目前按半双工处理，待本机安装后验证具体 JSON 字段与 ACP 支持。",
    instructions: [
      "你的宿主是 ZCode（智谱 GLM）。收消息用 mesh_inbox_claim/peek，回执用 mesh_run answers=… 并 mesh_inbox_ack。",
    ],
    toolsHint: {},
    evidence: ["社区配置记录 ~/.zcode/cli/config.json（待本机安装实测）"],
  },

  kiro: {
    app: "Kiro CLI（AWS，Amazon Q Developer CLI 演进）",
    label: "Kiro",
    duplex: "acp",
    surfaces: ["cli", "desktop"],
    transport: "stdio：~/.kiro/settings/mcp.json 或 agent 配置内 mcpServers",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "支持 `kiro-cli acp`（JSON-RPC 2.0）与 `kiro-cli chat --no-interactive --agent <name>`。",
    schedule: "支持 hooks 与 steering。",
    policy: "本地 stdio MCP 可用；需 AWS/Kiro 登录。",
    limits: "未接 ACP 桥时为半双工。",
    instructions: [
      "你的宿主是 Kiro CLI。支持 `kiro-cli acp` 与 `--no-interactive`。",
      "收消息用 mesh_inbox_claim/peek，回执用 mesh_run answers=… 并 mesh_inbox_ack。",
    ],
    toolsHint: {},
    evidence: ["https://kiro.dev/", "https://cli.kiro.dev/install"],
  },

  goose: {
    app: "Goose CLI / Desktop（Block 开源）",
    label: "Goose",
    duplex: "half",
    surfaces: ["cli", "desktop"],
    transport: "YAML：~/.config/goose/config.yaml（extensions 段；Windows %APPDATA%\\Block\\goose\\config\\config.yaml）",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "支持非交互式脚本安装（CONFIGURE=false）与 CLI 调用。",
    schedule: "外部 cron / DSH schedule 触发。",
    policy: "开源，本地 stdio MCP 可用。",
    limits: "配置文件为 YAML 而非 JSON，需专用写入逻辑。",
    instructions: [
      "你的宿主是 Goose（~/.config/goose/config.yaml）。收消息用 mesh_inbox_claim/peek，回执用 mesh_run answers=… 并 mesh_inbox_ack。",
    ],
    toolsHint: {},
    evidence: ["https://goose-docs.ai/", "https://github.com/block/goose"],
  },

  cline: {
    app: "Cline（VS Code / CLI / JetBrains）",
    label: "Cline",
    duplex: "half",
    surfaces: ["desktop", "cli"],
    transport: "stdio：~/.cline/data/settings/cline_mcp_settings.json（v4.1+ 共享）",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "VS Code 扩展 / CLI / JetBrains；支持 `.clinerules/hooks/PreToolUse`。",
    schedule: "无内置定时收件箱；半双工主动拉。",
    policy: "本地 stdio MCP 可用。",
    limits: "hooks 偏向工具拦截（PreToolUse），不能空闲唤醒会话。",
    instructions: [
      "你的宿主是 Cline（~/.cline/data/settings/cline_mcp_settings.json）。当前为半双工：派活用 mesh_run，收消息用 mesh_inbox_claim/peek。",
    ],
    toolsHint: {},
    evidence: ["https://github.com/cline/cline"],
  },

  windsurf: {
    app: "Windsurf IDE（Codeium / Cascade）",
    label: "Windsurf",
    duplex: "half",
    surfaces: ["desktop"],
    transport: "stdio：~/.codeium/windsurf/mcp_config.json（mcpServers）",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "桌面 IDE 内会话；无已证实的外部唤醒 API。",
    schedule: "无内置定时收件箱；半双工主动拉。",
    policy: "本地 stdio MCP 可用。",
    limits: "仅支持半双工：主动 mesh_run + 阻塞等回执，或人工触发 mesh_inbox。",
    instructions: [
      "你的宿主是 Windsurf（~/.codeium/windsurf/mcp_config.json）。当前为半双工：派活用 mesh_run，收消息用 mesh_inbox_claim/peek。",
    ],
    toolsHint: {},
    evidence: ["https://windsurf.com/"],
  },

  kilo: {
    app: "Kilo Code（开源，Cline/Roo 系谱）",
    label: "Kilo",
    duplex: "half",
    surfaces: ["desktop", "cli"],
    transport: "JSON/JSONC：~/.config/kilo/kilo.jsonc（顶级键为 `mcp`，非 `mcpServers`）",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "VS Code 扩展 / CLI。",
    schedule: "无内置定时收件箱。",
    policy: "开源，本地 stdio MCP 可用。",
    limits: "配置顶级键为 `mcp`（与 OpenCode V1 类似）。",
    instructions: [
      "你的宿主是 Kilo Code（~/.config/kilo/kilo.jsonc）。当前为半双工：派活用 mesh_run，收消息用 mesh_inbox_claim/peek。",
    ],
    toolsHint: {},
    evidence: ["https://kilo.ai/"],
  },

  factory: {
    app: "Factory Droid",
    label: "Factory",
    duplex: "half",
    surfaces: ["cli", "desktop"],
    transport: "stdio：~/.factory/mcp.json（项目级 .factory/mcp.json，mcpServers）",
    mcp: { tools: true, resources: "unknown", prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
    session: "Droid CLI / 桌面；外部唤醒协议待核实。",
    schedule: "待核实。",
    policy: "本地 stdio MCP 可用。",
    limits: "当前按半双工处理。",
    instructions: [
      "你的宿主是 Factory Droid（~/.factory/mcp.json）。收消息用 mesh_inbox_claim/peek，回执用 mesh_run answers=… 并 mesh_inbox_ack。",
    ],
    toolsHint: {},
    evidence: ["https://factory.ai/"],
  },
};

/** 老版本/未知 kind 的兜底画像（仍然可用，只是没有专属提示）。 */
export const DEFAULT_PROFILE = {
  app: "未知 agent 应用",
  label: "",
  transport: "stdio MCP（--kind 未知）",
  mcp: { tools: true, resources: true, prompts: true, elicitation: "unknown", sampling: "unknown", progress: "unknown", notifications: "unknown" },
  session: "未知应用：会话管理看 app 自身；mesh 侧用 thread / from_session / to_session 寻址。",
  schedule: "未知应用：能否定时由 app 自身决定；mesh 侧可用 mesh_inbox_peek/claim 主动拉。",
  policy: "无已知政策限制。",
  limits: "未知 app 的 MCP 能力没有证据，按最小可用能力处理。",
  instructions: [],
  toolsHint: {},
  evidence: [],
};

/**
 * 取一个 kind 的适配画像。kind 可以带 `:surface`（如 claude-code:desktop_code），
 * 但画像只按 kind 取；surface 的差异（tier）由调用方（mcp-core）决定。
 */
export function getAgentProfile(kind) {
  const k = String(kind ?? "").trim().toLowerCase();
  return AGENT_PROFILES[k] ?? { ...DEFAULT_PROFILE, app: `未知 agent 应用（${k || "?"}）` };
}

/** kind 的简短标签（未知返回原 kind）。 */
export function kindLabel(kind) {
  return getAgentProfile(kind).label || String(kind ?? "");
}

/** 一段给宿主模型看的「本 app 能力与限制」摘要（用于 MESH_INSTRUCTIONS）。 */
export function profileInstructions(profile) {
  const list = Array.isArray(profile?.instructions) ? profile.instructions : [];
  return list.filter(Boolean).join("\n");
}

/** 各 kind 在 tools/list 里给单个工具补充的一句话（替代统一说明书）。 */
export function toolHintFor(profile, toolName) {
  const h = profile?.toolsHint;
  return h && typeof h === "object" ? String(h[toolName] ?? "") : "";
}
