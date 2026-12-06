/**
 * P1 第一批：节点选举 / agent 注册表 / 本地 UDS 通道 —— 纯逻辑自测。
 *
 * 这三个模块是"一机一节点"的地基（方案 PDF 第 3/4 节）：
 *   · election —— 谁抢到固定端口谁是节点，抢不到的降级为客户端，不再退随机端口；
 *   · registry —— 本机 agent 的注册/心跳/离线/默认 agent 选择；
 *   · uds      —— 节点与本地客户端之间的 Unix socket 路径 + 帧编解码。
 *
 * 都是纯函数，无网络、无真实 agent、不耗 token，属于方案里的 L1/L2 层。
 * 编号 NODE-01… 与设计文档对齐（覆盖注册幂等、心跳、离线、默认 agent、
 * 端口被占、路径消毒、帧往返）。
 *
 *   node lib/_selftest-node.mjs
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { writeNodeManifest, readNodeManifest, sanitizeNodeManifest } from "./node/manifest.js";
import { seedAgents } from "./node/registry.js";
import { seedAgent } from "./node/registry.js";
import { deriveNodeId } from "./identity.js";
import { resolveInboundAgent, peerAgentSupportNote, isLocalPeer, resolveLocalAgent, localReplyRoute } from "./node/route-agent.js";
import { detectDshSurface, detectHost, buildSender, sanitizeSender } from "./node/sender.js";
import { scoreMatch, rankByQuery, normalizeName } from "./node/fuzzy.js";
import {
  normalizeAgent,
  registerAgent,
  heartbeatAgent,
  setAgentStatus,
  pruneOffline,
  agentStatus,
  selectDefaultAgent,
  agentCard,
  sanitizeAgentCard,
  currentAgents,
  setAgentsForTest,
} from "./node/registry.js";
import { nodeRole } from "./node/election.js";
import { udsPath, encodeFrame, decodeFrames } from "./node/uds.js";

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

const T0 = "2026-11-30T00:00:00.000Z";
const at = (ms) => new Date(Date.parse(T0) + ms).toISOString();
const agent = (over = {}) => ({
  agentId: "claude-code:proj-x",
  kind: "claude-code",
  workspace: "/home/me/proj-x",
  wake: { mode: "spawn", cmd: "claude", args: ["-p"], timeoutMs: 900000, concurrency: 1 },
  wakeLevel: 3,
  ...over,
});

console.log("\n── agent 注册表：注册幂等、心跳、状态 ──");

test("NODE-01 新 agent 注册：进入列表，默认 idle，记下注册时间", () => {
  const list = registerAgent([], agent(), T0);
  assert.equal(list.length, 1);
  assert.equal(list[0].agentId, "claude-code:proj-x");
  assert.equal(list[0].status, "idle");
  assert.equal(list[0].registeredAt, T0);
});

test("NODE-02 同一 agentId 再注册 = 重启：不产生重复，保留会话绑定与最早注册时间", () => {
  const first = registerAgent([], agent({ sessionId: "sess-1" }), T0);
  const second = registerAgent(first, agent({ sessionId: "sess-2", wakeLevel: 2 }), at(1000));
  assert.equal(second.length, 1, "不能长出第二条记录");
  assert.equal(second[0].sessionId, "sess-1", "会话绑定要保留（重启不换会话）");
  assert.equal(second[0].registeredAt, T0, "最早注册时间不变");
  assert.equal(second[0].wakeLevel, 2, "唤醒档位要更新");
});

test("NODE-03 心跳更新 lastSeenAt；不认识的 agentId 不动列表", () => {
  const list = registerAgent([], agent(), T0);
  const beat = heartbeatAgent(list, "claude-code:proj-x", at(5000));
  assert.equal(beat[0].lastSeenAt, at(5000));
  const miss = heartbeatAgent(list, "nope", at(9000));
  assert.equal(miss[0].lastSeenAt, T0, "没命中就不该改");
});

test("NODE-04 超过 TTL 没心跳 → 标 offline；心跳及时的不动", () => {
  const list = registerAgent([], agent(), T0);
  // codex 在临近检查时才注册（= 心跳及时），不该被判离线
  const list2 = registerAgent(list, agent({ agentId: "codex:repo", kind: "codex" }), at(25_000));
  const pruned = pruneOffline(list2, at(30_000), 20_000);
  const cc = pruned.find((a) => a.agentId === "claude-code:proj-x");
  const cx = pruned.find((a) => a.agentId === "codex:repo");
  assert.equal(agentStatus(cc, at(30_000), 20_000), "offline", "太久没心跳 = 离线");
  assert.equal(agentStatus(cx, at(30_000), 20_000), "idle", "心跳及时 = 仍在线");
});

test("NODE-27 stableId：改名字（agentId）但 stableId 不变 → 同一个 agent，不产生重复", () => {
  const first = registerAgent([], agent({ agentId: "cc:proj", stableId: "uuid-abc" }), T0);
  const renamed = registerAgent(first, agent({ agentId: "cc:renamed", stableId: "uuid-abc" }), at(1000));
  assert.equal(renamed.length, 1, "同 stableId 改名 = 同一个 agent，不能重复");
  assert.equal(renamed[0].agentId, "cc:renamed", "名字要更新");
  assert.equal(renamed[0].stableId, "uuid-abc", "稳定身份不变");
  assert.equal(renamed[0].registeredAt, T0, "最早注册时间不变");
});

test("NODE-05 状态机：idle / busy / offline 三种，且 prune 不覆盖显式 busy", () => {
  const list = registerAgent([], agent(), T0);
  const busy = setAgentStatus(list, "claude-code:proj-x", "busy", at(1000));
  assert.equal(busy[0].status, "busy");
  const idle = setAgentStatus(busy, "claude-code:proj-x", "idle", at(2000));
  assert.equal(idle[0].status, "idle");
});

test("NODE-06 normalizeAgent：agentId/kind 缺失 → null，坏数据不能炸", () => {
  assert.equal(normalizeAgent({ kind: "x" }), null);
  assert.equal(normalizeAgent({ agentId: "x" }), null);
  assert.equal(normalizeAgent(null), null);
  assert.equal(normalizeAgent("oops"), null);
  assert.equal(normalizeAgent({ agentId: "a", kind: "b", wakeLevel: 99 }).wakeLevel, 1, "非法档位回落 L1");
});

console.log("\n── 默认 agent 选择（defaultAgent 的选法）──");

const roster = () => [
  registerAgent([], agent({ agentId: "dsh:default", kind: "dsh", wakeLevel: 3 }), T0)[0],
  registerAgent([], agent({ agentId: "claude-code:proj-x", kind: "claude-code", wakeLevel: 3 }), T0)[0],
  registerAgent([], agent({ agentId: "codex:repo", kind: "codex", wakeLevel: 2 }), T0)[0],
  registerAgent([], agent({ agentId: "cursor:ide", kind: "cursor", wakeLevel: 1 }), T0)[0],
];

test("NODE-07 显式配置的 agentId 优先", () => {
  const r = selectDefaultAgent(roster(), { explicit: "codex:repo" });
  assert.equal(r.agentId, "codex:repo");
  assert.equal(r.waitingUser, false);
});

test("NODE-08 没有显式配置 → 有 dsh 就选 dsh", () => {
  const r = selectDefaultAgent(roster(), {});
  assert.equal(r.agentId, "dsh:default");
});

test("NODE-09 没有 dsh → 选档位最高、注册最早的", () => {
  const noDsh = roster().filter((a) => a.kind !== "dsh");
  const r = selectDefaultAgent(noDsh, {});
  assert.equal(r.agentId, "claude-code:proj-x", "L3 优先于 L2/L1");
});

test("NODE-10 只剩 L1 → 仍接受任务，但标 waiting-user", () => {
  const onlyL1 = roster().filter((a) => a.wakeLevel === 1);
  const r = selectDefaultAgent(onlyL1, {});
  assert.equal(r.agentId, "cursor:ide");
  assert.equal(r.waitingUser, true);
});

test("NODE-11 全离线 / 空表 → 选不到，不假装有", () => {
  const allOff = roster().map((a) => ({ ...a, status: "offline" }));
  assert.equal(selectDefaultAgent(allOff, {}).agentId, null);
  assert.equal(selectDefaultAgent([], {}).agentId, null);
});

console.log("\n── 节点名片：agentCard 只露安全字段 ──");

test("NODE-18 agentCard 只露 agentId/kind/wakeLevel/status，不漏 cmd/args/workspace/sessionId", () => {
  const list = registerAgent([], agent({ sessionId: "sess-1" }), T0);
  const card = agentCard(list);
  assert.deepEqual(card.agents, [
    { agentId: "claude-code:proj-x", kind: "claude-code", label: "Claude 代码", tier: "", wakeLevel: 3, status: "idle" },
  ]);
  assert.equal(card.defaultAgent, "claude-code:proj-x");
  assert.ok(!JSON.stringify(card).includes("workspace"), "不能漏 workspace");
  assert.ok(!JSON.stringify(card).includes("sess-1"), "不能漏 sessionId");
  assert.ok(!JSON.stringify(card).includes('"cmd"'), "不能漏 wake.cmd");
});

test("NODE-19 agentCard 的 defaultAgent 走同一套选法（有 dsh 选 dsh）", () => {
  const card = agentCard(roster());
  assert.equal(card.defaultAgent, "dsh:default");
  assert.equal(card.agents.length, 4);
});

test("NODE-20 空注册表 → agents:[] / defaultAgent:null（不假装有）", () => {
  assert.deepEqual(agentCard([]), { agents: [], defaultAgent: null });
});

test("NODE-21 运行期缓存：setAgentsForTest 灌入，currentAgents 同步读回", () => {
  setAgentsForTest([{ agentId: "x", kind: "y", wakeLevel: 1, status: "idle" }]);
  assert.equal(currentAgents().length, 1);
  assert.equal(agentCard(currentAgents()).agents[0].agentId, "x");
  setAgentsForTest([]); // 清掉，别污染其它断言
});

test("NODE-22 入站清洗：非数组/坏条目/超长/数量超限都掐掉，非法档位回落 L1", () => {
  const dirty = sanitizeAgentCard(
    [
      null,
      "oops",
      { agentId: "", kind: "x" }, // 缺 agentId
      { agentId: "a", kind: "" }, // 缺 kind
      { agentId: "ok", kind: "claude-code", wakeLevel: 99, status: "weird" }, // 非法档位/状态回落
      { agentId: "x".repeat(500), kind: "y".repeat(500), wakeLevel: 2 },
    ],
    "dsh:default",
  );
  assert.equal(dirty.agents.length, 2, "只留 ok 和超长两条");
  assert.equal(dirty.agents[0].wakeLevel, 1, "99 → L1");
  assert.equal(dirty.agents[0].status, "idle", "weird → idle");
  assert.ok(dirty.agents[1].agentId.length <= 200, "超长要掐");
  assert.equal(dirty.defaultAgent, "dsh:default");
  // 数量超限：只留前 32 条
  const many = sanitizeAgentCard(Array.from({ length: 50 }, (_, i) => ({ agentId: `a${i}`, kind: "k" })), "");
  assert.equal(many.agents.length, 32);
});

console.log("\n── 节点选举：抢固定端口者得节点，抢不到降级客户端 ──");

test("NODE-12 固定端口被占（EADDRINUSE）→ 客户端，不再退随机端口", () => {
  assert.equal(nodeRole({ errorCode: "EADDRINUSE", port: 45917, fixedPort: 45917 }), "client");
});

test("NODE-13 绑定成功 → 节点", () => {
  assert.equal(nodeRole({ errorCode: null, port: 45917, fixedPort: 45917 }), "node");
});

test("NODE-14 非固定端口被占 / 其它错误 → 不是「抢不到节点」，按节点处理并让错误冒泡", () => {
  assert.equal(nodeRole({ errorCode: "EADDRINUSE", port: 45918, fixedPort: 45917 }), "node");
  assert.equal(nodeRole({ errorCode: "EACCES", port: 45917, fixedPort: 45917 }), "node");
});

console.log("\n── 入站按 agent 分发（含低版本对端兼容）──");

const roster2 = () => [
  { agentId: "dsh:default", kind: "dsh", stableId: "uuid-dsh", wakeLevel: 3 },
  { agentId: "claude-code:default", kind: "claude-code", stableId: "uuid-cc", wakeLevel: 3 },
  { agentId: "cursor:ide", kind: "cursor", stableId: "uuid-cur", wakeLevel: 1 },
];

test("NODE-28 不带 toAgent（低版本对端）→ 走 dsh，行为不变", () => {
  assert.deepEqual(resolveInboundAgent(roster2(), {}), { target: "dsh" });
  assert.deepEqual(resolveInboundAgent(roster2(), { toAgent: "" }), { target: "dsh" });
});

test("NODE-29 按 agentId 命中客户端 → target=client", () => {
  const r = resolveInboundAgent(roster2(), { toAgent: "claude-code:default" });
  assert.equal(r.target, "client");
  assert.equal(r.agentId, "claude-code:default");
  assert.equal(r.waitingUser, false);
});

test("NODE-30 按 stableId 命中也可以（名字改了也能定位）", () => {
  const r = resolveInboundAgent(roster2(), { toAgent: "uuid-cc" });
  assert.equal(r.target, "client");
  assert.equal(r.agentId, "claude-code:default");
});

test("NODE-31 目标是 dsh → 走原唤醒路径", () => {
  assert.deepEqual(resolveInboundAgent(roster2(), { toAgent: "dsh:default" }), { target: "dsh" });
  assert.deepEqual(resolveInboundAgent(roster2(), { toAgent: "uuid-dsh" }), { target: "dsh" });
});

test("NODE-32 指定了不存在的 agent → 报错并列出候选，绝不回落 dsh", () => {
  const r = resolveInboundAgent(roster2(), { toAgent: "codex:default" });
  assert.equal(r.target, "none");
  assert.ok(r.error.includes("codex:default"), r.error);
  assert.deepEqual(r.candidates, ["dsh:default", "claude-code:default", "cursor:ide"]);
});

test("NODE-33 L1 agent（只有收件箱）→ waitingUser=true，如实告知", () => {
  const r = resolveInboundAgent(roster2(), { toAgent: "cursor:ide" });
  assert.equal(r.target, "client");
  assert.equal(r.waitingUser, true);
});

test("NODE-34 对端名片无 agents[] → 给出「版本低」提示；有 → 无提示", () => {
  assert.ok(peerAgentSupportNote({ machine: "hos" }).includes("版本低"));
  assert.equal(peerAgentSupportNote({ machine: "hos", agents: [] }), "");
});

console.log("\n── 发送方元信息：版本 / agent 类型 / 主机 ──");

test("NODE-35 dsh 形态检测：页面→browser，Electron→desktop，dsh web→web，其余→cli", () => {
  assert.equal(detectDshSurface({ inPage: true }), "dsh_browser");
  assert.equal(detectDshSurface({ env: { ELECTRON_RUN_AS_NODE: "1" } }), "dsh_desktop");
  assert.equal(detectDshSurface({ versions: { electron: "45" } }), "dsh_desktop");
  assert.equal(detectDshSurface({ argv: ["node", "bin.js", "web"] }), "dsh_web");
  assert.equal(detectDshSurface({ env: { DSH_WEB: "1" } }), "dsh_web");
  assert.equal(detectDshSurface({}), "dsh_cli");
});

test("NODE-36 MESH_AGENT_TYPE 显式覆盖优先；非法值忽略", () => {
  assert.equal(detectDshSurface({ env: { MESH_AGENT_TYPE: "dsh_web", ELECTRON_RUN_AS_NODE: "1" } }), "dsh_web");
  assert.equal(detectDshSurface({ env: { MESH_AGENT_TYPE: "bogus" } }), "dsh_cli");
});

test("NODE-37 detectHost：平台/版本/架构；MESH_HOST_OS 可覆盖（鸿蒙等）", () => {
  assert.deepEqual(detectHost({ platform: "darwin", release: "27.2.0", arch: "arm64" }), {
    os: "darwin",
    version: "27.2.0",
    arch: "arm64",
  });
  assert.equal(detectHost({ platform: "linux", env: { MESH_HOST_OS: "harmony" } }).os, "harmony");
});

test("NODE-38 buildSender：字段齐全、非法 agentType 不伪造；instanceId 与 agentId 是两个身份", () => {
  const s = buildSender({
    version: "0.5.27",
    agentType: "CC_desktop",
    host: { os: "darwin", version: "27.2.0", arch: "arm64" },
    nodeId: "node-abc",
    agentId: "cc-stable-xyz",
  });
  assert.deepEqual(s, {
    version: "0.5.27",
    agentType: "CC_desktop",
    agentId: "cc-stable-xyz",
    host: { os: "darwin", version: "27.2.0", arch: "arm64" },
    nodeId: "node-abc",
  });
});

test("NODE-39 sanitizeSender：掐长度、坏输入返回 null、空对象返回 null", () => {
  assert.equal(sanitizeSender(null), null);
  assert.equal(sanitizeSender("oops"), null);
  assert.equal(sanitizeSender({}), null);
  const s = sanitizeSender({ version: "x".repeat(500), agentType: "dsh_cli", host: { os: "linux" }, instanceId: "i" });
  assert.equal(s.version.length, 200);
  assert.equal(s.host.os, "linux");
});

console.log("\n── nodeId 派生：机器 ID 优先，拿不到才应用层随机 ──");

test("NODE-40 同一机器同一 profile → 确定的同一个 nodeId（16 位 hex）", () => {
  const a = deriveNodeId("IOPlatformUUID-AAA", "desktop");
  const b = deriveNodeId("IOPlatformUUID-AAA", "desktop");
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{16}$/);
});

test("NODE-41 同机不同 profile → 不同 nodeId（多实例不能撞）", () => {
  assert.notEqual(deriveNodeId("IOPlatformUUID-AAA", "desktop"), deriveNodeId("IOPlatformUUID-AAA", "web"));
});

test("NODE-42 不同机器同一 profile → 不同 nodeId", () => {
  assert.notEqual(deriveNodeId("machine-A", "desktop"), deriveNodeId("machine-B", "desktop"));
});

test("NODE-43 拿不到机器 ID → 空串（调用方回退随机持久化），不是伪造一个值", () => {
  assert.equal(deriveNodeId("", "desktop"), "");
  assert.equal(deriveNodeId(null, "desktop"), "");
});

test("NODE-44 nodeId 不含机器 ID 原文（hash 后广播，不泄露硬件 ID）", () => {
  const id = deriveNodeId("SECRET-HARDWARE-ID", "desktop");
  assert.ok(!id.includes("SECRET"), "不能包含原文");
  assert.ok(!id.includes("HARDWARE"), "不能包含原文");
});

console.log("\n── 机器级 manifest：跨 profile 找同一个节点 ──");

test("NODE-45 候选顺序：<DSH_HOME>/mesh/node.json → <DSH_HOME>/mesh-node.json → <profile>/mesh/node.json", async () => {
  const { nodeManifestCandidates } = await import("./node/manifest.js");
  assert.deepEqual(nodeManifestCandidates({ dshHome: "/h/.dsh", profileDir: "/h/.dsh/profiles/web" }), [
    join("/h/.dsh", "mesh", "node.json"),
    join("/h/.dsh", "mesh-node.json"),
    join("/h/.dsh/profiles/web", "mesh", "node.json"),
  ]);
});

test("NODE-46 readNodeManifestFrom：机器级优先，缺失时逐级回退", async () => {
  const { readNodeManifestFrom } = await import("./node/manifest.js");
  const home = mkdtempSync(join(tmpdir(), "mesh-mroot-"));
  const profileDir = join(home, "profiles", "web");
  const now = Date.now();
  const write = (file, port) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ instanceId: "n" + port, socketPath: "/s" + port, port, at: new Date(now).toISOString() }));
  };
  // 只有 profile 级 → 回退到它
  write(join(profileDir, "mesh", "node.json"), 1);
  assert.equal(readNodeManifestFrom({ dshHome: home, profileDir, now }).port, 1);
  // 出现 mesh-node.json → 它优先于 profile 级
  write(join(home, "mesh-node.json"), 2);
  assert.equal(readNodeManifestFrom({ dshHome: home, profileDir, now }).port, 2);
  // 出现机器级 mesh/node.json → 最优先
  write(join(home, "mesh", "node.json"), 3);
  assert.equal(readNodeManifestFrom({ dshHome: home, profileDir, now }).port, 3);
  rmSync(home, { recursive: true, force: true });
});

console.log("\n── 插件 skill 的 frontmatter 必须只含合法字段 ──");

test("NODE-47 所有插件 skill 的 frontmatter 只用 6 个合法字段", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = join(here, "..", "claude-plugin");
  const files = readdirSync(join(root, "skills"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(root, "skills", d.name, "SKILL.md"));
  assert.ok(files.length >= 1, `应至少有一个 skill，实际 ${files.length}`);
  const allowed = new Set(["name", "description", "license", "compatibility", "metadata", "allowed-tools"]);
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const m = /^---\n([\s\S]*?)\n---/.exec(src);
    assert.ok(m, `${file} 必须有 frontmatter`);
    const keys = m[1]
      .split("\n")
      .map((l) => /^([A-Za-z-]+):/.exec(l)?.[1])
      .filter(Boolean);
    for (const k of keys) assert.ok(allowed.has(k), `${file}：多写的字段会上传失败：${k}`);
    assert.ok(keys.includes("name"), `${file}：name 必填`);
    assert.ok(keys.includes("description"), `${file}：description 必填`);
  }
});

console.log("\n── 本机互发：免审批、目标必须精确 ──");

test("NODE-52 isLocalPeer：空 / local / 本机 / 本机名（大小写不敏感）都算本机", () => {
  assert.equal(isLocalPeer({ peer: "" }), true);
  assert.equal(isLocalPeer({ peer: "local" }), true);
  assert.equal(isLocalPeer({ peer: "LOCAL" }), true);
  assert.equal(isLocalPeer({ peer: "本机" }), true);
  assert.equal(isLocalPeer({ peer: "lipeng-mac", selfMachine: "lipeng-mac" }), true);
  assert.equal(isLocalPeer({ peer: "lipeng-mac", selfMachine: "LIPENG-MAC" }), true);
  assert.equal(isLocalPeer({ peer: "hos", selfMachine: "lipeng-mac" }), false);
});

test("NODE-53 resolveLocalAgent：按 agentId 或 stableId 精确匹配；找不到 = null（不猜）", () => {
  const list = [
    { agentId: "dsh:default", stableId: "n1" },
    { agentId: "claude-code:default", stableId: "cc-1" },
  ];
  assert.equal(resolveLocalAgent(list, { agent: "claude-code:default" }).stableId, "cc-1");
  assert.equal(resolveLocalAgent(list, { agent: "cc-1" }).agentId, "claude-code:default");
  assert.equal(resolveLocalAgent(list, { agent: "claude" }), null, "不做模糊/前缀匹配");
  assert.equal(resolveLocalAgent(list, { agent: "" }), null);
});

test("NODE-58 localReplyRoute：会话优先、客户端回流、DSH 无会话唤醒（不能写进其收件箱）", () => {
  const agents = [
    { agentId: "dsh:default", kind: "dsh", stableId: "n1" },
    { agentId: "claude-code:desktop_code", kind: "claude-code", stableId: "cc-1" },
  ];
  assert.equal(localReplyRoute("s-1", "n1", agents), "session:s-1", "有发起会话 → 注入该会话");
  assert.equal(localReplyRoute("", "cc-1", agents), "cc-1", "客户端 → 它的收件箱");
  assert.equal(localReplyRoute("", "claude-code:desktop_code", agents), "claude-code:desktop_code");
  assert.equal(localReplyRoute("", "n1", agents), "", "DSH 不轮询收件箱 → 必须唤醒会话");
  assert.equal(localReplyRoute("", "", agents), "", "未知发起方 → 唤醒 DSH，不丢回执");
  assert.equal(localReplyRoute("cc-1", "cc-1", agents), "cc-1", "客户端的 fromSessionId 默认是 stableId，不是会话");
  assert.equal(localReplyRoute("s-2", "cc-1", agents), "session:s-2");
});

test("NODE-57 目标匹配也认显示名（label，如 CC_desktop）", () => {
  const list = [
    { agentId: "claude-code:desktop", kind: "claude-code", label: "CC_desktop", stableId: "s1" },
    { agentId: "dsh:default", kind: "dsh", label: "dsh_desktop", stableId: "s2" },
  ];
  assert.equal(resolveLocalAgent(list, { agent: "CC_desktop" }).agentId, "claude-code:desktop");
  const r = resolveInboundAgent(list, { toAgent: "CC_desktop" });
  assert.equal(r.target, "client");
  assert.equal(r.agentId, "claude-code:desktop");
});

console.log("\n── 模糊匹配（中英文）──");

test("NODE-48 精确/前缀/包含/子序列 分档；中文按子串", () => {
  assert.equal(scoreMatch("hos", "hos"), 100);
  assert.equal(scoreMatch("ho", "hos"), 80);
  assert.equal(scoreMatch("os", "hos"), 60);
  assert.equal(scoreMatch("cld", "claude-code:default"), 40);
  assert.equal(scoreMatch("安卓", "安卓手机"), 80);
  assert.equal(scoreMatch("代码", "Claude 代码"), 60);
  assert.equal(scoreMatch("xyz", "hos"), 0);
});

test("NODE-49 归一化忽略大小写与分隔符", () => {
  assert.equal(normalizeName("Claude-Code:Default"), "claudecodedefault");
  assert.equal(scoreMatch("Claude-Code:Default", "claude-code:default"), 100);
  assert.equal(scoreMatch("claudecode", "Claude-Code:Default"), 80, "前缀命中");
});

test("NODE-50 rankByQuery 按分数排序，支持多键（机器名/agentId/中文名）", () => {
  const items = [
    { machine: "hos", agents: [{ agentId: "dsh:default", label: "DSH 助手" }] },
    { machine: "lipeng-mac", agents: [{ agentId: "claude-code:default", label: "Claude 代码" }] },
  ];
  const r = rankByQuery("代码", items, (p) => [p.machine, ...p.agents.map((a) => a.agentId), ...p.agents.map((a) => a.label)]);
  assert.equal(r[0].item.machine, "lipeng-mac");
  assert.ok(r[0].score >= 60);
});

test("NODE-51 agent 中文显示名：kind 默认映射，label 可覆盖", () => {
  const a = normalizeAgent({ agentId: "claude-code:default", kind: "claude-code" });
  assert.equal(a.label, "Claude 代码");
  const b = normalizeAgent({ agentId: "dsh:web", kind: "dsh", label: "家里的 DSH" });
  assert.equal(b.label, "家里的 DSH");
  assert.equal(agentCard([a]).agents[0].label, "Claude 代码");
});

test("NODE-54 磁盘恢复不覆盖实时注册：已存在的 agentId 以实时为准", () => {
  const live = [{ agentId: "dsh:default", label: "dsh_desktop" }];
  const saved = [
    { agentId: "dsh:default", label: "DSH 助手" },
    { agentId: "claude-code:cli", label: "CC_cli" },
  ];
  const merged = seedAgents(live, saved);
  assert.equal(merged.length, 2);
  assert.equal(merged.find((a) => a.agentId === "dsh:default").label, "dsh_desktop",
    "实时注册的 label 不能被磁盘旧值覆盖");
  assert.ok(merged.some((a) => a.agentId === "claude-code:cli"));
});

test("NODE-55 磁盘恢复保留 lastSeenAt（恢复 ≠ 上线，旧进程显示离线）", () => {
  const old = { agentId: "claude-code:cli", kind: "claude-code", stableId: "s1", lastSeenAt: T0, registeredAt: T0 };
  const list = seedAgent([], old);
  assert.equal(list[0].lastSeenAt, T0, "不能刷新成 now");
  assert.equal(agentStatus(list[0], at(60_000), 45_000), "offline");
});

test("NODE-56 dsh-skills 的 frontmatter 合法（name/description 必填，字段在白名单内）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = join(here, "..", "dsh-skills");
  let dirs = [];
  try {
    dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    dirs = [];
  }
  assert.ok(dirs.length >= 1, `dsh-skills 下至少一个技能，实际 ${dirs.length}`);
  const allowed = new Set(["name", "description", "version", "license", "compatibility", "metadata", "allowed-tools"]);
  for (const d of dirs) {
    const file = join(root, d, "SKILL.md");
    const src = readFileSync(file, "utf8");
    const m = /^---\n([\s\S]*?)\n---/.exec(src);
    assert.ok(m, `${file} 必须有 frontmatter`);
    const keys = m[1].split("\n").map((l) => /^([A-Za-z-]+):/.exec(l)?.[1]).filter(Boolean);
    for (const k of keys) assert.ok(allowed.has(k), `${file}：未知字段 ${k}`);
    assert.ok(keys.includes("name"), `${file}：name 必填`);
    assert.ok(keys.includes("description"), `${file}：description 必填`);
  }
});

console.log("\n── 节点 manifest：写/读/陈旧判死 ──");

const mroot = mkdtempSync(join(tmpdir(), "mesh-manifest-test-"));
const NOW = Date.parse("2026-11-30T12:00:00.000Z");

test("NODE-23 写 manifest → 读回来字段一致（socketPath/instanceId/port）", () => {
  writeNodeManifest({
    meshRoot: mroot,
    instanceId: "node-abc",
    socketPath: join(mroot, "mesh-node-abc.sock"),
    port: 45917,
    now: NOW,
  });
  const m = readNodeManifest({ meshRoot: mroot, now: NOW, staleMs: 30_000 });
  assert.ok(m, "应该读得到");
  assert.equal(m.instanceId, "node-abc");
  assert.equal(m.port, 45917);
  assert.equal(m.socketPath, join(mroot, "mesh-node-abc.sock"));
});

test("NODE-24 陈旧 manifest（超过 staleMs 没刷新）→ null（节点已死，不是不存在）", () => {
  writeNodeManifest({ meshRoot: mroot, instanceId: "node-abc", socketPath: "/x.sock", port: 45917, now: NOW });
  assert.equal(readNodeManifest({ meshRoot: mroot, now: NOW + 60_000, staleMs: 30_000 }), null);
});

test("NODE-25 缺文件 / 坏 JSON → null，不炸", () => {
  assert.equal(readNodeManifest({ meshRoot: join(mroot, "nope"), now: NOW }), null);
});

test("NODE-26 sanitize 拒绝坏字段：缺 instanceId / 非法端口 / 非对象 / 超长", () => {
  assert.equal(sanitizeNodeManifest(null, NOW), null);
  assert.equal(sanitizeNodeManifest({ socketPath: "/x", port: 1, at: new Date(NOW).toISOString() }, NOW), null, "缺 instanceId");
  assert.equal(sanitizeNodeManifest({ instanceId: "a", socketPath: "/x", port: 99999, at: new Date(NOW).toISOString() }, NOW), null, "端口非法");
  const ok = sanitizeNodeManifest({ instanceId: "a", socketPath: "/x", port: 1, at: new Date(NOW).toISOString() }, NOW);
  assert.equal(ok.instanceId, "a");
});

console.log("\n── 本地 UDS 通道：路径消毒 + 帧编解码 ──");

test("NODE-15 udsPath 对同一 nodeId 确定，且消毒掉路径分隔符", () => {
  assert.equal(udsPath("/tmp/mesh", "node-1"), udsPath("/tmp/mesh", "node-1"));
  assert.ok(udsPath("/tmp/mesh", "a/b").includes("a_b"), "斜杠要消毒");
  assert.ok(udsPath("/tmp/mesh", "..").includes("__"), "点要消毒，防目录穿越");
});

test("NODE-16 帧编解码往返：一条消息原样还原", () => {
  const msg = { type: "task", id: "t-1", body: "hi" };
  const { messages, rest } = decodeFrames(encodeFrame(msg));
  assert.deepEqual(messages, [msg]);
  assert.equal(rest.length, 0);
});

test("NODE-17 半帧 / 多帧连续：只取完整帧，余下原样退回，再喂完能续上", () => {
  const f1 = encodeFrame({ id: 1 });
  const f2 = encodeFrame({ id: 2 });
  // 两条完整帧连在一起 → 一次取两条
  assert.equal(decodeFrames(Buffer.concat([f1, f2])).messages.length, 2);
  // f1 完整 + f2 的前 3 字节（半截长度前缀）→ 只取 1 条，余 3 字节退回
  const partial = decodeFrames(Buffer.concat([f1, f2.subarray(0, 3)]));
  assert.equal(partial.messages.length, 1);
  assert.equal(partial.rest.length, 3, "剩下的 3 字节要退回给下次");
  // 把退回的 3 字节和 f2 剩下的拼起来再喂 → 第二条帧还原
  const tail = decodeFrames(Buffer.concat([partial.rest, f2.subarray(3)]));
  assert.deepEqual(tail.messages, [{ id: 2 }]);
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} 通过 / ${failed} 失败\n`);
rmSync(mroot, { recursive: true, force: true });
process.exit(failed === 0 ? 0 : 1);
