/**
 * paths.mjs 与 ~/.mesh 共享底座自测：
 *   1) resolveMeshPaths 优先级（默认 ~/.mesh、--mesh-home、MESH_HOME、--dsh-home 沙箱、DSH_HOME 沙箱）；
 *   2) migrateLegacyMeshFiles 幂等、不覆盖目标、不删除源、迁 *-stable-id、无 DSH 目录时不造脏目录；
 *   3) nodeManifestCandidates & readNodeManifestFrom（meshHome 优先于 DSH 路径，沙箱完全隔离）；
 *   4) 实起 daemon-node --mesh-home <tmp>：绑定 <tmp>/daemon-node.sock、写 <tmp>/node.json、不创建 .dsh。
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrateLegacyMeshFiles, resolveMeshPaths } from "./node/paths.mjs";
import { ensureDaemon, readDaemonHealth, stopDaemon } from "./node/ensure-daemon.mjs";
import { nodeManifestCandidates, readNodeManifestFrom, writeNodeManifest } from "./node/manifest.js";

const daemonBin = fileURLToPath(new URL("./node/daemon-node.mjs", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("  ✓ " + name);
  } catch (err) {
    failed += 1;
    console.log("  ✗ " + name);
    console.log("      " + String(err?.message ?? err));
  }
}

function freePort() {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

const tmpRoot = mkdtempSync(join(tmpdir(), "mesh-paths-"));
let child = null;

try {
  await check("resolveMeshPaths 优先级：默认 ~/.mesh、--mesh-home、--dsh-home 沙箱隔离", () => {
    const fakeHome = join(tmpRoot, "fake-home");
    const def = resolveMeshPaths({ argv: [], env: {}, homeDir: fakeHome });
    assert.equal(def.mode, "default");
    assert.equal(def.meshHome, join(fakeHome, ".mesh"));
    assert.equal(def.meshRoot, join(fakeHome, ".mesh"));
    assert.equal(def.defaultSocket, join(fakeHome, ".mesh", "daemon-node.sock"));
    assert.equal(def.runtimeDir, join(fakeHome, ".mesh", "runtime"));
    assert.equal(def.mirrorToDsh, true);
    assert.deepEqual(def.legacyDirs, [
      join(fakeHome, ".dsh", "profiles", "desktop", "mesh"),
      join(fakeHome, ".dsh", "mesh"),
    ]);

    const sb = resolveMeshPaths({ argv: ["--dsh-home", join(tmpRoot, "sb-dsh")], env: { MESH_HOME: join(tmpRoot, "env-mesh") }, homeDir: fakeHome });
    assert.equal(sb.mode, "dsh-sandbox");
    assert.equal(sb.meshHome, "");
    assert.equal(sb.meshRoot, join(tmpRoot, "sb-dsh", "profiles", "desktop", "mesh"));
    assert.deepEqual(sb.legacyDirs, []);
    assert.equal(sb.mirrorToDsh, false);

    const envDsh = resolveMeshPaths({ argv: [], env: { DSH_HOME: join(tmpRoot, "env-dsh") }, homeDir: fakeHome });
    assert.equal(envDsh.mode, "dsh-env");
    assert.equal(envDsh.meshHome, "");
    assert.deepEqual(envDsh.legacyDirs, []);

    const explicitMesh = resolveMeshPaths({ argv: ["--mesh-home", join(tmpRoot, "m1"), "--dsh-home", join(tmpRoot, "d1")], env: {}, homeDir: fakeHome });
    assert.equal(explicitMesh.mode, "mesh-home");
    assert.equal(explicitMesh.meshHome, join(tmpRoot, "m1"));
    assert.equal(explicitMesh.dshHome, join(tmpRoot, "d1"));
    assert.equal(explicitMesh.mirrorToDsh, false);

    const explicitDefaultMesh = resolveMeshPaths({ argv: ["--mesh-home", join(fakeHome, ".mesh")], env: {}, homeDir: fakeHome });
    assert.equal(explicitDefaultMesh.mode, "mesh-home");
    assert.equal(explicitDefaultMesh.mirrorToDsh, true, "显式指向真实 ~/.mesh 时仍需镜像 node.json 给旧 DSH 客户端");
  });

  await check("migrateLegacyMeshFiles：无 DSH 目录不创建目标；幂等复制且不覆盖不删除", () => {
    const destEmpty = join(tmpRoot, "mesh-empty");
    const none = migrateLegacyMeshFiles(destEmpty, [join(tmpRoot, "nope")]);
    assert.deepEqual(none, []);
    assert.equal(existsSync(destEmpty), false, "无源目录时不应创建空目标");

    const legProfile = join(tmpRoot, "dsh-leg", "profiles", "desktop", "mesh");
    const legRoot = join(tmpRoot, "dsh-leg", "mesh");
    mkdirSync(legProfile, { recursive: true });
    mkdirSync(legRoot, { recursive: true });
    writeFileSync(join(legProfile, "state.json"), '{"secret":"from-profile"}');
    writeFileSync(join(legRoot, "state.json"), '{"secret":"from-root"}');
    writeFileSync(join(legProfile, "agent-aliases.json"), '{"cc:a":{"label":"CC"}}');
    writeFileSync(join(legProfile, "daemon-manual-peers.json"), '["192.168.1.9:45917"]');
    writeFileSync(join(legProfile, "app-server-bridges.json"), '{"bridges":[]}');
    writeFileSync(join(legProfile, "exec-bridges.json"), '{"bridges":[]}');
    writeFileSync(join(legProfile, "claude-code-cli-stable-id"), "sid-12345678");

    const dest = join(tmpRoot, "mesh-migrated");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "manual-peers.json"), '["1.2.3.4:45917"]');
    const copied = migrateLegacyMeshFiles(dest, [legProfile, legRoot]);
    assert.ok(copied.includes("state.json"));
    assert.ok(copied.includes("agent-aliases.json"));
    assert.ok(copied.includes("daemon-manual-peers.json"));
    assert.ok(copied.includes("app-server-bridges.json"));
    assert.ok(copied.includes("exec-bridges.json"));
    assert.ok(copied.includes("claude-code-cli-stable-id"));
    assert.equal(readFileSync(join(dest, "state.json"), "utf8"), '{"secret":"from-profile"}', "优先首个 legacyDir");
    assert.equal(readFileSync(join(dest, "manual-peers.json"), "utf8"), '["1.2.3.4:45917"]', "不得覆盖目标已有文件");
    assert.equal(existsSync(join(legProfile, "state.json")), true, "不得删除源文件");

    const copiedAgain = migrateLegacyMeshFiles(dest, [legProfile, legRoot]);
    assert.deepEqual(copiedAgain, [], "第二次运行应完全幂等");
  });

  await check("nodeManifestCandidates 与 readNodeManifestFrom：meshHome 优先于 DSH 路径", () => {
    const mHome = join(tmpRoot, "man-mesh");
    const dHome = join(tmpRoot, "man-dsh");
    const pDir = join(dHome, "profiles", "desktop");
    mkdirSync(mHome, { recursive: true });
    mkdirSync(join(dHome, "mesh"), { recursive: true });
    mkdirSync(join(pDir, "mesh"), { recursive: true });

    const list = nodeManifestCandidates({ meshHome: mHome, dshHome: dHome, profileDir: pDir });
    assert.equal(list[0], join(mHome, "node.json"));
    assert.equal(list[1], join(dHome, "mesh", "node.json"));

    writeNodeManifest({ meshRoot: join(dHome, "mesh"), instanceId: "dsh-id", socketPath: "/tmp/dsh.sock", port: 45917 });
    writeNodeManifest({ meshRoot: mHome, instanceId: "mesh-id", socketPath: "/tmp/mesh.sock", port: 45918 });
    const hit = readNodeManifestFrom({ meshHome: mHome, dshHome: dHome, profileDir: pDir });
    assert.equal(hit?.socketPath, "/tmp/mesh.sock");

    const dshOnly = readNodeManifestFrom({ meshHome: "", dshHome: dHome, profileDir: pDir });
    assert.equal(dshOnly?.socketPath, "/tmp/dsh.sock");
  });

  await check("实起 daemon-node --mesh-home <tmp>：绑定 daemon-node.sock、写 node.json 且不创建 .dsh", async () => {
    const fakeHome = join(tmpRoot, "clean-user");
    const meshHome = join(fakeHome, ".mesh");
    const port = await freePort();
    child = spawn(process.execPath, [daemonBin, "--mesh-home", meshHome, "--port", String(port), "--no-capabilities", "--no-tsnet"], {
      env: { ...process.env, HOME: fakeHome, DSH_HOME: "" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    let health = null;
    for (let i = 0; i < 60; i += 1) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/mesh/v1/health?v=2`);
        if (r.ok) { health = await r.json(); break; }
      } catch {}
      await sleep(100);
    }
    assert.ok(health?.ok, `daemon 启动失败：${stderr.slice(-400)}`);
    assert.equal(existsSync(join(meshHome, "daemon-node.sock")), true);
    assert.equal(existsSync(join(meshHome, "node.json")), true);
    const man = JSON.parse(readFileSync(join(meshHome, "node.json"), "utf8"));
    assert.equal(man.socketPath, join(meshHome, "daemon-node.sock"));
    assert.equal(existsSync(join(fakeHome, ".dsh")), false, "无 DSH 环境不应创建 ~/.dsh");
  });

  await check("ensureDaemon 切换 socket 路径时先平滑停掉占端口的旧 daemon，不撞 EADDRINUSE", async () => {
    const dirOld = join(tmpRoot, "takeover-old");
    const dirNew = join(tmpRoot, "takeover-new");
    const sockOld = join(dirOld, "daemon-node.sock");
    const sockNew = join(dirNew, "daemon-node.sock");
    const port = await freePort();
    try {
      const r1 = await ensureDaemon({ socketPath: sockOld, meshHome: dirOld, port, announce: false, scan: false, timeoutMs: 8000 });
      assert.equal(r1.ok, true, JSON.stringify(r1));
      const h1 = await readDaemonHealth(port);
      assert.ok(h1?.pid, "旧 daemon 应已就绪");

      // 默认 takeoverPort=false：不得杀掉端口上已运行的其他 daemon
      const rSkip = await ensureDaemon({ socketPath: sockNew, meshHome: dirNew, port, announce: false, scan: false, timeoutMs: 8000 });
      assert.equal(rSkip.ok, false, "默认应拒绝抢占已有 daemon 的端口");
      assert.equal(rSkip.spawned, false);
      const hStill = await readDaemonHealth(port);
      assert.equal(Number(hStill?.pid), Number(h1.pid), "默认 takeoverPort=false 不得杀掉旧 PID");

      // 显式 takeoverPort=true：平滑停掉旧 PID 并切到新路径
      const r2 = await ensureDaemon({ socketPath: sockNew, meshHome: dirNew, port, announce: false, scan: false, takeoverPort: true, timeoutMs: 8000 });
      assert.equal(r2.ok, true, JSON.stringify(r2));
      assert.equal(r2.spawned, true, "新路径应重新拉起 daemon");
      const h2 = await readDaemonHealth(port);
      assert.ok(h2?.pid, "新 daemon 应已就绪");
      assert.notEqual(Number(h2.pid), Number(h1.pid), "应已替换旧进程 PID");
      const manNew = JSON.parse(readFileSync(join(dirNew, "node.json"), "utf8"));
      assert.equal(manNew.socketPath, sockNew);
    } finally {
      await stopDaemon({ socketPath: sockNew, port });
      await stopDaemon({ socketPath: sockOld, port });
    }
  });
} finally {
  try { child?.kill(); } catch {}
  rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\n${failed ? "有失败" : "全部通过"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
