/**
 * 自测：补 cwd 修 mesh 会话（lib/node/repair-session-cwd.mjs）。
 *
 *   node lib/_selftest-session-cwd-repair.mjs
 */
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { projectKey, repairMeshSessionCwds } from "./node/repair-session-cwd.mjs";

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

const CWD = "/Users/someone/.dsh/profiles/desktop/mesh/mesh-receive-task";
const base = mkdtempSync(join(tmpdir(), "mesh-cwd-repair-"));
const root = join(base, "sessions");
mkdirSync(root, { recursive: true });
const noCwd = join(root, "_no-cwd");
function makeSession(id, header, extra = "") {
  const dir = join(noCwd, id);
  mkdirSync(dir, { recursive: true });
  const line = `${JSON.stringify(header)}\n${JSON.stringify({ type: "turn/start", seq: 1, data: { turn: 1 } })}\n${extra}`;
  const file = join(dir, "session.v4.jsonl.zstd");
  writeFileSync(file, zstdCompressSync(Buffer.from(line, "utf8")));
  return { dir, file, line };
}

const bad = makeSession("mesh-aaaa", { type: "session", version: 4, id: "mesh-aaaa", createdAt: 1, isSeeded: false, agentPreset: "standard" });
makeSession("mesh-has-cwd", { type: "session", version: 4, id: "mesh-has-cwd", cwd: "/x", createdAt: 1, isSeeded: false });
makeSession("session-not-mesh", { type: "session", version: 4, id: "session-not-mesh", createdAt: 1, isSeeded: false });
// 目标目录已存在 → 跳过、不覆盖
mkdirSync(join(root, projectKey(CWD), "mesh-collide"), { recursive: true });
makeSession("mesh-collide", { type: "session", version: 4, id: "mesh-collide", createdAt: 1, isSeeded: false });

test("projectKey 与 DSH 的目录名一致", () => {
  assert.equal(projectKey(CWD), "--Users-someone-.dsh-profiles-desktop-mesh-mesh-receive-task--");
  assert.equal(projectKey("/Users/zhanglipeng/.dsh/profiles/desktop/mesh/mesh-receive-task"), "--Users-zhanglipeng-.dsh-profiles-desktop-mesh-mesh-receive-task--");
});

test("dry-run 只报数量，不动文件", () => {
  const r = repairMeshSessionCwds({ sessionsRoot: root, cwd: CWD, dryRun: true });
  assert.equal(r.fixed, 1, JSON.stringify(r));
  assert.ok(existsSync(bad.dir), "dry-run 不应移动目录");
});

test("补 cwd + 挪进项目目录 + 备份原文件 + 正文原样保留", () => {
  const r = repairMeshSessionCwds({ sessionsRoot: root, cwd: CWD });
  assert.equal(r.fixed, 1, JSON.stringify(r));
  const toDir = join(root, projectKey(CWD), "mesh-aaaa");
  assert.ok(existsSync(toDir), "应挪到项目目录");
  assert.ok(!existsSync(bad.dir), "原 _no-cwd 目录应被移走");
  const text = zstdDecompressSync(readFileSync(join(toDir, "session.v4.jsonl.zstd"))).toString("utf8");
  const lines = text.split("\n");
  const header = JSON.parse(lines[0]);
  assert.equal(header.cwd, CWD);
  assert.equal(header.id, "mesh-aaaa");
  assert.ok(text.includes("turn/start"), "后续行应保留");
  assert.ok(text.endsWith("\n"));
  const backup = join(base, "backups", "mesh-cwd-repair", "mesh-aaaa", "session.v4.jsonl.zstd");
  assert.ok(existsSync(backup), "应有备份");
  assert.ok(!existsSync(join(root, ".mesh-cwd-repair-backup")), "备份不能放在 sessionsRoot 下（DSH 会把那里当项目目录）");
  const bHeader = JSON.parse(zstdDecompressSync(readFileSync(backup)).toString("utf8").split("\n")[0]);
  assert.equal(bHeader.cwd, undefined, "备份是原始（无 cwd）版本");
  // 有 cwd 的 / 非 mesh 的 / 目标已存在的都没动
  assert.ok(existsSync(join(noCwd, "mesh-has-cwd")));
  assert.ok(existsSync(join(noCwd, "session-not-mesh")));
  assert.ok(existsSync(join(noCwd, "mesh-collide")));
});

test("幂等：再跑一次不会重复修（_no-cwd 里剩下的都不该动）", () => {
  const r = repairMeshSessionCwds({ sessionsRoot: root, cwd: CWD });
  assert.equal(r.fixed, 0, JSON.stringify(r));
  assert.equal(readdirSync(noCwd).sort().join(","), "mesh-collide,mesh-has-cwd,session-not-mesh");
});

test("参数不全 / 目录不存在时安全返回空结果", () => {
  assert.equal(repairMeshSessionCwds({}).fixed, 0);
  assert.equal(repairMeshSessionCwds({ sessionsRoot: "/nonexistent-mesh-root-xyz", cwd: CWD }).fixed, 0);
});

rmSync(base, { recursive: true, force: true });
console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
