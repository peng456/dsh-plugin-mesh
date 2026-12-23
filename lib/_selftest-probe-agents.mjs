#!/usr/bin/env node
/**
 * 自测：主动探测本机 agent + 根据实测现状选择接入方式（纯依赖注入，无网络）。
 */
import { strict as assert } from "node:assert";
import { AGENT_SPECS, probeAgent, recommendBridgeEntries, selectIntegrationMode } from "./node/probe-agents.mjs";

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

const specOf = (kind) => {
  const s = AGENT_SPECS.find((x) => x.kind === kind);
  assert.ok(s, `找不到 spec: ${kind}`);
  return s;
};

console.log("\n── probe-agents.mjs：能力探测与策略选择 ──");

await test("PRB-01 未安装（ENOENT）→ unavailable，不伪造 probeError", async () => {
  const r = await probeAgent(specOf("qwen"), {
    fileExists: () => false,
    findBin: () => "",
    exec: async () => ({ ok: false, enoent: true, timedOut: false, output: "", error: "ENOENT" }),
    readMcp: () => ({ exists: false, hasMesh: false, error: "" }),
  });
  assert.equal(r.installed, false);
  assert.equal(r.mode, "unavailable");
  assert.equal(r.duplex, "none");
  assert.equal(r.probeError, "");
});

await test("PRB-02 探测超时 → 保留 probeError，绝不假装不支持或未安装", async () => {
  const r = await probeAgent(specOf("copilot"), {
    fileExists: () => false,
    findBin: (b) => (b === "copilot" ? "/usr/local/bin/copilot" : ""),
    exec: async () => ({ ok: false, enoent: false, timedOut: true, output: "", error: "探测超时（4000ms）" }),
    readMcp: () => ({ exists: false, hasMesh: false, error: "" }),
  });
  assert.equal(r.installed, true);
  assert.equal(r.mode, "probe-error");
  assert.equal(r.duplex, "unknown");
  assert.ok(r.probeError.includes("超时"));
});

await test("PRB-03 探测超时但已配好 MCP → 如实标 probeError 原因，先降级 mcp-inbox 半双工", async () => {
  const r = await probeAgent(specOf("copilot"), {
    fileExists: () => false,
    findBin: (b) => (b === "copilot" ? "/usr/local/bin/copilot" : ""),
    exec: async () => ({ ok: false, enoent: false, timedOut: true, output: "", error: "探测超时（4000ms）" }),
    readMcp: () => ({ exists: true, hasMesh: true, error: "" }),
  });
  assert.equal(r.mode, "mcp-inbox");
  assert.equal(r.duplex, "half");
  assert.ok(r.reason.includes("超时"));
});

await test("PRB-04 Antigravity 桌面 + agentapi → 优先选 native-sidecar（全双工）", async () => {
  const r = await probeAgent(specOf("antigravity"), {
    fileExists: (p) => p.includes("Antigravity.app") || p.endsWith("/agentapi"),
    findBin: (b) => (b === "agy" ? "/usr/local/bin/agy" : ""),
    exec: async () => ({ ok: true, output: "Start the Agent Client Protocol (ACP) stdio server", error: "" }),
    readMcp: () => ({ exists: true, hasMesh: true, error: "" }),
  });
  assert.equal(r.mode, "native-sidecar");
  assert.equal(r.duplex, "full");
  assert.equal(r.capabilities.acp, true);
});

await test("PRB-05 CodeBuddy 发现 codebuddy-acp-server → 直接选 acp-bridge", async () => {
  const r = await probeAgent(specOf("codebuddy"), {
    fileExists: () => false,
    findBin: (b) => (b === "codebuddy-acp-server" ? "/usr/local/bin/codebuddy-acp-server" : ""),
    exec: async () => ({ ok: true, output: "", error: "" }),
    readMcp: () => ({ exists: false, hasMesh: false, error: "" }),
  });
  assert.equal(r.mode, "acp-bridge");
  assert.equal(r.duplex, "full");
  assert.deepEqual(r.command, { cmd: "/usr/local/bin/codebuddy-acp-server", args: [] });
});

await test("PRB-06 WorkBuddy 仅装桌面 → 不会误判 codebuddy 已装，自身走 mcp-inbox", async () => {
  const wb = await probeAgent(specOf("workbuddy"), {
    fileExists: (p) => p === "/Applications/WorkBuddy.app",
    findBin: () => "",
    exec: async () => ({ ok: false, enoent: true, output: "", error: "ENOENT" }),
    readMcp: () => ({ exists: true, hasMesh: true, error: "" }),
  });
  const cb = await probeAgent(specOf("codebuddy"), {
    fileExists: (p) => p.includes(".codebuddy"), // 模拟 WorkBuddy 建的锁目录
    findBin: () => "",
    exec: async () => ({ ok: false, enoent: true, output: "", error: "ENOENT" }),
    readMcp: () => ({ exists: false, hasMesh: false, error: "" }),
  });
  assert.equal(wb.mode, "mcp-inbox");
  assert.equal(wb.duplex, "half");
  assert.equal(cb.installed, false);
  assert.equal(cb.mode, "unavailable");
});

await test("PRB-07 Codex app-server / Pi --mode rpc / Claude native-hook / Qwen --acp", async () => {
  const codex = await probeAgent(specOf("codex"), {
    fileExists: () => false,
    findBin: (b) => (b === "codex" ? "/bin/codex" : ""),
    exec: async () => ({ ok: true, output: "app-server  [experimental] Run the app server", error: "" }),
    readMcp: () => ({ exists: true, hasMesh: true, error: "" }),
  });
  assert.equal(codex.mode, "app-server-bridge");

  const pi = await probeAgent(specOf("pi"), {
    fileExists: () => false,
    findBin: (b) => (b === "pi" ? "/bin/pi" : ""),
    exec: async () => ({ ok: true, output: "--mode <mode>  Output mode: text (default), json, or rpc", error: "" }),
    readMcp: () => ({ exists: false, hasMesh: false, error: "" }),
  });
  assert.equal(pi.mode, "rpc-bridge");

  const cc = await probeAgent(specOf("claude-code"), {
    fileExists: () => false,
    findBin: (b) => (b === "claude" ? "/bin/claude" : ""),
    exec: async () => ({ ok: true, output: "--print, -p", error: "" }),
    readMcp: () => ({ exists: true, hasMesh: true, error: "" }),
  });
  assert.equal(cc.mode, "native-hook");

  const qwen = await probeAgent(specOf("qwen"), {
    fileExists: () => false,
    findBin: (b) => (b === "qwen" ? "/bin/qwen" : ""),
    exec: async () => ({ ok: true, output: "--acp  Start ACP server", error: "" }),
    readMcp: () => ({ exists: false, hasMesh: false, error: "" }),
  });
  assert.equal(qwen.mode, "acp-bridge");
  assert.deepEqual(qwen.command, { cmd: "qwen", args: ["--acp"] });
});

await test("PRB-08 策略优先级纯函数：native > acp > app-server > rpc > mcp-inbox", () => {
  assert.equal(selectIntegrationMode({ installed: true, hasApp: true, hasBin: false, capabilities: {} }).mode, "mcp-inbox");
});

await test("PRB-09 appBins 优先 app 内置 CLI，Cursor/Copilot 带推荐参数，WorkBuddy 发现 codebuddy 选 exec-bridge", async () => {
  const oc = await probeAgent(specOf("opencode"), {
    fileExists: (p) => p === "/Applications/OpenCode.app" || p.endsWith("/opencode-cli"),
    findBin: () => "/old/bin/opencode",
    exec: async () => ({ ok: true, output: "Start an ACP server", error: "" }),
    readMcp: () => ({ exists: true, hasMesh: true, error: "" }),
  });
  assert.equal(oc.mode, "acp-bridge");
  assert.equal(oc.command.cmd, "/Applications/OpenCode.app/Contents/Resources/opencode-cli");
  assert.deepEqual(oc.command.args, ["acp"]);

  const cur = await probeAgent(specOf("cursor"), {
    fileExists: (p) => p === "/Applications/Cursor.app" || p.endsWith("/.local/bin/agent"),
    findBin: () => "",
    exec: async () => ({ ok: true, output: "Start the Cursor Agent as an ACP server", error: "" }),
    readMcp: () => ({ exists: true, hasMesh: true, error: "" }),
  });
  assert.equal(cur.mode, "acp-bridge");
  assert.deepEqual(cur.command.args, ["--trust", "acp"]);

  const cop = await probeAgent(specOf("copilot"), {
    fileExists: () => false,
    findBin: (b) => (b === "copilot" ? "/bin/copilot" : ""),
    exec: async () => ({ ok: true, output: "--acp", error: "" }),
    readMcp: () => ({ exists: true, hasMesh: true, error: "" }),
  });
  assert.deepEqual(cop.command.args, ["--acp", "--model", "auto"]);

  const wb = await probeAgent(specOf("workbuddy"), {
    fileExists: (p) => p === "/Applications/WorkBuddy.app",
    findBin: (b) => (b === "codebuddy" ? "/bin/codebuddy" : ""),
    exec: async () => ({ ok: false, enoent: true, output: "", error: "ENOENT" }),
    readMcp: () => ({ exists: true, hasMesh: true, error: "" }),
  });
  assert.equal(wb.mode, "exec-bridge");
  assert.equal(wb.duplex, "full");

  const rec = recommendBridgeEntries([oc, cur, cop, wb]);
  assert.equal(rec.acpBridges.length, 3);
  assert.deepEqual(rec.acpBridges.map((x) => x.agentId), ["opencode:desktop", "cursor:cli", "copilot:cli"]);
  assert.equal(rec.execBridges.length, 1);
  assert.equal(rec.execBridges[0].agentId, "codebuddy:cli");
});

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
