#!/usr/bin/env node
/**
 * 通用 ACP 唤醒桥：1 份代码 + 1 张启动参数表，驱动所有支持标准 ACP
 * （Agent Client Protocol，JSON-RPC 2.0 over stdio）的 CLI agent。
 *
 * 链路：
 *   daemon-node (UDS, push) ⇄ bridge.mjs ⇄ acp-bridge.mjs ⇄ <cli> --acp (stdio)
 *
 * 设计约束：
 *   · 复用 lib/node/bridge.mjs（长连接 push + 心跳 + 补拉 + 去重）；
 *   · 按 initialize 返回的 agentCapabilities.loadSession 动态决定复用还是新建会话；
 *   · session/request_permission 默认 allow_once（--permission deny 才拒绝）；
 *   · 失败绝不 ack（留给 daemon 租约重试，诚实暴露错误）；
 *   · 拿到 session/prompt 文本结果后自动经 bridgeApi.reply() 回执 answers=<taskId>。
 *
 * 用法：
 *   node lib/node/acp-bridge.mjs --kind qwen [--profile desktop] [--surface cli]
 *                                [--cwd /path] [--permission deny|allow_once]
 *                                [--cmd /path/to/bin] [--args "--acp"] [--dry-run]
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { startBridge } from "./bridge.mjs";
import { readNodeManifestFrom } from "./manifest.js";
import { resolveMeshPaths } from "./paths.mjs";
import { classifyAgentError } from "./registry.js";

const here = dirname(fileURLToPath(import.meta.url));

/** 已核实支持标准 ACP 的 CLI 启动参数表（按 kind 一行一条）。 */
export const ACP_AGENTS = {
  agy:       { cmd: "agy",                  args: ["acp"] },
  copilot:   { cmd: "copilot",              args: ["--acp"] },
  codex:     { cmd: "codex-acp",            args: [] },
  gemini:    { cmd: "gemini",               args: ["--acp"] },
  opencode:  { cmd: "opencode",             args: ["acp"] },
  codebuddy: { cmd: "codebuddy-acp-server", args: [], elicitation: true, mcpServerType: "stdio" },
  qwen:      { cmd: "qwen",                 args: ["--acp"] },
  kimi:      { cmd: "kimi",                 args: ["--acp"] },
  qoder:     { cmd: "qodercli",             args: ["--acp"] },
  cursor:    { cmd: "agent",                args: ["acp"], authMethod: "cursor_login" },
  kiro:      { cmd: "kiro-cli",             args: ["acp"] },
};

/** 挑选 session/request_permission 响应里的 optionId。 */
export function choosePermissionOption(options, policy = "allow_once") {
  const list = Array.isArray(options) ? options : [];
  if (policy === "allow_once") {
    const allow = list.find((o) => String(o?.kind ?? "").includes("allow_once")) ?? list.find((o) => String(o?.kind ?? "").includes("allow"));
    if (allow?.optionId) return { outcome: { outcome: "selected", optionId: allow.optionId } };
  }
  const reject = list.find((o) => String(o?.kind ?? "").includes("reject_once")) ?? list.find((o) => String(o?.kind ?? "").includes("reject"));
  if (reject?.optionId) return { outcome: { outcome: "selected", optionId: reject.optionId } };
  return { outcome: { outcome: "cancelled" } };
}

/** 从 ACP session/update 通知里提取文本增量。 */
export function extractUpdateText(params) {
  const upd = params?.update;
  if (!upd || typeof upd !== "object") return "";
  if (upd.sessionUpdate === "agent_message_chunk") {
    if (upd.content?.type === "text" && typeof upd.content.text === "string") return upd.content.text;
    if (typeof upd.text === "string") return upd.text;
  }
  return "";
}

/** 构造注入 ACP 会话的提示词。 */
export function formatAcpPrompt(task) {
  const id = String(task?.id ?? "").trim();
  const body = String(task?.task ?? "").trim();
  const fromAgent = String(task?.fromAgent ?? "").trim();
  const answers = String(task?.answers ?? "").trim();
  if (answers) {
    return `[Mesh 回执] 任务 ${answers}${fromAgent ? `（来自 ${fromAgent}）` : ""}\n\n${body}`;
  }
  const head = `[Mesh 任务]${id ? ` ${id}` : ""}${fromAgent ? `（来自 ${fromAgent}）` : ""}`;
  return `${head}\n\n${body}`;
}

function readThreadMap(filePath) {
  if (!filePath) return {};
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeThreadMap(filePath, map) {
  if (!filePath) return;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(map, null, 2), { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch {
    /* 映射落盘失败不阻断单次执行 */
  }
}

/** 构造符合 ACP 规范的 Mesh MCP stdio server 配置（env 必须为 [{name, value}]）。 */
export function buildMeshMcpServer({
  command = process.execPath,
  shimPath = "",
  kind,
  profile = "desktop",
  meshHome = "",
  dshHome = join(homedir(), ".dsh"),
  agentType = "",
  isElectron = Boolean(process.versions?.electron),
} = {}) {
  const k = String(kind ?? "").trim().toLowerCase();
  const runtimeShim = meshHome ? join(String(meshHome), "runtime", "lib", "node", "mcp-shim.mjs") : "";
  const effectiveShim = String(shimPath || (runtimeShim && existsSync(runtimeShim) ? runtimeShim : join(here, "mcp-shim.mjs")));
  if (!k || !command || !effectiveShim) return null;
  const env = meshHome
    ? [{ name: "MESH_HOME", value: String(meshHome) }]
    : [{ name: "DSH_HOME", value: String(dshHome) }];
  if (agentType) env.push({ name: "MESH_AGENT_TYPE", value: String(agentType) });
  if (isElectron) env.push({ name: "ELECTRON_RUN_AS_NODE", value: "1" });
  const homeArgs = meshHome ? ["--mesh-home", String(meshHome)] : ["--dsh-home", String(dshHome)];
  return {
    name: "mesh",
    command: String(command),
    args: [effectiveShim, "--profile", String(profile), "--kind", k, ...homeArgs],
    env,
  };
}

/**
 * 标准 ACP JSON-RPC 2.0 stdio 客户端。
 * 懒启动子进程；崩溃/EOF 自动拒绝所有在途请求并清空状态，下次调用可重建。
 */
export function createAcpClient({
  cmd,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  mcpServers = [],
  permissionPolicy = "allow_once",
  requestTimeoutMs = 120_000,
  idleMs = 1_800_000,
  elicitation = false,
  authMethod = "",
  mcpServerType = "",
  log = () => {},
  version = "0.5.118",
} = {}) {
  const sessionMcpServers = (Array.isArray(mcpServers) ? mcpServers : []).map((s) =>
    mcpServerType && s && typeof s === "object" && !s.type ? { type: String(mcpServerType), ...s } : s,
  );
  const idleTimeoutMs = Number(idleMs) > 0 ? Number(idleMs) : 0;
  let proc = null;
  let rl = null;
  let seq = 0;
  let initPromise = null;
  let agentCaps = {};
  let stderrTail = "";
  let inFlight = 0;
  let idleTimer = null;
  const pending = new Map(); // id -> { resolve, reject, timer }
  const textCollectors = new Map(); // sessionId -> string[]
  const loadedSessions = new Set();

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const rejectAll = (reason) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  };

  const resetProc = (reason) => {
    clearIdleTimer();
    if (rl) { try { rl.close(); } catch { /* ignore */ } rl = null; }
    if (proc) {
      const p = proc;
      proc = null;
      try { p.kill(); } catch { /* ignore */ }
    }
    initPromise = null;
    agentCaps = {};
    loadedSessions.clear();
    if (reason) rejectAll(reason);
  };

  const scheduleIdleClose = () => {
    clearIdleTimer();
    if (!idleTimeoutMs || inFlight > 0 || !proc) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (inFlight === 0 && proc) {
        log(`ACP 子进程空闲超过 ${idleTimeoutMs}ms，自动回收（下次任务按需重启）`);
        resetProc("ACP 空闲回收");
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const writeMsg = (msg) => {
    if (!proc || proc.killed || !proc.stdin?.writable) {
      throw new Error("ACP 子进程未运行或 stdin 不可写");
    }
    proc.stdin.write(`${JSON.stringify(msg)}\n`);
  };

  const sendRequest = (method, params, timeoutMs = requestTimeoutMs) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`ACP ${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        writeMsg({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });

  const handleServerRequest = (msg) => {
    if (msg.method === "session/request_permission") {
      const result = choosePermissionOption(msg.params?.options, permissionPolicy);
      try { writeMsg({ jsonrpc: "2.0", id: msg.id, result }); } catch { /* ignore */ }
      return;
    }
    if (msg.method === "elicitation/create") {
      try { writeMsg({ jsonrpc: "2.0", id: msg.id, result: { action: "cancel" } }); } catch { /* ignore */ }
      return;
    }
    try {
      writeMsg({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    } catch { /* ignore */ }
  };

  const spawnAndInit = async () => {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      stderrTail = "";
      const child = spawn(cmd, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
      proc = child;
      child.stderr?.on("data", (chunk) => {
        stderrTail = (stderrTail + String(chunk)).slice(-2000);
      });
      child.once("error", (err) => {
        log(`ACP 进程启动失败：${err?.message ?? err}`);
        if (proc === child) resetProc(`ACP 启动失败：${err?.message ?? err}`);
      });
      child.once("exit", (code, signal) => {
        const why = `ACP 进程退出（code=${code ?? "null"} signal=${signal ?? "null"}${stderrTail ? ` · ${stderrTail.trim().slice(-200)}` : ""}）`;
        if (proc === child) resetProc(why);
      });
      rl = createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        const text = line.trim();
        if (!text) return;
        let msg;
        try { msg = JSON.parse(text); } catch { return; }
        if (!msg || typeof msg !== "object") return;
        if (msg.method && msg.id === undefined) {
          if (msg.method === "session/update") {
            const sid = String(msg.params?.sessionId ?? "");
            const delta = extractUpdateText(msg.params);
            if (sid && delta && textCollectors.has(sid)) {
              textCollectors.get(sid).push(delta);
            }
          }
          return;
        }
        if (msg.method && msg.id !== undefined) {
          handleServerRequest(msg);
          return;
        }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else entry.resolve(msg.result);
        }
      });

      const res = await sendRequest("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...(elicitation ? { elicitation: { form: {}, url: {} } } : {}),
        },
        clientInfo: { name: "dsh-plugin-mesh", version },
      }, 30_000);
      agentCaps = res?.agentCapabilities && typeof res.agentCapabilities === "object" ? res.agentCapabilities : {};
      const methods = Array.isArray(res?.authMethods) ? res.authMethods : [];
      const wantedAuth = String(authMethod || "").trim();
      if (wantedAuth && methods.some((m) => String(m?.id ?? "") === wantedAuth)) {
        await sendRequest("authenticate", { methodId: wantedAuth }, 30_000);
      }
      return { agentCapabilities: agentCaps, serverInfo: res?.agentInfo ?? null };
    })();
    try {
      return await initPromise;
    } catch (err) {
      resetProc(String(err?.message ?? err));
      throw err;
    }
  };

  const ensureSession = async ({ sessionId = "", forceNew = false } = {}) => {
    await spawnAndInit();
    if (!forceNew && sessionId) {
      if (loadedSessions.has(sessionId)) return { sessionId, reused: true };
      if (agentCaps.loadSession === true) {
        try {
          await sendRequest("session/load", { sessionId, cwd, mcpServers: sessionMcpServers }, 30_000);
          loadedSessions.add(sessionId);
          return { sessionId, reused: true };
        } catch (err) {
          log(`session/load(${sessionId}) 失败，降级为新建会话：${err?.message ?? err}`);
        }
      }
    }
    const created = await sendRequest("session/new", { cwd, mcpServers: sessionMcpServers }, 30_000);
    const newId = String(created?.sessionId ?? "").trim();
    if (!newId) throw new Error("ACP session/new 未返回 sessionId");
    loadedSessions.add(newId);
    return { sessionId: newId, reused: false };
  };

  const prompt = async ({ sessionId, text }) => {
    clearIdleTimer();
    inFlight += 1;
    try {
      await spawnAndInit();
      textCollectors.set(sessionId, []);
      const res = await sendRequest("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: String(text ?? "") }],
      }).catch((err) => {
        // 超时主动发送 ACP session/cancel 通知，避免 CLI 在后台继续空烧 Token。
        if (/超时/.test(String(err?.message ?? ""))) {
          try {
            writeMsg({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          } catch { /* 进程可能已退 */ }
        }
        throw err;
      });
      const collected = (textCollectors.get(sessionId) ?? []).join("");
      return {
        stopReason: String(res?.stopReason ?? ""),
        text: collected,
      };
    } finally {
      textCollectors.delete(sessionId);
      inFlight = Math.max(0, inFlight - 1);
      scheduleIdleClose();
    }
  };

  return {
    ensureInit: spawnAndInit,
    ensureSession,
    prompt,
    getCapabilities: () => ({ ...agentCaps }),
    isRunning: () => Boolean(proc && !proc.killed),
    close: () => resetProc("ACP 客户端已关闭"),
  };
}

/**
 * 创建 ACP 投递器（串联 thread 映射、串行执行、自动 reply 与诚实 ack）。
 */
export function createAcpDeliverer({ acpClient, threadMapPath = "", dryRun = false, log = () => {} } = {}) {
  if (!acpClient && !dryRun) throw new Error("createAcpDeliverer 需要 acpClient");
  let threadMap = readThreadMap(threadMapPath);
  let tail = Promise.resolve();

  const runOne = async (task, bridgeApi) => {
    const id = String(task?.id ?? "").trim();
    const thread = String(task?.thread ?? "").trim();
    const explicitSession = String(task?.toSessionId ?? "").trim();
    const forceNew = task?.newSession === true;
    const mapped = !forceNew && thread ? String(threadMap[thread] ?? "").trim() : "";
    const wantedSession = explicitSession || mapped;
    const promptText = formatAcpPrompt(task);

    if (dryRun) {
      log(`[dry-run] task=${id} thread=${thread || "-"} wantedSession=${wantedSession || "new"}`);
      if (id && typeof bridgeApi?.ack === "function") await bridgeApi.ack([id]);
      return { ok: true, id, dryRun: true };
    }

    let sessionId = "";
    try {
      const s = await acpClient.ensureSession({ sessionId: wantedSession, forceNew });
      sessionId = s.sessionId;
      if (thread && sessionId && (!s.reused || threadMap[thread] !== sessionId)) {
        threadMap = { ...threadMap, [thread]: sessionId };
        writeThreadMap(threadMapPath, threadMap);
      }
      const out = await acpClient.prompt({ sessionId, text: promptText });
      const replyText = out.text.trim() || `(已完成，stopReason=${out.stopReason || "end_turn"})`;
      // 非回执任务：自动把 ACP 会话输出经 mesh 回执送回发起方。
      if (!task?.answers && typeof bridgeApi?.reply === "function") {
        await bridgeApi.reply(task, replyText, { fromSessionId: sessionId });
      }
      if (typeof bridgeApi?.reportHealth === "function") {
        bridgeApi.reportHealth({ state: "ok", at: Date.now() });
      }
      if (id && typeof bridgeApi?.ack === "function") {
        await bridgeApi.ack([id]);
      }
      return { ok: true, id, sessionId, reused: s.reused, text: replyText, stopReason: out.stopReason };
    } catch (err) {
      const msg = String(err?.message ?? err);
      const classified = classifyAgentError(msg);
      if (typeof bridgeApi?.reportHealth === "function") {
        const now = Date.now();
        bridgeApi.reportHealth({
          state: "limited",
          code: classified.code,
          reason: classified.reason,
          at: now,
          ...(classified.retryAfterSec > 0 ? { retryAfterAt: now + classified.retryAfterSec * 1000 } : {}),
        });
      }
      log(`ACP 执行失败（不 ack，等待重试）：id=${id} code=${classified.code} err=${msg}`);
      return { ok: false, id, sessionId, code: classified.code, reason: classified.reason, error: msg };
    }
  };

  return {
    getThreadMap: () => ({ ...threadMap }),
    handleTask: (task, bridgeApi) => {
      // 同一 ACP stdio 子进程内串行执行，避免多会话并发写乱或竞态。
      const next = tail.then(() => runOne(task, bridgeApi));
      tail = next.catch(() => {});
      return next;
    },
  };
}

function loadOrCreateStableId(meshRoot, kind, surface) {
  const path = join(meshRoot, `${kind}-${surface}-stable-id`);
  try {
    const s = readFileSync(path, "utf8").trim();
    if (/^[a-zA-Z0-9_-]{8,64}$/.test(s)) return s;
  } catch { /* 首次 */ }
  const id = randomBytes(12).toString("base64url");
  try {
    mkdirSync(meshRoot, { recursive: true });
    writeFileSync(path, id, { mode: 0o600 });
  } catch { /* 忽略 */ }
  return id;
}

function parseCli(argv) {
  const arg = (name, def = "") => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
  };
  const kind = arg("kind", "").toLowerCase();
  const preset = ACP_AGENTS[kind] ?? null;
  const cmd = arg("cmd", preset?.cmd ?? "");
  const rawArgs = arg("args", "");
  const args = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : (preset?.args ?? []);
  const paths = resolveMeshPaths({ argv });
  const dshHome = paths.dshHome;
  const profile = paths.profile;
  const surface = arg("surface", process.env.MESH_SURFACE || "acp").toLowerCase();
  const profileDir = paths.profileDir;
  const meshRoot = paths.meshRoot;
  return {
    kind,
    cmd,
    args,
    cwd: arg("cwd", process.cwd()),
    permission: arg("permission", "allow_once") === "deny" ? "deny" : "allow_once",
    timeoutMs: Number(arg("timeout-ms", "120000")) || 120_000,
    idleMs: argv.includes("--idle-ms") ? Number(arg("idle-ms", "1800000")) : 1_800_000,
    dshHome,
    meshHome: paths.meshHome || (paths.mode === "default" ? meshRoot : ""),
    profile,
    surface,
    profileDir,
    meshRoot,
    manifestReadOpts: paths.manifestReadOpts,
    agentId: arg("agent-id", `${kind}:${surface}`),
    label: arg("label", `${kind}_${surface}`),
    socketOverride: arg("socket", process.env.MESH_BRIDGE_SOCKET || ""),
    mapFile: arg("map-file", join(meshRoot, `acp-threads-${kind}-${surface}.json`)),
    pidFile: arg("pid-file", ""),
    noMcp: argv.includes("--no-mcp"),
    dryRun: argv.includes("--dry-run"),
  };
}

/** 从 pidfile 解析整数 PID（兼容纯数字或 JSON { pid }）。 */
export function readPidFile(pidFile) {
  if (!pidFile) return 0;
  try {
    const raw = readFileSync(pidFile, "utf8").trim();
    if (!raw) return 0;
    if (raw.startsWith("{")) {
      const obj = JSON.parse(raw);
      const p = Number(obj?.pid);
      return Number.isInteger(p) && p > 0 ? p : 0;
    }
    const p = Number(raw);
    return Number.isInteger(p) && p > 0 ? p : 0;
  } catch {
    return 0;
  }
}

/** 判断 PID 是否仍在运行（EPERM 视为存活，ESRCH 视为已退出）。 */
export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function acquirePidFile(pidFile, meta = {}) {
  if (!pidFile) return { acquired: true, release: () => {} };
  const existing = readPidFile(pidFile);
  if (existing && existing !== process.pid && isPidAlive(existing)) {
    return { acquired: false, existingPid: existing, release: () => {} };
  }
  try {
    mkdirSync(dirname(pidFile), { recursive: true });
    const tmp = `${pidFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, startedAt: Date.now(), ...meta }), { mode: 0o600 });
    renameSync(tmp, pidFile);
  } catch {
    /* 写 pidfile 失败不阻断单实例启动 */
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      if (readPidFile(pidFile) === process.pid) unlinkSync(pidFile);
    } catch { /* ignore */ }
  };
  return { acquired: true, release };
}

async function main() {
  const cfg = parseCli(process.argv.slice(2));
  const log = (m) => process.stderr.write(`[acp-bridge:${cfg.kind || "?"}] ${m}\n`);
  if (!cfg.kind || !cfg.cmd) {
    process.stderr.write(`用法：node lib/node/acp-bridge.mjs --kind <${Object.keys(ACP_AGENTS).join("|")}> [--cmd <bin>] [--args "..."]\n`);
    process.exit(2);
  }
  const pidGuard = acquirePidFile(cfg.pidFile, { kind: cfg.kind, surface: cfg.surface, agentId: cfg.agentId, cmd: cfg.cmd });
  if (!pidGuard.acquired) {
    log(`已有实例在运行（pid=${pidGuard.existingPid}），跳过重复启动`);
    process.exit(0);
  }
  process.once("exit", () => pidGuard.release());
  const version = (() => {
    try { return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version || "0.0.0"; }
    catch { return "0.0.0"; }
  })();
  const stableId = loadOrCreateStableId(cfg.meshRoot, cfg.kind, cfg.surface);
  const meshMcp = cfg.noMcp
    ? null
    : buildMeshMcpServer({
        command: process.execPath,
        kind: cfg.kind,
        profile: cfg.profile,
        meshHome: cfg.meshHome,
        dshHome: cfg.dshHome,
        agentType: cfg.label,
      });
  const mcpServers = meshMcp ? [meshMcp] : [];
  const acpClient = cfg.dryRun
    ? null
    : createAcpClient({
        cmd: cfg.cmd,
        args: cfg.args,
        cwd: cfg.cwd,
        mcpServers,
        permissionPolicy: cfg.permission,
        requestTimeoutMs: cfg.timeoutMs,
        idleMs: cfg.idleMs,
        elicitation: Boolean(ACP_AGENTS[cfg.kind]?.elicitation || /codebuddy/i.test(cfg.cmd)),
        authMethod: String(ACP_AGENTS[cfg.kind]?.authMethod || ""),
        mcpServerType: String(ACP_AGENTS[cfg.kind]?.mcpServerType || (/codebuddy/i.test(cfg.cmd) ? "stdio" : "")),
        version,
        log,
      });
  const deliverer = createAcpDeliverer({ acpClient, threadMapPath: cfg.mapFile, dryRun: cfg.dryRun, log });

  let bridge = null;
  let activeSocket = "";
  let stopping = false;

  const ensureBridge = () => {
    if (stopping) return;
    const targetSocket =
      cfg.socketOverride ||
      readNodeManifestFrom(cfg.manifestReadOpts)?.socketPath ||
      "";
    if (!targetSocket) {
      log("未找到有效的 mesh node.json（daemon 未启动或过期），10s 后重试");
      return;
    }
    if (bridge && activeSocket === targetSocket) return;
    if (bridge) {
      void bridge.stop();
      bridge = null;
    }
    activeSocket = targetSocket;
    bridge = startBridge({
      socketPath: targetSocket,
      agentId: cfg.agentId,
      stableId,
      agent: {
        kind: cfg.kind,
        label: cfg.label,
        tier: "full",
        wakeLevel: 3,
        presence: "connected",
      },
      onTask: deliverer.handleTask,
      log,
    });
    log(`已启动 ACP push 桥：agent=${cfg.agentId} cmd=${cfg.cmd} ${cfg.args.join(" ")} permission=${cfg.permission} mcp=${mcpServers.length ? "mesh" : "off"}`);
  };

  if (!cfg.dryRun && !existsSync(cfg.cmd) && !String(cfg.cmd).includes("/")) {
    log(`启动参数指向 PATH 命令：${cfg.cmd}（首次任务到来时按需启动）`);
  }
  ensureBridge();
  const watchTimer = setInterval(ensureBridge, 10_000);
  watchTimer.unref?.();

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(watchTimer);
    if (bridge) await bridge.stop();
    acpClient?.close();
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
