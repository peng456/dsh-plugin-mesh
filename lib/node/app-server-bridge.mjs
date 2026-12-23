#!/usr/bin/env node
/**
 * 通用 App-Server 唤醒桥（JSON-RPC 2.0 over stdio）：
 * 主要用于自带官方 app-server（thread/start、thread/resume、turn/start）且与桌面 App
 * 共享本地会话库的端（如 ChatGPT.app / Codex Desktop 内置 `codex app-server --stdio`）。
 *
 * 链路：
 *   daemon-node (UDS, push) ⇄ bridge.mjs ⇄ app-server-bridge.mjs ⇄ codex app-server --stdio
 *
 * 设计约束：
 *   · 懒启动（平时 0 子进程、0 token），空闲可回收，映射表落盘保留历史 thread；
 *   · 对话直接写入同源本地会话库（如 ~/.codex/state_5.sqlite），桌面 App 侧栏可见并可接续；
 *   · ServerRequest 审批默认 decline（permissionPolicy=allow_once 才 accept）；
 *   · 执行失败/超时绝不 ack，诚实回传错误态。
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
import { classifyAgentError } from "./registry.js";

/** 已核实支持 app-server 协议的桌面内置启动参数表。 */
export const APP_SERVER_AGENTS = {
  codex: {
    cmd: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    fallbackCmd: "codex",
    args: ["app-server", "--stdio"],
  },
};

export function resolveAppServerCmd(kind, explicitCmd = "") {
  if (explicitCmd) return explicitCmd;
  const preset = APP_SERVER_AGENTS[kind];
  if (!preset) return "";
  if (preset.cmd && existsSync(preset.cmd)) return preset.cmd;
  return preset.fallbackCmd || preset.cmd;
}

/** 构造注入 app-server 会话的提示词。 */
export function formatAppServerPrompt(task) {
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

/** 根据 permissionPolicy 构造 app-server ServerRequest 审批应答。 */
export function chooseAppServerApproval(method, permissionPolicy = "deny") {
  const allow = permissionPolicy === "allow_once";
  if (method === "mcpServer/elicitation/request") {
    return { action: allow ? "accept" : "decline" };
  }
  return { decision: allow ? "accept" : "decline" };
}

/**
 * 创建懒启动 app-server stdio 客户端。
 */
export function createAppServerClient({
  cmd,
  args = ["app-server", "--stdio"],
  cwd = process.cwd(),
  env = process.env,
  permissionPolicy = "deny",
  requestTimeoutMs = 180_000,
  idleMs = 300_000,
  version = "0.5.118",
  log = () => {},
} = {}) {
  let proc = null;
  let rl = null;
  let initPromise = null;
  let seq = 0;
  let inFlight = 0;
  let idleTimer = null;
  let stderrTail = "";
  const loadedThreads = new Set();
  const pending = new Map(); // id -> { resolve, reject, timer }
  const activeTurns = new Map(); // threadId -> { resolve, reject, timer, deltas, finalItems, turnId }

  const approvalPolicy = permissionPolicy === "allow_once" ? "on-request" : "never";

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const scheduleIdleClose = () => {
    clearIdleTimer();
    if (!(idleMs > 0) || !proc || inFlight > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (inFlight === 0 && proc) {
        log(`app-server 子进程空闲超过 ${idleMs}ms，自动回收（下次任务按需重启）`);
        resetProc("app-server 子进程空闲回收");
      }
    }, idleMs);
    idleTimer.unref?.();
  };

  const resetProc = (why = "app-server 连接已断开") => {
    clearIdleTimer();
    const cur = proc;
    proc = null;
    initPromise = null;
    loadedThreads.clear();
    if (rl) {
      try { rl.close(); } catch { /* ignore */ }
      rl = null;
    }
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(why));
      pending.delete(id);
    }
    for (const [tid, turn] of activeTurns.entries()) {
      clearTimeout(turn.timer);
      turn.reject(new Error(why));
      activeTurns.delete(tid);
    }
    if (cur && !cur.killed) {
      try { cur.kill("SIGTERM"); } catch { /* ignore */ }
    }
  };

  const writeMsg = (obj) => {
    if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
      throw new Error("app-server 子进程尚未就绪");
    }
    proc.stdin.write(JSON.stringify(obj) + "\n");
  };

  const sendRequest = (method, params, timeoutMs = requestTimeoutMs) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`app-server 请求 ${method} 超时（${timeoutMs}ms）`));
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
    const m = String(msg.method ?? "");
    if (
      /Approval$|requestApproval$|\/elicitation\/request$/.test(m)
    ) {
      try {
        writeMsg({ jsonrpc: "2.0", id: msg.id, result: chooseAppServerApproval(m, permissionPolicy) });
      } catch { /* ignore */ }
      return;
    }
    try {
      writeMsg({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${m}` } });
    } catch { /* ignore */ }
  };

  const handleNotification = (msg) => {
    const m = String(msg.method ?? "");
    const p = msg.params && typeof msg.params === "object" ? msg.params : {};
    const tid = String(p.threadId ?? "");
    if (!tid || !activeTurns.has(tid)) return;
    const state = activeTurns.get(tid);

    if (m === "item/agentMessage/delta" && typeof p.delta === "string") {
      state.deltas.push(p.delta);
      return;
    }
    if (m === "item/completed" && p.item && typeof p.item === "object") {
      if (p.item.type === "agentMessage" && typeof p.item.text === "string" && p.item.text.trim()) {
        state.finalItems.push(p.item.text);
      }
      return;
    }
    if (m === "turn/completed") {
      const turnObj = p.turn && typeof p.turn === "object" ? p.turn : {};
      if (state.turnId && turnObj.id && String(turnObj.id) !== state.turnId) return;
      activeTurns.delete(tid);
      clearTimeout(state.timer);

      if (turnObj.status === "failed" || turnObj.error) {
        const errMsg = turnObj.error?.message || turnObj.error?.codexErrorInfo || "app-server turn failed";
        state.reject(new Error(String(errMsg)));
        return;
      }

      const itemsText = Array.isArray(turnObj.items)
        ? turnObj.items
            .filter((it) => it && it.type === "agentMessage" && typeof it.text === "string" && it.text.trim())
            .map((it) => it.text)
        : [];
      const text = (itemsText.length ? itemsText : state.finalItems.length ? state.finalItems : [state.deltas.join("")]).join("\n\n").trim();
      state.resolve({ status: String(turnObj.status || "completed"), text });
    }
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
        log(`app-server 进程启动失败：${err?.message ?? err}`);
        if (proc === child) resetProc(`app-server 启动失败：${err?.message ?? err}`);
      });
      child.once("exit", (code, signal) => {
        const why = `app-server 进程退出（code=${code ?? "null"} signal=${signal ?? "null"}${stderrTail ? ` · ${stderrTail.trim().slice(-200)}` : ""}）`;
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
          handleNotification(msg);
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

      const initRes = await sendRequest("initialize", {
        clientInfo: { name: "dsh-plugin-mesh", version },
        capabilities: {},
      }, 30_000);
      writeMsg({ jsonrpc: "2.0", method: "initialized" });
      return initRes;
    })();
    try {
      return await initPromise;
    } catch (err) {
      resetProc(String(err?.message ?? err));
      throw err;
    }
  };

  const ensureThread = async ({ threadId = "", forceNew = false } = {}) => {
    await spawnAndInit();
    if (!forceNew && threadId) {
      if (loadedThreads.has(threadId)) return { threadId, reused: true };
      try {
        await sendRequest("thread/resume", { threadId, cwd, approvalPolicy }, 30_000);
        loadedThreads.add(threadId);
        return { threadId, reused: true };
      } catch (err) {
        log(`thread/resume(${threadId}) 失败，降级为新建线程：${err?.message ?? err}`);
      }
    }
    const created = await sendRequest("thread/start", { cwd, approvalPolicy }, 30_000);
    const newId = String(created?.thread?.id ?? "").trim();
    if (!newId) throw new Error("app-server thread/start 未返回 thread.id");
    loadedThreads.add(newId);
    return { threadId: newId, reused: false };
  };

  const runTurn = async ({ threadId, text }) => {
    clearIdleTimer();
    inFlight += 1;
    try {
      await spawnAndInit();
      const donePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const cur = activeTurns.get(threadId);
          activeTurns.delete(threadId);
          if (cur?.turnId) {
            try { writeMsg({ jsonrpc: "2.0", id: ++seq, method: "turn/interrupt", params: { threadId, turnId: cur.turnId } }); } catch { /* ignore */ }
          }
          reject(new Error(`app-server turn 超时（${requestTimeoutMs}ms）`));
        }, requestTimeoutMs);
        timer.unref?.();
        activeTurns.set(threadId, { resolve, reject, timer, deltas: [], finalItems: [], turnId: "" });
      });

      const res = await sendRequest("turn/start", {
        threadId,
        input: [{ type: "text", text: String(text ?? "") }],
      }, 30_000);
      const turnId = String(res?.turn?.id ?? "").trim();
      const cur = activeTurns.get(threadId);
      if (cur && turnId) cur.turnId = turnId;
      return await donePromise;
    } finally {
      activeTurns.delete(threadId);
      inFlight = Math.max(0, inFlight - 1);
      scheduleIdleClose();
    }
  };

  return {
    ensureInit: spawnAndInit,
    ensureThread,
    runTurn,
    isRunning: () => Boolean(proc && !proc.killed),
    close: () => resetProc("app-server 客户端已关闭"),
  };
}

/**
 * 创建 app-server 投递器（串行队列 + thread 复用 + 自动回执 + 失败不 ack）。
 */
export function createAppServerDeliverer({ appServerClient, threadMapPath = "", dryRun = false, log = () => {} } = {}) {
  if (!appServerClient) throw new Error("createAppServerDeliverer 需要 appServerClient");
  let threadMap = readThreadMap(threadMapPath);
  let tail = Promise.resolve();

  const runOne = async (task, bridgeApi) => {
    const id = String(task?.id ?? "").trim();
    const thread = String(task?.thread ?? "").trim();
    const explicitSession = String(task?.toSessionId ?? "").trim();
    const forceNew = task?.newSession === true;
    const mapped = !forceNew && thread ? String(threadMap[thread] ?? "").trim() : "";
    const wantedThread = explicitSession || mapped;
    const promptText = formatAppServerPrompt(task);

    if (dryRun) {
      if (!task?.answers && typeof bridgeApi?.reply === "function") {
        await bridgeApi.reply(task, "(dry-run)");
      }
      if (id && typeof bridgeApi?.ack === "function") await bridgeApi.ack([id]);
      return { ok: true, id, dryRun: true };
    }

    try {
      const { threadId, reused } = await appServerClient.ensureThread({ threadId: wantedThread, forceNew });
      if (thread && threadId && threadMap[thread] !== threadId) {
        threadMap = { ...threadMap, [thread]: threadId };
        writeThreadMap(threadMapPath, threadMap);
      }
      const res = await appServerClient.runTurn({ threadId, text: promptText });
      const replyText = String(res?.text ?? "").trim() || "(已完成，无文本输出)";
      if (!task?.answers && typeof bridgeApi?.reply === "function") {
        await bridgeApi.reply(task, replyText, { fromSessionId: threadId });
      }
      if (typeof bridgeApi?.reportHealth === "function") {
        bridgeApi.reportHealth({ state: "ok", at: Date.now() });
      }
      if (id && typeof bridgeApi?.ack === "function") {
        await bridgeApi.ack([id]);
      }
      return { ok: true, id, sessionId: threadId, reused, text: replyText };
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
      log(`app-server 任务失败（不 ack，等待重试）：id=${id} code=${classified.code} err=${msg}`);
      return { ok: false, id, code: classified.code, reason: classified.reason, error: msg };
    }
  };

  return {
    getThreadMap: () => ({ ...threadMap }),
    handleTask: (task, bridgeApi) => {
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
  } catch { /* 首次运行 */ }
  const id = randomBytes(12).toString("base64url");
  try {
    mkdirSync(meshRoot, { recursive: true });
    writeFileSync(path, id, { mode: 0o600 });
  } catch { /* ignore */ }
  return id;
}

function parseCli(argv) {
  const arg = (name, def = "") => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
  };
  const kind = arg("kind", "codex").toLowerCase();
  const preset = APP_SERVER_AGENTS[kind] ?? { cmd: "codex", args: ["app-server", "--stdio"] };
  const cmd = resolveAppServerCmd(kind, arg("cmd", ""));
  const rawArgs = arg("args", "");
  const args = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : preset.args;
  const dshHome = arg("dsh-home", process.env.DSH_HOME || join(homedir(), ".dsh"));
  const profile = arg("profile", process.env.MESH_PROFILE || "desktop");
  const surface = arg("surface", process.env.MESH_SURFACE || "desktop").toLowerCase();
  const profileDir = join(dshHome, "profiles", profile);
  const meshRoot = join(profileDir, "mesh");
  const idleRaw = arg("idle-ms", "");
  const idleMs = idleRaw !== "" ? Math.max(0, Number(idleRaw) || 0) : 300_000;
  return {
    kind,
    cmd,
    args,
    cwd: arg("cwd", process.cwd()),
    permission: arg("permission", "deny") === "allow_once" ? "allow_once" : "deny",
    idleMs,
    dshHome,
    profile,
    surface,
    profileDir,
    meshRoot,
    agentId: arg("agent-id", `${kind}:${surface}`),
    label: arg("label", `${kind}_${surface}`),
    socketOverride: arg("socket", process.env.MESH_BRIDGE_SOCKET || ""),
    mapFile: arg("map-file", join(meshRoot, `app-server-threads-${kind}-${surface}.json`)),
    dryRun: argv.includes("--dry-run"),
  };
}

async function main() {
  const cfg = parseCli(process.argv.slice(2));
  const log = (m) => process.stderr.write(`[app-server-bridge:${cfg.kind}] ${m}\n`);
  if (!cfg.cmd) {
    log(`无法定位 ${cfg.kind} app-server 可执行文件`);
    process.exit(1);
  }
  const manifest = cfg.socketOverride ? null : readNodeManifestFrom({ dshHome: cfg.dshHome, profileDir: cfg.profileDir });
  const socketPath = cfg.socketOverride || manifest?.socketPath || "";
  if (!socketPath) {
    log("找不到本机 daemon-node.sock");
    process.exit(1);
  }
  const version = (() => {
    try { return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version || "0.5.118"; }
    catch { return "0.5.118"; }
  })();
  const appServerClient = cfg.dryRun
    ? null
    : createAppServerClient({
        cmd: cfg.cmd,
        args: cfg.args,
        cwd: cfg.cwd,
        permissionPolicy: cfg.permission,
        idleMs: cfg.idleMs,
        version,
        log,
      });
  const stableId = loadOrCreateStableId(cfg.meshRoot, cfg.kind, cfg.surface);
  const deliverer = createAppServerDeliverer({
    appServerClient: appServerClient || { ensureThread: async () => ({ threadId: "dry", reused: false }), runTurn: async () => ({ text: "(dry-run)" }) },
    threadMapPath: cfg.mapFile,
    dryRun: cfg.dryRun,
    log,
  });
  const bridge = startBridge({
    socketPath,
    agentId: cfg.agentId,
    stableId,
    agent: { kind: cfg.kind, label: cfg.label, tier: "full", wakeLevel: 3, presence: "connected" },
    onTask: deliverer.handleTask,
    log,
  });
  log(`已启动 app-server push 桥：agent=${cfg.agentId} cmd=${cfg.cmd} ${cfg.args.join(" ")}`);
  const shutdown = async () => {
    await bridge.stop();
    appServerClient?.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  void main();
}
