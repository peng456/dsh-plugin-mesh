#!/usr/bin/env node
/**
 * MCP 瘦 shim：把会话的 stdio 原样桥接到长驻 daemon。
 *
 * - daemon 不在就拉起（detached，跟随用户会话存活）；
 * - daemon 连不上 → 退化成本地直连上游（保证 MCP 一定能起来）；
 * - MESH_MCP_DIRECT=1 → 完全绕过 daemon。
 */
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeFrame, decodeFrames } from "./uds.js";

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const profile = arg("profile", "desktop");
const kind = arg("kind", "claude-code");
const dshHome = arg("dsh-home", process.env.DSH_HOME || join(process.env.HOME || "", ".dsh"));
const socketPath = join(dshHome, "profiles", profile, "mesh", `mcp-daemon-${kind}.sock`);
const dir = dirname(fileURLToPath(import.meta.url));
const envForDaemon = { MESH_AGENT_TYPE: process.env.MESH_AGENT_TYPE || "", CLAUDE_CODE_ENTRYPOINT: process.env.CLAUDE_CODE_ENTRYPOINT || "" };

function spawnDaemon() {
  try {
    const child = spawn(process.execPath, [join(dir, "mcp-daemon.mjs"), "--profile", profile, "--kind", kind, "--dsh-home", dshHome], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    child.unref();
  } catch {
    /* 起不来就退化直连 */
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connectDaemon() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const sock = await new Promise((resolve) => {
      const s = createConnection(socketPath);
      s.once("connect", () => resolve(s));
      s.once("error", () => resolve(null));
    });
    if (sock) return sock;
    if (attempt === 0) spawnDaemon();
    await sleep(50);
  }
  return null;
}

function runDirect() {
  // 退化：直接跑上游，自己当代理（stdin/stdout 原样透传）
  const child = spawn(process.execPath, [join(dir, "mcp-server.js"), "--upstream", ...argv], {
    stdio: ["pipe", "pipe", "inherit"],
    env: process.env,
  });
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
  child.on("exit", (code) => process.exit(code ?? 0));
}

const sock = await connectDaemon();
if (!sock) {
  runDirect();
} else {
  let buf = Buffer.alloc(0);
  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const { messages, rest } = decodeFrames(buf);
    buf = rest;
    for (const msg of messages) {
      if (msg && msg.type === "line" && typeof msg.data === "string") {
        process.stdout.write(msg.data + "\n");
      }
    }
  });
  sock.on("close", () => process.exit(0));
  sock.on("error", () => process.exit(0));
  sock.write(encodeFrame({ type: "hello", env: envForDaemon }));
  createInterface({ input: process.stdin }).on("line", (line) => {
    if (line.trim()) sock.write(encodeFrame({ type: "line", data: line }));
  });
  process.stdin.on("end", () => {
    try { sock.write(encodeFrame({ type: "bye" })); } catch {}
    process.exit(0);
  });
}
