/**
 * 桥接模式的只读发现适配器：daemon 给什么，peers()/selfRecord() 就得是什么。
 * 用一个假 UDS 节点回 peers 帧，断言归一化与自述字段。
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startUdsServer } from "./node/uds-channel.js";
import { createRemoteDiscovery, normalizePeer } from "./node/remote-discovery.mjs";

const dir = mkdtempSync(join(tmpdir(), "mesh-rd-"));
const sock = join(dir, "n.sock");
const server = startUdsServer({
  socketPath: sock,
  onMessage: (msg) => {
    if (msg?.type !== "peers") return { ok: false, error: "?" };
    return {
      ok: true,
      type: "peers-ack",
      peers: [
        { id: "n1", machine: "hos", host: "1.2.3.4", port: 45917, online: true, version: "0.5.27", capabilities: null, capabilitiesStale: false, agents: ["dsh:default"] },
        {
          id: "n2",
          machine: "mac-pro",
          host: "100.67.63.95",
          port: 45917,
          online: true,
          version: "0.5.118",
          transport: "tsnet",
          capabilities: { cpuCores: 12, memMb: 32768, runtimes: { node: "22.14" }, capabilitiesAt: 1798000000000 },
          capabilitySummary: "node22.14",
          agents: [{ agentId: "antigravity:desktop", kind: "antigravity", delivery: "push", presence: "connected" }],
        },
      ],
      self: {
        id: "me",
        machine: "mac",
        host: "5.6.7.8",
        port: 45917,
        version: "9.9.9",
        os: "darwin 24.0.0",
        capabilities: { cpuCores: 8, memMb: 16384, runtimes: { node: "22.14" }, capabilitiesAt: 1798000000000 },
        capabilitySummary: "node22.14",
        agents: ["a"],
      },
    };
  },
});

let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log("  ✓ " + name);
  } catch (err) {
    failed += 1;
    console.log("  ✗ " + name);
    console.log("      " + String(err?.message ?? err));
  }
};

try {
  const d = createRemoteDiscovery({ socketPath: sock, self: { id: "seed", machine: "seed" } });
  check("peer 记录归一化（缺字段给默认值、agents 变字符串数组）", () => {
    const p = normalizePeer({ id: "x", agents: [1, "b"] });
    assert.equal(p.id, "x");
    assert.deepEqual(p.agents, ["1", "b"]);
    assert.equal(p.online, true);
    assert.equal(p.port, 0);
  });
  const peers = await d.refreshNow();
  check("从 daemon 拉到的新老版本 peers 均完整保留能力与结构化 agent", () => {
    assert.equal(peers.length, 2);
    assert.equal(peers[0].machine, "hos");
    assert.equal(peers[0].port, 45917);
    assert.equal(peers[0].capabilities, null, "旧版对端保留 capabilities: null");
    assert.equal(peers[0].capabilitiesStale, false);
    assert.deepEqual(peers[0].agents, ["dsh:default"]);
    assert.equal(peers[1].machine, "mac-pro");
    assert.equal(peers[1].capabilities?.runtimes?.node, "22.14", "新版对端保留完整 capabilities");
    assert.equal(peers[1].capabilitySummary, "node22.14");
    assert.equal(peers[1].agents[0].agentId, "antigravity:desktop", "对象型 agent 不再退化成 [object Object]");
  });
  check("selfRecord 被 daemon 的自述覆盖且携带本机 capabilities", () => {
    const self = d.selfRecord();
    assert.equal(self.id, "me");
    assert.equal(self.machine, "mac");
    assert.equal(d.instanceId, "me");
    assert.equal(self.capabilities?.runtimes?.node, "22.14");
    assert.equal(self.capabilitySummary, "node22.14");
  });
  check("写操作在桥接模式下一律 no-op", () => {
    assert.equal(d.note({ id: "y" }), false);
    d.forget("y");
    d.setMeta({});
    assert.equal(d.isRestoredOnly("x"), false);
  });
  d.stop();
} finally {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
