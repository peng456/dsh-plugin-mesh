#!/usr/bin/env node
/**
 * 端到端测试：本机各 agent 应用（经它们**自己配置文件**里的 mesh MCP 条目）
 * 能否彼此收发消息。
 *
 * 用例：
 *  A. 配置层：每个应用配置里有 mesh stdio server（command/args/kind/env 齐全）
 *  B. 协议层：逐应用按其配置启动 mcp-server → initialize / tools/list / mesh_peers，
 *     并验证该 agent 注册到本机节点（daemon）
 *  C. 消息层：所有应用两两互发（A→B 派发，B claim 收到，B 回执 answers，A claim 收到回执）
 *
 * 用法：node scripts/e2e-agent-messaging.mjs [--only codex,cursor] [--skip-messaging]
 */
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const HOME = homedir();
const argv = process.argv.slice(2);
const onlyArg = (() => { const i = argv.indexOf("--only"); return i >= 0 ? argv[i + 1] : ""; })();
const only = new Set(onlyArg.split(",").map((s) => s.trim()).filter(Boolean));
const skipMessaging = argv.includes("--skip-messaging");

const PASS = [];
const FAIL = [];
const SKIP = [];
const ok = (name, detail = "") => { PASS.push(name); console.log(`  ✓ ${name}${detail ? "  — " + detail : ""}`); };
const bad = (name, detail = "") => { FAIL.push(name); console.log(`  ✗ ${name}${detail ? "  — " + detail : ""}`); };
const skip = (name, why = "") => { SKIP.push(name); console.log(`  - ${name}${why ? "  — " + why : ""}`); };
const run = async (name, fn) => {
  try { const r = await fn(); if (r === "skip") skip(name); else ok(name, typeof r === "string" ? r : ""); }
  catch (err) { bad(name, String(err?.message ?? err)); }
};

// ── 读各应用自己的 mesh 配置 ──
function readJson(file) { try { return JSON.parse(readFileSync(file, "utf8")) || {}; } catch { return null; } }
function parseCodexToml(text) {
  // [mcp_servers.mesh] command/args + [mcp_servers.mesh.env]
  const block = /\[mcp_servers\.mesh\]\s*\n([\s\S]*?)(?=\n\[|\s*$)/.exec(text);
  if (!block) return null;
  const body = block[1];
  const cmd = /^\s*command\s*=\s*"([^"]+)"/m.exec(body)?.[1];
  const argsRaw = /args\s*=\s*\[([\s\S]*?)\]/m.exec(body)?.[1] ?? "";
  const args = [...argsRaw.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  const envBlock = /\[mcp_servers\.mesh\.env\]\s*\n([\s\S]*?)(?=\n\[|\s*$)/.exec(text)?.[1] ?? "";
  const env = {};
  for (const m of envBlock.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"]*)"/gm)) env[m[1]] = m[2];
  return { command: cmd, args, env };
}
function loadEntries() {
  const out = [];
  const push = (app, e, label) => { if (e && e.command) out.push({ app, ...e, label }); };
  const claude = readJson(join(HOME, ".claude.json"))?.mcpServers?.mesh;
  push("claude-code", claude, "claude-code");
  const codexToml = existsSync(join(HOME, ".codex", "config.toml")) ? readFileSync(join(HOME, ".codex", "config.toml"), "utf8") : "";
  push("codex", parseCodexToml(codexToml), "codex");
  const cop = readJson(join(HOME, ".copilot", "mcp-config.json"))?.mcpServers?.mesh;
  push("copilot", { command: cop?.command, args: cop?.args, env: cop?.env || {} }, "copilot");
  const oc = readJson(join(HOME, ".config", "opencode", "opencode.json"));
  const oce = oc?.mcp?.servers?.mesh || oc?.mcp?.mesh;
  push("opencode", { command: oce?.command?.[0], args: (oce?.command || []).slice(1), env: oce?.environment || {} }, "opencode");
  const g = readJson(join(HOME, ".gemini", "settings.json"))?.mcpServers?.mesh;
  push("gemini", g, "gemini");
  const c = readJson(join(HOME, ".cursor", "mcp.json"))?.mcpServers?.mesh;
  push("cursor", c, "cursor");
  const a = readJson(join(HOME, ".gemini", "config", "mcp_config.json"))?.mcpServers?.mesh;
  push("antigravity", a, "antigravity");
  const wb = readJson(join(HOME, ".workbuddy", "mcp.json"))?.mcpServers?.mesh;
  push("workbuddy", { command: wb?.command, args: wb?.args, env: wb?.env || {} }, "workbuddy");
  return out.filter((e) => only.size === 0 || only.has(e.app));
}
const entries = loadEntries();


// 期望的 agentId：环境变量 MESH_AGENT_TYPE 的首个下划线之后 → surface（小写）。
function envAgentId(e) {
  const kind = e.args[e.args.indexOf("--kind") + 1];
  const t = e.env?.MESH_AGENT_TYPE || "";
  const surface = t ? t.slice(t.indexOf("_") + 1).toLowerCase() : kind === "claude-code" ? "desktop_code" : "cli";
  return `${kind}:${surface}`;
}
// 桌面存在感身份：claude 的桌面会话由 entrypoint 判 desktop_code（存在感按桌面注册）。
function presenceAgentId(e) {
  const kind = e.args[e.args.indexOf("--kind") + 1];
  if (kind === "claude-code" && !e.env?.MESH_AGENT_TYPE) return "claude-code:desktop_code";
  return envAgentId(e);
}

// ── JSON-RPC over stdio MCP client ──
class Mcp {
  constructor(entry, opts = {}) {
    const env = { ...process.env, ...(entry.env || {}) };
    delete env.MESH_AGENT_TYPE; // 只用 entry.env 里的（避免继承污染）
    if (entry.env?.MESH_AGENT_TYPE) env.MESH_AGENT_TYPE = entry.env.MESH_AGENT_TYPE;
    delete env.CLAUDE_CODE_ENTRYPOINT;
    // Claude.app 的 Code 会话自带 CLAUDE_CODE_ENTRYPOINT=claude-desktop*；测试按桌面会话模拟，
    // 否则会多注册一个 claude-code:cli（这是 e2e 的产物、不是桌面端）
    if (entry.app === "claude-code" && !entry.env?.MESH_AGENT_TYPE) env.CLAUDE_CODE_ENTRYPOINT = "claude-desktop-e2e";
    this.proc = spawn(entry.command, entry.args, { env, stdio: ["pipe", "pipe", "pipe"] });
    this.waiters = new Map();
    this.id = 0;
    this.stderr = "";
    this.clientCaps = opts.clientCaps || {};
    this.onServerRequest = opts.onServerRequest || null;
    this.notifications = [];
    this.serverRequests = [];
    this.initResult = null;
    this.rl = createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg && msg.method !== undefined && msg.id === undefined) { this.notifications.push(msg); return; }
      if (msg && msg.method !== undefined && msg.id !== undefined) {
        // 服务端主动请求（elicitation/create …
        this.serverRequests.push(msg);
        if (this.onServerRequest) { this.onServerRequest(msg, this); return; }
        return;
      }
      if (msg && msg.id !== undefined && this.waiters.has(msg.id)) {
        const w = this.waiters.get(msg.id);
        this.waiters.delete(msg.id);
        w(msg);
      }
    });
    this.proc.stderr.on("data", (d) => { this.stderr += String(d); });
  }
  respond(id, result) { this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"); }
  request(method, params, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error(`${method} 超时（${timeoutMs}ms）`)); }, timeoutMs);
      this.waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  notify(method, params) { this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"); }
  async init() {
    const r = await this.request("initialize", { protocolVersion: "2024-11-05", capabilities: this.clientCaps, clientInfo: { name: "mesh-e2e", version: "1" } });
    this.initResult = r.result;
    this.notify("notifications/initialized");
    return r.result;
  }
  async tools() {
    const r = await this.request("tools/list", {});
    return (r.result?.tools || []).map((t) => t.name);
  }
  async call(name, args = {}, timeoutMs = 20000) {
    const r = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    if (r.error) throw new Error(`${name}: ${r.error.message}`);
    const text = (r.result?.content || []).map((c) => c.text).filter(Boolean).join("\n");
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return parsed;
  }
  close() { try { this.proc.stdin.end(); } catch {} try { this.proc.kill(); } catch {} }
}

const daemonUrl = "http://127.0.0.1:45917";
async function daemonHealth() {
  const r = await fetch(`${daemonUrl}/mesh/v1/health?v=2`, { signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error(`daemon health HTTP ${r.status}`);
  return r.json();
}

console.log(`\n=== 0. 在线存在感（DSH Mesh 面板同源：daemon 注册表，要求未开会话也在线）===`);
{
  let health = null;
  try { health = await daemonHealth(); } catch (err) { bad("daemon 健康检查", String(err?.message ?? err)); }
  for (const e of entries) {
    await run(`在线 [${e.app}] agent 已在 daemon 注册且 lastSeen 新鲜`, async () => {
      if (!health) throw new Error("daemon 不可用");
      const want = presenceAgentId(e);
      const a = (health.agents || []).find((x) => x.agentId === want);
      if (!a) throw new Error(`daemon 注册表里没有 ${want}`);
      const age = Date.now() - Date.parse(a.lastSeenAt || 0);
      if (!(age >= 0 && age < 25000)) throw new Error(`${want} lastSeen 不新鲜（${Math.round(age / 1000)}s 前）`);
      return `${want} · ${Math.round(age / 1000)}s 前心跳`;
    });
  }
}

console.log(`\n=== 1. 配置层（${entries.length} 个应用）===`);
for (const e of entries) {
  await run(`配置 [${e.app}] 有 mesh stdio server 且 kind/env 正确`, async () => {
    if (!e.command) throw new Error("配置里没有 mesh 条目");
    const kind = e.args[e.args.indexOf("--kind") + 1];
    if (kind !== e.app && !(e.app === "claude-code" && kind === "claude-code")) throw new Error(`kind 期望 ${e.app}，实际 ${kind}`);
    if (e.app !== "claude-code" && !e.env?.MESH_AGENT_TYPE) throw new Error("缺 MESH_AGENT_TYPE（surface 会落成 cli 但不带 agentType 前缀）");
    return `${kind} ${e.env?.MESH_AGENT_TYPE || "(env 由 entrypoint 判定)"}`;
  });
}

console.log(`\n=== 2. MCP 协议层（用配置文件里的 command/args/env 启动）===`);
const sessions = new Map();
for (const e of entries) {
  await run(`MCP [${e.app}] initialize + tools/list + mesh_peers + 注册到节点`, async () => {
    if (!e.command) return "skip";
    const c = new Mcp(e);
    try {
      const init = await c.init();
      const tools = await c.tools();
      const need = ["mesh_run", "mesh_peers", "mesh_inbox_wait", "mesh_inbox_claim", "mesh_inbox_ack", "mesh_inbox_peek", "mesh_scan", "mesh_peer_add", "mesh_peer_remove", "mesh_profile", "mesh_sessions", "mesh_tasks"];
      const miss = need.filter((n) => !tools.includes(n));
      if (miss.length) throw new Error(`缺工具 ${miss.join(",")}（实际 ${tools.length} 个）`);
      const peers = await c.call("mesh_peers", { include_offline: true });
      if (!peers || !Array.isArray(peers.peers)) throw new Error("mesh_peers 返回格式不对：" + JSON.stringify(peers).slice(0, 120));
      const health = await daemonHealth();
      const agentId = envAgentId(e);
      if (!(health.agents || []).some((a) => a.agentId === agentId)) throw new Error(`daemon 里没有 ${agentId}（有 ${(health.agents || []).map((a) => a.agentId).join(",")}）`);
      sessions.set(e.app, { client: c, agentId, init, tools });
      return `${agentId} · ${tools.length} tools · 对端 ${peers.peers.length} 台`;
    } catch (err) {
      c.close();
      throw err;
    }
  });
}

console.log(`\n=== 2b. 适配层（按 kind 定制 instructions/tools、能力协商、结果元数据） ===`);
for (const e of entries) {
  await run(`适配 [${e.app}] mesh_profile / kind 专属 instructions / 新工具 / 列表结果元数据`, async () => {
    const s = sessions.get(e.app);
    if (!s) return "skip";
    const kind = e.args[e.args.indexOf("--kind") + 1];
    const instr = String(s.init?.instructions ?? "");
    if (!instr.includes("本 app 的适配画像")) throw new Error("instructions 缺适配画像段");
    if (!s.tools.includes("mesh_profile") || !s.tools.includes("mesh_sessions") || !s.tools.includes("mesh_tasks")) throw new Error("缺新工具");
    const prof = await s.client.call("mesh_profile", {});
    if (!prof?.ok || prof.agent?.kind !== kind) throw new Error(`mesh_profile 身份不对：${JSON.stringify(prof).slice(0, 160)}`);
    if (prof.negotiation?.elicitation !== "not-declared") throw new Error("未声明 elicitation 时 negotiation 应为 not-declared");
    if (!prof.appCapabilities || typeof prof.appCapabilities.tools !== "boolean") throw new Error("mesh_profile 缺 appCapabilities");
    const ses = await s.client.call("mesh_sessions", {});
    if (!ses?.ok || !Array.isArray(ses.sessions)) throw new Error("mesh_sessions 返回格式不对");
    const tks = await s.client.call("mesh_tasks", { limit: 3 });
    if (!tks?.ok || !Array.isArray(tks.inbound) || !Array.isArray(tks.outbound)) throw new Error("mesh_tasks 返回格式不对");
    // OpenCode 实测过 prompts/list 与 resources/templates/list 因缺 ttlMs/cacheScope 校验失败：
    // 所有 list 结果都必须是 2026-07-28 形状（resultType + ttlMs + cacheScope）。
    const pl = await s.client.request("prompts/list", {});
    const pr = pl.result || {};
    if (typeof pr.ttlMs !== "number" || !["public", "private"].includes(pr.cacheScope)) throw new Error("prompts/list 缺 ttlMs/cacheScope");
    const rt = await s.client.request("resources/templates/list", {});
    const rr = rt.result || {};
    if (typeof rr.ttlMs !== "number" || !["public", "private"].includes(rr.cacheScope)) throw new Error("resources/templates/list 缺 ttlMs/cacheScope");
    return `${prof.app} · tier=${prof.agent.tier} · elicitation=${prof.negotiation.elicitation}`;
  });
}

console.log(`\n=== 2c. 交互协商（progress notifications / elicitation 确认） ===`);
{
  const e = entries.find((x) => x.app === "codex") || entries[0];
  if (e) {
    await run("progress：mesh_inbox_wait 带 _meta.progressToken 时收到 notifications/progress", async () => {
      const c = new Mcp(e);
      try {
        await c.init();
        const r = await c.request("tools/call", { name: "mesh_inbox_wait", arguments: { timeout_ms: 1200 }, _meta: { progressToken: "e2e-progress" } }, 15000);
        if (r.error) throw new Error(r.error.message);
        const p = c.notifications.filter((n) => n.method === "notifications/progress" && n.params?.progressToken === "e2e-progress");
        if (!p.length) throw new Error("没收到 notifications/progress（应至少 2 条）");
        const okMono = p.every((n, i) => i === 0 || Number(n.params.progress) > Number(p[i - 1].params.progress));
        if (!okMono) throw new Error("progress 值不单调递增");
        return `${p.length} 条 progress，单调递增`;
      } finally {
        c.close();
      }
    });
    await run("elicitation：声明 elicitation 的客户端收到 elicitation/create，decline 后不派发", async () => {
      const c = new Mcp(e, {
        clientCaps: { elicitation: {} },
        onServerRequest: (msg, cl) => {
          if (msg.method === "elicitation/create") cl.respond(msg.id, { action: "decline", content: { confirm: false } });
          else cl.respond(msg.id, {});
        },
      });
      try {
        await c.init();
        const out = await c.call("mesh_run", { peer: "local", agent: "dsh:default", task: "e2e confirm decline（不应派发）", confirm: true }, 20000);
        if (!c.serverRequests.some((m) => m.method === "elicitation/create")) throw new Error("没收到 elicitation/create");
        if (out?.confirmed !== false) throw new Error(`decline 后应返回 confirmed:false，实际 ${JSON.stringify(out).slice(0, 160)}`);
        return "收到 form elicitation，decline 即不发送";
      } finally {
        c.close();
      }
    });
  }
}

console.log(`\n=== 3. 消息层（两两互发）===`);
if (skipMessaging) {
  skip("两两互发");
} else {
  const agentIds = [...new Set([...sessions.values()].map((s) => s.agentId))];
  // 每个 agent 先清空收件箱（清掉以前测试/冒烟留下的）
  for (const [app, s] of sessions) {
    try {
      let left = await s.client.call("mesh_inbox_claim", { lease_ms: 1000 });
      let guard = 0;
      while (Array.isArray(left.messages) && left.messages.length && guard < 20) {
        const ids = left.messages.map((m) => m.id);
        await s.client.call("mesh_inbox_ack", { ids });
        left = await s.client.call("mesh_inbox_claim", { lease_ms: 1000 });
        guard += 1;
      }
    } catch (err) { /* 清空失败不影响后面按 id 认领 */ }
  }
  const pairs = [];
  for (const a of sessions.keys()) for (const b of sessions.keys()) if (a !== b) pairs.push([a, b]);
  let pairPass = 0;
  console.log(`  （${pairs.length} 个有向对）`);
  for (const [aApp, bApp] of pairs) {
    const A = sessions.get(aApp);
    const B = sessions.get(bApp);
    const tag = `${aApp} → ${bApp}`;
    try {
      const runId = Math.random().toString(36).slice(2, 8);
      const d = await A.client.call("mesh_run", { peer: "local", agent: B.agentId, task: `e2e ${tag} #${runId}`, wait: false, thread: "e2e" });
      if (!d?.taskId) throw new Error("派发没拿到 taskId：" + JSON.stringify(d).slice(0, 120));
      // B 收到（claim 指定 id）
      let got = await B.client.call("mesh_inbox_claim", { ids: [d.taskId], lease_ms: 5000 });
      if (!Array.isArray(got.messages) || !got.messages.some((m) => m.id === d.taskId)) {
        got = await B.client.call("mesh_inbox_wait", { timeout_ms: 2000 });
        const msgs = got.messages || (got.count ? got.messages : []);
        if (!Array.isArray(msgs) || !msgs.some((m) => m.id === d.taskId)) throw new Error(`${B.agentId} 没收到任务 ${d.taskId}；peek=${JSON.stringify(await B.client.call("mesh_inbox_peek", {}).catch(() => null)).slice(0, 160)}`);
        // wait 已经 claim 过了
      }
      await B.client.call("mesh_inbox_ack", { ids: [d.taskId] });
      // B 回执给 A
      const rep = await B.client.call("mesh_run", { peer: "local", agent: A.agentId, answers: d.taskId, task: `ack ${tag} #${runId}`, wait: false, thread: "e2e" });
      if (!rep?.taskId) throw new Error("回执派发没拿到 taskId");
      // A 收到回执：claim 所有，找 answers === d.taskId 的消息
      let seen = null;
      for (let i = 0; i < 30 && !seen; i += 1) {
        const cl = await A.client.call("mesh_inbox_claim", { lease_ms: 5000 });
        for (const m of cl.messages || []) if (String(m.answers || "") === String(d.taskId)) seen = m;
        if (!seen) await new Promise((r) => setTimeout(r, 100));
      }
      if (!seen) throw new Error(`${A.agentId} 没收到 ${B.agentId} 的回执（answers=${d.taskId}）`);
      await A.client.call("mesh_inbox_ack", { ids: [seen.id] });
      pairPass += 1;
      // 清掉可能残留的（如果 B 的 claim 失败路径里还有）
      await B.client.call("mesh_inbox_ack", { ids: [d.taskId] }).catch(() => {});
    } catch (err) {
      bad(`互发 ${tag}`, String(err?.message ?? err));
      continue;
    }
  }
  if (pairPass === pairs.length) ok(`两两互发全部通过（${pairPass}/${pairs.length}）`);
  else if (pairPass > 0) bad(`两两互发部分失败（${pairPass}/${pairs.length}）`);
}

for (const s of sessions.values()) s.client.close();

const report = { passed: PASS.length, failed: FAIL.length, skipped: SKIP.length, failedNames: FAIL, skippedNames: SKIP, at: new Date().toISOString() };
try { (await import("node:fs")).writeFileSync("/tmp/agent-mesh-e2e.json", JSON.stringify(report, null, 2)); } catch {}
console.log(`\n=== 结果：${PASS.length} 通过 / ${FAIL.length} 失败 / ${SKIP.length} 跳过 ===`);
if (FAIL.length) { console.log("失败项：\n" + FAIL.map((f) => "  - " + f).join("\n")); process.exit(1); }
