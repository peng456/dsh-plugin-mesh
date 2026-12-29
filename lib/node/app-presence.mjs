/**
 * 桌面端 / CLI agent 的「在线存在感与 ACP 唤醒桥自动托管」：
 *   1. 为 agent-apps.json 里每个已接入的 app 起一个常驻 mcp-daemon（standby/poll 占位 +
 *      复用热 socket），让面板始终能看到它们，且真正开会话时身份一致不会变成两个 agent。
 *   2. 为 acp-bridges.json 里每个启用的 CLI 起一个常驻 acp-bridge.mjs（push 长连接，
 *      平时 0 个 CLI 子进程、0 token；来任务才懒启动 <cli> --acp）。
 *
 * 名单来源：
 *   · <profile>/mesh/agent-apps.json（由 scripts/setup-agent-mcp.mjs 写入）
 *   · <profile>/mesh/acp-bridges.json（可选，显式启用逐个托管的 ACP 桥）
 *
 * 看门狗每 30s 检查一次 socket / pidfile，不在就重新拉起（detached）。
 */
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const safe = (v) => String(v || "default").replace(/[^A-Za-z0-9._-]/g, "_");

function alive(socketPath, timeoutMs = 400) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; resolve(v); };
    try {
      const s = createConnection(socketPath);
      s.setTimeout(timeoutMs);
      s.once("connect", () => { s.destroy(); finish(true); });
      s.once("timeout", () => { s.destroy(); finish(false); });
      s.once("error", () => finish(false));
    } catch { finish(false); }
  });
}

function readPid(pidFile) {
  try {
    const raw = readFileSync(pidFile, "utf8").trim();
    if (!raw) return 0;
    const p = raw.startsWith("{") ? Number(JSON.parse(raw)?.pid) : Number(raw);
    return Number.isInteger(p) && p > 0 ? p : 0;
  } catch {
    return 0;
  }
}

export function alivePid(pidFile) {
  const pid = readPid(pidFile);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** 补全 GUI 启动（Finder/Dock）下缺失的常用 CLI 目录，确保 #!/usr/bin/env node 能找到 node/CLI。 */
export function buildEnrichedPath(basePath = process.env.PATH || "", home = homedir()) {
  const parts = String(basePath || "").split(delimiter).filter(Boolean);
  const seen = new Set(parts);
  const extra = [
    dirname(process.execPath),
    join(home, "sdk", "node", "bin"),
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of extra) {
    if (!dir || seen.has(dir)) continue;
    try {
      if (existsSync(dir)) {
        parts.push(dir);
        seen.add(dir);
      }
    } catch { /* ignore */ }
  }
  return parts.join(delimiter);
}

export function readAgentApps(meshRoot) {
  try {
    const j = JSON.parse(readFileSync(join(meshRoot, "agent-apps.json"), "utf8"));
    const arr = Array.isArray(j) ? j : Array.isArray(j?.apps) ? j.apps : [];
    return arr.filter((x) => x && x.kind && x.agentType).map((x) => ({ kind: String(x.kind), agentType: String(x.agentType) }));
  } catch {
    return [];
  }
}

function readStdioBridges(meshRoot, fileName, defaultSurface) {
  try {
    const j = JSON.parse(readFileSync(join(meshRoot, fileName), "utf8"));
    const arr = Array.isArray(j) ? j : Array.isArray(j?.bridges) ? j.bridges : [];
    return arr
      .filter((x) => x && x.kind && x.enabled !== false)
      .map((x) => {
        const kind = String(x.kind).trim().toLowerCase();
        const surface = String(x.surface || defaultSurface).trim().toLowerCase();
        const rawArgs = x.args;
        const argsStr = Array.isArray(rawArgs)
          ? rawArgs.map(String).filter(Boolean).join(" ")
          : typeof rawArgs === "string"
            ? rawArgs.trim()
            : "";
        return {
          kind,
          surface,
          agentId: x.agentId ? String(x.agentId).trim() : `${kind}:${surface}`,
          label: x.label ? String(x.label).trim() : "",
          cmd: x.cmd ? String(x.cmd).trim() : "",
          args: argsStr,
          cwd: x.cwd ? String(x.cwd).trim() : "",
          permission: x.permission === "deny" ? "deny" : "allow_once",
          idleMs: Number.isFinite(Number(x.idleMs)) && Number(x.idleMs) >= 0 ? Number(x.idleMs) : 0,
        };
      });
  } catch {
    return [];
  }
}

export function readAcpBridges(meshRoot) {
  return readStdioBridges(meshRoot, "acp-bridges.json", "cli");
}

export function readAppServerBridges(meshRoot) {
  return readStdioBridges(meshRoot, "app-server-bridges.json", "desktop");
}

export function readExecBridges(meshRoot) {
  try {
    const j = JSON.parse(readFileSync(join(meshRoot, "exec-bridges.json"), "utf8"));
    const arr = Array.isArray(j) ? j : Array.isArray(j?.bridges) ? j.bridges : [];
    return arr
      .filter((x) => x && x.kind && x.enabled !== false)
      .map((x) => {
        const kind = String(x.kind).trim().toLowerCase();
        const surface = String(x.surface || "cli").trim().toLowerCase();
        return {
          kind,
          surface,
          agentId: x.agentId ? String(x.agentId).trim() : `${kind}:${surface}`,
          label: x.label ? String(x.label).trim() : "",
          cmd: x.cmd ? String(x.cmd).trim() : "",
          cwd: x.cwd ? String(x.cwd).trim() : "",
          timeoutMs: Number(x.timeoutMs) > 0 ? Number(x.timeoutMs) : 180_000,
        };
      });
  } catch {
    return [];
  }
}

/** 优先寻找纯 Node 二进制（避免在 Electron 宿主里启动多个重型壳进程）。 */
export function findNodeBin(home = homedir()) {
  if (!process.versions?.electron) return process.execPath;
  const candidates = [
    join(home, "sdk", "node", "bin", "node"),
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
  ];
  for (const p of candidates) {
    try { if (existsSync(p)) return p; } catch { /* ignore */ }
  }
  return process.execPath;
}

export function startAppPresence({
  meshRoot,
  profile = "desktop",
  meshHome = "",
  dshHome,
  log = () => {},
  warn = () => {},
  intervalMs = 30000,
  mode = process.env.MESH_PRESENCE_MODE || "host",
  hostScript = join(here, "bridge-host.mjs"),
  acpScript = join(here, "acp-bridge.mjs"),
  execScript = join(here, "exec-bridge.mjs"),
}) {
  const homeArgs = meshHome ? ["--mesh-home", meshHome] : ["--dsh-home", dshHome];
  const runtimeHost = meshHome ? join(meshHome, "runtime", "lib", "node", "bridge-host.mjs") : "";
  const effectiveHostScript =
    hostScript === join(here, "bridge-host.mjs") && runtimeHost && existsSync(runtimeHost)
      ? runtimeHost
      : hostScript;
  const list = readAgentApps(meshRoot);
  const acpList = readAcpBridges(meshRoot);
  const execList = readExecBridges(meshRoot);
  const appServerList = readAppServerBridges(meshRoot);
  if (list.length === 0 && acpList.length === 0 && execList.length === 0 && appServerList.length === 0) {
    return { list: [], acpList: [], execList: [], appServerList: [], stop() {} };
  }

  const enrichedPath = buildEnrichedPath(process.env.PATH || "");
  const runtimeBin = findNodeBin();

  // 默认模式：单进程纯 Node bridge-host（把 N 个 mcp-daemon + acp/exec-bridge 收拢成 1 个进程）。
  if (mode !== "legacy" && existsSync(effectiveHostScript)) {
    const pidFile = join(meshRoot, "bridge-host.pid");
    const spawnHost = (why) => {
      let logFd = null;
      try {
        mkdirSync(meshRoot, { recursive: true });
        logFd = openSync(join(meshRoot, "bridge-host.log"), "a", 0o600);
        const child = spawn(
          runtimeBin,
          [effectiveHostScript, "--profile", profile, ...homeArgs, "--pid-file", pidFile],
          {
            detached: true,
            stdio: ["ignore", logFd, logFd],
            env: { ...process.env, PATH: enrichedPath },
          },
        );
        child.unref();
        log(`桥宿主：拉起单进程 bridge-host（${why}，node=${runtimeBin}）`);
      } catch (err) {
        warn(`桥宿主：拉起 bridge-host 失败：${err?.message ?? err}`);
      } finally {
        if (logFd !== null) {
          try { closeSync(logFd); } catch { /* ignore */ }
        }
      }
    };
    const tickHost = () => {
      if (alivePid(pidFile)) return;
      spawnHost("保活");
    };
    tickHost();
    const timer = setInterval(tickHost, intervalMs);
    timer.unref?.();
    return { list, acpList, execList, mode: "host", stop() { clearInterval(timer); } };
  }

  const spawnOne = (entry, why) => {
    const socketPath = join(meshRoot, `mcp-daemon-${entry.kind}-${safe(entry.agentType)}.sock`);
    try {
      const child = spawn(
        process.execPath,
        [join(here, "mcp-daemon.mjs"), "--profile", profile, "--kind", entry.kind, ...homeArgs, "--socket", socketPath, "--idle-ms", "31536000000"],
        { detached: true, stdio: "ignore", env: { ...process.env, MESH_AGENT_TYPE: entry.agentType, MESH_PRESENCE: "standby" } },
      );
      child.unref();
      log(`存在感：拉起 ${entry.agentType} 的 mcp-daemon（${why}）`);
    } catch (err) {
      warn(`存在感：拉起 ${entry.agentType} 失败：${err?.message ?? err}`);
    }
  };

  const spawnAcp = (entry, pidFile, why) => {
    const argv = [
      acpScript,
      "--profile", profile,
      ...homeArgs,
      "--kind", entry.kind,
      "--surface", entry.surface,
      "--pid-file", pidFile,
      "--permission", entry.permission,
    ];
    if (entry.agentId) argv.push("--agent-id", entry.agentId);
    if (entry.label) argv.push("--label", entry.label);
    if (entry.cmd) argv.push("--cmd", entry.cmd);
    if (entry.args) argv.push("--args", entry.args);
    if (entry.cwd) argv.push("--cwd", entry.cwd);
    if (entry.idleMs > 0) argv.push("--idle-ms", String(entry.idleMs));

    let logFd = null;
    try {
      mkdirSync(meshRoot, { recursive: true });
      const logFile = join(meshRoot, `acp-bridge-${safe(entry.kind)}-${safe(entry.surface)}.log`);
      logFd = openSync(logFile, "a", 0o600);
      const child = spawn(
        process.execPath,
        argv,
        {
          detached: true,
          stdio: ["ignore", logFd, logFd],
          env: { ...process.env, PATH: enrichedPath },
        },
      );
      child.unref();
      log(`ACP 桥：拉起 ${entry.agentId} 的 acp-bridge（${why}）`);
    } catch (err) {
      warn(`ACP 桥：拉起 ${entry.agentId} 失败：${err?.message ?? err}`);
    } finally {
      if (logFd !== null) {
        try { closeSync(logFd); } catch { /* ignore */ }
      }
    }
  };

  const spawnExec = (entry, pidFile, why) => {
    const argv = [
      execScript,
      "--profile", profile,
      ...homeArgs,
      "--kind", entry.kind,
      "--surface", entry.surface,
      "--pid-file", pidFile,
      "--timeout-ms", String(entry.timeoutMs),
    ];
    if (entry.agentId) argv.push("--agent-id", entry.agentId);
    if (entry.label) argv.push("--label", entry.label);
    if (entry.cmd) argv.push("--cmd", entry.cmd);
    if (entry.cwd) argv.push("--cwd", entry.cwd);

    let logFd = null;
    try {
      mkdirSync(meshRoot, { recursive: true });
      const logFile = join(meshRoot, `exec-bridge-${safe(entry.kind)}-${safe(entry.surface)}.log`);
      logFd = openSync(logFile, "a", 0o600);
      const child = spawn(
        process.execPath,
        argv,
        {
          detached: true,
          stdio: ["ignore", logFd, logFd],
          env: { ...process.env, PATH: enrichedPath },
        },
      );
      child.unref();
      log(`Exec 桥：拉起 ${entry.agentId} 的 exec-bridge（${why}）`);
    } catch (err) {
      warn(`Exec 桥：拉起 ${entry.agentId} 失败：${err?.message ?? err}`);
    } finally {
      if (logFd !== null) {
        try { closeSync(logFd); } catch { /* ignore */ }
      }
    }
  };

  const tick = async () => {
    for (const entry of list) {
      const socketPath = join(meshRoot, `mcp-daemon-${entry.kind}-${safe(entry.agentType)}.sock`);
      if (await alive(socketPath)) continue;
      spawnOne(entry, "保活");
    }
    for (const entry of acpList) {
      const pidFile = join(meshRoot, `acp-bridge-${safe(entry.kind)}-${safe(entry.surface)}.pid`);
      if (alivePid(pidFile)) continue;
      spawnAcp(entry, pidFile, "保活");
    }
    for (const entry of execList) {
      const pidFile = join(meshRoot, `exec-bridge-${safe(entry.kind)}-${safe(entry.surface)}.pid`);
      if (alivePid(pidFile)) continue;
      spawnExec(entry, pidFile, "保活");
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return { list, acpList, execList, stop() { clearInterval(timer); } };
}
