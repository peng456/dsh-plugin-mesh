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
import { resolveMeshPaths } from "./paths.mjs";
import { registerWithNode, dispatchAndWait, dispatchTask, waitForReply, pollTasks, ackTasks, claimTasks, listPeers, listPeersInfo, getWorkbench, openInboxListener } from "./client.js";
import { scoreMatch } from "./fuzzy.js";
import { matchesSession } from "./hook-session.js";
import { getAgentProfile, profileInstructions, toolHintFor } from "./agent-profiles.mjs";
import { executeFanout } from "./architect.mjs";
import { ensureDaemon } from "./ensure-daemon.mjs";
import { agentHealthView, agentRoutingCard } from "./registry.js";

/** 给 LLM 调用方看的精简「能力 + 角色 + 健康态」卡片（复用 registry 单一真相源）。 */
function agentUxMeta(a) {
  return agentRoutingCard(a);
}

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const paths = resolveMeshPaths({ argv });
const profile = paths.profile;
const kind = arg("kind", "claude-code");
const dshHome = paths.dshHome;
const profileDir = paths.profileDir;
// 本 agent 的状态目录（stableId 落这里；默认 ~/.mesh，沙箱模式下跟 DSH_HOME 隔离）。
const meshRoot = paths.meshRoot;
const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version || "0.0.0"; } catch { return "0.0.0"; }
})();

/**
 * 记一笔"这个会话用过 mesh"：hook 据此决定要不要让它起常驻等待器。
 * 每个 CC 会话有自己的 MCP 进程，所以这个文件天然按会话隔离；
 * 只有 60 分钟内的标记才算数（见 hook-gate.js）。
 */
function markBusy(mode = "session") {
  try {
    mkdirSync(meshRoot, { recursive: true });
    const safe = String(agentName).replace(/[^A-Za-z0-9._-]/g, "_");
    writeFileSync(join(meshRoot, `busy-${safe}.json`), JSON.stringify({ at: Date.now(), agentId: agentName, mode }), { mode: 0o600 });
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
  const m = readNodeManifestFrom(paths.manifestReadOpts);
  socketPath = m ? m.socketPath : "";
  nodePort = m ? Number(m.port) || 0 : 0;
  return m;
}
/** 调本机节点（daemon/插件）的 HTTP 面：扫描网段、手动对端、Tailscale 等"节点操作"。 */
async function nodeHttp(pathname, body, timeoutMs = 20000, method = "POST") {
  if (!nodePort) throw new Error("本机节点端口未知（manifest 缺失或过期）");
  let token = "";
  const stateCandidates = [
    join(meshRoot, "state.json"),
    ...paths.legacyDirs.map((d) => join(d, "state.json")),
    join(profileDir, "mesh", "state.json"),
    join(dshHome, "mesh", "state.json"),
  ];
  for (const f of [...new Set(stateCandidates)]) {
    try {
      const st = JSON.parse(readFileSync(f, "utf8")) || {};
      if (st.secret) { token = String(st.secret); break; }
    } catch { /* 试下一个候选 */ }
  }
  const init = {
    method,
    headers: { ...(method !== "GET" ? { "content-type": "application/json" } : {}), ...(token ? { "x-dsh-mesh-token": token } : {}) },
    ...(method !== "GET" ? { body: JSON.stringify(body ?? {}) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  };
  const r = await fetch(`http://127.0.0.1:${nodePort}${pathname}`, init);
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
    mkdirSync(meshRoot, { recursive: true });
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
  workbuddy: "WorkBuddy",
  pi: "Pi",
  qwen: "Qwen",
  kimi: "Kimi",
  codebuddy: "CodeBuddy",
  qoder: "Qoder",
  trae: "Trae",
  zcode: "ZCode",
  kiro: "Kiro",
  goose: "Goose",
  cline: "Cline",
  windsurf: "Windsurf",
  kilo: "Kilo",
  factory: "Factory",
  chatgpt: "ChatGPT",
  dsh: "DSH",
};
const agentType =
  String(process.env.MESH_AGENT_TYPE ?? "").trim() ||
  `${KIND_LABEL[kind] ?? kind}_${surface}`;

// agent 名字默认带 surface：claude-code:desktop / claude-code:cli / codex:cli。
// 显式 --name 仍可覆盖。
const agentName = arg("name", `${kind}:${surface}`);
// 按 kind 的适配画像（能力/限制/会话/定时/政策）。
const agentProfile = getAgentProfile(kind);
/**
 * 客户端协商状态：initialize 里的 clientInfo/capabilities（旧协议），
 * 以及 2026-07-28 每个请求 _meta["io.modelcontextprotocol/clientCapabilities"]。
 * 只用来决定「能不能主动发 elicitation」这类服务端行为；不确定就不发。
 */
let clientInfo = { name: "", version: "" };
let clientCaps = {};
function noteClientCaps(caps, info) {
  if (caps && typeof caps === "object") clientCaps = caps;
  if (info && typeof info === "object") clientInfo = { name: String(info.name ?? ""), version: String(info.version ?? "") };
}
/** 某个请求声明的 client capabilities（2026-07-28）优先于 initialize 时那份。 */
function capsForRequest(msg) {
  const c = msg?.params?._meta?.["io.modelcontextprotocol/clientCapabilities"];
  return c && typeof c === "object" ? c : clientCaps;
}
function supportsElicitation(caps) {
  const e = caps?.elicitation;
  return e === true || (e && typeof e === "object");
}

// ── 服务端主动请求（elicitation/create）───────────────────────────────
// MCP 允许 server 向 client 发请求（带 id 的 JSON-RPC）。stdin/daemon 每条
// 连接是独立的：响应会作为「没有 method、只有 id」的 JSON 行回来。
const pendingServerRequests = new Map();
let waitHolderSeq = 0;
let serverRequestSeq = 0;
function requestClient(method, params, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const id = `mesh-srv-${++serverRequestSeq}`;
    const timer = setTimeout(() => {
      pendingServerRequests.delete(id);
      reject(new Error(`客户端在 ${Math.round(timeoutMs / 1000)}s 内没有响应 ${method}（可能不支持该交互）`));
    }, timeoutMs);
    timer.unref?.();
    pendingServerRequests.set(id, { resolve, reject, timer });
    try {
      write({ jsonrpc: "2.0", id, method, params });
    } catch (err) {
      clearTimeout(timer);
      pendingServerRequests.delete(id);
      reject(err);
    }
  });
}
/**
 * 用 elicitation 让用户确认一件事（form 模式）。只在 client 声明了
 * elicitation capability 时才调用；返回 { available, accepted, declined, ... }。
 */
async function elicitConfirm({ message, schema, timeoutMs = 120_000 }) {
  if (!supportsElicitation(clientCaps)) return { available: false };
  let res;
  try {
    res = await requestClient("elicitation/create", { message, requestedSchema: schema }, timeoutMs);
  } catch (err) {
    return { available: true, error: String(err?.message ?? err) };
  }
  if (res?.error) return { available: true, error: String(res.error.message ?? "elicitation error") };
  const r = res?.result ?? {};
  return { available: true, action: String(r.action ?? ""), content: r.content ?? null };
}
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

const presenceHint = (() => {
  const v = String(process.env.MESH_PRESENCE ?? "").trim();
  return v === "standby" || v === "connected" ? v : "";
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
  ...(presenceHint ? { presence: presenceHint } : {}),
};

/**
 * 解析节点并注册（幂等、一次 UDS 往返）。**每次调用都重新读清单**：节点重启后
 * 端口/socket 可能变化，进程活着也不该拿旧路径。
 *
 * 节点不可用时抛错，由工具调用回给 agent 一个明确的 reason（而不是让进程崩）。
 */
let autoDaemonPromise = null;
let autoDaemonLastAttemptAt = 0;
const AUTO_DAEMON_COOLDOWN_MS = 15_000;
async function tryAutoBootstrapDaemon() {
  if (process.env.MESH_NO_AUTO_DAEMON === "1" || argv.includes("--no-auto-daemon")) return false;
  if (autoDaemonPromise) return await autoDaemonPromise;
  if (Date.now() - autoDaemonLastAttemptAt < AUTO_DAEMON_COOLDOWN_MS) return false;
  autoDaemonLastAttemptAt = Date.now();
  autoDaemonPromise = (async () => {
    try {
      const res = await ensureDaemon({
        socketPath: paths.defaultSocket,
        profile,
        meshHome: paths.meshHome,
        dshHome: paths.mode.startsWith("dsh") ? dshHome : "",
        port: 45917,
        announce: true,
        scan: true,
        timeoutMs: 8000,
        log: (m) => process.stderr.write(`mesh MCP：${m}\n`),
      });
      return Boolean(res?.ok);
    } catch (err) {
      process.stderr.write(`mesh MCP：自动拉起 daemon 失败——${err?.message ?? err}\n`);
      return false;
    } finally {
      autoDaemonPromise = null;
    }
  })();
  return await autoDaemonPromise;
}

async function ensureRegistered() {
  let manifest = resolveNode();
  if (!manifest) {
    const started = await tryAutoBootstrapDaemon();
    if (started) manifest = resolveNode();
  }
  if (!manifest) {
    throw new Error(
      `本机 mesh 节点未就绪（${paths.meshHome ? join(paths.meshHome, "node.json") : join(dshHome, "mesh", "node.json")} 缺失/过期）。请先启动 daemon 或 DSH Desktop（或运行 dsh-mesh daemon start），然后重试。`,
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
/** agent 资源的 URI：mesh://agents/<machine>/<agentId>（本机统一用 local）。 */
const agentUri = (machine, agentId) =>
  `mesh://agents/${encodeURIComponent(String(machine || "local").trim())}/${encodeURIComponent(String(agentId || "").trim())}`;

function buildAgentResourceEntries(info) {
  const out = [];
  const selfAgents = Array.isArray(info?.self?.agents) ? info.self.agents : [];
  const selfMachine = String(info?.self?.machine || "local");
  for (const a of selfAgents) {
    if (!a || !a.agentId) continue;
    const id = String(a.agentId);
    const label = String(a.label || a.kind || id);
    const healthLabel = a.healthView?.label || (a.delivery === "push" ? "实时" : a.delivery === "poll" ? "待命" : "");
    const roles = Array.isArray(a.roles) && a.roles.length ? ` · 角色: ${a.roles.join("/")}` : "";
    const note = a.note ? ` · ${a.note}` : "";
    const uri = agentUri("local", id);
    out.push({
      uri,
      name: label === id ? label : `${label} (${id})`,
      description: `${healthLabel || "在线"} · 本机(${selfMachine})${roles}${note}`,
      mimeType: "application/json",
      payload: {
        peer: "local",
        machine: selfMachine,
        agent: id,
        label,
        status: healthLabel || String(a.status || ""),
        delivery: String(a.delivery || ""),
        presence: String(a.presence || ""),
        roles: Array.isArray(a.roles) ? a.roles : [],
        note: String(a.note || ""),
        ...(a.webUi ? { webUi: a.webUi } : {}),
        dispatchHint: { tool: "mesh_run", arguments: { peer: "local", agent: id, task: "..." }, note: "agent 参数支持 agentId 或自定义别名 label" },
      },
    });
  }
  const peers = Array.isArray(info?.peers) ? info.peers : [];
  for (const p of peers) {
    if (!p || !p.online || !p.machine) continue;
    const machine = String(p.machine);
    for (const raw of Array.isArray(p.agents) ? p.agents : []) {
      const id = typeof raw === "string" ? raw : String(raw?.agentId ?? "");
      if (!id) continue;
      const label = typeof raw === "string" ? id : String(raw?.label || raw?.kind || id);
      const roles = typeof raw === "object" && Array.isArray(raw?.roles) && raw.roles.length ? ` · 角色: ${raw.roles.join("/")}` : "";
      const uri = agentUri(machine, id);
      out.push({
        uri,
        name: `${machine}/${label}`,
        description: `在线 · 对端 ${machine} · ${id}${roles}`,
        mimeType: "application/json",
        payload: {
          peer: machine,
          machine,
          agent: id,
          label,
          online: true,
          roles: typeof raw === "object" && Array.isArray(raw?.roles) ? raw.roles : [],
          dispatchHint: { tool: "mesh_run", arguments: { peer: machine, agent: id, task: "..." } },
        },
      });
    }
  }
  return out;
}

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
  "本机 agent 之间可以互发消息（免审批）：mesh_run({ peer: \"local\", agent: \"<agentId或自定义别名>\", task: \"…\" })，用 mesh_peers 查看本机 agent 列表。",
  "【任务架构师（Task Architect）模式】：当任务可拆分为多个独立模块（如并行调研/代码审查/写测试/跨机器异构环境执行）或用户要求你分拆协同执行时，先调 mesh_peers 查看本机与在线对端各 agent 的 readiness（优先 ready 全双工）、roles 与机器 capabilities（runtimes/gpu/os），将目标拆分为边界互不冲突的子任务，用 mesh_fanout 一次性并发扇出并收集全部回执，最后由你统一校验、整合与兜底。",
  "访问本机或对端 Agent WebUI（如 DSH Desktop WebUI、Antigravity LAN Mobile 手机端界面）：调用 mesh_web_url({ peer, agent? }) 获取已挂载认证隧道的本机可直接打开地址与局域网直连地址。",
  "管理本机共享 Tailscale（tsnet）跨网段组网：调用 mesh_tailnet({ action: \"status\"|\"config\"|\"start\"|\"stop\"|\"relogin\", ... })，任意本地 agent 均可查看/配置/启停。",
  "长任务（构建、安装、下载）用 mesh_run({wait:false}) 先拿 task_id，再用 mesh_wait 分段等；",
  "回执若为 pendingApproval，说明对端还没点「允许」，直接告诉用户等对方允许，不要反复重试。",
  IS_CC
    ? "定时兜底（宿主有 ListAgents/SendMessage 时）：每约 10 秒 mesh_inbox_peek → 对每条消息用 ListAgents 找到目标会话 → SendMessage 投递 → mesh_inbox_ack。这样即使 CC 没开会话，下次定时任务仍会消化积压消息。"
    : "收消息：mesh_inbox_peek 查看 / mesh_inbox_claim 认领；需要阻塞等就用 mesh_inbox_wait({timeout_ms:55000})；处理完 mesh_inbox_ack。没有专用 hook 的应用请在长任务之间或定时检查一次收件箱。",
  "工作台数据：resources/read mesh://workbench 返回本机/对端/本机 agent/最近任务，与 DSH 的 Mesh 面板同源，可用于渲染 Artifacts。",
  "会话与历史：mesh_sessions 列出可见的会话/线程（thread、from/toSessionId、最近任务）；mesh_tasks 看最近入站/出站任务。续接用 mesh_run 的 thread / to_session / from_session；新建会话传 new_session:true。",
  "自我描述：mesh_profile 返回本 agent 的 kind 画像、客户端 MCP 能力协商结果、会话/定时/政策限制。",
  "长任务进度：如果你在工具请求的 _meta.progressToken 里给了 token，mesh_run / mesh_wait / mesh_inbox_wait 会发 notifications/progress（同一 token），客户端支持就会显示。",
  "需要用户先确认再派发：mesh_run 传 confirm:true —— 客户端声明了 elicitation 时会弹表单确认；不支持 elicitation 时会返回 needsConfirmation，请直接在对话里问用户后再去掉 confirm 重试。",
  ...(profileInstructions(agentProfile) ? ["【本 app 的适配画像】", profileInstructions(agentProfile)] : []),
].join("\n");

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
        timeout_ms: { type: "number", description: "wait:true 时最多等多久（默认 300000）。客户端有硬超时就把单次调小、循环调用。" },
        new_session: { type: "boolean", description: "true = 对端强制新起一个会话（会话键不变）；默认 false = 复用同 thread 的既有会话。" },
        no_wake: { type: "boolean", description: "true = 对端只入收件箱、不唤醒 agent（纯回执/确认时用）。" },
        confirm: {
          type: "boolean",
          description:
            "true = 派发前先向用户确认。客户端声明了 elicitation 会弹表单；不支持 elicitation 时返回 needsConfirmation（请在对话里问用户，再不带 confirm 重试）。",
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
  {
    name: "mesh_profile",
    description:
      "查看本 agent 的 mesh 适配画像：身份（kind/surface/tier）、客户端 MCP 能力协商结果、所属 app 的会话/定时/交互能力、政策限制与推荐用法（来源：官方文档 + 本机日志/实测）。",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "mesh_sessions",
    description:
      "列出 mesh 里可见的会话/线程：本机 agent 的 sessionId 绑定 + 最近 inbound/outbound 记录里的 thread / fromSessionId / toSessionId。用返回值里的会话 id 填 mesh_run 的 to_session / from_session 来续接；new_session:true 新建，thread 串同一件事。也返回本 app 新建/切换/续接的可行方式。",
    inputSchema: {
      type: "object",
      properties: {
        peer: { type: "string", description: "可选：只看这台机器相关的记录" },
        agent: { type: "string", description: "可选：只看这个 agent 相关的记录" },
        limit: { type: "number", description: "返回最近多少条记录（默认 50，最多 200）" },
      },
      required: [],
    },
  },
  {
    name: "mesh_fanout",
    description:
      "【任务架构师并发编排】把复杂任务分拆为多个独立子任务，**并发**分派给本机或在线对端的多个 agent 并并行汇总回执。每个子任务可显式指定 peer+agent，也可给机器能力要求（require_runtimes/require_gpu/require_os）与角色偏好（prefer_roles/prefer_kinds）由系统自动挑选空闲的全双工（ready）worker 并返回选人理由。",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "本次架构拆解的总目标概述（会作为共享上下文附在各子任务头部）" },
        plan_id: { type: "string", description: "可选：编排计划 ID（默认自动生成 plan-xxx，用作子任务 thread 前缀）" },
        wait: { type: "boolean", description: "默认 true（并发阻塞等待所有可唤醒子任务回执后一次性汇总）；false = 只并发派发并立即返回各 taskId" },
        timeout_ms: { type: "number", description: "等待回执超时（毫秒，默认 180000）" },
        subtasks: {
          type: "array",
          description: "并发子任务列表（1~16 项），每项职责与修改范围应互不重叠",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "子任务短标识，如 s1、review、docker-verify" },
              title: { type: "string", description: "子任务简短标题" },
              task: { type: "string", description: "发给该 worker 的完整任务说明（含上下文、边界与期望输出格式）" },
              peer: { type: "string", description: "可选：目标机器名（local 或对端名）；不填则按能力要求在全部在线节点中自动选" },
              agent: { type: "string", description: "可选：目标 agentId（如 codex:desktop、gemini:cli、dsh:default）；不填则自动选最优全双工 worker" },
              require_runtimes: { type: "array", items: { type: "string" }, description: "可选：要求的机器运行时，如 [\"docker\", \"python\", \"go\"]" },
              require_gpu: { type: "boolean", description: "可选：true = 要求目标机器具备 GPU" },
              require_os: { type: "string", description: "可选：要求的目标系统（mac / linux / windows）" },
              prefer_roles: { type: "array", items: { type: "string" }, description: "可选：偏好的角色标签（匹配 agent roles/note）" },
              prefer_kinds: { type: "array", items: { type: "string" }, description: "可选：偏好的 agent 类型，如 [\"codex\", \"gemini\", \"dsh\"]" },
              allow_queue_only: { type: "boolean", description: "可选：默认 false（自动选人时跳过半双工 poll agent，防止阻塞空等）" },
            },
            required: ["task"],
          },
        },
      },
      required: ["subtasks"],
    },
  },
  {
    name: "mesh_web_url",
    description:
      "获取本机或对端机器上某个 Agent 的 WebUI 可访问地址（如 DSH Desktop WebUI、Antigravity LAN Mobile 控制台）。会自动在本地建立带配对码与签名票据的回环认证代理（支持局域网与 Tailscale），并返回浏览器/手机可直接打开的 URL。",
    inputSchema: {
      type: "object",
      properties: {
        peer: { type: "string", description: "目标机器名；看本机填 \"local\"（默认 \"local\"）" },
        agent: { type: "string", description: "可选：目标 agentId（如 \"dsh:default\" 或 \"antigravity:desktop\"）；不填则自动选该机器可用的默认 WebUI" },
      },
      required: [],
    },
  },
  {
    name: "mesh_tailnet",
    description:
      "查看或管理本机共享 daemon-node 托管的 Tailscale（tsnet）跨网段通道（status / config / start / stop / relogin）。任意本地 agent 均可管理；响应绝不回传 authKey 明文。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "config", "start", "stop", "relogin"], description: "默认 status" },
        id: { type: "string", description: "可选：通道 id（默认操作全部启用通道或 default）" },
        label: { type: "string", description: "config 时可选：通道显示名" },
        auth_key: { type: "string", description: "config 时可选：Tailscale auth key（留空保留原值）" },
        clear_auth_key: { type: "boolean", description: "config 时可选：清空已保存的 auth key" },
        control_url: { type: "string", description: "config 时可选：Headscale/自定义控制服务器 URL" },
        hostname: { type: "string", description: "config 时可选：节点主机名" },
        enabled: { type: "boolean", description: "config 时可选：是否启用该通道" },
      },
      required: [],
    },
  },
  {
    name: "mesh_tasks",
    description:
      "查看本机 mesh 最近的入站/出站任务记录（id、方向、状态、from/to 机器与 agent、thread、answers、时间、任务摘要）——与 DSH 面板的任务历史同源。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "最多返回多少条（默认 30）" },
        direction: { type: "string", enum: ["inbound", "outbound", "both"], description: "默认 both" },
        status: { type: "string", description: "可选：按状态过滤（如 queued / delivered / pendingApproval）" },
      },
      required: [],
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

/** 最近任务记录的归一化（inbound/outbound 两份日志字段略有不同）。 */
function normalizeTask(t, direction) {
  return {
    id: String(t?.id ?? ""),
    direction,
    status: String(t?.status ?? t?.delivery ?? ""),
    fromMachine: String(t?.fromMachine ?? t?.from ?? ""),
    fromAgent: String(t?.fromAgent ?? ""),
    toMachine: String(t?.toMachine ?? ""),
    toAgent: String(t?.toAgent ?? ""),
    thread: String(t?.thread ?? ""),
    fromSessionId: String(t?.fromSessionId ?? ""),
    toSessionId: String(t?.toSessionId ?? ""),
    answers: String(t?.answers ?? ""),
    receivedAt: String(t?.receivedAt ?? t?.at ?? ""),
    task: String(t?.task ?? "").slice(0, 500),
  };
}

async function tasksPayload(args) {
  const wb = (await getWorkbench({ socketPath })) ?? {};
  const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 200);
  const dir = ["inbound", "outbound", "both"].includes(String(args.direction)) ? String(args.direction) : "both";
  const status = String(args.status ?? "").trim();
  const pick = (arr, direction) => (Array.isArray(arr) ? arr : []).map((t) => normalizeTask(t, direction));
  let inbound = pick(wb.inbound, "inbound");
  let outbound = pick(wb.outbound, "outbound");
  if (status) {
    inbound = inbound.filter((t) => t.status.includes(status));
    outbound = outbound.filter((t) => t.status.includes(status));
  }
  const empty = !inbound.length && !outbound.length;
  return {
    ok: true,
    source: "workbench",
    ...(empty ? { note: "工作台里还没有任务记录（节点刚重启，或这个节点版本不提供历史）。" } : {}),
    inbound: dir === "outbound" ? [] : inbound.slice(-limit).reverse(),
    outbound: dir === "inbound" ? [] : outbound.slice(-limit).reverse(),
  };
}

async function sessionsPayload(args) {
  const wb = (await getWorkbench({ socketPath })) ?? {};
  const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
  const peerF = String(args.peer ?? "").trim().toLowerCase();
  const agentF = String(args.agent ?? "").trim().toLowerCase();
  const inbound = (Array.isArray(wb.inbound) ? wb.inbound : []).map((t) => normalizeTask(t, "inbound"));
  const outbound = (Array.isArray(wb.outbound) ? wb.outbound : []).map((t) => normalizeTask(t, "outbound"));
  let rows = [...inbound, ...outbound];
  if (peerF) {
    rows = rows.filter((r) => r.fromMachine.toLowerCase().includes(peerF) || r.toMachine.toLowerCase().includes(peerF) || r.fromAgent.toLowerCase().includes(peerF) || r.toAgent.toLowerCase().includes(peerF));
  }
  if (agentF) {
    rows = rows.filter((r) => r.fromAgent.toLowerCase().includes(agentF) || r.toAgent.toLowerCase().includes(agentF));
  }
  rows = rows.slice(-limit);
  const groups = new Map();
  for (const r of rows) {
    const key = r.thread ? `thread:${r.thread}` : r.toSessionId ? `session:${r.toSessionId}` : r.fromSessionId ? `session:${r.fromSessionId}` : `task:${r.id}`;
    if (!groups.has(key)) groups.set(key, { key, thread: r.thread, sessions: new Set(), agents: new Set(), messages: [] });
    const g = groups.get(key);
    for (const sid of [r.fromSessionId, r.toSessionId]) if (sid) g.sessions.add(sid);
    for (const ag of [r.fromAgent, r.toAgent]) if (ag) g.agents.add(ag);
    g.messages.push(r);
  }
  const sessions = [...groups.values()].map((g) => ({
    key: g.key,
    thread: g.thread,
    sessions: [...g.sessions].slice(0, 20),
    agents: [...g.agents].slice(0, 20),
    count: g.messages.length,
    lastAt: g.messages.reduce((a, m) => (m.receivedAt > a ? m.receivedAt : a), ""),
    recent: g.messages.slice(-5).map((m) => ({ id: m.id, direction: m.direction, fromMachine: m.fromMachine, toMachine: m.toMachine, fromSessionId: m.fromSessionId, toSessionId: m.toSessionId, answers: m.answers, status: m.status, task: m.task.slice(0, 120) })),
  }));
  sessions.sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)));
  const agents = (Array.isArray(wb.localAgents) ? wb.localAgents : [])
    .filter((a) => a && a.agentId)
    .map((a) => ({ agentId: String(a.agentId), kind: String(a.kind ?? ""), label: String(a.label ?? ""), sessionId: String(a.sessionId ?? ""), status: String(a.status ?? ""), self: String(a.agentId) === agentEntry.agentId }));
  return {
    ok: true,
    note: "会话由 thread 或 *SessionId 归并；把这里的 id 填进 mesh_run 的 to_session / from_session 即可续接。",
    sessions,
    agents,
    how: {
      newSession: "mesh_run({peer, agent, task, new_session:true, thread:'<同一件事的 thread>'})",
      resume: "mesh_run({peer, agent, task, thread:'<thread>', to_session:'<目标会话 id>'})",
      reply: "mesh_run({peer, agent, task:'结果', answers:'<收到的 task id>', from_session:'<本会话>', to_session:'<原消息 fromSessionId>'}) 或直接回执到 thread",
      app: agentProfile.session,
      schedule: agentProfile.schedule,
    },
  };
}

/** mesh_profile 的返回：身份 + 协商 + kind 画像。 */
function agentProfilePayload(caps) {
  const c = caps && typeof caps === "object" ? caps : {};
  return {
    ok: true,
    agent: { agentId: agentEntry.agentId, kind, surface, tier, duplex: agentProfile.duplex || "half", label: agentEntry.label, stableId },
    app: agentProfile.app,
    transport: agentProfile.transport,
    server: { name: "dsh-plugin-mesh", version: VERSION },
    client: { name: clientInfo.name, version: clientInfo.version },
    negotiation: {
      tools: true,
      resources: true,
      prompts: true,
      elicitation: supportsElicitation(c) ? "supported" : "not-declared",
      sampling: c?.sampling ? "declared" : "not-declared",
      roots: Boolean(c?.roots),
      progress: "notifications/progress when the request carries _meta.progressToken",
      clientCapabilities: c,
    },
    appCapabilities: agentProfile.mcp,
    session: agentProfile.session,
    schedule: agentProfile.schedule,
    policy: agentProfile.policy,
    limits: agentProfile.limits,
    recommended: agentProfile.instructions,
    evidence: agentProfile.evidence,
    tools: TOOLS.map((t) => t.name),
  };
}

/** mesh_schedule prompt 的正文（按 tier + kind 定制；CC 保留原有专用文案）。 */
function schedulePrompt() {
  if (tier === "display") {
    return "检查 mesh 收件箱：调用 mesh_inbox_peek。\n" +
      "如果有消息：只做**统计与展示**——按来源机器/agent 分组，列出任务数量与内容摘要，汇报给用户；\n" +
      "**不要**尝试投递到会话或唤醒 agent；**不要** ack（保留给能处理的形态）。\n" +
      "没有消息就什么都不做，不要打扰用户。";
  }
  if (tier === "dispatch" && IS_CC) {
    return "检查 mesh 收件箱：调用 mesh_inbox_claim（默认租约 5 分钟，认领后别的消费者看不到）。逐条处理：\n" +
      "- 消息带 toSessionId（CC 会话，形如 local_xxx）：用 ccd_session_mgmt.send_message 原样注入该会话；\n" +
      "  该会话不存在则用 ccd_session__start_session 新建会话，把整条正文（含任务 id 与回执提示）作为首条消息。\n" +
      "- 消息没有 toSessionId：用 ccd_session__start_session 新建会话处理，正文原样作为首条消息。\n" +
      "- 投递/新建成功后 mesh_inbox_ack 该 id。\n" +
      "- 处理会话回信时按会话寻址：mesh_run({peer:\"<来源机器>\", agent:\"<提示里的 agent>\", task:\"结果\",\n" +
      "    from_session:\"<本会话 id>\", to_session:\"<原消息 fromSessionId>\"})；要等对方再回就调用\n" +
      "  mesh_inbox_wait({session_id:\"<本会话 id>\", timeout_ms:50000})，超时如实说明；\n" +
      "  要等更久就重复调用（CC 对单次 MCP 调用有硬上限，默认 60s，别一次填 600000）。\n" +
      "- toSessionId 是 DSH 会话（session-*/mesh-*）时不要用 ccd_session_mgmt 注入；在本会话用 mesh_run(answers=…) 回执。\n" +
      "没有消息就不要打扰用户。";
  }
  if (tier === "dispatch") {
    return "检查 mesh 收件箱：调用 mesh_inbox_claim（默认租约 5 分钟，认领后别的消费者看不到）。逐条处理：\n" +
      "- 消息带 toSessionId / thread：按本 app 的会话能力交给对应会话（见 mesh_profile 的 session）；没有就由本会话处理。\n" +
      "- 处理完用 mesh_run({peer:\"<来源机器>\", agent:\"<来源 agent>\", task:\"结果\", answers:\"<消息 id>\", from_session:\"<本会话>\", to_session:\"<原消息 fromSessionId>\"}) 回执，再 mesh_inbox_ack 该 id。\n" +
      "- 没有 hook 的 app 只能用定时/主动拉：这条 prompt 本身就可以放进本 app 的周期任务。\n" +
      "【本 app 会话】" + agentProfile.session + "\n" +
      "【本 app 定时】" + agentProfile.schedule + "\n" +
      "没有消息就不要打扰用户。";
  }
  return "检查 mesh 收件箱：调用 mesh_inbox_peek。\n" +
    "如果有消息：交给本会话处理；处理完调用 mesh_inbox_ack。\n" +
    "【本 app 会话】" + agentProfile.session + "\n" +
    "【本 app 定时】" + agentProfile.schedule + "\n" +
    "没有消息就什么都不做。";
}

export async function handle(msg) {
  const id = msg?.id;
  const method = msg?.method;

  // 客户端对「服务端主动请求」（elicitation/create）的响应：没有 method，只有 id。
  if (method === undefined && id !== undefined) {
    const pend = pendingServerRequests.get(String(id));
    if (pend) {
      pendingServerRequests.delete(String(id));
      clearTimeout(pend.timer);
      pend.resolve(msg);
    }
    return;
  }

  // ── 现代协议（2026-07-28）：无握手，server/discover 是强制的探测入口 ──
  // 规范：客户端先探 server/discover；拿到合法 DiscoverResult = 现代；否则回退
  // 旧的 initialize。双时代 server 两个都答，两种客户端都能接上。
  if (method === "server/discover") {
    noteClientCaps(msg?.params?.capabilities, msg?.params?.clientInfo);
    return write({
      jsonrpc: "2.0",
      id,
      result: {
        resultType: "complete",
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {}, resources: {}, prompts: {} },
        _meta: {
          "io.modelcontextprotocol/serverInfo": { name: "dsh-plugin-mesh", version: VERSION },
        },
        instructions: MESH_INSTRUCTIONS,
        ttlMs: 3600000,
        cacheScope: "public",
      },
    });
  }

  // ── 旧协议：initialize 握手（保留，老客户端与 Claude Code 都走它）──
  if (method === "initialize") {
    noteClientCaps(msg?.params?.capabilities, msg?.params?.clientInfo);
    return write({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: msg?.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "dsh-plugin-mesh", version: VERSION },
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
    const tools = TOOLS.map((t) => {
      const hint = toolHintFor(agentProfile, t.name);
      return hint ? { ...t, description: `${t.description}\n[${agentProfile.label || kind} 适配] ${hint}` } : t;
    });
    return write({
      jsonrpc: "2.0",
      id,
      result: { resultType: "complete", tools, ttlMs: 3600000, cacheScope: "public" },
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
        ttlMs: 3600000,
        cacheScope: "public",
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
                text: schedulePrompt(),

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
      const info = await listPeersInfo({ socketPath });
      const peers = Array.isArray(info?.peers) ? info.peers : [];
      const agentResources = buildAgentResourceEntries(info).map(({ uri, name, description, mimeType }) => ({
        uri,
        name,
        description,
        mimeType,
      }));
      const resources = [
        {
          uri: "mesh://workbench",
          name: "Mesh 工作台",
          description: "本机 + 对端 + 本机 agent + 最近任务（与 DSH 面板同源）",
          mimeType: "application/json",
        },
        ...agentResources,
        ...peers.map((p) => ({
          uri: peerUri(p.machine),
          name: `${p.machine}${p.online ? "" : "（离线）"}`,
          description: `${p.online ? "在线" : "离线"} · ${p.os || "未知系统"}${p.capabilitySummary ? ` · ${p.capabilitySummary}` : ""}${p.agents?.length ? ` · agents: ${p.agents.map((a) => (typeof a === "string" ? a : a?.agentId)).filter(Boolean).join(", ")}` : ""}`,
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
      const info = await listPeersInfo({ socketPath });
      if (uri.startsWith("mesh://agents/")) {
        const hit = buildAgentResourceEntries(info).find((x) => x.uri === uri);
        if (!hit) return write({ jsonrpc: "2.0", id, error: { code: -32602, message: `没有这个 agent 资源：${uri}` } });
        return write({
          jsonrpc: "2.0",
          id,
          result: {
            resultType: "complete",
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(hit.payload, null, 2) }],
          },
        });
      }
      const peer = (Array.isArray(info?.peers) ? info.peers : []).find((p) => peerUri(p.machine) === uri);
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
        ttlMs: 3600000,
        cacheScope: "public",
        resourceTemplates: [
          {
            uriTemplate: "mesh://agents/{machine}/{agentId}",
            name: "mesh agent",
            description: "单个本机（local）或对端 agent 的状态、角色与 mesh_run 派发参数",
            mimeType: "application/json",
          },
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
    // ── 进度通知：只有请求里带了 progressToken 才发（规范：无 token 不该发）。
    //    进度值必须单调递增；total 不给（时间未知）。
    const progressToken = p?._meta?.progressToken;
    let progressSeq = 0;
    const emitProgress = (message) => {
      if (progressToken === undefined || progressToken === null) return;
      try {
        write({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { progressToken, progress: ++progressSeq, ...(message ? { message: String(message) } : {}) },
        });
      } catch {
        /* 通知发不出去不影响工具结果 */
      }
    };
    const reqCaps = capsForRequest(msg);
    try {
      await ensureRegistered();
      let text;
      if (tool === "mesh_run") {
        // 这个会话参与 mesh 了：给 hook 留标记（只有参与过的会话才会常驻等待）。
        markBusy();
        const peerName = String(args.peer ?? "").trim();
        const taskText = String(args.task ?? "").trim();
        // 交互确认（可选）：客户端声明了 elicitation 才弹表单。
        if (args.confirm === true) {
          const schema = {
            type: "object",
            properties: {
              confirm: { type: "boolean", title: "确认派发", description: `派给 ${peerName}：${taskText.slice(0, 300)}`, default: false },
            },
            required: ["confirm"],
          };
          if (!supportsElicitation(reqCaps)) {
            text = JSON.stringify({
              needsConfirmation: true,
              elicitation: false,
              note: "当前客户端没有声明 MCP elicitation；请先在对话里向用户确认这项派发，再不带 confirm（或确认后）重新调用 mesh_run。",
              peer: peerName,
              task: taskText.slice(0, 300),
            });
            return write({ jsonrpc: "2.0", id, result: { resultType: "complete", content: [{ type: "text", text }] } });
          }
          emitProgress("等待用户确认…");
          const el = await elicitConfirm({ message: `[mesh] 确认把任务派给 ${peerName}？`, schema });
          if (el.available && el.action === "accept" && el.content?.confirm === true) {
            /* 用户确认，继续 */
          } else if (el.available && (el.action === "decline" || el.action === "cancel")) {
            text = JSON.stringify({ confirmed: false, action: el.action, note: "用户拒绝了这次派发，任务未发送。" });
            return write({ jsonrpc: "2.0", id, result: { resultType: "complete", content: [{ type: "text", text }] } });
          } else if (el.available && el.error) {
            text = JSON.stringify({ needsConfirmation: true, elicitation: true, error: el.error, note: "elicitation 没成功；请直接在对话里问用户后再删掉 confirm 重试。" });
            return write({ jsonrpc: "2.0", id, result: { resultType: "complete", content: [{ type: "text", text }] } });
          } else {
            text = JSON.stringify({ confirmed: false, action: el.action, note: "用户没有确认（表单未确认），任务未发送。" });
            return write({ jsonrpc: "2.0", id, result: { resultType: "complete", content: [{ type: "text", text }] } });
          }
        }
        const base = {
          socketPath,
          agentId: agentEntry.agentId,
          stableId,
          peer: peerName,
          task: taskText,
          thread: String(args.thread ?? "").trim(),
          toAgent: String(args.agent ?? "").trim(),
          // 发送方元信息：对端据此知道「谁发的」；老对端忽略。
          sender: { agentType },
          // 会话级寻址：默认把本 agent 的 stableId 当"本会话"，可显式覆盖。
          fromSessionId: String(args.from_session ?? args.fromSession ?? stableId).trim(),
          toSessionId: String(args.session ?? args.to_session ?? "").trim(),
          answers: String(args.answers ?? "").trim(),
          newSession: args.new_session === true || args.newSession === true,
          noWake: args.no_wake === true || args.noWake === true,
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
          emitProgress("已派发，等待回执…");
          const reply = await dispatchAndWait({
            ...base,
            timeoutMs: Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : 300_000,
            onProgress: (n) => emitProgress(`等待回执… ${n}s`),
          });
          text = JSON.stringify(reply);
        }
      } else if (tool === "mesh_profile") {
        text = JSON.stringify(agentProfilePayload(reqCaps));
      } else if (tool === "mesh_sessions") {
        text = JSON.stringify(await sessionsPayload(args));
      } else if (tool === "mesh_tasks") {
        text = JSON.stringify(await tasksPayload(args));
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
            fromAgent: String(t?.fromAgent ?? ""),
            fromSessionId: String(t?.fromSessionId ?? ""),
            toSessionId: String(t?.toSessionId ?? ""),
            thread: String(t?.thread ?? ""),
            answers: String(t?.answers ?? ""),
            receivedAt: String(t?.receivedAt ?? ""),
            task: String(t?.task ?? ""),
          })),
        });
      } else if (tool === "mesh_inbox_wait") {
        // 阻塞等待 = 这个会话正在"参与 mesh"：记 busy（不带 session_id 的调用视作 Routine 分发器），
        // 同时向 mesh daemon 注册实时监听器，让面板/派发方实时判定本 agent 可唤醒（delivery=hook）。
        const sid = String(args.session_id ?? args.session ?? "").trim();
        markBusy(sid ? "session" : "dispatcher");
        const tmo = Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : 120_000;
        const deadline = Date.now() + tmo;
        const holderId = `mcp-wait-${process.pid}-${++waitHolderSeq}`;
        let wakeResolve = null;
        const notifyWake = () => {
          if (wakeResolve) {
            const fn = wakeResolve;
            wakeResolve = null;
            fn();
          }
        };
        const listener = await openInboxListener({
          socketPath,
          agentId: agentEntry.agentId,
          holderId,
          ttlMs: 20_000,
          onWakeup: notifyWake,
        }).catch(() => null);
        let hit = [];
        let waited = 0;
        let cleanReturn = false;
        try {
          while (Date.now() < deadline) {
            if (waited % 5 === 0) {
              listener?.renew(20_000);
              emitProgress(sid ? `等待会话 ${sid} 的消息…` : "等待收件箱消息…");
            }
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
            const remain = Math.max(50, Math.min(1000, deadline - Date.now()));
            await new Promise((r) => {
              const timer = setTimeout(() => {
                if (wakeResolve) wakeResolve = null;
                r();
              }, remain);
              wakeResolve = () => {
                clearTimeout(timer);
                r();
              };
            });
            waited += 1;
          }
          cleanReturn = true;
        } finally {
          // 正常结束一轮（收到消息待注入，或超时交接 Stop hook 起 mesh-wait-inbox）给 15s 交接缓冲；
          // 异常中断则立即取消监听，节点秒级降级为待命。
          await listener?.stop({ graceMs: cleanReturn ? 15_000 : 0 }).catch(() => {});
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
            fromAgent: String(t?.fromAgent ?? ""),
            fromSessionId: String(t?.fromSessionId ?? ""),
            toSessionId: String(t?.toSessionId ?? ""),
            thread: String(t?.thread ?? ""),
            answers: String(t?.answers ?? ""),
            receivedAt: String(t?.receivedAt ?? ""),
            task: String(t?.task ?? ""),
          })),
        });
      } else if (tool === "mesh_wait") {
        const taskId = String(args.task_id ?? "").trim();
        if (!taskId) throw new Error("mesh_wait 需要 task_id");
        emitProgress("等待任务回执…");
        const reply = await waitForReply({
          socketPath,
          agentId: agentEntry.agentId,
          taskId,
          timeoutMs: Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : 120_000,
          onProgress: (n) => emitProgress(`等待回执… ${n}s`),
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
            const rolesText = Array.isArray(a?.roles) ? a.roles.join(" ") : "";
            const noteText = String(a?.note ?? "");
            const score = Math.max(scoreMatch(q, id), scoreMatch(q, label), scoreMatch(q, kind), scoreMatch(q, rolesText), scoreMatch(q, noteText));
            if (score) cands.push({ machine: info.self?.machine ?? "本机", agent: id, label, online: true, local: true, self: id === agentEntry.agentId, ...agentUxMeta(a), score });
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
              const rolesText = typeof a === "object" && Array.isArray(a?.roles) ? a.roles.join(" ") : "";
              const noteText = typeof a === "object" ? String(a?.note ?? "") : "";
              const score = Math.max(scoreMatch(q, id), scoreMatch(q, label), scoreMatch(q, kind), scoreMatch(q, rolesText), scoreMatch(q, noteText));
              if (score) cands.push({ machine: p.machine, agent: id, label, online: p.online, ...(typeof a === "object" ? agentUxMeta(a) : {}), score });
            }
          }
          cands.sort((a, b) => b.score - a.score);
          text = JSON.stringify(cands.slice(0, 20));
        } else {
          text = JSON.stringify({
            // 本机 agent：彼此可见、可互发（免审批）。派发时 peer 写 "local"。
            local: {
              machine: info.self?.machine ?? "",
              os: info.self?.os ?? "",
              version: info.self?.version ?? "",
              capabilities: info.self?.capabilities ?? null,
              capabilitySummary: info.self?.capabilitySummary ?? "",
              agents: [...(Array.isArray(info.self?.agents) ? info.self.agents : [])]
                .sort((a, b) => agentHealthView(a).rank - agentHealthView(b).rank)
                .map((a) => ({
                  ...a,
                  ...agentUxMeta(a),
                  // 调用方自己（正在跑这个 skill 的 agent）：选择目标时应排除。
                  self: a.agentId === agentEntry.agentId,
                })),
            },
            peers: list.map((p) => ({
              machine: p.machine,
              online: p.online,
              host: p.host,
              port: p.port,
              transport: p.transport ?? "",
              version: p.version ?? "",
              os: p.os,
              capabilities: p.capabilities ?? null,
              capabilitiesStale: Boolean(p.capabilitiesStale),
              capabilitySummary: p.capabilitySummary ?? "",
              agents: (Array.isArray(p.agents) ? p.agents : []).map((a) => (typeof a === "object" ? { ...a, ...agentUxMeta(a) } : a)),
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
      } else if (tool === "mesh_fanout") {
        markBusy();
        const subtasks = Array.isArray(args.subtasks) ? args.subtasks : [];
        const info = await listPeersInfo({ socketPath });
        emitProgress(`正在并发编排 ${subtasks.length} 个子任务…`);
        const out = await executeFanout({
          goal: String(args.goal ?? "").trim(),
          ...(args.plan_id ? { planId: String(args.plan_id).trim() } : {}),
          subtasks,
          wait: args.wait !== false,
          timeoutMs: Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : 180_000,
          peersInfo: info,
          callerAgentId: agentEntry.agentId,
          onProgress: (m) => emitProgress(m),
          dispatchOne: async (sub) =>
            dispatchTask({
              socketPath,
              stableId,
              peer: sub.peer,
              toAgent: sub.toAgent,
              task: sub.task,
              thread: sub.thread,
              newSession: sub.newSession,
              sender: { agentType },
              fromSessionId: stableId,
            }),
          dispatchAndWaitOne: async (sub) =>
            dispatchAndWait({
              socketPath,
              agentId: agentEntry.agentId,
              stableId,
              peer: sub.peer,
              toAgent: sub.toAgent,
              task: sub.task,
              thread: sub.thread,
              newSession: sub.newSession,
              timeoutMs: sub.timeoutMs,
              sender: { agentType },
              fromSessionId: stableId,
            }),
        });
        text = JSON.stringify(out);
      } else if (tool === "mesh_web_url") {
        const peer = String(args.peer ?? "local").trim() || "local";
        const agent = String(args.agent ?? "").trim();
        const out = await nodeHttp("/mesh/v1/ui/web-open", { peer, ...(agent ? { agent } : {}) });
        text = JSON.stringify(out);
      } else if (tool === "mesh_tailnet") {
        const action = String(args.action ?? "status").trim().toLowerCase() || "status";
        if (action === "status") {
          text = JSON.stringify(await nodeHttp("/mesh/v1/tailnet", undefined, 8000, "GET"));
        } else if (action === "config") {
          const payload = {};
          if (args.id !== undefined) payload.id = String(args.id);
          if (args.label !== undefined) payload.label = String(args.label);
          if (args.auth_key !== undefined) payload.authKey = String(args.auth_key);
          if (args.clear_auth_key === true) payload.clearAuthKey = true;
          if (args.control_url !== undefined) payload.controlUrl = String(args.control_url);
          if (args.hostname !== undefined) payload.hostname = String(args.hostname);
          if (typeof args.enabled === "boolean") payload.enabled = args.enabled;
          text = JSON.stringify(await nodeHttp("/mesh/v1/tailnet/config", payload, 10000));
        } else if (action === "start" || action === "stop" || action === "relogin") {
          const payload = args.id ? { id: String(args.id) } : {};
          const timeoutMs = action === "start" ? 30000 : 15000;
          text = JSON.stringify(await nodeHttp(`/mesh/v1/tailnet/${action}`, payload, timeoutMs));
        } else {
          throw new Error(`未知 mesh_tailnet action：${action}`);
        }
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
        return write({ jsonrpc: "2.0", id, result: { resultType: "complete", content: [{ type: "text", text: `未知工具：${tool}` }], isError: true } });
      }
      return write({ jsonrpc: "2.0", id, result: { resultType: "complete", content: [{ type: "text", text }] } });
    } catch (err) {
      return write({
        jsonrpc: "2.0",
        id,
        result: { resultType: "complete", content: [{ type: "text", text: String(err?.message ?? err) }], isError: true },
      });
    }
  }
  // 未知方法：回错误
  if (id !== undefined) write({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method: ${method}` } });
}
