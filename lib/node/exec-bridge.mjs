#!/usr/bin/env node
/**
 * 通用 headless CLI 唤醒桥（-p / --resume 兜底）：
 * 适用于**不支持 ACP**、但支持非交互执行（如 claude -p、codex exec、pi -p）的 CLI。
 *
 * 与 acp-bridge.mjs 同构，全部走独立进程 + lib/node/bridge.mjs 的 push 长连接：
 *   daemon-node (UDS, push) ⇄ bridge.mjs ⇄ exec-bridge.mjs ⇄ execFile(<cli>, argv)
 *
 * 设计原则：
 *   · 隔离在独立进程里，不拖重 daemon-node 主进程；
 *   · 全程 execFile(cmd, argv)，绝不拼 shell 字符串；
 *   · 失败（非 0 退出 / ENOENT / 超时）绝不 ack，保留在队列里诚实暴露错误；
 *   · 成功返回后自动经 bridgeApi.reply() 回执 answers=<taskId>，再 ack；
 *   · 默认需用户显式启动该桥才会执行外部任务（安全边界）。
 *
 * 用法：
 *   node lib/node/exec-bridge.mjs --kind claude-code [--profile desktop] [--surface cli]
 *                                 [--cwd /path] [--timeout-ms 180000]
 *                                 [--cmd /path/to/bin] [--dry-run]
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge } from "./bridge.mjs";
import { readNodeManifestFrom } from "./manifest.js";
import { classifyAgentError } from "./registry.js";

/** 各 CLI 的非交互参数模板（pure argv，不含 shell 拼接）。 */
export const EXEC_AGENTS = {
  "claude-code": {
    cmd: "claude",
    printArgs: (prompt) => ["-p", "--output-format", "json", prompt],
    resumeArgs: (sid, prompt) => ["-p", "--output-format", "json", "--resume", sid, prompt],
  },
  codex: {
    cmd: "codex",
    printArgs: (prompt) => ["exec", "--json", "--skip-git-repo-check", prompt],
    resumeArgs: (sid, prompt) => ["exec", "resume", "--json", "--skip-git-repo-check", sid, prompt],
  },
  codebuddy: {
    cmd: "codebuddy",
    printArgs: (prompt) => ["-p", "--output-format", "json", prompt],
    resumeArgs: (sid, prompt) => ["-p", "--output-format", "json", "--resume", sid, prompt],
  },
  workbuddy: {
    cmd: "codebuddy",
    printArgs: (prompt) => ["-p", "--output-format", "json", prompt],
    resumeArgs: (sid, prompt) => ["-p", "--output-format", "json", "--resume", sid, prompt],
  },
  pi: {
    cmd: "pi",
    printArgs: (prompt) => ["-p", prompt],
    resumeArgs: (sid, prompt) => ["-p", "--session-id", sid, prompt],
  },
  gemini: {
    cmd: "gemini",
    printArgs: (prompt) => ["-p", prompt],
    resumeArgs: (sid, prompt) => ["-p", "--resume", sid, prompt],
  },
  qwen: {
    cmd: "qwen",
    printArgs: (prompt) => ["-p", prompt],
    resumeArgs: null,
  },
  qoder: {
    cmd: "qodercli",
    printArgs: (prompt) => ["-p", prompt],
    resumeArgs: null,
  },
  kiro: {
    cmd: "kiro-cli",
    printArgs: (prompt) => ["chat", "--no-interactive", prompt],
    resumeArgs: null,
  },
};

/** 构造本次执行的 argv 数组（纯函数）。 */
export function buildExecArgs(preset, { prompt, sessionId = "", forceNew = false } = {}) {
  const text = String(prompt ?? "");
  const sid = !forceNew ? String(sessionId ?? "").trim() : "";
  if (sid && typeof preset?.resumeArgs === "function") {
    return preset.resumeArgs(sid, text);
  }
  if (typeof preset?.printArgs === "function") {
    return preset.printArgs(text);
  }
  return ["-p", text];
}

/** 构造注入 CLI 的提示词。 */
export function formatExecPrompt(task) {
  const id = String(task?.id ?? "").trim();
  const body = String(task?.task ?? "").trim();
  const fromAgent = String(task?.fromAgent ?? "").trim();
  const answers = String(task?.answers ?? "").trim();
  if (answers) return `[Mesh 回执] 任务 ${answers}${fromAgent ? `（来自 ${fromAgent}）` : ""}\n\n${body}`;
  return `[Mesh 任务]${id ? ` ${id}` : ""}${fromAgent ? `（来自 ${fromAgent}）` : ""}\n\n${body}`;
}

/** 从 CLI 输出（JSON / JSONL）里尽力提取 sessionId（没有则返回 ""）。 */
export function parseSessionId(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) return "";
  const tryObj = (obj) => {
    if (!obj || typeof obj !== "object") return "";
    const hit = obj.session_id ?? obj.sessionId ?? obj.conversation_id ?? obj.conversationId ?? obj.thread_id ?? obj.threadId ?? "";
    return typeof hit === "string" ? hit.trim() : "";
  };
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      for (const item of [...parsed].reverse()) {
        const id = tryObj(item);
        if (id) return id;
      }
      return "";
    }
    const id = tryObj(parsed);
    if (id) return id;
  } catch { /* 非单 JSON，继续按 JSONL 扫 */ }
  for (const line of text.split(/\r?\n/).reverse()) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const id = tryObj(JSON.parse(t));
      if (id) return id;
    } catch { /* 跳过非 JSON 行 */ }
  }
  return "";
}

/** 从 CLI 输出里提取正文（支持 JSON、codex JSONL 事件流、或普通文本）。 */
export function extractReplyText(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) return "";
  try {
    const obj = JSON.parse(text);
    if (Array.isArray(obj)) {
      for (const item of [...obj].reverse()) {
        if (!item || typeof item !== "object") continue;
        const body = item.result ?? item.response ?? item.text ?? item.message ?? item.output;
        if (typeof body === "string" && body.trim()) return body.trim();
      }
      return "";
    }
    if (obj && typeof obj === "object") {
      const body = obj.result ?? obj.response ?? obj.text ?? obj.message ?? obj.output;
      if (typeof body === "string" && body.trim()) return body.trim();
    }
  } catch { /* 非单 JSON，继续检查 JSONL 或普通文本 */ }
  const jsonlTexts = [];
  let sawJsonl = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const obj = JSON.parse(t);
      if (!obj || typeof obj !== "object") continue;
      sawJsonl = true;
      if (obj.type === "item.completed" && obj.item?.type === "agent_message" && typeof obj.item.text === "string" && obj.item.text.trim()) {
        jsonlTexts.push(obj.item.text.trim());
      } else if (typeof obj.result === "string" && obj.result.trim()) {
        jsonlTexts.push(obj.result.trim());
      }
    } catch { /* 跳过非 JSON 行 */ }
  }
  if (jsonlTexts.length) return jsonlTexts[jsonlTexts.length - 1];
  if (sawJsonl) return "";
  return text;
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
  } catch { /* 映射落盘失败不阻断 */ }
}

/** 构造默认的 CLI 运行器（无 shell 拼接、stdin="ignore" 避免 codex 等读 stdin 阻塞、超时诚实报错）。 */
export function makeExecRunner({ cmd, cwd = process.cwd(), env = process.env, timeoutMs = 180_000, dryRun = false, log = () => {} } = {}) {
  return (args) =>
    new Promise((resolve) => {
      if (dryRun) {
        log(`[dry-run] ${cmd} ${args.map((a) => JSON.stringify(a)).join(" ")}`);
        resolve({ ok: true, code: 0, stdout: "", stderr: "", dryRun: true });
        return;
      }
      const maxBytes = 4 * 1024 * 1024;
      let child;
      try {
        child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        resolve({ ok: false, code: -1, error: String(err?.message ?? err).trim(), stdout: "", stderr: "" });
        return;
      }
      let stdout = "";
      let stderr = "";
      let done = false;
      let timedOut = false;
      const timer = timeoutMs > 0 ? setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 1500).unref?.();
      }, timeoutMs) : null;
      timer?.unref?.();

      const finish = (res) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(res);
      };

      child.stdout?.on("data", (chunk) => {
        if (stdout.length < maxBytes) stdout += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        if (stderr.length < maxBytes) stderr += String(chunk);
      });
      child.once("error", (err) => {
        finish({ ok: false, code: -1, error: String(err?.message ?? err).trim(), stdout, stderr });
      });
      child.once("close", (code) => {
        if (!timedOut && code === 0) {
          finish({ ok: true, code: 0, stdout, stderr });
          return;
        }
        finish({
          ok: false,
          code: typeof code === "number" ? code : -1,
          error: timedOut
            ? `CLI 执行超时（${timeoutMs}ms）`
            : String(stderr || `CLI 退出码 ${code ?? "unknown"}`).trim(),
          stdout,
          stderr,
        });
      });
    });
}

/** 创建 exec-bridge 投递器（串行队列 + thread 复用 + 自动回执 + 失败不 ack）。 */
export function createExecDeliverer({ runExec, preset, threadMapPath = "", dryRun = false, log = () => {} } = {}) {
  if (typeof runExec !== "function") throw new Error("createExecDeliverer 需要 runExec");
  let threadMap = readThreadMap(threadMapPath);
  let tail = Promise.resolve();

  const runOne = async (task, bridgeApi) => {
    const id = String(task?.id ?? "").trim();
    const thread = String(task?.thread ?? "").trim();
    const explicitSession = String(task?.toSessionId ?? "").trim();
    const forceNew = task?.newSession === true;
    const mapped = !forceNew && thread ? String(threadMap[thread] ?? "").trim() : "";
    const wantedSession = explicitSession || mapped;
    const prompt = formatExecPrompt(task);
    const args = buildExecArgs(preset, { prompt, sessionId: wantedSession, forceNew });

    const res = await runExec(args);
    if (!res || res.ok !== true) {
      const msg = res?.error || `CLI 退出码 ${res?.code ?? "unknown"}`;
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
      log(`CLI 执行失败（不 ack，等待重试）：id=${id} code=${classified.code} err=${msg}`);
      return { ok: false, id, code: classified.code, reason: classified.reason, error: msg };
    }

    const sessionId = parseSessionId(res.stdout) || wantedSession;
    if (thread && sessionId && threadMap[thread] !== sessionId) {
      threadMap = { ...threadMap, [thread]: sessionId };
      writeThreadMap(threadMapPath, threadMap);
    }

    const replyText = dryRun ? "(dry-run)" : (extractReplyText(res.stdout) || "(已完成，无文本输出)");
    if (!task?.answers && typeof bridgeApi?.reply === "function") {
      await bridgeApi.reply(task, replyText, sessionId ? { fromSessionId: sessionId } : {});
    }
    if (typeof bridgeApi?.reportHealth === "function") {
      bridgeApi.reportHealth({ state: "ok", at: Date.now() });
    }
    if (id && typeof bridgeApi?.ack === "function") {
      await bridgeApi.ack([id]);
    }
    return { ok: true, id, sessionId, reused: Boolean(wantedSession && !forceNew), text: replyText };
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
  const basePreset = EXEC_AGENTS[kind] ?? { cmd: arg("cmd", ""), printArgs: (p) => ["-p", p], resumeArgs: null };
  const cmd = arg("cmd", basePreset.cmd || "");
  const dshHome = arg("dsh-home", process.env.DSH_HOME || join(homedir(), ".dsh"));
  const profile = arg("profile", process.env.MESH_PROFILE || "desktop");
  const surface = arg("surface", process.env.MESH_SURFACE || "cli").toLowerCase();
  const profileDir = join(dshHome, "profiles", profile);
  const meshRoot = join(profileDir, "mesh");
  return {
    kind,
    cmd,
    preset: { ...basePreset, cmd },
    cwd: arg("cwd", process.cwd()),
    timeoutMs: Number(arg("timeout-ms", "180000")) || 180_000,
    dshHome,
    profile,
    surface,
    profileDir,
    meshRoot,
    agentId: arg("agent-id", `${kind}:${surface}`),
    label: arg("label", `${kind}_${surface}`),
    socketOverride: arg("socket", process.env.MESH_BRIDGE_SOCKET || ""),
    mapFile: arg("map-file", join(meshRoot, `exec-threads-${kind}-${surface}.json`)),
    pidFile: arg("pid-file", ""),
    dryRun: argv.includes("--dry-run"),
  };
}

/** 从 pidfile 解析整数 PID（兼容纯数字或 JSON { pid }）。 */
export function readPidFile(pidFile) {
  if (!pidFile) return 0;
  try {
    const raw = readFileSync(pidFile, "utf8").trim();
    if (!raw) return 0;
    const p = raw.startsWith("{") ? Number(JSON.parse(raw)?.pid) : Number(raw);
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
  const log = (m) => process.stderr.write(`[exec-bridge:${cfg.kind || "?"}] ${m}\n`);
  if (!cfg.kind || !cfg.cmd) {
    process.stderr.write(`用法：node lib/node/exec-bridge.mjs --kind <${Object.keys(EXEC_AGENTS).join("|")}> [--cmd <bin>]\n`);
    process.exit(2);
  }
  const pidGuard = acquirePidFile(cfg.pidFile, { kind: cfg.kind, surface: cfg.surface, agentId: cfg.agentId, cmd: cfg.cmd });
  if (!pidGuard.acquired) {
    log(`已有实例在运行（pid=${pidGuard.existingPid}），跳过重复启动`);
    process.exit(0);
  }
  process.once("exit", () => pidGuard.release());
  const stableId = loadOrCreateStableId(cfg.meshRoot, cfg.kind, cfg.surface);
  const execEnv = cfg.label ? { ...process.env, MESH_AGENT_TYPE: cfg.label } : process.env;
  const deliverer = createExecDeliverer({
    runExec: makeExecRunner({ cmd: cfg.cmd, cwd: cfg.cwd, env: execEnv, timeoutMs: cfg.timeoutMs, dryRun: cfg.dryRun, log }),
    preset: cfg.preset,
    threadMapPath: cfg.mapFile,
    dryRun: cfg.dryRun,
    log,
  });

  let bridge = null;
  let activeSocket = "";
  let stopping = false;

  const ensureBridge = () => {
    if (stopping) return;
    const targetSocket =
      cfg.socketOverride ||
      readNodeManifestFrom({ dshHome: cfg.dshHome, profileDir: cfg.profileDir })?.socketPath ||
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
    log(`已启动 exec push 桥：agent=${cfg.agentId} cmd=${cfg.cmd}`);
  };

  ensureBridge();
  const watchTimer = setInterval(ensureBridge, 10_000);
  watchTimer.unref?.();

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(watchTimer);
    if (bridge) await bridge.stop();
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
