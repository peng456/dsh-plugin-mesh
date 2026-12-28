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
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync, rmSync, cpSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { ensureDaemon } from "../lib/node/ensure-daemon.mjs";
import { migrateLegacyMeshFiles, resolveMeshPaths } from "../lib/node/paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
const paths = resolveMeshPaths({ argv: args });
const profile = paths.profile;
const meshHome = paths.meshHome || paths.meshRoot;
const runtimeDir = join(meshHome, "runtime");
const HOME = homedir();
// 优先用稳定的 sdk/node/bin/node 软链（和之前手动/CLI 写入的路径一致，避免每次重跑都判"变了"）
const stableNode = join(HOME, "sdk", "node", "bin", "node");
const nodeBin = existsSync(stableNode) ? stableNode : process.execPath;
const effectiveRoot = runtimeDir;
const server = join(effectiveRoot, "lib", "node", "mcp-server.js");
const agyBridge = join(effectiveRoot, "lib", "node", "agy-bridge.mjs");
const hookInboxScript = join(effectiveRoot, "lib", "node", "mesh-hook-inbox.mjs");
const agyPluginDir = existsSync(join(pkgRoot, "plugin.json"))
  ? pkgRoot
  : existsSync(join(pkgRoot, "agy-plugin"))
    ? join(pkgRoot, "agy-plugin")
    : pkgRoot;
const pkgVersion = (() => {
  try { return JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")).version || "0.0.0"; } catch { return "0.0.0"; }
})();
const baseArgs = (kind) => [server, "--mesh-home", meshHome, "--profile", profile, "--kind", kind];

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
  pi: "Pi_cli",
  qwen: "Qwen_cli",
  kimi: "Kimi_cli",
  codebuddy: "CodeBuddy_cli",
  qoder: "Qoder_cli",
  trae: "Trae_desktop",
  zcode: "ZCode_cli",
  kiro: "Kiro_cli",
  cline: "Cline_desktop",
  windsurf: "Windsurf_desktop",
  factory: "Factory_cli",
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

// ── 共享底座 ~/.mesh（仅从旧 DSH 目录无损迁移 + 部署共享 runtime 副本）──
{
  const RUNTIME_ITEMS = [
    "package.json",
    "bin",
    "lib",
    "scripts",
    "plugin.json",
    "mcp_config.json",
    "rules",
    "skills",
    "assets",
    "sidecars",
    ".claude-plugin",
    "gemini-extension.json",
    "cursor-extension",
    "opencode-plugin",
    "workbuddy-skill",
    "claude-plugin",
  ];
  if (!DRY) {
    const migrated = migrateLegacyMeshFiles(meshHome, paths.legacyDirs);
    if (migrated.length) done("dsh-migrate", "migrated", `${migrated.length} 个文件 → ${meshHome}`);
    mkdirSync(runtimeDir, { recursive: true });
    if (resolve(pkgRoot) === resolve(runtimeDir)) {
      done("mesh-runtime", "unchanged", runtimeDir);
    } else {
      for (const item of RUNTIME_ITEMS) {
        const src = join(pkgRoot, item);
        if (!existsSync(src)) continue;
        cpSync(src, join(runtimeDir, item), { recursive: true, force: true });
      }
      done("mesh-runtime", "updated", runtimeDir);
    }
  } else {
    done("mesh-runtime", "dry-run", `${runtimeDir}（非 dry-run 时部署共享 runtime 并从旧 DSH 迁移）`);
  }
  // 仅当 DSH bridge.json 已存在且仍指向旧 ~/.dsh/profiles/<profile>/mesh/daemon-node.sock 时迁移。
  const dshBridgeFile = join(paths.profileDir, "mesh", "bridge.json");
  const oldDshSocket = join(paths.profileDir, "mesh", "daemon-node.sock");
  const newSocket = join(meshHome, "daemon-node.sock");
  if (existsSync(dshBridgeFile)) {
    const bridgeCfg = readJson(dshBridgeFile);
    if (bridgeCfg.socket === oldDshSocket && oldDshSocket !== newSocket) {
      bridgeCfg.socket = newSocket;
      bridgeCfg.at = Date.now();
      writeJson(dshBridgeFile, bridgeCfg);
      done("dsh-bridge", DRY ? "dry-run" : "updated", `${dshBridgeFile} → ${newSocket}`);
    } else {
      done("dsh-bridge", "unchanged", dshBridgeFile);
    }
  }
}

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
    const schedSrc = join(pkgRoot, "claude-plugin", "scheduled-tasks", "mesh-inbox-poll", "SKILL.md");
    const schedDst = join(HOME, ".claude", "scheduled-tasks", "mesh-inbox-poll", "SKILL.md");
    if (existsSync(schedSrc)) {
      const want = readFileSync(schedSrc, "utf8");
      const curSched = existsSync(schedDst) ? readFileSync(schedDst, "utf8") : "";
      if (want !== curSched) {
        if (!DRY) { mkdirSync(dirname(schedDst), { recursive: true }); writeFileSync(schedDst, want); }
        done("claude-code-routine", "updated", schedDst);
      } else {
        done("claude-code-routine", "unchanged", schedDst);
      }
    }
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
    let codexSkillsChanged = false;
    for (const skillName of ["mesh", "mesh-architect", "ca"]) {
      const sSrc = join(pkgRoot, "skills", skillName, "SKILL.md");
      const sDst = join(HOME, ".codex", "skills", skillName, "SKILL.md");
      if (!existsSync(sSrc)) continue;
      const want = readFileSync(sSrc, "utf8");
      const curS = existsSync(sDst) ? readFileSync(sDst, "utf8") : "";
      if (want !== curS) {
        codexSkillsChanged = true;
        if (!DRY) { mkdirSync(dirname(sDst), { recursive: true }); writeFileSync(sDst, want); }
      }
    }
    done("codex-skills", codexSkillsChanged ? "updated" : "unchanged", join(HOME, ".codex", "skills"));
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
    const ocPluginSrc = join(pkgRoot, "opencode-plugin");
    const ocPluginDst = join(HOME, ".config", "opencode", "plugins", "dsh-mesh");
    if (existsSync(join(ocPluginSrc, "package.json"))) {
      const dstPkg = join(ocPluginDst, "package.json");
      const curVer = (() => { try { return JSON.parse(readFileSync(dstPkg, "utf8")).version; } catch { return ""; } })();
      const srcVer = (() => { try { return JSON.parse(readFileSync(join(ocPluginSrc, "package.json"), "utf8")).version; } catch { return ""; } })();
      if (existsSync(ocPluginDst) && curVer === srcVer) {
        done("opencode-plugin", "unchanged", ocPluginDst);
      } else {
        if (!DRY) {
          mkdirSync(dirname(ocPluginDst), { recursive: true });
          cpSync(ocPluginSrc, ocPluginDst, { recursive: true, force: true });
        }
        done("opencode-plugin", "updated", `${ocPluginDst}（重启 OpenCode 生效）`);
      }
    }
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
    // 扩展（侧边栏工作台）：复制到 ~/.cursor/extensions/dsh.dsh-mesh-cursor-<version>
    const extSrc = join(pkgRoot, "cursor-extension");
    if (existsSync(join(extSrc, "package.json"))) {
      const extDst = join(HOME, ".cursor", "extensions", `dsh.dsh-mesh-cursor-${pkgVersion}`);
      const srcMain = existsSync(join(extSrc, "extension.js")) ? readFileSync(join(extSrc, "extension.js"), "utf8") : "";
      const dstMain = existsSync(join(extDst, "extension.js")) ? readFileSync(join(extDst, "extension.js"), "utf8") : "";
      if (srcMain && srcMain === dstMain) {
        done("cursor-ext", "unchanged", extDst);
      } else {
        if (!DRY) {
          mkdirSync(dirname(extDst), { recursive: true });
          cpSync(extSrc, extDst, { recursive: true, force: true });
        }
        done("cursor-ext", "updated", extDst);
      }
    }
    // hooks.json：幂等注册 beforeSubmitPrompt / stop（仅维护含 mesh-hook-inbox.mjs 的条目）
    if (DRY || existsSync(hookInboxScript)) {
      const hooksFile = join(HOME, ".cursor", "hooks.json");
      const hooksCfg = readJson(hooksFile);
      hooksCfg.hooks ||= {};
      let hooksChanged = false;
      for (const [event, mode] of [["beforeSubmitPrompt", "prompt"], ["stop", "stop"]]) {
        const list = Array.isArray(hooksCfg.hooks[event]) ? hooksCfg.hooks[event] : [];
        const wantCmd = `${nodeBin} ${hookInboxScript} --mesh-home ${meshHome} --profile ${profile} --kind cursor --surface desktop --client cursor --mode ${mode}`;
        const idx = list.findIndex((h) => typeof h?.command === "string" && h.command.includes("mesh-hook-inbox.mjs"));
        const wantEntry = { command: wantCmd, timeout: 10 };
        if (idx >= 0) {
          if (JSON.stringify(list[idx]) !== JSON.stringify(wantEntry)) {
            list[idx] = wantEntry;
            hooksChanged = true;
          }
        } else {
          list.unshift(wantEntry);
          hooksChanged = true;
        }
        hooksCfg.hooks[event] = list;
      }
      if (hooksChanged) { writeJson(hooksFile, hooksCfg); done("cursor-hooks", "updated", hooksFile); }
      else done("cursor-hooks", "unchanged", hooksFile);
    }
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
    const wbSkillSrc = join(pkgRoot, "workbuddy-skill", "mesh-inbox-poll", "SKILL.md");
    const wbSkillDst = join(HOME, ".workbuddy", "skills", "mesh-inbox-poll", "SKILL.md");
    if (existsSync(wbSkillSrc)) {
      const want = readFileSync(wbSkillSrc, "utf8");
      const curWb = existsSync(wbSkillDst) ? readFileSync(wbSkillDst, "utf8") : "";
      if (want !== curWb) {
        if (!DRY) { mkdirSync(dirname(wbSkillDst), { recursive: true }); writeFileSync(wbSkillDst, want); }
        done("workbuddy-skill", "updated", wbSkillDst);
      } else {
        done("workbuddy-skill", "unchanged", wbSkillDst);
      }
    }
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
    // Plugin 形态（~/.gemini/config/plugins/mesh/）：统一收口到 Plugins 页面，并挂载右侧栏管理页（has_web_ui）。
    // 暂时保留全局 mcp_config.json 的 `mesh` 条目，避免服务名被重命名成 `mesh_mesh` 影响现有授权。
    // 不触碰 ~/.gemini/config/config.json —— 由用户在 Plugins 页面手动开启。
    if (DRY || (existsSync(agyBridge) && existsSync(agyPluginDir))) {
      const targetRoot = join(HOME, ".gemini", "config", "plugins", "mesh");
      const files = [
        "plugin.json",
        join("rules", "AGENTS.md"),
        join("skills", "mesh-architect", "SKILL.md"),
        join("skills", "mesh", "SKILL.md"),
        join("skills", "ca", "SKILL.md"),
        join("skills", "mesh-schedule", "SKILL.md"),
        join("assets", "logo.svg"),
      ];
      let pluginChanged = false;
      for (const rel of files) {
        const src = existsSync(join(agyPluginDir, rel))
          ? join(agyPluginDir, rel)
          : join(pkgRoot, "agy-plugin", rel);
        const dst = join(targetRoot, rel);
        if (!existsSync(src)) continue;
        const srcText = readFileSync(src, "utf8");
        const curText = existsSync(dst) ? readFileSync(dst, "utf8") : null;
        if (srcText !== curText) {
          pluginChanged = true;
          if (!DRY) { mkdirSync(dirname(dst), { recursive: true }); writeFileSync(dst, srcText); }
        }
      }
      const sidecarFile = join(targetRoot, "sidecars", "mesh-agy-bridge", "sidecar.json");
      const nextSidecar = {
        display_name: "Mesh",
        description: "Live push UDS bridge between Antigravity desktop and local mesh daemon-node, WebUI tunnel (DSH & LAN Mobile), and multi-agent Task Architect orchestration.",
        command: nodeBin,
        args: [agyBridge, "--profile", profile, "--surface", "desktop"],
        restart_policy: "always",
        has_web_ui: true,
        ui_config: {
          display_name: "Mesh",
          views: [
            { entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE", path: "/", title: "Mesh" },
          ],
        },
        env: { MESH_HOME: meshHome },
        agent_permissions: {
          access_grants: [
            "mcp(mesh/mesh_run)",
            "mcp(mesh/mesh_fanout)",
            "mcp(mesh/mesh_wait)",
            "mcp(mesh/mesh_web_url)",
            "mcp(mesh/mesh_tailnet)",
            "mcp(mesh/mesh_peers)",
            "mcp(mesh/mesh_tasks)",
            "mcp(mesh/mesh_sessions)",
            "mcp(mesh/mesh_inbox_peek)",
            "mcp(mesh/mesh_inbox_claim)",
            "mcp(mesh/mesh_inbox_ack)",
          ],
        },
      };
      const curSidecar = readJson(sidecarFile);
      if (JSON.stringify(curSidecar) !== JSON.stringify(nextSidecar)) {
        pluginChanged = true;
        writeJson(sidecarFile, nextSidecar);
      }
      // 迁移清理旧的独立 sidecar 目录，避免 Automations 和 Plugins 重复出现。
      const legacySidecarDir = join(HOME, ".gemini", "config", "sidecars", "mesh-agy-bridge");
      if (existsSync(legacySidecarDir)) {
        pluginChanged = true;
        if (!DRY) rmSync(legacySidecarDir, { recursive: true, force: true });
      }
      done("agy-plugin", pluginChanged ? "updated" : "unchanged", targetRoot);
    }
  } else done("antigravity", "skipped", "未安装");
}

// ── 通用检测：仅在对应 app/CLI 已安装时才写入配置（不给未装的 app 造脏目录）──
function hasCmd(cmd) {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" });
  return r.status === 0;
}
function wireJsonMcp({ name, file, detect, serverKey = "mcpServers", extra = {} }) {
  if (!detect()) { done(name, "skipped", "未安装"); return; }
  const cfg = readJson(file);
  const next = { command: nodeBin, args: baseArgs(name), env: { MESH_AGENT_TYPE: desktopType(name) }, ...extra };
  const bucket = (cfg[serverKey] ||= {});
  const cur = bucket.mesh;
  if (JSON.stringify(cur) === JSON.stringify(next)) done(name, "unchanged", file);
  else { bucket.mesh = next; writeJson(file, cfg); done(name, "updated", file); }
}

// pi（本机已装：~/.pi/agent/mcp.json）
wireJsonMcp({
  name: "pi",
  file: join(HOME, ".pi", "agent", "mcp.json"),
  detect: () => hasCmd("pi") || existsSync(join(HOME, ".pi", "agent")),
});
// 国内主流 CLI / IDE
wireJsonMcp({
  name: "qwen",
  file: join(HOME, ".qwen", "settings.json"),
  detect: () => hasCmd("qwen") || existsSync(join(HOME, ".qwen")),
});
wireJsonMcp({
  name: "kimi",
  file: existsSync(join(HOME, ".kimi-code")) || !existsSync(join(HOME, ".kimi"))
    ? join(HOME, ".kimi-code", "mcp.json")
    : join(HOME, ".kimi", "mcp.json"),
  detect: () => hasCmd("kimi") || existsSync(join(HOME, ".kimi-code")) || existsSync(join(HOME, ".kimi")),
});
wireJsonMcp({
  name: "codebuddy",
  file: join(HOME, ".codebuddy", "mcp.json"),
  // 注意：WorkBuddy.app 也会创建 ~/.codebuddy/（含 .settings.json.workbuddy.lock），不能仅靠目录判装。
  detect: () => hasCmd("codebuddy") || hasCmd("codebuddy-acp-server"),
});
wireJsonMcp({
  name: "qoder",
  file: join(HOME, ".qoder", "settings.json"),
  detect: () => hasCmd("qodercli") || hasCmd("qoder") || existsSync(join(HOME, ".qoder")),
});
wireJsonMcp({
  name: "trae",
  file: join(HOME, ".trae", "mcp.json"),
  detect: () => existsSync("/Applications/Trae.app") || existsSync(join(HOME, ".trae")),
});
wireJsonMcp({
  name: "zcode",
  file: join(HOME, ".zcode", "cli", "config.json"),
  detect: () => hasCmd("zcode") || existsSync(join(HOME, ".zcode")),
});
// 海外主流 CLI / IDE
wireJsonMcp({
  name: "kiro",
  file: join(HOME, ".kiro", "settings", "mcp.json"),
  detect: () => hasCmd("kiro-cli") || existsSync("/Applications/Kiro.app") || existsSync(join(HOME, ".kiro")),
});
wireJsonMcp({
  name: "cline",
  file: join(HOME, ".cline", "data", "settings", "cline_mcp_settings.json"),
  detect: () => hasCmd("cline") || existsSync(join(HOME, ".cline")),
});
wireJsonMcp({
  name: "windsurf",
  file: join(HOME, ".codeium", "windsurf", "mcp_config.json"),
  detect: () => existsSync("/Applications/Windsurf.app") || existsSync(join(HOME, ".codeium", "windsurf")),
});
wireJsonMcp({
  name: "factory",
  file: join(HOME, ".factory", "mcp.json"),
  detect: () => hasCmd("droid") || existsSync(join(HOME, ".factory")),
});

// 给「桌面端存在感」守护进程的名单：app → MESH_AGENT_TYPE（与配置里的一致，桌面面优先）
const apps = report.filter((r) => r.status !== "skipped" && desktopType(r.app)).map((r) => ({ kind: r.app, agentType: desktopType(r.app) }));
if (!DRY) {
  try {
    writeJson(join(meshHome, "agent-apps.json"), { apps });
    const legacyProfileMesh = join(paths.profileDir, "mesh");
    if (existsSync(legacyProfileMesh) && resolve(legacyProfileMesh) !== resolve(meshHome)) {
      writeJson(join(legacyProfileMesh, "agent-apps.json"), { apps });
    }
  } catch (err) { console.log(`写 agent-apps.json 失败：${err?.message ?? err}`); }
  try {
    const daemonRes = await ensureDaemon({
      socketPath: join(meshHome, "daemon-node.sock"),
      profile,
      meshHome,
      port: 45917,
      announce: true,
      scan: true,
      takeoverPort: true,
      timeoutMs: 8000,
    });
    done("daemon-node", daemonRes.ok ? (daemonRes.spawned ? "started" : "running") : "warn", daemonRes.error || "127.0.0.1:45917");
  } catch (err) {
    done("daemon-node", "warn", String(err?.message ?? err));
  }
} else {
  done("daemon-node", "dry-run", "非 dry-run 时会自动拉起 daemon-node");
}

for (const r of report) console.log(`${r.status.padEnd(9)} ${r.app.padEnd(13)} ${r.detail}`);
console.log(`存在感名单：${apps.map((a) => a.kind).join("、") || "（无）"}`);
console.log(`\n${DRY ? "（dry-run，未写文件）" : ""}node=${nodeBin}\nserver=${server}`);
console.log("说明：ChatGPT.app=Codex 桌面，走 Codex 配置；GitHub Copilot.app 走 ~/.copilot/mcp-config.json；WorkBuddy 首次需在其连接器里点「信任」。");
