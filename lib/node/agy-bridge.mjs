#!/usr/bin/env node
/**
 * Antigravity Sidecar 唤醒桥：复用 bridge.mjs 与本机 daemon-node 建立持久 UDS 长连接，
 * 声明 delivery="push" + presence="connected"，收到任务后经 `agentapi` 注入桌面端会话。
 *
 * 注意：
 *   · `agentapi send-message --as-user` 仅在 Antigravity 托管的 Sidecar 内可用；
 *   · `agentapi` 退出码 0 仅表示消息已入会话队列（ack = enqueued_to_host），
 *     业务回执仍由被唤醒的会话调用 `mesh_run({ peer: "local", answers: "<id>", task: "..." })` 送回；
 *   · 找不到 node.json 时周期重试而不退出，避免 Sidecar 被频繁重启。
 *
 * 用法：
 *   node lib/node/agy-bridge.mjs [--profile desktop] [--dsh-home ~/.dsh]
 *                                [--agent-id antigravity:desktop] [--model flash]
 *                                [--socket /path/to/daemon.sock] [--agentapi /path/to/agentapi]
 *                                [--map-file /path/to/threads.json] [--dry-run]
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge } from "./bridge.mjs";
import { dispatchTask, getWorkbench } from "./client.js";
import { ensureDaemon } from "./ensure-daemon.mjs";
import { readNodeManifestFrom } from "./manifest.js";
import { resolveMeshPaths } from "./paths.mjs";
import { probeAllAgents } from "./probe-agents.mjs";
import { findAliasConflict, normalizeAgentAlias } from "./registry.js";

const DEFAULT_AGENTAPI = join(homedir(), ".gemini", "antigravity", "bin", "agentapi");
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** 从 agentapi 输出里尽量提取会话 ID（优先 JSON，其次 UUID）。 */
export function parseConversationId(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) return "";
  try {
    const parsed = JSON.parse(text);
    const hit =
      parsed?.conversationId ??
      parsed?.conversation_id ??
      parsed?.id ??
      parsed?.conversation?.id ??
      "";
    if (typeof hit === "string" && hit.trim()) return hit.trim();
  } catch {
    /* 非 JSON 输出，退回 UUID 匹配 */
  }
  const m = UUID_RE.exec(text);
  return m ? m[0] : "";
}

/** 生成注入到 AGY 会话的文本（纯函数，含回执指令；回执本身不再要求回执）。 */
export function formatAgyPrompt(task, { agentId = "antigravity:desktop" } = {}) {
  const id = String(task?.id ?? "").trim();
  const body = String(task?.task ?? "").trim();
  const thread = String(task?.thread ?? "").trim();
  const fromAgent = String(task?.fromAgent ?? "").trim();
  const fromSessionId = String(task?.fromSessionId ?? "").trim();
  const answers = String(task?.answers ?? "").trim();
  const fromLine = [fromAgent && `来源 agent: ${fromAgent}`, fromSessionId && `来源会话: ${fromSessionId}`]
    .filter(Boolean)
    .join(" · ");

  if (answers) {
    return [
      `[Mesh 回执] 任务 ${answers}${fromLine ? `（${fromLine}）` : ""}`,
      thread ? `thread: ${thread}` : "",
      "",
      body,
    ]
      .filter((line, i, arr) => line !== "" || (i > 0 && arr[i - 1] !== ""))
      .join("\n");
  }

  const replyHints = id
    ? [
        "",
        "---",
        `任务 ID: ${id}${thread ? ` · thread: ${thread}` : ""}${fromLine ? ` · ${fromLine}` : ""}`,
        `完成后请调用 mesh_run 回执（本机回传即可，mesh 节点会路由给发起方）：`,
        `mesh_run({ peer: "local", agent: "${agentId}", answers: "${id}", task: "<你的结果摘要>" })`,
      ]
    : [];

  return [`[Mesh 任务]${fromLine ? `（${fromLine}）` : ""}`, "", body, ...replyHints].join("\n");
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
    /* 映射落盘失败不阻断单次投递 */
  }
}

/** 构造默认的 agentapi 调用器（异步 execFile，无 shell 拼接风险）。 */
export function makeAgentApiRunner({ agentApiPath = DEFAULT_AGENTAPI, timeoutMs = 30_000, dryRun = false, log = () => {} } = {}) {
  return (args) =>
    new Promise((resolve) => {
      if (dryRun) {
        log(`[dry-run] ${agentApiPath} ${args.map((a) => JSON.stringify(a)).join(" ")}`);
        resolve({ ok: true, code: 0, stdout: "", stderr: "", dryRun: true });
        return;
      }
      execFile(agentApiPath, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            code: typeof err.code === "number" ? err.code : -1,
            error: String(stderr || err.message || err).trim(),
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          });
          return;
        }
        resolve({ ok: true, code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      });
    });
}

/**
 * 创建 AGY 投递处理器（纯依赖注入，便于单测）。
 * 成功入队才 ack；失败不 ack，留给 daemon 租约过期后重试/观测。
 */
export function createAgyDeliverer({
  runAgentApi,
  threadMapPath = "",
  agentId = "antigravity:desktop",
  model = "",
  log = () => {},
} = {}) {
  if (typeof runAgentApi !== "function") throw new Error("createAgyDeliverer 需要 runAgentApi");
  let threadMap = readThreadMap(threadMapPath);

  const decideCommand = (task) => {
    const prompt = formatAgyPrompt(task, { agentId });
    const explicitSession = String(task?.toSessionId ?? "").trim();
    const thread = String(task?.thread ?? "").trim();
    const forceNew = task?.newSession === true;
    const mappedSession = !forceNew && thread ? String(threadMap[thread] ?? "").trim() : "";
    const targetSession = explicitSession || mappedSession;
    const title = String(task?.answers ? `Mesh 回执 ${task.answers}` : thread ? `Mesh: ${thread}` : `Mesh: ${String(task?.id ?? "task").slice(0, 16)}`).slice(0, 60);

    if (targetSession) {
      const args = ["send-message", "--as-user"];
      if (model) args.push(`--model=${model}`);
      args.push(`--title=${title}`, targetSession, prompt);
      return { mode: "send-message", targetSession, thread, args };
    }
    const args = ["new-conversation"];
    if (model) args.push(`--model=${model}`);
    args.push(`--title=${title}`, prompt);
    return { mode: "new-conversation", targetSession: "", thread, args };
  };

  return {
    decideCommand,
    getThreadMap: () => ({ ...threadMap }),
    handleTask: async (task, bridgeApi) => {
      const id = String(task?.id ?? "").trim();
      const plan = decideCommand(task);
      log(`投递任务 id=${id || "(no-id)"} mode=${plan.mode}${plan.targetSession ? ` conv=${plan.targetSession}` : ""}`);
      const res = await runAgentApi(plan.args);
      if (!res || res.ok !== true) {
        log(`agentapi 失败（不 ack，等待租约重试）：id=${id} err=${res?.error ?? "unknown"}`);
        return { ok: false, id, mode: plan.mode, error: res?.error ?? "agentapi 失败" };
      }
      let conversationId = plan.targetSession;
      if (plan.mode === "new-conversation") {
        conversationId = parseConversationId(res.stdout);
        if (conversationId && plan.thread) {
          threadMap = { ...threadMap, [plan.thread]: conversationId };
          writeThreadMap(threadMapPath, threadMap);
        }
      }
      if (id && typeof bridgeApi?.ack === "function") {
        await bridgeApi.ack([id]);
      }
      return { ok: true, id, mode: plan.mode, conversationId, enqueued: true };
    },
  };
}

function loadOrCreateStableId(meshRoot, surface) {
  const path = join(meshRoot, `antigravity-${surface}-stable-id`);
  try {
    const s = readFileSync(path, "utf8").trim();
    if (/^[a-zA-Z0-9_-]{8,64}$/.test(s)) return s;
  } catch {
    /* 首次生成 */
  }
  const id = randomBytes(12).toString("base64url");
  try {
    mkdirSync(meshRoot, { recursive: true });
    writeFileSync(path, id, { mode: 0o600 });
  } catch {
    /* 忽略落盘失败 */
  }
  return id;
}

function parseCli(argv) {
  const arg = (name, def = "") => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
  };
  const paths = resolveMeshPaths({ argv });
  const surface = arg("surface", process.env.MESH_SURFACE || "desktop").toLowerCase();
  const meshRoot = paths.meshRoot;
  return {
    mode: paths.mode,
    meshHome: paths.meshHome,
    dshHome: paths.dshHome,
    profile: paths.profile,
    surface,
    profileDir: paths.profileDir,
    meshRoot,
    manifestReadOpts: paths.manifestReadOpts,
    agentId: arg("agent-id", `antigravity:${surface}`),
    label: arg("label", `Antigravity_${surface}`),
    socketOverride: arg("socket", process.env.MESH_BRIDGE_SOCKET || ""),
    agentApiPath: arg("agentapi", process.env.AGY_AGENTAPI || DEFAULT_AGENTAPI),
    model: arg("model", process.env.AGY_MODEL || ""),
    mapFile: arg("map-file", join(meshRoot, `agy-threads-${surface}.json`)),
    dryRun: argv.includes("--dry-run"),
  };
}

/** 渲染 AGY 右侧栏 Mesh 工作台（对齐 DSH Mesh 视觉规范；单文件零外部依赖，自适应浅/深色主题）。 */
export function renderAgyPanelHtml({ csrfToken = "" } = {}) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="mesh-csrf" content="${String(csrfToken).replace(/[^A-Za-z0-9_-]/g, "")}" />
<title>Mesh 工作台</title>
<style>
  :root {
    --bg: #f6f7f9;
    --surface: #ffffff;
    --surface-2: #f1f3f5;
    --line: #e6e8ec;
    --line-2: #d6dae1;
    --fg: #181a1f;
    --muted: #6b7280;
    --accent: #2563eb;
    --ok: #10b981;
    --warn: #f59e0b;
    --err: #ef4444;
    --idle: #9ca3af;
    --shadow-sm: 0 1px 2px rgba(15, 23, 42, .04);
    --ease: cubic-bezier(0.23, 1, 0.32, 1);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111317;
      --surface: #181b21;
      --surface-2: #22262f;
      --line: #2a2f3a;
      --line-2: #383f4d;
      --fg: #eef1f5;
      --muted: #94a0b2;
      --accent: #60a5fa;
      --ok: #34d399;
      --warn: #fbbf24;
      --err: #f87171;
      --idle: #64748b;
      --shadow-sm: 0 1px 2px rgba(0, 0, 0, .28);
    }
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--fg);
    font: 13px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
    overscroll-behavior: contain;
  }
  button { font: inherit; color: inherit; }

  .shell {
    display: flex;
    flex-direction: column;
    min-height: 100%;
  }

  /* 顶栏（对齐 DSH Mesh 工作台） */
  .topbar {
    position: sticky;
    top: 0;
    z-index: 10;
    background: color-mix(in srgb, var(--surface) 92%, transparent);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--line);
    padding: 10px 14px 8px;
  }
  .toprow {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .logo {
    width: 26px;
    height: 26px;
    border-radius: 8px;
    display: grid;
    place-items: center;
    background: var(--surface-2);
    border: 1px solid var(--line);
    color: var(--fg);
    flex: 0 0 auto;
  }
  .wordmark {
    font-size: 14px;
    font-weight: 600;
    letter-spacing: -0.015em;
  }
  .wordsub {
    font-size: 11.5px;
    color: var(--muted);
  }
  .topright {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 0 0 auto;
  }
  .health {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    color: var(--muted);
    white-space: nowrap;
  }
  .health strong {
    color: var(--fg);
    font-weight: 500;
  }
  .icon-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 28px;
    padding: 0 9px;
    border-radius: 8px;
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--fg);
    font-size: 12px;
    cursor: pointer;
    transition: background 140ms var(--ease), border-color 140ms var(--ease), transform 110ms var(--ease);
  }
  .icon-btn:hover { background: var(--surface-2); border-color: var(--line-2); }
  .icon-btn:active { transform: scale(0.97); }
  .icon-btn.is-loading svg { animation: spin 750ms linear infinite; }

  /* 分段标签栏（对齐 .mesh-tabs） */
  .tabs {
    display: flex;
    align-items: center;
    gap: 2px;
    margin-top: 9px;
    padding: 3px;
    border-radius: 9px;
    background: var(--surface-2);
    overflow-x: auto;
    scrollbar-width: none;
  }
  .tabs::-webkit-scrollbar { display: none; }
  .tab {
    flex: 1 0 auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    border: 0;
    background: transparent;
    color: var(--muted);
    font-size: 12px;
    font-weight: 500;
    line-height: 1;
    padding: 6px 9px;
    border-radius: 7px;
    cursor: pointer;
    white-space: nowrap;
    transition: background 160ms var(--ease), color 160ms var(--ease), box-shadow 160ms var(--ease), transform 110ms var(--ease);
  }
  .tab:hover { color: var(--fg); }
  .tab:active { transform: scale(0.98); }
  .tab.active {
    background: var(--surface);
    color: var(--fg);
    font-weight: 600;
    box-shadow: var(--shadow-sm), inset 0 -2px 0 var(--accent);
  }
  .count {
    min-width: 16px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--bg);
    color: var(--muted);
    font-size: 10px;
    line-height: 16px;
    text-align: center;
    font-variant-numeric: tabular-nums;
  }
  .tab.active .count {
    background: var(--surface-2);
    color: var(--fg);
  }

  /* 主体 */
  .main {
    flex: 1 1 auto;
    padding: 12px 14px 18px;
    max-width: 960px;
    width: 100%;
    margin: 0 auto;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: 10px;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 14px;
    padding: 12px 13px;
    box-shadow: var(--shadow-sm);
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  .card.is-full { grid-column: 1 / -1; }
  .card-head {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .card-logo {
    width: 34px;
    height: 34px;
    border-radius: 10px;
    display: grid;
    place-items: center;
    background: var(--surface-2);
    border: 1px solid var(--line);
    color: var(--fg);
    font-size: 13px;
    font-weight: 600;
    position: relative;
    flex: 0 0 auto;
  }
  .card-logo.is-lg {
    width: 40px;
    height: 40px;
    border-radius: 11px;
    font-size: 15px;
  }
  .card-logo .dot {
    position: absolute;
    right: -2px;
    bottom: -2px;
    box-shadow: 0 0 0 2px var(--surface);
  }
  .card-headtext { flex: 1; min-width: 0; }
  .card-title {
    font-size: 13.5px;
    font-weight: 600;
    letter-spacing: -0.01em;
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .card-sub {
    font-size: 11.5px;
    color: var(--muted);
    margin-top: 1px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .card-link {
    margin-left: auto;
    border: 0;
    background: transparent;
    color: var(--muted);
    font-size: 11.5px;
    cursor: pointer;
    padding: 4px 6px;
    border-radius: 6px;
    white-space: nowrap;
    flex: 0 0 auto;
  }
  .card-link:hover { background: var(--surface-2); color: var(--fg); }

  /* 概览数字条 */
  .stats {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 8px;
  }
  .stat {
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 8px 10px;
    min-width: 0;
  }
  .stat-val {
    font-size: 18px;
    font-weight: 650;
    line-height: 1.2;
    letter-spacing: -0.02em;
    font-variant-numeric: tabular-nums;
  }
  .stat-val.is-ok { color: var(--ok); }
  .stat-lbl {
    font-size: 11px;
    color: var(--muted);
    margin-top: 2px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* 列表行（对齐 .mesh-row / .mesh-avatar） */
  .list { display: flex; flex-direction: column; }
  .row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 6px;
    border-radius: 10px;
    border-top: 1px solid var(--line);
    min-width: 0;
    transition: background 140ms var(--ease);
  }
  .row:first-child { border-top: 0; }
  .row:hover { background: var(--bg); }
  .row.is-offline .row-name, .row.is-offline .avatar { opacity: .6; }
  .avatar {
    position: relative;
    flex: 0 0 auto;
    width: 32px;
    height: 32px;
    border-radius: 9px;
    display: grid;
    place-items: center;
    background: var(--bg);
    border: 1px solid var(--line);
    color: var(--muted);
    font-size: 12px;
    font-weight: 650;
  }
  .avatar.is-sm { width: 28px; height: 28px; border-radius: 8px; font-size: 11.5px; }
  .avatar .dot {
    position: absolute;
    right: -2px;
    bottom: -2px;
    box-shadow: 0 0 0 2px var(--surface);
  }
  .row-main { flex: 1; min-width: 0; }
  .row-name {
    font-size: 12.5px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .row-sub {
    font-size: 11px;
    color: var(--muted);
    margin-top: 1px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .row-end {
    margin-left: auto;
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  /* 状态点与徽章（对齐 DSH Mesh 诚实状态） */
  .dot {
    position: relative;
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 999px;
    flex: 0 0 auto;
    background: var(--idle);
  }
  .dot.is-ok { background: var(--ok); }
  .dot.is-warn { background: var(--warn); }
  .dot.is-err { background: var(--err); }
  .dot.is-idle { background: var(--idle); }
  .dot.pulse::after {
    content: "";
    position: absolute;
    inset: -3px;
    border-radius: 999px;
    border: 1.5px solid var(--ok);
    opacity: 0;
    animation: dot-ping 3.2s var(--ease) infinite;
  }
  .state {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--muted);
    white-space: nowrap;
  }
  .state.is-ok { color: var(--fg); }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 7px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 500;
    background: var(--surface-2);
    border: 1px solid var(--line);
    color: var(--muted);
    white-space: nowrap;
  }
  .chip.is-ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 35%, var(--line)); background: color-mix(in srgb, var(--ok) 8%, transparent); }
  .chip.is-warn { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 35%, var(--line)); background: color-mix(in srgb, var(--warn) 8%, transparent); }
  .chip.is-err { color: var(--err); border-color: color-mix(in srgb, var(--err) 35%, var(--line)); background: color-mix(in srgb, var(--err) 8%, transparent); }

  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 2px 6px;
    font-size: 11.5px;
    color: var(--muted);
    font-weight: 600;
  }
  .group { margin-bottom: 12px; }
  .card-foot-btn {
    width: 100%;
    border: 0;
    border-top: 1px solid var(--line);
    background: transparent;
    color: var(--muted);
    font-size: 12px;
    padding: 8px 4px 2px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
  }
  .card-foot-btn:hover { color: var(--fg); }

  /* 折叠技术详情 */
  details.meta {
    border-top: 1px solid var(--line);
    padding-top: 8px;
  }
  details.meta summary {
    font-size: 11.5px;
    color: var(--muted);
    cursor: pointer;
    user-select: none;
    list-style: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  details.meta summary::-webkit-details-marker { display: none; }
  details.meta summary:hover { color: var(--fg); }
  .kv {
    margin-top: 8px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 8px 10px;
  }
  .kv-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    min-width: 0;
  }
  .kv-k { color: var(--muted); font-size: 11px; flex: 0 0 auto; }
  .kv-v { color: var(--fg); font-size: 11px; word-break: break-all; text-align: right; }

  .banner {
    background: color-mix(in srgb, var(--err) 9%, var(--surface));
    border: 1px solid color-mix(in srgb, var(--err) 35%, var(--line));
    color: var(--err);
    padding: 9px 12px;
    border-radius: 12px;
    margin-bottom: 10px;
    font-size: 12px;
  }
  .empty {
    color: var(--muted);
    font-size: 12px;
    padding: 16px 8px;
    text-align: center;
  }
  .copy-btn {
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--muted);
    border-radius: 6px;
    padding: 2px 7px;
    font-size: 11px;
    cursor: pointer;
  }
  .copy-btn:hover { color: var(--fg); border-color: var(--line-2); }
  .toggle-btn {
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--fg);
    border-radius: 7px;
    padding: 3px 8px;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    transition: background 140ms var(--ease), border-color 140ms var(--ease);
  }
  .toggle-btn:hover { background: var(--surface-2); border-color: var(--line-2); }
  .toggle-btn.is-on { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, var(--line)); }
  .roles { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 3px; }
  .role-btn {
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--muted);
    border-radius: 999px;
    padding: 2px 8px;
    font-size: 11px;
    cursor: pointer;
  }
  .role-btn.is-on {
    color: var(--accent);
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 10%, transparent);
    font-weight: 600;
  }
  .alias-editor {
    margin: 4px 6px 8px;
    padding: 9px;
    border-radius: 10px;
    background: var(--bg);
    border: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .alias-editor input {
    width: 100%;
    height: 30px;
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--fg);
    border-radius: 7px;
    padding: 0 8px;
    font: inherit;
    font-size: 12px;
  }
  .alias-actions { display: flex; justify-content: flex-end; gap: 6px; }
  .log-box {
    margin-top: 6px;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 7px 9px;
    font: 10.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
    color: var(--muted);
    white-space: pre-wrap;
    word-break: break-all;
    max-height: 150px;
    overflow: auto;
  }
  .dispatch-form { display: flex; flex-direction: column; gap: 8px; }
  .dispatch-row { display: flex; gap: 6px; }
  .dispatch-form select, .dispatch-form textarea {
    width: 100%;
    border: 1px solid var(--line);
    background: var(--bg);
    color: var(--fg);
    border-radius: 8px;
    padding: 7px 9px;
    font: inherit;
    font-size: 12px;
  }
  .dispatch-form textarea { min-height: 60px; resize: vertical; }
  .dispatch-msg { font-size: 11.5px; color: var(--muted); }
  .dispatch-msg.is-ok { color: var(--ok); }
  .dispatch-msg.is-err { color: var(--err); }
  .primary-btn {
    border: 1px solid var(--fg);
    background: var(--fg);
    color: var(--surface);
    border-radius: 8px;
    padding: 6px 12px;
    font-size: 12px;
    font-weight: 550;
    cursor: pointer;
    white-space: nowrap;
  }
  .primary-btn:disabled { opacity: .5; cursor: default; }
  .task-desc {
    font-size: 11.5px;
    color: var(--muted);
    margin-top: 2px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .foot-note {
    margin-top: 10px;
    text-align: center;
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .main.is-web {
    padding: 8px 10px 10px;
    max-width: none;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .web-pane {
    display: none;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 460px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--surface);
    overflow: hidden;
    box-shadow: var(--shadow-sm);
  }
  .web-pane.is-open { display: flex; }
  .web-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 7px 9px;
    border-bottom: 1px solid var(--line);
    background: var(--surface-2);
    flex-wrap: wrap;
  }
  .web-bar select {
    flex: 1 1 150px;
    min-width: 0;
    height: 26px;
    border: 1px solid var(--line);
    border-radius: 7px;
    background: var(--surface);
    color: var(--fg);
    font-size: 11.5px;
    padding: 0 7px;
  }
  .web-frame {
    flex: 1 1 auto;
    width: 100%;
    min-height: 420px;
    border: 0;
    background: #fff;
  }
  .web-empty {
    flex: 1 1 auto;
    display: grid;
    place-items: center;
    padding: 24px 16px;
    text-align: center;
    color: var(--muted);
    font-size: 12px;
  }

  @keyframes spin { to { transform: rotate(360deg); } }
  @keyframes dot-ping {
    0% { transform: scale(.8); opacity: .75; }
    65%, 100% { transform: scale(1.7); opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .dot.pulse::after, .icon-btn.is-loading svg { animation: none; }
  }
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="toprow">
      <div class="brand">
        <div class="logo" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="5" r="2.6"></circle>
            <circle cx="5.5" cy="18" r="2.6"></circle>
            <circle cx="18.5" cy="18" r="2.6"></circle>
            <path d="M10.8 7.3 6.8 15.6M13.2 7.3l4 8.3M8.2 18h7.6"></path>
          </svg>
        </div>
        <span class="wordmark">Mesh</span>
        <span class="wordsub">工作台</span>
      </div>
      <div class="topright">
        <div class="health" id="health">
          <span class="dot is-idle"></span>
          <span>连接中</span>
        </div>
        <button class="icon-btn" id="refresh" title="刷新状态">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 12a9 9 0 1 1-2.64-6.36"></path>
            <polyline points="21 3 21 9 15 9"></polyline>
          </svg>
          <span>刷新</span>
        </button>
      </div>
    </div>
    <nav class="tabs" role="tablist" aria-label="Mesh 导航">
      <button class="tab active" data-tab="overview" role="tab">主页</button>
      <button class="tab" data-tab="agents" role="tab">agent <span class="count" id="cnt-agents">0</span></button>
      <button class="tab" data-tab="tasks" role="tab">任务 <span class="count" id="cnt-tasks">0</span></button>
      <button class="tab" data-tab="threads" role="tab">会话 <span class="count" id="cnt-threads">0</span></button>
      <button class="tab" data-tab="web" role="tab" id="tab-web">实机视图</button>
      <button class="tab" data-tab="probe" role="tab" title="本机探测">探测</button>
    </nav>
  </header>

  <main class="main" id="main-wrap">
    <div id="content"><div class="empty">正在连接本机 Mesh 节点…</div></div>
    <div id="web-pane" class="web-pane">
      <div class="web-bar">
        <select id="web-select" title="切换要嵌入打开的实机 WebUI"></select>
        <button type="button" class="copy-btn" id="web-open-sel">打开</button>
        <button type="button" class="copy-btn" id="web-reload" title="刷新当前实机视图">刷新</button>
        <button type="button" class="copy-btn" id="web-copy-lan" style="display:none" title="复制手机局域网直连地址">手机地址</button>
        <button type="button" class="copy-btn" id="web-ext" style="display:none" title="在外部浏览器中打开">外置</button>
        <button type="button" class="copy-btn" id="web-close" style="display:none" title="关闭并释放代理">关闭</button>
      </div>
      <div id="web-empty" class="web-empty">在上方选择本机或在线对端的 Agent，即可把它的实机 WebUI 直接嵌入到 Mesh 中操作（切到其它标签不会断开当前会话）。</div>
      <iframe id="web-frame" class="web-frame" style="display:none" sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-modals allow-downloads"></iframe>
    </div>
    <div class="foot-note" id="foot"></div>
  </main>
</div>

<script>
const csrfMeta = document.querySelector('meta[name="mesh-csrf"]');
const csrfHeaders = () => ({ 'content-type': 'application/json', ...(csrfMeta && csrfMeta.content ? { 'x-mesh-token': csrfMeta.content } : {}) });
const content = document.getElementById('content');
const healthEl = document.getElementById('health');
const footEl = document.getElementById('foot');
const refreshBtn = document.getElementById('refresh');
let tab = 'overview';
let stateData = null;
let probeData = null;
let bridgesData = null;
let editingAlias = null; // { agentId, label, roles, note }
let aliasError = '';
let tailnetData = null;
let tailnetBusy = false;
let tailnetFormOpen = false;
let tailnetMsg = '';
let pendingDispatchTarget = '';
let dispatchMsg = { cls: '', text: '' };
let activeWeb = null; // { peer, agent, label, url, lanUrl }
let copyHintTimer = null;
let lastUpdated = 0;
const ROLE_PRESETS = ['前端', '后端', '审查', '调研', '运维', '文档', '测试', '设计'];
const mentionText = (peer, agentId) => {
  const p = String(peer || 'local').trim() || 'local';
  const a = String(agentId || '').trim();
  return (a ? '@' + p + '/' + a : '@' + p) + ' ';
};
async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const initial = (name) => {
  const s = String(name || '?').trim();
  return s ? Array.from(s)[0].toUpperCase() : '?';
};
const osInfoLabel = (node) => {
  const info = node && node.osInfo;
  if (info && (info.name || info.version)) return [info.name, info.version].filter(Boolean).join(' ');
  const s = String((node && node.os) || '').toLowerCase();
  if (!s) return '';
  if (s.startsWith('darwin') || s.includes('mac')) return 'macOS';
  if (s.startsWith('win')) return 'Windows';
  if (s.includes('linux')) return 'Linux';
  return String(node.os).split(/\\s+/)[0];
};
const ago = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(String(v || ''));
  if (!t || !Number.isFinite(t)) return '—';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 5) return '刚刚';
  if (s < 60) return s + ' 秒前';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
  return Math.floor(s / 86400) + ' 天前';
};

/* 优先消费 daemon-node 计算好的 healthView（单一真相源），兼容旧版节点回退 */
function agentStateView(a) {
  if (a && a.healthView && a.healthView.label) {
    const hv = a.healthView;
    return { dot: hv.dot || 'idle', label: hv.label, rank: Number.isFinite(hv.rank) ? hv.rank : 2, title: hv.reason || hv.label };
  }
  if (!a || a.status === 'offline' || a.presence === 'offline') {
    return { dot: 'idle', label: '离线', rank: 4, title: '无心跳或已离线' };
  }
  if (a.health && a.health.state === 'limited') {
    return { dot: 'warn', label: '受限', rank: 2, title: a.health.reason || '认证/额度或上次投递异常' };
  }
  if (a.status === 'busy') {
    return { dot: 'warn', label: '忙', rank: 1, title: '正在执行任务，新消息将排队' };
  }
  if (a.delivery === 'push' || a.delivery === 'hook') {
    return {
      dot: 'ok',
      label: '实时',
      rank: 0,
      title: a.delivery === 'push' ? '全双工长连接（push），可立即唤醒回复' : '定时/等待器监听中（hook），可实时唤醒回复',
    };
  }
  if (a.delivery === 'poll' || a.presence === 'standby') {
    return {
      dot: 'idle',
      label: '待命',
      rank: 3,
      title: '半双工收件箱（poll）：不能即时回复，需对方主动拉取或定时处理',
    };
  }
  return { dot: 'ok', label: '空闲', rank: 1, title: '在线（对端未上报投递方式）' };
}

function sortAgents(list) {
  return [...(Array.isArray(list) ? list : [])].sort((a, b) => {
    const ra = agentStateView(a).rank;
    const rb = agentStateView(b).rank;
    if (ra !== rb) return ra - rb;
    const wa = a && a.webUi && a.webUi.label ? 0 : 1;
    const wb = b && b.webUi && b.webUi.label ? 0 : 1;
    if (wa !== wb) return wa - wb;
    return String(a.label || a.agentId || '').localeCompare(String(b.label || b.agentId || ''));
  });
}

function collectTasks(wb) {
  const inb = (Array.isArray(wb && wb.inbound) ? wb.inbound : []).map((t) => ({ ...t, _dir: 'in' }));
  const out = (Array.isArray(wb && wb.outbound) ? wb.outbound : []).map((t) => ({ ...t, _dir: 'out' }));
  return [...inb, ...out].sort((a, b) => {
    const ta = typeof a.ts === 'number' ? a.ts : Date.parse(String(a.at || a.createdAt || a.ts || '')) || 0;
    const tb = typeof b.ts === 'number' ? b.ts : Date.parse(String(b.at || b.createdAt || b.ts || '')) || 0;
    return tb - ta;
  });
}

function updateHeader() {
  const wb = (stateData && stateData.workbench) || {};
  const b = (stateData && stateData.bridge) || {};
  const localAgents = Array.isArray(wb.localAgents) ? wb.localAgents : [];
  const peers = Array.isArray(wb.peers) ? wb.peers : [];
  const peerAgentCnt = peers.reduce((n, p) => n + (Array.isArray(p.agents) ? p.agents.length : 0), 0);
  const tasks = collectTasks(wb);
  const threads = Object.keys((stateData && stateData.threadMap) || {});

  document.getElementById('cnt-agents').textContent = String(localAgents.length + peerAgentCnt);
  document.getElementById('cnt-tasks').textContent = String(tasks.length);
  document.getElementById('cnt-threads').textContent = String(threads.length);

  if (!stateData) {
    healthEl.innerHTML = '<span class="dot is-idle"></span><span>连接中</span>';
  } else if (stateData.ok && b.socket) {
    healthEl.innerHTML = '<span class="dot is-ok pulse"></span><strong>已连接</strong>';
  } else {
    healthEl.innerHTML = '<span class="dot is-warn"></span><span>等待节点</span>';
  }
  footEl.textContent = lastUpdated ? '上次同步 ' + new Date(lastUpdated).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
}

function renderAgentRow(a, opts = {}) {
  const st = agentStateView(a);
  const name = a.label || a.agentId || a.kind || 'agent';
  const roles = Array.isArray(a.roles) ? a.roles : [];
  const subParts = [a.agentId || ''];
  if (a.note) subParts.push(a.note);
  else if (opts.detail && a.delivery) subParts.push(a.delivery === 'push' ? 'push · 全双工' : a.delivery === 'hook' ? 'hook' : 'poll · 收件箱');
  const offline = st.label === '离线';
  const isEditing = opts.editable && editingAlias && editingAlias.agentId === a.agentId;
  const mention = opts.peer && a.agentId ? mentionText(opts.peer, a.agentId) : '';
  const targetVal = opts.peer && a.agentId ? (opts.peer + '|' + a.agentId) : '';
  const hasWebBtn = !offline && opts.peer && a.agentId && ((a.webUi && a.webUi.label) || (opts.peer !== 'local' && a.kind === 'dsh'));
  const webTitle = (a.webUi && a.webUi.label) ? ('打开 ' + a.webUi.label) : '打开对端 WebUI';
  let html = '<div class="row' + (offline ? ' is-offline' : '') + '" title="' + esc(st.title) + '">'
    + '<div class="avatar' + (opts.compact ? ' is-sm' : '') + '">' + esc(initial(name))
    + '<span class="dot is-' + st.dot + '"></span></div>'
    + '<div class="row-main">'
    + '<div class="row-name">' + esc(name) + (opts.tag ? ' <span class="chip">' + esc(opts.tag) + '</span>' : '') + (a.webUi && a.webUi.label ? ' <span class="chip is-ok">Web</span>' : '') + '</div>'
    + (roles.length ? '<div class="roles">' + roles.map((t) => '<span class="chip">' + esc(t) + '</span>').join('') + '</div>' : '')
    + '<div class="row-sub">' + esc(subParts.filter(Boolean).join(' · ')) + '</div>'
    + '</div>'
    + '<div class="row-end"><span class="state' + (st.dot === 'ok' ? ' is-ok' : '') + '"><span class="dot is-' + st.dot + '"></span>' + esc(st.label) + '</span>'
    + (hasWebBtn ? '<button class="copy-btn" data-web-open="' + esc(targetVal) + '" title="' + esc(webTitle) + '">WebUI</button>' : '')
    + (mention ? '<button class="copy-btn" data-copy="' + esc(mention) + '" title="复制 ' + esc(mention.trim()) + ' 粘贴到对话">@</button>' : '')
    + (opts.dispatchable && targetVal && !offline ? '<button class="copy-btn" data-quick-dispatch="' + esc(targetVal) + '" title="跳转到任务页向该 agent 派发">派发</button>' : '')
    + (opts.editable ? '<button class="copy-btn" data-alias-open="' + esc(a.agentId) + '">' + (isEditing ? '收起' : '改名') + '</button>' : '')
    + '</div>'
    + '</div>';
  if (isEditing) {
    html += '<div class="alias-editor">'
      + '<input id="ae-label" maxlength="40" value="' + esc(editingAlias.label) + '" placeholder="显示名（留空恢复默认）" />'
      + '<div class="roles">' + ROLE_PRESETS.map((tag) => '<button type="button" class="role-btn' + (editingAlias.roles.includes(tag) ? ' is-on' : '') + '" data-ae-role="' + esc(tag) + '">' + esc(tag) + '</button>').join('') + '</div>'
      + '<input id="ae-note" maxlength="120" value="' + esc(editingAlias.note) + '" placeholder="简短备注（可选，给 LLM 选人参考）" />'
      + (aliasError ? '<div class="row-sub" style="color:var(--err,#dc2626)">' + esc(aliasError) + '</div>' : '')
      + '<div class="alias-actions">'
      + '<button type="button" class="copy-btn" id="ae-reset">恢复默认</button>'
      + '<button type="button" class="copy-btn" id="ae-cancel">取消</button>'
      + '<button type="button" class="primary-btn" style="padding:3px 10px;font-size:11.5px" id="ae-save">保存</button>'
      + '</div></div>';
  }
  return html;
}

function renderOverview() {
  if (!stateData) return '<div class="empty">正在连接本机 Mesh 节点…</div>';
  const b = stateData.bridge || {};
  const wb = stateData.workbench || {};
  const self = wb.self || {};
  const localAgents = sortAgents(wb.localAgents);
  const peers = Array.isArray(wb.peers) ? wb.peers : [];
  const tasks = collectTasks(wb);

  const realtimeCnt = localAgents.filter((a) => agentStateView(a).label === '实时').length;
  const standbyCnt = localAgents.filter((a) => agentStateView(a).label === '待命').length;
  const onlinePeers = peers.filter((p) => p && p.online).length;
  const nodeName = self.machine || '本机';
  const selfSub = [osInfoLabel(self), self.host && self.port ? self.host + ':' + self.port : '', self.version ? 'v' + self.version : ''].filter(Boolean).join(' · ') || '等待本机节点信息';

  const parts = [];
  if (!stateData.ok && stateData.error) {
    parts.push('<div class="banner">节点暂不可用：' + esc(stateData.error) + '</div>');
  }

  parts.push('<div class="grid">');

  /* 本机概览卡（full-width） */
  const localWebApps = Array.isArray(self.webApps) ? self.webApps : [];
  parts.push('<section class="card is-full">'
    + '<div class="card-head">'
    + '<div class="card-logo is-lg">' + esc(initial(nodeName)) + '<span class="dot ' + (stateData.ok && b.socket ? 'is-ok pulse' : 'is-warn') + '"></span></div>'
    + '<div class="card-headtext">'
    + '<div class="card-title">' + esc(nodeName) + ' <span class="chip">本机</span> <span class="chip ' + (b.socket ? 'is-ok' : 'is-warn') + '">AGY Push 桥</span></div>'
    + '<div class="card-sub">' + esc(selfSub) + '</div>'
    + '</div>'
    + '</div>'
    + '<div class="stats">'
    + '<div class="stat"><div class="stat-val' + (realtimeCnt ? ' is-ok' : '') + '">' + realtimeCnt + '</div><div class="stat-lbl">实时可唤醒</div></div>'
    + '<div class="stat"><div class="stat-val">' + standbyCnt + '</div><div class="stat-lbl">待命收件箱</div></div>'
    + '<div class="stat"><div class="stat-val">' + (onlinePeers + (stateData.ok ? 1 : 0)) + '</div><div class="stat-lbl">在线节点</div></div>'
    + '</div>'
    + (localWebApps.length ? '<div class="roles" style="gap:6px">' + localWebApps.map((w) => '<button type="button" class="copy-btn" data-web-open="' + esc('local|' + w.agentId) + '" title="打开本机 ' + esc(w.label || w.agentId) + '">🌐 ' + esc(w.label || w.agentId) + '</button>').join('') + '</div>' : '')
    + '<details class="meta"><summary>▸ 桥接详情</summary><div class="kv">'
    + '<div class="kv-row"><span class="kv-k">Agent</span><span class="kv-v mono">' + esc(b.agentId || '-') + '</span></div>'
    + '<div class="kv-row"><span class="kv-k">状态</span><span class="kv-v">' + esc(b.socket ? '已绑定 UDS 长连接（push）' : '等待 node.json') + '</span></div>'
    + '<div class="kv-row"><span class="kv-k">Socket</span><span class="kv-v mono">' + esc(b.socket || '-') + '</span></div>'
    + '</div></details>'
    + '</section>');

  /* agent 卡片（实时优先） */
  const preview = localAgents.slice(0, 6);
  parts.push('<section class="card">'
    + '<div class="card-head">'
    + '<div class="card-logo"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"></rect><path d="M8 20h8M12 16v4"></path></svg></div>'
    + '<div class="card-headtext"><div class="card-title">agent</div><div class="card-sub">' + realtimeCnt + ' 个实时 · ' + standbyCnt + ' 个待命</div></div>'
    + '<button class="card-link" data-go="agents">查看全部 ›</button>'
    + '</div>'
    + '<div class="list">' + (preview.length ? preview.map((a) => renderAgentRow(a, { compact: true, peer: 'local' })).join('') : '<div class="empty">暂无注册 agent</div>') + '</div>'
    + (localAgents.length > preview.length ? '<button class="card-foot-btn" data-go="agents">查看全部 ' + localAgents.length + ' 个 agent</button>' : '')
    + '</section>');

  /* 对端节点卡片 */
  parts.push('<section class="card">'
    + '<div class="card-head">'
    + '<div class="card-logo"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18"></path></svg></div>'
    + '<div class="card-headtext"><div class="card-title">对端节点</div><div class="card-sub">' + onlinePeers + ' / ' + peers.length + ' 在线</div></div>'
    + '</div>'
    + '<div class="list">'
    + (peers.length ? peers.map((p) => {
        const cnt = Array.isArray(p.agents) ? p.agents.length : 0;
        const sub = [osInfoLabel(p), p.host && p.port ? p.host + ':' + p.port : '', cnt + ' 个 agent'].filter(Boolean).join(' · ');
        return '<div class="row' + (p.online ? '' : ' is-offline') + '">'
          + '<div class="avatar is-sm">' + esc(initial(p.machine || p.id)) + '<span class="dot ' + (p.online ? 'is-ok' : 'is-idle') + '"></span></div>'
          + '<div class="row-main"><div class="row-name">' + esc(p.machine || p.id) + (p.version ? ' <span class="chip">v' + esc(p.version) + '</span>' : '') + '</div><div class="row-sub">' + esc(sub) + '</div></div>'
          + '<div class="row-end">' + (p.online ? '<button class="copy-btn" data-web-open="' + esc((p.machine || p.id) + '|') + '" title="通过 Mesh 隧道打开对端 WebUI">WebUI</button>' : '') + '<span class="state' + (p.online ? ' is-ok' : '') + '"><span class="dot ' + (p.online ? 'is-ok' : 'is-idle') + '"></span>' + (p.online ? '在线' : '离线') + '</span></div>'
          + '</div>';
      }).join('') : '<div class="empty">暂无发现的对端节点</div>')
    + '</div></section>');

  /* Tailscale 跨网段卡片（daemon-node 统一托管，任意端可管理） */
  const tn = tailnetData || (wb && wb.tailnet) || null;
  if (tn) {
    const chs = Array.isArray(tn.channels) ? tn.channels : [];
    const activeChs = chs.filter((c) => c && (c.phase === 'running' || c.selfIpv4)).length;
    const tnSub = tn.disabled ? '当前 daemon 以 --no-tsnet 启动'
      : tn.internetOff ? '互联网 mesh 已关闭'
      : chs.length ? (activeChs + ' / ' + chs.length + ' 通道在线' + (tn.tailnetIps && tn.tailnetIps.length ? ' · ' + tn.tailnetIps.join(', ') : ''))
      : '未配置通道（点击配置即可跨网段互联）';
    const tnRows = chs.map((c) => {
      const stDot = c.phase === 'running' ? 'is-ok' : (c.phase === 'needs-login' || c.phase === 'starting' || c.phase === 'downloading') ? 'is-warn' : 'is-idle';
      const stLabel = c.phase === 'running' ? '已连接' : c.phase === 'needs-login' ? '待登录' : c.phase === 'starting' ? '启动中' : c.phase === 'downloading' ? '下载中' : c.phase === 'error' ? '异常' : (c.enabled ? '未启动' : '已停用');
      const subBits = [c.selfIpv4 || '', c.controlUrl || 'Tailscale 官方', c.authKeySaved ? '已保存 AuthKey' : '', c.error || ''].filter(Boolean);
      return '<div class="row">'
        + '<div class="row-main">'
        + '<div class="row-name">' + esc(c.label || c.id) + ' <span class="chip ' + stDot + '">' + esc(stLabel) + '</span></div>'
        + '<div class="row-sub">' + esc(subBits.join(' · ')) + '</div>'
        + (c.authUrl ? '<div class="row-sub"><a href="' + esc(c.authUrl) + '" target="_blank" rel="noopener">打开登录链接</a></div>' : '')
        + '</div>'
        + '<div class="row-end">'
        + (c.phase === 'running' || c.phase === 'needs-login' || c.phase === 'starting'
          ? '<button type="button" class="copy-btn" data-tn-act="relogin|' + esc(c.id) + '"' + (tailnetBusy ? ' disabled' : '') + '>重登</button><button type="button" class="copy-btn" data-tn-act="stop|' + esc(c.id) + '"' + (tailnetBusy ? ' disabled' : '') + '>停止</button>'
          : '<button type="button" class="copy-btn" data-tn-act="start|' + esc(c.id) + '"' + (tailnetBusy || tn.disabled || tn.internetOff ? ' disabled' : '') + '>启动</button>')
        + '</div></div>';
    }).join('');
    parts.push('<section class="card is-full">'
      + '<div class="card-head">'
      + '<div class="card-logo"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2L4 7v6c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V7l-8-5z"></path></svg></div>'
      + '<div class="card-headtext"><div class="card-title">Tailscale 跨网段 <span class="chip">daemon 托管</span></div><div class="card-sub">' + esc(tnSub) + '</div></div>'
      + '<button type="button" class="card-link" id="tn-toggle-form">' + (tailnetFormOpen ? '收起' : '配置') + '</button>'
      + '</div>'
      + (tnRows ? '<div class="list">' + tnRows + '</div>' : '<div class="empty">暂未配置 Tailscale 通道</div>')
      + (tailnetMsg ? '<div class="row-sub" style="padding:4px 0">' + esc(tailnetMsg) + '</div>' : '')
      + (tailnetFormOpen ? '<div class="alias-editor">'
        + '<input id="tn-label" maxlength="60" placeholder="通道名称（如 公司网络 / default）" />'
        + '<input id="tn-control" placeholder="Control URL（留空使用 Tailscale 官方，Headscale 填地址）" />'
        + '<input id="tn-authkey" type="password" placeholder="Auth Key（可选，留空走浏览器登录）" />'
        + '<div class="alias-actions">'
        + '<button type="button" class="copy-btn" id="tn-cancel">取消</button>'
        + '<button type="button" class="primary-btn" style="padding:3px 10px;font-size:11.5px" id="tn-save"' + (tailnetBusy ? ' disabled' : '') + '>保存通道</button>'
        + '</div></div>' : '')
      + '</section>');
  }

  /* 最近任务卡片 */
  const recent = tasks.slice(0, 5);
  parts.push('<section class="card is-full">'
    + '<div class="card-head">'
    + '<div class="card-logo"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"></path></svg></div>'
    + '<div class="card-headtext"><div class="card-title">最近任务</div><div class="card-sub">' + tasks.length + ' 条记录</div></div>'
    + (tasks.length ? '<button class="card-link" data-go="tasks">查看全部 ›</button>' : '')
    + '</div>'
    + (recent.length ? '<div class="list">' + recent.map(renderTaskRow).join('') + '</div>' : '<div class="empty">暂无任务记录</div>')
    + '</section>');

  parts.push('</div>');
  return parts.join('');
}

function renderTaskRow(t) {
  const dirChip = t._dir === 'in' ? '<span class="chip">↓ 入站</span>' : '<span class="chip">↑ 出站</span>';
  const target = t._dir === 'in' ? (t.fromAgent || t.toAgent || '未知来源') : (t.toAgent || t.fromAgent || '未知目标');
  const status = String(t.status || t.delivery || 'queued');
  const stCls = /ok|done|answered|sent|completed/i.test(status) ? 'is-ok' : /fail|err|timeout/i.test(status) ? 'is-err' : 'is-warn';
  return '<div class="row">'
    + '<div class="row-main">'
    + '<div class="row-name">' + dirChip + ' <span>' + esc(target) + '</span> <span class="mono" style="color:var(--muted)">' + esc(String(t.id || '').slice(0, 12)) + '</span></div>'
    + '<div class="task-desc">' + esc(String(t.task || '(无内容)').slice(0, 120)) + '</div>'
    + '</div>'
    + '<div class="row-end">' + (t.ts || t.at ? '<span class="row-sub">' + esc(ago(t.ts || t.at)) + '</span>' : '') + '<span class="chip ' + stCls + '">' + esc(status) + '</span></div>'
    + '</div>';
}

function renderAgents() {
  if (!stateData) return '<div class="empty">正在加载…</div>';
  const wb = stateData.workbench || {};
  const self = wb.self || {};
  const localAgents = sortAgents(wb.localAgents);
  const peers = Array.isArray(wb.peers) ? wb.peers : [];
  const out = [];

  out.push('<div class="group">'
    + '<div class="section-head"><span>本机 · ' + esc(self.machine || 'local') + '</span><span>' + localAgents.length + ' 个 agent</span></div>'
    + '<div class="card"><div class="list">'
    + (localAgents.length ? localAgents.map((a) => renderAgentRow(a, { detail: true, editable: true, peer: 'local', dispatchable: true })).join('') : '<div class="empty">暂无注册 agent</div>')
    + '</div></div></div>');

  if (peers.length) {
    out.push('<div class="group"><div class="section-head"><span>其他节点</span><span>' + peers.length + ' 台</span></div>');
    for (const p of peers) {
      const agents = sortAgents(p.agents);
      out.push('<div class="card" style="margin-bottom:8px">'
        + '<div class="card-head">'
        + '<div class="card-logo">' + esc(initial(p.machine || p.id)) + '<span class="dot ' + (p.online ? 'is-ok' : 'is-idle') + '"></span></div>'
        + '<div class="card-headtext"><div class="card-title">' + esc(p.machine || p.id) + (p.version ? ' <span class="chip">v' + esc(p.version) + '</span>' : '') + '</div>'
        + '<div class="card-sub">' + esc([osInfoLabel(p), p.host && p.port ? p.host + ':' + p.port : '', ago(p.lastSeen)].filter(Boolean).join(' · ')) + '</div></div>'
        + (p.online ? '<button class="copy-btn" data-web-open="' + esc((p.machine || p.id) + '|') + '" title="通过 Mesh 隧道打开对端 WebUI">WebUI</button>' : '')
        + '<span class="state' + (p.online ? ' is-ok' : '') + '"><span class="dot ' + (p.online ? 'is-ok' : 'is-idle') + '"></span>' + (p.online ? '在线' : '离线') + '</span>'
        + '</div>'
        + (agents.length ? '<div class="list">' + agents.map((a) => renderAgentRow(a, { compact: true, tag: p.legacyAgentDefault ? '旧版对端' : '', peer: p.machine || p.id, dispatchable: Boolean(p.online) })).join('') + '</div>' : '<div class="empty">无可见 agent</div>')
        + '</div>');
    }
    out.push('</div>');
  }

  const managed = (bridgesData && Array.isArray(bridgesData.bridges)) ? bridgesData.bridges : [];
  if (managed.length) {
    out.push('<div class="group"><div class="section-head"><span>托管 CLI 桥（ACP / Exec）</span><span>' + managed.length + ' 个</span></div>');
    for (const br of managed) {
      const on = br.enabled !== false;
      const alive = br.alive === true;
      const logs = Array.isArray(br.logs) ? br.logs : [];
      const errLine = [...logs].reverse().find((l) => /失败|error|quota|exceeded|拒绝/i.test(l));
      out.push('<div class="card" style="margin-bottom:8px">'
        + '<div class="row" style="border-top:0;padding:0">'
        + '<div class="avatar is-sm">' + esc(initial(br.label || br.kind)) + '<span class="dot ' + (alive ? 'is-ok' : on ? 'is-warn' : 'is-idle') + '"></span></div>'
        + '<div class="row-main"><div class="row-name">' + esc(br.agentId || (br.kind + ':' + br.surface)) + ' <span class="chip">' + esc(br.type.toUpperCase()) + '</span></div>'
        + '<div class="row-sub">' + esc(alive ? ('运行中 · PID ' + br.pid) : on ? '等待拉起' : '已停用') + (errLine ? ' · ' + esc(errLine.slice(0, 56)) : '') + '</div></div>'
        + '<div class="row-end">'
        + ((br.type === 'acp' || br.type === 'app-server') ? '<button class="toggle-btn" data-perm="' + esc(br.type + '|' + br.kind + '|' + br.surface + '|' + (br.permission === 'allow_once' ? 'deny' : 'allow_once')) + '" title="切换工具权限策略">' + esc(br.permission === 'allow_once' ? 'allow_once' : 'deny') + '</button>' : '')
        + '<button class="toggle-btn ' + (on ? 'is-on' : '') + '" data-toggle="' + esc(br.type + '|' + br.kind + '|' + br.surface + '|' + (on ? 'false' : 'true')) + '">' + (on ? '已启用' : '启用') + '</button>'
        + '</div></div>'
        + (logs.length ? '<details class="meta"><summary>▸ 最近日志（' + logs.length + ' 行）</summary><div class="log-box">' + esc(logs.join('\\n')) + '</div></details>' : '')
        + '</div>');
    }
    out.push('</div>');
  }
  return out.join('');
}

function renderTasks() {
  if (!stateData) return '<div class="empty">正在加载…</div>';
  const wb = stateData.workbench || {};
  const localAgents = sortAgents(wb.localAgents);
  const peers = Array.isArray(wb.peers) ? wb.peers : [];
  const opts = [];
  for (const a of localAgents) {
    const st = agentStateView(a);
    const val = 'local|' + a.agentId;
    opts.push('<option value="' + esc(val) + '"' + (pendingDispatchTarget === val ? ' selected' : '') + '>本机 · ' + esc(a.label || a.agentId) + '（' + esc(st.label) + '）</option>');
  }
  for (const p of peers) {
    if (!p.online) continue;
    for (const a of (Array.isArray(p.agents) ? p.agents : [])) {
      const val = (p.machine || p.id) + '|' + a.agentId;
      opts.push('<option value="' + esc(val) + '"' + (pendingDispatchTarget === val ? ' selected' : '') + '>' + esc(p.machine || p.id) + ' · ' + esc(a.label || a.agentId) + '</option>');
    }
  }
  const tasks = collectTasks(wb);
  return '<div class="card" style="margin-bottom:10px">'
    + '<div class="card-head"><div class="card-headtext"><div class="card-title">派发测试</div><div class="card-sub">从 AGY 侧栏直接向任意在线 agent 发一条 Mesh 任务</div></div></div>'
    + '<form class="dispatch-form" id="dispatch-form">'
    + '<div class="dispatch-row"><select id="dp-target">' + (opts.length ? opts.join('') : '<option value="">暂无可用 agent</option>') + '</select>'
    + '<button class="primary-btn" type="submit"' + (opts.length ? '' : ' disabled') + '>发送</button></div>'
    + '<textarea id="dp-task" placeholder="输入任务内容，例如：请回复 OK 确认连通…"></textarea>'
    + (dispatchMsg.text ? '<div class="dispatch-msg ' + esc(dispatchMsg.cls) + '">' + esc(dispatchMsg.text) + '</div>' : '')
    + '</form></div>'
    + '<div class="card"><div class="card-head"><div class="card-headtext"><div class="card-title">任务记录</div><div class="card-sub">入站与出站共 ' + tasks.length + ' 条</div></div></div>'
    + (tasks.length ? '<div class="list">' + tasks.map(renderTaskRow).join('') + '</div>' : '<div class="empty">暂无任务记录</div>')
    + '</div>';
}

function renderThreads() {
  const map = (stateData && stateData.threadMap) || {};
  const entries = Object.entries(map);
  return '<div class="card"><div class="card-head"><div class="card-headtext"><div class="card-title">会话映射</div><div class="card-sub">Mesh thread ↔ AGY conversationId（' + entries.length + '）</div></div></div>'
    + (entries.length ? '<div class="list">' + entries.map(([k, v]) =>
        '<div class="row">'
        + '<div class="row-main"><div class="row-name mono">' + esc(k) + '</div><div class="row-sub mono">' + esc(v) + '</div></div>'
        + '<div class="row-end"><button class="copy-btn" data-copy="' + esc(v) + '">复制</button></div>'
        + '</div>'
      ).join('') + '</div>'
      : '<div class="empty">还没有建立过复用会话</div>')
    + '</div>';
}

const MODE_LABEL = {
  'native-bridge': '原生桥',
  'native-sidecar': 'Sidecar 桥',
  'native-hook': '原生 Hook',
  'acp-bridge': 'ACP 桥',
  'app-server-bridge': 'App Server',
  'rpc-bridge': 'RPC 桥',
  'mcp-inbox': '收件箱',
  'probe-error': '探测失败',
};

function renderProbe() {
  if (!probeData) return '<div class="empty">点击右上角刷新探测本机已安装 agent…</div>';
  const list = (probeData.agents || []).filter((a) => a.installed || a.probeError);
  const fullCnt = list.filter((a) => a.duplex === 'full').length;
  const halfCnt = list.filter((a) => a.duplex === 'half').length;
  const errCnt = list.filter((a) => a.probeError).length;
  return '<div class="card">'
    + '<div class="card-head"><div class="card-headtext"><div class="card-title">本机探测</div><div class="card-sub">已发现 ' + list.length + ' 个已安装 agent</div></div></div>'
    + '<div class="stats">'
    + '<div class="stat"><div class="stat-val' + (fullCnt ? ' is-ok' : '') + '">' + fullCnt + '</div><div class="stat-lbl">全双工</div></div>'
    + '<div class="stat"><div class="stat-val">' + halfCnt + '</div><div class="stat-lbl">半双工</div></div>'
    + '<div class="stat"><div class="stat-val">' + errCnt + '</div><div class="stat-lbl">探测异常</div></div>'
    + '</div>'
    + (list.length ? '<div class="list">' + list.map((a) => {
        const cls = a.duplex === 'full' ? 'is-ok' : a.duplex === 'half' ? 'is-warn' : 'is-err';
        const dot = a.duplex === 'full' ? 'is-ok' : a.duplex === 'half' ? 'is-warn' : 'is-err';
        return '<div class="row">'
          + '<div class="avatar is-sm">' + esc(initial(a.label || a.kind)) + '<span class="dot ' + dot + '"></span></div>'
          + '<div class="row-main"><div class="row-name">' + esc(a.label) + ' <span class="mono" style="color:var(--muted)">' + esc(a.kind) + '</span></div><div class="row-sub">' + esc(a.reason || '') + '</div></div>'
          + '<div class="row-end"><span class="chip ' + cls + '">' + esc(MODE_LABEL[a.mode] || a.mode) + '</span></div>'
          + '</div>';
      }).join('') + '</div>' : '<div class="empty">未检测到已安装 agent</div>')
    + '</div>';
}

function webTargetsList() {
  const wb = (stateData && stateData.workbench) || {};
  const self = wb.self || {};
  const list = [];
  for (const w of (Array.isArray(self.webApps) ? self.webApps : [])) {
    if (!w || !w.agentId) continue;
    list.push({ peer: 'local', agent: w.agentId, label: '本机 · ' + (w.label || w.agentId) });
  }
  for (const p of (Array.isArray(wb.peers) ? wb.peers : [])) {
    if (!p || !p.online) continue;
    const peerKey = p.machine || p.id;
    const seen = new Set();
    for (const raw of (Array.isArray(p.agents) ? p.agents : [])) {
      const a = typeof raw === 'object' ? raw : { agentId: raw };
      if (!a || !a.agentId) continue;
      if ((a.webUi && a.webUi.label) || a.kind === 'dsh') {
        seen.add(a.agentId);
        list.push({
          peer: peerKey,
          agent: a.agentId,
          label: peerKey + ' · ' + ((a.webUi && a.webUi.label) || a.label || a.agentId),
        });
      }
    }
    if (!seen.size) {
      list.push({ peer: peerKey, agent: '', label: peerKey + ' · 默认 WebUI' });
    }
  }
  return list;
}

function syncWebPaneControls() {
  const sel = document.getElementById('web-select');
  const frame = document.getElementById('web-frame');
  const empty = document.getElementById('web-empty');
  const copyBtn = document.getElementById('web-copy-lan');
  const extBtn = document.getElementById('web-ext');
  const closeBtn = document.getElementById('web-close');
  const tabWeb = document.getElementById('tab-web');
  if (!sel || !frame || !empty) return;
  const targets = webTargetsList();
  const wantedVal = activeWeb ? (activeWeb.peer + '|' + (activeWeb.agent || '')) : sel.value;
  sel.innerHTML = targets.length
    ? targets.map((t) => '<option value="' + esc(t.peer + '|' + t.agent) + '">' + esc(t.label) + '</option>').join('')
    : '<option value="">暂无可用实机 WebUI</option>';
  if (wantedVal && [...sel.options].some((o) => o.value === wantedVal)) sel.value = wantedVal;
  if (tabWeb) tabWeb.innerHTML = activeWeb ? '实机视图 <span class="dot is-ok"></span>' : '实机视图';
  if (activeWeb && activeWeb.url) {
    empty.style.display = 'none';
    frame.style.display = 'block';
    if (frame.getAttribute('src') !== activeWeb.url) frame.setAttribute('src', activeWeb.url);
    if (copyBtn) copyBtn.style.display = activeWeb.lanUrl ? '' : 'none';
    if (extBtn) extBtn.style.display = '';
    if (closeBtn) closeBtn.style.display = '';
  } else {
    empty.style.display = '';
    frame.style.display = 'none';
    if (frame.getAttribute('src')) frame.removeAttribute('src');
    if (copyBtn) copyBtn.style.display = 'none';
    if (extBtn) extBtn.style.display = 'none';
    if (closeBtn) closeBtn.style.display = 'none';
  }
}

async function openEmbeddedWeb(peer, agent) {
  setTab('web');
  const empty = document.getElementById('web-empty');
  const frame = document.getElementById('web-frame');
  if (empty && (!activeWeb || activeWeb.peer !== peer || activeWeb.agent !== agent)) {
    if (frame) frame.style.display = 'none';
    empty.style.display = '';
    empty.textContent = '正在打通 Mesh 隧道并建立免密会话…';
  }
  try {
    const r = await fetch('/api/web-open', {
      method: 'POST',
      headers: csrfHeaders(),
      body: JSON.stringify({ peer: peer || 'local', agent: agent || '' }),
    });
    const j = await r.json();
    if (j && j.ok && j.url) {
      activeWeb = {
        peer: peer || 'local',
        agent: j.agentId || agent || '',
        label: j.label || (peer + ' WebUI'),
        url: j.url,
        lanUrl: j.lanUrl || '',
      };
      syncWebPaneControls();
      footEl.textContent = '已内嵌 ' + activeWeb.label + '（' + activeWeb.peer + '）';
    } else {
      activeWeb = null;
      syncWebPaneControls();
      if (empty) empty.textContent = '打开实机视图失败：' + ((j && j.error) || ('HTTP ' + r.status));
    }
  } catch (e) {
    activeWeb = null;
    syncWebPaneControls();
    if (empty) empty.textContent = '打开实机视图异常：' + String(e);
  }
}

function setTab(next) {
  tab = next;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  const isWeb = tab === 'web';
  const mainWrap = document.getElementById('main-wrap');
  const webPane = document.getElementById('web-pane');
  if (mainWrap) mainWrap.classList.toggle('is-web', isWeb);
  content.style.display = isWeb ? 'none' : '';
  if (webPane) webPane.classList.toggle('is-open', isWeb);
  if (isWeb) {
    syncWebPaneControls();
    return;
  }
  if (tab === 'probe' && !probeData) loadProbe();
  else if (tab === 'agents' && !bridgesData) loadBridges();
  else draw();
}

function draw() {
  updateHeader();
  syncWebPaneControls();
  if (tab === 'web') return;
  content.innerHTML = tab === 'overview' ? renderOverview()
    : tab === 'agents' ? renderAgents()
    : tab === 'tasks' ? renderTasks()
    : tab === 'threads' ? renderThreads()
    : renderProbe();
  content.querySelectorAll('[data-go]').forEach((el) => el.addEventListener('click', () => setTab(el.dataset.go)));
  content.querySelectorAll('[data-copy]').forEach((el) => el.addEventListener('click', async () => {
    const txt = String(el.dataset.copy || '');
    const ok = await copyText(txt);
    if (!ok) return;
    const prev = el.textContent;
    el.textContent = '已复制';
    if (copyHintTimer) clearTimeout(copyHintTimer);
    footEl.textContent = '已复制 ' + txt.trim() + ' — 可直接粘贴到 AGY 对话框';
    copyHintTimer = setTimeout(() => { updateHeader(); }, 2200);
    setTimeout(() => { el.textContent = prev; }, 1200);
  }));
  content.querySelectorAll('[data-web-open]').forEach((el) => el.addEventListener('click', async () => {
    const [peer, agent] = String(el.dataset.webOpen || '|').split('|');
    await openEmbeddedWeb(peer || 'local', agent || '');
  }));
  content.querySelectorAll('[data-quick-dispatch]').forEach((el) => el.addEventListener('click', () => {
    pendingDispatchTarget = String(el.dataset.quickDispatch || '');
    dispatchMsg = { cls: '', text: '' };
    setTab('tasks');
    setTimeout(() => {
      const sel = document.getElementById('dp-target');
      if (sel && pendingDispatchTarget) sel.value = pendingDispatchTarget;
      const txt = document.getElementById('dp-task');
      if (txt) txt.focus();
      pendingDispatchTarget = '';
    }, 0);
  }));
  content.querySelectorAll('[data-toggle]').forEach((el) => el.addEventListener('click', async () => {
    const [type, kind, surface, enabled] = String(el.dataset.toggle).split('|');
    await postBridgeUpdate({ type, kind, surface, enabled: enabled === 'true' });
  }));
  content.querySelectorAll('[data-perm]').forEach((el) => el.addEventListener('click', async () => {
    const [type, kind, surface, permission] = String(el.dataset.perm).split('|');
    await postBridgeUpdate({ type, kind, surface, permission });
  }));
  content.querySelectorAll('[data-alias-open]').forEach((el) => el.addEventListener('click', () => {
    const id = el.dataset.aliasOpen;
    aliasError = '';
    if (editingAlias && editingAlias.agentId === id) { editingAlias = null; draw(); return; }
    const wb = (stateData && stateData.workbench) || {};
    const a = (Array.isArray(wb.localAgents) ? wb.localAgents : []).find((x) => x && x.agentId === id) || {};
    editingAlias = {
      agentId: id,
      label: a.label || a.defaultLabel || '',
      roles: Array.isArray(a.roles) ? [...a.roles] : [],
      note: a.note || '',
    };
    draw();
  }));
  content.querySelectorAll('[data-ae-role]').forEach((el) => el.addEventListener('click', () => {
    if (!editingAlias) return;
    const tag = el.dataset.aeRole;
    const lEl = document.getElementById('ae-label');
    const nEl = document.getElementById('ae-note');
    if (lEl) editingAlias.label = lEl.value;
    if (nEl) editingAlias.note = nEl.value;
    if (editingAlias.roles.includes(tag)) editingAlias.roles = editingAlias.roles.filter((t) => t !== tag);
    else if (editingAlias.roles.length < 6) editingAlias.roles = [...editingAlias.roles, tag];
    draw();
  }));
  const aeCancel = document.getElementById('ae-cancel');
  if (aeCancel) aeCancel.addEventListener('click', () => { editingAlias = null; aliasError = ''; draw(); });
  const aeReset = document.getElementById('ae-reset');
  if (aeReset) aeReset.addEventListener('click', async () => {
    if (!editingAlias) return;
    const agentId = editingAlias.agentId;
    aliasError = '';
    try {
      const r = await fetch('/api/agents/alias', { method: 'POST', headers: csrfHeaders(), body: JSON.stringify({ agentId, label: '', roles: [], note: '' }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.ok === false) { aliasError = j.error || ('恢复默认失败 HTTP ' + r.status); draw(); return; }
      editingAlias = null;
    } catch (e) {
      aliasError = '网络异常：' + String(e);
      draw();
      return;
    }
    await loadState(true);
  });
  const aeSave = document.getElementById('ae-save');
  if (aeSave) aeSave.addEventListener('click', async () => {
    if (!editingAlias) return;
    const lEl = document.getElementById('ae-label');
    const nEl = document.getElementById('ae-note');
    const payload = {
      agentId: editingAlias.agentId,
      label: lEl ? lEl.value : editingAlias.label,
      roles: editingAlias.roles,
      note: nEl ? nEl.value : editingAlias.note,
    };
    editingAlias.label = payload.label;
    editingAlias.note = payload.note;
    aliasError = '';
    try {
      const r = await fetch('/api/agents/alias', { method: 'POST', headers: csrfHeaders(), body: JSON.stringify(payload) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.ok === false) {
        aliasError = j.error || ('保存失败 HTTP ' + r.status);
        draw();
        return;
      }
      editingAlias = null;
    } catch (e) {
      aliasError = '保存异常：' + String(e);
      draw();
      return;
    }
    await loadState(true);
  });
  const tnToggle = document.getElementById('tn-toggle-form');
  if (tnToggle) tnToggle.addEventListener('click', () => { tailnetFormOpen = !tailnetFormOpen; tailnetMsg = ''; draw(); });
  const tnCancel = document.getElementById('tn-cancel');
  if (tnCancel) tnCancel.addEventListener('click', () => { tailnetFormOpen = false; tailnetMsg = ''; draw(); });
  const tnSave = document.getElementById('tn-save');
  if (tnSave) tnSave.addEventListener('click', async () => {
    const label = String((document.getElementById('tn-label') || {}).value || '').trim();
    const controlUrl = String((document.getElementById('tn-control') || {}).value || '').trim();
    const authKey = String((document.getElementById('tn-authkey') || {}).value || '').trim();
    const payload = { action: 'config', enabled: true };
    if (label) payload.label = label;
    if (controlUrl) payload.controlUrl = controlUrl;
    if (authKey) payload.authKey = authKey;
    const ok = await postTailnetAction(payload);
    if (ok) { tailnetFormOpen = false; draw(); }
  });
  content.querySelectorAll('[data-tn-act]').forEach((el) => el.addEventListener('click', async () => {
    const [action, id] = String(el.dataset.tnAct || '').split('|');
    if (action) await postTailnetAction({ action, id: id || '' });
  }));
  const form = document.getElementById('dispatch-form');
  if (form) form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const sel = document.getElementById('dp-target');
    const txt = document.getElementById('dp-task');
    const raw = String(sel && sel.value || '');
    const task = String(txt && txt.value || '').trim();
    if (!raw || !task) { dispatchMsg = { cls: 'is-err', text: '请选择目标并输入任务内容' }; draw(); return; }
    const [peer, agent] = raw.split('|');
    dispatchMsg = { cls: '', text: '正在发送…' };
    draw();
    try {
      const r = await fetch('/api/dispatch', {
        method: 'POST',
        headers: csrfHeaders(),
        body: JSON.stringify({ peer, agent, task }),
      });
      const j = await r.json();
      if (j && j.ok) {
        dispatchMsg = { cls: 'is-ok', text: '已派发：' + (j.id || 'ok') + (j.delivery ? '（' + j.delivery + '）' : '') };
        await loadState(true);
      } else {
        dispatchMsg = { cls: 'is-err', text: '发送失败：' + ((j && j.error) || r.status) };
        draw();
      }
    } catch (e) {
      dispatchMsg = { cls: 'is-err', text: '发送异常：' + String(e) };
      draw();
    }
  });
}

async function loadBridges() {
  try {
    const r = await fetch('/api/bridges');
    bridgesData = await r.json();
  } catch {
    bridgesData = { bridges: [] };
  }
  draw();
}

async function postBridgeUpdate(payload) {
  try {
    await fetch('/api/bridges/toggle', {
      method: 'POST',
      headers: csrfHeaders(),
      body: JSON.stringify(payload),
    });
  } finally {
    setTimeout(() => { void loadBridges(); void loadState(true); }, 350);
  }
}

async function loadTailnet() {
  try {
    const r = await fetch('/api/tailnet');
    const j = await r.json();
    if (j && j.ok !== false) tailnetData = j;
  } catch { /* ignore */ }
}

async function postTailnetAction(payload) {
  tailnetBusy = true;
  tailnetMsg = '';
  draw();
  try {
    const r = await fetch('/api/tailnet/action', {
      method: 'POST',
      headers: csrfHeaders(),
      body: JSON.stringify(payload),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) {
      tailnetMsg = '操作失败：' + (j.error || ('HTTP ' + r.status));
      return false;
    }
    tailnetData = j;
    tailnetMsg = payload.action === 'config' ? '已保存通道配置' : payload.action === 'start' ? '已发起启动' : payload.action === 'stop' ? '已停止' : '已触发重登';
    return true;
  } catch (e) {
    tailnetMsg = '操作异常：' + String(e);
    return false;
  } finally {
    tailnetBusy = false;
    draw();
  }
}

async function loadState(silent = false) {
  if (!silent) refreshBtn.classList.add('is-loading');
  try {
    const r = await fetch('/api/state');
    stateData = await r.json();
    if (stateData && stateData.workbench && stateData.workbench.tailnet) {
      tailnetData = stateData.workbench.tailnet;
    } else {
      void loadTailnet();
    }
    lastUpdated = Date.now();
  } catch (e) {
    stateData = { ok: false, error: String(e), bridge: {}, threadMap: {}, workbench: null };
  } finally {
    refreshBtn.classList.remove('is-loading');
  }
  draw();
}

async function loadProbe() {
  refreshBtn.classList.add('is-loading');
  content.innerHTML = '<div class="empty">正在探测本机已安装 agent…</div>';
  try {
    const r = await fetch('/api/probe');
    probeData = await r.json();
  } catch {
    probeData = { agents: [] };
  } finally {
    refreshBtn.classList.remove('is-loading');
  }
  draw();
}

document.querySelectorAll('.tab').forEach((btn) => btn.addEventListener('click', () => setTab(btn.dataset.tab)));
const webOpenSelBtn = document.getElementById('web-open-sel');
if (webOpenSelBtn) webOpenSelBtn.addEventListener('click', () => {
  const sel = document.getElementById('web-select');
  const [peer, agent] = String(sel && sel.value || '|').split('|');
  if (peer) void openEmbeddedWeb(peer, agent || '');
});
const webReloadBtn = document.getElementById('web-reload');
if (webReloadBtn) webReloadBtn.addEventListener('click', () => {
  const frame = document.getElementById('web-frame');
  if (frame && activeWeb && activeWeb.url) frame.setAttribute('src', activeWeb.url);
});
const webCopyLanBtn = document.getElementById('web-copy-lan');
if (webCopyLanBtn) webCopyLanBtn.addEventListener('click', async () => {
  if (!activeWeb || !activeWeb.lanUrl) return;
  if (await copyText(activeWeb.lanUrl)) {
    footEl.textContent = '已复制手机内网直连地址：' + activeWeb.lanUrl;
  }
});
const webExtBtn = document.getElementById('web-ext');
if (webExtBtn) webExtBtn.addEventListener('click', () => {
  if (activeWeb && activeWeb.url) window.open(activeWeb.url, '_blank', 'noopener');
});
const webCloseBtn = document.getElementById('web-close');
if (webCloseBtn) webCloseBtn.addEventListener('click', async () => {
  const prev = activeWeb;
  activeWeb = null;
  syncWebPaneControls();
  if (prev) {
    await fetch('/api/web-close', {
      method: 'POST',
      headers: csrfHeaders(),
      body: JSON.stringify({ peer: prev.peer, agent: prev.agent }),
    }).catch(() => {});
  }
});
refreshBtn.addEventListener('click', () => {
  if (tab === 'probe') loadProbe();
  else {
    void loadState(false);
    if (tab === 'agents') void loadBridges();
  }
});
loadState(false);
setInterval(() => {
  if (document.visibilityState === 'visible' && tab !== 'probe' && !editingAlias) {
    void loadState(true);
    if (tab === 'agents') void loadBridges();
  }
}, 5000);
</script>
</body>
</html>`;
}

const safeKey = (v) => String(v || "default").replace(/[^A-Za-z0-9._-]/g, "_");

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) { req.destroy(); reject(new Error("请求体过大")); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(new Error("JSON 解析失败")); }
    });
    req.on("error", reject);
  });
}

function readPidFrom(pidFile) {
  try {
    const raw = readFileSync(pidFile, "utf8").trim();
    if (!raw) return 0;
    const p = raw.startsWith("{") ? Number(JSON.parse(raw)?.pid) : Number(raw);
    return Number.isInteger(p) && p > 0 ? p : 0;
  } catch { return 0; }
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code === "EPERM"; }
}

function readLogTail(filePath, lines = 15) {
  try {
    if (!existsSync(filePath)) return [];
    return readFileSync(filePath, "utf8").trimEnd().split(/\r?\n/).filter(Boolean).slice(-lines);
  } catch { return []; }
}

function listManagedBridges(meshRoot) {
  if (!meshRoot) return [];
  let hostState = null;
  try {
    const raw = JSON.parse(readFileSync(join(meshRoot, "bridge-host-state.json"), "utf8"));
    if (raw && pidAlive(Number(raw.pid))) hostState = raw;
  } catch { /* ignore */ }
  const hostMap = new Map();
  for (const b of Array.isArray(hostState?.bridges) ? hostState.bridges : []) {
    hostMap.set(`${b.type}:${b.kind}:${b.surface}`, b);
  }
  const out = [];
  for (const [type, file] of [["acp", "acp-bridges.json"], ["app-server", "app-server-bridges.json"], ["exec", "exec-bridges.json"]]) {
    let arr = [];
    try {
      const raw = JSON.parse(readFileSync(join(meshRoot, file), "utf8"));
      arr = Array.isArray(raw) ? raw : Array.isArray(raw?.bridges) ? raw.bridges : [];
    } catch { continue; }
    for (const x of arr) {
      if (!x || !x.kind) continue;
      const kind = String(x.kind).trim().toLowerCase();
      const surface = String(x.surface || "cli").trim().toLowerCase();
      const hosted = hostMap.get(`${type}:${kind}:${surface}`);
      const pidFile = join(meshRoot, `${type}-bridge-${safeKey(kind)}-${safeKey(surface)}.pid`);
      const logFile = join(meshRoot, `${type}-bridge-${safeKey(kind)}-${safeKey(surface)}.log`);
      const pid = hosted ? Number(hostState.pid) : readPidFrom(pidFile);
      out.push({
        type,
        kind,
        surface,
        agentId: x.agentId ? String(x.agentId) : `${kind}:${surface}`,
        label: x.label ? String(x.label) : "",
        enabled: x.enabled !== false,
        permission: x.permission === "allow_once" ? "allow_once" : "deny",
        pid,
        alive: hosted ? true : pidAlive(pid),
        hosted: Boolean(hosted),
        logs: readLogTail(logFile, 15),
      });
    }
  }
  return out;
}

function updateManagedBridge(meshRoot, { type, kind, surface, enabled, permission }) {
  if (!meshRoot) throw new Error("未配置 meshRoot");
  const normType = type === "exec" ? "exec" : type === "acp" ? "acp" : type === "app-server" ? "app-server" : "";
  if (!normType) throw new Error("非法桥类型");
  const file = join(meshRoot, normType === "exec" ? "exec-bridges.json" : normType === "app-server" ? "app-server-bridges.json" : "acp-bridges.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.bridges) ? raw.bridges : [];
  const k = String(kind || "").trim().toLowerCase();
  const s = String(surface || "cli").trim().toLowerCase();
  const idx = arr.findIndex((x) => x && String(x.kind || "").trim().toLowerCase() === k && String(x.surface || "cli").trim().toLowerCase() === s);
  if (idx < 0) throw new Error(`未找到托管配置：${normType}/${k}:${s}`);
  const next = { ...arr[idx] };
  let needRestart = false;
  if (typeof enabled === "boolean") {
    next.enabled = enabled;
    needRestart = true;
  }
  if ((normType === "acp" || normType === "app-server") && (permission === "deny" || permission === "allow_once")) {
    if (next.permission !== permission) needRestart = true;
    next.permission = permission;
  }
  arr[idx] = next;
  const payload = Array.isArray(raw) ? arr : { ...raw, bridges: arr };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);

  if (needRestart) {
    // 优先通知单进程 bridge-host 热重载（SIGHUP），否则回退停止独立桥进程。
    const hostPid = readPidFrom(join(meshRoot, "bridge-host.pid"));
    if (hostPid && pidAlive(hostPid)) {
      try { process.kill(hostPid, "SIGHUP"); } catch { /* ignore */ }
    } else if (next.enabled === false || permission) {
      const pidFile = join(meshRoot, `${normType}-bridge-${safeKey(k)}-${safeKey(s)}.pid`);
      const pid = readPidFrom(pidFile);
      if (pid && pidAlive(pid)) {
        try { process.kill(pid, "SIGTERM"); } catch { /* ignore */ }
      }
    }
  }
  return { ok: true, bridge: next, restarted: needRestart };
}

function updateAgentAlias(meshRoot, { agentId, label, roles, note }) {
  if (!meshRoot) throw new Error("未配置 meshRoot");
  const id = String(agentId ?? "").trim();
  if (!id || id.length > 200) throw new Error("agentId 无效");
  const file = join(meshRoot, "agent-aliases.json");
  let map = {};
  try {
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) map = { ...raw };
    }
  } catch { map = {}; }
  const nextAlias = normalizeAgentAlias({ label, roles, note });
  if (nextAlias?.label) {
    const conflict = findAliasConflict([], map, { agentId: id, label: nextAlias.label });
    if (conflict) {
      const err = new Error(`显示名「${nextAlias.label}」已被 ${conflict.conflictAgentId} 使用`);
      err.status = 409;
      throw err;
    }
  }
  if (nextAlias) map[id] = nextAlias;
  else delete map[id];
  mkdirSync(meshRoot, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(map, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
  return { ok: true, agentId: id, alias: nextAlias };
}

/** 启动本地管理页 HTTP 服务（仅监听 127.0.0.1 + CSRF/Origin 校验，供 AGY 插件 aux_pane 使用）。 */
export function startAgyWebUi({ port, getState, getBridges, updateBridge, updateAlias, getTailnet, tailnetAction, dispatch, openWebUi, closeWebUi, runProbe = () => probeAllAgents(), log = () => {} } = {}) {
  const listenPort = Number(port);
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) return null;
  const csrfToken = randomBytes(16).toString("base64url");
  const html = renderAgyPanelHtml({ csrfToken });
  const sendJson = (res, code, body) => {
    const text = JSON.stringify(body);
    res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
    res.end(text);
  };
  const isAllowedPost = (req) => {
    const secSite = String(req.headers["sec-fetch-site"] ?? "").toLowerCase();
    if (secSite === "cross-site") return false;
    const origin = String(req.headers["origin"] ?? "").trim();
    if (origin) {
      try {
        const u = new URL(origin);
        if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") return false;
      } catch {
        return false;
      }
    }
    const token = String(req.headers["x-mesh-token"] ?? "").trim();
    return token === csrfToken;
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html) });
      res.end(html);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      try {
        const data = await getState();
        sendJson(res, 200, data);
      } catch (err) {
        sendJson(res, 502, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/bridges") {
      try {
        const bridges = typeof getBridges === "function" ? await getBridges() : [];
        sendJson(res, 200, { ok: true, bridges });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/bridges/toggle") {
      if (!isAllowedPost(req)) { sendJson(res, 403, { ok: false, error: "拒绝非同源或缺少有效令牌的请求" }); return; }
      if (typeof updateBridge !== "function") { sendJson(res, 501, { ok: false, error: "未启用桥管理" }); return; }
      try {
        const body = await readJsonBody(req);
        const out = await updateBridge(body);
        sendJson(res, 200, out);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/agents/alias") {
      if (!isAllowedPost(req)) { sendJson(res, 403, { ok: false, error: "拒绝非同源或缺少有效令牌的请求" }); return; }
      if (typeof updateAlias !== "function") { sendJson(res, 501, { ok: false, error: "未启用别名接口" }); return; }
      try {
        const body = await readJsonBody(req);
        const out = await updateAlias(body);
        sendJson(res, out?.ok === false ? (out.status || 400) : 200, out);
      } catch (err) {
        sendJson(res, err?.status || 400, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/tailnet") {
      if (typeof getTailnet !== "function") { sendJson(res, 501, { ok: false, error: "未启用 Tailscale 管理接口" }); return; }
      try {
        const out = await getTailnet();
        sendJson(res, out?.ok === false ? (out.status || 502) : 200, out);
      } catch (err) {
        sendJson(res, 502, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/tailnet/action") {
      if (!isAllowedPost(req)) { sendJson(res, 403, { ok: false, error: "拒绝非同源或缺少有效令牌的请求" }); return; }
      if (typeof tailnetAction !== "function") { sendJson(res, 501, { ok: false, error: "未启用 Tailscale 管理接口" }); return; }
      try {
        const body = await readJsonBody(req);
        const out = await tailnetAction(body);
        sendJson(res, out?.ok === false ? (out.status || 400) : 200, out);
      } catch (err) {
        sendJson(res, err?.status || 400, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/dispatch") {
      if (!isAllowedPost(req)) { sendJson(res, 403, { ok: false, error: "拒绝非同源或缺少有效令牌的请求" }); return; }
      if (typeof dispatch !== "function") { sendJson(res, 501, { ok: false, error: "未启用派发接口" }); return; }
      try {
        const body = await readJsonBody(req);
        const out = await dispatch(body);
        sendJson(res, out?.ok === false ? 400 : 200, out);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/web-open") {
      if (!isAllowedPost(req)) { sendJson(res, 403, { ok: false, error: "拒绝非同源或缺少有效令牌的请求" }); return; }
      if (typeof openWebUi !== "function") { sendJson(res, 501, { ok: false, error: "未启用 WebUI 代理接口" }); return; }
      try {
        const body = await readJsonBody(req);
        const out = await openWebUi(body);
        sendJson(res, out?.ok === false ? 400 : 200, out);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/web-close") {
      if (!isAllowedPost(req)) { sendJson(res, 403, { ok: false, error: "拒绝非同源或缺少有效令牌的请求" }); return; }
      if (typeof closeWebUi !== "function") { sendJson(res, 200, { ok: true }); return; }
      try {
        const body = await readJsonBody(req);
        sendJson(res, 200, await closeWebUi(body));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/probe") {
      try {
        const agents = await runProbe();
        sendJson(res, 200, { ok: true, at: new Date().toISOString(), agents });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
      }
      return;
    }
    sendJson(res, 404, { ok: false, error: `未知路径：${url.pathname}` });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, "127.0.0.1", () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : listenPort;
      log(`管理页已监听 http://127.0.0.1:${actualPort}`);
      resolve({
        port: actualPort,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

export async function runAgyBridgeMain() {
  const cfg = parseCli(process.argv.slice(2));
  const log = (m) => process.stderr.write(`[agy-bridge] ${m}\n`);
  const stableId = loadOrCreateStableId(cfg.meshRoot, cfg.surface);
  if (!cfg.dryRun && !existsSync(cfg.agentApiPath)) {
    log(`警告：未找到 agentapi（${cfg.agentApiPath}）；任务到达时会失败并保留在队列中`);
  }

  const deliverer = createAgyDeliverer({
    runAgentApi: makeAgentApiRunner({ agentApiPath: cfg.agentApiPath, dryRun: cfg.dryRun, log }),
    threadMapPath: cfg.mapFile,
    agentId: cfg.agentId,
    model: cfg.model,
    log,
  });

  let bridge = null;
  let activeSocket = "";
  let stopping = false;
  let webUi = null;

  let autoDaemonInFlight = false;
  let autoDaemonLastAt = 0;
  const tryBootstrap = () => {
    if (stopping || cfg.dryRun || cfg.socketOverride || process.env.MESH_NO_AUTO_DAEMON === "1") return;
    if (autoDaemonInFlight || Date.now() - autoDaemonLastAt < 15_000) return;
    autoDaemonInFlight = true;
    autoDaemonLastAt = Date.now();
    ensureDaemon({
      socketPath: join(cfg.meshRoot, "daemon-node.sock"),
      profile: cfg.profile,
      meshHome: cfg.meshHome,
      dshHome: cfg.mode?.startsWith("dsh") ? cfg.dshHome : "",
      port: 45917,
      announce: true,
      scan: true,
      timeoutMs: 8000,
      log,
    })
      .then((res) => {
        if (res?.ok && !stopping) ensureBridge();
      })
      .catch((err) => log(`自动拉起 daemon 失败：${err?.message ?? err}`))
      .finally(() => { autoDaemonInFlight = false; });
  };

  const ensureBridge = () => {
    if (stopping) return;
    const targetSocket =
      cfg.socketOverride ||
      readNodeManifestFrom(cfg.manifestReadOpts)?.socketPath ||
      "";
    if (!targetSocket) {
      log("未找到有效的 mesh node.json（daemon 未启动或过期），尝试自动拉起并在 10s 后重试");
      tryBootstrap();
      return;
    }
    if (bridge && activeSocket === targetSocket) return;
    if (bridge) {
      log(`node socket 变更：${activeSocket} → ${targetSocket}，重连桥`);
      void bridge.stop();
      bridge = null;
    }
    activeSocket = targetSocket;
    bridge = startBridge({
      socketPath: targetSocket,
      agentId: cfg.agentId,
      stableId,
      agent: {
        kind: "antigravity",
        label: cfg.label,
        tier: "full",
        wakeLevel: 3,
        presence: "connected",
      },
      onTask: deliverer.handleTask,
      log,
    });
    log(`已启动 push 桥：agent=${cfg.agentId} stableId=${stableId} socket=${targetSocket}`);
  };

  ensureBridge();
  const watchTimer = setInterval(ensureBridge, 10_000);
  watchTimer.unref?.();

  // AGY 插件模式会注入 ANTIGRAVITY_SIDECAR_WEB_PORT：自动托管右侧栏只读管理页。
  const rawWebPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || "";
  if (rawWebPort && /^\d+$/.test(rawWebPort)) {
    try {
      webUi = await startAgyWebUi({
        port: Number(rawWebPort),
        log,
        getBridges: () => listManagedBridges(cfg.meshRoot),
        updateBridge: (body) => updateManagedBridge(cfg.meshRoot, body),
        updateAlias: async (body) => {
          const manifest = readNodeManifestFrom(cfg.manifestReadOpts);
          const nodePort = Number(manifest?.port) || 45917;
          try {
            const r = await fetch(`http://127.0.0.1:${nodePort}/mesh/v1/agent-alias`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body ?? {}),
              signal: AbortSignal.timeout(4000),
            });
            const data = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
            if (!r.ok) return { ...data, ok: false, status: r.status };
            return data;
          } catch {
            return updateAgentAlias(cfg.meshRoot, body);
          }
        },
        getTailnet: async () => {
          const manifest = readNodeManifestFrom(cfg.manifestReadOpts);
          const nodePort = Number(manifest?.port) || 45917;
          const r = await fetch(`http://127.0.0.1:${nodePort}/mesh/v1/tailnet`, {
            signal: AbortSignal.timeout(4000),
          });
          const data = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
          return r.ok ? data : { ...data, ok: false, status: r.status };
        },
        tailnetAction: async (body) => {
          const action = String(body?.action ?? "").trim().toLowerCase();
          if (!["config", "start", "stop", "relogin"].includes(action)) {
            return { ok: false, status: 400, error: `未知操作：${action}` };
          }
          const manifest = readNodeManifestFrom(cfg.manifestReadOpts);
          const nodePort = Number(manifest?.port) || 45917;
          const r = await fetch(`http://127.0.0.1:${nodePort}/mesh/v1/tailnet/${action}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body ?? {}),
            signal: AbortSignal.timeout(action === "start" || action === "relogin" ? 30000 : 8000),
          });
          const data = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
          return r.ok ? data : { ...data, ok: false, status: r.status };
        },
        openWebUi: async (body) => {
          const manifest = readNodeManifestFrom(cfg.manifestReadOpts);
          const nodePort = Number(manifest?.port) || 45917;
          const r = await fetch(`http://127.0.0.1:${nodePort}/mesh/v1/ui/web-open`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              peer: String(body?.peer ?? "local").trim() || "local",
              agent: String(body?.agent ?? "").trim(),
            }),
            signal: AbortSignal.timeout(8000),
          });
          return await r.json();
        },
        closeWebUi: async (body) => {
          const manifest = readNodeManifestFrom(cfg.manifestReadOpts);
          const nodePort = Number(manifest?.port) || 45917;
          const r = await fetch(`http://127.0.0.1:${nodePort}/mesh/v1/ui/web-close`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              peer: String(body?.peer ?? "local").trim() || "local",
              agent: String(body?.agent ?? "").trim(),
            }),
            signal: AbortSignal.timeout(4000),
          });
          return await r.json();
        },
        dispatch: async (body) => {
          if (!activeSocket) return { ok: false, error: "未找到有效的 mesh node.json" };
          const task = String(body?.task ?? "").trim();
          const peer = String(body?.peer ?? "local").trim() || "local";
          const agent = String(body?.agent ?? "").trim();
          if (!task || !agent) return { ok: false, error: "需要 target agent 与任务内容" };
          return await dispatchTask({
            socketPath: activeSocket,
            stableId,
            peer,
            toAgent: agent,
            task,
            thread: String(body?.thread ?? "").trim(),
          });
        },
        getState: async () => {
          const bridgeInfo = { agentId: cfg.agentId, stableId, socket: activeSocket, dryRun: cfg.dryRun };
          const threadMap = deliverer.getThreadMap();
          if (!activeSocket) return { ok: false, error: "未找到有效的 mesh node.json", bridge: bridgeInfo, threadMap, workbench: null };
          try {
            const workbench = await getWorkbench({ socketPath: activeSocket, timeoutMs: 3000 });
            return { ok: true, bridge: bridgeInfo, threadMap, workbench };
          } catch (err) {
            return { ok: false, error: String(err?.message ?? err), bridge: bridgeInfo, threadMap, workbench: null };
          }
        },
      });
    } catch (err) {
      log(`管理页启动失败：${err?.message ?? err}`);
    }
  }

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(watchTimer);
    if (webUi) await webUi.close();
    if (bridge) await bridge.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

// 仅作为主入口执行时启动（允许被 selftest import 纯函数）。
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  void runAgyBridgeMain();
}
