#!/usr/bin/env node
/**
 * 自测：通用 acp-bridge.mjs —— 使用真实 mock ACP stdio 子进程验证协议握手、
 * 流式结果聚合、loadSession 动态降级、权限策略、失败不 ack、以及与 runtime+bridge 的端到端回执。
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACP_AGENTS,
  buildMeshMcpServer,
  choosePermissionOption,
  createAcpClient,
  createAcpDeliverer,
  formatAcpPrompt,
  isPidAlive,
  readPidFile,
} from "./node/acp-bridge.mjs";
import { alivePid, buildEnrichedPath, readAcpBridges, startAppPresence } from "./node/app-presence.mjs";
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

const dir = mkdtempSync(join(tmpdir(), "mesh-acp-bridge-"));
const mockScript = join(dir, "mock-acp.mjs");
writeFileSync(
  mockScript,
  `import { createInterface } from "node:readline";
const loadSupported = process.env.MOCK_LOAD !== "false";
const failPrompt = process.env.MOCK_FAIL === "true";
const askPerm = process.env.MOCK_PERM === "true";
let nextSid = 1;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingPerm = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id !== undefined && !m.method && pendingPerm && m.id === pendingPerm.id) {
    const p = pendingPerm;
    pendingPerm = null;
    const chosen = m.result?.outcome?.optionId || m.result?.outcome?.outcome || "none";
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: p.sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm=" + chosen + ";" } } } });
    send({ jsonrpc: "2.0", id: p.promptId, result: { stopReason: "end_turn" } });
    return;
  }
  if (m.method === "initialize") {
    send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: loadSupported }, agentInfo: { name: "mock-acp", version: "1.0" } } });
    return;
  }
  if (m.method === "session/new") {
    const sid = "sess-" + (nextSid++);
    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: sid, echoMcp: m.params?.mcpServers ?? [] } });
    if (process.env.MOCK_MCP_LOG) {
      import("node:fs").then((fs) => fs.appendFileSync(process.env.MOCK_MCP_LOG, JSON.stringify({ method: "session/new", mcpServers: m.params?.mcpServers ?? [] }) + "\\n"));
    }
    return;
  }
  if (m.method === "session/load") {
    if (process.env.MOCK_MCP_LOG) {
      import("node:fs").then((fs) => fs.appendFileSync(process.env.MOCK_MCP_LOG, JSON.stringify({ method: "session/load", mcpServers: m.params?.mcpServers ?? [] }) + "\\n"));
    }
    send({ jsonrpc: "2.0", id: m.id, result: {} });
    return;
  }
  if (m.method === "session/cancel") {
    if (process.env.MOCK_CANCEL_LOG) {
      import("node:fs").then((fs) => fs.appendFileSync(process.env.MOCK_CANCEL_LOG, JSON.stringify(m.params ?? {}) + "\\n"));
    }
    return;
  }
  if (m.method === "session/prompt") {
    if (process.env.MOCK_HANG === "true") {
      return;
    }
    if (failPrompt) {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "not authenticated" } });
      return;
    }
    const sid = m.params.sessionId;
    const txt = m.params.prompt?.[0]?.text || "";
    if (askPerm) {
      pendingPerm = { id: 9001, promptId: m.id, sid };
      send({ jsonrpc: "2.0", id: 9001, method: "session/request_permission", params: { sessionId: sid, options: [{ optionId: "opt-allow", kind: "allow_once" }, { optionId: "opt-deny", kind: "reject_once" }] } });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo(" + sid + "): " } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: txt.split("\\n").pop() } } } });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    return;
  }
});
`,
);

console.log("\n── acp-bridge.mjs：通用 ACP 桥自测 ──");

await test("ACP-01 预设表覆盖已核实的海外与国内 ACP CLI", () => {
  for (const k of ["agy", "copilot", "gemini", "opencode", "codebuddy", "qwen", "kimi", "qoder", "cursor", "kiro"]) {
    assert.ok(ACP_AGENTS[k]?.cmd, `缺预设 ${k}`);
  }
  assert.equal(ACP_AGENTS.codebuddy.cmd, "codebuddy-acp-server");
  assert.ok(formatAcpPrompt({ id: "t1", fromAgent: "dsh", task: "hi" }).includes("[Mesh 任务]"));
  assert.ok(formatAcpPrompt({ answers: "t1", task: "ok" }).includes("[Mesh 回执]"));
});

await test("ACP-02 权限选择默认 allow_once，显式 deny 才拒绝", () => {
  const opts = [{ optionId: "a", kind: "allow_once" }, { optionId: "r", kind: "reject_once" }];
  assert.equal(choosePermissionOption(opts).outcome.optionId, "a");
  assert.equal(choosePermissionOption(opts, "deny").outcome.optionId, "r");
  assert.equal(choosePermissionOption(opts, "allow_once").outcome.optionId, "a");
});

await test("ACP-03 握手 + session/new + 流式聚合 + thread 复用 + newSession 强开", async () => {
  const mapPath = join(dir, "threads.json");
  const client = createAcpClient({ cmd: process.execPath, args: [mockScript], cwd: dir });
  const acked = [];
  const replies = [];
  const api = { ack: async (ids) => acked.push(...ids), reply: async (task, text) => replies.push({ id: task.id, text }) };
  const deliverer = createAcpDeliverer({ acpClient: client, threadMapPath: mapPath });
  try {
    const r1 = await deliverer.handleTask({ id: "t1", thread: "th-a", task: "hello" }, api);
    assert.equal(r1.ok, true);
    assert.equal(r1.sessionId, "sess-1");
    assert.equal(r1.text, "echo(sess-1): hello");
    assert.deepEqual(acked, ["t1"]);
    assert.equal(replies[0].text, "echo(sess-1): hello");
    assert.equal(JSON.parse(readFileSync(mapPath, "utf8"))["th-a"], "sess-1");

    const r2 = await deliverer.handleTask({ id: "t2", thread: "th-a", task: "again" }, api);
    assert.equal(r2.reused, true);
    assert.equal(r2.sessionId, "sess-1");

    const r3 = await deliverer.handleTask({ id: "t3", thread: "th-a", newSession: true, task: "fresh" }, api);
    assert.equal(r3.reused, false);
    assert.equal(r3.sessionId, "sess-2");
  } finally {
    client.close();
  }
});

await test("ACP-04 权限回调经 stdio 真正生效（deny vs allow_once）", async () => {
  const cDeny = createAcpClient({ cmd: process.execPath, args: [mockScript], env: { ...process.env, MOCK_PERM: "true" }, permissionPolicy: "deny" });
  const cAllow = createAcpClient({ cmd: process.execPath, args: [mockScript], env: { ...process.env, MOCK_PERM: "true" }, permissionPolicy: "allow_once" });
  try {
    const s1 = await cDeny.ensureSession();
    const o1 = await cDeny.prompt({ sessionId: s1.sessionId, text: "run" });
    assert.equal(o1.text, "perm=opt-deny;");
    const s2 = await cAllow.ensureSession();
    const o2 = await cAllow.prompt({ sessionId: s2.sessionId, text: "run" });
    assert.equal(o2.text, "perm=opt-allow;");
  } finally {
    cDeny.close();
    cAllow.close();
  }
});

await test("ACP-05 loadSession=false 时优雅降级为新建会话", async () => {
  const client = createAcpClient({ cmd: process.execPath, args: [mockScript], env: { ...process.env, MOCK_LOAD: "false" } });
  try {
    const s = await client.ensureSession({ sessionId: "old-missing-id" });
    assert.equal(s.reused, false);
    assert.equal(s.sessionId, "sess-1");
  } finally {
    client.close();
  }
});

await test("ACP-06 ACP 报错时绝不 ack，并透出真实错误原因", async () => {
  const client = createAcpClient({ cmd: process.execPath, args: [mockScript], env: { ...process.env, MOCK_FAIL: "true" } });
  const acked = [];
  const deliverer = createAcpDeliverer({ acpClient: client });
  try {
    const r = await deliverer.handleTask({ id: "t-fail", task: "boom" }, { ack: async (ids) => acked.push(...ids) });
    assert.equal(r.ok, false);
    assert.ok(r.error.includes("not authenticated"));
    assert.equal(acked.length, 0);
  } finally {
    client.close();
  }
});

await test("ACP-07 与 runtime + bridge.mjs 全链路 push 端到端闭环", async () => {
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
  const acpClient = createAcpClient({ cmd: process.execPath, args: [mockScript], cwd: dir });
  const deliverer = createAcpDeliverer({ acpClient });
  const bridge = startBridge({
    socketPath: sock,
    agentId: "qwen:acp",
    stableId: "qwen-acp-test",
    agent: { kind: "qwen", label: "Qwen_acp", tier: "full", wakeLevel: 3, presence: "connected" },
    onTask: deliverer.handleTask,
    pollFallbackMs: 60_000,
    pingMs: 60_000,
  });
  try {
    assert.equal(await bridge.ready, true);
    const mode = node.enqueue("qwen:acp", { id: "t-e2e-1", thread: "e2e", task: "ping-acp" });
    assert.equal(mode, "pushed");
    for (let i = 0; i < 40 && gotReplies.length === 0; i += 1) await sleep(50);
    assert.equal(gotReplies.length, 1);
    assert.equal(gotReplies[0].answers, "t-e2e-1");
    assert.equal(gotReplies[0].task, "echo(sess-1): ping-acp");
  } finally {
    await bridge.stop();
    acpClient.close();
    await node.close();
    setAgentsForTest([]);
  }
});

await test("ACP-08 pidfile 单实例防重 + app-presence readAcpBridges 过滤", async () => {
  const { spawn } = await import("node:child_process");
  const meshRoot = join(dir, "mesh-cfg");
  const { mkdirSync, existsSync } = await import("node:fs");
  mkdirSync(meshRoot, { recursive: true });
  writeFileSync(
    join(meshRoot, "acp-bridges.json"),
    JSON.stringify({
      bridges: [
        { kind: "Gemini", surface: "CLI", label: "Gemini_cli", cmd: process.execPath, args: ["--acp"], permission: "allow_once" },
        { kind: "opencode", surface: "cli", enabled: false },
        { surface: "cli" },
      ],
    }),
  );
  const parsed = readAcpBridges(meshRoot);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].kind, "gemini");
  assert.equal(parsed[0].surface, "cli");
  assert.equal(parsed[0].agentId, "gemini:cli");
  assert.equal(parsed[0].label, "Gemini_cli");
  assert.equal(parsed[0].permission, "allow_once");

  const enriched = buildEnrichedPath("/usr/bin");
  assert.ok(enriched.includes("/usr/bin"));

  // 验证 pidfile 读取与存活判断
  const pidPath = join(meshRoot, "test.pid");
  writeFileSync(pidPath, JSON.stringify({ pid: process.pid }));
  assert.equal(readPidFile(pidPath), process.pid);
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(alivePid(pidPath), true);
  writeFileSync(pidPath, "999999");
  assert.equal(alivePid(pidPath), false);

  // 验证 acp-bridge.mjs 遇到存活 pidfile 直接退出 0 不重复启动
  writeFileSync(pidPath, JSON.stringify({ pid: process.pid }));
  const child = spawn(
    process.execPath,
    [new URL("./node/acp-bridge.mjs", import.meta.url).pathname, "--kind", "gemini", "--pid-file", pidPath, "--dry-run"],
    { stdio: "pipe" },
  );
  let childStderr = "";
  child.stderr.on("data", (c) => { childStderr += String(c); });
  const code = await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(code, 0);
  assert.ok(childStderr.includes("已有实例在运行"), `预期跳过重复启动提示，实得：${childStderr}`);
  // 确认没有误删他人 pidfile
  assert.equal(existsSync(pidPath), true);
  assert.equal(readPidFile(pidPath), process.pid);

  // 验证 startAppPresence 跳过已存活的 acp bridge，不重复拉起
  const logs = [];
  const pAlive = join(meshRoot, "acp-bridge-gemini-cli.pid");
  writeFileSync(pAlive, JSON.stringify({ pid: process.pid }));
  const handle = startAppPresence({ meshRoot, profile: "desktop", dshHome: dir, mode: "legacy", log: (m) => logs.push(m), intervalMs: 60_000 });
  await sleep(50);
  handle.stop();
  assert.equal(handle.acpList.length, 1);
  assert.equal(logs.some((m) => m.includes("拉起 gemini:cli")), false);

  // 验证 startAppPresence 在 pidfile 不存在时会拉起 acpScript 并透传参数
  const argsFile = join(meshRoot, "spawned-args.json");
  const fakeAcp = join(meshRoot, "fake-acp.mjs");
  writeFileSync(fakeAcp, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));`);
  rmSync(pAlive, { force: true });
  const logs2 = [];
  const handle2 = startAppPresence({ meshRoot, profile: "desktop", dshHome: dir, mode: "legacy", acpScript: fakeAcp, log: (m) => logs2.push(m), intervalMs: 60_000 });
  for (let i = 0; i < 40 && !existsSync(argsFile); i += 1) await sleep(25);
  handle2.stop();
  assert.equal(existsSync(argsFile), true);
  const spawnedArgs = JSON.parse(readFileSync(argsFile, "utf8"));
  assert.ok(spawnedArgs.includes("--kind") && spawnedArgs.includes("gemini"));
  assert.ok(spawnedArgs.includes("--surface") && spawnedArgs.includes("cli"));
  assert.ok(spawnedArgs.includes("--agent-id") && spawnedArgs.includes("gemini:cli"));
  assert.ok(spawnedArgs.includes("--label") && spawnedArgs.includes("Gemini_cli"));
  assert.ok(spawnedArgs.includes("--permission") && spawnedArgs.includes("allow_once"));
  assert.ok(spawnedArgs.includes("--pid-file") && spawnedArgs.includes(pAlive));
  assert.equal(logs2.some((m) => m.includes("拉起 gemini:cli")), true);
});

await test("ACP-09 buildMeshMcpServer 符合 ACP 规范并透传至 session/new 与 session/load", async () => {
  const srv = buildMeshMcpServer({
    command: "/usr/local/bin/node",
    shimPath: "/tmp/mcp-shim.mjs",
    kind: "gemini",
    profile: "desktop",
    dshHome: "/tmp/.dsh",
    agentType: "Gemini_cli",
    isElectron: false,
  });
  assert.equal(srv.name, "mesh");
  assert.equal(srv.command, "/usr/local/bin/node");
  assert.deepEqual(srv.args, ["/tmp/mcp-shim.mjs", "--profile", "desktop", "--kind", "gemini", "--dsh-home", "/tmp/.dsh"]);
  assert.ok(Array.isArray(srv.env));
  assert.deepEqual(srv.env, [
    { name: "DSH_HOME", value: "/tmp/.dsh" },
    { name: "MESH_AGENT_TYPE", value: "Gemini_cli" },
  ]);

  const srvElectron = buildMeshMcpServer({ kind: "gemini", isElectron: true });
  assert.ok(srvElectron.env.some((e) => e.name === "ELECTRON_RUN_AS_NODE" && e.value === "1"));

  const srvMeshHome = buildMeshMcpServer({
    command: "/usr/local/bin/node",
    kind: "codex",
    profile: "desktop",
    meshHome: "/tmp/.mesh",
    agentType: "Codex_cli",
    isElectron: false,
  });
  assert.ok(srvMeshHome.args.includes("--mesh-home") && srvMeshHome.args.includes("/tmp/.mesh"));
  assert.equal(srvMeshHome.args.includes("--dsh-home"), false);
  assert.deepEqual(srvMeshHome.env, [
    { name: "MESH_HOME", value: "/tmp/.mesh" },
    { name: "MESH_AGENT_TYPE", value: "Codex_cli" },
  ]);

  const mcpLog = join(dir, "mcp-events.jsonl");
  const client = createAcpClient({
    cmd: process.execPath,
    args: [mockScript],
    cwd: dir,
    mcpServers: [srv],
    env: { ...process.env, MOCK_MCP_LOG: mcpLog },
  });
  try {
    const s1 = await client.ensureSession();
    assert.equal(s1.reused, false);
    const s2 = await client.ensureSession({ sessionId: "old-sess-9" });
    assert.equal(s2.reused, true);
    await sleep(80);
    const events = readFileSync(mcpLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(events.length, 2);
    assert.equal(events[0].method, "session/new");
    assert.equal(events[0].mcpServers[0].name, "mesh");
    assert.equal(events[1].method, "session/load");
    assert.equal(events[1].mcpServers[0].name, "mesh");
  } finally {
    client.close();
  }
});

await test("ACP-10 idleMs 空闲自动回收子进程，下次任务自动懒重启", async () => {
  const client = createAcpClient({ cmd: process.execPath, args: [mockScript], cwd: dir, idleMs: 120 });
  try {
    const s1 = await client.ensureSession();
    const o1 = await client.prompt({ sessionId: s1.sessionId, text: "first" });
    assert.equal(o1.text, "echo(sess-1): first");
    assert.equal(client.isRunning(), true);
    await sleep(220);
    assert.equal(client.isRunning(), false, "空闲超时后应自动回收 ACP 子进程");
    const s2 = await client.ensureSession();
    const o2 = await client.prompt({ sessionId: s2.sessionId, text: "second" });
    assert.equal(o2.text, "echo(sess-1): second");
    assert.equal(client.isRunning(), true);
  } finally {
    client.close();
  }
});

await test("ACP-11 超时主动发 session/cancel 且失败上报 health limited", async () => {
  const cancelLog = join(dir, "cancel.jsonl");
  const client = createAcpClient({
    cmd: process.execPath,
    args: [mockScript],
    cwd: dir,
    requestTimeoutMs: 120,
    env: { ...process.env, MOCK_HANG: "true", MOCK_CANCEL_LOG: cancelLog },
  });
  const healthEvents = [];
  const deliverer = createAcpDeliverer({ acpClient: client });
  try {
    const r = await deliverer.handleTask(
      { id: "t-hang", task: "slow" },
      { ack: async () => {}, reportHealth: (h) => healthEvents.push(h) },
    );
    assert.equal(r.ok, false);
    assert.equal(r.code, "timeout");
    assert.equal(healthEvents.length, 1);
    assert.equal(healthEvents[0].state, "limited");
    await sleep(80);
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(cancelLog), true, "超时应向 ACP 子进程发送 session/cancel");
    assert.ok(readFileSync(cancelLog, "utf8").includes("sess-1"));
  } finally {
    client.close();
  }
});

rmSync(dir, { recursive: true, force: true });
console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
