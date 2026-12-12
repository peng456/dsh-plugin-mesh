/**
 * 手动对端地址自测：解析、规范化、拒绝坏输入。
 *
 * 这段代码是**用户输入的唯一入口**，错了会把派发指向别的主机。它不依赖
 * DSH 运行时，所以直接跑，不需要起 DSH、不碰网络。
 *
 * 覆盖的坑：
 *   · IPv6 必须带方括号，且不能被普通 host:port 分支抢走半截
 *   · 端口 0 / 65536 / 非数字要拒，不是截断
 *   · 同一地址不同写法（前后空格）要去重成一条
 *   · 坏项丢掉而不是让整张列表失效（配置与 state 两处合并时很关键）
 */
import assert from "node:assert/strict";
import { normalizePeerList, parsePeerAddress } from "./peer-address.js";

let pass = 0;
let fail = 0;

function ok(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    pass += 1;
  } catch (err) {
    console.error(`  ✗ ${name}: ${err?.message ?? err}`);
    fail += 1;
  }
}

console.log("手动对端地址");

ok("解析 IPv4 host:port", () => {
  assert.deepEqual(parsePeerAddress("192.168.1.9:45917"), { host: "192.168.1.9", port: 45917 });
});

ok("解析回环转发口（ssh 隧道场景）", () => {
  assert.deepEqual(parsePeerAddress("127.0.0.1:45931"), { host: "127.0.0.1", port: 45931 });
});

ok("解析主机名", () => {
  assert.deepEqual(parsePeerAddress("box.local:45917"), { host: "box.local", port: 45917 });
});

ok("解析 IPv6 方括号形态", () => {
  assert.deepEqual(parsePeerAddress("[fd7a::1]:45917"), { host: "fd7a::1", port: 45917 });
});

ok("前后空格容忍", () => {
  assert.deepEqual(parsePeerAddress("  10.0.0.5:45917  "), { host: "10.0.0.5", port: 45917 });
});

ok("空 / 非字符串 / 缺端口 → null", () => {
  assert.equal(parsePeerAddress(""), null);
  assert.equal(parsePeerAddress("   "), null);
  assert.equal(parsePeerAddress(null), null);
  assert.equal(parsePeerAddress(45917), null);
  assert.equal(parsePeerAddress("10.0.0.5"), null);
});

ok("端口越界或非数字 → null（不静默截断）", () => {
  assert.equal(parsePeerAddress("10.0.0.5:0"), null);
  assert.equal(parsePeerAddress("10.0.0.5:65536"), null);
  assert.equal(parsePeerAddress("10.0.0.5:abc"), null);
  assert.equal(parsePeerAddress("10.0.0.5:-1"), null);
});

ok("裸 IPv6（没方括号）不被误解析", () => {
  assert.equal(parsePeerAddress("fd7a::1:45917"), null);
  assert.equal(parsePeerAddress("fd7a::1"), null);
});

ok("带协议前缀的 URL 被拒（用户可能贴 http://…）", () => {
  assert.equal(parsePeerAddress("http://10.0.0.5:45917"), null);
});

ok("规范化：去重 + 保序 + 丢坏项", () => {
  const out = normalizePeerList([
    "127.0.0.1:45931",
    "127.0.0.1:45931",
    " 127.0.0.1:45931 ",
    "10.0.0.9:45917",
    "bogus",
    "",
    null,
    45917,
  ]);
  assert.deepEqual(out, ["127.0.0.1:45931", "10.0.0.9:45917"]);
});

ok("规范化：非数组按空处理", () => {
  assert.deepEqual(normalizePeerList(undefined), []);
  assert.deepEqual(normalizePeerList("1.2.3.4:45917"), []);
});

console.log(fail === 0 ? `\n通过 ${pass} 项` : `\n失败 ${fail} 项（通过 ${pass}）`);
process.exit(fail === 0 ? 0 : 1);
