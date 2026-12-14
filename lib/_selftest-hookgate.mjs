/**
 * hook-gate 自测：久等/未参与 mesh 的会话不该被起等待器。
 */
import { strict as assert } from "node:assert";
import { shouldArmWaiter, isBusyFresh, BUSY_TTL_MS, surfaceAllowed } from "./node/hook-gate.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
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

console.log("");
console.log("── 什么时候该常驻等待 ──");

test("已经有等待器：不重复起", () => {
  assert.equal(shouldArmWaiter({ surface: "desktop_code", busyAt: Date.now(), waiterAlive: true }), false);
});

test("从未用过 mesh（没有 busy 标记）：不起", () => {
  assert.equal(shouldArmWaiter({ surface: "desktop_code", busyAt: 0, waiterAlive: false }), false);
});

test("刚派过活（60 分钟内）：起", () => {
  assert.equal(shouldArmWaiter({ surface: "desktop_code", busyAt: Date.now() - 60_000, waiterAlive: false }), true);
});

test("标记过期（超过 TTL）：不起", () => {
  assert.equal(shouldArmWaiter({ surface: "desktop_code", busyAt: Date.now() - BUSY_TTL_MS - 1000, waiterAlive: false }), false);
});

test("CLI 形态同样要 busy 标记（不会再给桌面会话多起一个 cli 等待器）", () => {
  assert.equal(shouldArmWaiter({ surface: "cli", busyAt: 0, waiterAlive: false }), false);
  assert.equal(shouldArmWaiter({ surface: "cli", busyAt: Date.now() - 60_000, waiterAlive: false }), true);
});

test("坏时间戳一律当成没标记", () => {
  for (const bad of [NaN, -1, undefined, null, "abc"]) {
    assert.equal(isBusyFresh(bad), false, String(bad));
  }
});

console.log("");
console.log("── 哪个入口该干活（entrypoint 分闸）──");
test("App 会话里跳过 cli 面 hook", () => {
  assert.equal(surfaceAllowed({ surface: "cli", entrypoint: "claude-desktop-3p" }), false);
  assert.equal(surfaceAllowed({ surface: "desktop_code", entrypoint: "claude-desktop-3p" }), true);
});
test("终端 CLI 会话里跳过 desktop_code 面 hook", () => {
  assert.equal(surfaceAllowed({ surface: "desktop_code", entrypoint: "cli" }), false);
  assert.equal(surfaceAllowed({ surface: "cli", entrypoint: "cli" }), true);
});
test("entrypoint 缺失时两种都放行（不误杀）", () => {
  assert.equal(surfaceAllowed({ surface: "cli", entrypoint: "" }), true);
  assert.equal(surfaceAllowed({ surface: "desktop_code", entrypoint: "" }), true);
});

console.log("");
console.log(failed ? "有失败：" + passed + " 通过 / " + failed + " 失败" : "全部通过：" + passed + " 通过 / " + failed + " 失败");
if (failed) process.exit(1);
