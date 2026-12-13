/**
 * 状态页自测：纯函数（回环判定、数据整形）+ 页面本身的安全边界。
 *
 * 为什么单独测：/mesh/v1/ui 是 public 路由里唯一的例外（靠处理函数里的
 * 回环判定兜底）。判定写错 = 把任务正文暴露给整个局域网，而且**不会报错**。
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { UI_HTML, buildUiData, isLoopbackAddress } from "./ui-page.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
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

console.log("");
console.log("── 回环判定：只有 127.x / ::1 放行，其它一律 false ──");

test("127.0.0.1 / ::1 / IPv4-mapped 都算回环", () => {
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("127.1.2.3"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
});

test("局域网地址 / 空值不是回环（fail-closed）", () => {
  for (const a of ["192.168.1.9", "10.0.0.5", "100.67.63.95", "0.0.0.0", "", "  ", undefined, null, "localhost"]) {
    assert.equal(isLoopbackAddress(a), false, String(a));
  }
});

console.log("");
console.log("── 数据整形：只带页面需要的字段，正文裁剪 ──");

test("长正文被裁剪，字段名与页面约定一致", () => {
  const d = buildUiData({
    self: { version: "0.5.69", machine: "mac", instanceId: "n1", host: "1.2.3.4", port: 45917 },
    inbound: [{ id: "t1", task: "x".repeat(500), status: "accepted", from: "peer" }],
    outbound: [],
    agents: [{ agentId: "a:1", label: "A", kind: "dsh", tier: "full", status: "idle" }],
    peers: [{ machine: "p", host: "5.6.7.8", agents: [{ agentId: "p:1" }] }],
    pending: { "a:1": [{ id: "t2", task: "y", answers: "" }] },
  });
  assert.equal(d.self.version, "0.5.69");
  assert.equal(d.inbound.length, 1);
  assert.ok(d.inbound[0].task.length <= 241, "正文必须裁剪");
  assert.equal(d.agents[0].agentId, "a:1");
  assert.deepEqual(d.peers[0].agents, ["p:1"]);
  assert.equal(d.pending[0].count, 1);
});

test("队列：等待回执 = 派出去但没有任何入站回执认领的 id", () => {
  const d = buildUiData({
    inbound: [{ id: "r1", answers: "t-done" }],
    outbound: [
      { id: "t-done", toMachine: "mac", task: "已完成" },
      { id: "t-wait", toMachine: "hos", task: "还在等", receivedAt: new Date(Date.now() - 120000).toISOString() },
    ],
    pending: { a: [{ id: "x" }] },
  });
  assert.equal(d.queue.awaiting, 1, JSON.stringify(d.queue));
  assert.deepEqual(d.awaiting.map((t) => t.id), ["t-wait"]);
  assert.equal(d.awaiting[0].toMachine, "hos");
  assert.ok(d.awaiting[0].age >= 100, "已等秒数应反映真实时间");
  assert.equal(d.queue.pending, 1);
});

test("daemon 状态：按身份排序、字段归一化", () => {
  const d = buildUiData({
    daemons: [
      { identity: "CC_cli", pid: "2", sessions: "1", requests: "9", lastActivity: 1, startedAt: 0 },
      { identity: "CC_desktop_code", pid: 3, sessions: 2, requests: 41, socket: "/x.sock" },
    ],
  });
  assert.deepEqual(d.daemons.map((x) => x.identity), ["CC_cli", "CC_desktop_code"]);
  assert.equal(d.daemons[1].pid, 3);
  assert.equal(d.daemons[0].sessions, 1);
  assert.equal(d.daemons[1].requests, 41);
  assert.equal(d.daemons[1].reachable, false, "没探到就是不可连");
  const d2 = buildUiData({ daemons: [{ identity: "CC_cli", reachable: true }] });
  assert.equal(d2.daemons[0].reachable, true);
});

test("入站新的在前；收件箱按条数排序；空数据不抛", () => {
  const d = buildUiData({
    inbound: [{ id: "old", receivedAt: "1" }, { id: "new", receivedAt: "2" }],
    pending: { a: [], b: [{ id: "x" }, { id: "y" }] },
  });
  assert.deepEqual(d.inbound.map((t) => t.id), ["new", "old"]);
  assert.deepEqual(d.pending.map((b) => b.agentId), ["b", "a"]);
  const empty = buildUiData();
  assert.deepEqual(empty.inbound, []);
  assert.deepEqual(empty.pending, []);
});

test("出站/入站都带 fromAgent（透视过滤要用）", () => {
  const d = buildUiData({
    inbound: [{ id: "i1", toAgent: "a", fromAgent: "x" }],
    outbound: [{ id: "o1", fromAgent: "a", toMachine: "m" }],
  });
  assert.equal(d.inbound[0].fromAgent, "x");
  assert.equal(d.outbound[0].fromAgent, "a");
});

console.log("");
console.log("── 页面本身：自己拉 /mesh/v1/ui/data，且不引用外部资源 ──");

test("页面轮询 /mesh/v1/ui/data", () => {
  assert.ok(UI_HTML.includes("/mesh/v1/ui/data"), "页面没有数据源");
  assert.ok(UI_HTML.includes("队列中的消息"), "页面没有队列区");
  assert.ok(UI_HTML.includes("/mesh/v1/ui/send"), "页面没有发消息入口");
  assert.ok(UI_HTML.includes("x-mesh-ui"), "写请求必须带防 CSRF 头");
  assert.ok(UI_HTML.includes('id="target"'), "目标应当是可选的下拉");
  assert.ok(UI_HTML.includes("本机 · "), "本机多个 agent 必须逐个列为目标（页面中立）");
});

test("页面不加载任何外部脚本/样式（离线可用）", () => {
  assert.equal(/<script[^>]+src=/.test(UI_HTML), false);
  assert.equal(/<link[^>]+href="https?:/.test(UI_HTML), false);
  assert.equal(/https?:\/\//.test(UI_HTML), false, "页面里不该出现外链");
});

test("状态页模块不依赖宿主（纯函数可单测）", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ui-page.js"), "utf8");
  assert.equal(/from "\.\.\/|from "@deepseek-ai/.test(src), false, "ui-page.js 应当是独立模块");
});

console.log("");
console.log(failed ? "有失败：" + passed + " 通过 / " + failed + " 失败" : "全部通过：" + passed + " 通过 / " + failed + " 失败");
if (failed) process.exit(1);
