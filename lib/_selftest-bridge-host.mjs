#!/usr/bin/env node
/**
 * 自测：单进程多路复用 bridge-host.mjs —— 验证同时挂载多个 ACP/Exec 桥 +
 * standby 存在感心跳 + 单个损坏配置隔离 + SIGHUP/热重载启停。
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridgeHost, pickLruEvictions, surfaceFromAgentType } from "./node/bridge-host.mjs";
import { createNode } from "./node/runtime.js";
import { currentAgents, setAgentsForTest } from "./node/registry.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack ?? err?.message ?? err)}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "mesh-bridge-host-"));
const dshHome = join(dir, ".dsh");
const meshRoot = join(dshHome, "profiles", "desktop", "mesh");
const { mkdirSync } = await import("node:fs");
mkdirSync(meshRoot, { recursive: true });
const sock = join(dir, "node.sock");

console.log("\n── bridge-host.mjs：单进程多路复用宿主机自测 ──");

await test("HOST-01 surfaceFromAgentType 与 mcp-core 规则一致", () => {
  assert.equal(surfaceFromAgentType("Gemini_cli"), "cli");
  assert.equal(surfaceFromAgentType("CC_desktop_code"), "desktop_code");
  assert.equal(surfaceFromAgentType("Antigravity_desktop"), "desktop");
  assert.equal(surfaceFromAgentType("plain"), "cli");
});

await test("HOST-02 单进程同时挂载 ACP + Exec + standby 存在感，且互不覆盖", async () => {
  setAgentsForTest([]);
  const node = createNode({ socketPath: sock });
  writeFileSync(
    join(meshRoot, "agent-apps.json"),
    JSON.stringify({
      apps: [
        { kind: "gemini", agentType: "Gemini_cli" },
        { kind: "cursor", agentType: "Cursor_desktop" },
        { kind: "workbuddy", agentType: "WorkBuddy_desktop" },
      ],
    }),
  );
  writeFileSync(
    join(meshRoot, "acp-bridges.json"),
    JSON.stringify({
      bridges: [
        { kind: "gemini", surface: "cli", agentId: "gemini:cli", label: "Gemini_cli", cmd: process.execPath, permission: "deny", enabled: true },
        { kind: "unknown_no_cmd", surface: "cli", enabled: true },
      ],
    }),
  );
  writeFileSync(
    join(meshRoot, "exec-bridges.json"),
    JSON.stringify({
      bridges: [
        { kind: "pi", surface: "cli", agentId: "pi:cli", label: "Pi_cli", cmd: process.execPath, enabled: true },
      ],
    }),
  );

  const host = createBridgeHost({
    meshRoot,
    dshHome,
    socketOverride: sock,
    dryRun: true,
    heartbeatMs: 60_000,
    watchMs: 60_000,
    log: () => {},
  });
  try {
    await host.start();
    for (let i = 0; i < 30; i += 1) {
      const ids = currentAgents().map((a) => a.agentId);
      if (ids.includes("gemini:cli") && ids.includes("pi:cli") && ids.includes("cursor:desktop") && ids.includes("workbuddy:desktop")) break;
      await sleep(30);
    }
    const st = host.getState();
    assert.deepEqual(st.bridges.sort(), ["acp:gemini:cli", "exec:pi:cli"]);
    assert.equal(st.presenceCount, 3);

    const byId = new Map(currentAgents().map((a) => [a.agentId, a]));
    assert.equal(byId.get("gemini:cli")?.delivery, "push");
    assert.equal(byId.get("gemini:cli")?.presence, "connected");
    assert.equal(byId.get("pi:cli")?.delivery, "push");
    assert.equal(byId.get("cursor:desktop")?.presence, "standby");
    assert.equal(byId.get("cursor:desktop")?.delivery, "poll");
    assert.equal(byId.get("workbuddy:desktop")?.presence, "standby");

    // 热重载：禁用 gemini 后只保留 pi:cli
    writeFileSync(
      join(meshRoot, "acp-bridges.json"),
      JSON.stringify({ bridges: [{ kind: "gemini", surface: "cli", enabled: false }] }),
    );
    await host.reconcile({ force: true });
    assert.deepEqual(host.getState().bridges, ["exec:pi:cli"]);
    assert.equal(host.getState().maxHot, 3);
  } finally {
    await host.stop();
    await node.close();
    setAgentsForTest([]);
  }
});

await test("HOST-03 热子进程 LRU 上限回收最久未活跃空闲桥，不打断在途任务", async () => {
  const mk = (key, lastActiveAt, { running = true, inFlight = 0 } = {}) => ({
    key,
    agentId: key,
    lastActiveAt,
    inFlight,
    client: { isRunning: () => running, close: () => {} },
  });
  // 4 个热桥、上限 2：a 最旧但正在跑(inFlight=1)绝不淘汰；d 是 keepKey 绝不淘汰 → 淘汰 b、c
  const victims = pickLruEvictions(
    [
      mk("a", 100, { inFlight: 1 }),
      mk("b", 200),
      mk("c", 300),
      mk("d", 400),
      mk("cold", 50, { running: false }),
    ],
    { maxHot: 2, keepKey: "d" },
  );
  assert.deepEqual(victims.map((v) => v.key), ["b", "c"]);
  assert.deepEqual(pickLruEvictions([mk("a", 100), mk("b", 200)], { maxHot: 3 }), []);
  assert.deepEqual(pickLruEvictions([mk("a", 100), mk("b", 200)], { maxHot: 0 }), []);

  const lruRoot = join(dir, "lru-mesh");
  mkdirSync(lruRoot, { recursive: true });
  writeFileSync(
    join(lruRoot, "acp-bridges.json"),
    JSON.stringify({
      bridges: [
        { kind: "gemini", surface: "cli", agentId: "gemini:cli", cmd: process.execPath, args: ["--acp"], enabled: true },
        { kind: "copilot", surface: "cli", agentId: "copilot:cli", cmd: process.execPath, args: ["--acp"], enabled: true },
        { kind: "cursor", surface: "cli", agentId: "cursor:cli", cmd: process.execPath, args: ["--acp"], enabled: true },
      ],
    }),
  );
  const host = createBridgeHost({
    meshRoot: lruRoot,
    dshHome,
    socketOverride: sock,
    dryRun: true,
    maxHot: 2,
    heartbeatMs: 60_000,
    watchMs: 60_000,
    startBridgeFn: () => ({ stop: async () => {} }),
    log: () => {},
  });
  await host.start();
  assert.equal(host.getState().maxHot, 2);
  assert.equal(host.getState().bridges.length, 3);
  await host.stop();
});

rmSync(dir, { recursive: true, force: true });
console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
