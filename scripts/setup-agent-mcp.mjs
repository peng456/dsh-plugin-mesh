#!/usr/bin/env node
/**
 * 把 mesh MCP 接进本机所有装了 MCP 的应用（幂等，改前备份 .bak-<ts>）。
 *
 * 每个应用配置一份 stdio server（node mcp-server.js --profile <profile> --kind <kind>），
 * 并用环境变量 MESH_AGENT_TYPE 区分 agent 身份（surface 取第一个下划线后的部分）：
 *
 *   claude-code (CC)  ~/.claude.json mcpServers.mesh          （app 会话 desktop_code / CLI cli 由 entrypoint 区分）
 *   codex             ~/.codex/config.toml mcp_servers.mesh    MESH_AGENT_TYPE=Codex_desktop
 *   copilot           ~/.copilot/mcp-config.json mcpServers.mesh   Copilot_desktop
 *   opencode          ~/.config/opencode/opencode.json mcp.<name>   OpenCode_desktop  （V2: mcp.servers.<name>）
 *   gemini            ~/.gemini/settings.json mcpServers.mesh       Gemini_cli
 *   cursor            ~/.cursor/mcp.json mcpServers.mesh            Cursor_desktop
 *   antigravity       ~/.gemini/config/mcp_config.json mcpServers.mesh  Antigravity_desktop
 *   workbuddy         ~/.workbuddy/mcp.json mcpServers.mesh            WorkBuddy_desktop
 *
 * ChatGPT.app / GitHub Copilot.app：只支持远程 MCP（ChatGPT）或未发现配置入口，见 docs/AGENT-MCP.md。
 *
 * 用法：node scripts/setup-agent-mcp.mjs [--dry-run] [--profile desktop]
 */
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
const profileIdx = args.indexOf("--profile");
const profile = profileIdx >= 0 ? args[profileIdx + 1] : "desktop";
const HOME = homedir();
// 优先用稳定的 sdk/node/bin/node 软链（和之前手动/CLI 写入的路径一致，避免每次重跑都判"变了"）
const stableNode = join(HOME, "sdk", "node", "bin", "node");
const nodeBin = existsSync(stableNode) ? stableNode : process.execPath;
const installedServer = join(HOME, ".dsh", "profiles", profile, "node_modules", "dsh-plugin-mesh", "lib", "node", "mcp-server.js");
const repoServer = join(here, "..", "lib", "node", "mcp-server.js");
const server = existsSync(installedServer) ? installedServer : resolve(repoServer);
const baseArgs = (kind) => [server, "--profile", profile, "--kind", kind];

// 桌面端优先：桌面 app 与 CLI 共用同一份 MCP 配置时，身份统一用**桌面面**（*_desktop）。
// Claude.app 不用 env：mcp-core 按 CLAUDE_CODE_ENTRYPOINT 自己判 desktop_code / cli。
const DESKTOP_AGENT_TYPES = {
  "claude-code": "CC_desktop_code",
  codex: "Codex_desktop",
  copilot: "Copilot_desktop",
  opencode: "OpenCode_desktop",
  gemini: "Gemini_cli", // Gemini 只有 CLI（桌面的是 Antigravity）
  cursor: "Cursor_desktop",
  antigravity: "Antigravity_desktop",
  workbuddy: "WorkBuddy_desktop",
};
const desktopType = (app) => DESKTOP_AGENT_TYPES[app];

function backup(file) {
  if (!existsSync(file)) return;
  const bak = `${file}.bak-${Date.now()}`;
  if (!DRY) copyFileSync(file, bak);
}
function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")) || {}; } catch { return {}; }
}
function writeJson(file, obj) {
  if (DRY) return;
  mkdirSync(dirname(file), { recursive: true });
  backup(file);
  writeFileSync(file, JSON.stringify(obj, null, 2) + "\n");
}
const report = [];
function done(app, status, detail = "") { report.push({ app, status, detail }); }

function hasBin(name) {
  const r = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  return r.status === 0;
}

// ── claude-code ──
{
  const file = join(HOME, ".claude.json");
  if (existsSync(file) || hasBin("claude")) {
    const cfg = readJson(file);
    const cur = (cfg.mcpServers || {}).mesh;
    const next = { type: "stdio", command: nodeBin, args: baseArgs("claude-code"), ...(cur?.env ? { env: cur.env } : {}) };
    if (JSON.stringify(cur) === JSON.stringify(next)) done("claude-code", "unchanged", file);
    else { (cfg.mcpServers ||= {}).mesh = next; writeJson(file, cfg); done("claude-code", "updated", file); }
  } else done("claude-code", "skipped", "未安装");
}

// ── codex (TOML) ──
{
  const file = join(HOME, ".codex", "config.toml");
  if (existsSync(file) || hasBin("codex")) {
    let text = existsSync(file) ? readFileSync(file, "utf8") : "";
    const block = [
      "[mcp_servers.mesh]",
      `command = "${nodeBin}"`,
      `args = [`,
      `  "${server}",`,
      `  "--profile", "${profile}", "--kind", "codex",`,
      `]`,
      "",
      "[mcp_servers.mesh.env]",
      `MESH_AGENT_TYPE = "${desktopType("codex")}"`,
      "",
    ].join("\n");
    // 删掉已有的 [mcp_servers.mesh] 与 [mcp_servers.mesh.env] 段（到下一个顶层 [ 为止）
    const lines = text.split("\n");
    const out = [];
    let skip = false;
    for (const line of lines) {
      if (/^\[mcp_servers\.mesh(\.env)?\]\s*$/.test(line)) { skip = true; continue; }
      if (skip && /^\[/.test(line)) skip = false;
      if (!skip) out.push(line);
    }
    const cleaned = out.join("\n").replace(/\n+$/, "") + "\n";
    const nextText = cleaned + (cleaned.trim() ? "\n" : "") + block;
    if (nextText === text) done("codex", "unchanged", file);
    else { if (!DRY) { mkdirSync(dirname(file), { recursive: true }); backup(file); writeFileSync(file, nextText); } done("codex", "updated", file); }
  } else done("codex", "skipped", "未安装");
}

// ── copilot CLI ──
{
  const file = join(HOME, ".copilot", "mcp-config.json");
  if (existsSync(dirname(file)) || hasBin("copilot")) {
    const cfg = readJson(file);
    const next = { tools: ["*"], type: "local", command: nodeBin, args: baseArgs("copilot"), env: { MESH_AGENT_TYPE: desktopType("copilot") } };
    const cur = (cfg.mcpServers || {}).mesh;
    if (JSON.stringify(cur) === JSON.stringify(next)) done("copilot", "unchanged", file);
    else { (cfg.mcpServers ||= {}).mesh = next; writeJson(file, cfg); done("copilot", "updated", file); }
  } else done("copilot", "skipped", "未安装");
}

// ── opencode（V1: mcp.<name>；V2: mcp.servers.<name>）──
{
  const file = join(HOME, ".config", "opencode", "opencode.json");
  if (existsSync(file) || existsSync(dirname(file)) || hasBin("opencode")) {
    const cfg = readJson(file);
    const entry = { type: "local", command: [nodeBin, ...baseArgs("opencode")], environment: { MESH_AGENT_TYPE: desktopType("opencode") } };
    const container = cfg.mcp && cfg.mcp.servers ? cfg.mcp.servers : null;
    if (container) {
      container.mesh = entry;
    } else {
      cfg.mcp ||= {};
      cfg.mcp.mesh = entry;
    }
    if (!cfg.$schema) cfg.$schema = "https://opencode.ai/config.json";
    const curText = existsSync(file) ? readFileSync(file, "utf8") : "";
    const nextText = JSON.stringify(cfg, null, 2) + "\n";
    if (curText === nextText) done("opencode", "unchanged", file);
    else { writeJson(file, cfg); done("opencode", "updated", file); }
  } else done("opencode", "skipped", "未安装");
}

// ── gemini CLI ──
{
  const file = join(HOME, ".gemini", "settings.json");
  if (existsSync(file) || hasBin("gemini")) {
    const cfg = readJson(file);
    const next = { command: nodeBin, args: baseArgs("gemini"), env: { MESH_AGENT_TYPE: "Gemini_cli" }, trust: true, description: "mesh: 派活/收件箱/对端发现" };
    const cur = (cfg.mcpServers || {}).mesh;
    if (JSON.stringify(cur) === JSON.stringify(next)) done("gemini", "unchanged", file);
    else { (cfg.mcpServers ||= {}).mesh = next; writeJson(file, cfg); done("gemini", "updated", file); }
  } else done("gemini", "skipped", "未安装");
}

// ── cursor ──
{
  const file = join(HOME, ".cursor", "mcp.json");
  if (existsSync(dirname(file)) || existsSync("/Applications/Cursor.app") || hasBin("cursor")) {
    const cfg = readJson(file);
    const next = { command: nodeBin, args: baseArgs("cursor"), env: { MESH_AGENT_TYPE: desktopType("cursor") } };
    const cur = (cfg.mcpServers || {}).mesh;
    if (JSON.stringify(cur) === JSON.stringify(next)) done("cursor", "unchanged", file);
    else { (cfg.mcpServers ||= {}).mesh = next; writeJson(file, cfg); done("cursor", "updated", file); }
  } else done("cursor", "skipped", "未安装");
}

// ── workbuddy（WorkBuddy 桌面端读 ~/.workbuddy/mcp.json；首次需在连接器里点「信任」）──
{
  const file = join(HOME, ".workbuddy", "mcp.json");
  if (existsSync(join(HOME, ".workbuddy")) || existsSync("/Applications/WorkBuddy.app")) {
    const cfg = readJson(file);
    const next = { type: "stdio", command: nodeBin, args: baseArgs("workbuddy"), env: { MESH_AGENT_TYPE: desktopType("workbuddy") } };
    const cur = (cfg.mcpServers || {}).mesh;
    if (JSON.stringify(cur) === JSON.stringify(next)) done("workbuddy", "unchanged", file);
    else { (cfg.mcpServers ||= {}).mesh = next; writeJson(file, cfg); done("workbuddy", "updated", file); }
  } else done("workbuddy", "skipped", "未安装");
}

// ── antigravity ──
{
  const file = join(HOME, ".gemini", "config", "mcp_config.json");
  if (existsSync(join(HOME, ".gemini", "antigravity")) || existsSync("/Applications/Antigravity.app")) {
    const cfg = readJson(file);
    const next = { command: nodeBin, args: baseArgs("antigravity"), env: { MESH_AGENT_TYPE: desktopType("antigravity") } };
    const cur = (cfg.mcpServers || {}).mesh;
    if (JSON.stringify(cur) === JSON.stringify(next)) done("antigravity", "unchanged", file);
    else { (cfg.mcpServers ||= {}).mesh = next; writeJson(file, cfg); done("antigravity", "updated", file); }
  } else done("antigravity", "skipped", "未安装");
}

// 给「桌面端存在感」守护进程的名单：app → MESH_AGENT_TYPE（与配置里的一致，桌面面优先）
const apps = report.filter((r) => r.status !== "skipped" && desktopType(r.app)).map((r) => ({ kind: r.app, agentType: desktopType(r.app) }));
if (!DRY) {
  try {
    writeJson(join(HOME, ".dsh", "profiles", profile, "mesh", "agent-apps.json"), { apps });
  } catch (err) { console.log(`写 agent-apps.json 失败：${err?.message ?? err}`); }
}

for (const r of report) console.log(`${r.status.padEnd(9)} ${r.app.padEnd(13)} ${r.detail}`);
console.log(`存在感名单：${apps.map((a) => a.kind).join("、") || "（无）"}`);
console.log(`\n${DRY ? "（dry-run，未写文件）" : ""}node=${nodeBin}\nserver=${server}`);
console.log("说明：ChatGPT.app=Codex 桌面，走 Codex 配置；GitHub Copilot.app 走 ~/.copilot/mcp-config.json；WorkBuddy 首次需在其连接器里点「信任」。");
