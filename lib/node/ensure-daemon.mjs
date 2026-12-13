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
 * @param {{socketPath: string, profile?: string, dshHome?: string, port?: number, announce?: boolean, scan?: boolean, log?: Function, timeoutMs?: number}} input
 * @returns {Promise<{ok: boolean, spawned: boolean, error?: string}>}
 */
export async function ensureDaemon({ socketPath, profile = "desktop", dshHome = join(homedir(), ".dsh"), port = 45917, announce = true, scan = false, log = () => {}, timeoutMs = 6000 }) {
  if (!socketPath) return { ok: false, spawned: false, error: "没配置 bridgeSocket" };
  if (await daemonAlive(socketPath)) return { ok: true, spawned: false };
  const entry = join(dirname(fileURLToPath(import.meta.url)), "daemon-node.mjs");
  const args = [entry, "--profile", profile, "--dsh-home", dshHome, "--socket", socketPath, "--port", String(port)];
  if (announce) args.push("--announce");
  if (scan) args.push("--scan");
  try {
    const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", env: process.env });
    child.unref();
    log(`daemon 未运行，已拉起 pid=${child.pid}（socket=${socketPath}）`);
  } catch (err) {
    return { ok: false, spawned: true, error: `拉起 daemon 失败：${err?.message ?? err}` };
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await daemonAlive(socketPath)) return { ok: true, spawned: true };
    await sleep(100);
  }
  return { ok: false, spawned: true, error: `daemon 起了但 ${timeoutMs}ms 内 socket 不可连` };
}
