/**
 * 兼容级判定：按**字段**而不是版本号，出站裁剪、入站兜底。
 */
import { strict as assert } from "node:assert";
import { peerCompat, outboundForPeer, inboundFromPeer, withDefaultAgent } from "./compat.js";
import { agentRoutingCard } from "./node/registry.js";

let passed = 0, failed = 0;
const check = (name, fn) => {
  try { fn(); passed += 1; console.log("  ✓ " + name); }
  catch (err) { failed += 1; console.log("  ✗ " + name + "\n      " + String(err?.message ?? err)); }
};

check("老对端（无 endpoints/agents）判为 legacy", () => {
  const c = peerCompat({ machine: "梁璐", version: "0.5.27", host: "192.168.110.96", port: 45917 });
  assert.equal(c.level, "legacy");
  assert.equal(c.legacy, true);
});

check("新对端/版本未知判 modern；明确 <0.5.28 才 legacy", () => {
  assert.equal(peerCompat({ agents: [{ agentId: "a" }], endpoints: { lan: {} }, version: "0.5.30" }).level, "modern");
  assert.equal(peerCompat({ machine: "manual", version: "manual" }).level, "modern");
  assert.equal(peerCompat({ machine: "x", version: "0.5.27" }).level, "legacy");
  assert.equal(peerCompat({ machine: "x", version: "0.5.28" }).level, "modern");
});

check("出站给老对端：剥掉 agent/session 字段，保留 content/reply 字段", () => {
  const { input, stripped } = outboundForPeer({ machine: "梁璐", version: "0.5.27" }, {
    task: "干活", thread: "t1", answers: "t-1", human: true, toAgent: "cc:x",
    toSessionId: "s", fromSessionId: "s", fromTurnId: "1", newSession: true, workspace: "/x",
  });
  assert.equal(input.task, "干活");
  assert.equal(input.thread, "t1");
  assert.equal(input.answers, "t-1");
  assert.equal(input.toAgent, undefined);
  assert.equal(input.toSessionId, undefined);
  assert.ok(stripped.includes("toAgent"));
});

check("出站给新对端：字段原样保留", () => {
  const peer = { agents: [{ agentId: "a" }], endpoints: { lan: {} } };
  const { input, stripped } = outboundForPeer(peer, { toAgent: "a", toSessionId: "s" });
  assert.equal(input.toAgent, "a");
  assert.equal(stripped.length, 0);
});

check("入站缺 toAgent → 默认 dsh:default，且标 legacy", () => {
  const r = inboundFromPeer({ task: "x" }, "dsh:default");
  assert.equal(r.toAgent, "dsh:default");
  assert.equal(r.legacy, true);
  const r2 = inboundFromPeer({ toAgent: "cc:a", fromAgent: "dsh:default" });
  assert.equal(r2.toAgent, "cc:a");
  assert.equal(r2.legacy, false);
});

check("旧版对端默认 agent 按全双工（ready/full）兼容展示", () => {
  const p = withDefaultAgent({ machine: "hos", version: "0.5.27" });
  assert.equal(p.legacyAgentDefault, true);
  assert.equal(p.agents[0].agentId, "dsh:default");
  const card = agentRoutingCard(p.agents[0]);
  assert.equal(card.readiness, "ready");
  assert.equal(card.duplex, "full");
  assert.equal(card.health, "realtime");
});

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
