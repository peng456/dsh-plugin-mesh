#!/usr/bin/env node
/**
 * 自测：exec-bridge.mjs（-p / --resume 兜底桥）
 * 使用临时 mock CLI 脚本验证 argv 组装、sessionId 提取、thread 复用、失败不 ack、以及 push→reply 全链路。
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXEC_AGENTS,
  buildExecArgs,
  createExecDeliverer,
  extractReplyText,
  makeExecRunner,
  parseSessionId,
} from "./node/exec-bridge.mjs";
import { createNode } from "./node/runtime.js";
import { startBridge } from "./node/bridge.mjs";
import { setAgentsForTest } from "./node/registry.js";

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

const dir = mkdtempSync(join(tmpdir(), "mesh-exec-bridge-"));
const mockCli = join(dir, "mock-cli.mjs");
writeFileSync(
  mockCli,
  `const args = process.argv.slice(2);
if (process.env.MOCK_FAIL === "true") {
  process.stderr.write("missing api key");
  process.exit(2);
}
const rIdx = args.indexOf("--resume");
const sid = rIdx >= 0 ? args[rIdx + 1] : "sess-new-1";
const prompt = args[args.length - 1] || "";
process.stdout.write(JSON.stringify({ session_id: sid, result: "ok(" + sid + "): " + prompt.split("\\n").pop() }));
`,
);

console.log("\n── exec-bridge.mjs：headless CLI 桥自测 ──");

await test("EXEC-01 预设覆盖无 ACP 的主流 CLI + buildExecArgs 正确切换新建/续聊", () => {
  for (const k of ["claude-code", "codex", "pi", "gemini", "qwen", "qoder", "kiro"]) {
    assert.ok(EXEC_AGENTS[k]?.cmd, `缺预设 ${k}`);
  }
  assert.deepEqual(buildExecArgs(EXEC_AGENTS["claude-code"], { prompt: "hi" }), ["-p", "--output-format", "json", "hi"]);
  assert.deepEqual(buildExecArgs(EXEC_AGENTS["claude-code"], { prompt: "hi", sessionId: "s1" }), ["-p", "--output-format", "json", "--resume", "s1", "hi"]);
  assert.deepEqual(buildExecArgs(EXEC_AGENTS["claude-code"], { prompt: "hi", sessionId: "s1", forceNew: true }), ["-p", "--output-format", "json", "hi"]);
  assert.deepEqual(buildExecArgs(EXEC_AGENTS.codex, { prompt: "hi" }), ["exec", "--json", "--skip-git-repo-check", "hi"]);
  assert.deepEqual(buildExecArgs(EXEC_AGENTS.codex, { prompt: "hi", sessionId: "s2" }), ["exec", "resume", "--json", "--skip-git-repo-check", "s2", "hi"]);
  assert.deepEqual(buildExecArgs(EXEC_AGENTS.pi, { prompt: "hi", sessionId: "s3" }), ["-p", "--session-id", "s3", "hi"]);
});

await test("EXEC-02 parseSessionId 与 extractReplyText 支持 JSON / JSONL / 纯文本", () => {
  assert.equal(parseSessionId('{"session_id":"abc-1","result":"done"}'), "abc-1");
  assert.equal(parseSessionId('[{"type":"message"},{"type":"result","session_id":"arr-7","result":"pong"}]'), "arr-7");
  assert.equal(parseSessionId('log line\n{"thread_id":"thr-9"}'), "thr-9");
  assert.equal(parseSessionId("plain text"), "");
  assert.equal(extractReplyText('{"result":"hello world"}'), "hello world");
  assert.equal(extractReplyText('[{"type":"message"},{"type":"result","result":"arr pong"}]'), "arr pong");
  assert.equal(
    extractReplyText('{"type":"thread.started","thread_id":"t1"}\n{"type":"item.completed","item":{"type":"agent_message","text":"codex reply"}}'),
    "codex reply",
  );
  assert.equal(extractReplyText("raw answer"), "raw answer");
});

await test("EXEC-03 真实 mock CLI：新建 → 落盘 threadMap → 复用 --resume → newSession 强开", async () => {
  const mapPath = join(dir, "exec-threads.json");
  const seenArgs = [];
  const baseRunner = makeExecRunner({ cmd: process.execPath });
  const runExec = async (args) => {
    seenArgs.push(args);
    return await baseRunner([mockCli, ...args]);
  };
  const acked = [];
  const replies = [];
  const api = { ack: async (ids) => acked.push(...ids), reply: async (task, text) => replies.push({ id: task.id, text }) };
  const deliverer = createExecDeliverer({ runExec, preset: EXEC_AGENTS["claude-code"], threadMapPath: mapPath });

  const r1 = await deliverer.handleTask({ id: "t1", thread: "th1", task: "first" }, api);
  assert.equal(r1.ok, true);
  assert.equal(r1.sessionId, "sess-new-1");
  assert.equal(r1.text, "ok(sess-new-1): first");
  assert.equal(JSON.parse(readFileSync(mapPath, "utf8")).th1, "sess-new-1");
  assert.deepEqual(acked, ["t1"]);
  assert.equal(replies[0].text, "ok(sess-new-1): first");

  const r2 = await deliverer.handleTask({ id: "t2", thread: "th1", task: "second" }, api);
  assert.equal(r2.reused, true);
  assert.ok(seenArgs[1].includes("--resume"));
  assert.ok(seenArgs[1].includes("sess-new-1"));

  await deliverer.handleTask({ id: "t3", thread: "th1", newSession: true, task: "fresh" }, api);
  assert.ok(!seenArgs[2].includes("--resume"));
});

await test("EXEC-04 CLI 非 0 退出绝不 ack，并透出 stderr 报错", async () => {
  const baseRunner = makeExecRunner({ cmd: process.execPath, env: { ...process.env, MOCK_FAIL: "true" } });
  const acked = [];
  const deliverer = createExecDeliverer({
    runExec: (args) => baseRunner([mockCli, ...args]),
    preset: EXEC_AGENTS["claude-code"],
  });
  const r = await deliverer.handleTask({ id: "t-err", task: "boom" }, { ack: async (ids) => acked.push(...ids) });
  assert.equal(r.ok, false);
  assert.ok(r.error.includes("missing api key"));
  assert.equal(acked.length, 0);
});

await test("EXEC-05 与 runtime + bridge.mjs 全链路 push 端到端闭环", async () => {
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
  const baseRunner = makeExecRunner({ cmd: process.execPath });
  const deliverer = createExecDeliverer({
    runExec: (args) => baseRunner([mockCli, ...args]),
    preset: EXEC_AGENTS["claude-code"],
  });
  const bridge = startBridge({
    socketPath: sock,
    agentId: "claude-code:exec",
    stableId: "cc-exec-test",
    agent: { kind: "claude-code", label: "CC_exec", tier: "full", wakeLevel: 3, presence: "connected" },
    onTask: deliverer.handleTask,
    pollFallbackMs: 60_000,
    pingMs: 60_000,
  });
  try {
    assert.equal(await bridge.ready, true);
    const mode = node.enqueue("claude-code:exec", { id: "t-exec-1", task: "ping-exec" });
    assert.equal(mode, "pushed");
    for (let i = 0; i < 40 && gotReplies.length === 0; i += 1) await sleep(50);
    assert.equal(gotReplies.length, 1);
    assert.equal(gotReplies[0].answers, "t-exec-1");
    assert.equal(gotReplies[0].task, "ok(sess-new-1): ping-exec");
  } finally {
    await bridge.stop();
    await node.close();
    setAgentsForTest([]);
  }
});

rmSync(dir, { recursive: true, force: true });
console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
