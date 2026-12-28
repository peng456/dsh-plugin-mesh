#!/usr/bin/env node
/**
 * app-server-bridge.mjs 自测：用本地 mock app-server stdio 进程验证
 *   · initialize + initialized 握手；
 *   · thread/start 新建 → threadMap 落盘 → thread/resume 复用；
 *   · item/agentMessage/delta + item/completed + turn/completed 文本抽取；
 *   · turn.status=failed 不得 ack 并上报错态；
 *   · ServerRequest 审批（deny/allow_once）及与 runtime+bridge 闭环。
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppServerClient, createAppServerDeliverer, chooseAppServerApproval } from "./node/app-server-bridge.mjs";
import { createNode } from "./node/runtime.js";
import { startBridge } from "./node/bridge.mjs";
import { setAgentsForTest } from "./node/registry.js";

const dir = mkdtempSync(join(tmpdir(), "mesh-appserver-"));
const mockBin = join(dir, "mock-app-server.mjs");
writeFileSync(
  mockBin,
  `import { createInterface } from "node:readline";
const fail = process.env.MOCK_TURN_FAIL === "true";
const rl = createInterface({ input: process.stdin });
const w = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let tSeq = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    w({ id: m.id, result: { userAgent: "mock/1.0", codexHome: "/tmp/.codex" } });
  } else if (m.method === "thread/start") {
    w({ id: m.id, result: { thread: { id: "th-" + (++tSeq) } } });
  } else if (m.method === "thread/resume") {
    w({ id: m.id, result: { thread: { id: m.params.threadId } } });
  } else if (m.method === "turn/start") {
    const tid = m.params.threadId;
    const text = m.params.input?.[0]?.text || "";
    const turnId = "turn-1";
    w({ id: m.id, result: { turn: { id: turnId, status: "inProgress" } } });
    if (fail) {
      w({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "failed", error: { message: "quota exceeded" } } } });
      return;
    }
    w({ method: "item/agentMessage/delta", params: { threadId: tid, turnId, itemId: "it-1", delta: "app:" } });
    w({ method: "item/completed", params: { threadId: tid, turnId, item: { type: "agentMessage", id: "it-1", text: "app:" + text } } });
    w({ method: "turn/completed", params: { threadId: tid, turnId, turn: { id: turnId, status: "completed", items: [] } } });
  }
});
`,
);

let passed = 0;
let failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack ?? err?.message ?? err)}`);
  }
}

console.log("\n── app-server-bridge.mjs：Codex app-server 唤醒桥自测 ──");

await test("APP-01 ServerRequest 审批策略（默认 allow_once，显式 deny 才 decline）", () => {
  assert.deepEqual(chooseAppServerApproval("item/commandExecution/requestApproval"), { decision: "accept" });
  assert.deepEqual(chooseAppServerApproval("item/commandExecution/requestApproval", "deny"), { decision: "decline" });
  assert.deepEqual(chooseAppServerApproval("item/commandExecution/requestApproval", "allow_once"), { decision: "accept" });
  assert.deepEqual(chooseAppServerApproval("mcpServer/elicitation/request"), { action: "accept" });
  assert.deepEqual(chooseAppServerApproval("mcpServer/elicitation/request", "deny"), { action: "decline" });
});

await test("APP-02 新建线程 → 落盘 threadMap → 复用 thread/resume → 强制新开", async () => {
  const client = createAppServerClient({ cmd: process.execPath, args: [mockBin], idleMs: 0 });
  const mapPath = join(dir, "threads.json");
  const replies = [];
  const acked = [];
  const api = {
    reply: async (t, text, extra) => replies.push({ id: t.id, text, extra }),
    ack: async (ids) => acked.push(...ids),
    reportHealth: () => {},
  };
  try {
    const d = createAppServerDeliverer({ appServerClient: client, threadMapPath: mapPath });
    const r1 = await d.handleTask({ id: "t1", thread: "grp", task: "one" }, api);
    assert.equal(r1.ok, true);
    assert.equal(r1.sessionId, "th-1");
    assert.equal(r1.reused, false);
    assert.ok(r1.text.includes("app:[Mesh 任务] t1"));

    const r2 = await d.handleTask({ id: "t2", thread: "grp", task: "two" }, api);
    assert.equal(r2.sessionId, "th-1");
    assert.equal(r2.reused, true);

    const r3 = await d.handleTask({ id: "t3", thread: "grp", newSession: true, task: "three" }, api);
    assert.equal(r3.sessionId, "th-2");
    assert.equal(r3.reused, false);
    assert.deepEqual(acked, ["t1", "t2", "t3"]);
  } finally {
    client.close();
  }
});

await test("APP-03 turn 失败不 ack 并分类受限健康态", async () => {
  const client = createAppServerClient({
    cmd: process.execPath,
    args: [mockBin],
    env: { ...process.env, MOCK_TURN_FAIL: "true" },
    idleMs: 0,
  });
  const healths = [];
  const acked = [];
  try {
    const d = createAppServerDeliverer({ appServerClient: client });
    const r = await d.handleTask(
      { id: "t-fail", task: "boom" },
      { ack: async (ids) => acked.push(...ids), reportHealth: (h) => healths.push(h) },
    );
    assert.equal(r.ok, false);
    assert.equal(r.code, "rate_limit");
    assert.equal(acked.length, 0);
    assert.equal(healths[0].state, "limited");
  } finally {
    client.close();
  }
});

await test("APP-04 与 runtime + bridge.mjs 全链路 push 端到端闭环", async () => {
  const sock = join(dir, "node.sock");
  setAgentsForTest([]);
  const gotReplies = [];
  const node = createNode({
    socketPath: sock,
    onTask: async (task) => {
      if (task.answers) { gotReplies.push(task); return { ok: true, id: task.answers, answered: true }; }
      return { ok: true };
    },
    onReply: async () => {},
  });
  const client = createAppServerClient({ cmd: process.execPath, args: [mockBin], idleMs: 0 });
  const deliverer = createAppServerDeliverer({ appServerClient: client });
  const bridge = startBridge({
    socketPath: sock,
    agentId: "codex:desktop",
    stableId: "st-codex-appserver",
    agent: { kind: "codex", label: "Codex_desktop", tier: "full", wakeLevel: 3, presence: "connected" },
    onTask: deliverer.handleTask,
    pollFallbackMs: 60_000,
    pingMs: 60_000,
  });
  try {
    assert.equal(await bridge.ready, true);
    assert.equal(node.enqueue("codex:desktop", { id: "t-as-1", task: "hi-codex" }), "pushed");
    for (let i = 0; i < 40 && gotReplies.length === 0; i += 1) await sleep(50);
    assert.equal(gotReplies.length, 1);
    assert.equal(gotReplies[0].answers, "t-as-1");
    assert.ok(gotReplies[0].task.includes("hi-codex"));
  } finally {
    await bridge.stop();
    client.close();
    await node.close();
    setAgentsForTest([]);
  }
});

rmSync(dir, { recursive: true, force: true });
console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
