/**
 * 守护：daemon 挂了要能自动拉起 + 重新注册（插件升级/崩溃自愈的关键路径）。
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { startBridgeSupervisor } from "./node/bridge-supervisor.mjs";
import { claimTasks } from "./node/client.js";
import { stopDaemon, readDaemonHealth, ensureDaemon } from "./node/ensure-daemon.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const home = mkdtempSync(join(tmpdir(), "mesh-sup-"));
const sock = join(home, "sup.sock");
/** 拿一个真·空闲端口（固定段会被残留 daemon 占掉，测试就假红了）。 */
const port = await new Promise((resolve, reject) => {
  const srv = createServer();
  srv.listen(0, "127.0.0.1", () => {
    const p = srv.address().port;
    srv.close(() => resolve(p));
  });
  srv.on("error", reject);
});
let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log("  ✓ " + name);
  } catch (err) {
    failed += 1;
    console.log("  ✗ " + name + "\n      " + String(err?.message ?? err));
  }
};

const received = [];
let peersChanged = 0;
const sup = startBridgeSupervisor({
  socketPath: sock,
  port,
  meshHome: home,
  agentId: "sup:test",
  stableId: "sup-stable",
  intervalMs: 1200,
  log: () => {},
  warn: () => {},
  onTask: async (task, api) => {
    received.push(task);
    await api.ack([task.id]);
  },
  onPeersChanged: () => { peersChanged += 1; },
  scan: false, // 测试里不跑自动网段扫描（/22 一千多个地址会让推送延迟断言抖动）
});

// 假对端：/health 返回一张合法 legacy 名片，用来触发 daemon 发现表变化。
const fakePeer = createHttpServer((req, res) => {
  if (req.url?.startsWith("/mesh/v1/health")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, v: 2, proto: "dsh-mesh", app: "dsh-mesh", id: "abcdef0123456789", machine: "faketest", host: "127.0.0.1", port: fakePort, version: "0.5.27" }));
    return;
  }
  res.writeHead(404); res.end();
});
const fakePort = await new Promise((resolve) => fakePeer.listen(0, "127.0.0.1", () => resolve(fakePeer.address().port)));

try {
  await sup.ready;
  let h = await readDaemonHealth(port);
  check("启动后 daemon 在跑且桥已注册", () => {
    assert.ok(h, "daemon 没起来");
    assert.ok((h.agents || []).some((a) => a.agentId === "sup:test"), "agent 没注册");
  });
  const pid1 = h?.pid;
  check("health 带 pid（看门狗据此重启）", () => assert.ok(Number(pid1) > 0));


  // 推送延迟：daemon 收到任务后应当**主动推**到长连接（不再等 1s 轮询）。
  const t0 = Date.now();
  await fetch(`http://127.0.0.1:${port}/mesh/v1/task`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ peer: "local", toAgent: "sup:test", task: "push-延迟" }),
  });
  let got = null;
  for (let i = 0; i < 30; i += 1) {
    await sleep(100);
    got = received.find((t) => t.task === "push-延迟");
    if (got) break;
  }
  const pushMs = got ? Date.now() - t0 : -1;
  // daemon 发现表变化（手动加一个对端）→ 通过长连接推 peers-changed，桥要收到。
  peersChanged = 0;
  await fetch(`http://127.0.0.1:${port}/mesh/v1/peer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: `127.0.0.1:${fakePort}` }),
  });
  let pc = 0;
  for (let i = 0; i < 20 && pc === 0; i += 1) {
    await sleep(100);
    pc = peersChanged;
  }
  check("peers-changed 推送：daemon 发现表变化 → 桥立刻收到", () => assert.ok(pc > 0, "没收到 peers-changed"));
  await fetch(`http://127.0.0.1:${port}/mesh/v1/peer/remove`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: `127.0.0.1:${fakePort}` }),
  });
  await sleep(300);
  check("推送后 ack 已把队列清空（队列是事实来源）", async () => {
    const left = await claimTasks({ socketPath: sock, agentId: "sup:test", leaseMs: 5000 });
    assert.equal(left.length, 0, "ack 之后队列里还有 " + left.length + " 条");
  });
  check("任务经长连接主动推送（≤1s，非轮询）", () => {
    assert.ok(got, "2 秒内没收到推送");
    assert.ok(pushMs < 1000, `推送延迟 ${pushMs}ms，疑似仍在轮询`);
    console.log("      推送延迟 " + pushMs + "ms");
  });

  process.kill(pid1, "SIGKILL");
  let revived = null;
  for (let i = 0; i < 30; i += 1) {
    await sleep(500);
    const x = await readDaemonHealth(port);
    if (x && Number(x.pid) !== Number(pid1) && (x.agents || []).some((a) => a.agentId === "sup:test")) {
      revived = x;
      break;
    }
  }
  check("daemon 被杀后自动重建并重新注册（新 pid）", () => {
    assert.ok(revived, "看门狗没有拉起 daemon");
    assert.notEqual(Number(revived.pid), Number(pid1));
  });

  // 回归测试 1：首次拉起超时（bridge 保持 null）→ daemon 就绪后 tickNow() 自动补建桥。
  const home2 = mkdtempSync(join(tmpdir(), "mesh-sup-r1-"));
  const sock2 = join(home2, "sup2.sock");
  const port2 = await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on("error", reject);
  });
  let sup2 = null;
  try {
    sup2 = startBridgeSupervisor({
      socketPath: sock2,
      port: port2,
      meshHome: home2,
      agentId: "sup:late",
      stableId: "sup-late-stable",
      intervalMs: 60000,
      ensureTimeoutMs: 1, // 强制模拟冷启动超时（6000ms 内 socket 未就绪）
      log: () => {},
      warn: () => {},
      onTask: async (_task, api) => { await api.ack?.([]); },
      scan: false,
    });
    const firstOk = await sup2.ready;
    assert.equal(firstOk, false, "极短超时应让首次启动失败（bridge === null）");

    // 等待刚才被拉起的 daemon 自己就绪（模拟本次 2695 晚于 6000ms 就绪）
    let lateHealth = null;
    for (let i = 0; i < 40; i += 1) {
      lateHealth = await readDaemonHealth(port2);
      if (lateHealth) break;
      await sleep(150);
    }
    assert.ok(lateHealth, "延迟就绪的 daemon 应最终起来");
    assert.ok(!(lateHealth.agents || []).some((a) => a.agentId === "sup:late"), "补建前 daemon 上不应有 sup:late");

    await sup2.tickNow();
    let healed = null;
    for (let i = 0; i < 30; i += 1) {
      const x = await readDaemonHealth(port2);
      if (x && (x.agents || []).some((a) => a.agentId === "sup:late")) {
        healed = x;
        break;
      }
      await sleep(150);
    }
    check("首次拉起超时后 daemon 恢复，tickNow 自动补建桥并注册", () => {
      assert.ok(healed, "看门狗在 !bridge 时没有补建注册");
    });
  } finally {
    sup2?.stop();
    await stopDaemon({ socketPath: sock2, port: port2 });
    rmSync(home2, { recursive: true, force: true });
  }

  // 回归测试 2：daemon 存活但 health.agents 中不含目标 agentId → tickNow 自动重建注册。
  const home3 = mkdtempSync(join(tmpdir(), "mesh-sup-r2-"));
  const sock3 = join(home3, "sup3.sock");
  const port3 = await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on("error", reject);
  });
  let sup3 = null;
  try {
    await ensureDaemon({ socketPath: sock3, port: port3, meshHome: home3, announce: false, scan: false });
    sup3 = startBridgeSupervisor({
      socketPath: sock3,
      port: port3,
      meshHome: home3,
      agentId: "sup:lost",
      stableId: "sup-lost-stable",
      intervalMs: 60000,
      log: () => {},
      warn: () => {},
      onTask: async (_task, api) => { await api.ack?.([]); },
      scan: false,
    });
    await sup3.ready;
    // 停掉旧 daemon 后直接手动拉起一个不含 sup:lost 的新 daemon（此时 daemon 在线但刚启动，agents 为空）
    await stopDaemon({ socketPath: sock3, port: port3 });
    await ensureDaemon({ socketPath: sock3, port: port3, meshHome: home3, announce: false, scan: false });
    await sup3.tickNow();
    let reRegistered = null;
    for (let i = 0; i < 30; i += 1) {
      const x = await readDaemonHealth(port3);
      if (x && (x.agents || []).some((a) => a.agentId === "sup:lost")) {
        reRegistered = x;
        break;
      }
      await sleep(150);
    }
    check("daemon 在线但未见本 agentId 时自动重建桥注册", () => {
      assert.ok(reRegistered, "看门狗在 agent 注册丢失时没有重新注册");
    });
  } finally {
    sup3?.stop();
    await stopDaemon({ socketPath: sock3, port: port3 });
    rmSync(home3, { recursive: true, force: true });
  }
} finally {
  try { fakePeer.close(); } catch { /* ignore */ }
  sup.stop();
  await stopDaemon({ socketPath: sock, port });
  rmSync(home, { recursive: true, force: true });
}

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
