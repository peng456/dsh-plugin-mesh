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
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { MeshDiscovery, preferredAddress } from "../discovery.js";
import { deriveNodeId, machineFingerprint } from "../identity.js";
import { currentAgents } from "./registry.js";
import { createNode } from "./runtime.js";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(`--${name}`);
const profile = arg("profile", "desktop");
const dshHome = arg("dsh-home", process.env.DSH_HOME || join(homedir(), ".dsh"));
const meshDir = join(dshHome, "profiles", profile, "mesh");
const version = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version || "";
  } catch {
    return "";
  }
})();

const nodeId = deriveNodeId(machineFingerprint()) || `d-${Date.now().toString(36)}`;
const httpPort = Number(arg("port", "45918")) || 0;
const socketPath = arg("socket", join(meshDir, `node-${nodeId}-daemon.sock`));
const machine = arg("machine", "");
// 手动对端（可重复）：--peer name=host:port，用来在不依赖组播的环境里验证远端派发
const manualPeers = argv.reduce((acc, v, i) => {
  if (v === "--peer" && argv[i + 1]) acc.push(String(argv[i + 1]));
  return acc;
}, []);
const secretArg = String(arg("secret", "")).trim();
const requirePairingArg = flag("require-pairing");

/** 共享密钥：优先 --secret，其次读 state.json（与 DSH 节点同一份）。 */
function loadState() {
  const candidates = [join(dshHome, "mesh", "state.json"), join(meshDir, "state.json")];
  for (const f of candidates) {
    try {
      if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8")) || {};
    } catch {
      /* 坏了就当没有：宁可要求配对，也不静默放行 */
    }
  }
  return {};
}
const state = loadState();
const secret = secretArg || (typeof state.secret === "string" ? state.secret : "");
const requirePairing = requirePairingArg || state.requirePairing === true;
const safeEqual = (a, b) => {
  const ba = Buffer.from(String(a ?? ""), "utf8");
  const bb = Buffer.from(String(b ?? ""), "utf8");
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb);
};
const log = (m) => process.stderr.write(`[daemon-node] ${m}\n`);

const discovery = new MeshDiscovery({
  id: nodeId,
  port: httpPort,
  meta: { machine, version, profile },
});
discovery.setMachine?.(machine || "daemon-node");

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

/** 本机投递：解析目标 agent → 入它的队列（能推就推）。 */
async function deliverLocal(task) {
  const toAgent = String(task?.toAgent ?? "").trim();
  if (!toAgent) return { ok: false, error: "本机派发需要 agent" };
  const hit = currentAgents().find((a) => a.agentId === toAgent || a.stableId === toAgent);
  if (!hit) return { ok: false, error: `本机没有 agent「${toAgent}」` };
  const id = String(task?.id ?? `t-${Date.now().toString(36)}`);
  const delivery = node.enqueue(hit.agentId, { ...task, id, local: true, status: "delivered-local", receivedAt: new Date().toISOString() });
  return { ok: true, id, status: 200, local: true, delivery };
}

let node = null;
node = createNode({
  socketPath,
  log,
  onTask: deliverLocal,
  onReply: async () => {},
  onPeers: () => ({
    peers: discovery.peers().map((p) => ({
      nodeId: String(p.id ?? ""),
      machine: String(p.machine ?? ""),
      online: p.online === true,
      host: String(p.host ?? ""),
      port: Number(p.port) || 0,
      agents: Array.isArray(p.agents) ? p.agents : [],
    })),
    self: { ...discovery.selfRecord(), agents: currentAgents() },
  }),
});

const send = (res, code, body) => {
  const text = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
};

/** 远端派发：把任务 POST 给对端的 /mesh/v1/task（带配对码）。 */
async function dispatchToPeer(peerName, task) {
  const all = discovery.peers();
  const target = all.find((p) => p.machine === peerName || p.id === peerName);
  if (!target) return { ok: false, error: `没有发现机器 ${peerName}（当前发现：${all.map((p) => p.machine).join(",") || "无"}）` };
  if (!target.online) return { ok: false, error: `${peerName} 当前离线` };
  const id = String(task?.id ?? `t-${Date.now().toString(36)}`);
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
    fromAgent: nodeId,
    task: String(task?.task ?? ""),
  };
  try {
    const r = await fetch(`http://${target.host}:${target.port}/mesh/v1/task`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret ? { "x-dsh-mesh-token": secret } : {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, id, error: body?.error || `对端 HTTP ${r.status}` };
    return { ok: true, id: body?.id ?? id, delivery: body?.delivery ?? "" };
  } catch (err) {
    return { ok: false, id, error: `连不上 ${target.machine}：${err?.message ?? err}` };
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  // 鉴权：health/hello 公开；其余在 requirePairing 打开时必须带配对码。
  if (!["/mesh/v1/health", "/mesh/v1/hello"].includes(url.pathname) && requirePairing && !safeEqual(req.headers["x-dsh-mesh-token"], secret)) {
    return send(res, 403, { ok: false, error: "需要配对码（x-dsh-mesh-token 不匹配）" });
  }
  if (url.pathname === "/mesh/v1/hello") {
    return send(res, 200, { ok: true, id: nodeId, machine: discovery.selfRecord().machine, agents: currentAgents(), requirePairing });
  }
  if (url.pathname === "/mesh/v1/health") {
    return send(res, 200, {
      ok: true,
      app: "dsh-mesh-daemon",
      id: nodeId,
      machine: discovery.selfRecord().machine,
      host: preferredAddress(),
      port: httpPort,
      version,
      agents: currentAgents(),
      peers: discovery.peers().length,
      shadow: true,
    });
  }
  if (url.pathname === "/mesh/v1/peers") {
    return send(res, 200, { ok: true, peers: discovery.peers() });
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
    if (payload.peer && payload.peer !== "local" && payload.peer !== discovery.selfRecord().machine) {
      // 远端派发：转给对端（本节点只做转发 + 本机投递；回执路由在 Phase 3）。
      const r = await dispatchToPeer(String(payload.peer), payload);
      return send(res, r.ok ? 200 : 502, r);
    }
    try {
      const r = await deliverLocal(payload);
      return send(res, r.ok ? 200 : 400, r);
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err?.message ?? err) });
    }
  }
  return send(res, 404, { ok: false, error: `没有这个接口：${url.pathname}` });
});

if (flag("announce")) {
  discovery.start({ multicast: true });
  log(`发现已开启（组播）id=${nodeId}`);
} else {
  log(`发现保持关闭（加 --announce 打开）：id=${nodeId}`);
}
setInterval(() => {
  try {
    discovery.setMeta({ agents: currentAgents().map((a) => a.agentId), version, profile });
  } catch {
    /* 名片刷新失败不影响服务 */
  }
}, 5000).unref?.();

server.on("error", (err) => {
  log(`HTTP 监听失败：${err?.message ?? err}`);
  process.exit(1);
});
if (httpPort) {
  server.listen(httpPort, () => log(`HTTP 就绪 http://127.0.0.1:${httpPort}/mesh/v1/health`));
}
log(`UDS 就绪 ${socketPath}`);
