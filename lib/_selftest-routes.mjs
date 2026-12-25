/**
 * 路由鉴权分级 + 覆盖检查的自测。
 *
 * 为什么要有覆盖检查：对端 45917 口默认"同网段谁都能连"，每条路由的鉴权都是
 * 安全边界。漏鉴权的后果是静默的 —— 加路由的人忘了登记，测试要能抓到。
 * 这里直接扫 index.js 源码，凡是出现 `/mesh/v1/*` 字面量的路由，都必须能在
 * route-policy.js 里找到登记；反过来，路由表里登记的每个 `/mesh/v1/*` 也都得
 * 真的在 index.js 里出现过（防止留了过期条目）。双向对齐，缺一边就红。
 *
 *   node lib/_selftest-routes.mjs
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  classifyRoute,
  AUTH_PUBLIC,
  AUTH_TOKEN,
  AUTH_OPEN,
  PUBLIC_ROUTES,
  TOKEN_ROUTES,
  OPEN_ROUTES,
  ROUTE_POLICY,
} from "./route-policy.js";
import { PEER_WEB_PREFIX } from "./peer-web.js";
import { needsApproval, peerOfTask } from "./approval.js";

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

console.log("\n── classifyRoute：三级分级，未知路由 fail-closed ──");

test("health / hello 是 public（唯一免凭据的两个）", () => {
  assert.equal(classifyRoute("/mesh/v1/health"), AUTH_PUBLIC);
  assert.equal(classifyRoute("/mesh/v1/hello"), AUTH_PUBLIC);
});

test("敏感读/控制路由是 token：diagnostics / tasks / file / peers", () => {
  for (const p of ["/mesh/v1/diagnostics", "/mesh/v1/tasks", "/mesh/v1/file", "/mesh/v1/peers"]) {
    assert.equal(classifyRoute(p), AUTH_TOKEN, p);
  }
});

test("GUI 隧道前缀与 web-url 是 open（与 Agent 派发策略对齐）", () => {
  assert.equal(classifyRoute("/mesh/v1/web-url"), AUTH_OPEN);
  assert.equal(classifyRoute(PEER_WEB_PREFIX), AUTH_OPEN);
  assert.equal(classifyRoute(`${PEER_WEB_PREFIX}/abc/def`), AUTH_OPEN);
});

test("派发/传输是 open：task / ws", () => {
  assert.equal(classifyRoute("/mesh/v1/task"), AUTH_OPEN);
  assert.equal(classifyRoute("/mesh/v1/ws"), AUTH_OPEN);
});

test("未知路由一律按 token 处理（fail-closed，宁可不答不放行）", () => {
  assert.equal(classifyRoute("/mesh/v1/nonexistent"), AUTH_TOKEN);
  assert.equal(classifyRoute("/whatever"), AUTH_TOKEN);
  assert.equal(classifyRoute(""), AUTH_TOKEN);
  assert.equal(classifyRoute(undefined), AUTH_TOKEN);
  assert.equal(classifyRoute(null), AUTH_TOKEN);
});

test("三级路由表互不重叠、无重复、public 只有 health/hello + 本机状态页", () => {
  const all = [...PUBLIC_ROUTES, ...TOKEN_ROUTES, ...OPEN_ROUTES];
  assert.equal(new Set(all).size, all.length, "有重复登记");
  // ui 两条是 public 里的唯一例外：处理函数里另有回环判定（见 index.js）。
  assert.deepEqual(PUBLIC_ROUTES, [
    "/mesh/v1/health",
    "/mesh/v1/hello",
    "/mesh/v1/ui",
    "/mesh/v1/ui/data",
    "/mesh/v1/ui/send",
    "/mesh/v1/ui/ack",
    "/mesh/v1/ui/daemon",
  ]);
});


console.log("\n── 覆盖检查：index.js 每个 /mesh/v1/* 都要登记，反过来也一样 ──");

const indexSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.js"), "utf8");
// 扫出所有 /mesh/v1/<name> 字面量（含引号与模板串里的 URL）。名字只可能是小写字母+连字符。
const routeNamesInIndex = new Set([...indexSource.matchAll(/\/mesh\/v1\/([a-z/-]+)/g)].map((m) => m[1].replace(/\/+$/, "")));
const routeNamesInPolicy = new Set([...PUBLIC_ROUTES, ...TOKEN_ROUTES, ...OPEN_ROUTES].map((p) => p.replace("/mesh/v1/", "")));

test("index.js 里出现的每个路由都登记了（漏一个就是漏鉴权）", () => {
  for (const name of routeNamesInIndex) {
    assert.ok(routeNamesInPolicy.has(name), `路由 /mesh/v1/${name} 没有在 route-policy.js 登记`);
  }
});

test("路由表里登记的每个 /mesh/v1/* 都在 index.js 里出现过（防过期条目）", () => {
  for (const name of routeNamesInPolicy) {
    assert.ok(routeNamesInIndex.has(name), `路由表里有 /mesh/v1/${name}，但 index.js 里找不到`);
  }
});

test("状态页路由在 index.js 里必须带回环判定（否则等于对全网段公开任务正文）", () => {
  const at = indexSource.indexOf('path === "/mesh/v1/ui/data"');
  assert.ok(at > 0, "index.js 里没找到状态页路由");
  const gate = indexSource.indexOf("isLoopbackAddress(req.socket", at);
  assert.ok(gate > at, "状态页路由之后必须紧跟回环判定");
  assert.ok(indexSource.slice(gate, gate + 400).includes("403"), "非回环必须 403，不能静默放行");
});

test("ROUTE_POLICY 覆盖全部三类路由 + GUI 隧道前缀", () => {
  const paths = ROUTE_POLICY.map((r) => r.path);
  assert.ok(paths.includes(PEER_WEB_PREFIX), "ROUTE_POLICY 缺 GUI 隧道前缀");
  for (const p of [...PUBLIC_ROUTES, ...TOKEN_ROUTES, ...OPEN_ROUTES]) {
    assert.ok(paths.includes(p), `ROUTE_POLICY 缺 ${p}`);
  }
});

console.log("\n── 首次确认闸门（requireApproval）──");

test("enabled: true（系统默认）+ 陌生机器 → 要确认", () => {
  assert.equal(needsApproval({ enabled: true, approved: [], peer: peerOfTask({ from: "陌生机/x" }) }), true);
});

test("enabled: false → 不拦（用户显式关掉 requireApproval）", () => {
  assert.equal(needsApproval({ enabled: false, approved: [], peer: peerOfTask({ from: "陌生机/x" }) }), false);
});

test("配对码开启时不重复问（配对码是更强的信任动作）", () => {
  assert.equal(
    needsApproval({ enabled: true, approved: [], peer: peerOfTask({ from: "陌生机/x" }), pairingRequired: true }),
    false,
  );
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed === 0 ? 0 : 1);
