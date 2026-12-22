/**
 * 对话右侧 · Mesh 会话页签（client.js 的 MeshSessionTab）自测。
 *
 * 纯数据断言（会话过滤 / 可派发目标 / 页签定义）+ 一次最小渲染冒烟。
 *   node lib/_selftest-mesh-session-tab.mjs
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const BUNDLE = join(HERE, "..", "client", "client.js");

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

const react = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState: (v) => [typeof v === "function" ? v() : v, () => {}],
  useEffect: () => {},
  useMemo: (f) => f(),
  useCallback: (f) => f,
  useRef: (v) => ({ current: v }),
  Fragment: Symbol("Fragment"),
};

function propsFor(node) {
  const kids = node.children && node.children.length ? (node.children.length === 1 ? node.children[0] : node.children) : undefined;
  return kids === undefined ? node.props : { ...node.props, children: kids };
}

function textOf(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const c of node) textOf(c, out);
    return out;
  }
  if (typeof node === "object") {
    if (typeof node.type === "function") {
      textOf(node.type(propsFor(node)), out);
      return out;
    }
    textOf(node.children, out);
    const kids = node.props && node.props.children;
    if (kids !== undefined) textOf(kids, out);
    return out;
  }
  return out;
}

function walk(node, fn) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) return node.forEach((n) => walk(n, fn));
  if (typeof node.type === "function") return walk(node.type(propsFor(node)), fn);
  fn(node);
  walk(node.children, fn);
  if (node.props && node.props.children !== undefined) walk(node.props.children, fn);
}

let captured = null;
globalThis.window = {
  __ModuleLoader__: {
    load: (entry) => {
      captured = entry;
    },
  },
};
const source = readFileSync(BUNDLE, "utf8");
new Function("window", `${source}\n`)(globalThis.window);
const mod = captured.factory((name) => {
  if (name === "react") return react;
  throw new Error(`未预期的依赖：${name}`);
});
const {
  MeshSessionTab,
  SessionFlowDiagram,
  meshSessionTabDefinition,
  meshSessionTargets,
  meshSessionSummary,
  meshTaskInSession,
  sessionFlowModel,
  sessionFlowStages,
  sessionFlowTone,
} = mod.__test;

const NOW = new Date().toISOString();
const STATE = {
  inbound: [
    { id: "in1", from: "box/u", fromMachine: "box", task: "hello", toSessionId: "ses_1", receivedAt: NOW, status: "accepted" },
    { id: "in2", from: "box/u", fromMachine: "box", task: "other", toSessionId: "ses_2", receivedAt: NOW, status: "accepted" },
    { id: "in3", from: "box/u", fromMachine: "box", task: "via from", fromSessionId: "ses_1", receivedAt: NOW, status: "accepted" },
  ],
  outbound: [
    { id: "out1", toMachine: "box", task: "do it", fromSessionId: "ses_1", at: NOW, ok: true, status: 200 },
    { id: "out2", toMachine: "box", task: "waiting", originSession: "ses_1", at: NOW, ok: true, status: 202, remoteStatus: "needs-approval" },
    { id: "out3", toMachine: "box", task: "else", fromSessionId: "ses_2", at: NOW, ok: true, status: 200 },
  ],
  approvals: [{ id: "ap1", from: "stranger", task: "approve me" }],
  localAgents: [
    { agentId: "dsh:default", label: "DSH 助手", kind: "dsh", status: "idle", delivery: "push" },
    { agentId: "codex:desktop", label: "Codex", kind: "codex", status: "idle", delivery: "poll" },
    { agentId: "gone:x", label: "Gone", kind: "x", status: "offline" },
  ],
  peers: [
    { id: "p1", machine: "box", online: true, agents: [{ agentId: "codex:desktop", label: "Codex" }] },
    { id: "p2", machine: "oldbox", online: true, agents: [] },
    { id: "p3", machine: "far", online: false, agents: [{ agentId: "z:y", label: "Far" }] },
  ],
};

test("meshTaskInSession 认 toSessionId / fromSessionId / originSession，空 sid 不命中", () => {
  assert.ok(meshTaskInSession({ toSessionId: "ses_1" }, "ses_1"));
  assert.ok(meshTaskInSession({ fromSessionId: "ses_1" }, "ses_1"));
  assert.ok(meshTaskInSession({ originSession: "ses_1" }, "ses_1"));
  assert.ok(meshTaskInSession({ raw: { toSessionId: "ses_1" } }, "ses_1"), "taskList 包装后的 raw 也能认");
  assert.ok(!meshTaskInSession({ toSessionId: "ses_2" }, "ses_1"));
  assert.ok(!meshTaskInSession({}, "ses_1"));
  assert.ok(!meshTaskInSession({ toSessionId: "ses_1" }, ""));
});

test("meshSessionSummary 只留本会话的 inbound/outbound，并带出待处理", () => {
  const sum = meshSessionSummary(STATE, "ses_1");
  const ids = sum.tasks.map((t) => t.id).sort();
  assert.deepEqual(ids, ["in1", "in3", "out1", "out2"], JSON.stringify(ids));
  assert.equal(sum.approvals.length, 1);
  assert.equal(sum.waitingOut.length, 1);
  assert.equal(sum.waitingOut[0].id, "out2");
  const empty = meshSessionSummary(STATE, "ses_none");
  assert.equal(empty.tasks.length, 0);
  assert.equal(empty.waitingOut.length, 0);
});

test("meshSessionTargets 只列在线本机 agent + 在线对端（含 agent 级）", () => {
  const targets = meshSessionTargets(STATE);
  const values = targets.map((t) => t.value);
  assert.ok(values.includes("local|dsh:default"), JSON.stringify(values));
  assert.ok(values.includes("local|codex:desktop"));
  assert.ok(!values.some((v) => v.includes("gone:x")), "offline agent 不应可选");
  assert.ok(values.includes("peer|box|codex:desktop"), "对端上报的 agent 行");
  assert.ok(values.includes("peer|oldbox|"), "旧版对端一行默认 agent");
  assert.ok(!values.some((v) => v.includes("far")), "离线对端不应可选");
});

test("sessionFlowModel：按目标归并泳道、给每条任务算阶段与色调", () => {
  const flow = sessionFlowModel(STATE, "ses_1");
  assert.equal(flow.tasks.length, 4);
  assert.equal(flow.lanes.length, 1, JSON.stringify(flow.lanes));
  assert.equal(flow.lanes[0].machine, "box");
  assert.equal(flow.lanes[0].count, 4);
  const byId = new Map(flow.tasks.map((t) => [t.id, t]));
  assert.deepEqual(byId.get("out1").stages.map((s) => s.state), ["done", "done", "todo", "todo"]);
  assert.equal(byId.get("out1").tone, "accent");
  assert.equal(byId.get("out2").tone, "warn");
  assert.equal(byId.get("out2").stages[2].state, "warn", "等对端确认 → 受理阶段标 warn");
  assert.equal(byId.get("in1").stages[0].state, "done");
  assert.equal(byId.get("in1").stages[1].state, "todo", "accepted 还没路由");
});

test("sessionFlowModel：回执（replyAt / answers）把阶段推满、色调转 ok", () => {
  const withReply = {
    ...STATE,
    inbound: [
      ...STATE.inbound,
      { id: "in-reply", fromMachine: "box", task: "回复", answers: "out2", toSessionId: "ses_1", receivedAt: NOW, status: "injected-thread-session" },
    ],
    outbound: STATE.outbound.map((t) =>
      t.id === "out1" ? { ...t, remoteStatus: "accepted", replyAt: NOW } : t,
    ),
  };
  const flow = sessionFlowModel(withReply, "ses_1");
  const out1 = flow.tasks.find((t) => t.id === "out1");
  assert.equal(out1.tone, "ok");
  assert.deepEqual(out1.stages.map((s) => s.state), ["done", "done", "done", "done"]);
  const out2 = flow.tasks.find((t) => t.id === "out2");
  assert.equal(out2.tone, "ok", "answers 指到 out2 → 视为已回执");
  assert.equal(out2.stages[3].state, "done");
  const inReply = flow.tasks.find((t) => t.id === "in-reply");
  assert.equal(inReply.stages[1].state, "done");
  assert.equal(inReply.stages[2].state, "done", "injected-* → 已入会话");
});

test("sessionFlowModel：失败/拒绝的色调与阶段", () => {
  const failed = {
    ...STATE,
    outbound: [
      ...STATE.outbound,
      { id: "out-fail", toMachine: "box", task: "失败", fromSessionId: "ses_1", at: NOW, ok: false, status: 500 },
    ],
    inbound: [...STATE.inbound, { id: "in-rej", fromMachine: "box", task: "拒绝", toSessionId: "ses_1", receivedAt: NOW, status: "rejected" }],
  };
  const flow = sessionFlowModel(failed, "ses_1");
  const f = flow.tasks.find((t) => t.id === "out-fail");
  assert.equal(f.tone, "err");
  assert.equal(f.stages[1].state, "fail");
  const r = flow.tasks.find((t) => t.id === "in-rej");
  assert.equal(r.tone, "err");
  assert.equal(r.stages[1].state, "fail");
});

test("SessionFlowDiagram 渲染：SVG 有边/节点，详情有阶段条与任务文字", () => {
  const flow = sessionFlowModel(STATE, "ses_1");
  const tree = SessionFlowDiagram({ flow, selected: flow.tasks.find((t) => t.id === "out1"), onSelect: () => {}, now: Date.now() });
  const txt = textOf(tree).join(" ");
  assert.ok(txt.includes("本会话"), txt);
  assert.ok(txt.includes("box"), "泳道节点显示机器名");
  assert.ok(txt.includes("派发") && txt.includes("回执"), "阶段条有标签");
  let svgCount = 0;
  let edgeCount = 0;
  walk(tree, (node) => {
    if (node.type === "svg") svgCount += 1;
    if (String(node.props && node.props.className || "").includes("mesh-flow-edge ")) edgeCount += 1;
  });
  assert.equal(svgCount, 1);
  assert.equal(edgeCount, 4, "每条任务一条边");
});

test("页签定义：id/kind/builtin/title + guide 入口（order 40）", () => {
  const def = meshSessionTabDefinition();
  assert.equal(def.id, "dsh-plugin-mesh/mesh-session");
  assert.equal(def.kind, "meshSession");
  assert.equal(def.priority, "builtin");
  assert.equal(def.title(), "Mesh 会话");
  assert.ok(Array.isArray(def.guide) && def.guide.length === 1);
  assert.equal(def.guide[0].order, 40);
  assert.ok(String(def.guide[0].description()).includes("快速派发"));
});

test("MeshSessionTab 空状态也能渲染骨架（不崩、有标题/分区）", () => {
  const tree = MeshSessionTab({ sessionId: "ses_1" });
  const txt = textOf(tree).join(" ");
  assert.ok(txt.includes("Mesh 会话"), txt);
  assert.ok(txt.includes("本会话任务"), txt);
  assert.ok(txt.includes("快速派发"), txt);
  assert.ok(txt.includes("读取中"), "state 未到时应显示读取中");
});

test("宿主源码接线：sidebarRightTabs 注册 + 页签 body slot + local-send 路由", () => {
  const host = readFileSync(join(HERE, "..", "lib", "index.js"), "utf8");
  assert.ok(source.includes('ctx.inject(["slots", "sidebarRightTabs"], registerMeshRightTab)'), "应等可选服务 sidebarRightTabs 就绪后再注册");
  assert.ok(source.includes("rightTabs.register(meshSessionTabDefinition())"), "应注册右侧页签类型");
  assert.ok(source.includes('name: "sidebar.right.pane.tab", key: MESH_SESSION_TAB_ID'), "应注册页签 body slot");
  assert.ok(host.includes('post("/mesh/api/local-send"'), "应有本机 agent 快速派发接口");
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
