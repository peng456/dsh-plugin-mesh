/**
 * daemon-node 自测（Phase 1 + Phase 2）：
 *   1) shadow 节点：注册 → 本机投递 → 拉取 → 认领 → ack；health/peers 形状
 *   2) 发现/远端：A 用手动对端把任务转给 B；配对码错误要明确失败（不假装送达）
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { udsRequest } from "./node/uds-channel.js";
import { startBridge } from "./node/bridge.mjs";

const bin = fileURLToPath(new URL("./node/daemon-node.mjs", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kids = [];
const homes = [];

function startNode(args) {
  const home = mkdtempSync(join(tmpdir(), "mesh-dn-"));
  homes.push(home);
  const sock = join(home, "dn.sock");
  const child = spawn(process.execPath, [bin, "--dsh-home", home, "--socket", sock, ...args], { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  kids.push(child);
  return { child, home, sock, err: () => err };
}

async function waitHealth(port) {
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/mesh/v1/health?v=2`);
      if (r.ok) return r.json();
    } catch {}
    await sleep(100);
  }
  return null;
}

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("  ✓ " + name);
  } catch (err) {
    failed += 1;
    console.log("  ✗ " + name);
    console.log("      " + String(err?.message ?? err));
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("  ✓ " + name);
  } catch (err) {
    failed += 1;
    console.log("  ✗ " + name);
    console.log("      " + String(err?.message ?? err));
  }
}

/** 取一个真正空闲的端口：写死区间在并行跑测试时会撞上别人的监听。 */
function freePort() {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}
const portA = await freePort();
const portB = await freePort();
const portC = await freePort();

try {
  // ── 单节点：注册 / 本机投递 / 租约 / ack ──
  const A = startNode(["--profile", "test", "--port", String(portA), "--secret", "s3", "--peer", `b=127.0.0.1:${portB}`]);
  const hA = await waitHealth(portA);
  check("health(?v=2) 起来且自报 shadow", () => {
    assert.ok(hA, "健康检查超时\n" + A.err().slice(-300));
    assert.equal(hA.ok, true);
    assert.equal(hA.shadow, true);
  });

  await checkAsync("默认 /health 是 legacy 名片（0.5.27 老客户端能认）", async () => {
    const h = await (await fetch(`http://127.0.0.1:${portA}/mesh/v1/health`)).json();
    assert.equal(h.app, "dsh-mesh", "app 必须是 dsh-mesh");
    assert.equal(h.v, 2);
    assert.equal(h.proto, "dsh-mesh");
    assert.equal(String(h.id).length, 16, "id 应为 16 位 hex（沿用旧身份）");
    assert.notEqual(h.machine, "daemon-node", "machine 不能改成 daemon-node");
  });

  await checkAsync("legacy 派发缺 agent → 默认 dsh:default（不是 400 缺字段）", async () => {
    const r = await fetch(`http://127.0.0.1:${portA}/mesh/v1/task`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ peer: "local", task: "legacy-无-agent" }),
    });
    const j = await r.json();
    assert.equal(j.ok, false);
    assert.ok(String(j.error).includes("dsh:default"), "error 应指向默认 agent，实际：" + j.error);
  });

  await udsRequest({ socketPath: A.sock, message: { type: "register", delivery: "poll", agent: { agentId: "cc:a", stableId: "cc-a", kind: "claude-code", wakeLevel: 3 } } });
  await checkAsync("agent 注册后出现在 health.agents", async () => {
    const h = await waitHealth(portA);
    assert.ok((h.agents || []).some((a) => a.agentId === "cc:a"), JSON.stringify(h.agents));
  });

  const local = await fetch(`http://127.0.0.1:${portA}/mesh/v1/task`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ peer: "local", toAgent: "cc:a", task: "hello" }),
  }).then((r) => r.json());
  check("本机投递入队（不是假装成功）", () => {
    assert.equal(local.ok, true, JSON.stringify(local));
    assert.ok(["queued", "pushed"].includes(local.delivery), local.delivery);
  });
  const peek = await udsRequest({ socketPath: A.sock, message: { type: "poll", agentId: "cc:a", peek: true } });
  check("能拉到这条任务", () => assert.equal(peek.tasks[0].task, "hello"));
  const claim = await udsRequest({ socketPath: A.sock, message: { type: "claim", agentId: "cc:a", leaseMs: 5000 } });
  await udsRequest({ socketPath: A.sock, message: { type: "ack", agentId: "cc:a", ids: [claim.tasks[0].id] } });
  const after = await udsRequest({ socketPath: A.sock, message: { type: "poll", agentId: "cc:a", peek: true } });
  check("认领 + ack 后清空", () => assert.equal(after.tasks.length, 0));

  // ── 双节点：手动对端 + 远端派发 + 配对码 ──
  const B = startNode(["--profile", "test", "--port", String(portB), "--secret", "s3", "--require-pairing"]);
  await waitHealth(portB);
  await udsRequest({ socketPath: B.sock, message: { type: "register", delivery: "poll", agent: { agentId: "cc:b", stableId: "cc-b", kind: "claude-code", wakeLevel: 3 } } });

  const remote = await fetch(`http://127.0.0.1:${portA}/mesh/v1/task`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ peer: "b", toAgent: "cc:b", fromAgent: "cc:a", task: "remote-hi" }),
  }).then((r) => r.json());
  await checkAsync("远端派发经手动对端落到 B 的队列", async () => {
    assert.equal(remote.ok, true, JSON.stringify(remote) + "\nA: " + A.err() + "\nB: " + B.err().slice(-600));
    const q = await udsRequest({ socketPath: B.sock, message: { type: "poll", agentId: "cc:b", peek: true } });
    assert.equal(q.tasks.length, 1, JSON.stringify(q.tasks));
    assert.equal(q.tasks[0].task, "remote-hi");
  });

  await checkAsync("回执：B 的 agent 回执 → 转回 A 的发起 agent", async () => {
    const q = await udsRequest({ socketPath: B.sock, message: { type: "poll", agentId: "cc:b", peek: true } });
    const id = q.tasks[0].id;
    const r = await udsRequest({
      socketPath: B.sock,
      message: { type: "task", task: { peer: "local", toAgent: "cc:b", answers: id, task: "done-from-b" } },
    });
    assert.equal(r?.result?.answered, true, JSON.stringify(r));
    const back = await udsRequest({ socketPath: A.sock, message: { type: "poll", agentId: "cc:a", peek: true } });
    assert.ok(back.tasks.length >= 1, "A 没收到回执");
    assert.equal(back.tasks[0].task, "done-from-b");
    assert.equal(back.tasks[0].answers, id);
  });

  await checkAsync("bridge：DSH 侧桥接 agent 收到任务并回执 → 发起方收到", async () => {
    const got = [];
    const bridge = await startBridge({
      socketPath: B.sock,
      agentId: "dsh:test",
      stableId: "dsh-test",
      pollMs: 60_000,
      log: (m) => got.push("LOG:" + m),
      onTask: async (task, api) => {
        got.push(task.task);
        try {
          await api.reply(task, "woke:" + task.task);
        } catch (e) {
          got.push("REPLY_ERR:" + String(e?.message ?? e));
        }
      },
    });
    try {
      const send = await fetch(`http://127.0.0.1:${portA}/mesh/v1/task`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ peer: "b", toAgent: "dsh:test", fromAgent: "cc:a", task: "wake-me" }),
      }).then((r) => r.json());
      assert.equal(send.ok, true, JSON.stringify(send));
      await bridge.once();
      assert.ok(got.includes("wake-me"), JSON.stringify(got));
      // 回执是异步送达的：轮询最多 2s，避免用固定 sleep 掩盖时序问题。
      let reply = null;
      for (let i = 0; i < 20 && !reply; i += 1) {
        const back = await udsRequest({ socketPath: A.sock, message: { type: "poll", agentId: "cc:a", peek: true } });
        reply = back.tasks.find((x) => String(x.task || "").startsWith("woke:"));
        if (!reply) await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(reply, "A 没收到桥的回执；got=" + JSON.stringify(got) + "\nA:" + A.err().slice(-400) + "\nB:" + B.err().slice(-400));
      assert.equal(reply.answers, send.id);
    } finally {
      await bridge.stop();
    }
  });

  await checkAsync("UDS 派发远端对端（mesh_run 路径）：经 onTask 转给 B 而不是误报本机缺 agent", async () => {
    const r = await udsRequest({
      socketPath: A.sock,
      message: { type: "task", task: { peer: "b", toAgent: "cc:b", fromAgent: "cc:a", task: "via-uds-remote" } },
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.result?.ok, true, JSON.stringify(r));
    const gotB = await udsRequest({ socketPath: B.sock, message: { type: "poll", agentId: "cc:b", peek: true } });
    assert.ok(gotB.tasks.some((t) => t.task === "via-uds-remote"), JSON.stringify(gotB));
  });

  await checkAsync("状态页由 daemon 提供（/ui 与 /ui/data 都 200）", async () => {
    const page = await fetch(`http://127.0.0.1:${portA}/mesh/v1/ui`);
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes("Mesh"));
    const data = await fetch(`http://127.0.0.1:${portA}/mesh/v1/ui/data`);
    assert.equal(data.status, 200);
    const j = await data.json();
    assert.ok(Array.isArray(j.agents));
    assert.ok(Array.isArray(j.scanRanges));
    assert.ok(j.self && j.self.machine);
    const aliasRes = await fetch(`http://127.0.0.1:${portA}/mesh/v1/agent-alias`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId: "cc:a", label: "CC 自定义", roles: ["后端"], note: "API 开发" }),
    }).then((r) => r.json());
    assert.equal(aliasRes.ok, true);
    assert.equal(aliasRes.alias?.label, "CC 自定义");
  });

  const noToken = await fetch(`http://127.0.0.1:${portB}/mesh/v1/task`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ peer: "local", toAgent: "cc:b", task: "x" }),
  });
  check("开了配对码：无 token 的入站任务被 403 拒绝", () => assert.equal(noToken.status, 403));

  const C = startNode(["--profile", "test", "--port", String(portC), "--secret", "WRONG", "--peer", `b=127.0.0.1:${portB}`]);
  await waitHealth(portC);
  const bad = await fetch(`http://127.0.0.1:${portC}/mesh/v1/task`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ peer: "b", toAgent: "cc:b", task: "should-fail" }),
  }).then((r) => r.json());
  check("配对码不一致：明确失败，不假装送达", () => {
    assert.equal(bad.ok, false, JSON.stringify(bad));
    assert.match(String(bad.error || ""), /403|配对码|token/i);
  });
} finally {
  for (const k of kids) k.kill();
  for (const h of homes) rmSync(h, { recursive: true, force: true });
}

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
