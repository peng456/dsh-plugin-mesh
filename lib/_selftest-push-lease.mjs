/**
 * 推送的可靠性：桥在 ack 之前挂掉，任务必须**回到队列**而不是凭空消失。
 * 做法：把租约调到 800ms，注册 push 连接，推一条任务，收到后直接断开不 ack，
 * 等租约过期，再用 claim 看它是否还在。
 */
import { strict as assert } from "node:assert";
import { createConnection, createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDaemon, stopDaemon } from "./node/ensure-daemon.mjs";
import { encodeFrame, decodeFrames } from "./node/uds.js";
import { claimTasks, ackTasks } from "./node/client.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const home = mkdtempSync(join(tmpdir(), "mesh-push-"));
const sock = join(home, "push.sock");
const port = await new Promise((resolve, reject) => {
  const srv = createServer();
  srv.listen(0, "127.0.0.1", () => {
    const p = srv.address().port;
    srv.close(() => resolve(p));
  });
  srv.on("error", reject);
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
    console.log("  ✗ " + name + "\n      " + String(err?.message ?? err));
  }
};

process.env.MESH_PUSH_LEASE_MS = "800";
const daemon = await ensureDaemon({ socketPath: sock, dshHome: home, port, announce: false, log: () => {} });
let link = null;
try {
  check("daemon 起来", () => assert.ok(daemon.ok));

  const frames = [];
  link = createConnection(sock);
  let buf = Buffer.alloc(0);
  link.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const out = decodeFrames(buf);
    buf = Buffer.from(out.rest ?? []);
    frames.push(...(out.messages ?? []));
  });
  link.write(encodeFrame({ type: "register", delivery: "push", agent: { agentId: "lease:test", stableId: "lease-1", kind: "dsh", tier: "full", label: "dsh", wakeLevel: 3 } }));
  await sleep(300);

  const r = await fetch(`http://127.0.0.1:${port}/mesh/v1/task`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ peer: "local", toAgent: "lease:test", task: "lease-丢失测试", id: "t-lease-1" }),
  });
  const body = await r.json();
  check("任务被接收", () => assert.equal(body.ok, true));

  let pushed = null;
  for (let i = 0; i < 20; i += 1) {
    await sleep(100);
    pushed = frames.find((f) => f.type === "deliver" && f.task?.id === "t-lease-1");
    if (pushed) break;
  }
  check("先收到推送", () => assert.ok(pushed, "没收到 deliver 帧"));

  link.destroy();
  await sleep(1400);
  const left = await claimTasks({ socketPath: sock, agentId: "lease:test", leaseMs: 5000 });
  check("租约过期后任务回到队列（不丢）", () => {
    assert.ok(left.some((t) => String(t.id) === "t-lease-1"), "队列里找不到 t-lease-1");
  });
  await ackTasks({ socketPath: sock, agentId: "lease:test", ids: ["t-lease-1"] });
  const after = await claimTasks({ socketPath: sock, agentId: "lease:test", leaseMs: 5000 });
  check("ack 后彻底清掉", () => assert.equal(after.length, 0));
} finally {
  try { link?.destroy(); } catch { /* ignore */ }
  await stopDaemon({ socketPath: sock, port });
  rmSync(home, { recursive: true, force: true });
}

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
