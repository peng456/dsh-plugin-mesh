/**
 * 「陌生设备首次派活要确认」的自测。
 *
 * 这道闸现在是配置项 `requireApproval`（默认 true，见 lib/index.js）。这里测的是
 * 纯函数 `needsApproval` 本身，`enabled` 由调用方决定：系统级默认开、可设 false
 * 关掉。判错的后果是静默的：界面上写着"默认问"，实际上陌生机器照样派活；或者
 * 反过来，明明关了闸却把陌生机器挂起。所以用断言盯死这几件事：
 *   · enabled 不为 true = 不拦（纯函数默认关，调用方显式传 config.requireApproval）
 *   · 只有 enabled: true 才拦
 *   · 允许过一台，就只放行这一台（按机器名或地址命中）
 *   · 配对码开启时不重复问（它是更强的信任动作）
 *   · 撤销之后立刻重新拦
 *   · 坏数据（字符串、null、缺字段）不能把闸门炸开
 *
 *   node lib/_selftest-approval.mjs
 */
import { strict as assert } from "node:assert";
import {
  replySessionIds,
  MAX_APPROVED_PEERS,
  approvePeer,
  isApproved,
  isReplyToOutbound,
  needsApproval,
  needsApprovalFor,
  normalizeApproved,
  peerOfTask,
  resolveApprovalPolicy,
  revokePeer,
  sanitizeApprovalPolicy,
} from "./approval.js";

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

const taskFrom = (machine, address = "") => ({
  id: "t-1",
  from: `${machine}/peng`,
  fromMachine: machine,
  task: "报一下系统负载",
  sourceAddress: address,
});

console.log("\n── enabled 决定拦不拦：纯函数默认关，系统级默认开（requireApproval）──");

test("不传 enabled → 不拦（默认关，装上就能直接派活）", () => {
  const peer = peerOfTask(taskFrom("陌生机"));
  assert.equal(needsApproval({ approved: [], peer }), false);
});

test("enabled: false → 不拦", () => {
  const peer = peerOfTask(taskFrom("陌生机"));
  assert.equal(needsApproval({ enabled: false, approved: [], peer }), false);
});

test("enabled: true 才拦", () => {
  const peer = peerOfTask(taskFrom("陌生机"));
  assert.equal(needsApproval({ enabled: true, approved: [], peer }), true);
});

test("配对码已开启 → 不再重复问（配对码是更强的信任动作）", () => {
  const peer = peerOfTask(taskFrom("陌生机"));
  assert.equal(needsApproval({ enabled: true, approved: [], peer, pairingRequired: true }), false);
});

console.log("\n── 允许过的机器要记住，且只记这一台 ──");

test("开了闸之后：允许 A，A 免问、B 仍然要问", () => {
  const a = peerOfTask(taskFrom("A机"));
  const b = peerOfTask(taskFrom("B机"));
  const approved = approvePeer([], a, "2026-01-01T00:00:00.000Z");
  assert.equal(needsApproval({ enabled: true, approved, peer: a }), false);
  assert.equal(needsApproval({ enabled: true, approved, peer: b }), true);
});

test("机器名大小写不敏感（Windows 上尤其重要）", () => {
  const approved = approvePeer([], peerOfTask(taskFrom("DESKTOP-ABC")));
  assert.equal(isApproved(approved, peerOfTask(taskFrom("desktop-abc"))), true);
});

test("只给了地址的对端也能被记住（旧版本对端）", () => {
  // "unknown" 是老对端的占位符，不能当成一台叫 unknown 的机器
  const peer = peerOfTask({ from: "unknown", sourceAddress: "192.168.1.9" });
  assert.equal(peer.machine, "");
  const approved = approvePeer([], peer);
  assert.equal(isApproved(approved, { machine: "", address: "192.168.1.9" }), true);
  // 另一个地址不能被顺带放行
  assert.equal(isApproved(approved, { machine: "", address: "192.168.1.10" }), false);
});

test("有机器名就只认机器名 —— 不能因为地址相同就放行另一台（tailnet 反代下都是 127.0.0.1）", () => {
  const a = peerOfTask({ fromMachine: "A机", sourceAddress: "127.0.0.1" });
  const approved = approvePeer([], a);
  const b = peerOfTask({ fromMachine: "B机", sourceAddress: "127.0.0.1" });
  assert.equal(isApproved(approved, b), false);
});

test("重复允许同一台机器 → 幂等，不会长出两条记录", () => {
  const a = peerOfTask(taskFrom("A机"));
  const once = approvePeer([], a);
  const twice = approvePeer(once, a);
  assert.equal(twice.length, 1);
});

test("撤销之后立刻重新拦", () => {
  const a = peerOfTask(taskFrom("A机"));
  const approved = approvePeer([], a);
  const revoked = revokePeer(approved, "a机");
  assert.equal(needsApproval({ enabled: true, approved: revoked, peer: a }), true);
});

console.log("\n── 坏数据不能把闸门炸开 ──");

test("approvedPeers 是 null / 字符串 / 混入坏条目 → 归一化成空或只留好条目", () => {
  assert.deepEqual(normalizeApproved(null), []);
  assert.deepEqual(normalizeApproved("oops"), []);
  assert.deepEqual(normalizeApproved([null, 1, "x", {}, { machine: "ok" }]).length, 1);
});

test("开了闸时，认不出是谁的对端 → 必须问（不能因为认不出来就放行）", () => {
  const peer = peerOfTask({ from: "", sourceAddress: "" });
  assert.equal(needsApproval({ enabled: true, approved: [], peer }), true);
});

test("批准记录有上限，不会无限增长", () => {
  let list = [];
  for (let i = 0; i < MAX_APPROVED_PEERS + 10; i += 1) list = approvePeer(list, { machine: `m${i}`, address: "" });
  assert.equal(list.length, MAX_APPROVED_PEERS);
  // 最新的那台必须在，最旧的被挤掉
  assert.equal(isApproved(list, { machine: `m${MAX_APPROVED_PEERS + 9}`, address: "" }), true);
  assert.equal(isApproved(list, { machine: "m0", address: "" }), false);
});

console.log("\n── peerOfTask：机器名优先，地址兜底 ──");

test("优先用 fromMachine，不用 from 里拼出来的前缀", () => {
  const p = peerOfTask({ from: "旧名字/peng", fromMachine: "新名字", sourceAddress: "10.0.0.5" });
  assert.equal(p.machine, "新名字");
});

test("fromMachine 缺失时回退 from 的机器名部分", () => {
  assert.equal(peerOfTask({ from: "hos/peng" }).machine, "hos");
});

console.log("\n── 回执必须绕过闸门（否则结果永远回不来）──");

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const fresh = (extra = {}) => ({ toMachine: "hos", thread: "build-1", at: new Date(NOW - 60_000).toISOString(), ...extra });

test("同一台机器 + 同一 thread 的回执 → 是回执", () => {
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1" }, [fresh()], NOW), true);
});

test("对端声明了 answers → 按 id 精确认领（同一个 thread 的第 2 轮也是回执）", () => {
  const out = [fresh({ id: "t-1" }), fresh({ id: "t-2" })];
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1", answers: "t-2" }, out, NOW), true);
  // 声明的 id 不是发给这台机器的 → 不认（不能让陌生机器借一个 id 绕过闸门）
  assert.equal(isReplyToOutbound({ fromMachine: "evilbox", thread: "build-1", answers: "t-2" }, out, NOW), false);
});

test("同一 thread 上已认领过的派发 → 第 2 条不再是回执（D-001 / #33）", () => {
  const out = [fresh({ replyAt: new Date(NOW - 30_000).toISOString() })];
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1" }, out, NOW), false);
});

test("我方自己发出去的回执不参与认领（它不期待别人再回一条）", () => {
  const out = [fresh({ answers: "t-0" })];
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1" }, out, NOW), false);
});

test("超过认领窗口的旧派发 → 不再认领（否则它会永远吃掉同 thread 的新任务）", () => {
  const stale = fresh({ at: new Date(NOW - 2 * 3600_000).toISOString() });
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1" }, [stale], NOW), false);
});

test("nodeId 优先：机器名改了，但 nodeId 对得上 → 仍是回执", () => {
  const out = [fresh({ id: "t-1", toNodeId: "node-aaa" })];
  // 对端改名 rename 了，但 nodeId 不变
  assert.equal(isReplyToOutbound({ fromMachine: "renamed", fromNodeId: "node-aaa", thread: "build-1" }, out, NOW), true);
});

test("nodeId 优先：机器名相同但 nodeId 不同（同机多实例）→ 不是回执", () => {
  const out = [fresh({ id: "t-1", toNodeId: "node-aaa" })];
  assert.equal(isReplyToOutbound({ fromMachine: "hos", fromNodeId: "node-bbb", thread: "build-1" }, out, NOW), false);
});

test("老对端不带 nodeId → 退回机器名认领（兼容）", () => {
  const out = [fresh({ id: "t-1", toNodeId: "node-aaa" })];
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-1" }, out, NOW), true);
});

test("中间版本把身份放在顶层 instanceId → 也认（兜底兼容）", () => {
  const out = [fresh({ id: "t-1", toNodeId: "node-aaa" })];
  assert.equal(isReplyToOutbound({ fromMachine: "renamed", instanceId: "node-aaa", thread: "build-1" }, out, NOW), true);
  assert.equal(isReplyToOutbound({ fromMachine: "hos", instanceId: "node-bbb", thread: "build-1" }, out, NOW), false);
});

test("换一台机器或换一个 thread → 不是回执（不能借旧 thread 名绕过）", () => {
  const out = [fresh()];
  assert.equal(isReplyToOutbound({ fromMachine: "evilbox", thread: "build-1" }, out, NOW), false);
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "build-2" }, out, NOW), false);
});

test("没有 thread / 没有机器名 / outbound 不是数组 → 都不是回执", () => {
  assert.equal(isReplyToOutbound({ fromMachine: "hos" }, [fresh({ thread: "" })], NOW), false);
  assert.equal(isReplyToOutbound({ thread: "x" }, [fresh({ thread: "x" })], NOW), false);
  assert.equal(isReplyToOutbound({ fromMachine: "hos", thread: "x" }, null, NOW), false);
});

console.log("\n── 两级审批策略：默认允许；整体开 = 每个都要允许 ──");

const P = (raw) => sanitizeApprovalPolicy(raw);
const peer = { machine: "hos", address: "" };

test("默认（无策略）→ 允许，不弹确认", () => {
  assert.equal(needsApprovalFor({ policy: P(null), peer }), false);
});

test("节点级 ask → 要允许；该设备已批准过 → 不再问", () => {
  const policy = P({ mode: "ask" });
  assert.equal(needsApprovalFor({ policy, peer }), true);
  const approved = approvePeer([], peer);
  assert.equal(needsApprovalFor({ policy, peer, approved }), false);
});

test("agent 整体级 ask → 每一个都要允许（单设备 allow 不豁免）", () => {
  const policy = P({ agents: { "dsh:default": { mode: "ask", peers: { hos: "allow" } } } });
  assert.equal(needsApprovalFor({ policy, agentId: "dsh:default", peer }), true);
});

test("agent 整体级 allow → 不问，即使节点级是 ask", () => {
  const policy = P({ mode: "ask", agents: { "claude-code:default": { mode: "allow" } } });
  assert.equal(needsApprovalFor({ policy, agentId: "claude-code:default", peer }), false);
  assert.equal(needsApprovalFor({ policy, agentId: "dsh:default", peer }), true);
});

test("节点级 allow（默认）+ 单设备设为 ask → 只问这一台", () => {
  const policy = P({ agents: { "dsh:default": { mode: "inherit", peers: { hos: "ask" } } } });
  assert.equal(needsApprovalFor({ policy, agentId: "dsh:default", peer }), true);
  assert.equal(needsApprovalFor({ policy, agentId: "dsh:default", peer: { machine: "other" } }), false);
});

test("配置 requireApproval: true 钉死节点级 ask；false 放行", () => {
  assert.equal(resolveApprovalPolicy({ config: { requireApproval: true }, state: {} }).mode, "ask");
  assert.equal(resolveApprovalPolicy({ config: { requireApproval: false }, state: { approval: { mode: "ask" } } }).mode, "allow");
});

test("配对码开启时永远不问（更强的信任动作）", () => {
  const policy = P({ mode: "ask" });
  assert.equal(needsApprovalFor({ policy, peer, pairingRequired: true }), false);
});

test("节点级单设备设置：只问这一台（面板设备列表开关）", () => {
  const policy = P({ peers: { hos: "ask" } });
  assert.equal(needsApprovalFor({ policy, agentId: "dsh:default", peer }), true);
  assert.equal(needsApprovalFor({ policy, agentId: "dsh:default", peer: { machine: "other" } }), false);
  // agent 级 allow 优先于节点级单设备
  const p2 = P({ peers: { hos: "ask" }, agents: { "dsh:default": { mode: "allow" } } });
  assert.equal(needsApprovalFor({ policy: p2, agentId: "dsh:default", peer }), false);
});

test("坏策略数据不放宽闸门：字符串/数组/未知值都回落默认 allow，且不崩", () => {
  assert.equal(sanitizeApprovalPolicy("oops").mode, "allow");
  assert.equal(sanitizeApprovalPolicy([1, 2]).mode, "allow");
  const weird = sanitizeApprovalPolicy({ mode: "banana", agents: { x: { mode: "??", peers: { y: "banana" } } } });
  assert.equal(weird.mode, "allow");
  assert.equal(weird.agents.x.mode, "inherit");
  assert.deepEqual(weird.agents.x.peers, {});
});

console.log("\n── 会话级寻址：回执把会话 id 换回来 ──");

test("原消息 from=A → to=B；回执 from=B → to=A", () => {
  assert.deepEqual(replySessionIds({ fromSessionId: "A", toSessionId: "B" }), {
    fromSessionId: "B",
    toSessionId: "A",
  });
});

test("没指定对端会话（to 为空）→ 回执 to 仍指回 A，from 留空由调用方决定", () => {
  assert.deepEqual(replySessionIds({ fromSessionId: "A", toSessionId: "" }), {
    fromSessionId: "",
    toSessionId: "A",
  });
});

test("入站记录缺字段/坏数据 → 空串，不崩、不猜", () => {
  assert.deepEqual(replySessionIds({}), { fromSessionId: "", toSessionId: "" });
  assert.deepEqual(replySessionIds(null), { fromSessionId: "", toSessionId: "" });
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed === 0 ? 0 : 1);
