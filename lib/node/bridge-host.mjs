#!/usr/bin/env node
/**
 * 单进程多路复用桥宿主（pure Node）：
 *   把原本分散的 N 个 mcp-daemon（占位存在感）+ N 个 acp-bridge + N 个 exec-bridge
 *   收拢进 **1 个轻量 Node 进程**，显著降低空载进程数与内存占用：
 *     · agent-apps.json   → 仅用轻量 registerWithNode 心跳维持 standby/poll 在线存在感
 *                           （真正开会话时 mcp-shim 仍按需拉起 mcp-daemon，2h 空闲自动退）；
 *     · acp-bridges.json  → 每个启用的 CLI 一条独立 push 长连接 + 懒启动 ACP 子进程 + 空闲回收；
 *     · exec-bridges.json → 每个启用的 CLI 一条独立 push 长连接 + execFile(-p/--resume) 兜底；
 *     · 配置变更自动热重载（每 5s 检查 mtime 或接收 SIGHUP），单个桥异常互不影响；
 *     · 写 <meshRoot>/bridge-host-state.json 供 AGY / DSH 面板读取实时托管状态。
 *
 * 用法：
 *   node lib/node/bridge-host.mjs [--profile desktop] [--dsh-home ~/.dsh]
 *                                 [--socket /path/to/daemon.sock] [--pid-file /path]
 *                                 [--no-presence] [--dry-run]
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ACP_AGENTS, buildMeshMcpServer, createAcpClient, createAcpDeliverer, isPidAlive, readPidFile } from "./acp-bridge.mjs";
import { EXEC_AGENTS, createExecDeliverer, makeExecRunner } from "./exec-bridge.mjs";
import { createAppServerClient, createAppServerDeliverer, resolveAppServerCmd } from "./app-server-bridge.mjs";
import { startBridge } from "./bridge.mjs";
import { registerWithNode } from "./client.js";
import { readNodeManifestFrom } from "./manifest.js";
import { resolveMeshPaths } from "./paths.mjs";
import { readAcpBridges, readAgentApps, readAppServerBridges, readExecBridges } from "./app-presence.mjs";

const here = new URL("./", import.meta.url);
const safe = (v) => String(v || "default").replace(/[^A-Za-z0-9._-]/g, "_");

/** 从 agentType（如 Gemini_cli / CC_desktop_code）解析 surface（与 mcp-core 一致）。 */
export function surfaceFromAgentType(agentType) {
  const t = String(agentType ?? "").trim();
  const m = /^[A-Za-z0-9]+_(.+)$/.exec(t);
  return m ? m[1].toLowerCase() : "cli";
}

function loadOrCreateStableId(meshRoot, kind, surface) {
  const path = join(meshRoot, `${kind}-${surface}-stable-id`);
  try {
    const s = readFileSync(path, "utf8").trim();
    if (/^[a-zA-Z0-9_-]{8,64}$/.test(s)) return s;
  } catch { /* 首次生成 */ }
  const id = randomBytes(12).toString("base64url");
  try {
    mkdirSync(meshRoot, { recursive: true });
    writeFileSync(path, id, { mode: 0o600 });
  } catch { /* 忽略落盘失败 */ }
  return id;
}

function acquirePidFile(pidFile, meta = {}) {
  if (!pidFile) return { acquired: true, release: () => {} };
  const existing = readPidFile(pidFile);
  if (existing && existing !== process.pid && isPidAlive(existing)) {
    return { acquired: false, existingPid: existing, release: () => {} };
  }
  try {
    mkdirSync(join(pidFile, ".."), { recursive: true });
    const tmp = `${pidFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, startedAt: Date.now(), ...meta }), { mode: 0o600 });
    renameSync(tmp, pidFile);
  } catch { /* 忽略 */ }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      if (readPidFile(pidFile) === process.pid) unlinkSync(pidFile);
    } catch { /* 忽略 */ }
  };
  return { acquired: true, release };
}

function fileMtimeSig(meshRoot) {
  const parts = [];
  for (const name of ["agent-apps.json", "acp-bridges.json", "exec-bridges.json", "app-server-bridges.json"]) {
    const p = join(meshRoot, name);
    try { parts.push(`${name}:${statSync(p).mtimeMs}`); }
    catch { parts.push(`${name}:0`); }
  }
  return parts.join("|");
}

function appendAgentLog(meshRoot, type, kind, surface, msg) {
  const line = `[${type}-bridge:${kind}] ${msg}\n`;
  process.stderr.write(line);
  try {
    mkdirSync(meshRoot, { recursive: true });
    appendFileSync(join(meshRoot, `${type}-bridge-${safe(kind)}-${safe(surface)}.log`), line, { mode: 0o600 });
  } catch { /* 日志落盘失败不阻断 */ }
}

/** 纯函数：在热子进程超过 maxHot 时，选出应被淘汰的最久未活跃空闲桥（绝不淘汰 keepKey 或 inFlight > 0）。 */
export function pickLruEvictions(list, { maxHot = 3, keepKey = "" } = {}) {
  const limit = Number.isFinite(Number(maxHot)) && Number(maxHot) > 0 ? Math.floor(Number(maxHot)) : 0;
  if (limit <= 0) return [];
  const hot = (Array.isArray(list) ? list : []).filter((b) => b?.client?.isRunning?.());
  if (hot.length <= limit) return [];
  const candidates = hot
    .filter((b) => b.key !== keepKey && (b.inFlight || 0) <= 0)
    .sort((a, b) => (a.lastActiveAt || 0) - (b.lastActiveAt || 0));
  return candidates.slice(0, hot.length - limit);
}

/**
 * 在当前进程内创建多路复用宿主（导出以便单测验证无多进程、热重载与异常隔离）。
 */
export function createBridgeHost({
  meshRoot,
  profile = "desktop",
  meshHome = "",
  dshHome = join(homedir(), ".dsh"),
  socketOverride = "",
  noPresence = false,
  dryRun = false,
  heartbeatMs = 10_000,
  watchMs = 5_000,
  maxHot = Number.isFinite(Number(process.env.MESH_MAX_HOT_BRIDGES)) ? Number(process.env.MESH_MAX_HOT_BRIDGES) : 3,
  nodeBin = process.execPath,
  version = "0.5.118",
  log = (m) => process.stderr.write(`[bridge-host] ${m}\n`),
  registerFn = registerWithNode,
  startBridgeFn = startBridge,
} = {}) {
  const hotLimit = Number.isFinite(Number(maxHot)) && Number(maxHot) > 0 ? Math.floor(Number(maxHot)) : 0;
  const profileDir = join(dshHome, "profiles", profile);
  const statePath = join(meshRoot, "bridge-host-state.json");
  /** key = `${type}:${kind}:${surface}` -> { key, type, cfg, sig, agentId, stop, client, inFlight, lastActiveAt } */
  const bridges = new Map();
  let presenceApps = [];
  let activeSocket = "";
  let lastMtimeSig = "";
  let stopping = false;
  let watchTimer = null;
  let hbTimer = null;

  const resolveSocket = () =>
    socketOverride || readNodeManifestFrom({ meshHome, dshHome, profileDir })?.socketPath || "";

  /** 热子进程 LRU 上限淘汰：只回收空闲（inFlight === 0）的最久未活跃子进程，绝不打断在途任务。 */
  const evictHotLru = (keepKey = "") => {
    const victims = pickLruEvictions([...bridges.values()], { maxHot: hotLimit, keepKey });
    const evicted = [];
    for (const target of victims) {
      try {
        target.client.close();
        evicted.push(target.agentId);
        log(`LRU 回收空闲热子进程：${target.agentId}（热驻留上限 ${hotLimit}）`);
      } catch { /* ignore */ }
    }
    return evicted;
  };

  const writeState = () => {
    try {
      mkdirSync(meshRoot, { recursive: true });
      const items = [...bridges.values()].map((b) => ({
        type: b.type,
        kind: b.cfg.kind,
        surface: b.cfg.surface,
        agentId: b.agentId,
        label: b.cfg.label || `${b.cfg.kind}_${b.cfg.surface}`,
        permission: b.type === "acp" || b.type === "app-server" ? b.cfg.permission : undefined,
        enabled: true,
        pid: process.pid,
        alive: true,
        hosted: true,
        cliRunning: Boolean(b.client?.isRunning?.()),
        inFlight: Number(b.inFlight) || 0,
        lastActiveAt: Number(b.lastActiveAt) || 0,
      }));
      const hotCount = items.filter((i) => i.cliRunning).length;
      const tmp = `${statePath}.${process.pid}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({
          pid: process.pid,
          socket: activeSocket,
          version,
          at: Date.now(),
          maxHot: hotLimit,
          hotCount,
          presenceCount: presenceApps.length,
          presenceApps: presenceApps.map((a) => `${a.kind}:${surfaceFromAgentType(a.agentType)}`),
          bridges: items,
        }, null, 2) + "\n",
        { mode: 0o600 },
      );
      renameSync(tmp, statePath);
    } catch { /* ignore */ }
  };

  const startOneAcp = (entry, socketPath) => {
    const preset = ACP_AGENTS[entry.kind] ?? null;
    const cmd = entry.cmd || preset?.cmd || "";
    if (!cmd) {
      log(`跳过 ACP ${entry.agentId}：未知 kind 且未配置 cmd`);
      return null;
    }
    const args = entry.args ? entry.args.split(/\s+/).filter(Boolean) : (preset?.args ?? []);
    const agentId = entry.agentId || `${entry.kind}:${entry.surface}`;
    const label = entry.label || `${entry.kind}_${entry.surface}`;
    const stableId = loadOrCreateStableId(meshRoot, entry.kind, entry.surface);
    const mapFile = join(meshRoot, `acp-threads-${entry.kind}-${entry.surface}.json`);
    const agentLog = (m) => appendAgentLog(meshRoot, "acp", entry.kind, entry.surface, m);

    const runtimeShim = meshHome ? join(meshHome, "runtime", "lib", "node", "mcp-shim.mjs") : "";
    const meshMcp = buildMeshMcpServer({
      command: nodeBin,
      shimPath: runtimeShim && existsSync(runtimeShim) ? runtimeShim : fileURLToPath(new URL("./mcp-shim.mjs", here)),
      kind: entry.kind,
      profile,
      meshHome,
      dshHome,
      agentType: label,
      isElectron: Boolean(process.versions?.electron),
    });
    const acpClient = dryRun
      ? null
      : createAcpClient({
          cmd,
          args,
          cwd: entry.cwd || process.cwd(),
          mcpServers: meshMcp ? [meshMcp] : [],
          permissionPolicy: entry.permission === "deny" ? "deny" : "allow_once",
          idleMs: entry.idleMs > 0 ? entry.idleMs : 1_800_000,
          elicitation: Boolean(ACP_AGENTS[entry.kind]?.elicitation || /codebuddy/i.test(cmd)),
          authMethod: String(ACP_AGENTS[entry.kind]?.authMethod || ""),
          mcpServerType: String(ACP_AGENTS[entry.kind]?.mcpServerType || (/codebuddy/i.test(cmd) ? "stdio" : "")),
          version,
          log: agentLog,
        });
    const deliverer = createAcpDeliverer({ acpClient, threadMapPath: mapFile, dryRun, log: agentLog });
    const rec = {
      key: `acp:${entry.kind}:${entry.surface}`,
      type: "acp",
      cfg: entry,
      sig: JSON.stringify({ socketPath, entry }),
      agentId,
      client: acpClient,
      inFlight: 0,
      lastActiveAt: 0,
      stop: async () => {},
    };
    const bridge = startBridgeFn({
      socketPath,
      agentId,
      stableId,
      agent: { kind: entry.kind, label, tier: "full", wakeLevel: 3, presence: "connected" },
      onTask: async (task, api) => {
        rec.inFlight += 1;
        rec.lastActiveAt = Date.now();
        evictHotLru(rec.key);
        try {
          return await deliverer.handleTask(task, api);
        } finally {
          rec.inFlight = Math.max(0, rec.inFlight - 1);
          rec.lastActiveAt = Date.now();
          evictHotLru(rec.key);
          writeState();
        }
      },
      log: agentLog,
    });
    rec.stop = async () => {
      try { await bridge.stop(); } catch { /* ignore */ }
      try { acpClient?.close(); } catch { /* ignore */ }
    };
    agentLog(`已在 bridge-host 内挂载 ACP push 桥：agent=${agentId} cmd=${cmd} ${args.join(" ")} permission=${entry.permission === "deny" ? "deny" : "allow_once"} mcp=${meshMcp ? "mesh" : "off"}`);
    return rec;
  };

  const startOneExec = (entry, socketPath) => {
    const basePreset = EXEC_AGENTS[entry.kind] ?? { cmd: entry.cmd || "", printArgs: (p) => ["-p", p], resumeArgs: null };
    const cmd = entry.cmd || basePreset.cmd || "";
    if (!cmd) {
      log(`跳过 Exec ${entry.agentId}：未知 kind 且未配置 cmd`);
      return null;
    }
    const preset = { ...basePreset, cmd };
    const agentId = entry.agentId || `${entry.kind}:${entry.surface}`;
    const label = entry.label || `${entry.kind}_${entry.surface}`;
    const stableId = loadOrCreateStableId(meshRoot, entry.kind, entry.surface);
    const mapFile = join(meshRoot, `exec-threads-${entry.kind}-${entry.surface}.json`);
    const agentLog = (m) => appendAgentLog(meshRoot, "exec", entry.kind, entry.surface, m);

    const execEnv = label ? { ...process.env, MESH_AGENT_TYPE: label } : process.env;
    const binExists = (() => {
      if (cmd.includes("/")) return existsSync(cmd);
      const dirs = String(process.env.PATH ?? "").split(":").filter(Boolean);
      return dirs.some((d) => existsSync(join(d, cmd)));
    })();
    if (!binExists) {
      agentLog(`启动自检异常：未找到可执行文件 ${cmd}，标记为受限`);
    }
    const deliverer = createExecDeliverer({
      runExec: makeExecRunner({ cmd, cwd: entry.cwd || process.cwd(), env: execEnv, timeoutMs: entry.timeoutMs || 180_000, dryRun, log: agentLog }),
      preset,
      threadMapPath: mapFile,
      dryRun,
      log: agentLog,
    });
    const bridge = startBridgeFn({
      socketPath,
      agentId,
      stableId,
      agent: {
        kind: entry.kind,
        label,
        tier: "full",
        wakeLevel: 3,
        presence: "connected",
        ...(!binExists ? { health: { state: "limited", code: "missing_bin", reason: "未找到可执行文件" } } : {}),
      },
      onTask: deliverer.handleTask,
      log: agentLog,
    });
    agentLog(`已在 bridge-host 内挂载 Exec push 桥：agent=${agentId} cmd=${cmd}`);
    return {
      key: `exec:${entry.kind}:${entry.surface}`,
      type: "exec",
      cfg: entry,
      sig: JSON.stringify({ socketPath, entry }),
      agentId,
      client: null,
      stop: async () => {
        try { await bridge.stop(); } catch { /* ignore */ }
      },
    };
  };

  const startOneAppServer = (entry, socketPath) => {
    const cmd = resolveAppServerCmd(entry.kind, entry.cmd || "");
    if (!cmd) {
      log(`跳过 App-Server ${entry.agentId}：未知 kind 且未配置 cmd`);
      return null;
    }
    const args = entry.args ? entry.args.split(/\s+/).filter(Boolean) : ["app-server", "--stdio"];
    const agentId = entry.agentId || `${entry.kind}:${entry.surface}`;
    const label = entry.label || `${entry.kind}_${entry.surface}`;
    const stableId = loadOrCreateStableId(meshRoot, entry.kind, entry.surface);
    const mapFile = join(meshRoot, `app-server-threads-${entry.kind}-${entry.surface}.json`);
    const agentLog = (m) => appendAgentLog(meshRoot, "app-server", entry.kind, entry.surface, m);

    const appClient = dryRun
      ? null
      : createAppServerClient({
          cmd,
          args,
          cwd: entry.cwd || process.cwd(),
          permissionPolicy: entry.permission === "deny" ? "deny" : "allow_once",
          idleMs: entry.idleMs > 0 ? entry.idleMs : 1_800_000,
          version,
          log: agentLog,
        });
    const deliverer = createAppServerDeliverer({ appServerClient: appClient, threadMapPath: mapFile, dryRun, log: agentLog });
    const rec = {
      key: `app-server:${entry.kind}:${entry.surface}`,
      type: "app-server",
      cfg: entry,
      sig: JSON.stringify({ socketPath, entry }),
      agentId,
      client: appClient,
      inFlight: 0,
      lastActiveAt: 0,
      stop: async () => {},
    };
    const bridge = startBridgeFn({
      socketPath,
      agentId,
      stableId,
      agent: { kind: entry.kind, label, tier: "full", wakeLevel: 3, presence: "connected" },
      onTask: async (task, api) => {
        rec.inFlight += 1;
        rec.lastActiveAt = Date.now();
        evictHotLru(rec.key);
        try {
          return await deliverer.handleTask(task, api);
        } finally {
          rec.inFlight = Math.max(0, rec.inFlight - 1);
          rec.lastActiveAt = Date.now();
          evictHotLru(rec.key);
          writeState();
        }
      },
      log: agentLog,
    });
    rec.stop = async () => {
      try { await bridge.stop(); } catch { /* ignore */ }
      try { appClient?.close(); } catch { /* ignore */ }
    };
    agentLog(`已在 bridge-host 内挂载 App-Server push 桥：agent=${agentId} cmd=${cmd} ${args.join(" ")} permission=${entry.permission === "deny" ? "deny" : "allow_once"}`);
    return rec;
  };

  const reconcile = async ({ force = false } = {}) => {
    if (stopping) return;
    const targetSocket = resolveSocket();
    const mtimeSig = fileMtimeSig(meshRoot);
    if (!force && targetSocket === activeSocket && mtimeSig === lastMtimeSig) return;
    activeSocket = targetSocket;
    lastMtimeSig = mtimeSig;

    presenceApps = noPresence ? [] : readAgentApps(meshRoot);
    const desired = new Map();
    if (targetSocket) {
      for (const e of readAcpBridges(meshRoot)) {
        desired.set(`acp:${e.kind}:${e.surface}`, { type: "acp", entry: e });
      }
      for (const e of readExecBridges(meshRoot)) {
        desired.set(`exec:${e.kind}:${e.surface}`, { type: "exec", entry: e });
      }
      for (const e of readAppServerBridges(meshRoot)) {
        desired.set(`app-server:${e.kind}:${e.surface}`, { type: "app-server", entry: e });
      }
    }

    // 停掉已删除 / 已禁用的桥
    for (const [key, cur] of [...bridges.entries()]) {
      const want = desired.get(key);
      const wantSig = want && targetSocket ? JSON.stringify({ socketPath: targetSocket, entry: want.entry }) : "";
      if (!want || cur.sig !== wantSig) {
        log(`卸载桥：${cur.agentId} (${key})`);
        bridges.delete(key);
        try { await cur.stop(); } catch { /* ignore */ }
      }
    }

    // 启动新增 / 配置变更的桥（单个异常隔离）
    if (targetSocket) {
      for (const [key, want] of desired.entries()) {
        if (bridges.has(key)) continue;
        try {
          const handle =
            want.type === "acp"
              ? startOneAcp(want.entry, targetSocket)
              : want.type === "app-server"
                ? startOneAppServer(want.entry, targetSocket)
                : startOneExec(want.entry, targetSocket);
          if (handle) bridges.set(key, handle);
        } catch (err) {
          log(`启动桥 ${key} 失败（不影响其它桥）：${err?.message ?? err}`);
        }
      }
    }
    writeState();
  };

  const heartbeatPresence = async () => {
    if (stopping || noPresence || !activeSocket || !presenceApps.length) return;
    const hostedPushIds = new Set([...bridges.values()].map((b) => b.agentId));
    for (const app of presenceApps) {
      const surface = surfaceFromAgentType(app.agentType);
      const agentId = `${app.kind}:${surface}`;
      // 已经有 push 桥托管的 agent 无需再发 standby 心跳
      if (hostedPushIds.has(agentId)) continue;
      const stableId = loadOrCreateStableId(meshRoot, app.kind, surface);
      try {
        await registerFn({
          socketPath: activeSocket,
          agent: {
            agentId,
            stableId,
            kind: app.kind,
            label: app.agentType,
            tier: "dispatch",
            wakeLevel: 3,
            presence: "standby",
            delivery: "poll",
          },
        });
      } catch {
        /* 单次心跳失败静默等待下一轮 */
      }
    }
  };

  return {
    getState: () => ({
      socket: activeSocket,
      bridges: [...bridges.keys()],
      maxHot: hotLimit,
      hotCount: [...bridges.values()].filter((b) => b?.client?.isRunning?.()).length,
      presenceCount: presenceApps.length,
    }),
    evictHotLru,
    reconcile,
    heartbeatPresence,
    async start() {
      await reconcile({ force: true });
      await heartbeatPresence();
      watchTimer = setInterval(() => void reconcile(), watchMs);
      watchTimer.unref?.();
      hbTimer = setInterval(() => {
        void heartbeatPresence();
        writeState();
      }, heartbeatMs);
      hbTimer.unref?.();
      log(`已启动：socket=${activeSocket || "(waiting)"} bridges=${bridges.size} presence=${presenceApps.length}`);
    },
    async stop() {
      if (stopping) return;
      stopping = true;
      if (watchTimer) clearInterval(watchTimer);
      if (hbTimer) clearInterval(hbTimer);
      await Promise.allSettled([...bridges.values()].map((b) => b.stop()));
      bridges.clear();
      try {
        if (existsSync(statePath)) unlinkSync(statePath);
      } catch { /* ignore */ }
    },
  };
}

function parseCli(argv) {
  const arg = (name, def = "") => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
  };
  const paths = resolveMeshPaths({ argv });
  const dshHome = paths.dshHome;
  const profile = paths.profile;
  const meshRoot = paths.meshRoot;
  return {
    meshHome: paths.meshHome,
    dshHome,
    profile,
    meshRoot,
    socketOverride: arg("socket", process.env.MESH_BRIDGE_SOCKET || ""),
    pidFile: arg("pid-file", join(meshRoot, "bridge-host.pid")),
    maxHot: arg("max-hot", ""),
    noPresence: argv.includes("--no-presence"),
    dryRun: argv.includes("--dry-run"),
  };
}

async function main() {
  const cfg = parseCli(process.argv.slice(2));
  const version = (() => {
    try { return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version || "0.0.0"; }
    catch { return "0.0.0"; }
  })();
  const pidGuard = acquirePidFile(cfg.pidFile, { profile: cfg.profile, version });
  if (!pidGuard.acquired) {
    process.stderr.write(`[bridge-host] 已有实例在运行（pid=${pidGuard.existingPid}），跳过重复启动\n`);
    process.exit(0);
  }
  process.once("exit", () => pidGuard.release());

  const host = createBridgeHost({
    meshRoot: cfg.meshRoot,
    meshHome: cfg.meshHome,
    profile: cfg.profile,
    dshHome: cfg.dshHome,
    socketOverride: cfg.socketOverride,
    ...(cfg.maxHot !== "" ? { maxHot: Number(cfg.maxHot) } : {}),
    noPresence: cfg.noPresence,
    dryRun: cfg.dryRun,
    version,
  });
  await host.start();

  process.on("SIGHUP", () => {
    process.stderr.write("[bridge-host] 收到 SIGHUP，热重载配置\n");
    void host.reconcile({ force: true }).then(() => host.heartbeatPresence());
  });
  const shutdown = async () => {
    await host.stop();
    pidGuard.release();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  void main();
}
