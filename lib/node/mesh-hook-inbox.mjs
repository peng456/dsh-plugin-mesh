#!/usr/bin/env node
/**
 * Claude Code 的 UserPromptSubmit hook：每轮用户消息提交前，把本 agent 的 mesh
 * 收件箱拉一遍，作为**上下文**注入（hook 的 stdout 会被加进本轮上下文）。
 *
 * 为什么需要：MCP server 无法主动往 CC 的对话里塞消息；没有 hook 时，别人派来的
 * 任务只能等用户手动说一句「看下 mesh_inbox」——反人性。有了这个 hook，用户下一条
 * 消息发送时，收件箱自动出现在上下文里，agent 当场就能处理并回执。
 *
 * 约束（很重要）：
 *   · **永远退出 0**：hook 失败不能挡住用户发消息；
 *   · 没有消息时**不输出任何东西**（空 stdout = 不注入上下文）；
 *   · 节点没起/manifest 过期 → 静默跳过（下一次再说）。
 */

import { readNodeManifestFrom } from "./manifest.js";
import { resolveMeshPaths } from "./paths.mjs";
import { pollTasks } from "./client.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { shouldArmWaiter, surfaceAllowed } from "./hook-gate.js";
import { shouldHandleInSession } from "./hook-session.js";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

try {
  const paths = resolveMeshPaths({ argv });
  const profile = paths.profile;
  const kind = arg("kind", "claude-code");
  const dshHome = paths.dshHome;
  const profileDir = paths.profileDir;

  // surface 与 MCP server 的约定一致：MESH_AGENT_TYPE（CC_desktop/CC_cli）> --surface > cli
  const t = String(process.env.MESH_AGENT_TYPE ?? "").trim();
  const surface = /desktop$/i.test(t) ? "desktop" : /cli$/i.test(t) ? "cli" : arg("surface", "cli");
  // 桌面 App 里只有 desktop_code 这个面（内嵌 CC）；settings.json 里 cli 那条 hook
  // 也会被 App 会话触发，但它在 App 内是错的（等的是终端 cli 的 agent，永远收不到）。
  // 用 CC 注入的 entrypoint 做闸门：App 会话跳过 cli hook，终端 CLI 跳过 desktop hook。
  if (!surfaceAllowed({ surface, entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? "" })) process.exit(0);
  const agentId = arg("agent", `${kind}:${surface}`);
// mode: prompt（UserPromptSubmit / beforeSubmitPrompt）| session（SessionStart）| stop（Stop：有消息则阻塞续跑）
const mode = arg("mode", "prompt");
const client = arg("client", "claude").toLowerCase();

  const emitDone = (outText = "") => {
    if (client === "cursor") {
      if (mode === "stop") {
        process.stdout.write(JSON.stringify(outText ? { followup_message: outText.trim() } : {}) + "\n");
      } else if (mode === "prompt") {
        process.stdout.write(JSON.stringify({ continue: true, ...(outText ? { additional_context: outText.trim() } : {}) }) + "\n");
      } else if (outText) {
        process.stdout.write(outText.trim() + "\n");
      }
      process.exit(0);
    }
    if (outText) {
      if (mode === "stop") {
        process.stdout.write(JSON.stringify({ decision: "block", reason: outText.trim() }) + "\n");
      } else {
        process.stdout.write(outText);
      }
    }
    process.exit(0);
  };

  const safeAgent = agentId.replace(/[^A-Za-z0-9._-]/g, "_");
  const waiterPath = join(paths.meshRoot, `waiter-${safeAgent}.json`);
  // 这个会话"参与过 mesh"的标记（MCP server 在每次 mesh_run 时写）。
  // hook 不是监听所有对话：只有 60 分钟内派过活的会话才值得起常驻等待器。
  const busyPath = join(paths.meshRoot, `busy-${safeAgent}.json`);
  let busyAt = 0;
  let busyMode = "";
  try {
    const busyDoc = JSON.parse(readFileSync(busyPath, "utf8"));
    busyAt = Number(busyDoc?.at) || 0;
    busyMode = String(busyDoc?.mode ?? "").trim();
  } catch {
    busyAt = 0;
    busyMode = "";
  }
  const armAllowed = () => shouldArmWaiter({ surface, busyAt, waiterAlive: waiterAlive() });
  const promptPath = join(profileDir, "mesh", `waiter-prompt-${safeAgent}.json`);
  const waiterAlive = () => {
    try {
      const d = JSON.parse(readFileSync(waiterPath, "utf8"));
      const pid = Number(d && d.pid);
      if (!pid) return false;
      try {
        process.kill(pid, 0); // 只看存在性，不真的发信号
      } catch (e) {
        if (e && e.code === "EPERM") return true; // 进程在，只是没权限发信号
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };
  const waiterScript = fileURLToPath(new URL("./mesh-wait-inbox.mjs", import.meta.url));
  // armCommand / armInstruction 在读到 session_id 之后再拼（要带 --session）。
  let armCommand = "";
  let armInstruction = "";

  // hook 的 stdin 里有 session_id（Claude Code 的约定）：收件箱是 agent 级，
  // 只有定向到本会话的消息才在这里注入，别的会话的消息留给它自己/定时任务。
  let hookInput = {};
  try {
    if (!process.stdin.isTTY) {
      const raw = readFileSync(0, "utf8");
      if (raw.trim()) hookInput = JSON.parse(raw);
    }
  } catch {
    hookInput = {};
  }
  const currentSession = String(hookInput.session_id ?? hookInput.conversation_id ?? "");

  // 等待器过滤：Routine 分发器（无 session_id 的 mesh_inbox_wait）需接全部待处理消息并保留元信息由派发方 ack；
  // 普通会话只等定向到本会话的回信（--session）。
  const isDispatcher = busyMode === "dispatcher";
  armCommand =
    `node ${waiterScript} --profile ${profile} --kind ${kind} --surface ${surface} --timeout 86400000 --heartbeat ${waiterPath}` +
    (isDispatcher ? " --no-ack" : (currentSession ? ` --session ${currentSession}` : ""));
  armInstruction =
    `[Mesh 常驻等待器未运行] 请立即用 Bash(run_in_background=true) 执行：\n  ${armCommand}\n` +
    (isDispatcher
      ? "它会在任何发往本 agent 的新消息到达时立刻唤醒 Routine 并保持节点实时在线。"
      : "它只在本会话收到定向消息时唤醒你；处理完后再启动下一个。");

  const manifest = readNodeManifestFrom(paths.manifestReadOpts);
  if (!manifest) emitDone("");

  // peek：只看不清 —— 消息必须留在收件箱里，等 agent 真正处理（mesh_inbox 才清）。
  const all = await pollTasks({ socketPath: manifest.socketPath, agentId, peek: true, timeoutMs: 1500 });
  if (!all.length) {
    // 空收件箱：不注入消息，但"该起常驻等待器"的指令还是要给 ——
    // 否则只有等消息先到才会被 arm，等待器永远起不来（routine 会话空等时
    // 模型只能每 55s 调一次 mesh_inbox_wait，界面刷屏 + 白耗 token）。
    if (mode === "stop") {
      if (armAllowed()) {
        let lastEmpty = 0;
        try { lastEmpty = Number(JSON.parse(readFileSync(promptPath, "utf8")).at) || 0; } catch { lastEmpty = 0; }
        if (Date.now() - lastEmpty > 10 * 60_000) {
          try { writeFileSync(promptPath, JSON.stringify({ at: Date.now() }), { mode: 0o600 }); } catch { /* 限频失败就多提示 */ }
          emitDone(armInstruction);
        }
      }
    } else if (mode === "session" && armAllowed()) {
      emitDone(armInstruction);
    }
    emitDone("");
  }

  // 去重：同一个 id 只注入一次（否则每轮用户消息都刷一遍）。
  const seenPath = join(profileDir, "mesh", `hook-seen-${agentId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
  let seen = [];
  try {
    seen = JSON.parse(readFileSync(seenPath, "utf8"));
    if (!Array.isArray(seen)) seen = [];
  } catch {
    seen = [];
  }
  const seenSet = new Set(seen);
  const pendingIds = new Set(all.map((t2) => String(t2?.id ?? "")));
  const unseen = all.filter((t2) => !seenSet.has(String(t2?.id ?? "")));
  // 跳过"定向到别的会话"的消息，且**不记 seen**（否则目标会话永远收不到）。
  const tasks = unseen.filter((t2) => shouldHandleInSession(t2, currentSession));
  // 已处理的（从 pending 里消失的）从 seen 里剔除，文件不会无限增长。
  const nextSeen = [...seen.filter((id) => pendingIds.has(id)), ...tasks.map((t2) => String(t2?.id ?? ""))].slice(-300);
  try {
    writeFileSync(seenPath, JSON.stringify(nextSeen), { mode: 0o600 });
  } catch {
    /* 写不进去就每轮都注入：宁可重复，也别丢 */
  }
  if (!tasks.length) {
    // 没有新消息：如果是 Stop 且常驻等待器没在跑，让 CC 启动一个（10 分钟限频，
    // 防止模型不配合时每轮都被阻塞）。
    if (mode === "stop" && armAllowed()) {
      let last = 0;
      try {
        last = Number(JSON.parse(readFileSync(promptPath, "utf8")).at) || 0;
      } catch {
        last = 0;
      }
      if (Date.now() - last > 10 * 60_000) {
        try {
          writeFileSync(promptPath, JSON.stringify({ at: Date.now() }), { mode: 0o600 });
        } catch {
          /* 限频失败就多提示一次，不致命 */
        }
        emitDone(armInstruction);
      }
    } else if (mode === "session" && armAllowed()) {
      emitDone(armInstruction);
    }
    emitDone("");
  }

  const lines = [
    `[Mesh 收件箱 · 本机节点自动拉取] 以下 ${tasks.length} 条是别的 agent/机器派给你的，请现在处理：`,
  ];
  for (const t2 of tasks) {
    const id = String(t2?.id ?? "");
    const from = String(t2?.fromMachine || t2?.from || "未知");
    const isReply = String(t2?.answers ?? "").trim() !== "";
    lines.push(
      `--- ${isReply ? "回执" : "任务"} ${id} 来自 ${from}${t2?.local ? "（本机）" : ""} ---`,
      String(t2?.task ?? "").trim(),
    );
    if (isReply) {
      lines.push("（这是你之前派出的任务的结果：据此回答用户，不要重复派发。如果这是本机派来的任务，处理完用 mesh_run 回执。）");
    } else {
      lines.push(
        "（处理完后：用 mesh_run 把结果回给发起方——peer 填来源机器，answers 填这条任务的 id。不会回执也没关系，但要告诉用户。）",
      );
    }
  }
  const text =
    lines.join("\n") + "\n" + (mode === "session" && armAllowed() ? armInstruction + "\n" : "");
  emitDone(text);
} catch {
  if (client === "cursor" && mode === "prompt") {
    try { process.stdout.write('{"continue":true}\n'); } catch {}
  }
  // 任何异常都静默：hook 不能挡住用户发消息。
}
process.exit(0);
