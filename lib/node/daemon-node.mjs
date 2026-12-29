#!/usr/bin/env node
/**
 * daemon-node —— 「daemon 即节点」的第一切片（Phase 1，shadow 模式）。
 *
 * 目标形态（见 docs/DAEMON-NODE.md）：发现 / 注册 / 队列 / 对端 HTTP 都在这里，
 * DSH 插件退化成"唤醒桥"。本文件先落地：
 *   · 发现：复用 lib/discovery.js（组播 + 已知机器缓存）—— 与 DSH 节点同一套；
 *   · 注册：agent 经本机 UDS 注册，名片里带 agents/能力（复用 runtime/registry）；
 *   · 队列：pending + claim 租约（复用 runtime.js，与现节点语义一致）；
 *   · HTTP：health / peers / task（**只做本机投递**，远端派发 Phase 2）。
 *
 * 刻意 shadow：默认 HTTP 端口 45918、socket 名带 -daemon 后缀、组播默认关闭。
 * 这样能和现役 DSH 节点同时跑、互不抢 45917，验证通过后再切换。
 *
 * 用法：
 *   node daemon-node.mjs --profile desktop [--port 45918] [--announce]
 *                       [--socket …] [--machine NAME]
 */
import { createServer, request as httpRequest } from "node:http";
import { readFileSync, readdirSync, existsSync, writeFileSync, appendFileSync, mkdirSync, renameSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { homedir, hostname } from "node:os";
import { join, dirname } from "node:path";
import { MeshDiscovery, preferredAddress, orderedEndpoints } from "../discovery.js";
import { deriveNodeId, machineFingerprint } from "../identity.js";
import {
  CAPABILITY_REFRESH_MS,
  augmentedPath,
  currentCapabilities,
  sanitizeCapabilities,
  startCapabilities,
  summarizeCapabilities,
} from "../capabilities.js";
import { candidateAddresses, parseScanRanges, scanForPeers } from "../scan.js";
import { writeNodeManifest } from "./manifest.js";
import { migrateLegacyMeshFiles, resolveMeshPaths } from "./paths.mjs";
import { parsePeerAddress } from "../peer-address.js";
import { outboundForPeer, withDefaultAgent } from "../compat.js";
import { needsApprovalFor, normalizeApproved, resolveApprovalPolicy } from "../approval.js";
import { resolveMeshSwitch } from "../switch.js";
import { PEER_WEB_PREFIX, PEER_WEB_TICKET_HEADER, verifyPeerWebTicket } from "../peer-web.js";
import { isTailnetAddress, tailnetOrigin } from "../tsnet/bridge.js";
import { uiHtml, buildUiData } from "../ui-page.js";
import { createAgentWebRegistry, parseAgentWebTunnelUrl } from "./agent-web.mjs";
import { createDaemonTailnet } from "./daemon-tailnet.mjs";
import { startAppPresence } from "./app-presence.mjs";
import { agentCard, agentHealthView, applyAgentAliases, currentAgents, findAliasConflict, normalizeAgentAlias, pruneAgentCache, pruneOffline, resolveAgentTarget, selectDefaultAgent } from "./registry.js";
import { createNode } from "./runtime.js";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(`--${name}`);
const paths = resolveMeshPaths({ argv });
const profile = paths.profile;
const dshHome = paths.dshHome;
const meshDir = paths.meshRoot;
const log = (m) => process.stderr.write(`[daemon-node] ${m}\n`);
try { mkdirSync(meshDir, { recursive: true }); } catch { /* ignore */ }
if (paths.mode === "default") {
  migrateLegacyMeshFiles(meshDir, paths.legacyDirs, { log });
}
const version = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version || "";
  } catch {
    return "";
  }
})();

const nodeId = deriveNodeId(machineFingerprint()) || `d-${Date.now().toString(36)}`;
const httpPort = Number(arg("port", "45918")) || 0;
const socketPath = arg(
  "socket",
  paths.mode === "default" || paths.mode === "mesh-home"
    ? join(meshDir, "daemon-node.sock")
    : join(meshDir, `node-${nodeId}-daemon.sock`),
);
try { mkdirSync(dirname(socketPath), { recursive: true }); } catch { /* ignore */ }
const machine = arg("machine", "");
// 手动对端（可重复）：--peer name=host:port，用来在不依赖组播的环境里验证远端派发
const manualPeers = argv.reduce((acc, v, i) => {
  if (v === "--peer" && argv[i + 1]) acc.push(String(argv[i + 1]));
  return acc;
}, []);
const secretArg = String(arg("secret", "")).trim();
const requirePairingArg = flag("require-pairing");

/** 共享密钥：优先 --secret，其次读 state.json（~/.mesh 优先，兼容旧 DSH 目录）。 */
function loadState() {
  const rawCandidates = [
    join(meshDir, "state.json"),
    ...paths.legacyDirs.map((d) => join(d, "state.json")),
    join(dshHome, "mesh", "state.json"),
  ];
  const candidates = [...new Set(rawCandidates)];
  for (const f of candidates) {
    try {
      if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8")) || {};
    } catch {
      /* 坏了就当没有：宁可要求配对，也不静默放行 */
    }
  }
  return {};
}
function saveStatePatch(patch) {
  const cur = loadState();
  const next = { ...cur, ...(patch && typeof patch === "object" ? patch : {}) };
  const file = join(meshDir, "state.json");
  try {
    mkdirSync(meshDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    log(`写入 state.json 失败：${err?.message ?? err}`);
  }
  return next;
}
const state = loadState();
/** 兼容老客户端用的旧身份：id 沿用升级前 manifest 的 nodeId，machine 沿用 state。 */
const legacyId = (() => {
  // 优先用插件 state.json 里记的 instanceId（升级前的节点身份），
  // 其次 manifest；都没有才退回 daemon 自己的 id。
  const fromState = state.instanceIds && typeof state.instanceIds === "object" ? String(state.instanceIds[profile] ?? "").trim() : "";
  if (fromState) return fromState;
  for (const f of [...new Set([join(meshDir, "node.json"), join(dshHome, "mesh", "node.json")])]) {
    try {
      const m = JSON.parse(readFileSync(f, "utf8"));
      const id = String(m.instanceId || m.nodeId || "").trim();
      if (id) return id;
    } catch {
      /* 试下一个候选 */
    }
  }
  return "";
})();
const cleanHost = () => String(hostname() || "").replace(/\.local$/i, "").trim() || "local";
const resolveLegacyMachine = (st) => {
  const n = String(st?.machineName ?? st?.machine ?? "").trim();
  return n && n !== "anonymous" ? n : cleanHost();
};
const legacyMachine = resolveLegacyMachine(state);
const secret = secretArg || (typeof state.secret === "string" ? state.secret : "");
const requirePairing = requirePairingArg || state.requirePairing === true;
const safeEqual = (a, b) => {
  const ba = Buffer.from(String(a ?? ""), "utf8");
  const bb = Buffer.from(String(b ?? ""), "utf8");
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb);
};

const selfFingerprint = machineFingerprint();
const discovery = new MeshDiscovery({
  id: nodeId,
  port: httpPort,
  meta: { machine: machine || legacyMachine, version, profile, fingerprint: selfFingerprint },
  // 老对端的心跳靠组播，常被 Wi-Fi/热点挡住；这里靠主动扫描维持在线。
  // TTL 必须 > 扫描间隔，否则每轮扫描之间会闪回"离线"（面板里看着就是看不到它）。
  ttlMs: 120_000,
  legacy: { id: legacyId || nodeId, machine: machine || legacyMachine },
});
discovery.setMachine?.(machine || legacyMachine);

/**
 * 组装兼容新老版本（0.3.x / 0.5.25 / 0.5.27 与 0.5.28+ / 0.5.118+）的本机对外名片：
 *   · 默认（wantDaemonV2=false）：app 固定 "dsh-mesh"、id 沿用旧 16 位 hex instanceId，
 *     老版本与 tsnet 探针（严格校验 app === "dsh-mesh"）直接放行；
 *   · 同时完整携带 capabilities（sanitize 后剥离本地 probeErrors；首轮未采完前保持 null，
 *     新老版本均将 null 判为"未知/采集中"而非"无任何运行时"）、os/osInfo/systems、
 *     fingerprint、tailnetIps + 单字段 tailnetIp、以及脱敏后的 agents/defaultAgent（含自定义别名与角色）。
 */
function buildSelfCard({ wantDaemonV2 = false } = {}) {
  const rec = discovery.selfRecord();
  const aliases = loadAgentAliases();
  const liveAgents = agentWeb.enrichAgentsWithWebUi(
    applyAgentAliases(pruneOffline(currentAgents(), new Date().toISOString(), 45000), aliases),
  );
  const cardAgents = agentCard(liveAgents);
  const wireCaps = sanitizeCapabilities(rec.capabilities);
  const effectiveMachine = machine || rec.machine || legacyMachine;
  const effectiveLegacyId = legacyId || nodeId;
  const base = {
    ...rec,
    v: 2,
    proto: "dsh-mesh",
    machine: effectiveMachine,
    host: preferredAddress(),
    port: httpPort,
    version,
    capabilities: wireCaps,
    capabilitySummary: summarizeCapabilities(wireCaps),
    agents: cardAgents.agents,
    defaultAgent: cardAgents.defaultAgent,
    requirePairing,
  };
  if (wantDaemonV2) {
    return {
      ...base,
      app: "dsh-mesh-daemon",
      pid: process.pid,
      id: nodeId,
      instanceId: nodeId,
      legacyId: effectiveLegacyId,
      peers: discovery.peers().length,
      shadow: true,
    };
  }
  return {
    ...base,
    app: "dsh-mesh",
    id: effectiveLegacyId,
    instanceId: effectiveLegacyId,
    nodeId,
  };
}

/** 读取本机已启动的 tsnet sidecar rendezvous 清单（机器级共享，无则返回空数组）。 */
function listTsnetRendezvous() {
  if (flag("no-tsnet")) return [];
  const roots = [...new Set([join(meshDir, "tsnet"), join(dshHome, "mesh", "tsnet")])];
  const files = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    files.push(join(root, "rendezvous.json"));
    try {
      for (const ent of readdirSync(root, { withFileTypes: true })) {
        if (ent.isDirectory()) files.push(join(root, ent.name, "rendezvous.json"));
      }
    } catch { /* ignore */ }
  }
  const out = [];
  for (const f of [...new Set(files)]) {
    try {
      if (!existsSync(f)) continue;
      const rv = JSON.parse(readFileSync(f, "utf8"));
      if (rv && Number(rv.port) > 0 && typeof rv.token === "string" && rv.token) out.push(rv);
    } catch { /* ignore */ }
  }
  return out;
}

/** 调用本机 tsnet sidecar 控制口（status / peers / forward / fetch）。 */
function callTsnetSidecar(rv, pathname, { method = "GET", body, timeoutMs = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: Number(rv.port),
        path: pathname,
        method,
        timeout: timeoutMs,
        headers: {
          "X-Mesh-Token": rv.token,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("tsnet sidecar timeout")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** 统一 HTTP 请求：100.64.0.0/10 优先走本机 tsnet sidecar 隧道，其余直连 fetch。 */
async function meshFetch(url, { method = "GET", headers = {}, body, timeoutMs = 8000 } = {}) {
  let parsed = null;
  try { parsed = new URL(url); } catch { parsed = null; }
  if (parsed && isTailnetAddress(parsed.hostname)) {
    const sidecars = listTsnetRendezvous();
    for (const rv of sidecars) {
      try {
        const rep = await callTsnetSidecar(
          rv,
          "/__tsnet/fetch",
          {
            method: "POST",
            timeoutMs: timeoutMs + 2000,
            body: {
              url,
              method,
              headers,
              ...(body !== undefined ? { bodyBase64: Buffer.from(String(body), "utf8").toString("base64") } : {}),
              timeoutMs,
            },
          },
        );
        if (rep && rep.ok) {
          const rawB64 = rep.bodyBase64 || rep.bodyB64 || "";
          const buf = rawB64 ? Buffer.from(rawB64, "base64") : Buffer.alloc(0);
          return {
            ok: rep.status >= 200 && rep.status < 300,
            status: Number(rep.status) || 0,
            async text() { return buf.toString("utf8"); },
            async json() { return JSON.parse(buf.toString("utf8")); },
          };
        }
      } catch { /* 当前 sidecar 不通则试下一条或回退直连 */ }
    }
  }
  return fetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** 经本机 tsnet sidecar 为 100.64.0.0/10 目标建立原始 TCP 回环转发流（供 WebSocket / WebUI 隧道使用）。 */
async function dialTailnetAddress(address) {
  const sidecars = listTsnetRendezvous();
  for (const rv of sidecars) {
    try {
      const rep = await callTsnetSidecar(rv, "/__tsnet/dial", {
        method: "POST",
        body: { address },
        timeoutMs: 6000,
      });
      if (rep && rep.ok && Number(rep.port) > 0) return { ok: true, port: Number(rep.port) };
    } catch { /* try next sidecar */ }
  }
  return { ok: false, error: `未能通过 tsnet 建立到 ${address} 的 TCP 流` };
}

const lanBridgeDirArg = arg("lan-bridge-dir", "");
const lanBridgePortArg = Number(arg("lan-bridge-port", "")) || Number(process.env.LAN_BRIDGE_PORT || 18440) || 18440;
const dshWebPortArg = Number(arg("dsh-web-port", "")) || 0;
const agentWeb = createAgentWebRegistry({
  dshHome,
  meshDir,
  ...(lanBridgeDirArg ? { lanBridgeDir: lanBridgeDirArg } : {}),
  lanBridgePort: flag("no-agent-web") ? 0 : lanBridgePortArg,
  dshWebPortOverride: dshWebPortArg,
  meshPortOf: () => httpPort,
  lanHostOf: () => preferredAddress(),
  selfMachineOf: () => discovery.selfRecord().machine,
  secretOf: () => secret,
  meshFetch,
  dialTailnet: dialTailnetAddress,
  log,
});

const daemonTailnet = createDaemonTailnet({
  loadState,
  saveState: saveStatePatch,
  discovery,
  getHttpPort: () => httpPort,
  getMachineName: () => discovery.selfRecord().machine,
  log,
  warn: log,
  disabled: flag("no-tsnet"),
});

/** 同步本机 tailnet IP 到名片、确保入站端口转发已注册，并探测在线 tailnet 对端。 */
async function syncTsnetSidecars() {
  const sidecars = listTsnetRendezvous();
  if (!sidecars.length) return;
  const ips = [];
  for (const rv of sidecars) {
    const chKey = `tsnet:${String(rv.channelKey || "default")}`;
    try {
      const st = await callTsnetSidecar(rv, "/__tsnet/status", { timeoutMs: 3000 });
      if (!st?.ok) continue;
      if (st.selfIpv4) ips.push(String(st.selfIpv4));
      if (httpPort > 0 && st.backendState === "Running") {
        await callTsnetSidecar(rv, "/__tsnet/forward", { method: "POST", body: { port: httpPort }, timeoutMs: 3000 }).catch(() => {});
      }
      if (st.backendState !== "Running") continue;
      const peersRes = await callTsnetSidecar(rv, "/__tsnet/peers", { timeoutMs: 5000 }).catch(() => null);
      const tPeers = Array.isArray(peersRes?.peers) ? peersRes.peers : [];
      const onlinePeers = tPeers.filter((p) => p && p.ipv4 && p.online !== false && p.ipv4 !== st.selfIpv4);
      daemonTailnet.setChannelPeers(String(rv.channelKey || "default"), onlinePeers.length);
      await Promise.all(
        onlinePeers.map(async (p) => {
            const tp = httpPort > 0 ? httpPort : 45917;
            const started = Date.now();
            try {
              const r = await meshFetch(`http://${p.ipv4}:${tp}/mesh/v1/health`, { timeoutMs: 3500 });
              if (!r.ok) return;
              const rec = await r.json();
              if (!rec || !rec.id) return;
              discovery.note(rec, p.ipv4, {
                transport: "tsnet",
                channel: chKey,
                port: tp,
                rttMs: Date.now() - started,
                probeIntervalMs: 30_000,
              });
            } catch { /* 对端未跑 mesh 属常态 */ }
          }),
      );
    } catch { /* sidecar 已退出或不可达时静默跳过 */ }
  }
  const uniq = [...new Set(ips.filter(Boolean))];
  const cur = discovery.selfRecord().tailnetIps ?? [];
  if (JSON.stringify(cur) !== JSON.stringify(uniq)) {
    discovery.setMeta({ tailnetIps: uniq });
  }
}

// 手动对端：不依赖组播也能验证远端派发（也方便跨网段手填 ip:port）。
for (const spec of manualPeers) {
  const m = /^([^=]+)=(.+):(\d+)$/.exec(spec.trim());
  if (!m) {
    log(`忽略无法解析的 --peer：${spec}`);
    continue;
  }
  const [, name, host, port] = m;
  const noted = discovery.note(
    {
      app: "dsh-mesh",
      v: 2,
      proto: "dsh-mesh",
      id: `manual-${name}`,
      machine: name,
      host,
      port: Number(port),
      version: version || "manual",
      transports: ["lan"],
    },
    host,
  );
  log(`手动对端：${name} → ${host}:${port}${noted ? "" : "（被 discovery 拒绝）"}`);
}

// 正在同步阻塞等待回执的任务集合（taskId -> 过期时间戳）：
// 防止同 agent 上的 Sidecar/push 桥把正在 wait:true 等回执的回答抢先注入对话并 ack。
const syncWaiters = new Map();
function noteSyncWaiter(taskId, ttlMs = 330_000) {
  if (!taskId) return;
  const now = Date.now();
  for (const [k, exp] of syncWaiters) if (exp <= now) syncWaiters.delete(k);
  syncWaiters.set(String(taskId), now + ttlMs);
}
function consumeSyncWaiter(answerId) {
  if (!answerId) return false;
  const key = String(answerId);
  const exp = syncWaiters.get(key);
  syncWaiters.delete(key);
  return Boolean(exp && exp > Date.now());
}

let taskSeq = 0;
const nextTaskId = () => `t-${Date.now().toString(36)}-${(++taskSeq).toString(36)}-${randomBytes(2).toString("hex")}`;

/** 本机投递：解析目标 agent → 入它的队列（能推就推；命中同步等待回执时只入队等待被取走）。 */
async function deliverLocal(task) {
  const toAgent = String(task?.toAgent ?? "").trim();
  if (!toAgent) return { ok: false, error: "本机派发需要 agent" };
  const hit = resolveAgentTarget(currentAgents(), loadAgentAliases(), toAgent);
  if (!hit) return { ok: false, error: `本机没有 agent「${toAgent}」` };
  const id = String(task?.id || nextTaskId());
  const queueOnly = consumeSyncWaiter(task?.answers);
  const delivery = node.enqueue(
    hit.agentId,
    { ...task, id, local: true, status: "delivered-local", receivedAt: new Date().toISOString() },
    { queueOnly },
  );
  return { ok: true, id, status: 200, local: true, delivery };
}

function loadAgentAliases() {
  const file = join(meshDir, "agent-aliases.json");
  try {
    if (!existsSync(file)) return {};
    const j = JSON.parse(readFileSync(file, "utf8"));
    return j && typeof j === "object" && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}

function saveAgentAliases(map) {
  const file = join(meshDir, "agent-aliases.json");
  const clean = {};
  for (const [k, v] of Object.entries(map || {})) {
    const id = String(k ?? "").trim();
    const norm = normalizeAgentAlias(v);
    if (id && norm) clean[id] = norm;
  }
  try {
    mkdirSync(meshDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* ignore */ }
  return clean;
}

let node = null;
function ensureRuntime() {
  if (node) return node;
  node = createNode({
    socketPath,
    log,
    onTask: async (task) => {
      const answers = String(task?.answers ?? "").trim();
      if (answers) {
        const rec = takeRoute(answers);
        if (!rec) return { ok: false, error: `没有任务 ${answers} 的回执路由` };
        if (rec.kind === "inbound") {
          const r = await sendReplyToPeer(rec, {
            ...task,
            answers,
            thread: String(task?.thread ?? rec.thread ?? ""),
            fromAgent: String(task?.fromAgent ?? task?.toAgent ?? "").trim(),
          });
          return r.ok ? { ok: true, id: task.id ?? answers, status: 200, local: true, answered: true } : { ok: false, error: r.error };
        }
        // outbound / local：本机互发的回执，入 originAgent 的队列。
        return deliverLocal({ ...task, toAgent: rec.originAgent });
      }
      const peer = String(task?.peer ?? "").trim();
      const selfMachine = discovery.selfRecord().machine;
      if (peer && peer !== "local" && peer !== "本机" && peer !== selfMachine) {
        const res = await dispatchToPeer(peer, task);
        if (res?.ok && res.id && task?.syncWait === true) noteSyncWaiter(res.id);
        return res;
      }
      if (!String(task?.toAgent ?? "").trim()) return { ok: false, error: "本机派发需要 agent" };
      const r = await deliverLocal(task);
      if (r.ok) {
        noteRoute(r.id, { kind: "local", originAgent: String(task?.fromAgent ?? task?.toAgent ?? "").trim() });
        if (task?.syncWait === true) noteSyncWaiter(r.id);
      }
      return r;
    },
    onReply: async () => {},
    // 工作台快照：MCP resources（mesh://workbench）与 mesh_sessions/mesh_tasks 的数据源。
    // 以前 daemon-node 没传 onWorkbench，桥接模式下的 mesh://workbench 是空的。
    onWorkbench: () => {
      const aliases = loadAgentAliases();
      return {
        self: {
          ...buildSelfCard({ wantDaemonV2: false }),
          capabilityProbePath: augmentedPath(),
          webApps: agentWeb.listPublicWebApps(),
        },
        peers: discovery.peers().map((p) => withDefaultAgent({ ...p, agents: Array.isArray(p.agents) ? p.agents : [] })),
        localAgents: agentWeb.enrichAgentsWithWebUi(applyAgentAliases(currentAgents(), aliases)).map((a) => ({ ...a, healthView: agentHealthView(a) })),
        inbound: inboundLog.slice(-50),
        outbound: outboundLog.slice(-50),
        tailnet: daemonTailnet.getStatus(),
      };
    },
    onPeers: () => {
      const aliases = loadAgentAliases();
      return {
        peers: discovery.peers().map((p) => {
          const q = withDefaultAgent({ ...p, agents: Array.isArray(p.agents) ? p.agents : [] });
          return {
            id: String(q.id ?? ""),
            nodeId: String(q.id ?? ""),
            machine: String(q.machine ?? ""),
            online: q.online === true,
            restored: q.restored === true,
            host: String(q.host ?? ""),
            port: Number(q.port) || 0,
            version: String(q.version ?? ""),
            os: String(q.os ?? ""),
            osInfo: q.osInfo ?? null,
            systems: Array.isArray(q.systems) ? q.systems : null,
            hostname: String(q.hostname ?? ""),
            mac: String(q.mac ?? ""),
            user: String(q.user ?? ""),
            profile: String(q.profile ?? ""),
            fingerprint: String(q.fingerprint ?? ""),
            tailnetIps: Array.isArray(q.tailnetIps) ? q.tailnetIps : [],
            tailnetIp: String(q.tailnetIp ?? ""),
            transport: q.transport ?? null,
            channel: q.channel ?? null,
            transports: Array.isArray(q.transports) ? q.transports : [],
            endpoints: Array.isArray(q.endpoints) ? q.endpoints : [],
            knownAddresses: Array.isArray(q.knownAddresses) ? q.knownAddresses : [],
            lastSeen: Number(q.lastSeen ?? 0) || 0,
            capabilities: q.capabilities ?? null,
            capabilitiesStale: q.capabilitiesStale === true,
            capabilitySummary: String(q.capabilitySummary ?? summarizeCapabilities(q.capabilities)),
            agents: q.agents,
            defaultAgent: q.defaultAgent ?? null,
            legacyAgentDefault: q.legacyAgentDefault === true,
          };
        }),
        self: {
          ...buildSelfCard({ wantDaemonV2: false }),
          webApps: agentWeb.listPublicWebApps(),
          agents: agentWeb.enrichAgentsWithWebUi(applyAgentAliases(currentAgents(), aliases)).map((a) => ({ ...a, healthView: agentHealthView(a) })),
        },
      };
    },
  });
  return node;
}

/** 回环判定（状态页用）：只认 127.0.0.1 / ::1 / ::ffff:127.0.0.1。 */
function isLoopback(addr) {
  const a = String(addr ?? "").toLowerCase();
  const v4 = a.startsWith("::ffff:") ? a.slice(7) : a;
  return v4 === "::1" || /^127\./.test(v4);
}

const send = (res, code, body) => {
  const text = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
};

/**
 * 回执路由：taskId → 这条任务该回给谁。
 *   { kind: "outbound", replyTo: {host,port}, originAgent } —— 我派出去的：收到回执 → 交回 originAgent；
 *   { kind: "inbound",  replyTo: {host,port}, originAgent } —— 对端派给我的：本机 agent 回执 → 转回对端；
 *   { kind: "local",    originAgent }                       —— 本机互发：回执 → 入 originAgent 队列。
 * 1 小时过期，最多 500 条（超出丢最旧）。
 */
// 状态页用的最近任务缓冲（轻量 JSONL 持久化，重启 DSH 不丢最近历史）。
const taskLogFile = join(meshDir, "daemon-tasks.jsonl");
const inboundLog = [];
const outboundLog = [];
const startedAt = Date.now();
let lastActivity = Date.now();
let taskLogLines = 0;

function loadTaskLogs() {
  try {
    if (!existsSync(taskLogFile)) return;
    const lines = readFileSync(taskLogFile, "utf8").split(/\r?\n/).filter(Boolean);
    taskLogLines = lines.length;
    for (const line of lines.slice(-400)) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || !row.rec) continue;
      const arr = row.dir === "in" ? inboundLog : row.dir === "out" ? outboundLog : null;
      if (!arr) continue;
      arr.push(row.rec);
      if (arr.length > 200) arr.shift();
    }
  } catch { /* 坏文件不影响启动 */ }
}
loadTaskLogs();

function compactTaskLogs() {
  try {
    mkdirSync(meshDir, { recursive: true });
    const rows = [
      ...inboundLog.slice(-200).map((rec) => JSON.stringify({ dir: "in", rec })),
      ...outboundLog.slice(-200).map((rec) => JSON.stringify({ dir: "out", rec })),
    ];
    const tmp = `${taskLogFile}.${process.pid}.tmp`;
    writeFileSync(tmp, rows.length ? rows.join("\n") + "\n" : "", { mode: 0o600 });
    renameSync(tmp, taskLogFile);
    taskLogLines = rows.length;
  } catch { /* 忽略 */ }
}

const pushLog = (arr, rec) => {
  arr.push(rec);
  if (arr.length > 200) arr.shift();
  const dir = arr === inboundLog ? "in" : arr === outboundLog ? "out" : "";
  if (!dir) return;
  try {
    mkdirSync(meshDir, { recursive: true });
    appendFileSync(taskLogFile, JSON.stringify({ dir, rec }) + "\n", { mode: 0o600 });
    taskLogLines += 1;
    if (taskLogLines > 600) compactTaskLogs();
  } catch { /* 忽略 */ }
};

const routes = new Map();
const routesFile = join(meshDir, "routes.json");
const ROUTE_TTL_MS = 60 * 60_000;
const ROUTE_MAX = 500;
function sanitizeRouteForDisk(rec) {
  if (!rec || typeof rec !== "object") return null;
  const out = {
    kind: String(rec.kind ?? ""),
    at: Number(rec.at) || Date.now(),
  };
  if (rec.replyTo && typeof rec.replyTo === "object") {
    out.replyTo = { host: String(rec.replyTo.host ?? ""), port: Number(rec.replyTo.port) || 0 };
  }
  if (rec.originAgent) out.originAgent = String(rec.originAgent);
  if (rec.originSession) out.originSession = String(rec.originSession);
  if (rec.peerMachine) out.peerMachine = String(rec.peerMachine);
  if (rec.peerId) out.peerId = String(rec.peerId);
  if (rec.thread !== undefined) out.thread = String(rec.thread ?? "");
  if (rec.host) out.host = String(rec.host);
  if (rec.port) out.port = Number(rec.port) || 0;
  if (rec.peerRecord && typeof rec.peerRecord === "object") {
    out.peerRecord = {
      id: String(rec.peerRecord.id ?? ""),
      machine: String(rec.peerRecord.machine ?? ""),
      version: String(rec.peerRecord.version ?? ""),
      ...(Array.isArray(rec.peerRecord.agents) ? { agents: rec.peerRecord.agents } : {}),
    };
  }
  return out;
}
function loadRoutesFromDisk() {
  try {
    if (!existsSync(routesFile)) return;
    const raw = JSON.parse(readFileSync(routesFile, "utf8"));
    const entries = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.entries(raw) : [];
    const now = Date.now();
    let loaded = 0;
    for (const [k, rec] of entries) {
      if (!k || !rec || typeof rec !== "object") continue;
      if (now - (Number(rec.at) || 0) > ROUTE_TTL_MS) continue;
      routes.set(String(k), rec);
      loaded += 1;
    }
    if (loaded > 0) log(`已从磁盘恢复 ${loaded} 条在途回执路由`);
  } catch { /* 坏文件忽略，不阻断启动 */ }
}
function saveRoutesToDisk() {
  try {
    mkdirSync(meshDir, { recursive: true });
    const now = Date.now();
    const obj = {};
    for (const [k, rec] of [...routes.entries()]) {
      if (!rec || now - (Number(rec.at) || 0) > ROUTE_TTL_MS) {
        routes.delete(k);
        continue;
      }
      const clean = sanitizeRouteForDisk(rec);
      if (clean) obj[k] = clean;
    }
    const tmp = `${routesFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, routesFile);
  } catch { /* 落盘失败不阻断内存路由 */ }
}
loadRoutesFromDisk();

function noteRoute(id, rec) {
  routes.set(String(id), { ...rec, at: Date.now() });
  if (routes.size > ROUTE_MAX) {
    const oldest = [...routes.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, routes.size - ROUTE_MAX);
    for (const [k] of oldest) routes.delete(k);
  }
  saveRoutesToDisk();
}
function takeRoute(id) {
  const k = String(id);
  const rec = routes.get(k);
  if (!rec) return null;
  routes.delete(k);
  saveRoutesToDisk();
  if (Date.now() - rec.at > ROUTE_TTL_MS) return null;
  return rec;
}

/** 兼容老对端（0.5.25/0.5.27）无 answers 的回执：按 thread + 来源机器 FIFO 认领最早一条未消费的 outbound 路由（无 thread 时限 2 分钟内）。 */
function takeLegacyOutboundRoute({ thread, fromMachine, fromNodeId }) {
  const t = String(thread ?? "").trim();
  const m = String(fromMachine ?? "").trim().toLowerCase();
  const nid = String(fromNodeId ?? "").trim();
  if (!t && !m && !nid) return null;
  const now = Date.now();
  // 0.5.25 老对端无 thread 时会把我们的原 taskId 填进回执的 thread 字段：精确命中！
  if (t && routes.has(t)) {
    const direct = routes.get(t);
    if (direct && direct.kind === "outbound" && now - direct.at <= ROUTE_TTL_MS) {
      routes.delete(t);
      saveRoutesToDisk();
      return { taskId: t, rec: direct };
    }
  }
  const maxAgeMs = t ? ROUTE_TTL_MS : 120_000;
  let pruned = false;
  for (const [taskId, rec] of routes.entries()) {
    if (now - rec.at > ROUTE_TTL_MS) {
      routes.delete(taskId);
      pruned = true;
      continue;
    }
    if (rec.kind !== "outbound") continue;
    if (now - rec.at > maxAgeMs) continue;
    if (String(rec.thread ?? "").trim() !== t) continue;
    const peerId = String(rec.peerId ?? "").trim();
    const peerMachine = String(rec.peerMachine ?? "").trim().toLowerCase();
    let matched = false;
    if (nid && peerId) matched = peerId === nid;
    else if (m && peerMachine) matched = peerMachine === m;
    else if (t && !peerId && !peerMachine) matched = true;
    if (!matched) continue;
    routes.delete(taskId);
    saveRoutesToDisk();
    return { taskId, rec };
  }
  if (pruned) saveRoutesToDisk();
  return null;
}

/** 把一条回执 POST 回发起方（对端）。 */
async function sendReplyToPeer(origin, payload) {
  const replyTo = origin.replyTo || { host: origin.host, port: origin.port };
  if (!replyTo?.host || !replyTo?.port) return { ok: false, error: "不知道回执该发去哪（缺 replyTo）" };
  const thread = String(payload?.thread ?? origin?.thread ?? "").trim();
  const peerRec =
    origin?.peerRecord ||
    discovery.peers().find((p) => (origin?.peerId && p.id === origin.peerId) || (origin?.peerMachine && p.machine === origin.peerMachine)) ||
    null;
  const rawReply = {
    ...payload,
    peer: "local",
    from: `${discovery.selfRecord().machine}/${process.env.USER || "user"}`,
    fromMachine: discovery.selfRecord().machine,
    fromNodeId: nodeId,
    ...(thread ? { thread } : {}),
  };
  const bodyPayload = peerRec ? outboundForPeer(peerRec, rawReply).input : rawReply;
  try {
    const r = await meshFetch(`http://${replyTo.host}:${replyTo.port}/mesh/v1/task`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret ? { "x-dsh-mesh-token": secret } : {}) },
      body: JSON.stringify(bodyPayload),
      timeoutMs: 8000,
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: body?.error || `回执转发失败：HTTP ${r.status}` };
    return { ok: true, id: body?.id ?? payload.id };
  } catch (err) {
    return { ok: false, error: `回执转发连不上 ${replyTo.host}:${replyTo.port}：${err?.message ?? err}` };
  }
}

/** 远端派发：把任务 POST 给对端的 /mesh/v1/task（带配对码）。 */
async function dispatchToPeer(peerName, task) {
  const all = discovery.peers();
  const target = all.find((p) => p.machine === peerName || p.id === peerName);
  if (!target) return { ok: false, error: `没有发现机器 ${peerName}（当前发现：${all.map((p) => p.machine).join(",") || "无"}）` };
  const eps = orderedEndpoints(target);
  if (!target.online && eps.length === 0) {
    return { ok: false, error: `${peerName} 当前离线，且没有已知地址` };
  }
  // 心跳过期但端点已知：照常尝试（组播被挡时这是常态）；取最近可用端点。
  const ep = target.host && Number(target.port) > 0 ? { host: target.host, port: Number(target.port) } : (eps[0] ?? {});
  target.host = target.host || ep.host || "";
  target.port = target.port || ep.port || 0;
  const id = String(task?.id || nextTaskId());
  const payload = {
    ...task,
    id,
    // 对端收到 /mesh/v1/task 就是"这条是给我的"：peer 写 local，
    // 否则对端会把它当成"转发给 b"再转一次（实测回环成了自己）。
    peer: "local",
    targetMachine: target.machine,
    from: `${discovery.selfRecord().machine}/${process.env.USER || "user"}`,
    fromMachine: discovery.selfRecord().machine,
    fromNodeId: nodeId,
    // 回执要能找回来：谁派的、回执发到哪。
    fromAgent: String(task?.fromAgent ?? "").trim(),
    fromSessionId: String(task?.fromSessionId ?? "").trim(),
    replyTo: { host: preferredAddress(), port: httpPort },
    task: String(task?.task ?? ""),
  };
  // 按对端能力裁剪：老对端（手机端 0.5.27 等）不认 agent/session 字段。
  const sendPayload = outboundForPeer(target, payload).input;
  try {
    const r = await meshFetch(`http://${target.host}:${target.port}/mesh/v1/task`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret ? { "x-dsh-mesh-token": secret } : {}) },
      body: JSON.stringify(sendPayload),
      timeoutMs: 8000,
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, id, error: body?.error || `对端 HTTP ${r.status}` };
    pushLog(outboundLog, {
      id: body?.id ?? id,
      toMachine: String(target.machine ?? ""),
      toAgent: String(task?.toAgent ?? ""),
      fromAgent: String(task?.fromAgent ?? ""),
      thread: String(task?.thread ?? ""),
      fromSessionId: String(task?.fromSessionId ?? ""),
      toSessionId: String(task?.toSessionId ?? ""),
      status: String(r.status || 200),
      answers: String(task?.answers ?? ""),
      receivedAt: new Date().toISOString(),
      task: String(task?.task ?? ""),
    });
    noteRoute(body?.id ?? id, {
      kind: "outbound",
      replyTo: { host: target.host, port: target.port },
      originAgent: String(task?.fromAgent ?? "").trim(),
      originSession: String(task?.fromSessionId ?? "").trim(),
      peerMachine: String(target.machine ?? ""),
      peerId: String(target.id ?? ""),
      peerRecord: target,
      thread: String(task?.thread ?? ""),
    });
    return { ok: true, id: body?.id ?? id, delivery: body?.delivery ?? "" };
  } catch (err) {
    return { ok: false, id, error: `连不上 ${target.machine}：${err?.message ?? err}` };
  }
}

// 发现表变化 → 通过长连接实时通知桥（DSH 侧 remote-discovery 立刻 refresh）。
let peersBroadcastTimer = null;
discovery.on?.("change", () => {
  if (peersBroadcastTimer) return;
  peersBroadcastTimer = setTimeout(() => {
    peersBroadcastTimer = null;
    try { node?.broadcast?.({ type: "peers-changed" }); } catch { /* 桥不在也没关系 */ }
  }, 150);
  peersBroadcastTimer.unref?.();
});

// 陈旧 agent 清理：超过 60s 没心跳的（关掉的会话、旧身份）从注册表里删除，
// 面板/工具不再残留一堆「离线」的 cli 旧条目。
const agentPruneTimer = setInterval(() => {
  try { pruneAgentCache(new Date().toISOString(), 60000); } catch { /* ignore */ }
}, 10000);
agentPruneTimer.unref?.();

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const origin = tailnetOrigin(req);
  const loopbackReq = isLoopback(req.socket?.remoteAddress) && origin.transport !== "tsnet" && !req.headers["x-forwarded-for"];
  const loopbackOnlyRoutes = new Set([
    "/mesh/v1/ui",
    "/mesh/v1/ui/data",
    "/mesh/v1/ui/web-open",
    "/mesh/v1/ui/web-close",
    "/mesh/v1/agent-alias",
    "/mesh/v1/scan-ranges",
    "/mesh/v1/tailnet",
    "/mesh/v1/tailnet/config",
    "/mesh/v1/tailnet/start",
    "/mesh/v1/tailnet/stop",
    "/mesh/v1/tailnet/relogin",
  ]);
  const liveState = loadState();
  const liveRequirePairing = requirePairingArg || liveState.requirePairing === true;
  const sw = resolveMeshSwitch(liveState);
  const closedReason = !loopbackReq && (origin.transport === "tsnet" ? sw.internet : sw.lan)
    ? (origin.transport === "tsnet" ? "互联网 mesh 已关闭" : "局域网 mesh 已关闭")
    : "";
  const tokenOk = safeEqual(req.headers["x-dsh-mesh-token"], secret);
  const checkWebAccess = (agentId = "dsh:default") => {
    if (closedReason) return { code: 503, error: `本机已关闭${closedReason}（Mesh 面板可重新打开）` };
    if (liveRequirePairing && !tokenOk) {
      return { code: 403, error: "需要配对码：两台机器的配对码不一致（x-dsh-mesh-token 不匹配）" };
    }
    if (!loopbackReq && !liveRequirePairing && !tokenOk) {
      const peerMachine = String(req.headers["x-dsh-mesh-machine"] ?? "").trim();
      const policy = resolveApprovalPolicy({ state: liveState });
      const approved = normalizeApproved(liveState.approvedPeers);
      if (needsApprovalFor({ policy, agentId, peer: { machine: peerMachine, address: origin.address || "" }, approved, pairingRequired: false })) {
        return { code: 403, pendingApproval: true, error: `需要在本机 Mesh 面板批准该设备访问「${agentId}」` };
      }
    }
    return null;
  };
  // 对端 / 本机 Agent WebUI 隧道（含 DSH WebUI 与 Antigravity LAN Mobile）：
  // 方案 B：访问策略与 Mesh Agent 保持一致（requirePairing + approval），并通过 12h 签名票据鉴权。
  if (url.pathname === PEER_WEB_PREFIX || url.pathname.startsWith(`${PEER_WEB_PREFIX}/`)) {
    const parsedTunnel = parseAgentWebTunnelUrl(req.url ?? "/");
    const denied = checkWebAccess(parsedTunnel?.agentId || "dsh:default");
    if (denied) return send(res, denied.code, { ok: false, error: denied.error, ...(denied.pendingApproval ? { pendingApproval: true } : {}) });
    const ticket = String(req.headers[PEER_WEB_TICKET_HEADER] ?? url.searchParams.get("t") ?? "");
    if (!verifyPeerWebTicket(secret, ticket)) {
      return send(res, 403, { ok: false, error: "隧道票据无效或已过期，请在对端重新打开面板" });
    }
    await agentWeb.handleTunnelHttp(req, res);
    return;
  }
  // 鉴权与现役节点对齐（lib/route-policy.js）：
  //   · health / hello —— 公开；
  //   · 本机回环只读/管理页路由 —— 仅限 127.0.0.1 / ::1；
  //   · peers —— **永远**要配对码（读了就有害）；
  //   · web-url / task —— 配对关闭时按 approval 策略开放，配对开启时校验配对码。
  const alwaysToken = new Set(["/mesh/v1/peers"]);
  if (alwaysToken.has(url.pathname) && !tokenOk) {
    return send(res, 403, { ok: false, error: "需要配对码（x-dsh-mesh-token 不匹配）" });
  }
  if (
    !["/mesh/v1/health", "/mesh/v1/hello", "/mesh/v1/web-url"].includes(url.pathname) &&
    !(loopbackReq && loopbackOnlyRoutes.has(url.pathname)) &&
    !alwaysToken.has(url.pathname) &&
    liveRequirePairing &&
    !tokenOk
  ) {
    return send(res, 403, { ok: false, error: "需要配对码（x-dsh-mesh-token 不匹配）" });
  }
  if (url.pathname === "/mesh/v1/web-url" && req.method === "GET") {
    const wantedAgent = String(url.searchParams.get("agent") ?? "").trim();
    const denied = checkWebAccess(wantedAgent || "dsh:default");
    if (denied) return send(res, denied.code, { ok: false, error: denied.error, ...(denied.pendingApproval ? { pendingApproval: true } : {}) });
    const fallbackAny = url.searchParams.get("fallback") === "1";
    const out = await agentWeb.describeWebUrl({ agentId: wantedAgent, fallbackAny });
    return send(res, 200, out);
  }
  if (url.pathname === "/mesh/v1/ui/web-close" && req.method === "POST") {
    if (!loopbackReq) return send(res, 403, { ok: false, error: "只允许本机访问" });
    let raw = "";
    for await (const c of req) raw += c;
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
    const peerName = String(body?.peer ?? "local").trim() || "local";
    const wantedAgent = String(body?.agent ?? body?.agentId ?? "").trim();
    if (peerName === "local" || peerName === "本机" || peerName === discovery.selfRecord().machine) {
      return send(res, 200, agentWeb.closeViewer({ peer: "local", agentId: wantedAgent }));
    }
    const target = discovery.peers().find((p) => p.machine === peerName || p.id === peerName);
    const out = agentWeb.closeViewer({ peer: target?.id || peerName, agentId: wantedAgent });
    if (!out.closed && target?.machine && target.machine !== (target.id || peerName)) {
      return send(res, 200, agentWeb.closeViewer({ peer: target.machine, agentId: wantedAgent }));
    }
    return send(res, 200, out);
  }
  if (url.pathname === "/mesh/v1/ui/web-open" && req.method === "POST") {
    if (!loopbackReq) return send(res, 403, { ok: false, error: "只允许本机访问" });
    let raw = "";
    for await (const c of req) raw += c;
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
    const peerName = String(body?.peer ?? "local").trim() || "local";
    const wantedAgent = String(body?.agent ?? body?.agentId ?? "").trim();
    const selfMachine = discovery.selfRecord().machine;
    if (peerName === "local" || peerName === "本机" || peerName === selfMachine) {
      const out = await agentWeb.openViewer({ peer: "local", agentId: wantedAgent });
      return send(res, 200, out);
    }
    const all = discovery.peers();
    const target = all.find((p) => p.machine === peerName || p.id === peerName);
    if (!target) {
      return send(res, 404, { ok: false, error: `没有发现机器「${peerName}」` });
    }
    const eps = orderedEndpoints(target);
    const ep = target.host && Number(target.port) > 0 ? { host: target.host, port: Number(target.port) } : (eps[0] ?? {});
    const peerRecord = { ...target, host: ep.host || target.host || "", port: Number(ep.port || target.port || 0) };
    const out = await agentWeb.openViewer({ peer: peerName, peerRecord, agentId: wantedAgent });
    return send(res, 200, out);
  }
  if (url.pathname === "/mesh/v1/hello") {
    return send(res, 200, {
      ok: true,
      ...buildSelfCard({ wantDaemonV2: false }),
      requirePairingPinned: false,
      peerPaired: !requirePairing || tokenOk,
    });
  }
  if (url.pathname === "/mesh/v1/health") {
    const wantV2 =
      url.searchParams.get("v") === "2" ||
      String(req.headers.accept ?? "").includes("vnd.dsh-mesh.v2");
    return send(res, 200, {
      ok: true,
      ...buildSelfCard({ wantDaemonV2: wantV2 }),
    });
  }
  if (url.pathname === "/mesh/v1/ui") {
    // 状态页：与 DSH 插件同一份 html；数据由 daemon 自己组装。
    if (!loopbackReq) return send(res, 403, { ok: false, error: "只允许本机访问" });
    const html = uiHtml();
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html) });
    return res.end(html);
  }
  if (url.pathname === "/mesh/v1/ui/data") {
    if (!loopbackReq) return send(res, 403, { ok: false, error: "只允许本机访问" });
    // 允许本机桌面壳（OpenCode/WebView）跨域读取只读状态；仍严格限定 loopback 来源。
    const origin = String(req.headers.origin ?? "");
    if (!origin || /^(https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?|null|opencode:\/\/|tauri:\/\/|app:\/\/)/i.test(origin)) {
      res.setHeader("access-control-allow-origin", origin && origin !== "null" ? origin : "*");
      res.setHeader("vary", "origin");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "content-type" });
      return res.end();
    }
    // 桥接进度由插件写进 bridge-state.json；daemon 服务状态页时照样透出去。
    const bridgeState = (() => {
      try {
        return JSON.parse(readFileSync(join(dirname(socketPath), "bridge-state.json"), "utf8"));
      } catch {
        return null;
      }
    })();
    return send(res, 200, {
      ...buildUiData({
        bridge: { mode: true, servedBy: "daemon", socket: socketPath, state: bridgeState },
        self: {
          ...buildSelfCard({ wantDaemonV2: false }),
          instanceId: legacyId || nodeId,
          version,
          capabilityProbePath: augmentedPath(),
          webApps: agentWeb.listPublicWebApps(),
        },
        agents: agentWeb.enrichAgentsWithWebUi(applyAgentAliases(currentAgents(), loadAgentAliases())).map((a) => ({ ...a, healthView: agentHealthView(a) })),
        peers: discovery.peers().map((p) => withDefaultAgent({ ...p, agents: Array.isArray(p.agents) ? p.agents : [] })),
        inbound: inboundLog,
        outbound: outboundLog,
        pending: node.pendingSnapshot ? node.pendingSnapshot() : {},
        daemons: [{ identity: "daemon-node", pid: process.pid, sessions: 1, requests: 0, lastActivity, startedAt, socket: socketPath, reachable: true }],
      }),
      scanRanges: savedScanRanges(),
      tailnet: daemonTailnet.getStatus(),
    });
  }
  // ── Tailscale（tsnet）本机统一管理接口（供 DSH / AGY / OpenCode / Cursor / CLI / MCP 共用）──
  if (url.pathname === "/mesh/v1/tailnet" || url.pathname.startsWith("/mesh/v1/tailnet/")) {
    if (!loopbackReq) return send(res, 403, { ok: false, error: "只允许本机访问" });
    const originHdr = String(req.headers.origin ?? "");
    if (!originHdr || /^(https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?|null|opencode:\/\/|tauri:\/\/|app:\/\/)/i.test(originHdr)) {
      res.setHeader("access-control-allow-origin", originHdr && originHdr !== "null" ? originHdr : "*");
      res.setHeader("vary", "origin");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type, x-dsh-mesh-token" });
      return res.end();
    }
    if (url.pathname === "/mesh/v1/tailnet" && req.method === "GET") {
      return send(res, 200, daemonTailnet.getStatus());
    }
    if (req.method === "POST") {
      let raw = "";
      for await (const c of req) raw += c;
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { return send(res, 400, { ok: false, error: "body 不是 JSON" }); }
      if (url.pathname === "/mesh/v1/tailnet/config") {
        const out = await daemonTailnet.saveConfig(body);
        return send(res, out.ok ? 200 : (out.status || 400), out);
      }
      if (url.pathname === "/mesh/v1/tailnet/start") {
        const out = await daemonTailnet.start(body);
        if (out.ok) void syncTsnetSidecars();
        return send(res, out.ok ? 200 : (out.status || 500), out);
      }
      if (url.pathname === "/mesh/v1/tailnet/stop") {
        const out = await daemonTailnet.stop(body);
        return send(res, out.ok ? 200 : (out.status || 500), out);
      }
      if (url.pathname === "/mesh/v1/tailnet/relogin") {
        const out = await daemonTailnet.relogin(body);
        if (out.ok) void syncTsnetSidecars();
        return send(res, out.ok ? 200 : (out.status || 500), out);
      }
    }
    return send(res, 404, { ok: false, error: `未知 tailnet 接口：${url.pathname}` });
  }
  if (url.pathname === "/mesh/v1/agent-alias") {
    if (!loopbackReq) return send(res, 403, { ok: false, error: "只允许本机访问" });
    const originHdr = String(req.headers.origin ?? "");
    if (!originHdr || /^(https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?|null|opencode:\/\/|tauri:\/\/|app:\/\/)/i.test(originHdr)) {
      res.setHeader("access-control-allow-origin", originHdr && originHdr !== "null" ? originHdr : "*");
      res.setHeader("vary", "origin");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type" });
      return res.end();
    }
    if (req.method === "GET") {
      return send(res, 200, { ok: true, aliases: loadAgentAliases() });
    }
    if (req.method === "POST") {
      let raw = "";
      for await (const c of req) raw += c;
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
      const agentId = String(body?.agentId ?? "").trim();
      if (!agentId) return send(res, 400, { ok: false, error: "缺少 agentId" });
      const cur = loadAgentAliases();
      const norm = normalizeAgentAlias({ label: body?.label ?? "", roles: body?.roles ?? [], note: body?.note ?? "" });
      if (norm?.label) {
        const conflict = findAliasConflict(currentAgents(), cur, { agentId, label: norm.label });
        if (conflict) {
          return send(res, 409, {
            ok: false,
            error: `显示名「${norm.label}」已被 ${conflict.conflictAgentId} 使用，请换一个名字`,
            conflict,
          });
        }
      }
      if (norm) cur[agentId] = norm;
      else delete cur[agentId];
      const aliases = saveAgentAliases(cur);
      return send(res, 200, { ok: true, agentId, alias: aliases[agentId] ?? null, aliases });
    }
  }
  if (url.pathname === "/mesh/v1/peers") {
    return send(res, 200, { ok: true, peers: discovery.peers().map((p) => withDefaultAgent({ ...p, agents: Array.isArray(p.agents) ? p.agents : [] })) });
  }
  if (url.pathname === "/mesh/v1/tasks" && req.method === "GET") {
    return send(res, 200, { ok: true, tasks: inboundLog, outbound: outboundLog });
  }
  // 持久化自定义扫描网段（读取 / 写入 / 清空）。
  if (url.pathname === "/mesh/v1/scan-ranges") {
    if (req.method === "GET") {
      return send(res, 200, { ok: true, ranges: savedScanRanges() });
    }
    if (req.method === "POST") {
      let raw = "";
      for await (const c of req) raw += c;
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
      if (body?.action === "get") {
        return send(res, 200, { ok: true, ranges: savedScanRanges() });
      }
      const input = body?.ranges !== undefined ? body.ranges : (body?.range ?? "");
      const parsed = parseScanRanges(input);
      if (parsed.invalid.length) {
        return send(res, 400, { ok: false, error: `无效网段（仅支持 /16~/32 CIDR）：${parsed.invalid.join(", ")}` });
      }
      saveScanRanges(parsed.valid);
      log(`已更新持久化扫描网段：${parsed.valid.join(", ") || "(清空，恢复自动扫描)"}`);
      return send(res, 200, { ok: true, ranges: parsed.valid });
    }
  }
  // 手动探测网段（支持逗号分隔多个 CIDR；合法非空输入自动持久化，后台 30s 续扫）。
  if (url.pathname === "/mesh/v1/scan" && req.method === "POST") {
    let raw = "";
    for await (const c of req) raw += c;
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
    const rawInput = body?.ranges !== undefined ? body.ranges : (body?.range ?? "");
    const hasInput = Array.isArray(rawInput) ? rawInput.length > 0 : String(rawInput).trim().length > 0;
    const parsed = parseScanRanges(rawInput);
    if (hasInput && parsed.invalid.length) {
      return send(res, 400, { ok: false, error: `无效网段（仅支持 /16~/32 CIDR）：${parsed.invalid.join(", ")}` });
    }
    if (hasInput && parsed.valid.length && body?.persist !== false) {
      saveScanRanges(parsed.valid);
    }
    const targetRanges = parsed.valid.length ? parsed.valid : savedScanRanges();
    try {
      const addresses = candidateAddresses(targetRanges, 1024, { includeLocal: !parsed.valid.length });
      const found = await scanForPeers({ ports: [...new Set([45917, httpPort].filter((p) => Number.isInteger(p) && p > 0))], addresses, timeoutMs: 800 });
      let added = 0;
      for (const rec of found) if (discovery.note(rec, rec.sourceAddress)) added += 1;
      log(`手动扫描（${targetRanges.join(", ") || "自动网段"}）：${addresses.length} 个地址，命中 ${found.length} 台（新登记 ${added}）`);
      return send(res, 200, {
        ok: true,
        range: targetRanges.join(", "),
        ranges: targetRanges,
        scanned: addresses.length,
        found: found.length,
        added,
        peers: discovery.peers().map((p) => withDefaultAgent({ ...p, agents: Array.isArray(p.agents) ? p.agents : [] })),
      });
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err?.message ?? err) });
    }
  }
  if (url.pathname === "/mesh/v1/peer" && req.method === "POST") {
    let raw = "";
    for await (const c of req) raw += c;
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
    const parsed = parsePeerAddress(body?.address);
    if (!parsed) return send(res, 400, { ok: false, error: "地址格式应为 ip:port，例如 192.168.1.50:45917" });
    const key = `${parsed.host}:${parsed.port}`;
    const cur = manualList();
    if (cur.includes(key)) return send(res, 200, { ok: true, duplicate: true, manualPeers: cur, peers: discovery.peers().map((p) => withDefaultAgent({ ...p, agents: Array.isArray(p.agents) ? p.agents : [] })) });
    const next = [...cur, key];
    saveManualPeers(next);
    log(`手动添加对端 ${key}`);
    await probeManualPeers([key]);
    return send(res, 200, { ok: true, manualPeers: next, peers: discovery.peers().map((p) => withDefaultAgent({ ...p, agents: Array.isArray(p.agents) ? p.agents : [] })) });
  }
  if (url.pathname === "/mesh/v1/peer/remove" && req.method === "POST") {
    let raw = "";
    for await (const c of req) raw += c;
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
    const key = String(body?.address ?? "").trim();
    if (!parsePeerAddress(key)) return send(res, 400, { ok: false, error: "地址格式应为 ip:port" });
    const next = manualList().filter((x) => x !== key);
    saveManualPeers(next);
    return send(res, 200, { ok: true, manualPeers: next });
  }
  if (url.pathname === "/mesh/v1/task" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload = {};
    try {
      payload = JSON.parse(body || "{}");
    } catch {
      return send(res, 400, { ok: false, error: "body 不是 JSON" });
    }
    const proto2 = String(req.headers["x-dsh-mesh-proto"] ?? "") === "2";
    const isForSelf = !payload.peer || payload.peer === "local" || payload.peer === discovery.selfRecord().machine;
    if (payload.answers) {
      // 这是回执：按 taskId 找回"谁在等它"，交回本机等它的 agent。
      const rec = takeRoute(payload.answers);
      log(`收到回执 answers=${payload.answers} route=${rec ? rec.kind + "/" + rec.originAgent : "无"}`);
      if (!rec) return send(res, 404, { ok: false, error: `没有任务 ${payload.answers} 的回执路由` });
      const live = pruneOffline(currentAgents(), new Date().toISOString(), 45000);
      const targetAgent = rec.originAgent || selectDefaultAgent(live, {}).agentId || "dsh:default";
      const r = await deliverLocal({ ...payload, toAgent: targetAgent });
      log(`回执投递 originAgent=${targetAgent} ok=${r.ok} ${r.error ?? ""}`);
      return send(res, r.ok ? 200 : 400, r);
    }
    const rawToAgent = String(payload.toAgent ?? "").trim();
    if (isForSelf && (String(payload.thread ?? "").trim() || !rawToAgent || rawToAgent === "dsh:default")) {
      const legacyReply = takeLegacyOutboundRoute({
        thread: payload.thread,
        fromMachine: payload.fromMachine,
        fromNodeId: payload.fromNodeId,
      });
      if (legacyReply) {
        const live = pruneOffline(currentAgents(), new Date().toISOString(), 45000);
        const targetAgent = legacyReply.rec.originAgent || selectDefaultAgent(live, {}).agentId || "dsh:default";
        const r = await deliverLocal({ ...payload, answers: legacyReply.taskId, toAgent: targetAgent });
        log(`收到无 answers 回执（兼容老版）thread=${payload.thread || "(无)"} → answers=${legacyReply.taskId} → originAgent=${targetAgent} ok=${r.ok}`);
        return send(res, r.ok ? 200 : 400, r);
      }
    }
    if (!proto2 && !String(payload.toAgent ?? "").trim()) {
      const live = pruneOffline(currentAgents(), new Date().toISOString(), 45000);
      payload.toAgent = selectDefaultAgent(live, {}).agentId || "dsh:default";
    }
    if (payload.peer && payload.peer !== "local" && payload.peer !== discovery.selfRecord().machine) {
      // 远端派发：转给对端（本节点只做转发 + 本机投递；回执路由在 Phase 3）。
      const r = await dispatchToPeer(String(payload.peer), payload);
      return send(res, r.ok ? 200 : 502, r);
    }
    try {
      const r = await deliverLocal(payload);
      if (r.ok) {
        pushLog(inboundLog, {
          id: r.id,
          from: String(payload.from ?? ""),
          fromMachine: String(payload.fromMachine ?? ""),
          fromAgent: String(payload.fromAgent ?? payload.fromAgentId ?? ""),
          toAgent: String(payload.toAgent ?? ""),
          thread: String(payload.thread ?? ""),
          fromSessionId: String(payload.fromSessionId ?? payload.originSession ?? ""),
          toSessionId: String(payload.toSessionId ?? ""),
          status: "delivered",
          answers: "",
          receivedAt: new Date().toISOString(),
          task: String(payload.task ?? ""),
        });
        const origin = tailnetOrigin(req);
        const inferredReplyTo =
          origin.transport === "tsnet" && origin.address
            ? { host: origin.address, port: Number(payload.replyTo?.port || payload.fromPort || httpPort || 45917) }
            : (payload.replyTo || { host: origin.address || req.socket.remoteAddress, port: Number(payload.fromPort) || 0 });
        const fromMachine = String(payload.fromMachine ?? "").trim();
        const fromNodeId = String(payload.fromNodeId ?? "").trim();
        const peerRecord =
          discovery.peers().find((p) => (fromNodeId && p.id === fromNodeId) || (fromMachine && p.machine === fromMachine)) ||
          null;
        noteRoute(r.id, {
          kind: "inbound",
          // 回执送回发起方：tsnet 反代进来时优先用真实 tailnet 源地址（对方自述 replyTo 常是不可达局域网 IP）。
          replyTo: inferredReplyTo,
          originAgent: String(payload.fromAgent ?? "").trim(),
          originSession: String(payload.fromSessionId ?? "").trim(),
          peerMachine: fromMachine,
          peerId: fromNodeId,
          peerRecord,
          thread: String(payload.thread ?? ""),
        });
      }
      return send(res, r.ok ? 200 : 400, r);
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err?.message ?? err) });
    }
  }
  return send(res, 404, { ok: false, error: `没有这个接口：${url.pathname}` });
});

const scanRangesFile = join(meshDir, "daemon-scan-ranges.json");
function savedScanRanges() {
  try {
    const j = JSON.parse(readFileSync(scanRangesFile, "utf8"));
    return parseScanRanges(Array.isArray(j?.ranges) ? j.ranges : []).valid;
  } catch {
    return [];
  }
}
function saveScanRanges(ranges) {
  try {
    mkdirSync(meshDir, { recursive: true });
    const tmp = `${scanRangesFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ranges, at: Date.now() }, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, scanRangesFile);
  } catch (err) {
    log(`保存 scanRanges 失败：${err?.message ?? err}`);
  }
}

// 主动扫描：组播被挡时仍能发现对端（与现役节点同一套 scan.js）。
async function scanOnce() {
  try {
    const ports = [...new Set([45917, httpPort].filter((p) => Number.isInteger(p) && p > 0))];
    const extra = savedScanRanges();
    // 优先给持久化自定义网段分配地址配额，剩余配额再补本机自动网段。
    const customAddrs = extra.length ? candidateAddresses(extra, 1024, { includeLocal: false }) : [];
    const remain = Math.max(0, 1024 - customAddrs.length);
    const localAddrs = remain > 0 ? candidateAddresses([], remain, { includeLocal: true }) : [];
    const addresses = [...new Set([...customAddrs, ...localAddrs])];
    const found = await scanForPeers({ ports, addresses, timeoutMs: 800 });
    let added = 0;
    for (const rec of found) if (discovery.note(rec, rec.sourceAddress)) added += 1;
    // 手动对端（跨网 / ssh 转发 / VPN 固定口）不会广播回来：每轮扫描顺手重探，
    // 否则它们的 TTL 一过就"离线"，派发又变成不可寻址。
    await probeManualPeers();
    await syncTsnetSidecars();
    log(`主动扫描完成（${extra.length ? `自定义 ${extra.join(", ")} + 自动` : "自动"}）：命中 ${found.length} 台（新登记 ${added}）${added ? " → " + found.map((r) => r.machine).join(", ") : ""}`);
  } catch (err) {
    log(`主动扫描失败：${err?.message ?? err}`);
  }
}
/** 手动对端：state.json 的 manualPeers ∪ --peer 参数（去重）。 */
const manualPeersFile = join(meshDir, "daemon-manual-peers.json");
function manualList() {
  const st = (() => { try { return JSON.parse(readFileSync(manualPeersFile, "utf8")) || {}; } catch { return {}; } })();
  const stateSt = loadState();
  const fromState = [...new Set([
    ...(Array.isArray(st.manualPeers) ? st.manualPeers.map(String) : []),
    ...(Array.isArray(stateSt.manualPeers) ? stateSt.manualPeers.map(String) : []),
  ])];
  const fromArgs = manualPeers.map((spec) => {
    const m = /^([^=]+)=(.+):(\d+)$/.exec(String(spec).trim());
    return m ? `${m[2]}:${m[3]}` : "";
  }).filter(Boolean);
  return [...new Set([...fromState, ...fromArgs])];
}
function saveManualPeers(list) {
  // 写 daemon 自己的文件，不碰插件也在写的 state.json（两边各自 save 会互相覆盖：
  // 实测写完立刻被插件的 saveState 冲掉）。
  try {
    writeFileSync(manualPeersFile, JSON.stringify({ manualPeers: list, at: Date.now() }, null, 2), { mode: 0o600 });
  } catch (err) {
    log(`保存 manualPeers 失败：${err?.message ?? err}`);
  }
}
async function probeManualPeers(list = manualList()) {
  let found = 0;
  await Promise.all(list.map(async (key) => {
    const t = parsePeerAddress(key);
    if (!t) return;
    try {
      const r = await meshFetch(`http://${t.host}:${t.port}/mesh/v1/health`, { timeoutMs: 2500 });
      if (!r.ok) return;
      const body = await r.json();
      if (!body || (body.app !== "dsh-mesh" && body.app !== "dsh-mesh-daemon") || !body.id) return;
      const transport = isTailnetAddress(t.host) ? "tsnet" : "lan";
      discovery.note(body, t.host, { transport, port: t.port, rttMs: 0 });
      found += 1;
    } catch { /* 单个不通不影响其它 */ }
  }));
  if (list.length) log(`手动对端：${found}/${list.length} 台在线`);
  return { probed: list.length, found };
}

function startBackgroundAndUds() {
  // 先确认 HTTP 端口归本进程所有，再 unlink/listen UDS —— 防止双开撞端口时误删活着的 socket。
  ensureRuntime();
  log(`UDS 就绪 ${socketPath}`);
  if (!flag("no-capabilities")) {
    const rawDelay = Number(arg("capabilities-delay", "300"));
    const initialDelayMs = Number.isFinite(rawDelay) && rawDelay >= 0 ? rawDelay : 300;
    startCapabilities(
      (caps) => {
        const summary = summarizeCapabilities(caps) || "（未探测到运行时）";
        log(`能力采集完成：${summary}`);
        discovery.announceNow?.();
        try { node?.broadcast?.({ type: "peers-changed" }); } catch { /* ignore */ }
      },
      { refreshMs: CAPABILITY_REFRESH_MS, initialDelayMs },
    );
  }
  if (!flag("no-agent-web")) {
    void agentWeb.refreshLocalTargets();
    setInterval(() => void agentWeb.refreshLocalTargets(), 15_000).unref?.();
  }
  void daemonTailnet.bootAutoStart().then(() => void syncTsnetSidecars());
  void syncTsnetSidecars();
  setInterval(() => void syncTsnetSidecars(), 30_000).unref?.();
  if (!flag("no-bridge-host")) {
    try {
      appPresenceHandle = startAppPresence({
        meshRoot: meshDir,
        meshHome: paths.meshHome || (paths.mode === "default" ? meshDir : ""),
        profile,
        dshHome,
        log,
        warn: log,
      });
    } catch (err) {
      log(`桥宿主保活启动失败：${err?.message ?? err}`);
    }
  }
  if (manualList().length) void probeManualPeers();
  if (flag("scan")) {
    void scanOnce();
    setInterval(() => void scanOnce(), Number(arg("scan-interval", "30000")) || 30000).unref?.();
  }
  if (flag("announce")) {
    discovery.start({ multicast: true });
    log(`发现已开启（组播）id=${nodeId}`);
  } else {
    log(`发现保持关闭（加 --announce 打开）：id=${nodeId}`);
  }
  setInterval(() => {
    try {
      // 跟随 state.json 的机器名改动（用户在 DSH 改名后无需重启 daemon-node）。
      if (!machine) {
        const curName = resolveLegacyMachine(loadState());
        if (curName && discovery.selfRecord().machine !== curName) {
          discovery.setMachine?.(curName);
          log(`机器名已同步为：${curName}`);
        }
      }
      discovery.setMeta({ agents: currentAgents().map((a) => a.agentId), version, profile });
    } catch {
      /* 名片刷新失败不影响服务 */
    }
  }, 5000).unref?.();
}

server.on("upgrade", (req, socket, head) => {
  try {
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname === PEER_WEB_PREFIX || url.pathname.startsWith(`${PEER_WEB_PREFIX}/`)) {
      const liveState = loadState();
      const liveRequirePairing = requirePairingArg || liveState.requirePairing === true;
      const tokenOk = safeEqual(req.headers["x-dsh-mesh-token"], secret);
      const ticket = String(req.headers[PEER_WEB_TICKET_HEADER] ?? url.searchParams.get("t") ?? "");
      if ((liveRequirePairing && !tokenOk) || !verifyPeerWebTicket(secret, ticket)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      void agentWeb.handleTunnelUpgrade(req, socket, head);
      return;
    }
  } catch { /* ignore */ }
  socket.destroy();
});

server.on("error", (err) => {
  log(`HTTP 监听失败：${err?.message ?? err}`);
  process.exit(1);
});
if (httpPort) {
  server.listen(httpPort, () => {
    log(`HTTP 就绪 http://127.0.0.1:${httpPort}/mesh/v1/health`);
    startBackgroundAndUds();
    // 本机客户端（CC/Codex/shim）靠 node.json 找节点；
    // 主写 meshDir（默认 ~/.mesh）；仅在默认模式且旧 DSH 目录已存在时镜像写入，绝不造脏 ~/.dsh。
    const roots = [meshDir];
    if (paths.mirrorToDsh) {
      for (const d of [join(dshHome, "mesh"), join(dshHome, "profiles", profile, "mesh")]) {
        if (existsSync(d) && !roots.includes(d)) roots.push(d);
      }
    } else if (paths.mode === "dsh-sandbox" || paths.mode === "dsh-env") {
      for (const d of [join(dshHome, "mesh"), join(dshHome, "profiles", profile, "mesh")]) {
        if (!roots.includes(d)) roots.push(d);
      }
    }
    const writeManifest = () => {
      for (const root of roots) {
        try {
          writeNodeManifest({ meshRoot: root, instanceId: legacyId || nodeId, socketPath, port: httpPort });
        } catch (err) {
          log(`写节点清单失败（${root}）：${err?.message ?? err}`);
        }
      }
    };
    writeManifest();
    const manifestTimer = setInterval(writeManifest, 15000);
    manifestTimer.unref?.();
  });
} else {
  startBackgroundAndUds();
}

let appPresenceHandle = { stop() {} };
const shutdownDaemon = async () => {
  try { appPresenceHandle.stop?.(); } catch { /* ignore */ }
  try { saveRoutesToDisk(); } catch { /* ignore */ }
  try { await daemonTailnet.stopAll(); } catch { /* ignore */ }
  process.exit(0);
};
process.on("SIGINT", () => void shutdownDaemon());
process.on("SIGTERM", () => void shutdownDaemon());
