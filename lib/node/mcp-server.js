#!/usr/bin/env node
/**
 * mesh MCP 入口（stdio）。
 *
 * 两种运行方式：
 *   · 默认 —— 瘦 shim：把会话的 stdio 桥接到长驻 daemon（同身份会话共用一份实现，
 *     见 mcp-daemon.mjs / mcp-shim.mjs）。CC 每个会话 spawn 一次本文件，开销很小。
 *   · `--upstream` 或 `MESH_MCP_DIRECT=1` —— 直连模式：在本进程里跑完整实现
 *     （mcp-core.mjs），等价 0.5.78 之前的行为，作为故障回退路径。
 *
 * 实现在 mcp-core.mjs；本文件只负责选路 + stdio 循环。
 */
import { createInterface } from "node:readline";

if (!process.argv.includes("--upstream") && process.env.MESH_MCP_DIRECT !== "1") {
  await import("./mcp-shim.mjs");
  // shim 通过 socket 事件循环常驻；这里永远挂起，别掉进直连逻辑。
  await new Promise(() => {});
}

const { handle } = await import("./mcp-core.mjs");
createInterface({ input: process.stdin }).on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try {
    msg = JSON.parse(t);
  } catch {
    return;
  }
  void handle(msg);
});
