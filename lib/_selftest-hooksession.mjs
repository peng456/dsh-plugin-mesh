import { strict as assert } from "node:assert";
import { shouldHandleInSession, isCcSessionTarget, normalizeCcSessionId, matchesSession } from "./node/hook-session.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed += 1; console.log("  ✓ " + name); }
  catch (err) { failed += 1; console.log("  ✗ " + name); console.log("      " + String(err?.message ?? err)); }
}

console.log("");
console.log("── 收件箱是 agent 级：怎么判断是不是本会话的 ──");

test("没有 toSessionId：谁醒谁处理", () => {
  assert.equal(shouldHandleInSession({}, "sess-a"), true);
});

test("toSessionId 是别的会话：跳过（留给目标会话/定时任务）", () => {
  assert.equal(shouldHandleInSession({ toSessionId: "local_aaaa" }, "bbbb"), false);
});

test("toSessionId 就是本会话：处理（local_ 前缀不影响）", () => {
  assert.equal(shouldHandleInSession({ toSessionId: "local_aaaa" }, "aaaa"), true);
  assert.equal(shouldHandleInSession({ toSessionId: "aaaa" }, "aaaa"), true);
});

test("大小写/空白不影响判定", () => {
  assert.equal(shouldHandleInSession({ toSessionId: " local_AAAA " }, "aaaa"), true);
});

test("拿不到当前会话 id：不过滤（宁重复不丢）", () => {
  assert.equal(shouldHandleInSession({ toSessionId: "local_aaaa" }, ""), true);
});

test("toSessionId 不像 CC 会话（例如 session-… DSH 会话）：不按会话过滤", () => {
  assert.equal(isCcSessionTarget("session-152788f6-34d0-4aff-93bd-a35f73963372"), false);
  assert.equal(shouldHandleInSession({ toSessionId: "session-152788f6-34d0-4aff-93bd-a35f73963372" }, "aaaa"), true);
});

test("归一化：去 local_、小写", () => {
  assert.equal(normalizeCcSessionId("local_ABC-123"), "abc-123");
});

console.log("");
console.log("── 阻塞等待：只认定向到本会话的消息 ──");

test("matchesSession：定向到本会话才算", () => {
  assert.equal(matchesSession({ toSessionId: "local_aaaa" }, "aaaa"), true);
  assert.equal(matchesSession({ toSessionId: "aaaa" }, "local_AAAA"), true);
  assert.equal(matchesSession({ toSessionId: "local_aaaa" }, "bbbb"), false);
});

test("matchesSession：没有 toSessionId 的消息不算（谁醒谁处理 ≠ 本会话的回信）", () => {
  assert.equal(matchesSession({}, "aaaa"), false);
  assert.equal(matchesSession({ toSessionId: "" }, "aaaa"), false);
});

test("matchesSession：拿不到会话 id 一律 false（不误唤醒）", () => {
  assert.equal(matchesSession({ toSessionId: "local_aaaa" }, ""), false);
});

console.log("");
console.log(failed ? "有失败：" + passed + " 通过 / " + failed + " 失败" : "全部通过：" + passed + " 通过 / " + failed + " 失败");
if (failed) process.exit(1);
