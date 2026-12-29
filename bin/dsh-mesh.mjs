#!/usr/bin/env node
/**
 * dsh-mesh 统一命令行入口（一包多态 CLI）。
 *
 * 子命令：
 *   install [--dry-run] [--profile desktop]   安装/同步本机所有已装 IDE/CLI 的 MCP、插件、hook 与 daemon
 *   mcp [--profile desktop] [--kind <k>] ...  启动 MCP stdio server（转发至 lib/node/mcp-server.js）
 *   daemon [start|stop|status] [选项]         管理常驻 daemon-node（免 DSH Desktop 可独立运行）
 *   probe                                     探测本机已安装的桌面端与 CLI agent
 *   status [--profile desktop] [--dsh-home …] 查看本机 daemon、注册的 agents 与在线对端
 *   --help / -h                               显示帮助
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { daemonAlive, ensureDaemon, readDaemonHealth, stopDaemon } from "../lib/node/ensure-daemon.mjs";
import { readNodeManifestFrom } from "../lib/node/manifest.js";
import { resolveMeshPaths } from "../lib/node/paths.mjs";
import { getWorkbench } from "../lib/node/client.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const argv = process.argv.slice(2);
const cmd = argv[0] || "help";
const rest = argv.slice(1);

const getArg = (list, name, def) => {
  const i = list.indexOf(`--${name}`);
  return i >= 0 && list[i + 1] ? list[i + 1] : def;
};

const VERSION = (() => {
  try { return JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")).version || "0.0.0"; } catch { return "0.0.0"; }
})();

function printHelp() {
  console.log(`dsh-mesh v${VERSION} — LAN/tailnet multi-agent mesh CLI

用法:
  dsh-mesh install [--dry-run] [--profile desktop]
      自动检测并配置本机已安装的 IDE / CLI（Claude Code、Codex、Cursor、Antigravity、
      OpenCode、WorkBuddy、Gemini CLI 等）并拉起本机 daemon-node。

  dsh-mesh mcp [--profile desktop] [--kind <kind>] [--surface <s>] [--upstream]
      启动 MCP stdio server（供任意支持 stdio MCP 的宿主调用）。

  dsh-mesh daemon <start|stop|status> [--mesh-home ~/.mesh] [--profile desktop] [--port 45917]
      管理独立常驻的本机共享 daemon-node（默认目录 ~/.mesh，无需启动 DSH Desktop）。

  dsh-mesh probe
      探测本机已安装的桌面端与 CLI agent 及双工/接入能力。

  dsh-mesh status [--mesh-home ~/.mesh] [--profile desktop]
      查看本机 daemon-node 健康态、已注册 agents 和在线对端。

  dsh-mesh doctor [--mesh-home ~/.mesh] [--profile desktop] [--json]
      一键诊断：检查 daemon-node / bridge-host / Tailscale / 版本漂移 / 残留旧进程 / 状态文件。

  dsh-mesh tailnet <status|start|stop|relogin|config> [选项]
      管理共享 daemon-node 托管的 Tailscale（tsnet）跨网段通道：
      config 支持 --id / --label / --auth-key / --control-url / --hostname / --enable / --disable / --clear-key

  dsh-mesh --help | --version
`);
}

function runScript(relPath, args = []) {
  return new Promise((resolveCode) => {
    const child = spawn(process.execPath, [join(pkgRoot, relPath), ...args], {
      stdio: "inherit",
      env: process.env,
    });
    child.on("exit", (code, signal) => {
      if (signal) process.kill(process.pid, signal);
      resolveCode(code ?? 0);
    });
    child.on("error", (err) => {
      console.error(`启动失败：${err?.message ?? err}`);
      resolveCode(1);
    });
  });
}

async function cmdDaemon() {
  const action = rest[0] && !rest[0].startsWith("-") ? rest[0] : "status";
  const paths = resolveMeshPaths({ argv: rest });
  const port = Number(getArg(rest, "port", "45917")) || 45917;
  const manifest = readNodeManifestFrom(paths.manifestReadOpts);
  const socketPath = getArg(rest, "socket", manifest?.socketPath || paths.defaultSocket);
  const activePort = Number(manifest?.port) || port;

  if (action === "start") {
    const res = await ensureDaemon({
      socketPath,
      profile: paths.profile,
      meshHome: paths.meshHome,
      dshHome: paths.mode.startsWith("dsh") ? paths.dshHome : "",
      port: activePort,
      announce: true,
      scan: true,
      log: (m) => console.log(`[daemon] ${m}`),
    });
    if (!res.ok) {
      console.error(`启动失败：${res.error || "未知原因"}`);
      return 1;
    }
    console.log(res.spawned ? `✓ 已启动 daemon-node（socket=${socketPath}）` : `✓ daemon-node 已在运行（socket=${socketPath}）`);
    return 0;
  }

  if (action === "stop") {
    const res = await stopDaemon({ socketPath, port: activePort });
    if (!res.ok) {
      console.error(`停止失败（socket 仍可连）：${socketPath}`);
      return 1;
    }
    console.log(res.stopped ? `✓ 已停止 daemon-node（pid=${res.pid}）` : "daemon-node 未在运行");
    return 0;
  }

  if (action === "status") {
    const alive = await daemonAlive(socketPath);
    const health = alive ? await readDaemonHealth(activePort) : null;
    if (!alive) {
      console.log(`offline  socket=${socketPath}（可运行 dsh-mesh daemon start 拉起）`);
      return 1;
    }
    console.log(
      `online   pid=${health?.pid ?? "?"}  version=${health?.version ?? "?"}  port=${activePort}  socket=${socketPath}`,
    );
    return 0;
  }

  console.error(`未知 daemon 子命令：${action}（可选 start | stop | status）`);
  return 2;
}

async function cmdStatus() {
  const paths = resolveMeshPaths({ argv: rest });
  const manifest = readNodeManifestFrom(paths.manifestReadOpts);
  if (!manifest) {
    console.log(`本机节点：未发现有效 node.json（meshRoot=${paths.meshRoot}）`);
    console.log("提示：可运行 dsh-mesh daemon start 或 dsh-mesh install");
    return 1;
  }
  const health = await readDaemonHealth(Number(manifest.port) || 45917);
  console.log(`本机节点：${manifest.socketPath}  port=${manifest.port ?? "?"}  version=${health?.version ?? "?"}  pid=${health?.pid ?? "?"}`);
  try {
    const wb = await getWorkbench({ socketPath: manifest.socketPath, timeoutMs: 3000 });
    const agents = Array.isArray(wb?.agents) ? wb.agents : Array.isArray(wb?.self?.agents) ? wb.self.agents : [];
    const peers = Array.isArray(wb?.peers) ? wb.peers : [];
    console.log(`本机 Agents (${agents.length}):`);
    for (const a of agents) {
      const id = a?.agentId || "?";
      const d = a?.delivery || "-";
      const p = a?.presence || "-";
      const st = a?.status || "-";
      console.log(`  - ${id}  (${d}/${p}, ${st})`);
    }
    const onlinePeers = peers.filter((p) => p?.online);
    console.log(`在线对端 (${onlinePeers.length}/${peers.length}):`);
    for (const p of peers) {
      console.log(`  - ${p?.machine || p?.id || "?"}  ${p?.online ? "online" : "offline"}  ${p?.host || ""}`);
    }
    return 0;
  } catch (err) {
    console.error(`读取工作台失败：${err?.message ?? err}`);
    return 1;
  }
}

async function cmdTailnet() {
  const action = rest[0] && !rest[0].startsWith("-") ? rest[0] : "status";
  const paths = resolveMeshPaths({ argv: rest });
  const manifest = readNodeManifestFrom(paths.manifestReadOpts);
  const port = Number(manifest?.port) || Number(getArg(rest, "port", "45917")) || 45917;
  const base = `http://127.0.0.1:${port}/mesh/v1/tailnet`;
  try {
    if (action === "status") {
      const r = await fetch(base, { signal: AbortSignal.timeout(5000) });
      const j = await r.json();
      if (!r.ok || j.ok === false) { console.error(j.error || `HTTP ${r.status}`); return 1; }
      console.log(`Tailscale：disabled=${j.disabled}  internetOff=${j.internetOff}  binaryReady=${j.binaryReady}  ips=${(j.tailnetIps || []).join(",") || "-"}`);
      for (const c of (j.channels || [])) {
        console.log(`  - ${c.id} (${c.label})  phase=${c.phase}  ip=${c.selfIpv4 || "-"}  key=${c.authKeySaved ? "已存" : "未设"}${c.authUrl ? `  登录=${c.authUrl}` : ""}${c.error ? `  err=${c.error}` : ""}`);
      }
      if (!(j.channels || []).length) console.log("  （尚未配置通道，可用 dsh-mesh tailnet config --auth-key <key> 添加）");
      return 0;
    }
    let body = {};
    let endpoint = `${base}/${action}`;
    if (action === "config") {
      const id = getArg(rest, "id", "");
      const label = getArg(rest, "label", "");
      const authKey = getArg(rest, "auth-key", "");
      const controlUrl = getArg(rest, "control-url", "");
      const hostname = getArg(rest, "hostname", "");
      if (id) body.id = id;
      if (label) body.label = label;
      if (authKey) body.authKey = authKey;
      if (rest.includes("--clear-key")) body.clearAuthKey = true;
      if (controlUrl) body.controlUrl = controlUrl;
      if (hostname) body.hostname = hostname;
      if (rest.includes("--enable")) body.enabled = true;
      if (rest.includes("--disable")) body.enabled = false;
    } else if (action === "start" || action === "stop" || action === "relogin") {
      const id = getArg(rest, "id", "");
      if (id) body.id = id;
    } else {
      console.error(`未知 tailnet 子命令：${action}（可选 status | config | start | stop | relogin）`);
      return 2;
    }
    const r = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(action === "start" ? 30000 : 12000),
    });
    const j = await r.json();
    console.log(JSON.stringify(j, null, 2));
    return r.ok && j.ok !== false ? 0 : 1;
  } catch (err) {
    console.error(`请求 daemon-node Tailscale 接口失败：${err?.message ?? err}`);
    return 1;
  }
}

async function cmdDoctor() {
  const paths = resolveMeshPaths({ argv: rest });
  const asJson = rest.includes("--json");
  const meshRoot = paths.meshRoot;
  const manifest = readNodeManifestFrom(paths.manifestReadOpts);
  const port = Number(manifest?.port) || Number(getArg(rest, "port", "45917")) || 45917;
  const socketPath = manifest?.socketPath || paths.defaultSocket;
  const checks = [];
  const add = (level, name, detail, fix = "") => checks.push({ level, name, detail, ...(fix ? { fix } : {}) });

  // 1) 关键 JSON 状态文件完整性
  for (const rel of ["node.json", "state.json", "agent-aliases.json", "routes.json"]) {
    const f = join(meshRoot, rel);
    if (!existsSync(f)) continue;
    try {
      JSON.parse(readFileSync(f, "utf8"));
      add("ok", `file:${rel}`, f);
    } catch (err) {
      add("fail", `file:${rel}`, `JSON 损坏：${err?.message ?? err}`, `检查或备份后重建 ${f}`);
    }
  }

  // 2) daemon-node 存活、版本漂移与 socket
  const alive = await daemonAlive(socketPath, 1500);
  const health = await readDaemonHealth(port, 2000);
  if (alive && health?.ok) {
    const runVer = String(health.version || "?");
    if (runVer !== VERSION) {
      add("warn", "daemon-node", `运行中 v${runVer}（磁盘 v${VERSION}，版本漂移），port=${port}`, "运行 dsh-mesh daemon stop && dsh-mesh daemon start");
    } else {
      add("ok", "daemon-node", `运行中 v${runVer}  port=${port}  socket=${socketPath}`);
    }
  } else {
    add("fail", "daemon-node", `未就绪（alive=${alive} port=${port}）`, "运行 dsh-mesh daemon start 或 dsh-mesh install");
  }

  // 3) bridge-host 状态 + 热驻留 LRU
  const bhStateFile = join(meshRoot, "bridge-host-state.json");
  const bhPidFile = join(meshRoot, "bridge-host.pid");
  const pidAlive = (p) => {
    if (!Number.isInteger(p) || p <= 0) return false;
    try { process.kill(p, 0); return true; } catch (e) { return e?.code === "EPERM"; }
  };
  let bhPid = 0;
  try {
    if (existsSync(bhPidFile)) {
      const raw = readFileSync(bhPidFile, "utf8").trim();
      bhPid = raw.startsWith("{") ? Number(JSON.parse(raw)?.pid) : Number(raw);
    }
  } catch { bhPid = 0; }
  if (bhPid && pidAlive(bhPid)) {
    let detail = `运行中 pid=${bhPid}`;
    try {
      const st = JSON.parse(readFileSync(bhStateFile, "utf8"));
      const brs = Array.isArray(st?.bridges) ? st.bridges : [];
      const denyCnt = brs.filter((b) => b.permission === "deny").length;
      const hotInfo = st?.maxHot ? `热子进程=${st.hotCount ?? 0}/${st.maxHot}` : `热子进程=${st.hotCount ?? 0}`;
      detail = `运行中 pid=${bhPid} v${st?.version || "?"} · 托管桥=${brs.length} · ${hotInfo}${denyCnt ? ` · ${denyCnt} 个仍为 deny` : ""}`;
      if (st?.version && st.version !== VERSION) {
        add("warn", "bridge-host", `${detail}（磁盘 v${VERSION}）`, "重启 bridge-host 以加载新版");
      } else {
        add("ok", "bridge-host", detail);
      }
    } catch {
      add("ok", "bridge-host", detail);
    }
  } else {
    const hasConfigs = ["acp-bridges.json", "app-server-bridges.json", "exec-bridges.json", "agent-apps.json"].some((f) => existsSync(join(meshRoot, f)));
    if (hasConfigs) {
      add("warn", "bridge-host", "未运行（已检测到桥/存在感配置）", "重启 daemon-node 将自动拉起 bridge-host");
    } else {
      add("ok", "bridge-host", "未配置托管桥（按需跳过）");
    }
  }

  // 4) 本机 agents 与在线对端
  if (alive) {
    try {
      const wb = await getWorkbench({ socketPath, timeoutMs: 3000 });
      const localAgents = Array.isArray(wb?.localAgents) ? wb.localAgents : [];
      const pushCnt = localAgents.filter((a) => a.delivery === "push" || a.delivery === "hook").length;
      const pollCnt = localAgents.filter((a) => a.delivery === "poll").length;
      const limited = localAgents.filter((a) => a.health?.state === "limited" || a.healthView?.state === "limited");
      add(
        limited.length ? "warn" : "ok",
        "agents",
        `本机 ${localAgents.length} 个（全双工=${pushCnt} 半双工=${pollCnt}${limited.length ? ` 受限=${limited.map((a) => a.agentId).join(",")}` : ""}）`,
      );
      const peers = Array.isArray(wb?.peers) ? wb.peers : [];
      const onlinePeers = peers.filter((p) => p?.online);
      add("ok", "peers", `在线对端 ${onlinePeers.length}/${peers.length}${onlinePeers.length ? `：${onlinePeers.map((p) => `${p.machine}(${p.transport || "lan"})`).join("、")}` : ""}`);
    } catch (err) {
      add("warn", "workbench", `读取工作台失败：${err?.message ?? err}`);
    }
  }

  // 5) Tailscale 通道状态（绝不输出 authKey）
  try {
    const r = await fetch(`http://127.0.0.1:${port}/mesh/v1/tailnet`, { signal: AbortSignal.timeout(2500) });
    if (r.ok) {
      const tn = await r.json();
      const chs = Array.isArray(tn?.channels) ? tn.channels : [];
      const running = chs.filter((c) => c.phase === "running");
      if (!chs.length) {
        add("ok", "tailnet", `未配置通道（binaryReady=${Boolean(tn.binaryReady)}）`);
      } else if (running.length) {
        add("ok", "tailnet", `${running.length}/${chs.length} 通道运行中 · binaryReady=${Boolean(tn.binaryReady)} · ${running.map((c) => `${c.label}:${c.selfIpv4}(peers=${c.peersCount ?? 0})`).join("、")}`);
      } else {
        add("warn", "tailnet", `已配置 ${chs.length} 条通道但均未运行（${chs.map((c) => `${c.label}:${c.phase}`).join("、")}）`, "运行 dsh-mesh tailnet start");
      }
    }
  } catch { /* daemon 未起时上面已报 */ }

  // 6) 进程扫描：检出残留旧 --dsh-home mcp-daemon 或非 runtime 路径 daemon-node（POSIX）
  if (process.platform !== "win32") {
    const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", timeout: 3000 });
    if (ps.status === 0) {
      const lines = String(ps.stdout || "").split("\n").map((l) => l.trim()).filter(Boolean);
      const staleMcp = lines.filter((l) => l.includes("mcp-daemon.mjs") && l.includes("--dsh-home"));
      const daemons = lines.filter((l) => l.includes("daemon-node.mjs"));
      if (staleMcp.length) {
        add("warn", "stale-mcp", `发现 ${staleMcp.length} 个旧 --dsh-home mcp-daemon 进程`, "重启对应 IDE 或 kill 这些旧进程后自动切到 ~/.mesh/runtime");
      } else {
        add("ok", "stale-mcp", "无残留 --dsh-home mcp-daemon 进程");
      }
      if (daemons.length > 1) {
        add("warn", "daemon-proc", `发现 ${daemons.length} 个 daemon-node 进程并存`, "排查并停掉多余的 daemon-node");
      } else if (daemons.length === 1) {
        const expectedRuntime = join(meshRoot, "runtime");
        if (existsSync(expectedRuntime) && !daemons[0].includes(expectedRuntime)) {
          add("warn", "daemon-proc", `daemon-node 未从 ${expectedRuntime} 启动`, "运行 dsh-mesh daemon stop && node ~/.mesh/runtime/bin/dsh-mesh.mjs install");
        } else {
          add("ok", "daemon-proc", "单实例运行于共享 runtime 路径");
        }
      }
    }
  }

  const fails = checks.filter((c) => c.level === "fail").length;
  const warns = checks.filter((c) => c.level === "warn").length;
  if (asJson) {
    console.log(JSON.stringify({ ok: fails === 0, version: VERSION, meshRoot, fails, warns, checks }, null, 2));
  } else {
    console.log(`dsh-mesh doctor v${VERSION}（${meshRoot}）`);
    for (const c of checks) {
      const icon = c.level === "ok" ? "✓" : c.level === "warn" ? "⚠" : "✗";
      console.log(`  ${icon} ${c.name.padEnd(14)} ${c.detail}`);
      if (c.fix) console.log(`      → 建议：${c.fix}`);
    }
    console.log(`\n总结：${fails} 错误，${warns} 警告，${checks.length - fails - warns} 正常`);
  }
  return fails > 0 ? 1 : 0;
}

if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  printHelp();
  process.exit(0);
}
if (cmd === "--version" || cmd === "-v" || cmd === "version") {
  console.log(VERSION);
  process.exit(0);
}

let code = 0;
if (cmd === "install") {
  code = await runScript("scripts/setup-agent-mcp.mjs", rest);
} else if (cmd === "mcp") {
  code = await runScript("lib/node/mcp-server.js", rest);
} else if (cmd === "daemon") {
  code = await cmdDaemon();
} else if (cmd === "probe") {
  code = await runScript("lib/node/probe-agents.mjs", rest);
} else if (cmd === "status") {
  code = await cmdStatus();
} else if (cmd === "doctor") {
  code = await cmdDoctor();
} else if (cmd === "tailnet") {
  code = await cmdTailnet();
} else {
  console.error(`未知命令：${cmd}\n`);
  printHelp();
  code = 2;
}
process.exit(code);
