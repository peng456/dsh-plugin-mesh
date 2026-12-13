/**
 * daemon-node（Phase 1 shadow 节点）自测：
 * 起一个临时实例（随机端口 + 临时 socket），验证
 *   注册 → 本机投递 → 拉取 → 认领 → ack，以及 health/peers 形状。
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { udsRequest } from "./node/uds-channel.js";

const bin = fileURLToPath(new URL("./node/daemon-node.mjs", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "mesh-daemon-node-"));
const sock = join(home, "dn.sock");
const port = 45900 + Math.floor(Math.random() * 60);
const child = spawn(process.execPath, [bin, "--profile", "test", "--dsh-home", home, "--socket", sock, "--port", String(port)], {
  stdio: ["ignore", "ignore", "pipe"],
});
let stderr = "";
child.stderr.on("data", (d) => (stderr += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function health() {
  for (let i = 0; i < 50; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/mesh/v1/health`);
      if (r.ok) return r.json();
    } catch {}
    await sleep(100);
  }
  return null;
}

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("  ✓ " + name);
  } catch (err) {
    failed += 1;
    console.log("  ✗ " + name);
    console.log("      " + String(err?.message ?? err));
  }
}

try {
  const h = await health();
  check("health 起来且自报 shadow", () => {
    assert.ok(h, "健康检查超时\n" + stderr.slice(-400));
    assert.equal(h.ok, true);
    assert.equal(h.shadow, true);
    assert.ok(h.id, "缺 id");
  });

  await udsRequest({ socketPath: sock, message: { type: "register", delivery: "poll", agent: { agentId: "cc:x", stableId: "cc-x", kind: "claude-code", wakeLevel: 3 } } });
  check("agent 注册后出现在 health.agents", async () => {
    const h2 = await health();
    assert.ok((h2.agents || []).some((a) => a.agentId === "cc:x"), JSON.stringify(h2.agents));
  });

  const r = await fetch(`http://127.0.0.1:${port}/mesh/v1/task`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ peer: "local", toAgent: "cc:x", task: "hello" }),
  });
  const body = await r.json();
  check("本机投递入队（不是假装成功）", () => {
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.ok(body.id);
    assert.ok(["queued", "pushed"].includes(body.delivery), body.delivery);
  });

  const peek = await udsRequest({ socketPath: sock, message: { type: "poll", agentId: "cc:x", peek: true } });
  check("agent 能拉到这条任务", () => {
    assert.equal(peek.tasks.length, 1);
    assert.equal(peek.tasks[0].task, "hello");
  });

  const claim = await udsRequest({ socketPath: sock, message: { type: "claim", agentId: "cc:x", leaseMs: 5000 } });
  check("认领带回租约语义", () => {
    assert.equal(claim.tasks.length, 1);
  });
  await udsRequest({ socketPath: sock, message: { type: "ack", agentId: "cc:x", ids: [claim.tasks[0].id] } });
  const after = await udsRequest({ socketPath: sock, message: { type: "poll", agentId: "cc:x", peek: true } });
  check("ack 后收件箱清空", () => assert.equal(after.tasks.length, 0));

  const remote = await fetch(`http://127.0.0.1:${port}/mesh/v1/task`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ peer: "somewhere-else", toAgent: "x", task: "y" }),
  });
  check("远端派发明确 501，不假装已送达", () => assert.equal(remote.status, 501));
} finally {
  child.kill();
  rmSync(home, { recursive: true, force: true });
}

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
