#!/usr/bin/env node
/**
 * 后台长轮询：等到本 agent 的收件箱有消息，**一次带走所有待收消息**并退出。
 *
 * 为什么用"批次"而不是"每个任务一个等待器"：N 个任务共用一个后台进程，
 * 任意一条回执到达就唤醒会话一次，同时把当时所有消息一起交给它 —— 不会
 * 一个一个阻塞，也不会 N 个进程互相抢同一条消息。
 *
 * 用法（由 agent 通过后台 Bash 启动）：
 *   node mesh-wait-inbox.mjs --profile desktop --kind claude-code --surface cli \
 *        [--timeout 1800000] [--poll 2000] [--for <taskId>]
 *
 * 输出：没有消息（超时）→ 空、exit 0；有消息 → 每条形如
 *   [Mesh 回执] 来自 hos / t-xxx  answers=t-yyy
 *   <正文>
 * 打印后才按 id 认领（从收件箱删除），避免"取走没处理"。
 */
import { readNodeManifestFrom } from "./manifest.js";
import { matchesSession } from "./hook-session.js";
import { pollTasks, ackTasks, openInboxListener } from "./client.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileSync, unlinkSync } from "node:fs";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = arg("profile", "desktop");
const kind = arg("kind", "claude-code");
const dshHome = arg("dsh-home", process.env.DSH_HOME || join(homedir(), ".dsh"));
const profileDir = join(dshHome, "profiles", profile);
const t = String(process.env.MESH_AGENT_TYPE ?? "").trim();
const surface = /desktop$/i.test(t) ? "desktop" : /cli$/i.test(t) ? "cli" : arg("surface", "cli");
const agentId = arg("agent", `${kind}:${surface}`);
const forId = String(arg("for", "")).trim();
// --session <id>：只等"定向到本会话"的消息（toSessionId == 本会话 id）。
// 普通会话阻塞等回信时用这个：别的会话的定向消息不该把它叫醒。
const sessionId = String(arg("session", "")).trim();
const heartbeatPath = String(arg("heartbeat", "")).trim();
const timeoutMs = num(arg("timeout"), 30 * 60_000);
const pollMs = num(arg("poll"), 2000);
// --no-ack：只唤醒、不认领。唤醒方需要看消息的完整元数据（toSessionId/thread 等）
// 再决定投递到哪，认领由处理方在投递完成后自己做。
const noAck = argv.includes("--no-ack");

const beat = () => {
  if (!heartbeatPath) return;
  try {
    writeFileSync(heartbeatPath, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
  } catch {
    /* 心跳写不进去不影响等待 */
  }
};
const cleanup = () => {
  if (!heartbeatPath) return;
  try {
    unlinkSync(heartbeatPath);
  } catch {
    /* 已不在 */
  }
};
process.on("exit", cleanup);
let listener = null;
let listenerSocket = "";
let wakeResolve = null;
const notifyWake = () => {
  if (wakeResolve) {
    const fn = wakeResolve;
    wakeResolve = null;
    fn();
  }
};
const stopListener = async (graceMs = 0) => {
  const cur = listener;
  listener = null;
  listenerSocket = "";
  if (cur) await cur.stop({ graceMs }).catch(() => {});
};
const shutdown = async () => {
  await stopListener(0);
  cleanup();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

beat();
const deadline = Date.now() + timeoutMs;
let lastRenewAt = 0;
while (Date.now() < deadline) {
  beat();
  const manifest = readNodeManifestFrom({ dshHome, profileDir });
  if (manifest) {
    if (listenerSocket !== manifest.socketPath || !listener) {
      await stopListener(0);
      listenerSocket = manifest.socketPath;
      listener = await openInboxListener({
        socketPath: manifest.socketPath,
        agentId,
        holderId: `waiter-${process.pid}`,
        ttlMs: 20_000,
        onWakeup: notifyWake,
        onClose: () => {
          listener = null;
        },
      }).catch(() => null);
      lastRenewAt = Date.now();
    } else if (Date.now() - lastRenewAt >= 5000) {
      listener.renew(20_000);
      lastRenewAt = Date.now();
    }
    try {
      const tasks = await pollTasks({ socketPath: manifest.socketPath, agentId, peek: true, timeoutMs: 2000 });
      let hit = forId
        ? tasks.filter((x) => String(x?.answers ?? "").trim() === forId)
        : tasks;
      // 只取定向到本会话的；其余留在收件箱（不打印、不认领），
      // 否则一次唤醒会顺手把别人的消息吃掉。
      if (sessionId) hit = hit.filter((x) => matchesSession(x, sessionId));
      if (hit.length) {
        const lines = [];
        for (const task of hit) {
          const id = String(task?.id ?? "");
          const from = String(task?.fromMachine || task?.from || "未知");
          const answers = String(task?.answers ?? "").trim();
          lines.push(`[Mesh ${answers ? "回执" : "任务"}] 来自 ${from} / ${id}${answers ? `  answers=${answers}` : ""}`);
          lines.push(String(task?.task ?? "").trim());
          lines.push("");
        }
        process.stdout.write(lines.join("\n"));
        // 打印成功后再认领；失败也不影响：下次还会再送一次（宁可重复不丢）。
        // --no-ack 时跳过认领，留给处理方在投递完成后 ack。
        if (!noAck) {
          await ackTasks({ socketPath: manifest.socketPath, agentId, ids: hit.map((x) => x.id) }).catch(() => {});
        }
        await stopListener(15_000);
        process.exit(0);
      }
    } catch {
      /* 节点暂时不可用：继续等 */
    }
  } else if (listener) {
    await stopListener(0);
  }
  const remain = Math.max(50, Math.min(pollMs, deadline - Date.now()));
  await new Promise((r) => {
    const timer = setTimeout(() => {
      if (wakeResolve) wakeResolve = null;
      r();
    }, remain);
    wakeResolve = () => {
      clearTimeout(timer);
      r();
    };
  });
}
await stopListener(0);
process.exit(0);
