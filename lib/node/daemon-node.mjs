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
import { readFileSync } from "node:fs";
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
const machine = arg("machine", "") || (dshHome ? "" : "");
const log = (m) => process.stderr.write(`[daemon-node] ${m}\n`);

const discovery = new MeshDiscovery({
  id: nodeId,
  port: httpPort,
  meta: { machine, version, profile },
});
discovery.setMachine?.(machine || "daemon-node");

let node = null;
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

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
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
      // Phase 2：远端派发（需要配对/回执路由），这里明确不做，而不是假装成功。
      return send(res, 501, { ok: false, error: "daemon-node Phase 1 只做本机投递；远端派发在 Phase 2" });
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

if (httpPort) {
  server.listen(httpPort, () => log(`HTTP 就绪 http://127.0.0.1:${httpPort}/mesh/v1/health`));
}
log(`UDS 就绪 ${socketPath}`);
