#!/usr/bin/env node
/**
 * mesh MCP server —— CC/Codex 接入本机 mesh 节点的入口。
 *
 * 用法（CC 和 Codex 各配一条 MCP，`--kind` 区分）：
 *   node <插件目录>/lib/node/mcp-server.js --profile desktop --kind claude-code
 *   node <插件目录>/lib/node/mcp-server.js --profile desktop --kind codex
 *
 * 它做四件事：
 *   1. 读节点 manifest（`<profile>/mesh/node.json`）找到节点 socket；
 *   2. 首次运行生成并持久化自己的 **stableId**（<meshRoot>/<kind>-stable-id）——
 *      名字随便改、这个 UUID 不变，回执靠它精确定位到"哪个 agent"；
 *   3. 经 UDS 注册自己（agentId=名字，stableId=UUID）；
 *   4. 走 MCP stdio（JSON-RPC）暴露工具：mesh_run（**阻塞式**派发等回执）、
 *      mesh_inbox（非阻塞拉收件箱）。
 *
 * stdout 只走 MCP 协议，日志一律 stderr —— 这是 MCP stdio 的硬规矩。
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { readNodeManifestFrom } from "./manifest.js";
import { registerWithNode, dispatchAndWait, dispatchTask, waitForReply, pollTasks, ackTasks, claimTasks, listPeers, listPeersInfo, getWorkbench } from "./client.js";
import { scoreMatch } from "./fuzzy.js";
import { matchesSession } from "./hook-session.js";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const profile = arg("profile", "desktop");
const kind = arg("kind", "claude-code");
const dshHome = arg("dsh-home", process.env.DSH_HOME || join(homedir(), ".dsh"));
const profileDir = join(dshHome, "profiles", profile);
// 本 agent 的状态目录（stableId 落这里）。注意它**不是**节点目录。
const meshRoot = join(profileDir, "mesh");

/**
 * 记一笔"这个会话用过 mesh"：hook 据此决定要不要让它起常驻等待器。
 * 每个 CC 会话有自己的 MCP 进程，所以这个文件天然按会话隔离；
 * 只有 60 分钟内的标记才算数（见 hook-gate.js）。
 */
function markBusy() {
  try {
    mkdirSync(meshRoot, { recursive: true });
    const safe = String(agentName).replace(/[^A-Za-z0-9._-]/g, "_");
    writeFileSync(join(meshRoot, `busy-${safe}.json`), JSON.stringify({ at: Date.now(), agentId: agentName }), { mode: 0o600 });
  } catch {
    /* 标记写不进去只影响 hook 是否常驻，不影响派发 */
  }
}

// 节点清单：机器级优先（<DSH_HOME>/mesh/node.json），兼容 <DSH_HOME>/mesh-node.json
// 与旧版按 profile 写的清单 —— 一机一节点，同机所有 profile 共享同一个节点。
//
// **找不到节点不能退出**：Claude/Codex 只在启动时拉起一次 MCP server，进程退出
// 就显示 "mesh couldn't start"，且它们不会重试。正确做法是起来、保持存活，把
// 节点可用性推迟到每次工具调用（以及后台重试注册）时再判断。
let socketPath = "";
let nodePort = 0;
function resolveNode() {
  const m = readNodeManifestFrom({ dshHome, profileDir });
  socketPath = m ? m.socketPath : "";
  nodePort = m ? Number(m.port) || 0 : 0;
  return m;
}
/** 调本机节点（daemon/插件）的 HTTP 面：扫描网段、手动对端这类"节点操作"。 */
async function nodeHttp(pathname, body, timeoutMs = 20000) {
  if (!nodePort) throw new Error("本机节点端口未知（manifest 缺失或过期）");
  let token = "";
  try {
    const st = JSON.parse(readFileSync(join(profileDir, "mesh", "state.json"), "utf8")) || {};
    token = String(st.secret ?? "");
  } catch { /* 没有 token 就裸连（配对关闭时可用） */ }
  const r = await fetch(`http://127.0.0.1:${nodePort}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { "x-dsh-mesh-token": token } : {}) },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || `节点 HTTP ${r.status}`);
  return j;
}
resolveNode();

// 同一个 kind 可能有多个"面"：Claude.app 内嵌的 CC（desktop）与终端 CC（cli）、
// Codex 桌面/CLI。它们必须注册成**不同 agent**，否则会按 stableId 合并成一条，
// 面板上分不清是谁。surface 来自 MESH_AGENT_TYPE（CC_desktop/CC_cli/…）或 --surface。
const surfaceArg = arg("surface", "");
const surface = (() => {
  // MESH_AGENT_TYPE 是权威：CC_cli / CC_desktop_code / Codex_cli /
  // Copilot_cli / OpenCode_cli / Gemini_cli / Cursor_cli / Antigravity_cli …
  // → 取**第一个下划线之后**的部分作为 surface（不限定 CC/Codex 两种前缀）。
  const t = String(process.env.MESH_AGENT_TYPE ?? "").trim();
  const m = /^[A-Za-z0-9]+_(.+)$/.exec(t);
  if (m) return m[1].toLowerCase();
  if (surfaceArg) return surfaceArg.toLowerCase();
  // 没有显式身份时按宿主判断：同一份 mcpServers 配置会被终端 CC 和 Claude.app
  // 的 Code 会话同时加载，写死 surface 会让两边共用一个 stableId（节点按
  // stableId 合并成同一个 agent）。桌面 Code 进程自带 CLAUDE_CODE_ENTRYPOINT.
  if (String(process.env.CLAUDE_CODE_ENTRYPOINT ?? "").startsWith("claude-desktop")) return "desktop_code";
  return "cli";
})();

// 稳定身份：每个 surface 一个文件（首跑生成，之后复用）。名字可改、这个不可改。
const stableIdPath = join(meshRoot, `${kind}-${surface}-stable-id`);
function loadOrCreateStableId() {
  try {
    const s = readFileSync(stableIdPath, "utf8").trim();
    if (/^[a-zA-Z0-9_-]{8,64}$/.test(s)) return s;
  } catch {
    /* 首次运行 */
  }
  const id = randomBytes(12).toString("base64url");
  try {
    writeFileSync(stableIdPath, id, { mode: 0o600 });
  } catch {
    /* 落盘失败退化成"每次运行换 id"，不阻断 */
  }
  return id;
}
const stableId = loadOrCreateStableId();

// 本进程代表的 agent 类型（写进发出的消息，供对端展示/排障）。
// 优先级：MESH_AGENT_TYPE 环境变量 > --surface 标志 > 由 surface 推导。
const KIND_LABEL = {
  "claude-code": "CC",
  codex: "Codex",
  copilot: "Copilot",
  opencode: "OpenCode",
  gemini: "Gemini",
  cursor: "Cursor",
  antigravity: "Antigravity",
  chatgpt: "ChatGPT",
  dsh: "DSH",
};
const agentType =
  String(process.env.MESH_AGENT_TYPE ?? "").trim() ||
  `${KIND_LABEL[kind] ?? kind}_${surface}`;

// agent 名字默认带 surface：claude-code:desktop / claude-code:cli / codex:cli。
// 显式 --name 仍可覆盖。
const agentName = arg("name", `${kind}:${surface}`);
/**
 * 能力档位（用户定义的三种 CC 形态）：
 *   full    —— CC_cli：hook + 常驻等待器 + 阻塞调用，与 DSH 对等；
 *   dispatch—— CC_desktop_code：阻塞调用 + 定时任务（ccd_session_mgmt.send_message
 *              等）投递到对应会话；没有 hook，做不到空闲自动唤醒；
 *   display —— CC_desktop_home：只能阻塞调用 + 定时任务里做统计/展示，
 *              无法唤醒或投递到会话。
 */
const tier = (() => {
  const t = process.env.MESH_AGENT_TYPE || "";
  if (/^CC_cli$/i.test(t)) return "full";
  if (/home$/i.test(surface)) return "display";
  if (/code$/i.test(surface) || surface === "desktop") return "dispatch";
  return "full";
})();

const agentEntry = {
  agentId: agentName,
  kind,
  // 显示名直接用 agentType（CC_desktop / CC_cli / Codex_desktop / Codex_cli），
  // 与 DSH 的 dsh_desktop / dsh_cli 同一套命名。
  label: agentType,
  tier,
  stableId,
  wakeLevel: 3,
};

/**
 * 解析节点并注册（幂等、一次 UDS 往返）。**每次调用都重新读清单**：节点重启后
 * 端口/socket 可能变化，进程活着也不该拿旧路径。
 *
 * 节点不可用时抛错，由工具调用回给 agent 一个明确的 reason（而不是让进程崩）。
 */
async function ensureRegistered() {
  const manifest = resolveNode();
  if (!manifest) {
    throw new Error(
      `本机 mesh 节点未就绪（${join(dshHome, "mesh", "node.json")} 缺失/过期）。请先启动 DSH Desktop，然后重试。`,
    );
  }
  await registerWithNode({ socketPath: manifest.socketPath, agent: agentEntry });
}

// 启动时试一次：失败只告警、不退出（Claude/Codex 不会自动重拉）。
ensureRegistered()
  .then(() => {
    process.stderr.write(`mesh MCP：已注册 ${agentEntry.agentId}（${agentEntry.label}，stableId=${stableId}）→ ${socketPath}\n`);
  })
  .catch((err) => {
    process.stderr.write(`mesh MCP：节点暂不可用，稍后自动重试——${err?.message ?? err}\n`);
  });
// 后台重试：节点后启动（先开 CC 后开 DSH）也能自动恢复。
const retryTimer = setInterval(() => {
  ensureRegistered().catch(() => {});
}, 5000);
retryTimer.unref?.();

/**
 * 交给宿主模型的说明。要点：
 *   · 「以 @机器名 开头」= 派活（宿主没有 @ 的扩展点，用语义触发替代）；
 *   · 名字先查 mesh_peers，精确优先，模糊候选让用户选，不猜；
 *   · mesh_run 是阻塞的，回执到了再回答。
 */
/** 设备资源的 URI：mesh://peers/<machine>（机器名做 URL 编码）。 */
const peerUri = (machine) => `mesh://peers/${encodeURIComponent(String(machine || "").trim())}`;

const IS_CC = /^claude-code$/i.test(kind);
const GENERIC_TIER_TEXT = `你的形态是 ${agentType}（${kind}）：可阻塞调用 mesh_run 等回执；收件箱用 mesh_inbox_*（peek/claim/wait/ack）处理；没有专用 hook 的应用靠定时调用或等待工具收消息。`;
const TIER_TEXT = {
  full: IS_CC ? "你的形态是 CC_cli（full）：阻塞调用 + 常驻等待器 + hook 都可用，能力与 DSH 对等。" : GENERIC_TIER_TEXT,
  dispatch: IS_CC
    ? "你的形态是 CC_desktop_code（dispatch）：用阻塞调用（mesh_run 默认 wait:true）拿回执；没有会话可注入时靠定时任务，用 ListAgents / ccd_session_mgmt.send_message 把消息投递到对应会话，再 mesh_inbox_ack。做不到空闲瞬间唤醒。"
    : GENERIC_TIER_TEXT,
  display: IS_CC
    ? "你的形态是 CC_desktop_home（display）：可以阻塞调用；定时任务只做**统计与展示**——把收件箱内容汇总给用户，不要尝试投递到会话或唤醒。"
    : GENERIC_TIER_TEXT,
};

const MESH_INSTRUCTIONS = [
  "把任务派给局域网/互联网上的另一台机器并等回执。",
  TIER_TEXT[tier] || TIER_TEXT.full,
  "当用户的消息以 @机器名 开头（例如「@hos 报一下状态」「@lipeng-mac/claude-code:default 跑构建」）时，视为派活：",
  "先调用 mesh_peers（可带 query 做模糊匹配）确认目标机器/agent；机器名必须精确匹配，匹配不上就列出候选让用户选，不要猜；",
  "然后调用 mesh_run 派发 @ 之后的正文，阻塞等回执再回答。",
  "用户也可以直接说「派给 hos：…」，效果相同。",
  "本机 agent 之间可以互发消息（免审批）：mesh_run({ peer: \"local\", agent: \"<agentId>\", task: \"…\" })，用 mesh_peers 查看本机 agent 列表。",
  "长任务（构建、安装、下载）用 mesh_run({wait:false}) 先拿 task_id，再用 mesh_wait 分段等；",
  "回执若为 pendingApproval，说明对端还没点「允许」，直接告诉用户等对方允许，不要反复重试。",
  IS_CC
    ? "定时兜底（宿主有 ListAgents/SendMessage 时）：每约 10 秒 mesh_inbox_peek → 对每条消息用 ListAgents 找到目标会话 → SendMessage 投递 → mesh_inbox_ack。这样即使 CC 没开会话，下次定时任务仍会消化积压消息。"
    : "收消息：mesh_inbox_peek 查看 / mesh_inbox_claim 认领；需要阻塞等就用 mesh_inbox_wait({timeout_ms:55000})；处理完 mesh_inbox_ack。没有专用 hook 的应用请在长任务之间或定时检查一次收件箱。",
  "工作台数据：resources/read mesh://workbench 返回本机/对端/本机 agent/最近任务，与 DSH 的 Mesh 面板同源，可用于渲染 Artifacts。",
].join("");

const TOOLS = [
  {
    name: "mesh_run",
    description:
      "派一条任务给另一台机器并**阻塞等待回执**。peer 用机器名（如 hos、文超-win）；thread 相同的任务会在对端复用同一会话。",
    inputSchema: {
      type: "object",
      properties: {
        peer: { type: "string", description: "目标机器名（mesh_peers 里能看到，或你已知的名字）" },
        task: { type: "string", description: "要对方做的事，描述清楚结果" },
        thread: { type: "string", description: "可选：同一件事用同一个 thread，复用对端会话" },
        agent: {
          type: "string",
          description:
            "可选：交给对端的哪个 agent（agentId 或 stableId，如 claude-code:default）；不填 = 对端默认 agent。对端版本低时会被忽略",
        },
        to_session: {
          type: "string",
          description: "可选：投递到对端的哪个会话（会话 id）；回信给发起会话时填原消息的 fromSessionId。回执会自动回到 from_session",
        },
        session: {
          type: "string",
          description: "to_session 的旧别名（等价，保留兼容）",
        },
        from_session: {
          type: "string",
          description: "可选：本端产生这条消息的会话 id；回执会送回这里。不填用本 agent 的默认会话",
        },
        answers: {
          type: "string",
          description: "可选：在回答哪条任务（任务 id）。对端据此精确认领并把会话 id 换回来",
        },
        wait: {
          type: "boolean",
          description: "默认 true = 阻塞等回执；false = 只派发，立刻返回 task_id（长任务用，之后用 mesh_wait 取结果）",
        },
      },
      required: ["peer", "task"],
    },
  },
  {
    name: "mesh_inbox",
    description: "拉取本 agent 的收件箱（非阻塞）——别的机器派给你的任务 / 回执在这里。",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "mesh_inbox_peek",
    description: "查看收件箱（不取走）。定时任务用：先 peek 看有没有消息，处理（SendMessage 投递）后再 mesh_inbox_ack 认领。",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "mesh_inbox_claim",
    description:
      "认领收件箱消息（带租约，默认 5 分钟）：认领后其它消费者看不到，处理完用 mesh_inbox_ack 收敛；租约到期自动回到队列。定时任务用它避免和正常会话重复处理。",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "要认领的 id；不填 = 当前所有可用消息" },
        lease_ms: { type: "number", description: "租约时长（默认 300000）" },
        max_age_ms: { type: "number", description: "只认领收到超过这么久的消息（定时任务兜底用，避开实时会话）" },
      },
    },
  },
  {
    name: "mesh_inbox_ack",
    description: "认领（删除）指定 id 的收件箱消息；处理完必须调用，否则下次 peek 还会看到。",
    inputSchema: {
      type: "object",
      properties: { ids: { type: "array", items: { type: "string" }, description: "mesh_inbox_peek 返回的任务 id" } },
      required: ["ids"],
    },
  },
  {
    name: "mesh_inbox_wait",
    description:
      "阻塞等待收件箱出现消息（默认 120s）。传 session_id 时只等 toSessionId == 该会话的消息（会话级回信）；只读不 ack，调用方处理完自己 ack。",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "本会话 id；不传 = 等本 agent 的任意消息" },
        timeout_ms: {
          type: "number",
          description:
            "最多等多久（默认 120000）。注意 CC 对单次 MCP 调用有硬上限（MCP_TOOL_TIMEOUT，默认约 60s），填更大也会被客户端先切断；要等更久请循环调用。",
        },
      },
    },
  },
  {
    name: "mesh_wait",
    description: "等待某条已派发任务（mesh_run wait:false 返回的 task_id）的回执；超时返回 timedOut，可再次调用。",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "mesh_run 返回的任务 id" },
        timeout_ms: { type: "number", description: "本次最多等多久（默认 120000）" },
      },
      required: ["task_id"],
    },
  },
  {
    name: "mesh_peers",
    description:
      "列出 mesh 上发现的设备（机器名、在线、地址、系统、agents）。给了 query 时按模糊匹配返回候选（支持中文与英文，匹配机器名/agentId/agent 中文名），供交互选择，不替用户决定。",
    inputSchema: {
      type: "object",
      properties: {
        include_offline: { type: "boolean", description: "true = 连离线的也列出来（默认只列在线）" },
        query: {
          type: "string",
          description: "可选：模糊查询（如 ho、安卓、claude、代码），返回按匹配度排序的候选",
        },
      },
      required: [],
    },
  },
  {
    name: "mesh_scan",
    description:
      "主动扫描网段找 mesh 机器（组播被路由器/防火墙挡住时用）。不传 range 扫本机自动枚举的网段；传 range（CIDR，如 192.168.1.0/24）只扫那一段。需要几秒。",
    inputSchema: {
      type: "object",
      properties: {
        range: {
          type: "string",
          description: "可选：CIDR 网段，如 192.168.1.0/24；不传 = 自动网段",
        },
      },
      required: [],
    },
  },
  {
    name: "mesh_peer_add",
    description:
      "手动添加一个对端地址（ip:port）。用于跨网/ssh 转发/VPN 固定地址这类自动发现够不着的情况。会立刻探测并持久化。",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "对端地址 ip:port，如 127.0.0.1:45931" },
      },
      required: ["address"],
    },
  },
  {
    name: "mesh_peer_remove",
    description: "移除之前手动添加的对端地址（ip:port）。只删手动列表，不拉黑对方。",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "要移除的 ip:port" },
      },
      required: ["address"],
    },
  },
];

// ── 输出：stdio 直跑时写 stdout；daemon 里跑时按连接写出（AsyncLocalStorage）──
import { AsyncLocalStorage } from "node:async_hooks";
const als = new AsyncLocalStorage();
/** 在给定的"连接写出函数"上下文里执行 fn（daemon 用）。 */
export function withWriter(writer, fn) {
  return als.run(writer, fn);
}
const write = (obj) => {
  const line = JSON.stringify(obj) + "\n";
  const out = als.getStore();
  if (typeof out === "function") return out(line);
  return process.stdout.write(line);
};

export async function handle(msg) {
  const id = msg?.id;
  const method = msg?.method;

  // ── 现代协议（2026-07-28）：无握手，server/discover 是强制的探测入口 ──
  // 规范：客户端先探 server/discover；拿到合法 DiscoverResult = 现代；否则回退
  // 旧的 initialize。双时代 server 两个都答，两种客户端都能接上。
  if (method === "server/discover") {
    return write({
      jsonrpc: "2.0",
      id,
      result: {
        resultType: "complete",
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {}, resources: {}, prompts: {} },
        _meta: {
          "io.modelcontextprotocol/serverInfo": { name: "dsh-plugin-mesh", version: "0.5.27" },
        },
        instructions: MESH_INSTRUCTIONS,
        ttlMs: 3600000,
        cacheScope: "public",
      },
    });
  }

  // ── 旧协议：initialize 握手（保留，老客户端与 Claude Code 都走它）──
  if (method === "initialize") {
    return write({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: msg?.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "dsh-plugin-mesh", version: "0.5.27" },
        // 旧协议也带说明：模型据此把「@机器名 …」当派活。
        instructions: MESH_INSTRUCTIONS,
      },
    });
  }
  if (method === "notifications/initialized" || method === "ping") {
    if (method === "ping") write({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    return write({
      jsonrpc: "2.0",
      id,
      result: { resultType: "complete", tools: TOOLS, ttlMs: 3600000, cacheScope: "public" },
    });
  }

  // ── MCP prompts：Claude Desktop 会把它们显示成 `/` 命令 ──
  //
  // 这是 `/` 里出现 mesh 的唯一途径（@ 只认文件，resources 一般不显示）。
  if (method === "prompts/list") {
    return write({
      jsonrpc: "2.0",
      id,
      result: {
        resultType: "complete",
        prompts: [
          {
            name: "mesh_send",
            title: "派活给另一台机器（等回执）",
            description: "选一台设备，写清楚要它做什么；会阻塞等对端回执。",
            arguments: [
              { name: "peer", description: "机器名（如 hos、lipeng-mac）", required: true },
              { name: "task", description: "要对方做的事、期望的结果", required: true },
            ],
          },
          {
            name: "mesh_peers",
            title: "看看 mesh 上有哪些设备",
            description: "列出当前发现的设备与各自的 agent。",
            arguments: [],
          },
          {
            name: "mesh_schedule",
            title: "生成「每 10 秒消化收件箱」的定时任务提示词",
            description: "把这段提示词放进 Scheduled 任务：peek 收件箱 → 用 SendMessage 投递到对应会话 → ack。",
            arguments: [],
          },
        ],
      },
    });
  }
  if (method === "prompts/get") {
    const p = msg?.params ?? {};
    const args = p.arguments ?? {};
    if (p.name === "mesh_send") {
      const peer = String(args.peer ?? "").trim() || "<机器名>";
      const task = String(args.task ?? "").trim() || "<任务>";
      return write({
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          description: `派给 ${peer}`,
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `用 mesh_run 派给「${peer}」：${task}\n\n它会阻塞等回执；拿到结果后把要点告诉我。`,
              },
            },
          ],
        },
      });
    }
    if (p.name === "mesh_schedule") {
      return write({
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          description: "mesh 收件箱定时消化",
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text:
                  (tier === "display"
                    ? "检查 mesh 收件箱：调用 mesh_inbox_peek。\n" +
                      "如果有消息：只做**统计与展示**——按来源机器/agent 分组，列出任务数量与内容摘要，汇报给用户；\n" +
                      "**不要**尝试投递到会话或唤醒 agent；**不要** ack（保留给能处理的形态）。\n" +
                      "没有消息就什么都不做，不要打扰用户。"
                    : tier === "dispatch"
                      ? "检查 mesh 收件箱：调用 mesh_inbox_claim（默认租约 5 分钟，认领后别的消费者看不到）。逐条处理：\n" +
                        "- 消息带 toSessionId（CC 会话，形如 local_xxx）：用 ccd_session_mgmt.send_message 原样注入该会话；\n" +
                        "  该会话不存在则用 ccd_session__start_session 新建会话，把整条正文（含任务 id 与回执提示）作为首条消息。\n" +
                        "- 消息没有 toSessionId：用 ccd_session__start_session 新建会话处理，正文原样作为首条消息。\n" +
                        "- 投递/新建成功后 mesh_inbox_ack 该 id。\n" +
                        "- 处理会话回信时按会话寻址：mesh_run({peer:\"<来源机器>\", agent:\"<提示里的 agent>\", task:\"结果\",\n" +
                        "    from_session:\"<本会话 id>\", to_session:\"<原消息 fromSessionId>\"})；要等对方再回就调用\n" +
                        "  mesh_inbox_wait({session_id:\"<本会话 id>\", timeout_ms:50000})，超时如实说明；\n" +
                        "  要等更久就重复调用（CC 对单次 MCP 调用有硬上限，默认 60s，别一次填 600000）。\n" +
                        "- toSessionId 是 DSH 会话（session-*/mesh-*）时不要用 ccd_session_mgmt 注入；在本会话用 mesh_run(answers=…) 回执。\n" +
                        "没有消息就不要打扰用户。"
                      : "检查 mesh 收件箱：调用 mesh_inbox_peek。\n" +
                        "如果有消息：交给本会话处理（CC_cli 有 hook 与常驻等待器，优先由它们接手；\n" +
                        "定时任务只作为兜底：把任务内容整理后汇报或回复）。处理完调用 mesh_inbox_ack。\n" +
                        "没有消息就什么都不做。"),
              },
            },
          ],
        },
      });
    }
    if (p.name === "mesh_peers") {
      return write({
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          description: "mesh 设备列表",
          messages: [
            {
              role: "user",
              content: { type: "text", text: "用 resources/list（或 mesh_inbox 前后）告诉我现在 mesh 上有哪些设备，以及每台上有哪些 agent。" },
            },
          ],
        },
      });
    }
    return write({ jsonrpc: "2.0", id, error: { code: -32602, message: `没有这个 prompt：${p.name}` } });
  }

  // ── MCP resources：把每台 mesh 设备暴露成 `mesh://peers/<machine>` ──
  //
  // 这是唯一可能让宿主 `@` 补全看到 mesh 的桥（规范里没有"注册 @ 候选源"，
  // 但支持 MCP 资源的客户端可以用 @server:资源URI 引用）。能不能出现在 CC 的
  // @ 列表里取决于宿主实现，服务端这侧把它做对即可。
  if (method === "resources/list") {
    try {
      await ensureRegistered();
      const peers = await listPeers({ socketPath });
      const resources = [
        {
          uri: "mesh://workbench",
          name: "Mesh 工作台",
          description: "本机 + 对端 + 本机 agent + 最近任务（与 DSH 面板同源）",
          mimeType: "application/json",
        },
        ...peers.map((p) => ({
        uri: peerUri(p.machine),
        name: `${p.machine}${p.online ? "" : "（离线）"}`,
        description: `${p.online ? "在线" : "离线"} · ${p.os || "未知系统"}${p.agents?.length ? ` · agents: ${p.agents.join(", ")}` : ""}`,
        mimeType: "application/json",
      })),
      ];
      return write({ jsonrpc: "2.0", id, result: { resultType: "complete", resources, ttlMs: 5000, cacheScope: "private" } });
    } catch (err) {
      return write({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err?.message ?? err) } });
    }
  }
  if (method === "resources/read") {
    const uri = String(msg?.params?.uri ?? "");
    try {
      await ensureRegistered();
      if (uri === "mesh://workbench") {
        const data = await getWorkbench({ socketPath });
        return write({
          jsonrpc: "2.0",
          id,
          result: { resultType: "complete", contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }] },
        });
      }
      const peer = (await listPeers({ socketPath })).find((p) => peerUri(p.machine) === uri);
      if (!peer) return write({ jsonrpc: "2.0", id, error: { code: -32602, message: `没有这台设备：${uri}` } });
      return write({
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(peer, null, 2) }],
        },
      });
    } catch (err) {
      return write({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err?.message ?? err) } });
    }
  }
  if (method === "resources/templates/list") {
    return write({
      jsonrpc: "2.0",
      id,
      result: {
        resultType: "complete",
        resourceTemplates: [
          {
            uriTemplate: "mesh://peers/{machine}",
            name: "mesh peer",
            description: "一台 mesh 设备的在线状态、地址与 agent 列表",
            mimeType: "application/json",
          },
        ],
      },
    });
  }
  if (method === "tools/call") {
    const p = msg?.params ?? {};
    const tool = p.name;
    const args = p.arguments ?? {};
    try {
      await ensureRegistered();
      let text;
      if (tool === "mesh_run") {
        // 这个会话参与 mesh 了：给 hook 留标记（只有参与过的会话才会常驻等待）。
        markBusy();
        const base = {
          socketPath,
          agentId: agentEntry.agentId,
          stableId,
          peer: String(args.peer ?? "").trim(),
          task: String(args.task ?? "").trim(),
          thread: String(args.thread ?? "").trim(),
          toAgent: String(args.agent ?? "").trim(),
          // 发送方元信息：对端据此知道「谁发的」；老对端忽略。
          sender: { agentType },
          // 会话级寻址：默认把本 agent 的 stableId 当"本会话"，可显式覆盖。
          fromSessionId: String(args.from_session ?? args.fromSession ?? stableId).trim(),
          toSessionId: String(args.session ?? args.to_session ?? "").trim(),
          answers: String(args.answers ?? "").trim(),
        };
        if (args.wait === false) {
          const d = await dispatchTask(base);
          text = JSON.stringify({
            dispatched: true,
            taskId: d.id,
            status: d.status,
            pendingApproval: d.pendingApproval,
            note: d.pendingApproval
              ? "对端待确认：对方点「允许」后才会执行；之后用 mesh_wait / mesh_inbox 取结果"
              : "已派发，未等待；用 mesh_wait(task_id) 或 mesh_inbox 取结果",
          });
        } else {
          const reply = await dispatchAndWait(base);
          text = JSON.stringify(reply);
        }
      } else if (tool === "mesh_inbox") {
        const tasks = await pollTasks({ socketPath, agentId: agentEntry.agentId });
        text = JSON.stringify(tasks);
      } else if (tool === "mesh_inbox_peek") {
        const tasks = await pollTasks({ socketPath, agentId: agentEntry.agentId, peek: true });
        text = JSON.stringify(tasks);
      } else if (tool === "mesh_inbox_ack") {
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
        if (!ids.length) throw new Error("mesh_inbox_ack 需要 ids");
        const removed = await ackTasks({ socketPath, agentId: agentEntry.agentId, ids });
        text = JSON.stringify({ acked: removed, ids });
      } else if (tool === "mesh_inbox_claim") {
        const claimed = await claimTasks({
          socketPath,
          agentId: agentEntry.agentId,
          ids: Array.isArray(args.ids) ? args.ids.map(String) : [],
          leaseMs: Number(args.lease_ms) > 0 ? Number(args.lease_ms) : 300_000,
          maxAgeMs: Number(args.max_age_ms) > 0 ? Number(args.max_age_ms) : 0,
          by: String(args.by ?? ""),
        });
        text = JSON.stringify({
          ok: true,
          count: claimed.length,
          messages: claimed.map((t) => ({
            id: String(t?.id ?? ""),
            from: String(t?.fromMachine || t?.from || ""),
            fromSessionId: String(t?.fromSessionId ?? ""),
            toSessionId: String(t?.toSessionId ?? ""),
            answers: String(t?.answers ?? ""),
            task: String(t?.task ?? ""),
          })),
        });
      } else if (tool === "mesh_inbox_wait") {
        // 阻塞等待 = 这个会话正在"参与 mesh"：记 busy，Stop/SessionStart hook 才会
        // 给它起常驻等待器，不用模型每 55s 空转刷工具调用（见 hook-gate.js）。
        markBusy();
        const sid = String(args.session_id ?? args.session ?? "").trim();
        const tmo = Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : 120_000;
        const deadline = Date.now() + tmo;
        let hit = [];
        while (Date.now() < deadline) {
          const all = await pollTasks({ socketPath, agentId: agentEntry.agentId, peek: true });
          hit = sid ? all.filter((t) => matchesSession(t, sid)) : all;
          if (hit.length) {
            // 认领（租约）：避免同一会话的两个等待器、或定时任务同时处理同一条。
            try {
              const claimed = await claimTasks({
                socketPath,
                agentId: agentEntry.agentId,
                ids: hit.map((t) => String(t?.id ?? "")),
                by: sid || "wait",
              });
              hit = hit.filter((t) => claimed.some((c) => String(c?.id ?? "") === String(t?.id ?? "")));
            } catch {
              /* 认领失败就按未认领返回（至少不丢） */
            }
            break;
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
        text = JSON.stringify({
          ok: true,
          sessionId: sid,
          count: hit.length,
          timedOut: hit.length === 0,
          // 只读：这一层不 ack，调用方投递完自己认领。
          messages: hit.map((t) => ({
            id: String(t?.id ?? ""),
            from: String(t?.fromMachine || t?.from || ""),
            fromSessionId: String(t?.fromSessionId ?? ""),
            toSessionId: String(t?.toSessionId ?? ""),
            answers: String(t?.answers ?? ""),
            task: String(t?.task ?? ""),
          })),
        });
      } else if (tool === "mesh_wait") {
        const taskId = String(args.task_id ?? "").trim();
        if (!taskId) throw new Error("mesh_wait 需要 task_id");
        const reply = await waitForReply({
          socketPath,
          agentId: agentEntry.agentId,
          taskId,
          timeoutMs: Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : 120_000,
        });
        text = JSON.stringify(reply);
      } else if (tool === "mesh_peers") {
        const info = await listPeersInfo({ socketPath });
        const all = info.peers;
        const list = args.include_offline === true ? all : all.filter((p) => p.online);
        const q = String(args.query ?? "").trim();
        if (q) {
          // 模糊匹配 → 候选（机器 + agent 摊平），按分数排序；只给候选，不替用户选。
          // 本机 agent 也参与（中文名如「Claude 代码」；local:true，派活前需说明不走 mesh）。
          const cands = [];
          const selfAgents = Array.isArray(info.self?.agents) ? info.self.agents : [];
          for (const a of selfAgents) {
            const id = String(a?.agentId ?? "");
            if (!id) continue;
            const label = String(a?.label ?? "");
            const kind = String(a?.kind ?? "");
            const score = Math.max(scoreMatch(q, id), scoreMatch(q, label), scoreMatch(q, kind));
            if (score) cands.push({ machine: info.self?.machine ?? "本机", agent: id, label, online: true, local: true, self: id === agentEntry.agentId, score });
          }
          for (const p of list) {
            const sMachine = scoreMatch(q, p.machine);
            if (sMachine) {
              cands.push({ machine: p.machine, agent: null, label: "", online: p.online, score: sMachine });
            }
            for (const a of Array.isArray(p.agents) ? p.agents : []) {
              const id = typeof a === "string" ? a : String(a?.agentId ?? "");
              if (!id) continue;
              const label = typeof a === "object" ? String(a?.label ?? "") : "";
              const kind = typeof a === "object" ? String(a?.kind ?? "") : "";
              const score = Math.max(scoreMatch(q, id), scoreMatch(q, label), scoreMatch(q, kind));
              if (score) cands.push({ machine: p.machine, agent: id, label, online: p.online, score });
            }
          }
          cands.sort((a, b) => b.score - a.score);
          text = JSON.stringify(cands.slice(0, 20));
        } else {
          text = JSON.stringify({
            // 本机 agent：彼此可见、可互发（免审批）。派发时 peer 写 "local"。
            local: {
              machine: info.self?.machine ?? "",
              agents: (Array.isArray(info.self?.agents) ? info.self.agents : []).map((a) => ({
                ...a,
                // 调用方自己（正在跑这个 skill 的 agent）：选择目标时应排除。
                self: a.agentId === agentEntry.agentId,
              })),
            },
            peers: list.map((p) => ({
              machine: p.machine,
              online: p.online,
              host: p.host,
              port: p.port,
              os: p.os,
              agents: p.agents ?? [],
              defaultAgent: p.defaultAgent ?? null,
            })),
          });
        }
      } else if (tool === "mesh_scan") {
        const range = String(args.range ?? args.cidr ?? "").trim();
        const j = await nodeHttp("/mesh/v1/scan", range ? { range } : {});
        text = JSON.stringify({
          ok: true,
          range: j.range ?? range,
          scanned: Number(j.scanned) || 0,
          found: Number(j.found) || 0,
          peers: (Array.isArray(j.peers) ? j.peers : []).map((p) => ({
            machine: p.machine, host: p.host, port: p.port, online: p.online, agents: p.agents ?? [],
          })),
        });
      } else if (tool === "mesh_peer_add") {
        const address = String(args.address ?? "").trim();
        if (!address) throw new Error("mesh_peer_add 需要 address（ip:port）");
        const j = await nodeHttp("/mesh/v1/peer", { address });
        text = JSON.stringify({ ok: true, duplicate: Boolean(j.duplicate), manualPeers: j.manualPeers ?? [] });
      } else if (tool === "mesh_peer_remove") {
        const address = String(args.address ?? "").trim();
        if (!address) throw new Error("mesh_peer_remove 需要 address（ip:port）");
        const j = await nodeHttp("/mesh/v1/peer/remove", { address });
        text = JSON.stringify({ ok: true, manualPeers: j.manualPeers ?? [] });
      } else {
        return write({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `未知工具：${tool}` }], isError: true } });
      }
      return write({ jsonrpc: "2.0", id, result: { resultType: "complete", content: [{ type: "text", text }] } });
    } catch (err) {
      return write({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: String(err?.message ?? err) }], isError: true },
      });
    }
  }
  // 未知方法：回错误
  if (id !== undefined) write({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method: ${method}` } });
}
