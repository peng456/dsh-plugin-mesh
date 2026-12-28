#!/usr/bin/env node
/**
 * 主动探测本机已安装的桌面端 / CLI agent，并根据实测能力自动选择最佳接入方式。
 *
 * 硬约束（AGENTS.md §4.1）：
 *   · 绝不把探测失败（超时 / EPERM / 崩了）当成「未安装 / 不支持」：
 *     ENOENT → installed=false；超时/异常 → probeError 非空，mode="probe-error"。
 *   · 不只靠目录判装（例如 WorkBuddy 会创建 ~/.codebuddy/ 锁目录），优先认真实二进制与 .app。
 *
 * 接入优先级（全双工优先，逐级降级）：
 *   native-bridge     DSH 宿主原生唤醒桥（ctx.agents + bridge.mjs）
 *   native-sidecar    Antigravity 桌面 Sidecar + agentapi --as-user（agy-bridge.mjs）
 *   native-hook       Claude Code CLI hook + waiter + ListAgents/SendMessage
 *   acp-bridge        标准 ACP JSON-RPC stdio（1 份 acp-bridge.mjs 通吃）
 *   app-server-bridge Codex app-server JSON-RPC
 *   rpc-bridge        Pi --mode rpc JSON-RPC
 *   mcp-inbox         半双工兜底：stdio MCP + mesh_inbox_claim / 定时轮询
 *   unavailable       未安装
 *   probe-error       探测失败（超时 / 权限 / 异常），不猜
 *
 * 用法：
 *   node lib/node/probe-agents.mjs [--json] [--only agy,pi,codex]
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HOME = homedir();

/** 本机探测目标清单（覆盖海外主流 + 国内高用户量产品）。 */
export const AGENT_SPECS = [
  {
    kind: "dsh",
    label: "DSH Desktop",
    origin: "cn",
    apps: ["/Applications/DeepSeek Harness.app"],
    bins: [],
    nativeBridge: true,
  },
  {
    kind: "antigravity",
    label: "Antigravity",
    origin: "global",
    apps: ["/Applications/Antigravity.app", "/Applications/Antigravity IDE.app"],
    bins: ["agy"],
    acpProbe: { args: ["acp", "--help"], match: /agent client protocol|acp/i },
    sidecarBin: join(HOME, ".gemini", "antigravity", "bin", "agentapi"),
    mcpFile: join(HOME, ".gemini", "config", "mcp_config.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "claude-code",
    label: "Claude Code",
    origin: "global",
    apps: ["/Applications/Claude.app"],
    bins: ["claude"],
    helpProbe: true,
    nativeHook: true,
    mcpFile: join(HOME, ".claude.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "codex",
    label: "Codex",
    origin: "global",
    apps: ["/Applications/ChatGPT.app"],
    bins: ["codex-acp", "codex"],
    dedicatedAcpBin: "codex-acp",
    appBins: {
      codex: [
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
      ],
    },
    helpProbe: true,
    mcpFile: join(HOME, ".codex", "config.toml"),
    mcpKey: "mcp_servers.mesh",
  },
  {
    kind: "copilot",
    label: "GitHub Copilot",
    origin: "global",
    apps: ["/Applications/GitHub Copilot.app"],
    bins: ["copilot"],
    acpExtraArgs: ["--model", "auto"],
    helpProbe: true,
    mcpFile: join(HOME, ".copilot", "mcp-config.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "opencode",
    label: "OpenCode",
    origin: "global",
    apps: ["/Applications/OpenCode.app"],
    bins: ["opencode", "opencode-cli"],
    appBins: {
      opencode: ["/Applications/OpenCode.app/Contents/Resources/opencode-cli"],
      "opencode-cli": ["/Applications/OpenCode.app/Contents/Resources/opencode-cli"],
    },
    acpProbe: { args: ["acp", "--help"], match: /acp|agent client protocol|stdio/i },
    mcpFile: join(HOME, ".config", "opencode", "opencode.json"),
    mcpKeys: ["mcp.servers.mesh", "mcp.mesh"],
  },
  {
    kind: "gemini",
    label: "Gemini CLI",
    origin: "global",
    apps: [],
    bins: ["gemini"],
    helpProbe: true,
    mcpFile: join(HOME, ".gemini", "settings.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "cursor",
    label: "Cursor",
    origin: "global",
    apps: ["/Applications/Cursor.app"],
    bins: ["agent", "cursor"],
    appBins: { agent: [join(HOME, ".local", "bin", "agent")] },
    acpProbe: { bin: "agent", args: ["acp", "--help"], match: /acp|agent client protocol/i },
    acpPrefixArgs: ["--trust"],
    mcpFile: join(HOME, ".cursor", "mcp.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "pi",
    label: "Pi CLI",
    origin: "global",
    apps: [],
    bins: ["pi"],
    helpProbe: true,
    mcpFile: join(HOME, ".pi", "agent", "mcp.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "workbuddy",
    label: "WorkBuddy",
    origin: "cn",
    apps: ["/Applications/WorkBuddy.app"],
    bins: ["workbuddy"],
    extraExecBins: ["codebuddy"],
    mcpFile: join(HOME, ".workbuddy", "mcp.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "codebuddy",
    label: "CodeBuddy Code",
    origin: "cn",
    apps: [],
    bins: ["codebuddy", "codebuddy-acp-server"],
    dedicatedAcpBin: "codebuddy-acp-server",
    helpProbe: true,
    mcpFile: join(HOME, ".codebuddy", "mcp.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "qwen",
    label: "Qwen Code",
    origin: "cn",
    apps: [],
    bins: ["qwen"],
    helpProbe: true,
    mcpFile: join(HOME, ".qwen", "settings.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "kimi",
    label: "Kimi Code",
    origin: "cn",
    apps: [],
    bins: ["kimi"],
    helpProbe: true,
    mcpFile: join(HOME, ".kimi-code", "mcp.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "qoder",
    label: "Qoder CLI",
    origin: "cn",
    apps: ["/Applications/Qoder.app"],
    bins: ["qodercli", "qoder"],
    helpProbe: true,
    mcpFile: join(HOME, ".qoder", "settings.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "trae",
    label: "Trae IDE",
    origin: "cn",
    apps: ["/Applications/Trae.app"],
    bins: ["trae"],
    mcpFile: join(HOME, ".trae", "mcp.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "zcode",
    label: "ZCode (GLM)",
    origin: "cn",
    apps: [],
    bins: ["zcode"],
    helpProbe: true,
    mcpFile: join(HOME, ".zcode", "cli", "config.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "kiro",
    label: "Kiro CLI",
    origin: "global",
    apps: ["/Applications/Kiro.app"],
    bins: ["kiro-cli"],
    acpProbe: { args: ["acp", "--help"], match: /acp|agent client protocol/i },
    mcpFile: join(HOME, ".kiro", "settings", "mcp.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "goose",
    label: "Goose",
    origin: "global",
    apps: ["/Applications/Goose.app"],
    bins: ["goose"],
    helpProbe: true,
    mcpFile: join(HOME, ".config", "goose", "config.yaml"),
    mcpKey: "extensions.mesh",
  },
  {
    kind: "cline",
    label: "Cline",
    origin: "global",
    apps: [],
    bins: ["cline"],
    helpProbe: true,
    mcpFile: join(HOME, ".cline", "data", "settings", "cline_mcp_settings.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "windsurf",
    label: "Windsurf",
    origin: "global",
    apps: ["/Applications/Windsurf.app"],
    bins: ["windsurf"],
    mcpFile: join(HOME, ".codeium", "windsurf", "mcp_config.json"),
    mcpKey: "mcpServers.mesh",
  },
  {
    kind: "factory",
    label: "Factory Droid",
    origin: "global",
    apps: [],
    bins: ["droid"],
    helpProbe: true,
    mcpFile: join(HOME, ".factory", "mcp.json"),
    mcpKey: "mcpServers.mesh",
  },
];

/** 从 PATH 找可执行文件（纯 env/fs 注入友好）。 */
function defaultFindBin(bin) {
  const dirs = String(process.env.PATH ?? "").split(":").filter(Boolean);
  for (const d of dirs) {
    const p = join(d, bin);
    if (existsSync(p)) return p;
  }
  return "";
}

function defaultExec(cmd, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      const out = `${stdout ?? ""}\n${stderr ?? ""}`.trim();
      if (err) {
        const timedOut = err.killed === true || err.code === "ETIMEDOUT";
        const enoent = err.code === "ENOENT";
        resolve({
          ok: false,
          code: err.code ?? -1,
          timedOut,
          enoent,
          output: out,
          error: timedOut ? `探测超时（${timeoutMs}ms）` : enoent ? "ENOENT" : String(err.message || err).trim(),
        });
        return;
      }
      resolve({ ok: true, code: 0, timedOut: false, enoent: false, output: out, error: "" });
    });
  });
}

function defaultHasMeshConfig(file, keyPaths) {
  if (!file || !existsSync(file)) return { exists: false, hasMesh: false, error: "" };
  try {
    const text = readFileSync(file, "utf8");
    if (file.endsWith(".toml")) {
      return { exists: true, hasMesh: /\[mcp_servers\.mesh\]/.test(text), error: "" };
    }
    if (file.endsWith(".yaml") || file.endsWith(".yml")) {
      return { exists: true, hasMesh: /^\s*mesh\s*:/m.test(text), error: "" };
    }
    const json = JSON.parse(text);
    const list = Array.isArray(keyPaths) ? keyPaths : [keyPaths || "mcpServers.mesh"];
    for (const kp of list) {
      const parts = String(kp || "mcpServers.mesh").split(".");
      let cur = json;
      let hit = true;
      for (const k of parts) {
        if (!cur || typeof cur !== "object" || !(k in cur)) { hit = false; break; }
        cur = cur[k];
      }
      if (hit && cur) return { exists: true, hasMesh: true, error: "" };
    }
    return { exists: true, hasMesh: false, error: "" };
  } catch (err) {
    return { exists: true, hasMesh: false, error: `配置读取失败：${err?.message ?? err}` };
  }
}

/**
 * 根据单台 agent 的实测画像选择最佳接入方式（纯函数）。
 * 绝不把探测失败静默归类为 unavailable / mcp-inbox。
 */
export function selectIntegrationMode(probe) {
  if (!probe || typeof probe !== "object") {
    return { mode: "unavailable", duplex: "none", reason: "无探测记录" };
  }
  if (!probe.installed) {
    if (probe.probeError) {
      return { mode: "probe-error", duplex: "unknown", reason: probe.probeError };
    }
    return { mode: "unavailable", duplex: "none", reason: "本机未安装" };
  }
  const caps = probe.capabilities ?? {};
  // 1) 宿主原生桥（DSH 自身）
  if (caps.nativeBridge) {
    return { mode: "native-bridge", duplex: "full", reason: "宿主原生唤醒桥（ctx.agents + bridge.mjs）" };
  }
  // 2) Antigravity 桌面 Sidecar + agentapi --as-user（比 CLI ACP 更贴近桌面会话）
  if (probe.hasApp && caps.sidecar) {
    return {
      mode: "native-sidecar",
      duplex: "full",
      reason: "桌面 Sidecar + agentapi --as-user（agy-bridge.mjs）",
      command: caps.acpCommand ?? null,
    };
  }
  // 3) Claude Code CLI 原生 hook + waiter
  if (probe.hasBin && caps.nativeHook) {
    return { mode: "native-hook", duplex: "full", reason: "原生 hook + 常驻 waiter（ListAgents/SendMessage）" };
  }
  // 4) 标准 ACP（一份 acp-bridge.mjs 通吃）
  if (caps.acp && caps.acpCommand) {
    return {
      mode: "acp-bridge",
      duplex: "full",
      reason: `实测支持标准 ACP（${[caps.acpCommand.cmd, ...caps.acpCommand.args].join(" ")}）`,
      command: caps.acpCommand,
    };
  }
  // 5) Codex app-server
  if (caps.appServer) {
    return {
      mode: "app-server-bridge",
      duplex: "full",
      reason: "实测支持 app-server JSON-RPC（thread/*, turn/start）",
      command: caps.appServerCommand ?? null,
    };
  }
  // 6) Pi --mode rpc
  if (caps.rpc) {
    return { mode: "rpc-bridge", duplex: "full", reason: "实测支持 --mode rpc JSON-RPC" };
  }
  // 7) 无头 Exec 兜底（如 WorkBuddy + codebuddy -p / -r）
  if (caps.exec && caps.execCommand) {
    return {
      mode: "exec-bridge",
      duplex: "full",
      reason: `实测可用无头 Exec 桥（${caps.execCommand.cmd}）`,
      command: caps.execCommand,
    };
  }
  // 如果核心能力探测本身报错/超时，诚实标记，但若已有 MCP 仍可用则提示降级原因
  if (probe.probeError) {
    return {
      mode: probe.mcp?.hasMesh ? "mcp-inbox" : "probe-error",
      duplex: probe.mcp?.hasMesh ? "half" : "unknown",
      reason: `能力探测未完成（${probe.probeError}）${probe.mcp?.hasMesh ? "；当前先走已配好的 MCP 半双工" : ""}`,
    };
  }
  // 8) 兜底：半双工 MCP 收件箱
  return {
    mode: "mcp-inbox",
    duplex: "half",
    reason: probe.hasApp && !probe.hasBin
      ? "仅检测到桌面 GUI，走 MCP 半双工收件箱 / 宿主 Automation"
      : "未检测到 ACP/RPC/app-server，走 MCP 半双工收件箱（mesh_inbox_claim）",
  };
}

/** 探测单个 agent（可注入 fs/exec，便于单测）。 */
export async function probeAgent(
  spec,
  {
    fileExists = existsSync,
    findBin = defaultFindBin,
    exec = defaultExec,
    readMcp = defaultHasMeshConfig,
    timeoutMs = 4000,
  } = {},
) {
  const appsFound = (spec.apps ?? []).filter((p) => {
    try { return fileExists(p); } catch { return false; }
  });
  const binsFound = {};
  for (const b of spec.bins ?? []) {
    const appCandidates = spec.appBins?.[b] ?? [];
    const appHit = appCandidates.find((p) => {
      try { return fileExists(p); } catch { return false; }
    });
    const p = appHit || findBin(b);
    if (p) binsFound[b] = p;
  }
  const hasApp = appsFound.length > 0;
  const hasBin = Object.keys(binsFound).length > 0;
  const installed = hasApp || hasBin || Boolean(spec.nativeBridge && hasApp);
  const mcp = readMcp(spec.mcpFile, spec.mcpKeys ?? spec.mcpKey);
  const probeErrors = [];
  if (mcp.error) probeErrors.push(mcp.error);

  const capabilities = {
    nativeBridge: Boolean(spec.nativeBridge),
    nativeHook: Boolean(spec.nativeHook),
    sidecar: Boolean(spec.sidecarBin && fileExists(spec.sidecarBin)),
    acp: false,
    acpCommand: null,
    appServer: false,
    rpc: false,
    exec: false,
    execCommand: null,
    print: false,
  };

  if (installed) {
    const acpPrefix = Array.isArray(spec.acpPrefixArgs) ? spec.acpPrefixArgs : [];
    const acpSuffix = Array.isArray(spec.acpExtraArgs) ? spec.acpExtraArgs : [];
    const makeAcpCmd = (cmd, subArg) => ({
      cmd,
      args: [...acpPrefix, ...(subArg ? [subArg] : []), ...acpSuffix],
    });

    // 专用 ACP 二进制（例如 Tencent codebuddy-acp-server）
    if (spec.dedicatedAcpBin && binsFound[spec.dedicatedAcpBin]) {
      capabilities.acp = true;
      capabilities.acpCommand = { cmd: binsFound[spec.dedicatedAcpBin], args: [] };
    }

    // 主动探测 `<bin> acp --help`
    if (spec.acpProbe && !capabilities.acp) {
      const targetBinName = spec.acpProbe.bin || (spec.bins ?? []).find((b) => binsFound[b]);
      const targetBin = targetBinName ? binsFound[targetBinName] : "";
      if (targetBin) {
        const res = await exec(targetBin, spec.acpProbe.args, timeoutMs);
        if (res.ok && spec.acpProbe.match.test(res.output)) {
          capabilities.acp = true;
          capabilities.acpCommand = makeAcpCmd(binsFound[targetBinName] || targetBinName, spec.acpProbe.args[0]);
        } else if (res.timedOut || (!res.ok && !res.enoent && /EPERM|EACCES/i.test(res.error))) {
          probeErrors.push(`${targetBinName} ${spec.acpProbe.args[0]}: ${res.error}`);
        } else if (!res.ok && !res.enoent && res.output && spec.acpProbe.match.test(res.output)) {
          // 部分 CLI 在 --help 时返回非 0 但仍打印了合法 help
          capabilities.acp = true;
          capabilities.acpCommand = makeAcpCmd(binsFound[targetBinName] || targetBinName, spec.acpProbe.args[0]);
        } else if (!res.ok && !res.enoent && /EEXIST|mkdir/i.test(res.output)) {
          probeErrors.push(`${targetBinName} ${spec.acpProbe.args[0]} 沙箱/目录受阻`);
        }
      }
    }

    // 主动探测 `<bin> --help`（识别 --acp / app-server / --mode rpc / -p）
    if (spec.helpProbe) {
      const firstBinName = (spec.bins ?? []).find((b) => binsFound[b] && b !== spec.dedicatedAcpBin);
      const firstBin = firstBinName ? binsFound[firstBinName] : "";
      if (firstBin) {
        const res = await exec(firstBin, ["--help"], timeoutMs);
        if (res.output) {
          if (!capabilities.acp && /--acp\b/i.test(res.output)) {
            capabilities.acp = true;
            capabilities.acpCommand = makeAcpCmd(binsFound[firstBinName] && firstBin.includes(".app/") ? firstBin : firstBinName, "--acp");
          }
          if (/\bapp-server\b/i.test(res.output)) {
            capabilities.appServer = true;
            capabilities.appServerCommand = { cmd: firstBin, args: ["app-server", "--stdio"] };
          }
          if (/--mode\b[^\n]*\brpc\b/i.test(res.output)) capabilities.rpc = true;
          if (/--print\b|\s-p\b/i.test(res.output)) capabilities.print = true;
        }
        if (res.timedOut || (!res.ok && !res.enoent && !res.output)) {
          probeErrors.push(`${firstBinName} --help: ${res.error}`);
        }
      }
    }

    // 关联辅助无头 CLI（如 WorkBuddy 搭配 @tencent-ai/codebuddy-code 的 codebuddy -p）
    if (!capabilities.acp && Array.isArray(spec.extraExecBins)) {
      for (const eb of spec.extraExecBins) {
        const ebPath = findBin(eb);
        if (ebPath) {
          capabilities.exec = true;
          capabilities.execCommand = { cmd: ebPath };
          break;
        }
      }
    }
  }

  const probe = {
    kind: spec.kind,
    label: spec.label,
    origin: spec.origin,
    installed,
    hasApp,
    hasBin,
    apps: appsFound,
    bins: binsFound,
    mcp: { file: spec.mcpFile ?? "", exists: mcp.exists, hasMesh: mcp.hasMesh },
    capabilities,
    probeError: probeErrors.join("; "),
  };
  const decision = selectIntegrationMode(probe);
  return { ...probe, ...decision };
}

/** 按探测结果生成可直接写入 acp-bridges.json / exec-bridges.json 的建议条目（纯函数）。 */
export function recommendBridgeEntries(probes) {
  const acpBridges = [];
  const execBridges = [];
  const appServerBridges = [];
  for (const r of Array.isArray(probes) ? probes : []) {
    if (!r || !r.installed) continue;
    // 只有 OpenCode 内置 opencode-cli 与桌面 App 共享同一份本地 DB；
    // 其余独立 headless CLI（cursor-agent / copilot / codex / codebuddy 等）统一挂到 :cli，
    // 不冒充桌面 App（*:desktop 保留给桌面端 MCP 半双工/定时任务）。
    const isAppShared = r.kind === "opencode" && Boolean(r.command?.cmd?.includes("/Applications/OpenCode.app/"));
    const surface = isAppShared ? "desktop" : "cli";
    if (r.mode === "acp-bridge" && r.command?.cmd) {
      acpBridges.push({
        kind: r.kind,
        surface,
        agentId: `${r.kind}:${surface}`,
        cmd: r.command.cmd,
        args: Array.isArray(r.command.args) ? r.command.args : [],
        permission: "allow_once",
        idleMs: 1_800_000,
        enabled: true,
      });
    } else if (r.mode === "app-server-bridge" && r.command?.cmd) {
      const asSurface = r.command.cmd.includes("/Applications/ChatGPT.app/") ? "desktop" : "cli";
      appServerBridges.push({
        kind: r.kind,
        surface: asSurface,
        agentId: `${r.kind}:${asSurface}`,
        cmd: r.command.cmd,
        args: Array.isArray(r.command.args) ? r.command.args : ["app-server", "--stdio"],
        permission: "allow_once",
        idleMs: 1_800_000,
        enabled: true,
      });
    } else if (r.mode === "exec-bridge" && r.command?.cmd) {
      const execKind = r.kind === "workbuddy" ? "codebuddy" : r.kind;
      execBridges.push({
        kind: execKind,
        surface: "cli",
        agentId: `${execKind}:cli`,
        cmd: r.command.cmd,
        timeoutMs: 180_000,
        enabled: true,
      });
    }
  }
  return { acpBridges, execBridges, appServerBridges };
}

/** 并发探测所有（或 --only 指定的）agent。 */
export async function probeAllAgents({ only = null, specs = AGENT_SPECS, deps = {} } = {}) {
  const filter = only && only.size > 0 ? specs.filter((s) => only.has(s.kind)) : specs;
  return await Promise.all(filter.map((spec) => probeAgent(spec, deps)));
}

function printTable(results) {
  const pad = (s, n) => String(s ?? "").padEnd(n);
  console.log(`${pad("KIND", 13)} ${pad("ORIGIN", 6)} ${pad("STATE", 9)} ${pad("DUPLEX", 7)} ${pad("MODE", 18)} ${pad("MCP", 4)} REASON`);
  console.log("-".repeat(108));
  for (const r of results) {
    const state = r.installed ? "installed" : r.probeError ? "error" : "missing";
    const mcp = r.mcp?.hasMesh ? "yes" : r.installed ? "no" : "-";
    console.log(`${pad(r.kind, 13)} ${pad(r.origin, 6)} ${pad(state, 9)} ${pad(r.duplex, 7)} ${pad(r.mode, 18)} ${pad(mcp, 4)} ${r.reason}`);
  }
  const installed = results.filter((r) => r.installed);
  const full = installed.filter((r) => r.duplex === "full");
  const half = installed.filter((r) => r.duplex === "half");
  const errored = results.filter((r) => r.mode === "probe-error" || r.probeError);
  console.log(`\n汇总：已装 ${installed.length}/${results.length}（全双工 ${full.length} · 半双工 ${half.length} · 探测告警 ${errored.length}）`);
}

async function main() {
  const argv = process.argv.slice(2);
  const asJson = argv.includes("--json");
  const i = argv.indexOf("--only");
  const only = i >= 0 && argv[i + 1] ? new Set(argv[i + 1].split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const results = await probeAllAgents({ only });
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), agents: results }, null, 2)}\n`);
  } else {
    printTable(results);
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  void main();
}
