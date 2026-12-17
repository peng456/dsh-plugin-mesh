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
    surfaces: ["desktop"],
    transport: "stdio：~/.gemini/config/mcp_config.json mcpServers.mesh（与 Gemini CLI 的 ~/.gemini/settings.json 是两份）；也支持 Streamable HTTP（不支持 legacy SSE）",
    mcp: {
      tools: true, resources: true, prompts: "unknown", elicitation: "unknown", sampling: "unknown", progress: "unknown",
      notifications: "tools/list_changed yes",
    },
    session: "agy -p / --continue / --conversation <id>；/resume；agy conversations list。无已证实的跨会话消息工具。",
    schedule: "有：/schedule（一次性或 cron）、/automation（后台自动化，原 Scheduled Tasks）。",
    policy: "**政策限制**：账号必须是 Antigravity 可用国家/地区 + 18+；未配置的 MCP 工具默认 Ask 模式（要用户点允许）；MCP Apps 支持。本机日志 23 次 not eligible / 5 次 account verification required。",
    limits: "timeoutSeconds 默认单次工具调用 180s、连接 300s；本机桌面 MCP 连接曾 closed unexpectedly；地区/账号不满足时 agent 轮次根本跑不起来（不是 mesh 能绕过的）。",
    instructions: [
      "你的宿主是 Antigravity（MCP 配置在 ~/.gemini/config/mcp_config.json，改完要重启 app）。",
      "Antigravity 支持 tools/resources 与 /schedule、/automation；未配置的 MCP 工具默认 Ask 模式——需要用户点允许。",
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
