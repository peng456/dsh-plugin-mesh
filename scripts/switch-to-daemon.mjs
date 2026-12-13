#!/usr/bin/env node
/**
 * 受控切换：把「节点」从 DSH 插件切到 daemon-node，失败自动回滚。
 *
 *   1. 备份 profile 的 cordis.patch.yml，写入 mesh 的 bridgeSocket；
 *   2. 退出 DSH，起 daemon-node 占 45917（--announce）；
 *   3. 打开 DSH；等插件以桥接模式注册 dsh:default；
 *   4. 从 daemon 发一条本机任务，验证 DSH 会话被唤醒；
 *   5. 任一步失败 → 还原 patch、停 daemon、重开 DSH。
 *
 * 日志：/tmp/switch-to-daemon.log；结果：/tmp/switch-to-daemon.result
 */
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync, appendFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

const HOME = homedir();
const PROFILE = "desktop";
const PROFILE_DIR = join(HOME, ".dsh", "profiles", PROFILE);
const PATCH = join(PROFILE_DIR, "cordis.patch.yml");
const PATCH_BAK = `${PATCH}.bridge-bak`;
const SOCK = join(PROFILE_DIR, "mesh", "daemon-node.sock");
const DAEMON = join(PROFILE_DIR, "node_modules", "dsh-plugin-mesh", "lib", "node", "daemon-node.mjs");
const LOG = "/tmp/switch-to-daemon.log";
const RESULT = "/tmp/switch-to-daemon.result";
const APP = "DeepSeek Harness";

const log = (m) => appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let daemon = null;

async function health(expectApp) {
  for (let i = 0; i < 60; i += 1) {
    try {
      const j = await (await fetch("http://127.0.0.1:45917/mesh/v1/health", { signal: AbortSignal.timeout(1200) })).json();
      if (!expectApp || j.app === expectApp) return j;
    } catch {}
    await sleep(500);
  }
  return null;
}
function dshRunning() {
  try {
    return execFileSync("/usr/bin/pgrep", ["-f", `${APP}.app/Contents/MacOS/${APP}`], { encoding: "utf8" }).trim() !== "";
  } catch {
    return false;
  }
}
async function quitDsh() {
  try { execFileSync("/usr/bin/osascript", ["-e", `tell application "${APP}" to quit`]); } catch {}
  for (let i = 0; i < 60 && dshRunning(); i += 1) await sleep(500);
  if (dshRunning()) {
    try { execFileSync("/usr/bin/pkill", ["-f", `${APP}.app/Contents/MacOS/${APP}`]); } catch {}
    await sleep(2000);
  }
}
function openDsh() {
  try { execFileSync("/usr/bin/open", ["-a", APP]); } catch (e) { log("open 失败：" + e.message); }
}
function patchWithBridge() {
  copyFileSync(PATCH, PATCH_BAK);
  const extra = `\n- id: mesh\n  name: dsh-plugin-mesh\n  config:\n    bridgeSocket: ${SOCK}\n`;
  // mesh 若已存在（重复安装过），先移除旧条目，避免两条冲突
  let text = readFileSync(PATCH, "utf8");
  const lines = text.split("\n");
  const out = [];
  let skipping = false;
  for (const line of lines) {
    if (/^- id: mesh\s*$/.test(line)) { skipping = true; continue; }
    if (skipping && /^- /.test(line)) skipping = false;
    if (!skipping) out.push(line);
  }
  writeFileSync(PATCH, out.join("\n").replace(/\n+$/, "\n") + extra);
}
function restorePatch() {
  if (existsSync(PATCH_BAK)) {
    copyFileSync(PATCH_BAK, PATCH);
    rmSync(PATCH_BAK, { force: true });
  }
}
function stopDaemon() {
  try { daemon?.kill("SIGTERM"); } catch {}
  daemon = null;
}
async function rollback(reason) {
  log("回滚：" + reason);
  try {
    const hostLog = join(PROFILE_DIR, "mesh", "host.log");
    if (existsSync(hostLog)) {
      const tail = readFileSync(hostLog, "utf8").split("\n").slice(-40).join("\n");
      log("插件 host.log 末尾：\n" + tail);
    }
  } catch { /* 读不到就算了 */ }
  stopDaemon();
  restorePatch();
  if (!dshRunning()) openDsh();
  writeFileSync(RESULT, `FAIL ${reason}\n`);
  process.exit(0);
}

try {
  mkdirSync(join(PROFILE_DIR, "mesh"), { recursive: true });
  log("开始切换");
  // 先等 15s：让发起它的会话把回复送达，再退 DSH（否则回复会随宿主一起消失）。
  await sleep(15000);
  patchWithBridge();
  log("已写入 bridgeSocket=" + SOCK);
  await quitDsh();
  log("DSH 已退出");
  rmSync(SOCK, { force: true });
  daemon = spawn(process.execPath, [DAEMON, "--profile", PROFILE, "--dsh-home", join(HOME, ".dsh"), "--socket", SOCK, "--port", "45917", "--machine", hostname().replace(/\.local$/, ""), "--announce"], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  daemon.unref();
  const dh = await health("dsh-mesh-daemon");
  if (!dh) await rollback("daemon-node 没能在 45917 起来");
  log(`daemon-node 就绪：id=${dh.id} agents=${(dh.agents || []).length}`);
  openDsh();
  const up = await health("dsh-mesh-daemon");
  if (!up) await rollback("DSH 打开后 45917 不可用");
  // 等桥注册 dsh:default（最多 20s）
  let bridged = false;
  for (let i = 0; i < 40; i += 1) {
    const j = await health("dsh-mesh-daemon");
    if (j && (j.agents || []).some((a) => a.agentId === "dsh:default")) { bridged = true; break; }
    await sleep(500);
  }
  if (!bridged) await rollback("桥没有注册 dsh:default");
  log("桥已注册 dsh:default");
  const before = execFileSync("/bin/ls", ["-1t", join(HOME, ".dsh", "sessions")], { encoding: "utf8" }).trim().split("\n")[0] || "";
  const r = await fetch("http://127.0.0.1:45917/mesh/v1/task", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ peer: "local", toAgent: "dsh:default", task: "[切换验证] 收到请回复一句「桥接通」。" }),
    signal: AbortSignal.timeout(5000),
  }).then((x) => x.json());
  log("测试任务：" + JSON.stringify(r));
  if (!r.ok) await rollback("本机任务没进队列");
  let woke = false;
  for (let i = 0; i < 40; i += 1) {
    await sleep(500);
    const newest = execFileSync("/bin/ls", ["-1t", join(HOME, ".dsh", "sessions")], { encoding: "utf8" }).trim().split("\n")[0] || "";
    if (newest && newest !== before) { woke = true; break; }
  }
  if (!woke) await rollback("任务没有唤醒 DSH 会话（桥没接上）");
  log("验证通过：任务已唤醒 DSH 会话");
  writeFileSync(RESULT, "OK\n");
  process.exit(0);
} catch (err) {
  log("异常：" + (err?.stack ?? err));
  await rollback("异常：" + (err?.message ?? err));
}
