/**
 * daemon-node 自测（Phase 1 + Phase 2）：
 *   1) shadow 节点：注册 → 本机投递 → 拉取 → 认领 → ack；health/peers 形状
 *   2) 发现/远端：A 用手动对端把任务转给 B；配对码错误要明确失败（不假装送达）
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { udsRequest } from "./node/uds-channel.js";
import { waitForReply } from "./node/client.js";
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
  const A = startNode(["--profile", "test", "--port", String(portA), "--secret", "s3", "--capabilities-delay", "0", "--no-tsnet", "--peer", `b=127.0.0.1:${portB}`]);
  const hA = await waitHealth(portA);
  check("health(?v=2) 起来且自报 shadow", () => {
    assert.ok(hA, "健康检查超时\n" + A.err().slice(-300));
    assert.equal(hA.ok, true);
    assert.equal(hA.shadow, true);
  });

  await checkAsync("默认 /health 与 /hello 同时兼容 0.5.27 老名片与新版能力卡片", async () => {
    let h = null;
    for (let i = 0; i < 60; i += 1) {
      h = await (await fetch(`http://127.0.0.1:${portA}/mesh/v1/health`)).json();
      if (h?.capabilities) break;
      await sleep(100);
    }
    assert.equal(h.app, "dsh-mesh", "app 必须是 dsh-mesh（老版与 tsnet 严格校验）");
    assert.equal(h.v, 2);
    assert.equal(h.proto, "dsh-mesh");
    assert.equal(String(h.id).length, 16, "id 应为 16 位 hex（沿用旧身份）");
    assert.notEqual(h.machine, "daemon-node", "machine 不能改成 daemon-node");
    assert.ok(typeof h.os === "string" && h.os.length > 0, "必须携带旧版 os 字符串");
    assert.ok(h.osInfo && typeof h.osInfo === "object", "必须携带新版 osInfo 结构");
    assert.ok(Array.isArray(h.systems) && h.systems.length >= 1, "必须携带新版 systems 列表");
    assert.ok(h.capabilities && typeof h.capabilities === "object", "必须上报 capabilities");
    assert.ok(Number(h.capabilities.cpuCores) > 0, "capabilities.cpuCores > 0");
    assert.ok(Number(h.capabilities.memMb) > 0, "capabilities.memMb > 0");
    assert.ok(Number(h.capabilities.capabilitiesAt) > 0, "capabilities.capabilitiesAt 必须带采集时间戳");
    assert.ok(h.capabilities.runtimes && h.capabilities.runtimes.node, "至少探测到 node 运行时");
    assert.equal(h.capabilities.probeErrors, undefined, "本地诊断字段 probeErrors 不得外泄上名片");

    const v2 = await (await fetch(`http://127.0.0.1:${portA}/mesh/v1/health?v=2`)).json();
    assert.equal(v2.app, "dsh-mesh-daemon");
    assert.ok(v2.capabilities && v2.capabilities.runtimes?.node, "?v=2 同样携带 capabilities");

    const hello = await (
      await fetch(`http://127.0.0.1:${portA}/mesh/v1/hello`, { headers: { "x-dsh-mesh-token": "s3" } })
    ).json();
    assert.equal(hello.app, "dsh-mesh");
    assert.equal(hello.peerPaired, true);
    assert.ok(hello.capabilities && hello.capabilities.runtimes?.node, "/hello 探测同样携带 capabilities");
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

  await checkAsync("并发 8 条本机派发生成的 taskId 全部唯一（无同毫秒碰撞）", async () => {
    const resList = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        fetch(`http://127.0.0.1:${portA}/mesh/v1/task`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ peer: "local", toAgent: "cc:a", task: `burst-${i}` }),
        }).then((r) => r.json()),
      ),
    );
    const ids = resList.map((r) => r.id);
    assert.equal(resList.every((r) => r.ok && r.id), true, JSON.stringify(resList));
    assert.equal(new Set(ids).size, 8, `发现重复 taskId: ${JSON.stringify(ids)}`);
    const c = await udsRequest({ socketPath: A.sock, message: { type: "claim", agentId: "cc:a", leaseMs: 5000, limit: 20 } });
    await udsRequest({ socketPath: A.sock, message: { type: "ack", agentId: "cc:a", ids: (c.tasks || []).map((t) => t.id) } });
  });

  // ── 双节点：手动对端 + 远端派发 + 配对码 ──
  const B = startNode(["--profile", "test", "--port", String(portB), "--secret", "s3", "--no-capabilities", "--no-tsnet", "--require-pairing"]);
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

  await checkAsync("UDS peers 同时透传本机能力与旧对端 null 能力（不把未上报误判为过期或空对象）", async () => {
    const snap = await udsRequest({ socketPath: A.sock, message: { type: "peers" } });
    assert.equal(snap.ok, true);
    assert.ok(snap.self?.capabilities?.runtimes?.node, "UDS self 应携带本机能力");
    const peerB = (snap.peers || []).find((p) => p.machine === "b");
    assert.ok(peerB, "应能看到手动对端 b");
    assert.equal(peerB.capabilities, null, "未上报能力的旧对端应保持 capabilities: null");
    assert.equal(peerB.capabilitiesStale, false, "null 能力不能误标为 capabilitiesStale");
  });

  const noToken = await fetch(`http://127.0.0.1:${portB}/mesh/v1/task`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ peer: "local", toAgent: "cc:b", task: "x" }),
  });
  check("开了配对码：无 token 的入站任务被 403 拒绝", () => assert.equal(noToken.status, 403));

  const C = startNode(["--profile", "test", "--port", String(portC), "--secret", "WRONG", "--no-capabilities", "--no-tsnet", "--peer", `b=127.0.0.1:${portB}`]);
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

  // ── 老版本对端（0.5.27）全链路兼容回归 ──
  const legacyReceived = [];
  const legacyServer = createHttpServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/mesh/v1/health" || url.pathname === "/mesh/v1/hello") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, app: "dsh-mesh", id: "0123456789abcdef", machine: "legacy-box", version: "0.5.27", host: "127.0.0.1", port: legacyPort }));
      return;
    }
    if (url.pathname === "/mesh/v1/task" && req.method === "POST") {
      let raw = "";
      for await (const c of req) raw += c;
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch {}
      legacyReceived.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, id: body.id || "legacy-ack" }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "没有这个接口" }));
  });
  await new Promise((resolve) => legacyServer.listen(0, "127.0.0.1", resolve));
  const legacyPort = legacyServer.address().port;

  try {
    await checkAsync("纯插件无 dsh:default 时，老版本无 toAgent 入站自动落到默认在线 agent", async () => {
      const r = await fetch(`http://127.0.0.1:${portA}/mesh/v1/task`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ peer: "local", task: "legacy-no-toagent-fallback" }),
      });
      const j = await r.json();
      assert.equal(r.status, 200, JSON.stringify(j));
      assert.equal(j.ok, true, JSON.stringify(j));
      const claim = await udsRequest({ socketPath: A.sock, message: { type: "claim", agentId: "cc:a", leaseMs: 5000 } });
      const hit = (claim.tasks || []).find((t) => t.task === "legacy-no-toagent-fallback");
      assert.ok(hit, JSON.stringify(claim.tasks));
      await udsRequest({ socketPath: A.sock, message: { type: "ack", agentId: "cc:a", ids: [hit.id] } });
    });

    await checkAsync("/mesh/v1/peers 为老对端补齐 default dsh:default，且双向收发兼容无 answers / thread 保留 / 字段裁剪", async () => {
      const addRes = await fetch(`http://127.0.0.1:${portA}/mesh/v1/peer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: `127.0.0.1:${legacyPort}` }),
      }).then((r) => r.json());
      assert.equal(addRes.ok, true, JSON.stringify(addRes));

      const peersRes = await fetch(`http://127.0.0.1:${portA}/mesh/v1/peers`, {
        headers: { "x-dsh-mesh-token": "s3" },
      }).then((r) => r.json());
      assert.equal(peersRes.ok, true, JSON.stringify(peersRes));
      const legacyPeer = (peersRes.peers || []).find((p) => p.machine === "legacy-box");
      assert.ok(legacyPeer, JSON.stringify(peersRes.peers));
      assert.equal(legacyPeer.legacyAgentDefault, true, "老对端应补齐 default agent 标志");
      assert.ok((legacyPeer.agents || []).some((a) => a.agentId === "dsh:default"), JSON.stringify(legacyPeer.agents));

      // 去向：cc:a 派给老对端，验证 toAgent/newSession 被剥离、fromAgent 保留
      const sent = await udsRequest({
        socketPath: A.sock,
        message: {
          type: "task",
          task: {
            peer: "legacy-box",
            fromAgent: "cc:a",
            toAgent: "dsh:default",
            thread: "th-legacy-1",
            newSession: true,
            task: "hi-from-modern",
          },
        },
      });
      assert.equal(sent?.result?.ok, true, JSON.stringify(sent));
      const sentId = sent.result.id;
      const gotLegacy = legacyReceived.find((x) => x.task === "hi-from-modern");
      assert.ok(gotLegacy, JSON.stringify(legacyReceived));
      assert.equal("toAgent" in gotLegacy, false, "老对端不应收到 toAgent");
      assert.equal("newSession" in gotLegacy, false, "老对端不应收到 newSession");
      assert.equal(gotLegacy.fromAgent, "cc:a");

      // 回程：老对端不带 answers，仅带同 thread + fromMachine → 仍应路由回 cc:a 且补齐 answers
      const replyIn = await fetch(`http://127.0.0.1:${portA}/mesh/v1/task`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          peer: "local",
          fromMachine: "legacy-box",
          thread: "th-legacy-1",
          task: "reply-from-0.5.27",
        }),
      }).then((r) => r.json());
      assert.equal(replyIn.ok, true, JSON.stringify(replyIn));
      const claimReply = await udsRequest({ socketPath: A.sock, message: { type: "claim", agentId: "cc:a", leaseMs: 5000 } });
      const hitReply = (claimReply.tasks || []).find((t) => t.task === "reply-from-0.5.27");
      assert.ok(hitReply, JSON.stringify(claimReply.tasks));
      assert.equal(hitReply.answers, sentId, "无 answers 回执应按 thread 认领并回填原 taskId");
      await udsRequest({ socketPath: A.sock, message: { type: "ack", agentId: "cc:a", ids: [hitReply.id] } });

      // 反向：老对端先发起入站（无 toAgent），cc:a 回执省略 thread → 回传给老对端时必须保留原 thread 且剥离现代字段
      const askIn = await fetch(`http://127.0.0.1:${portA}/mesh/v1/task`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          peer: "local",
          fromMachine: "legacy-box",
          thread: "th-legacy-in",
          replyTo: { host: "127.0.0.1", port: legacyPort },
          task: "ask-from-0.5.27",
        }),
      }).then((r) => r.json());
      assert.equal(askIn.ok, true, JSON.stringify(askIn));
      const claimAsk = await udsRequest({ socketPath: A.sock, message: { type: "claim", agentId: "cc:a", leaseMs: 5000 } });
      const hitAsk = (claimAsk.tasks || []).find((t) => t.task === "ask-from-0.5.27");
      assert.ok(hitAsk, JSON.stringify(claimAsk.tasks));
      await udsRequest({ socketPath: A.sock, message: { type: "ack", agentId: "cc:a", ids: [hitAsk.id] } });

      const ansOut = await udsRequest({
        socketPath: A.sock,
        message: {
          type: "task",
          task: {
            peer: "local",
            toAgent: "cc:a",
            answers: hitAsk.id,
            newSession: true,
            task: "ans-to-0.5.27",
          },
        },
      });
      assert.equal(ansOut?.result?.answered, true, JSON.stringify(ansOut));
      const gotAns = legacyReceived.find((x) => x.task === "ans-to-0.5.27");
      assert.ok(gotAns, JSON.stringify(legacyReceived));
      assert.equal(gotAns.thread, "th-legacy-in", "回传老对端必须保留原 thread");
      assert.equal("toAgent" in gotAns, false, "回传老对端不应包含 toAgent");
      assert.equal("newSession" in gotAns, false, "回传老对端不应包含 newSession");

      // 无 thread 老对端回执（如 0.5.25）：不带 thread / answers 也按来源机器 FIFO 认领回原发起方
      const outNoTh = await udsRequest({
        socketPath: A.sock,
        message: {
          type: "task",
          task: { peer: "legacy-box", fromAgent: "cc-a", task: "ping-legacy-nothread", syncWait: true },
        },
      });
      assert.equal(outNoTh?.result?.ok, true, JSON.stringify(outNoTh));
      const sentNoThId = outNoTh.result.id;

      // 同时验证 waitForReply 被动 UDS 唤醒（pollMs=5000 下 <600ms 返回，且不改变 cc:a 的 poll 状态）
      const tWait0 = Date.now();
      const waitPromise = waitForReply({ socketPath: A.sock, agentId: "cc:a", taskId: sentNoThId, timeoutMs: 4000, pollMs: 5000 });
      await sleep(50);
      const midHealth = await (await fetch(`http://127.0.0.1:${portA}/mesh/v1/health?v=2`)).json();
      const ccRec = (midHealth.agents || []).find((a) => a.agentId === "cc:a");
      assert.equal(ccRec?.delivery, "poll", "passive waitForReply 不应把 poll agent 误改成 hook");

      const replyNoTh = await fetch(`http://127.0.0.1:${portA}/mesh/v1/task`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          peer: "local",
          fromMachine: "legacy-box",
          toAgent: "dsh:default",
          thread: sentNoThId,
          task: "reply-nothread-0.5.25",
        }),
      }).then((r) => r.json());
      assert.equal(replyNoTh.ok, true, JSON.stringify(replyNoTh));
      const gotFast = await waitPromise;
      const elapsed = Date.now() - tWait0;
      assert.equal(gotFast.task, "reply-nothread-0.5.25", JSON.stringify(gotFast));
      assert.equal(gotFast.answers, sentNoThId, "无 thread 老版回执也应回填原 taskId");
      assert.ok(elapsed < 600, `passive UDS 唤醒应远快于 pollMs(5000ms)，实际 ${elapsed}ms`);
    });

    await checkAsync("在途 routes.json 落盘：daemon 重启后仍能找回原发起方回执路由", async () => {
      const rHome = mkdtempSync(join(tmpdir(), "mesh-dn-routes-"));
      homes.push(rHome);
      const rSock = join(rHome, "dn.sock");
      const rPort = await freePort();
      const spawnR = () => {
        const c = spawn(
          process.execPath,
          [bin, "--mesh-home", rHome, "--socket", rSock, "--profile", "test", "--port", String(rPort), "--secret", "s3", "--no-capabilities", "--no-tsnet", "--no-bridge-host", "--peer", `legacy-box=127.0.0.1:${legacyPort}`],
          { stdio: ["ignore", "ignore", "pipe"] },
        );
        kids.push(c);
        return c;
      };
      const c1 = spawnR();
      assert.ok(await waitHealth(rPort));
      await udsRequest({ socketPath: rSock, message: { type: "register", delivery: "poll", agent: { agentId: "cc:persist", stableId: "cc-p", kind: "claude-code", wakeLevel: 3 } } });
      const sent = await udsRequest({
        socketPath: rSock,
        message: { type: "task", task: { peer: "legacy-box", fromAgent: "cc-p", thread: "th-persist", task: "long-job" } },
      });
      assert.equal(sent?.result?.ok, true, JSON.stringify(sent));
      const persistId = sent.result.id;

      // 重启 daemon-node
      c1.kill("SIGTERM");
      await new Promise((r) => c1.once("exit", r));
      const c2 = spawnR();
      assert.ok(await waitHealth(rPort));
      await udsRequest({ socketPath: rSock, message: { type: "register", delivery: "poll", agent: { agentId: "cc:persist", stableId: "cc-p", kind: "claude-code", wakeLevel: 3 } } });

      // 回执在重启后到达：必须命中磁盘恢复的路由而不是 404
      const rep = await fetch(`http://127.0.0.1:${rPort}/mesh/v1/task`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-mesh-token": "s3" },
        body: JSON.stringify({ peer: "local", fromMachine: "legacy-box", answers: persistId, task: "done-after-restart" }),
      });
      assert.equal(rep.status, 200, "重启后回执不应 404");
      const polled = await udsRequest({ socketPath: rSock, message: { type: "poll", agentId: "cc:persist", peek: true } });
      assert.ok((polled.tasks || []).some((t) => t.task === "done-after-restart" && t.answers === persistId), JSON.stringify(polled.tasks));
      c2.kill("SIGTERM");
    });
  } finally {
    legacyServer.close();
  }
} finally {
  for (const k of kids) k.kill();
  for (const h of homes) rmSync(h, { recursive: true, force: true });
}

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
