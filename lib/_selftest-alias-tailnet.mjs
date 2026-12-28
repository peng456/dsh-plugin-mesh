/**
 * 自定义别名路由 + 防重名 + daemon-node Tailscale 控制面自测。
 * 覆盖：
 *   1) findAliasConflict / resolveAgentTarget 纯函数（精确、忽略大小写、防冲突）
 *   2) createDaemonTailnet 生命周期（mock TsnetNode：多通道/单通道/清空/不泄漏 authKey/internet.off 409）
 *   3) 真实 daemon-node 进程（隔离 tmp mesh-home）：别名改名、重名 409、按自定义 label 投递任务、GET/POST /mesh/v1/tailnet
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDaemonTailnet } from "./node/daemon-tailnet.mjs";
import { findAliasConflict, resolveAgentTarget } from "./node/registry.js";
import { udsRequest } from "./node/uds-channel.js";
import { channelSignature } from "./tsnet/manager.js";

const daemonBin = fileURLToPath(new URL("./node/daemon-node.mjs", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("  ✓ " + name);
  } catch (err) {
    failed += 1;
    console.log("  ✗ " + name + "\n      " + String(err?.message ?? err));
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("  ✓ " + name);
  } catch (err) {
    failed += 1;
    console.log("  ✗ " + name + "\n      " + String(err?.message ?? err));
  }
}
function freePort() {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

// ── 1) 纯函数：别名冲突与解析 ──
console.log("别名路由 & 防重名纯函数：");
const sampleAgents = [
  { agentId: "codex:desktop", stableId: "sid-codex", kind: "codex", label: "Codex" },
  { agentId: "cursor:desktop", stableId: "sid-cursor", kind: "cursor", label: "Cursor" },
];
const sampleMap = {
  "codex:desktop": { label: "架构师" },
  "cursor:desktop": { label: "前端主力" },
};

check("resolveAgentTarget 按 agentId / stableId / label / 忽略大小写解析", () => {
  assert.equal(resolveAgentTarget(sampleAgents, sampleMap, "codex:desktop")?.agentId, "codex:desktop");
  assert.equal(resolveAgentTarget(sampleAgents, sampleMap, "sid-cursor")?.agentId, "cursor:desktop");
  assert.equal(resolveAgentTarget(sampleAgents, sampleMap, "架构师")?.agentId, "codex:desktop");
  assert.equal(resolveAgentTarget(sampleAgents, sampleMap, "前端主力")?.agentId, "cursor:desktop");
  assert.equal(resolveAgentTarget(sampleAgents, sampleMap, "CURSOR:DESKTOP"), null);
  assert.equal(resolveAgentTarget(sampleAgents, { "codex:desktop": { label: "Arch" } }, "arch")?.agentId, "codex:desktop");
  assert.equal(resolveAgentTarget(sampleAgents, sampleMap, "不存在"), null);
});

check("findAliasConflict 检出跨 agent 重复（含大小写与 agentId）并放行自身", () => {
  assert.equal(findAliasConflict(sampleAgents, sampleMap, { agentId: "codex:desktop", label: "架构师" }), null);
  const hit1 = findAliasConflict(sampleAgents, sampleMap, { agentId: "cursor:desktop", label: "架构师" });
  assert.equal(hit1?.conflictAgentId, "codex:desktop");
  const hit2 = findAliasConflict(sampleAgents, sampleMap, { agentId: "other:cli", label: "codex:desktop" });
  assert.equal(hit2?.conflictAgentId, "codex:desktop");
  assert.equal(findAliasConflict(sampleAgents, { "ghost:cli": { label: "GhostBot" } }, { agentId: "codex:desktop", label: "ghostbot" })?.conflictAgentId, "ghost:cli");
  assert.equal(findAliasConflict(sampleAgents, sampleMap, { agentId: "cursor:desktop", label: "" }), null);
});

// ── 2) createDaemonTailnet 单元测试（Mock TsnetNode）──
console.log("daemon-tailnet 生命周期：");
class FakeTsnetNode extends EventEmitter {
  constructor({ channel }) {
    super();
    this.channel = channel;
    this.channelKey = channel.id;
    this.signature = channelSignature(channel);
    this.phase = "stopped";
    this.stopped = false;
    this.relogged = 0;
    this.forwardedPort = 0;
  }
  async start() {
    this.phase = "running";
    this.emit("status", this.status());
    return { reused: false };
  }
  async registerForward(port) {
    this.forwardedPort = port;
  }
  async relogin() {
    this.relogged += 1;
    this.phase = "needs-login";
    this.emit("status", this.status());
  }
  async stop() {
    this.stopped = true;
    this.phase = "stopped";
  }
  status() {
    return {
      phase: this.phase,
      selfIpv4: this.phase === "running" ? "100.64.0.42" : "",
      authUrl: this.phase === "needs-login" ? "https://login.example.test/auth" : "",
      peers: [{ name: "peer-1" }],
      error: "",
      hint: "",
    };
  }
}

await checkAsync("saveConfig 多通道/单通道/清空且绝不泄漏 authKey", async () => {
  let state = {};
  const metaUpdates = [];
  const tn = createDaemonTailnet({
    loadState: () => state,
    saveState: (patch) => { state = { ...state, ...patch }; return state; },
    discovery: { setMeta: (m) => metaUpdates.push(m), selfRecord: () => ({ tailnetIps: [] }) },
    getHttpPort: () => 45917,
    getMachineName: () => "test-box",
    TsnetNodeClass: FakeTsnetNode,
  });

  const s1 = await tn.saveConfig({ id: "office", label: "办公室", controlUrl: "https://hs.example.com", authKey: "tskey-secret-123", enabled: true });
  assert.equal(s1.ok, true);
  assert.equal(s1.channels.length, 1);
  assert.equal(s1.channels[0].authKeySaved, true);
  assert.equal(JSON.stringify(s1).includes("tskey-secret-123"), false, "不得泄漏 authKey 明文");

  const startRes = await tn.start({ id: "office" });
  assert.equal(startRes.ok, true);
  assert.deepEqual(startRes.tailnetIps, ["100.64.0.42"]);
  assert.ok(metaUpdates.some((m) => m.tailnetIps?.includes("100.64.0.42")));

  tn.setChannelPeers("office", 3);
  assert.equal(tn.getStatus().channels[0].peersCount, 3, "setChannelPeers 应更新真实在线 peersCount");

  const dnSrc = readFileSync(daemonBin, "utf8");
  assert.equal(dnSrc.includes("bodyBase64: Buffer.from"), true, "daemon-node 必须使用 sidecar 协议字段 bodyBase64");

  const relogRes = await tn.relogin({ id: "office" });
  assert.equal(relogRes.ok, true);
  assert.equal(relogRes.channels[0].phase, "needs-login");
  assert.equal(relogRes.channels[0].authUrl, "https://login.example.test/auth");

  const stopRes = await tn.stop({ id: "office" });
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.stopped, 1);

  const cleared = await tn.saveConfig({ channels: [] });
  assert.equal(cleared.channels.length, 0);
  assert.equal(cleared.enabled, false);
});

await checkAsync("internet.off 时 start 返回 409 拒绝", async () => {
  const tn = createDaemonTailnet({
    loadState: () => ({ shutdown: { internet: true }, tsnetChannels: [{ id: "default", label: "default", enabled: true }] }),
    saveState: (p) => p,
    TsnetNodeClass: FakeTsnetNode,
  });
  const res = await tn.start({});
  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
  assert.equal(res.closed, true);
});

// ── 3) 真实 daemon-node 进程端到端 ──
console.log("daemon-node 实进程别名路由 & tailnet HTTP 控制面：");
const meshHome = mkdtempSync(join(tmpdir(), "mesh-alias-tn-"));
const sock = join(meshHome, "daemon-node.sock");
const port = await freePort();
const child = spawn(
  process.execPath,
  [daemonBin, "--mesh-home", meshHome, "--socket", sock, "--profile", "test", "--port", String(port), "--secret", "s-test", "--no-tsnet", "--capabilities-delay", "0"],
  { stdio: ["ignore", "ignore", "pipe"] },
);
let stderrBuf = "";
child.stderr.on("data", (d) => { stderrBuf += d; });

try {
  let healthy = false;
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/mesh/v1/health?v=2`);
      if (r.ok) { healthy = true; break; }
    } catch { /* retry */ }
    await sleep(100);
  }
  assert.ok(healthy, "daemon-node 启动超时\n" + stderrBuf.slice(-300));

  await checkAsync("注册两个 agent → 设别名 → 重名返回 409 → 按 label 路由任务", async () => {
    await udsRequest({ socketPath: sock, message: { type: "register", delivery: "poll", agent: { agentId: "codex:desktop", kind: "codex", stableId: "st-c" } } });
    await udsRequest({ socketPath: sock, message: { type: "register", delivery: "poll", agent: { agentId: "cursor:desktop", kind: "cursor", stableId: "st-u" } } });

    const r1 = await fetch(`http://127.0.0.1:${port}/mesh/v1/agent-alias`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId: "codex:desktop", label: "主架构师", roles: ["审查"] }),
    });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.ok, true);

    const rDup = await fetch(`http://127.0.0.1:${port}/mesh/v1/agent-alias`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId: "cursor:desktop", label: "主架构师" }),
    });
    assert.equal(rDup.status, 409, "重名必须返回 409");

    const taskRes = await fetch(`http://127.0.0.1:${port}/mesh/v1/task`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-dsh-mesh-token": "s-test" },
      body: JSON.stringify({ peer: "local", task: "按别名派发测试", toAgent: "主架构师", fromMachine: "peer-x" }),
    });
    assert.equal(taskRes.status, 200);
    const tj = await taskRes.json();
    assert.equal(tj.ok, true, JSON.stringify(tj));
    const pulled = await udsRequest({ socketPath: sock, message: { type: "poll", agentId: "codex:desktop", peek: true } });
    assert.ok(Array.isArray(pulled.tasks) && pulled.tasks.some((x) => x.task === "按别名派发测试"), "应投递到 codex:desktop 收件箱：" + JSON.stringify(pulled));
  });

  await checkAsync("GET /mesh/v1/tailnet 与 POST /mesh/v1/tailnet/config（不泄漏 authKey）", async () => {
    const g0 = await fetch(`http://127.0.0.1:${port}/mesh/v1/tailnet`);
    assert.equal(g0.status, 200);
    const j0 = await g0.json();
    assert.equal(j0.ok, true);
    assert.equal(j0.disabled, true);

    const c1 = await fetch(`http://127.0.0.1:${port}/mesh/v1/tailnet/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "corp", label: "公司网", authKey: "tskey-never-leak", enabled: true }),
    });
    assert.equal(c1.status, 200);
    const jc = await c1.json();
    assert.equal(jc.ok, true);
    assert.equal(jc.channels[0].authKeySaved, true);
    assert.equal(JSON.stringify(jc).includes("tskey-never-leak"), false);

    const s1 = await fetch(`http://127.0.0.1:${port}/mesh/v1/tailnet/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "corp" }),
    });
    assert.equal(s1.status, 409, "--no-tsnet 下 start 应返回 409");

    const xffGet = await fetch(`http://127.0.0.1:${port}/mesh/v1/tailnet`, {
      headers: { "x-forwarded-for": "100.64.0.9" },
    });
    assert.equal(xffGet.status, 403, "经 tsnet/代理转发的 /mesh/v1/tailnet 必须拒绝（403）");

    const xffAlias = await fetch(`http://127.0.0.1:${port}/mesh/v1/agent-alias`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "100.64.0.9" },
      body: JSON.stringify({ agentId: "codex:desktop", label: "spoof" }),
    });
    assert.equal(xffAlias.status, 403, "经 tsnet/代理转发的 /mesh/v1/agent-alias 必须拒绝（403）");
  });
} finally {
  child.kill("SIGTERM");
  await new Promise((r) => child.once("exit", r));
  rmSync(meshHome, { recursive: true, force: true });
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failed > 0) process.exit(1);
