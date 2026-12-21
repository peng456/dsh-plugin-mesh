#!/usr/bin/env node
/**
 * 0.5.118 自测：按 kind 的适配画像 + MCP 列表结果元数据。
 *
 * 不碰真节点（DSH_HOME 指向临时目录），只验证纯数据与 handle() 的协议输出。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_PROFILES, getAgentProfile, profileInstructions, toolHintFor } from "./node/agent-profiles.mjs";

const CORE_KINDS = ["claude-code", "codex", "copilot", "opencode", "cursor", "antigravity", "workbuddy", "gemini"];
const EXTENDED_KINDS = ["pi", "qwen", "kimi", "codebuddy", "qoder", "trae", "zcode", "kiro", "goose", "cline", "windsurf", "kilo", "factory"];
const KINDS = [...CORE_KINDS, ...EXTENDED_KINDS];
for (const k of KINDS) {
  assert.ok(AGENT_PROFILES[k], `${k} 必须有画像`);
  const p = AGENT_PROFILES[k];
  assert.equal(typeof p.app, "string");
  assert.ok(["full", "acp", "half"].includes(p.duplex), `${k} duplex 必须是 full/acp/half`);
  assert.ok(p.transport && p.mcp && p.session && p.schedule && p.policy && p.limits, `${k} 缺字段`);
  assert.ok(Array.isArray(p.evidence) && p.evidence.length > 0, `${k} 要有证据`);
  assert.equal(typeof p.mcp.tools, "boolean");
  assert.ok(Array.isArray(p.instructions) && p.instructions.length > 0, `${k} 缺 instructions`);
}
assert.equal(getAgentProfile("nope").label, "");
assert.ok(profileInstructions(getAgentProfile("codex")).includes("Codex"));
assert.ok(toolHintFor(getAgentProfile("claude-code"), "mesh_inbox_claim").includes("claim"));

// ── handle()：tools/list / initialize / prompts/list 的 kind 定制与元数据 ──
const tmp = mkdtempSync(join(tmpdir(), "mesh-agent-profiles-"));
process.env.DSH_HOME = tmp;
process.argv = [process.argv[0], "selftest", "--kind", "codex", "--profile", "desktop"];
const out = [];
const origWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  out.push(String(chunk));
  return true;
};
const { handle } = await import("./node/mcp-core.mjs");
const take = async (msg) => {
  out.length = 0;
  await handle(msg);
  const lines = out.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return lines[lines.length - 1];
};
const tl = await take({ jsonrpc: "2.0", id: 1, method: "tools/list" });
assert.ok(tl.result.tools.some((t) => t.name === "mesh_profile"));
assert.ok(tl.result.tools.find((t) => t.name === "mesh_run").description.includes("Codex 适配"));
const ini = await take({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: { elicitation: {} }, clientInfo: { name: "t", version: "1" } } });
assert.ok(ini.result.instructions.includes("本 app 的适配画像"));
assert.ok(ini.result.instructions.includes("Codex"));
const pl = await take({ jsonrpc: "2.0", id: 3, method: "prompts/list" });
assert.equal(typeof pl.result.ttlMs, "number");
assert.ok(["public", "private"].includes(pl.result.cacheScope));
const rt = await take({ jsonrpc: "2.0", id: 4, method: "resources/templates/list" });
assert.equal(typeof rt.result.ttlMs, "number");
assert.ok(["public", "private"].includes(rt.result.cacheScope));
// 没有 progressToken 的请求不应产生通知；有的话 handle 会发 notifications/progress
process.stdout.write = origWrite;
rmSync(tmp, { recursive: true, force: true });
console.log("✓ agent profiles：8 kind 画像 + kind 定制 tools/instructions + 列表元数据");
