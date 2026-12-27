/**
 * 本地 UDS 通道集成自测 —— 本机回环 socket，无 IP 网络。
 *
 * 对应方案 L2 层（一个节点 + 假客户端，本机回环、不启真 agent）。验证的是：
 *   · 请求/响应往返；
 *   · handler 抛错回 error 帧而不是把连接带崩；
 *   · 连不上（节点没起）时明确 reject，"没回应"不能装成"成功"。
 *
 *   node lib/_selftest-uds.mjs
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { udsPath } from "./node/uds.js";
import { startUdsServer, udsRequest, udsConnect } from "./node/uds-channel.js";
import { registerWithNode, connectAsClient, dispatchAndWait, dispatchTask, waitForReply, openInboxListener } from "./node/client.js";
import { createNodeRouter } from "./node/node-router.js";
import { registerAgent, currentAgents, agentHealthView, agentReadiness } from "./node/registry.js";
import { writeNodeManifest } from "./node/manifest.js";
import { createNode } from "./node/runtime.js";
import { serializeRoutes, restoreRoutes, MAX_ROUTES } from "./node/route-store.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`      ${err?.message ?? err}`);
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`      ${err?.message ?? err}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "mesh-uds-test-"));
const path = udsPath(dir, "node-1");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("\n── UDS 通道集成（本机回环 socket）──");

await testAsync("UDS-01 服务器 + 客户端一条请求/响应原样往返", async () => {
  const server = startUdsServer({ socketPath: path, onMessage: (msg) => ({ echo: msg }) });
  const res = await udsRequest({ socketPath: path, message: { id: 1, body: "hi" } });
  assert.deepEqual(res, { echo: { id: 1, body: "hi" } });
  await server.close();
});

await testAsync("UDS-02 handler 抛错 → 回 error 帧，客户端拿到原因而不是挂掉", async () => {
  const server = startUdsServer({
    socketPath: path,
    onMessage: () => {
      throw new Error("boom");
    },
  });
  const res = await udsRequest({ socketPath: path, message: { id: 2 } });
  assert.equal(res.error, "boom");
  await server.close();
});

await testAsync("UDS-03 异步 handler 也能回帧（节点路由通常是异步的）", async () => {
  const server = startUdsServer({
    socketPath: path,
    onMessage: async (msg) => {
      await new Promise((r) => setTimeout(r, 10));
      return { ok: true, id: msg.id };
    },
  });
  const res = await udsRequest({ socketPath: path, message: { id: 3 } });
  assert.deepEqual(res, { ok: true, id: 3 });
  await server.close();
});

await testAsync("UDS-04 节点没起（socket 不存在）→ 客户端明确 reject，不假装成功", async () => {
  const missing = udsPath(dir, "no-such-node");
  let err = null;
  try {
    await udsRequest({ socketPath: missing, message: { id: 4 }, timeoutMs: 1000 });
  } catch (e) {
    err = e;
  }
  assert.ok(err, "应该 reject（连不上）");
});

console.log("\n── 客户端注册：经 UDS 向节点注册 agent ──");

await testAsync("UDS-05 客户端注册 → 节点注册表能读到这个 agent", async () => {
  let agents = [];
  const router = createNodeRouter({ onRegister: (entry) => (agents = registerAgent(agents, entry)) });
  const server = startUdsServer({ socketPath: path, onMessage: router });
  const res = await registerWithNode({
    socketPath: path,
    agent: { agentId: "cc:proj", kind: "claude-code", wakeLevel: 3 },
  });
  assert.equal(res.ok, true);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].agentId, "cc:proj");
  await server.close();
});

await testAsync("UDS-06 注册坏 agent（缺字段）→ 客户端抛错，节点不悄悄塞进注册表", async () => {
  let agents = [];
  const router = createNodeRouter({ onRegister: (entry) => (agents = registerAgent(agents, entry)) });
  const server = startUdsServer({ socketPath: path, onMessage: router });
  let err = null;
  try {
    await registerWithNode({ socketPath: path, agent: { agentId: "", kind: "" } });
  } catch (e) {
    err = e;
  }
  assert.ok(err, "应该失败（缺 agentId/kind）");
  assert.equal(agents.length, 0, "注册表不能被塞进坏条目");
  await server.close();
});

await testAsync("UDS-07 未知消息类型 → 节点回明确错误，不吞掉", async () => {
  const server = startUdsServer({ socketPath: path, onMessage: createNodeRouter({ onRegister: () => {} }) });
  const res = await udsRequest({ socketPath: path, message: { type: "nonsense" } });
  assert.equal(res.ok, false);
  assert.ok(String(res.error).includes("未知消息类型"), res.error);
  await server.close();
});

console.log("\n── 客户端接入：读 manifest → 连节点 → 注册 ──");

await testAsync("UDS-08 connectAsClient：读 manifest 找到节点，注册进节点注册表", async () => {
  const mroot = mkdtempSync(join(tmpdir(), "mesh-client-test-"));
  const socketPath = udsPath(mroot, "node-1");
  writeNodeManifest({ meshRoot: mroot, instanceId: "node-1", socketPath, port: 45917, now: Date.now() });
  let agents = [];
  const router = createNodeRouter({ onRegister: (entry) => (agents = registerAgent(agents, entry)) });
  const server = startUdsServer({ socketPath, onMessage: router });
  const res = await connectAsClient({
    meshRoot: mroot,
    agent: { agentId: "codex:repo", kind: "codex", wakeLevel: 3 },
  });
  assert.equal(res.ok, true);
  assert.equal(res.manifest.instanceId, "node-1");
  assert.equal(agents.length, 1);
  assert.equal(agents[0].agentId, "codex:repo");
  await server.close();
  rmSync(mroot, { recursive: true, force: true });
});

await testAsync("UDS-09 没有 manifest → connectAsClient 抛错（客户端没有自己的端口，接不上就是不可用）", async () => {
  const mroot = mkdtempSync(join(tmpdir(), "mesh-client-test-"));
  let err = null;
  try {
    await connectAsClient({ meshRoot: mroot, agent: { agentId: "x", kind: "y" } });
  } catch (e) {
    err = e;
  }
  assert.ok(err, "应该抛错");
  assert.ok(String(err.message).includes("没有可用的"), err.message);
  rmSync(mroot, { recursive: true, force: true });
});

console.log("\n── 持久连接推送（delivery=push，方案 B）──");

await testAsync("UDS-10 节点经持久连接主动 push 帧给客户端（delivery=push）", async () => {
  let pushSend = null;
  const router = async (msg, { send }) => {
    if (msg.type === "register" && msg.delivery === "push") {
      pushSend = send; // 节点记住这个客户端的 send，之后主动推送任务
      return { ok: true };
    }
    return { ok: false, error: `未知消息类型：${msg.type ?? ""}` };
  };
  const server = startUdsServer({ socketPath: path, onMessage: router });
  const received = [];
  const client = await udsConnect({ socketPath: path, onMessage: (m) => received.push(m) });
  client.send({ type: "register", delivery: "push", agent: { agentId: "dsh:default", kind: "dsh", wakeLevel: 3 } });
  // 等注册被处理（节点已记住 send）
  while (received.length === 0) await sleep(5);
  assert.equal(received[0].ok, true);
  assert.ok(pushSend, "节点应记住客户端的 send");
  // 节点主动推送一条任务
  pushSend({ type: "deliver", task: { id: "t-1", body: "跑一下" } });
  while (received.length < 2) await sleep(5);
  assert.equal(received[1].type, "deliver");
  assert.equal(received[1].task.id, "t-1");
  client.close();
  await server.close();
});

console.log("\n── 路由协议：register(delivery) / poll / task / reply ──");

await testAsync("UDS-11 register 带 delivery=push → onRegister 收到 send（可推送）", async () => {
  let seen = null;
  const router = createNodeRouter({
    onRegister: (entry, delivery, send) => {
      seen = { agentId: entry.agentId, delivery, hasSend: typeof send === "function" };
    },
  });
  const r = await router({ type: "register", delivery: "push", agent: { agentId: "a", kind: "k" } }, { send: () => {} });
  assert.equal(r.ok, true);
  assert.equal(r.delivery, "push");
  assert.deepEqual(seen, { agentId: "a", delivery: "push", hasSend: true });
});

await testAsync("UDS-12 register 不带 delivery → 默认 poll", async () => {
  let delivery = null;
  const router = createNodeRouter({ onRegister: (e, d) => (delivery = d) });
  const r = await router({ type: "register", agent: { agentId: "a", kind: "k" } });
  assert.equal(r.delivery, "poll");
  assert.equal(delivery, "poll");
});

await testAsync("UDS-13 poll → 返回并清空该 agent 的 pending 任务（方案 A）", async () => {
  const pending = new Map([["cc:proj", [{ id: "t-1", body: "hi" }]]]);
  const router = createNodeRouter({
    onPoll: (agentId) => {
      const t = pending.get(agentId) ?? [];
      pending.delete(agentId);
      return t;
    },
  });
  const r1 = await router({ type: "poll", agentId: "cc:proj" });
  assert.equal(r1.ok, true);
  assert.equal(r1.tasks.length, 1);
  assert.equal(r1.tasks[0].id, "t-1");
  const r2 = await router({ type: "poll", agentId: "cc:proj" });
  assert.equal(r2.tasks.length, 0, "拉过一次就该清空");
});

await testAsync("UDS-14 task → onTask 执行并回结果", async () => {
  const router = createNodeRouter({ onTask: async (t) => ({ dispatched: t.id }) });
  const r = await router({ type: "task", task: { id: "t-9", body: "x" } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.result, { dispatched: "t-9" });
});

await testAsync("UDS-15 reply → onReply 收到 taskId + 结果", async () => {
  let seen = null;
  const router = createNodeRouter({ onReply: (id, result) => (seen = { id, result }) });
  const r = await router({ type: "reply", taskId: "t-9", result: { text: "done" } });
  assert.equal(r.ok, true);
  assert.deepEqual(seen, { id: "t-9", result: { text: "done" } });
});

console.log("\n── 节点运行时：注册表 + pending + 推送 + 路由 粘在一起 ──");

await testAsync("UDS-16 节点运行时：poll 客户端注册后，enqueue 的任务能被 poll 拉到", async () => {
  const node = createNode({ socketPath: path, onTask: async () => ({}), onReply: () => {} });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", kind: "claude-code", wakeLevel: 1 } } });
  node.enqueue("cc:proj", { id: "t-1", body: "hi" });
  const res = await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj" } });
  assert.equal(res.ok, true);
  assert.equal(res.tasks.length, 1);
  assert.equal(res.tasks[0].id, "t-1");
  const res2 = await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj" } });
  assert.equal(res2.tasks.length, 0, "拉过就该清空");
  assert.equal(node.card().agents.length, 1, "节点名片应能看到注册进来的 agent");
  await node.close();
});

await testAsync("UDS-17 节点运行时：push 客户端注册后，enqueue 直接推 deliver 帧", async () => {
  const node = createNode({ socketPath: path, onTask: async () => ({}), onReply: () => {} });
  const received = [];
  const client = await udsConnect({ socketPath: path, onMessage: (m) => received.push(m) });
  client.send({ type: "register", delivery: "push", agent: { agentId: "dsh:default", kind: "dsh", wakeLevel: 3 } });
  while (received.length === 0) await sleep(5);
  assert.equal(received[0].ok, true);
  node.enqueue("dsh:default", { id: "t-2", body: "x" });
  while (received.length < 2) await sleep(5);
  assert.equal(received[1].type, "deliver");
  assert.equal(received[1].task.id, "t-2");
  client.close();
  await node.close();
});

console.log("\n── 阻塞式派发：dispatchAndWait（派发 + 轮询等到回执）──");

await testAsync("UDS-18 dispatchAndWait：派发后轮询直到拿到匹配 answers 的回执", async () => {
  const node = createNode({
    socketPath: path,
    onTask: async (t) => {
      // 模拟派发：记下任务 id，稍后把回执 enqueue 给这个客户端（answers 指回它）
      const taskId = "t-block-1";
      setTimeout(() => node.enqueue("cc:proj", { answers: taskId, body: "对端结果" }), 60);
      return { ok: true, id: taskId, status: 200 };
    },
    onReply: () => {},
  });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  const reply = await dispatchAndWait({ socketPath: path, agentId: "cc:proj", stableId: "cc-stable", peer: "hos", task: "跑一下", timeoutMs: 3000, pollMs: 20 });
  assert.equal(reply.body, "对端结果");
  await node.close();
});

await testAsync("UDS-19 dispatchAndWait 超时：没有回执就明确报 timedOut，不装成功", async () => {
  const node = createNode({
    socketPath: path,
    onTask: async () => ({ ok: true, id: "t-block-2", status: 200 }),
    onReply: () => {},
  });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  const r = await dispatchAndWait({ socketPath: path, agentId: "cc:proj", stableId: "cc-stable", peer: "hos", task: "跑一下", timeoutMs: 300, pollMs: 20 });
  assert.equal(r.timedOut, true);
  assert.equal(r.taskId, "t-block-2");
  await node.close();
});

console.log("\n── 体验：待确认不傻等 / 长任务先收下再取 ──");

await testAsync("UDS-22 对端待确认 → 立即返回 pendingApproval，不傻等到超时", async () => {
  const node = createNode({
    socketPath: path,
    onTask: async () => ({ ok: true, id: "t-pending", status: 202, pendingApproval: true }),
    onReply: () => {},
  });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  const started = Date.now();
  const r = await dispatchAndWait({ socketPath: path, agentId: "cc:proj", stableId: "cc-stable", peer: "hos", task: "x", timeoutMs: 5000, pollMs: 20 });
  const elapsed = Date.now() - started;
  assert.equal(r.pendingApproval, true);
  assert.equal(r.taskId, "t-pending");
  assert.ok(elapsed < 1500, `应立即返回，实际 ${elapsed}ms`);
  await node.close();
});

await testAsync("UDS-23 wait:false 立即返回 task_id；之后 waitForReply 能取回回执", async () => {
  let node;
  node = createNode({
    socketPath: path,
    onTask: async (t) => {
      setTimeout(() => node.enqueue("cc:proj", { answers: "t-async", body: "结果到了" }), 80);
      return { ok: true, id: "t-async", status: 200 };
    },
    onReply: () => {},
  });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  const d = await dispatchTask({ socketPath: path, stableId: "cc-stable", peer: "hos", task: "跑一下" });
  assert.equal(d.id, "t-async");
  assert.equal(d.pendingApproval, false);
  const reply = await waitForReply({ socketPath: path, agentId: "cc:proj", taskId: "t-async", timeoutMs: 3000, pollMs: 20 });
  assert.equal(reply.body, "结果到了");
  await node.close();
});

await testAsync("UDS-23b 等回执期间不能吞掉收件箱里的其它消息（peek + 单条 ack）", async () => {
  let node;
  node = createNode({
    socketPath: path,
    onTask: async () => {
      // 别人刚派来的任务，与本次回执无关；随后才是本次回执。
      node.enqueue("cc:proj", { id: "t-other", task: "别人派的活" });
      setTimeout(() => node.enqueue("cc:proj", { id: "t-reply", answers: "t-wait", body: "结果到了" }), 80);
      return { ok: true, id: "t-wait", status: 200 };
    },
    onReply: () => {},
  });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  const d = await dispatchTask({ socketPath: path, stableId: "cc-stable", peer: "hos", task: "跑一下" });
  const reply = await waitForReply({ socketPath: path, agentId: "cc:proj", taskId: d.id, timeoutMs: 3000, pollMs: 20 });
  assert.equal(reply.body, "结果到了");
  const left = await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj", peek: true } });
  assert.deepEqual(left.tasks.map((t) => t.id), ["t-other"], "无关消息必须留在收件箱，不能被等回执的轮询吃掉");
  await node.close();
});

await testAsync("UDS-25 目标只能主动拉取（queued）→ 派发后立即返回，不空等回执", async () => {
  const node = createNode({
    socketPath: path,
    onTask: async () => ({ ok: true, id: "t-queued", status: 200, local: true, delivery: "queued" }),
    onReply: () => {},
  });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  const started = Date.now();
  const r = await dispatchAndWait({ socketPath: path, agentId: "cc:proj", stableId: "cc-stable", peer: "local", toAgent: "cc:proj", task: "x", timeoutMs: 5000, pollMs: 20 });
  assert.equal(r.queued, true);
  assert.ok(Date.now() - started < 1500, "应立即返回");
  await node.close();
});

await testAsync("UDS-26 本机 dsh 无回执路径（repliesViaMesh=false）→ 立即返回", async () => {
  const node = createNode({
    socketPath: path,
    onTask: async () => ({ ok: true, id: "t-woken", status: 200, local: true, delivery: "woken" }),
    onReply: () => {},
  });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  const started = Date.now();
  const r = await dispatchAndWait({ socketPath: path, agentId: "cc:proj", stableId: "cc-stable", peer: "local", toAgent: "dsh:default", task: "x", timeoutMs: 5000, pollMs: 20 });
  assert.equal(r.woken, true);
  assert.ok(Date.now() - started < 1500, "应立即返回");
  await node.close();
});

await testAsync("UDS-26b 本机 dsh 有 mesh 回执（repliesViaMesh=true）→ 阻塞等回执", async () => {
  let node;
  node = createNode({
    socketPath: path,
    onTask: async () => {
      setTimeout(() => node.enqueue("cc:proj", { id: "r-1", answers: "t-woken2", task: "当前状态：一切正常" }), 80);
      return { ok: true, id: "t-woken2", status: 200, local: true, delivery: "woken", repliesViaMesh: true };
    },
    onReply: () => {},
  });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  const r = await dispatchAndWait({ socketPath: path, agentId: "cc:proj", stableId: "cc-stable", peer: "local", toAgent: "dsh:default", task: "x", timeoutMs: 3000, pollMs: 20 });
  assert.equal(r.task, "当前状态：一切正常", JSON.stringify(r));
  await node.close();
});

await testAsync("UDS-26c 回执（answered=true）→ 立即返回，不等第二份回执", async () => {
  const node = createNode({
    socketPath: path,
    onTask: async () => ({ ok: true, id: "t-answered", status: 200, local: true, delivery: "dispatched", answered: true }),
    onReply: () => {},
  });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  const started = Date.now();
  const r = await dispatchAndWait({ socketPath: path, agentId: "cc:proj", stableId: "cc-stable", peer: "local", toAgent: "dsh:default", answers: "t-orig", task: "回执正文", timeoutMs: 5000, pollMs: 20 });
  assert.equal(r.answered, true, JSON.stringify(r));
  assert.ok(Date.now() - started < 1500, "回执不应再等第二份回执");
  await node.close();
});

await testAsync("UDS-26d 命中回执后只 ack 这一条（回执必须带 id，否则永远认领不掉）", async () => {
  let node;
  node = createNode({
    socketPath: path,
    onTask: async () => {
      // 无关消息先到（30ms），回执后到（60ms）：这样 ack 发生时两条都在，
      // 才能证明"只认领回执那一条"，而不是靠时序侥幸。
      setTimeout(() => node.enqueue("cc:proj", { id: "t-other", task: "别人的任务" }), 30);
      setTimeout(() => node.enqueue("cc:proj", { id: "r-ack", answers: "t-wait", task: "状态正常" }), 60);
      return { ok: true, id: "t-wait", status: 200, local: true, answered: false, delivery: "woken", repliesViaMesh: true };
    },
    onReply: () => {},
  });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  const r = await dispatchAndWait({ socketPath: path, agentId: "cc:proj", stableId: "cc-stable", peer: "local", toAgent: "dsh:default", task: "x", timeoutMs: 3000, pollMs: 20 });
  assert.equal(r.task, "状态正常", JSON.stringify(r));
  const left = await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj", peek: true } });
  assert.deepEqual(left.tasks.map((t) => t.id), ["t-other"], "回执被认领，无关消息必须留着");
  await node.close();
});

await testAsync("UDS-27 poll peek：只看不清，消息仍留在收件箱", async () => {
  const node = createNode({ socketPath: path, onTask: async () => ({}), onReply: () => {} });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  node.enqueue("cc:proj", { id: "t-peek", task: "hi" });
  const peeked = await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj", peek: true } });
  assert.equal(peeked.tasks.length, 1);
  const again = await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj" } });
  assert.equal(again.tasks.length, 1, "peek 不能把消息取走");
  const cleared = await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj" } });
  assert.equal(cleared.tasks.length, 0);
  await node.close();
});

await testAsync("UDS-27b 非 peek 取走必须留痕（消息凭空消失时能指认谁取的）", async () => {
  const lines = [];
  const node = createNode({ socketPath: path, onTask: async () => ({}), onReply: () => {}, log: (m) => lines.push(String(m)) });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  node.enqueue("cc:proj", { id: "t-trace", task: "会被取走" });
  await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj" } });
  assert.ok(lines.some((l) => l.includes("收件箱被取走") && l.includes("t-trace")), JSON.stringify(lines));
  await node.close();
});

await testAsync("UDS-27c claim 带租约：认领后 peek 看不到，租约到期自动回到队列", async () => {
  const node = createNode({ socketPath: path, onTask: async () => ({}), onReply: () => {} });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  node.enqueue("cc:proj", { id: "t-claim", task: "会被认领" });
  const claimed = await udsRequest({ socketPath: path, message: { type: "claim", agentId: "cc:proj", leaseMs: 1000, by: "sess-a" } });
  assert.deepEqual(claimed.tasks.map((t) => t.id), ["t-claim"]);
  const during = await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj", peek: true } });
  assert.equal(during.tasks.length, 0, "租约期内别人不该再看到");
  await new Promise((r) => setTimeout(r, 1100));
  const after = await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj", peek: true } });
  assert.deepEqual(after.tasks.map((t) => t.id), ["t-claim"], "租约到期必须回到队列");
  const acked = await udsRequest({ socketPath: path, message: { type: "ack", agentId: "cc:proj", ids: ["t-claim"] } });
  assert.equal(acked.removed, 1);
  const empty = await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj", peek: true } });
  assert.equal(empty.tasks.length, 0);
  await node.close();
});

await testAsync("UDS-28 ack 按 id 认领：只删指定消息，其它保留", async () => {
  const node = createNode({ socketPath: path, onTask: async () => ({}), onReply: () => {} });
  await udsRequest({ socketPath: path, message: { type: "register", delivery: "poll", agent: { agentId: "cc:proj", stableId: "cc-stable", kind: "claude-code", wakeLevel: 3 } } });
  node.enqueue("cc:proj", { id: "t-1", task: "a" });
  node.enqueue("cc:proj", { id: "t-2", task: "b" });
  const a = await udsRequest({ socketPath: path, message: { type: "ack", agentId: "cc:proj", ids: ["t-1"] } });
  assert.equal(a.removed, 1);
  const left = await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj", peek: true } });
  assert.deepEqual(left.tasks.map((t2) => t2.id), ["t-2"]);
  await node.close();
});

await testAsync("UDS-29 批次等待器：一条回执唤醒，带走全部待收消息并认领", async () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-wait-"));
  mkdirSync(join(home, "mesh"), { recursive: true });
  mkdirSync(join(home, "profiles", "desktop", "mesh"), { recursive: true });
  const node = createNode({ socketPath: udsPath(home, "n1"), onTask: async () => ({}), onReply: () => {} });
  writeNodeManifest({ meshRoot: join(home, "mesh"), instanceId: "n1", socketPath: node.socketPath, port: 45917 });
  node.enqueue("claude-code:cli", { id: "t-a", answers: "t-orig", task: "结果 A", fromMachine: "hos" });
  node.enqueue("claude-code:cli", { id: "t-b", answers: "t-orig2", task: "结果 B", fromMachine: "winbox" });
  const waiter = fileURLToPath(new URL("./node/mesh-wait-inbox.mjs", import.meta.url));
  const out = await new Promise((resolve) => {
    const child = spawn(process.execPath, [waiter, "--dsh-home", home, "--profile", "desktop", "--kind", "claude-code", "--surface", "cli", "--timeout", "5000", "--poll", "50"], { stdio: ["ignore", "pipe", "pipe"] });
    let acc = "";
    child.stdout.on("data", (d) => (acc += String(d)));
    child.on("exit", () => resolve(acc));
  });
  assert.ok(out.includes("结果 A") && out.includes("结果 B"), out);
  const left = await udsRequest({ socketPath: node.socketPath, message: { type: "poll", agentId: "claude-code:cli", peek: true } });
  assert.equal(left.tasks.length, 0, "打印后应被认领");
  await node.close();
  rmSync(home, { recursive: true, force: true });
});

await testAsync("UDS-30 hook stop/session 模式：有消息阻塞续跑，去重后放行", async () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-hook-"));
  mkdirSync(join(home, "mesh"), { recursive: true });
  mkdirSync(join(home, "profiles", "desktop", "mesh"), { recursive: true });
  const node = createNode({ socketPath: udsPath(home, "n1"), onTask: async () => ({}), onReply: () => {} });
  writeNodeManifest({ meshRoot: join(home, "mesh"), instanceId: "n1", socketPath: node.socketPath, port: 45917 });
  node.enqueue("claude-code:cli", { id: "t-h1", task: "处理我", fromMachine: "hos" });
  // 这个会话用过 mesh（mesh_run / mesh_inbox_wait 会写 busy）——hook 现在按 busy 决定是否 arm。
  writeFileSync(join(home, "profiles", "desktop", "mesh", "busy-claude-code_cli.json"), JSON.stringify({ at: Date.now(), agentId: "claude-code:cli" }));
  const hook = fileURLToPath(new URL("./node/mesh-hook-inbox.mjs", import.meta.url));
  const runHook = (mode) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [hook, "--dsh-home", home, "--profile", "desktop", "--kind", "claude-code", "--surface", "cli", "--mode", mode], { stdio: ["ignore", "pipe", "pipe"] });
      let acc = "";
      child.stdout.on("data", (d) => (acc += String(d)));
      child.on("exit", () => resolve(acc));
    });
  const first = await runHook("stop");
  assert.ok(first.includes('"decision":"block"') && first.includes("处理我"), first);
  // 同一消息不重复阻塞；但发现常驻等待器没在跑 → 提示 CC 启动（限频一次）
  const second = await runHook("stop");
  assert.ok(second.includes("常驻等待器"), second);
  const third = await runHook("stop");
  assert.equal(third.trim(), "", "限频窗口内不再重复提示");
  const session = await runHook("session");
  assert.ok(session.includes("常驻等待器"), "session 也提示启动常驻等待器");
  await node.close();
  rmSync(home, { recursive: true, force: true });
});

await testAsync("UDS-31 收件箱持久化：initialPending 恢复、变更回调快照", async () => {
  const snaps = [];
  const node = createNode({
    socketPath: path,
    onTask: async () => ({}),
    onReply: () => {},
    initialPending: { "cc:proj": [{ id: "t-old", task: "重启前排队" }] },
    onPendingChange: (snap) => snaps.push(snap),
  });
  const restored = await udsRequest({ socketPath: path, message: { type: "poll", agentId: "cc:proj", peek: true } });
  assert.equal(restored.tasks[0].id, "t-old", "重启前排队的消息应恢复");
  node.enqueue("cc:proj", { id: "t-new", task: "新来的" });
  assert.ok(snaps.length >= 1 && snaps[snaps.length - 1]["cc:proj"].some((x) => x.id === "t-new"), JSON.stringify(snaps));
  await node.close();
});

await testAsync("UDS-32 workbench 消息：返回工作台快照（MCP 资源数据源）", async () => {
  const node = createNode({
    socketPath: path,
    onTask: async () => ({}),
    onReply: () => {},
    onWorkbench: () => ({ self: { machine: "mymac" }, localAgents: [{ agentId: "x:y" }], inbound: [], outbound: [] }),
  });
  const res = await udsRequest({ socketPath: path, message: { type: "workbench" } });
  assert.equal(res.ok, true);
  assert.equal(res.data.self.machine, "mymac");
  await node.close();
});

console.log("\n── MCP server 冒烟：必须能起来，节点不可用也不能退出 ──");

const MCP_JS = fileURLToPath(new URL("./node/mcp-server.js", import.meta.url));

/** 起一个 mcp-server 子进程，喂几行 JSON-RPC，收集输出后杀掉。
 *  返回 { out, err, alive }：alive=false 表示它自己退出了（这正是"couldn't start"）。 */
function runMcp(args, lines, waitMs = 1200, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [MCP_JS, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      // 冒烟测试直接跑上游：默认入口是瘦 shim（会去连/拉 daemon），
      // 那属于进程架构，不是这里要验的协议行为。
      env: { ...process.env, MESH_MCP_DIRECT: "1", ...extraEnv },
    });
    let out = "";
    let err = "";
    let exited = false;
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("exit", () => {
      exited = true;
      resolve({ out, err, alive: false });
    });
    for (const l of lines) child.stdin.write(JSON.stringify(l) + "\n");
    setTimeout(() => {
      if (exited) return;
      child.kill();
      resolve({ out, err, alive: true });
    }, waitMs).unref?.();
  });
}

await testAsync("UDS-20 MCP server：有节点时能 initialize + 调用工具", async () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-mcp-home-"));
  mkdirSync(join(home, "mesh"), { recursive: true });
  mkdirSync(join(home, "profiles", "desktop", "mesh"), { recursive: true });
  const node = createNode({
    socketPath: udsPath(home, "n1"),
    onTask: async () => ({}),
    onReply: () => {},
    onPeers: () => [{ nodeId: "n2", machine: "hos", online: true, agents: ["dsh:default"] }],
  });
  writeNodeManifest({ meshRoot: join(home, "mesh"), instanceId: "n1", socketPath: node.socketPath, port: 45917 });
  const r = await runMcp(
    ["--dsh-home", home, "--profile", "desktop", "--kind", "claude-code"],
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mesh_inbox", arguments: {} } },
      { jsonrpc: "2.0", id: 3, method: "resources/list" },
      { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "mesh://peers/hos" } },
      { jsonrpc: "2.0", id: 8, method: "resources/read", params: { uri: "mesh://agents/hos/dsh%3Adefault" } },
      { jsonrpc: "2.0", id: 5, method: "tools/list" },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "mesh_peers", arguments: {} } },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "mesh_no_such_tool", arguments: {} } },
    ],
  );
  assert.equal(r.alive, true, `MCP server 不该退出。stderr=${r.err}`);
  assert.ok(r.out.includes('"result"'), r.out);
  assert.ok(r.out.includes("[]"), `mesh_inbox 应返回空数组：${r.out}`);
  const errLine = r.out.split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((x) => x && x.id === 7);
  assert.equal(errLine?.result?.resultType, "complete", `isError 返回必须带 resultType: "complete"：${r.out}`);
  assert.equal(errLine?.result?.isError, true, r.out);
  // 工具清单必须包含 mesh_peers（否则 agent 不知道怎么先查设备）
  const toolsMsg = r.out
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .find((m) => m.id === 5);
  const toolNames = (toolsMsg?.result?.tools ?? []).map((t) => t.name);
  assert.ok(toolNames.includes("mesh_peers"), `工具清单应有 mesh_peers：${toolNames.join(",")}`);
  assert.ok(toolNames.includes("mesh_inbox_peek") && toolNames.includes("mesh_inbox_ack"), `定时任务用的 peek/ack 必须在：${toolNames.join(",")}`);
  // 调 mesh_peers 返回那台在线设备
  const peersMsg = r.out
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .find((m) => m.id === 6);
  const peersText = peersMsg?.result?.content?.[0]?.text ?? "";
  assert.ok(peersText.includes("hos"), `mesh_peers 应返回 hos：${peersText}`);
  // 每台设备一个资源；读出来是那台设备的信息
  assert.ok(r.out.includes("mesh://peers/hos"), `resources/list 应包含设备资源：${r.out}`);
  assert.ok(r.out.includes("mesh://agents/hos/dsh%3Adefault"), `resources/list 应包含对端 agent 资源：${r.out}`);
  assert.ok(r.out.includes("mesh://workbench"), `resources/list 应包含工作台资源：${r.out}`);
  const byId = (want) =>
    r.out
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .find((m) => m.id === want);
  const readMsg = byId(4);
  assert.ok(readMsg?.result?.contents?.[0]?.text, `resources/read 应有内容：${r.out}`);
  const peerInfo = JSON.parse(readMsg.result.contents[0].text);
  assert.equal(peerInfo.machine, "hos");
  assert.equal(peerInfo.online, true);
  const readAgentMsg = byId(8);
  const agentInfo = JSON.parse(readAgentMsg?.result?.contents?.[0]?.text || "{}");
  assert.equal(agentInfo.peer, "hos");
  assert.equal(agentInfo.agent, "dsh:default");
  assert.equal(agentInfo.dispatchHint?.arguments?.peer, "hos");
  await node.close();
  rmSync(home, { recursive: true, force: true });
});

await testAsync("UDS-21 MCP server：清单过期/节点没起也**不退出**（否则客户端显示 couldn't start）", async () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-mcp-stale-"));
  mkdirSync(join(home, "mesh"), { recursive: true });
  writeFileSync(
    join(home, "mesh", "node.json"),
    JSON.stringify({ instanceId: "x", socketPath: "/tmp/nope.sock", port: 1, at: "2020-01-01T00:00:00Z" }),
  );
  const r = await runMcp(
    ["--dsh-home", home, "--profile", "desktop", "--kind", "claude-code"],
    [{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }],
    1200,
    { MESH_NO_AUTO_DAEMON: "1" },
  );
  assert.equal(r.alive, true, `节点不可用时 MCP server 必须保持存活（Claude/Codex 不会重拉）。stderr=${r.err}`);
  assert.ok(r.out.includes('"result"'), `initialize 仍要有响应：${r.out}`);
  rmSync(home, { recursive: true, force: true });
});

await testAsync("UDS-24 同一 kind 的桌面端与 CLI 注册成不同 agent（按 surface 拆）", async () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-mcp-surface-"));
  mkdirSync(join(home, "mesh"), { recursive: true });
  mkdirSync(join(home, "profiles", "desktop", "mesh"), { recursive: true });
  const node = createNode({
    socketPath: udsPath(home, "n1"),
    onTask: async () => ({}),
    onReply: () => {},
    onPeers: () => ({ peers: [], self: { machine: "m", agents: currentAgents() } }),
  });
  writeNodeManifest({ meshRoot: join(home, "mesh"), instanceId: "n1", socketPath: node.socketPath, port: 45917 });
  const args = ["--dsh-home", home, "--profile", "desktop", "--kind", "claude-code"];
  const lines = [{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }];
  const desktop = await runMcp(args, lines, 1200, { MESH_AGENT_TYPE: "CC_desktop" });
  const cli = await runMcp(args, lines, 1200, { MESH_AGENT_TYPE: "CC_cli" });
  assert.ok(desktop.err.includes("claude-code:desktop"), desktop.err);
  assert.ok(cli.err.includes("claude-code:cli"), cli.err);
  // 显示名就是 agentType（面板上可直接对照）
  assert.ok(desktop.err.includes("CC_desktop"), desktop.err);
  assert.ok(cli.err.includes("CC_cli"), cli.err);
  // 两个 surface 的 stableId 文件不同（否则还会被合并）
  const files = readdirSync(join(home, "profiles", "desktop", "mesh")).filter((f) => f.endsWith("-stable-id"));
  assert.deepEqual(files.sort(), ["claude-code-cli-stable-id", "claude-code-desktop-stable-id"]);
  await node.close();
  rmSync(home, { recursive: true, force: true });
});

await testAsync("UDS-33 CC_desktop_code / CC_desktop_home 注册成不同 agent 且带 tier", async () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-tier-"));
  mkdirSync(join(home, "mesh"), { recursive: true });
  mkdirSync(join(home, "profiles", "desktop", "mesh"), { recursive: true });
  const node = createNode({
    socketPath: udsPath(home, "n1"),
    onTask: async () => ({}),
    onReply: () => {},
    onPeers: () => ({ peers: [], self: { machine: "m", agents: currentAgents() } }),
  });
  writeNodeManifest({ meshRoot: join(home, "mesh"), instanceId: "n1", socketPath: node.socketPath, port: 45917 });
  const args = ["--dsh-home", home, "--profile", "desktop", "--kind", "claude-code"];
  const lines = [{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }];
  const code = await runMcp(args, lines, 1200, { MESH_AGENT_TYPE: "CC_desktop_code" });
  const homeMode = await runMcp(args, lines, 1200, { MESH_AGENT_TYPE: "CC_desktop_home" });
  assert.ok(code.err.includes("claude-code:desktop_code"), code.err);
  assert.ok(homeMode.err.includes("claude-code:desktop_home"), homeMode.err);
  const info = await udsRequest({ socketPath: node.socketPath, message: { type: "peers" } });
  const tiers = Object.fromEntries((info.self?.agents ?? []).map((a) => [a.agentId, a.tier]));
  assert.equal(tiers["claude-code:desktop_code"], "dispatch");
  assert.equal(tiers["claude-code:desktop_home"], "display");
  await node.close();
  rmSync(home, { recursive: true, force: true });
});

test("UDS-34 回执路由落盘：重启后仍能把 session:… 还原出来", () => {
  const m = new Map([
    ["t-1", "session:session-abc"],
    ["t-2", ""],
    ["t-3", "claude-code:desktop_code"],
  ]);
  const saved = serializeRoutes(m);
  const back = restoreRoutes(saved);
  assert.equal(back.get("t-1"), "session:session-abc");
  assert.equal(back.get("t-2"), "");
  assert.equal(back.get("t-3"), "claude-code:desktop_code");
  // 坏数据不能让启动失败
  assert.equal(restoreRoutes(null).size, 0);
  assert.equal(restoreRoutes({ routes: { "t-x": 123 } }).size, 0, "非字符串路由必须丢弃");
});

test("UDS-34b 路由表有上限：不会无限增长", () => {
  const m = new Map();
  for (let i = 0; i < MAX_ROUTES + 50; i += 1) m.set(`t-${i}`, "");
  assert.equal(Object.keys(serializeRoutes(m).routes).length, MAX_ROUTES);
});

test("UDS-35 ping 刷新 lastSeenAt 且 queueOnly 回执不被 drainQueue claim 抢走", async () => {
  setAgentsForTest([]);
  const node = createNode({ socketPath: udsPath(dir, "syncwait"), onTask: async () => ({}), onReply: () => {} });
  const pushReceived = [];
  const bridge = startBridge({
    socketPath: node.socketPath,
    agentId: "agy:sync",
    stableId: "st-agy-sync",
    agent: { kind: "antigravity", label: "AGY" },
    onTask: (t) => pushReceived.push(t),
    pollFallbackMs: 60_000,
    pingMs: 60_000,
  });
  try {
    assert.equal(await bridge.ready, true);
    const before = currentAgents().find((a) => a.agentId === "agy:sync")?.lastSeenAt;
    await sleep(25);
    const { createNodeRouter } = await import("./node/node-router.js");
    let pinged = 0;
    const probeRouter = createNodeRouter({ onPing: () => { pinged += 1; } });
    const pong = await probeRouter({ type: "ping" }, { send: () => {} });
    assert.equal(pong.type, "pong");
    assert.equal(pinged, 1, "onPing 应被触发以刷新活跃时间");
    assert.ok(before, "已注册 agent 应有 lastSeenAt");
    const mode = node.enqueue("agy:sync", { id: "ans-1", answers: "t-orig", task: "pong" }, { queueOnly: true });
    assert.equal(mode, "queued");
    await sleep(40);
    assert.equal(pushReceived.length, 0, "queueOnly 回执不得被 push 抢先注入");
    const claimed = await claimTasks({ socketPath: node.socketPath, agentId: "agy:sync", leaseMs: 5000, by: "drain" });
    assert.equal(claimed.length, 0, "drainQueue 不得在保护窗口内 claim 走同步回执");
    const peeked = await pollTasks({ socketPath: node.socketPath, agentId: "agy:sync", peek: true });
    assert.equal(peeked.length, 1);
    assert.equal(peeked[0].task, "pong");
    await ackTasks({ socketPath: node.socketPath, agentId: "agy:sync", ids: ["ans-1"] });
    const afterAck = await pollTasks({ socketPath: node.socketPath, agentId: "agy:sync", peek: true });
    assert.equal(afterAck.length, 0);
  } finally {
    await bridge.stop();
    await node.close();
    setAgentsForTest([]);
  }
});

test("UDS-36 定时任务/等待器在线即实时(hook)，standby心跳不降级，断开或缓冲过期即回落待命", async () => {
  setAgentsForTest([]);
  const node = createNode({ socketPath: udsPath(dir, "listener"), onTask: async () => ({}), onReply: () => {} });
  try {
    await registerWithNode({
      socketPath: node.socketPath,
      agent: {
        agentId: "claude-code:desktop_code",
        stableId: "st-cc-desktop",
        kind: "claude-code",
        label: "CC_desktop_code",
        presence: "standby",
        delivery: "poll",
      },
    });
    let cc = currentAgents().find((a) => a.agentId === "claude-code:desktop_code");
    assert.equal(agentHealthView(cc).label, "待命");
    assert.equal(agentReadiness(cc), "queue_only");
    assert.equal(node.enqueue("claude-code:desktop_code", { id: "t-q0", task: "q0" }), "queued");

    const wakeups = [];
    const listener = await openInboxListener({
      socketPath: node.socketPath,
      agentId: "claude-code:desktop_code",
      holderId: "routine-1",
      ttlMs: 5000,
      onWakeup: (m) => wakeups.push(m),
    });
    await sleep(30);
    cc = currentAgents().find((a) => a.agentId === "claude-code:desktop_code");
    assert.equal(cc.delivery, "hook");
    assert.equal(cc.presence, "connected");
    assert.equal(agentHealthView(cc).label, "实时");
    assert.equal(agentReadiness(cc), "ready");

    // standby/poll 心跳不得降级活跃监听器
    await registerWithNode({
      socketPath: node.socketPath,
      agent: {
        agentId: "claude-code:desktop_code",
        stableId: "st-cc-desktop",
        kind: "claude-code",
        label: "CC_desktop_code",
        presence: "standby",
        delivery: "poll",
      },
    });
    cc = currentAgents().find((a) => a.agentId === "claude-code:desktop_code");
    assert.equal(cc.delivery, "hook", "活跃监听器在线时 standby 心跳不得降级");

    const enqMode = node.enqueue("claude-code:desktop_code", { id: "t-h1", task: "hello" });
    assert.equal(enqMode, "hook");
    await sleep(30);
    assert.equal(wakeups.length, 1);
    assert.equal(wakeups[0].taskId, "t-h1");

    // 带短 graceMs 停止（模拟一轮结束交接给下一轮/等待器），过期后自动实时降级回待命
    await listener.stop({ graceMs: 120 });
    cc = currentAgents().find((a) => a.agentId === "claude-code:desktop_code");
    assert.equal(cc.delivery, "hook", "交接缓冲期内仍保持实时");
    await sleep(180);
    cc = currentAgents().find((a) => a.agentId === "claude-code:desktop_code");
    assert.equal(cc.delivery, "poll");
    assert.equal(cc.presence, "standby");
    assert.equal(agentHealthView(cc).label, "待命");
    assert.equal(agentReadiness(cc), "queue_only");
    assert.equal(node.enqueue("claude-code:desktop_code", { id: "t-q1", task: "q1" }), "queued");

    // 再次连接并立刻断开（graceMs=0），应 0 缓冲立即回落待命
    const listener2 = await openInboxListener({
      socketPath: node.socketPath,
      agentId: "claude-code:desktop_code",
      holderId: "routine-2",
      ttlMs: 5000,
    });
    await sleep(30);
    assert.equal(agentHealthView(currentAgents().find((a) => a.agentId === "claude-code:desktop_code")).label, "实时");
    await listener2.stop({ graceMs: 0 });
    await sleep(30);
    cc = currentAgents().find((a) => a.agentId === "claude-code:desktop_code");
    assert.equal(cc.delivery, "poll");
    assert.equal(agentHealthView(cc).label, "待命");
  } finally {
    await node.close();
    setAgentsForTest([]);
  }
});

test("UDS-37 hook --client cursor 输出 continue/additional_context 与 followup_message", async () => {
  const home = mkdtempSync(join(tmpdir(), "mesh-cursor-hook-"));
  const hook = fileURLToPath(new URL("./node/mesh-hook-inbox.mjs", import.meta.url));
  const node = createNode({ socketPath: udsPath(home, "n1"), onTask: async () => ({}), onReply: () => {} });
  writeNodeManifest({ meshRoot: join(home, "mesh"), socketPath: node.socketPath, nodeId: "n1" });
  const runCursorHook = (mode, inputObj = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [hook, "--dsh-home", home, "--profile", "desktop", "--kind", "cursor", "--surface", "desktop", "--client", "cursor", "--mode", mode], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out: out.trim() }));
    child.stdin.end(JSON.stringify(inputObj));
  });
  try {
    const emptyPrompt = await runCursorHook("prompt", { conversation_id: "c1" });
    assert.equal(emptyPrompt.code, 0);
    assert.deepEqual(JSON.parse(emptyPrompt.out), { continue: true });

    node.enqueue("cursor:desktop", { id: "t-cur-1", task: "在 Cursor 检查", fromMachine: "hos" });
    const stopRes = await runCursorHook("stop", { conversation_id: "c1" });
    assert.equal(stopRes.code, 0);
    const parsedStop = JSON.parse(stopRes.out);
    assert.ok(String(parsedStop.followup_message || "").includes("在 Cursor 检查"));
  } finally {
    await node.close();
    rmSync(home, { recursive: true, force: true });
  }
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} 通过 / ${failed} 失败\n`);
rmSync(dir, { recursive: true, force: true });
process.exit(failed === 0 ? 0 : 1);
