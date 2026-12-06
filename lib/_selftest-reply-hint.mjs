/**
 * 回执提示（reply-hint）自测。
 *
 * 这段决定"客户端 agent 处理完任务后会不会把结果送回发起方"。之前本地 @
 * 派给 CC_desktop_code 的消息没有提示，CC 只在本地回答，DSH 永远等不到。
 * 必须盯住：
 *   · 本机来源 → peer="local"（可按 answers 路由回发起会话/agent）；
 *   · 远端来源 → peer="<机器名>"；
 *   · 任务本身是回执（answers 非空）→ 不再补，避免回执套回执；
 *   · 没有 id → 不补（回执无法对账）。
 *
 *   node lib/_selftest-reply-hint.mjs
 */
import { strict as assert } from "node:assert";
import { replyHintFor } from "./reply-hint.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`      ${err?.message ?? err}`);
  }
}

console.log("\n── 本机来源：回执走 peer=local ──");

test("本机 @ 派发：带 answers 与发起 agent", () => {
  const hint = replyHintFor({ id: "t-1", fromMachine: "me" }, { selfMachine: "me", originAgent: "dsh:default" });
  assert.match(hint, /mesh_run/);
  assert.match(hint, /peer="local"/);
  assert.match(hint, /agent="dsh:default"/);
  assert.match(hint, /answers="t-1"/);
});

test("fromMachine 为空也按本机处理", () => {
  assert.match(replyHintFor({ id: "t-2" }, { selfMachine: "me" }), /peer="local"/);
});

test("机器名大小写不敏感", () => {
  assert.match(replyHintFor({ id: "t-3", fromMachine: "ME" }, { selfMachine: "me" }), /peer="local"/);
});

console.log("\n── 远端来源：回执走 peer=机器名 ──");

test("远端任务带来源机器名", () => {
  const hint = replyHintFor({ id: "t-4", fromMachine: "hos" }, { selfMachine: "me" });
  assert.match(hint, /peer="hos"/);
  assert.doesNotMatch(hint, /agent=/);
  assert.match(hint, /answers="t-4"/);
});

console.log("\n── 不改已有回执 / 无 id 不补 ──");

test("任务本身是回执（answers 非空）→ 不补", () => {
  assert.equal(replyHintFor({ id: "t-5", answers: "t-origin", fromMachine: "hos" }), "");
});

test("没有 id → 不补", () => {
  assert.equal(replyHintFor({ task: "x" }), "");
  assert.equal(replyHintFor(null), "");
});

test("提示里必须明确说无法回执要如实说明（不能静默丢）", () => {
  assert.match(replyHintFor({ id: "t-6", fromMachine: "hos" }), /如实说明/);
});

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
