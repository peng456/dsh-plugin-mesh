/**
 * 桌面端 agent 的「在线存在感」：为每个已接入的 app 起一个常驻 mcp-daemon，
 * 让它把对应 agent（kind:cli）注册到本机节点并每 5s 心跳（mcp-core 自带），
 * 这样 DSH 的 Mesh 面板里始终能看到它们在线；应用真正开会话时，shim 会连到
 * 同一个 socket（同一 kind + MESH_AGENT_TYPE），身份一致不会变成两个 agent。
 *
 * 名单来自 <profile>/mesh/agent-apps.json（由 scripts/setup-agent-mcp.mjs 写入）。
 * 看门狗每 30s 检查一次 socket 是否可连，不在就重新拉起（detached）。
 *
 * 只在「节点已经起来」后由插件调用；它不处理消息、不抢会话——只负责身份在线。
 */
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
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

export function readAgentApps(meshRoot) {
  try {
    const j = JSON.parse(readFileSync(join(meshRoot, "agent-apps.json"), "utf8"));
    const arr = Array.isArray(j) ? j : Array.isArray(j?.apps) ? j.apps : [];
    return arr.filter((x) => x && x.kind && x.agentType).map((x) => ({ kind: String(x.kind), agentType: String(x.agentType) }));
  } catch {
    return [];
  }
}

export function startAppPresence({ meshRoot, profile = "desktop", dshHome, log = () => {}, warn = () => {}, intervalMs = 30000 }) {
  const list = readAgentApps(meshRoot);
  if (list.length === 0) return { list: [], stop() {} };
  const spawnOne = (entry, why) => {
    const socketPath = join(meshRoot, `mcp-daemon-${entry.kind}-${safe(entry.agentType)}.sock`);
    try {
      const child = spawn(
        process.execPath,
        [join(here, "mcp-daemon.mjs"), "--profile", profile, "--kind", entry.kind, "--dsh-home", dshHome, "--socket", socketPath, "--idle-ms", "31536000000"],
        { detached: true, stdio: "ignore", env: { ...process.env, MESH_AGENT_TYPE: entry.agentType, MESH_PRESENCE: "standby" } },
      );
      child.unref();
      log(`存在感：拉起 ${entry.agentType} 的 mcp-daemon（${why}）`);
    } catch (err) {
      warn(`存在感：拉起 ${entry.agentType} 失败：${err?.message ?? err}`);
    }
  };
  const tick = async () => {
    for (const entry of list) {
      const socketPath = join(meshRoot, `mcp-daemon-${entry.kind}-${safe(entry.agentType)}.sock`);
      if (await alive(socketPath)) continue;
      spawnOne(entry, "保活");
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return { list, stop() { clearInterval(timer); } };
}
