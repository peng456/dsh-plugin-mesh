#!/usr/bin/env node
/**
 * 自测：正交运行态（presence / delivery）+ push 防覆盖 + 断线清理 + bridge 参数化 + agy-bridge 路由。
 * 全本机回环 / 临时目录，不依赖真实 agentapi 或网络。
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_OFFLINE_MS,
  AGENT_STALE_MS,
  agentCard,
  agentHealthView,
  agentReadiness,
  agentRoutingCard,
  applyAgentAliases,
  classifyAgentError,
  currentAgents,
  DEFAULT_ROLE_PRESETS,
  normalizeAgent,
  normalizeAgentAlias,
  registerAgent,
  sanitizeAgentCard,
  setAgentsForTest,
} from "./node/registry.js";
import { createNode } from "./node/runtime.js";
import { udsRequest } from "./node/uds-channel.js";
import { startBridge } from "./node/bridge.mjs";
import { createAgyDeliverer, formatAgyPrompt, parseConversationId, startAgyWebUi } from "./node/agy-bridge.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;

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

console.log("\n── 1. registry.js：presence / delivery / readiness ──");

const T0 = "2026-12-21T12:00:00.000Z";
const at = (ms) => new Date(Date.parse(T0) + ms).toISOString();

await test("AGY-01 TTL 常量已收口，normalizeAgent 校验 presence/delivery", () => {
  assert.equal(AGENT_STALE_MS, 30_000);
  assert.equal(AGENT_OFFLINE_MS, 60_000);
  const bad = normalizeAgent({ agentId: "antigravity:desktop", kind: "antigravity", presence: "bogus", delivery: "carrier-pigeon" }, T0);
  assert.equal(bad.presence, undefined);
  assert.equal(bad.delivery, undefined);
  assert.equal(bad.label, "Antigravity");
  const good = normalizeAgent({ agentId: "antigravity:desktop", kind: "antigravity", presence: "connected", delivery: "push" }, T0);
  assert.equal(good.presence, "connected");
  assert.equal(good.delivery, "push");
});

await test("AGY-02 standby 占位心跳不会降级已连接的 push/full agent", () => {
  const first = registerAgent([], {
    agentId: "antigravity:desktop",
    stableId: "agy-stable-1",
    kind: "antigravity",
    tier: "full",
    wakeLevel: 3,
    presence: "connected",
    delivery: "push",
  }, T0);
  const second = registerAgent(first, {
    agentId: "antigravity:desktop",
    stableId: "agy-stable-1",
    kind: "antigravity",
    tier: "dispatch",
    wakeLevel: 1,
    presence: "standby",
    delivery: "poll",
  }, at(5000));
  assert.equal(second.length, 1);
  assert.equal(second[0].presence, "connected");
  assert.equal(second[0].delivery, "push");
  assert.equal(second[0].tier, "full");
  assert.equal(second[0].wakeLevel, 3);
});

await test("AGY-03 agentCard / sanitizeAgentCard 与 agentReadiness", () => {
  const list = registerAgent([], {
    agentId: "antigravity:desktop",
    kind: "antigravity",
    tier: "full",
    wakeLevel: 3,
    presence: "connected",
    delivery: "push",
  }, T0);
  const card = agentCard(list);
  assert.equal(card.agents[0].presence, "connected");
  assert.equal(card.agents[0].delivery, "push");
  const clean = sanitizeAgentCard([
    { agentId: "a", kind: "antigravity", presence: "standby", delivery: "poll" },
    { agentId: "b", kind: "antigravity", presence: "weird", delivery: "weird" },
  ], "");
  assert.equal(clean.agents[0].presence, "standby");
  assert.equal(clean.agents[0].delivery, "poll");
  assert.equal(clean.agents[1].presence, undefined);
  assert.equal(clean.agents[1].delivery, undefined);

  assert.equal(agentReadiness(list[0], T0), "ready");
  assert.equal(agentReadiness({ ...list[0], presence: "standby" }, T0), "queue_only");
  assert.equal(agentReadiness({ ...list[0], status: "busy" }, T0), "queue_only");
  assert.equal(agentReadiness(list[0], at(31_000)), "offline");
});

console.log("\n── 2. runtime.js + bridge.mjs：push 防覆盖 + 断线自动回落 ──");

const dir = mkdtempSync(join(tmpdir(), "mesh-agy-bridge-"));
const sock = join(dir, "node.sock");
setAgentsForTest([]);
const node = createNode({
  socketPath: sock,
  onTask: async () => ({ ok: true }),
  onReply: async () => {},
});
const received = [];
const bridge = startBridge({
  socketPath: sock,
  agentId: "antigravity:desktop",
  stableId: "agy-stable-e2e",
  agent: {
    kind: "antigravity",
    label: "Antigravity_desktop",
    tier: "full",
    wakeLevel: 3,
    presence: "connected",
  },
  onTask: async (task, api) => {
    received.push(task);
    await api.ack([task.id]);
  },
  pollFallbackMs: 60_000,
  pingMs: 60_000,
});

try {
  await test("AGY-04 bridge 参数化注册：antigravity:desktop 为 connected/push/full", async () => {
    const ok = await bridge.ready;
    assert.equal(ok, true);
    const hit = currentAgents().find((a) => a.agentId === "antigravity:desktop");
    assert.ok(hit, "注册表里应有 antigravity:desktop");
    assert.equal(hit.kind, "antigravity");
    assert.equal(hit.label, "Antigravity_desktop");
    assert.equal(hit.tier, "full");
    assert.equal(hit.presence, "connected");
    assert.equal(hit.delivery, "push");
  });

  await test("AGY-05 poll/standby 心跳不能覆盖活跃 push 连接，enqueue 仍走 pushed", async () => {
    await udsRequest({
      socketPath: sock,
      message: {
        type: "register",
        delivery: "poll",
        agent: {
          agentId: "antigravity:desktop",
          stableId: "agy-stable-e2e",
          kind: "antigravity",
          label: "Antigravity_desktop",
          tier: "dispatch",
          wakeLevel: 3,
          presence: "standby",
        },
      },
    });
    const hit = currentAgents().find((a) => a.agentId === "antigravity:desktop");
    assert.equal(hit.presence, "connected");
    assert.equal(hit.delivery, "push");
    assert.equal(hit.tier, "full");

    const mode = node.enqueue("antigravity:desktop", { id: "t-push-1", task: "ping" });
    assert.equal(mode, "pushed");
    for (let i = 0; i < 20 && received.length === 0; i += 1) await sleep(50);
    assert.equal(received.length, 1);
    assert.equal(received[0].id, "t-push-1");
  });

  await test("AGY-06 push 连接断开后立即清理，回落 standby/poll 且 enqueue 返回 queued", async () => {
    await bridge.stop();
    await sleep(150);
    const hit = currentAgents().find((a) => a.agentId === "antigravity:desktop");
    assert.equal(hit.delivery, "poll");
    assert.equal(hit.presence, "standby");
    const mode = node.enqueue("antigravity:desktop", { id: "t-queued-1", task: "after-stop" });
    assert.equal(mode, "queued");
  });
} finally {
  await bridge.stop();
  await node.close();
  setAgentsForTest([]);
}

console.log("\n── 3. agy-bridge.mjs：prompt / 路由 / thread 持久化 / 失败不 ack ──");

await test("AGY-07 parseConversationId 与 formatAgyPrompt", () => {
  assert.equal(parseConversationId('{"conversationId":"11111111-2222-3333-4444-555555555555"}'), "11111111-2222-3333-4444-555555555555");
  assert.equal(parseConversationId("Started conversation aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  assert.equal(parseConversationId("not a uuid"), "");

  const taskPrompt = formatAgyPrompt({ id: "t-1", thread: "th-1", fromAgent: "dsh:default", task: "跑构建" });
  assert.ok(taskPrompt.includes("mesh_run"));
  assert.ok(taskPrompt.includes('answers: "t-1"'));
  const replyPrompt = formatAgyPrompt({ id: "r-1", answers: "t-1", task: "构建成功" });
  assert.ok(!replyPrompt.includes("mesh_run"), "回执本身不再要求回执");
});

await test("AGY-08 createAgyDeliverer：新建/复用/强制新建/指定会话/失败不 ack", async () => {
  const mapPath = join(dir, "agy-threads.json");
  const calls = [];
  const acked = [];
  const api = { ack: async (ids) => acked.push(...ids) };
  let mode = "ok";

  const deliverer = createAgyDeliverer({
    threadMapPath: mapPath,
    model: "flash",
    runAgentApi: async (args) => {
      calls.push(args);
      if (mode === "fail") return { ok: false, code: 1, error: "agentapi unavailable" };
      if (args[0] === "new-conversation") {
        return { ok: true, code: 0, stdout: '{"conversationId":"12345678-1234-1234-1234-123456789abc"}' };
      }
      return { ok: true, code: 0, stdout: "" };
    },
  });

  // 1) 新 thread → new-conversation + 记映射 + ack
  const r1 = await deliverer.handleTask({ id: "t1", thread: "demo", task: "first" }, api);
  assert.equal(r1.ok, true);
  assert.equal(r1.mode, "new-conversation");
  assert.equal(calls[0][0], "new-conversation");
  assert.ok(calls[0].includes("--model=flash"));
  assert.deepEqual(acked, ["t1"]);
  assert.equal(JSON.parse(readFileSync(mapPath, "utf8")).demo, "12345678-1234-1234-1234-123456789abc");

  // 2) 同 thread → send-message --as-user 复用
  const r2 = await deliverer.handleTask({ id: "t2", thread: "demo", task: "second" }, api);
  assert.equal(r2.mode, "send-message");
  assert.equal(calls[1][0], "send-message");
  assert.equal(calls[1][1], "--as-user");
  assert.ok(calls[1].includes("12345678-1234-1234-1234-123456789abc"));
  assert.deepEqual(acked, ["t1", "t2"]);

  // 3) newSession: true → 强制 new-conversation
  const r3 = await deliverer.handleTask({ id: "t3", thread: "demo", newSession: true, task: "fresh" }, api);
  assert.equal(r3.mode, "new-conversation");
  assert.equal(calls[2][0], "new-conversation");
  assert.deepEqual(acked, ["t1", "t2", "t3"]);

  // 4) 显式 toSessionId → 优先送达指定会话
  const r4 = await deliverer.handleTask({ id: "t4", toSessionId: "explicit-conv-id", task: "direct" }, api);
  assert.equal(r4.mode, "send-message");
  assert.ok(calls[3].includes("explicit-conv-id"));
  assert.deepEqual(acked, ["t1", "t2", "t3", "t4"]);

  // 5) agentapi 失败 → 不 ack
  mode = "fail";
  const r5 = await deliverer.handleTask({ id: "t5", thread: "demo", task: "boom" }, api);
  assert.equal(r5.ok, false);
  assert.deepEqual(acked, ["t1", "t2", "t3", "t4"], "失败任务绝不能被 ack");
});

await test("AGY-09 startAgyWebUi：提供管理页 HTML 与 /api/state、/api/probe、/api/bridges、/api/dispatch", async () => {
  const dispatched = [];
  const toggled = [];
  const ui = await startAgyWebUi({
    port: 0,
    getState: async () => ({ ok: false, error: "node offline", bridge: { agentId: "antigravity:desktop", socket: "" }, threadMap: { demo: "conv-1" }, workbench: null }),
    getBridges: () => [{ type: "acp", kind: "gemini", surface: "cli", agentId: "gemini:cli", enabled: true, permission: "deny", pid: 123, alive: false, logs: ["ok"] }],
    updateBridge: (body) => { toggled.push(body); return { ok: true, bridge: body }; },
    dispatch: (body) => { dispatched.push(body); return { ok: true, id: "t-1", delivery: "pushed" }; },
    runProbe: async () => [{ kind: "antigravity", label: "Antigravity", installed: true, duplex: "full", mode: "native-sidecar", reason: "ok" }],
  });
  try {
    const htmlRes = await fetch(`http://127.0.0.1:${ui.port}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("AGY Push 桥"));
    assert.ok(html.includes("本机探测"));
    assert.ok(html.includes("Mesh") && html.includes("工作台"));
    assert.ok(html.includes("实时可唤醒") && html.includes("待命收件箱"));
    assert.ok(html.includes("data-quick-dispatch") && html.includes("mentionText"), "应包含快捷 @ 复制与派发按钮逻辑");
    // 校验内联 script 语法合法（防止模板转义错误）
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, "缺少内联 script");
    assert.doesNotThrow(() => new Function(scriptMatch[1]), "内联 script 语法错误");
    const csrfMatch = /<meta name="mesh-csrf" content="([^"]+)"/.exec(html);
    assert.ok(csrfMatch && csrfMatch[1].length >= 16, "缺少 mesh-csrf meta 令牌");
    const csrf = csrfMatch[1];

    const stRes = await fetch(`http://127.0.0.1:${ui.port}/api/state`);
    const st = await stRes.json();
    assert.equal(st.ok, false);
    assert.equal(st.error, "node offline");
    assert.equal(st.threadMap.demo, "conv-1");

    const prRes = await fetch(`http://127.0.0.1:${ui.port}/api/probe`);
    const pr = await prRes.json();
    assert.equal(pr.ok, true);
    assert.equal(pr.agents[0].mode, "native-sidecar");

    const brRes = await fetch(`http://127.0.0.1:${ui.port}/api/bridges`);
    const br = await brRes.json();
    assert.equal(br.ok, true);
    assert.equal(br.bridges[0].agentId, "gemini:cli");

    // 无 token / 跨站 POST 必须被 403 拒绝
    const badRes = await fetch(`http://127.0.0.1:${ui.port}/api/bridges/toggle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "acp", kind: "gemini", surface: "cli", enabled: false }),
    });
    assert.equal(badRes.status, 403);
    const crossRes = await fetch(`http://127.0.0.1:${ui.port}/api/dispatch`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mesh-token": csrf, "origin": "https://evil.example" },
      body: JSON.stringify({ peer: "local", agent: "gemini:cli", task: "ping" }),
    });
    assert.equal(crossRes.status, 403);

    const tgRes = await fetch(`http://127.0.0.1:${ui.port}/api/bridges/toggle`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mesh-token": csrf },
      body: JSON.stringify({ type: "acp", kind: "gemini", surface: "cli", enabled: false }),
    });
    assert.equal((await tgRes.json()).ok, true);
    assert.equal(toggled[0].enabled, false);

    const dpRes = await fetch(`http://127.0.0.1:${ui.port}/api/dispatch`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mesh-token": csrf },
      body: JSON.stringify({ peer: "local", agent: "gemini:cli", task: "ping" }),
    });
    assert.equal((await dpRes.json()).id, "t-1");
    assert.equal(dispatched[0].agent, "gemini:cli");
  } finally {
    await ui.close();
  }
});

await test("AGY-10 node-router ping → pong", async () => {
  const pingSock = join(dir, "ping.sock");
  const pingNode = createNode({ socketPath: pingSock });
  try {
    const res = await udsRequest({ socketPath: pingSock, message: { type: "ping" } });
    assert.equal(res.ok, true);
    assert.equal(res.type, "pong");
    assert.equal(typeof res.ts, "number");
  } finally {
    await pingNode.close();
  }
});

await test("AGY-11 classifyAgentError + agentHealthView 三层健康态单一真相源", () => {
  const rl = classifyAgentError("Quota exceeded ... retry in 52.4s");
  assert.equal(rl.code, "rate_limit");
  assert.equal(rl.retryAfterSec, 53);
  assert.ok(rl.reason.includes("53s"));
  assert.equal(classifyAgentError("not authenticated").code, "auth");
  assert.equal(classifyAgentError("ACP session/prompt 超时（120ms）").code, "timeout");

  const base = normalizeAgent({
    agentId: "gemini:cli",
    kind: "gemini",
    presence: "connected",
    delivery: "push",
    health: { state: "limited", code: "rate_limit", reason: "限流", retryAfterAt: Date.parse(T0) + 10_000 },
  }, T0);
  const limitedView = agentHealthView(base, at(1000));
  assert.equal(limitedView.state, "limited");
  assert.equal(limitedView.label, "受限");
  assert.equal(agentReadiness(base, at(1000)), "needs_attention");
  // 冷却过期后自动恢复为实时
  const recoveredView = agentHealthView(base, at(11_000));
  assert.equal(recoveredView.state, "realtime");
  assert.equal(recoveredView.label, "实时");
  assert.equal(agentReadiness(base, at(11_000)), "ready");
});

await test("AGY-12 normalizeAgentAlias + applyAgentAliases 保留 defaultLabel 且不改 agentId", () => {
  assert.deepEqual(normalizeAgentAlias(" 小G前端 "), { label: "小G前端" });
  assert.equal(normalizeAgentAlias({ label: "", note: "" }), null);
  const res = applyAgentAliases(
    [{ agentId: "gemini:cli", kind: "gemini", label: "Gemini_cli", stableId: "sid-1" }],
    { "gemini:cli": { label: "小G前端", note: "擅长前端与代码审查" } },
  );
  assert.equal(res[0].agentId, "gemini:cli");
  assert.equal(res[0].stableId, "sid-1");
  assert.equal(res[0].label, "小G前端");
  assert.equal(res[0].defaultLabel, "Gemini_cli");
  assert.equal(res[0].note, "擅长前端与代码审查");
  const cleared = applyAgentAliases(res, {});
  assert.equal(cleared[0].label, "小G前端");
});

await test("AGY-13 Phase C：roles 去重截断 + agentRoutingCard + sanitizeAgentCard", () => {
  assert.ok(DEFAULT_ROLE_PRESETS.includes("前端") && DEFAULT_ROLE_PRESETS.includes("审查"));
  const norm = normalizeAgentAlias({ label: "小G", roles: ["前端", "前端", "审查", "r3", "r4", "r5", "r6", "r7"], note: "主力 UI" });
  assert.equal(norm.roles.length, 6);
  assert.deepEqual(norm.roles.slice(0, 2), ["前端", "审查"]);

  const full = normalizeAgent({ agentId: "gemini:cli", kind: "gemini", presence: "connected", delivery: "push" }, T0);
  const withAlias = applyAgentAliases([full], { "gemini:cli": norm })[0];
  const card = agentRoutingCard(withAlias, at(1000));
  assert.equal(card.readiness, "ready");
  assert.equal(card.health, "realtime");
  assert.equal(card.duplex, "full");
  assert.deepEqual(card.roles.slice(0, 2), ["前端", "审查"]);
  assert.equal(card.note, "主力 UI");

  const san = sanitizeAgentCard([withAlias], "gemini:cli").agents[0];
  assert.equal(san.roles.length, 6);
  assert.equal(san.note, "主力 UI");

  const standby = agentRoutingCard({ agentId: "cursor:desktop", kind: "cursor", presence: "standby", delivery: "poll", lastSeenAt: T0 }, at(1000));
  assert.equal(standby.duplex, "half");
  assert.equal(standby.readiness, "queue_only");
});

rmSync(dir, { recursive: true, force: true });
console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
