/**
 * 确保 daemon-node 在跑：插件（桥接模式）启动时先探活，没有就拉一个**常驻**进程。
 *
 * 为什么放在插件侧：用户要的是「插件去 daemon 读信息；daemon 不在就创建它」。
 * daemon 不再是外部前置条件 —— 装了插件、配了 bridgeSocket，重启 DSH 就会自动
 * 把 daemon 拉起来（detached，DSH 退出它也不死）。
 */
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
};

/** 读 daemon 的 /health（拿 version / pid）；不可用返回 null。 */
export async function readDaemonHealth(port, timeoutMs = 1200) {
  if (!Number.isInteger(port) || port <= 0) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/mesh/v1/health?v=2`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.app === "dsh-mesh-daemon" ? j : null;
  } catch {
    return null;
  }
}

/** 停掉 daemon：优先 health.pid，其次 pid 文件；等 socket 消失。 */
export async function stopDaemon({ socketPath, port, timeoutMs = 5000 }) {
  const h = await readDaemonHealth(port);
  const pid = Number(h?.pid) || 0;
  if (!pid) return { ok: !(await daemonAlive(socketPath)), stopped: false };
  try { process.kill(pid, "SIGTERM"); } catch { /* 已退出 */ }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid) && !(await daemonAlive(socketPath))) return { ok: true, stopped: true, pid };
    await sleep(100);
  }
  if (pidAlive(pid)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ }
  }
  await sleep(300);
  return { ok: !pidAlive(pid) && !(await daemonAlive(socketPath)), stopped: true, pid };
}

/** socket 是否可连（= 有 daemon 在听）。 */
export function daemonAlive(socketPath, timeoutMs = 400) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    try {
      const s = createConnection(socketPath);
      s.setTimeout(timeoutMs);
      s.once("connect", () => {
        s.destroy();
        finish(true);
      });
      s.once("timeout", () => {
        s.destroy();
        finish(false);
      });
      s.once("error", () => finish(false));
    } catch {
      finish(false);
    }
  });
}

/**
 * @param {{socketPath?: string, profile?: string, meshHome?: string, dshHome?: string, port?: number, announce?: boolean, scan?: boolean, expectVersion?: string, log?: Function, timeoutMs?: number}} input
 * @returns {Promise<{ok: boolean, spawned: boolean, error?: string}>}
 */
export async function ensureDaemon({ socketPath = "", profile = "desktop", meshHome = "", dshHome = "", port = 45917, announce = true, scan = false, expectVersion = "", takeoverPort = false, log = () => {}, timeoutMs = 15000 }) {
  const effectiveSocket =
    socketPath ||
    join(meshHome || (dshHome ? join(dshHome, "profiles", profile, "mesh") : join(homedir(), ".mesh")), "daemon-node.sock");
  if (!effectiveSocket) return { ok: false, spawned: false, error: "没配置 bridgeSocket" };
  if (await daemonAlive(effectiveSocket)) {
    // 版本握手：跑着的 daemon 是旧代码 → 先停掉再拉起（升级路径）。
    if (expectVersion) {
      const h = await readDaemonHealth(port);
      if (h && h.version && h.version !== expectVersion) {
        log(`daemon 版本不符（${h.version} ≠ ${expectVersion}），先停旧进程 pid=${h.pid ?? "?"}`);
        await stopDaemon({ socketPath: effectiveSocket, port });
      }
    }
    if (await daemonAlive(effectiveSocket)) return { ok: true, spawned: false };
  } else {
    // 切换 socket 路径（如 ~/.dsh/... → ~/.mesh/...）时，端口上可能还跑着旧路径 daemon。
    const existing = await readDaemonHealth(port);
    if (existing && existing.pid) {
      if (!takeoverPort) {
        log(`端口 ${port} 已有运行中的 daemon-node（pid=${existing.pid}），跳过抢占`);
        return { ok: false, spawned: false, existingPid: existing.pid, error: `端口 ${port} 已有运行中的 daemon-node（pid=${existing.pid}）` };
      }
      log(`端口 ${port} 已被旧路径 daemon（pid=${existing.pid}）占用，先平滑停止再切换至 ${effectiveSocket}`);
      await stopDaemon({ socketPath: effectiveSocket, port });
      const portDeadline = Date.now() + 3000;
      while (Date.now() < portDeadline && (await readDaemonHealth(port, 400))) {
        await sleep(100);
      }
    }
  }
  const entry = join(dirname(fileURLToPath(import.meta.url)), "daemon-node.mjs");
  const args = [entry, "--profile", profile, "--socket", effectiveSocket, "--port", String(port)];
  if (meshHome) args.push("--mesh-home", meshHome);
  if (dshHome) args.push("--dsh-home", dshHome);
  if (announce) args.push("--announce");
  if (scan) args.push("--scan");
  try {
    const env = { ...process.env, ...(process.versions?.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) };
    const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", env });
    child.unref();
    log(`daemon 未运行，已拉起 pid=${child.pid}（socket=${effectiveSocket}）`);
  } catch (err) {
    return { ok: false, spawned: true, error: `拉起 daemon 失败：${err?.message ?? err}` };
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await daemonAlive(effectiveSocket)) return { ok: true, spawned: true };
    await sleep(100);
  }
  return { ok: false, spawned: true, error: `daemon 起了但 ${timeoutMs}ms 内 socket 不可连` };
}
