/**
 * 任务架构师（architect.mjs）自测：
 *   1) 自动排除架构师自身（callerAgentId）与半双工（poll）agent；
 *   2) 按机器能力（require_runtimes / require_gpu / require_os）与角色偏好精准选人；
 *   3) 多子任务自动负载均衡分散到不同空闲全双工 worker，并真正并发（Promise.all）执行与汇聚回执。
 */
import { strict as assert } from "node:assert";
import { collectWorkerPool, executeFanout, selectBestWorker } from "./node/architect.mjs";

let passed = 0;
let failed = 0;
async function check(name, fn) {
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

const mockPeersInfo = {
  self: {
    machine: "mac-architect",
    os: "darwin 24.0.0",
    capabilities: {
      cpuCores: 12,
      memMb: 32768,
      runtimes: { node: "22.14", python: "3.12", go: "1.24" },
      gpu: { present: true, name: "Apple M6", vramMb: 0 },
    },
    agents: [
      { agentId: "antigravity:desktop", kind: "antigravity", label: "AGY", delivery: "push", presence: "connected", wakeLevel: 3 },
      { agentId: "codex:desktop", kind: "codex", label: "Codex", roles: ["后端", "架构"], delivery: "push", presence: "connected", wakeLevel: 3 },
      { agentId: "gemini:cli", kind: "gemini", label: "Gemini", roles: ["测试", "前端"], delivery: "push", presence: "connected", wakeLevel: 3 },
      { agentId: "workbuddy:desktop", kind: "workbuddy", label: "WB", delivery: "poll", presence: "standby", wakeLevel: 1 },
    ],
  },
  peers: [
    {
      machine: "linux-gpu",
      online: true,
      os: "linux 6.8.0",
      capabilities: {
        cpuCores: 32,
        memMb: 65536,
        runtimes: { docker: "28.0", python: "3.11" },
        gpu: { present: true, name: "RTX 4090", vramMb: 24576 },
      },
      agents: [
        { agentId: "dsh:default", kind: "dsh", label: "DSH Linux", roles: ["运维", "训练"], delivery: "push", presence: "connected", wakeLevel: 3 },
      ],
    },
  ],
};

await check("选人排除架构师自身与半双工 poll，且按 docker/linux 能力命中远端节点", () => {
  const pool = collectWorkerPool(mockPeersInfo, { callerAgentId: "antigravity:desktop" });
  const pickDocker = selectBestWorker({ task: "跑容器构建", require_runtimes: ["docker"], require_os: "linux" }, pool);
  assert.equal(pickDocker.ok, true);
  assert.equal(pickDocker.peer, "linux-gpu");
  assert.equal(pickDocker.agent, "dsh:default");

  const selfAttempt = selectBestWorker({ peer: "local", agent: "antigravity:desktop", task: "自调" }, pool);
  assert.equal(selfAttempt.ok, false);
});

await check("多条无点名子任务按角色匹配并自动负载均衡到不同 ready worker", () => {
  const pool = collectWorkerPool(mockPeersInfo, { callerAgentId: "antigravity:desktop" });
  const usedCounts = new Map();
  const s1 = selectBestWorker({ task: "审查接口", prefer_roles: ["后端"] }, pool, { usedCounts });
  const s2 = selectBestWorker({ task: "补单元测试", prefer_roles: ["测试"] }, pool, { usedCounts });
  assert.equal(s1.agent, "codex:desktop");
  assert.equal(s2.agent, "gemini:cli");
});

await check("executeFanout 真正并发执行所有子任务并结构化汇总结果", async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const t0 = Date.now();
  const report = await executeFanout({
    goal: "多模块并行验收",
    planId: "plan-test",
    peersInfo: mockPeersInfo,
    callerAgentId: "antigravity:desktop",
    subtasks: [
      { id: "backend", title: "后端审查", prefer_roles: ["后端"], task: "检查路由鉴权" },
      { id: "tests", title: "单测生成", prefer_roles: ["测试"], task: "补充边界测试" },
      { id: "ops", title: "容器构建", require_runtimes: ["docker"], task: "验证镜像构建" },
    ],
    dispatchOne: async () => ({ id: "t-x", status: 200 }),
    dispatchAndWaitOne: async (sub) => {
      await sleep(90);
      return { id: `r-${sub.toAgent}`, answers: `t-${sub.toAgent}`, task: `DONE:${sub.peer}/${sub.toAgent}` };
    },
  });
  const elapsed = Date.now() - t0;
  assert.equal(report.ok, true);
  assert.equal(report.summary.total, 3);
  assert.equal(report.summary.completed, 3);
  assert.ok(elapsed < 240, `3 个 90ms 子任务并发应 <240ms，实际 ${elapsed}ms`);
  assert.deepEqual(
    report.results.map((r) => `${r.peer}/${r.agent}`),
    ["local/codex:desktop", "local/gemini:cli", "linux-gpu/dsh:default"],
  );
  assert.ok(report.results.every((r) => r.reply.startsWith("DONE:")));
});

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
