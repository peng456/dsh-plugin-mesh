#!/usr/bin/env node
/**
 * Antigravity Sidecar 唤醒桥：复用 bridge.mjs 与本机 daemon-node 建立持久 UDS 长连接，
 * 声明 delivery="push" + presence="connected"，收到任务后经 `agentapi` 注入桌面端会话。
 *
 * 注意：
 *   · `agentapi send-message --as-user` 仅在 Antigravity 托管的 Sidecar 内可用；
 *   · `agentapi` 退出码 0 仅表示消息已入会话队列（ack = enqueued_to_host），
 *     业务回执仍由被唤醒的会话调用 `mesh_run({ peer: "local", answers: "<id>", task: "..." })` 送回；
 *   · 找不到 node.json 时周期重试而不退出，避免 Sidecar 被频繁重启。
 *
 * 用法：
 *   node lib/node/agy-bridge.mjs [--profile desktop] [--dsh-home ~/.dsh]
 *                                [--agent-id antigravity:desktop] [--model flash]
 *                                [--socket /path/to/daemon.sock] [--agentapi /path/to/agentapi]
 *                                [--map-file /path/to/threads.json] [--dry-run]
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge } from "./bridge.mjs";
import { getWorkbench } from "./client.js";
import { readNodeManifestFrom } from "./manifest.js";
import { probeAllAgents } from "./probe-agents.mjs";

const DEFAULT_AGENTAPI = join(homedir(), ".gemini", "antigravity", "bin", "agentapi");
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** 从 agentapi 输出里尽量提取会话 ID（优先 JSON，其次 UUID）。 */
export function parseConversationId(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) return "";
  try {
    const parsed = JSON.parse(text);
    const hit =
      parsed?.conversationId ??
      parsed?.conversation_id ??
      parsed?.id ??
      parsed?.conversation?.id ??
      "";
    if (typeof hit === "string" && hit.trim()) return hit.trim();
  } catch {
    /* 非 JSON 输出，退回 UUID 匹配 */
  }
  const m = UUID_RE.exec(text);
  return m ? m[0] : "";
}

/** 生成注入到 AGY 会话的文本（纯函数，含回执指令；回执本身不再要求回执）。 */
export function formatAgyPrompt(task, { agentId = "antigravity:desktop" } = {}) {
  const id = String(task?.id ?? "").trim();
  const body = String(task?.task ?? "").trim();
  const thread = String(task?.thread ?? "").trim();
  const fromAgent = String(task?.fromAgent ?? "").trim();
  const fromSessionId = String(task?.fromSessionId ?? "").trim();
  const answers = String(task?.answers ?? "").trim();
  const fromLine = [fromAgent && `来源 agent: ${fromAgent}`, fromSessionId && `来源会话: ${fromSessionId}`]
    .filter(Boolean)
    .join(" · ");

  if (answers) {
    return [
      `[Mesh 回执] 任务 ${answers}${fromLine ? `（${fromLine}）` : ""}`,
      thread ? `thread: ${thread}` : "",
      "",
      body,
    ]
      .filter((line, i, arr) => line !== "" || (i > 0 && arr[i - 1] !== ""))
      .join("\n");
  }

  const replyHints = id
    ? [
        "",
        "---",
        `任务 ID: ${id}${thread ? ` · thread: ${thread}` : ""}${fromLine ? ` · ${fromLine}` : ""}`,
        `完成后请调用 mesh_run 回执（本机回传即可，mesh 节点会路由给发起方）：`,
        `mesh_run({ peer: "local", agent: "${agentId}", answers: "${id}", task: "<你的结果摘要>" })`,
      ]
    : [];

  return [`[Mesh 任务]${fromLine ? `（${fromLine}）` : ""}`, "", body, ...replyHints].join("\n");
}

function readThreadMap(filePath) {
  if (!filePath) return {};
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeThreadMap(filePath, map) {
  if (!filePath) return;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(map, null, 2), { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch {
    /* 映射落盘失败不阻断单次投递 */
  }
}

/** 构造默认的 agentapi 调用器（异步 execFile，无 shell 拼接风险）。 */
export function makeAgentApiRunner({ agentApiPath = DEFAULT_AGENTAPI, timeoutMs = 30_000, dryRun = false, log = () => {} } = {}) {
  return (args) =>
    new Promise((resolve) => {
      if (dryRun) {
        log(`[dry-run] ${agentApiPath} ${args.map((a) => JSON.stringify(a)).join(" ")}`);
        resolve({ ok: true, code: 0, stdout: "", stderr: "", dryRun: true });
        return;
      }
      execFile(agentApiPath, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            code: typeof err.code === "number" ? err.code : -1,
            error: String(stderr || err.message || err).trim(),
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          });
          return;
        }
        resolve({ ok: true, code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      });
    });
}

/**
 * 创建 AGY 投递处理器（纯依赖注入，便于单测）。
 * 成功入队才 ack；失败不 ack，留给 daemon 租约过期后重试/观测。
 */
export function createAgyDeliverer({
  runAgentApi,
  threadMapPath = "",
  agentId = "antigravity:desktop",
  model = "",
  log = () => {},
} = {}) {
  if (typeof runAgentApi !== "function") throw new Error("createAgyDeliverer 需要 runAgentApi");
  let threadMap = readThreadMap(threadMapPath);

  const decideCommand = (task) => {
    const prompt = formatAgyPrompt(task, { agentId });
    const explicitSession = String(task?.toSessionId ?? "").trim();
    const thread = String(task?.thread ?? "").trim();
    const forceNew = task?.newSession === true;
    const mappedSession = !forceNew && thread ? String(threadMap[thread] ?? "").trim() : "";
    const targetSession = explicitSession || mappedSession;
    const title = String(task?.answers ? `Mesh 回执 ${task.answers}` : thread ? `Mesh: ${thread}` : `Mesh: ${String(task?.id ?? "task").slice(0, 16)}`).slice(0, 60);

    if (targetSession) {
      const args = ["send-message", "--as-user"];
      if (model) args.push(`--model=${model}`);
      args.push(`--title=${title}`, targetSession, prompt);
      return { mode: "send-message", targetSession, thread, args };
    }
    const args = ["new-conversation"];
    if (model) args.push(`--model=${model}`);
    args.push(`--title=${title}`, prompt);
    return { mode: "new-conversation", targetSession: "", thread, args };
  };

  return {
    decideCommand,
    getThreadMap: () => ({ ...threadMap }),
    handleTask: async (task, bridgeApi) => {
      const id = String(task?.id ?? "").trim();
      const plan = decideCommand(task);
      log(`投递任务 id=${id || "(no-id)"} mode=${plan.mode}${plan.targetSession ? ` conv=${plan.targetSession}` : ""}`);
      const res = await runAgentApi(plan.args);
      if (!res || res.ok !== true) {
        log(`agentapi 失败（不 ack，等待租约重试）：id=${id} err=${res?.error ?? "unknown"}`);
        return { ok: false, id, mode: plan.mode, error: res?.error ?? "agentapi 失败" };
      }
      let conversationId = plan.targetSession;
      if (plan.mode === "new-conversation") {
        conversationId = parseConversationId(res.stdout);
        if (conversationId && plan.thread) {
          threadMap = { ...threadMap, [plan.thread]: conversationId };
          writeThreadMap(threadMapPath, threadMap);
        }
      }
      if (id && typeof bridgeApi?.ack === "function") {
        await bridgeApi.ack([id]);
      }
      return { ok: true, id, mode: plan.mode, conversationId, enqueued: true };
    },
  };
}

function loadOrCreateStableId(meshRoot, surface) {
  const path = join(meshRoot, `antigravity-${surface}-stable-id`);
  try {
    const s = readFileSync(path, "utf8").trim();
    if (/^[a-zA-Z0-9_-]{8,64}$/.test(s)) return s;
  } catch {
    /* 首次生成 */
  }
  const id = randomBytes(12).toString("base64url");
  try {
    mkdirSync(meshRoot, { recursive: true });
    writeFileSync(path, id, { mode: 0o600 });
  } catch {
    /* 忽略落盘失败 */
  }
  return id;
}

function parseCli(argv) {
  const arg = (name, def = "") => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
  };
  const dshHome = arg("dsh-home", process.env.DSH_HOME || join(homedir(), ".dsh"));
  const profile = arg("profile", process.env.MESH_PROFILE || "desktop");
  const surface = arg("surface", process.env.MESH_SURFACE || "desktop").toLowerCase();
  const profileDir = join(dshHome, "profiles", profile);
  const meshRoot = join(profileDir, "mesh");
  return {
    dshHome,
    profile,
    surface,
    profileDir,
    meshRoot,
    agentId: arg("agent-id", `antigravity:${surface}`),
    label: arg("label", `Antigravity_${surface}`),
    socketOverride: arg("socket", process.env.MESH_BRIDGE_SOCKET || ""),
    agentApiPath: arg("agentapi", process.env.AGY_AGENTAPI || DEFAULT_AGENTAPI),
    model: arg("model", process.env.AGY_MODEL || ""),
    mapFile: arg("map-file", join(meshRoot, `agy-threads-${surface}.json`)),
    dryRun: argv.includes("--dry-run"),
  };
}

/** 渲染 AGY 右侧栏 Mesh 管理页面（单文件零外部依赖，自适应浅/深色主题）。 */
export function renderAgyPanelHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Mesh</title>
<style>
  :root {
    --bg: #ffffff; --card: #f6f7f9; --border: #e3e6eb;
    --fg: #181a1f; --muted: #646b77; --ok: #10b981; --warn: #f59e0b; --err: #ef4444; --accent: #3b82f6;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #14161a; --card: #1d2026; --border: #2c313a;
      --fg: #e8ecf2; --muted: #9aa2b1; --ok: #34d399; --warn: #fbbf24; --err: #f87171; --accent: #60a5fa;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 14px; font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--fg); }
  header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
  h1 { margin: 0; font-size: 16px; font-weight: 650; }
  .btns { display: flex; gap: 6px; }
  button { background: var(--card); color: var(--fg); border: 1px solid var(--border); border-radius: 6px; padding: 4px 10px; font-size: 12px; cursor: pointer; }
  button:hover { border-color: var(--accent); }
  .tabs { display: flex; gap: 6px; margin-bottom: 12px; border-bottom: 1px solid var(--border); padding-bottom: 8px; }
  .tab.active { background: var(--accent); color: #fff; border-color: var(--accent); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; }
  .title { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin-bottom: 6px; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 0; border-top: 1px solid var(--border); }
  .row:first-of-type { border-top: 0; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .muted { color: var(--muted); font-size: 12px; }
  .badge { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid var(--border); }
  .ok { color: var(--ok); border-color: var(--ok); }
  .warn { color: var(--warn); border-color: var(--warn); }
  .err { color: var(--err); border-color: var(--err); }
  .banner { background: color-mix(in srgb, var(--err) 12%, transparent); border: 1px solid var(--err); color: var(--err); padding: 8px 10px; border-radius: 8px; margin-bottom: 10px; }
  .empty { color: var(--muted); font-style: italic; padding: 6px 0; }
</style>
</head>
<body>
  <header>
    <h1>Mesh</h1>
    <div class="btns">
      <button id="refresh">刷新</button>
    </div>
  </header>
  <div class="tabs">
    <button class="tab active" data-tab="overview">总览</button>
    <button class="tab" data-tab="threads">会话映射</button>
    <button class="tab" data-tab="probe">本机探测</button>
  </div>
  <div id="content"><div class="empty">加载中…</div></div>
<script>
const content = document.getElementById('content');
let tab = 'overview';
let stateData = null;
let probeData = null;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const badge = (text, cls='') => '<span class="badge ' + cls + '">' + esc(text) + '</span>';

function renderOverview() {
  if (!stateData) return '<div class="empty">加载中…</div>';
  const b = stateData.bridge || {};
  const wb = stateData.workbench || {};
  const out = [];
  if (!stateData.ok && stateData.error) {
    out.push('<div class="banner">节点暂不可用：' + esc(stateData.error) + '</div>');
  }
  out.push('<div class="card"><div class="title">AGY Push 桥</div>'
    + '<div class="row"><span>Agent</span><span class="mono">' + esc(b.agentId) + '</span></div>'
    + '<div class="row"><span>连接</span>' + badge(b.socket ? '已绑定' : '等待 node.json', b.socket ? 'ok' : 'warn') + '</div>'
    + '<div class="row"><span>Socket</span><span class="mono muted">' + esc(b.socket || '-') + '</span></div>'
    + '</div>');

  const localAgents = Array.isArray(wb.localAgents) ? wb.localAgents : [];
  out.push('<div class="card"><div class="title">本机 Agents (' + localAgents.length + ')</div>'
    + (localAgents.length ? localAgents.map((a) => {
        const delivery = a.delivery || (a.status === 'offline' ? 'offline' : 'poll');
        const presence = a.presence || (a.status === 'offline' ? 'offline' : 'registered');
        const cls = delivery === 'push' && presence === 'connected' ? 'ok' : a.status === 'offline' ? 'err' : 'warn';
        return '<div class="row"><div><div class="mono">' + esc(a.agentId) + '</div><div class="muted">' + esc(a.label || a.kind) + ' · ' + esc(presence) + '</div></div>' + badge(delivery, cls) + '</div>';
      }).join('') : '<div class="empty">暂无注册 agent</div>')
    + '</div>');

  const peers = Array.isArray(wb.peers) ? wb.peers : [];
  out.push('<div class="card"><div class="title">对端机器 (' + peers.length + ')</div>'
    + (peers.length ? peers.map((p) => {
        const cnt = Array.isArray(p.agents) ? p.agents.length : 0;
        return '<div class="row"><div><div>' + esc(p.machine || p.id) + '</div><div class="muted">' + esc(p.host || '') + ':' + esc(p.port || '') + ' · ' + cnt + ' agents</div></div>' + badge(p.online ? '在线' : '离线', p.online ? 'ok' : 'err') + '</div>';
      }).join('') : '<div class="empty">暂无发现的对端</div>')
    + '</div>');

  const recent = [...(Array.isArray(wb.inbound) ? wb.inbound : []), ...(Array.isArray(wb.outbound) ? wb.outbound : [])].slice(-10).reverse();
  out.push('<div class="card"><div class="title">最近任务 (' + recent.length + ')</div>'
    + (recent.length ? recent.map((t) => '<div class="row"><div><div class="mono">' + esc((t.toAgent || t.fromAgent || '') + ' · ' + String(t.id || '').slice(0, 12)) + '</div><div class="muted">' + esc(String(t.task || '').slice(0, 60)) + '</div></div>' + badge(t.status || t.delivery || 'queued') + '</div>').join('')
    : '<div class="empty">暂无任务记录</div>') + '</div>');
  return out.join('');
}

function renderThreads() {
  const map = (stateData && stateData.threadMap) || {};
  const entries = Object.entries(map);
  return '<div class="card"><div class="title">Thread ↔ ConversationId 映射 (' + entries.length + ')</div>'
    + (entries.length ? entries.map(([k, v]) => '<div class="row"><span class="mono">' + esc(k) + '</span><span class="mono muted">' + esc(v) + '</span></div>').join('')
    : '<div class="empty">还没有建立过复用会话</div>') + '</div>';
}

function renderProbe() {
  if (!probeData) return '<div class="empty">点击刷新探测本机已安装 agent…</div>';
  const list = (probeData.agents || []).filter((a) => a.installed || a.probeError);
  return '<div class="card"><div class="title">本机已装 Agents (' + list.length + ')</div>'
    + (list.length ? list.map((a) => {
        const cls = a.duplex === 'full' ? 'ok' : a.duplex === 'half' ? 'warn' : 'err';
        return '<div class="row"><div><div>' + esc(a.label) + ' <span class="muted">(' + esc(a.kind) + ')</span></div><div class="muted">' + esc(a.reason) + '</div></div>' + badge(a.mode, cls) + '</div>';
      }).join('') : '<div class="empty">未检测到已安装 agent</div>') + '</div>';
}

function draw() {
  content.innerHTML = tab === 'overview' ? renderOverview() : tab === 'threads' ? renderThreads() : renderProbe();
}

async function loadState() {
  try { const r = await fetch('/api/state'); stateData = await r.json(); }
  catch (e) { stateData = { ok: false, error: String(e), bridge: {}, threadMap: {} }; }
  draw();
}
async function loadProbe() {
  content.innerHTML = '<div class="empty">正在探测本机 agent…</div>';
  try { const r = await fetch('/api/probe'); probeData = await r.json(); }
  catch (e) { probeData = { agents: [] }; }
  draw();
}

document.querySelectorAll('.tab').forEach((btn) => btn.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  tab = btn.dataset.tab;
  if (tab === 'probe' && !probeData) loadProbe();
  else draw();
}));
document.getElementById('refresh').addEventListener('click', () => tab === 'probe' ? loadProbe() : loadState());
loadState();
</script>
</body>
</html>`;
}

/** 启动只读管理页 HTTP 服务（仅监听 127.0.0.1，供 AGY 插件 aux_pane 使用）。 */
export function startAgyWebUi({ port, getState, runProbe = () => probeAllAgents(), log = () => {} } = {}) {
  const listenPort = Number(port);
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) return null;
  const html = renderAgyPanelHtml();
  const sendJson = (res, code, body) => {
    const text = JSON.stringify(body);
    res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
    res.end(text);
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html) });
      res.end(html);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      try {
        const data = await getState();
        sendJson(res, 200, data);
      } catch (err) {
        sendJson(res, 502, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/probe") {
      try {
        const agents = await runProbe();
        sendJson(res, 200, { ok: true, at: new Date().toISOString(), agents });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    sendJson(res, 404, { ok: false, error: `未知路径：${url.pathname}` });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, "127.0.0.1", () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : listenPort;
      log(`管理页已监听 http://127.0.0.1:${actualPort}`);
      resolve({
        port: actualPort,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function main() {
  const cfg = parseCli(process.argv.slice(2));
  const log = (m) => process.stderr.write(`[agy-bridge] ${m}\n`);
  const stableId = loadOrCreateStableId(cfg.meshRoot, cfg.surface);
  if (!cfg.dryRun && !existsSync(cfg.agentApiPath)) {
    log(`警告：未找到 agentapi（${cfg.agentApiPath}）；任务到达时会失败并保留在队列中`);
  }

  const deliverer = createAgyDeliverer({
    runAgentApi: makeAgentApiRunner({ agentApiPath: cfg.agentApiPath, dryRun: cfg.dryRun, log }),
    threadMapPath: cfg.mapFile,
    agentId: cfg.agentId,
    model: cfg.model,
    log,
  });

  let bridge = null;
  let activeSocket = "";
  let stopping = false;
  let webUi = null;

  const ensureBridge = () => {
    if (stopping) return;
    const targetSocket =
      cfg.socketOverride ||
      readNodeManifestFrom({ dshHome: cfg.dshHome, profileDir: cfg.profileDir })?.socketPath ||
      "";
    if (!targetSocket) {
      log("未找到有效的 mesh node.json（daemon 未启动或过期），10s 后重试");
      return;
    }
    if (bridge && activeSocket === targetSocket) return;
    if (bridge) {
      log(`node socket 变更：${activeSocket} → ${targetSocket}，重连桥`);
      void bridge.stop();
      bridge = null;
    }
    activeSocket = targetSocket;
    bridge = startBridge({
      socketPath: targetSocket,
      agentId: cfg.agentId,
      stableId,
      agent: {
        kind: "antigravity",
        label: cfg.label,
        tier: "full",
        wakeLevel: 3,
        presence: "connected",
      },
      onTask: deliverer.handleTask,
      log,
    });
    log(`已启动 push 桥：agent=${cfg.agentId} stableId=${stableId} socket=${targetSocket}`);
  };

  ensureBridge();
  const watchTimer = setInterval(ensureBridge, 10_000);
  watchTimer.unref?.();

  // AGY 插件模式会注入 ANTIGRAVITY_SIDECAR_WEB_PORT：自动托管右侧栏只读管理页。
  const rawWebPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || "";
  if (rawWebPort && /^\d+$/.test(rawWebPort)) {
    try {
      webUi = await startAgyWebUi({
        port: Number(rawWebPort),
        log,
        getState: async () => {
          const bridgeInfo = { agentId: cfg.agentId, stableId, socket: activeSocket, dryRun: cfg.dryRun };
          const threadMap = deliverer.getThreadMap();
          if (!activeSocket) return { ok: false, error: "未找到有效的 mesh node.json", bridge: bridgeInfo, threadMap, workbench: null };
          try {
            const workbench = await getWorkbench({ socketPath: activeSocket, timeoutMs: 3000 });
            return { ok: true, bridge: bridgeInfo, threadMap, workbench };
          } catch (err) {
            return { ok: false, error: String(err?.message ?? err), bridge: bridgeInfo, threadMap, workbench: null };
          }
        },
      });
    } catch (err) {
      log(`管理页启动失败：${err?.message ?? err}`);
    }
  }

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(watchTimer);
    if (webUi) await webUi.close();
    if (bridge) await bridge.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

// 仅作为主入口执行时启动（允许被 selftest import 纯函数）。
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  void main();
}
