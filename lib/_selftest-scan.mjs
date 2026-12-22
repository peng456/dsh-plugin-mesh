/**
 * 扫描地址生成：手动网段与自动网段不能互相挤占。
 * 之前自动按 netmask 展开成 1022 个（/22），limit 1024，手动指定的 /24 只剩 2 个地址。
 */
import { strict as assert } from "node:assert";
import { candidateAddresses, parseScanRanges } from "./scan.js";

let passed = 0, failed = 0;
const check = (name, fn) => {
  try { fn(); passed += 1; console.log("  ✓ " + name); }
  catch (err) { failed += 1; console.log("  ✗ " + name + "\n      " + String(err?.message ?? err)); }
};

check("手动网段（includeLocal=false）：只返回该网段", () => {
  const a = candidateAddresses(["192.168.100.0/24"], 1024, { includeLocal: false });
  assert.equal(a.length, 256);
  assert.equal(a[0], "192.168.100.0");
  assert.equal(a[a.length - 1], "192.168.100.255");
  assert.ok(a.every((ip) => ip.startsWith("192.168.100.")), "混入了本机网段地址");
});

check("自动网段：按真实掩码展开（/22 类网段 > 254 个地址）", () => {
  const a = candidateAddresses([], 1024);
  assert.ok(a.length >= 254, "地址太少：" + a.length);
  assert.equal(new Set(a).size, a.length, "地址有重复");
});

check("自动 + 额外网段：本机网段不会被额外网段挤掉，且受 limit 约束", () => {
  const a = candidateAddresses(["10.9.8.0/24"], 2048);
  assert.ok(a.length <= 2048, "超过 limit");
  assert.ok(a.includes("10.9.8.1"), "额外网段没有进来");
  assert.ok(a.length > 254, "本机网段没进来");
});

check("limit 生效", () => {
  const a = candidateAddresses(["10.9.8.0/24"], 100, { includeLocal: false });
  assert.equal(a.length, 100);
});

check("parseScanRanges：多网段分隔（中英文逗号/空格）去重与非法过滤", () => {
  const r = parseScanRanges("192.168.1.0/24，10.0.0.0/24  192.168.1.0/24 bad-cidr 10.0.0.0/8 999.1.1.1/24");
  assert.deepEqual(r.valid, ["192.168.1.0/24", "10.0.0.0/24"]);
  assert.deepEqual(r.invalid, ["bad-cidr", "10.0.0.0/8", "999.1.1.1/24"]);
});

check("parseScanRanges：裸 IPv4 默认按 /24 归一，且上限 8 个网段", () => {
  const bare = parseScanRanges("172.16.5.1");
  assert.deepEqual(bare.valid, ["172.16.5.1/24"]);
  assert.deepEqual(bare.invalid, []);
  const many = parseScanRanges(Array.from({ length: 12 }, (_, i) => `10.1.${i}.0/24`));
  assert.equal(many.valid.length, 8);
});

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
