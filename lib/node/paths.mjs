/**
 * Mesh 共享底座路径单一真相源（默认 `~/.mesh`）。
 *
 * 架构约定：
 *   · 共享底座归 `~/.mesh/`（整机唯一）：node.json、daemon-node.sock、state.json、
 *     agent-aliases.json、daemon-scan-ranges.json、manual-peers.json、*-stable-id、
 *     mcp-daemon-*.sock、agent-apps.json、acp-bridges.json、bridge-state.json、
 *     以及共享运行时副本 `~/.mesh/runtime/`；
 *   · 各宿主自己的 UI / 插件 / 配置留在各自原生目录（~/.dsh、~/.gemini、~/.cursor、
 *     ~/.config/opencode、~/.claude、~/.codex、~/.workbuddy）；
 *   · 迁移仅针对旧版 DSH 状态目录（~/.dsh/profiles/<profile>/mesh、~/.dsh/mesh），
 *     幂等复制、不覆盖目标、不删除源，且绝不在无 DSH 的机器上创建 ~/.dsh。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const STATIC_MIGRATE_FILES = [
  "state.json",
  "agent-aliases.json",
  "daemon-scan-ranges.json",
  "daemon-manual-peers.json",
  "manual-peers.json",
  "agent-apps.json",
  "acp-bridges.json",
  "app-server-bridges.json",
  "exec-bridges.json",
  "bridge-state.json",
];
const STABLE_ID_RE = /^[a-zA-Z0-9._-]+-stable-id$/;

export function defaultMeshHome(homeDir = homedir()) {
  return join(homeDir || ".", ".mesh");
}

function readCliArg(argv, name) {
  if (!Array.isArray(argv)) return "";
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? String(argv[i + 1]).trim() : "";
}

/**
 * 统一解析 Mesh 与 DSH 路径。
 *
 * 优先级（保证传入 --dsh-home 或 DSH_HOME 的单测/沙箱绝不泄漏到宿主机 ~/.mesh）：
 *   1. 显式 --mesh-home / meshHomeArg  → mode = "mesh-home"
 *   2. 显式 --dsh-home  / dshHomeArg   → mode = "dsh-sandbox"（隔离在 dshHome/profiles/<profile>/mesh）
 *   3. env.MESH_HOME                   → mode = "mesh-home"
 *   4. env.DSH_HOME                    → mode = "dsh-env"（隔离在 dshHome/profiles/<profile>/mesh）
 *   5. 默认                            → mode = "default"（~/.mesh，仅从已存在的 ~/.dsh 迁移/镜像）
 */
export function resolveMeshPaths({
  argv = [],
  env = process.env,
  homeDir = homedir(),
  profile = "",
  meshHomeArg = "",
  dshHomeArg = "",
} = {}) {
  const prof = String(profile || readCliArg(argv, "profile") || env.MESH_PROFILE || "desktop").trim() || "desktop";
  const explicitMeshHome = String(meshHomeArg || readCliArg(argv, "mesh-home") || "").trim();
  const explicitDshHome = String(dshHomeArg || readCliArg(argv, "dsh-home") || "").trim();
  const envMeshHome = String(env.MESH_HOME ?? "").trim();
  const envDshHome = String(env.DSH_HOME ?? "").trim();

  let mode = "default";
  let meshHome = "";
  let meshRoot = "";
  let dshHome = "";
  let mirrorToDsh = false;

  if (explicitMeshHome) {
    mode = "mesh-home";
    meshHome = resolve(explicitMeshHome);
    meshRoot = meshHome;
    dshHome = explicitDshHome ? resolve(explicitDshHome) : (envDshHome ? resolve(envDshHome) : join(homeDir, ".dsh"));
    mirrorToDsh = resolve(meshHome) === resolve(defaultMeshHome(homeDir));
  } else if (explicitDshHome) {
    mode = "dsh-sandbox";
    dshHome = resolve(explicitDshHome);
    meshRoot = join(dshHome, "profiles", prof, "mesh");
    meshHome = "";
  } else if (envMeshHome) {
    mode = "mesh-home";
    meshHome = resolve(envMeshHome);
    meshRoot = meshHome;
    dshHome = envDshHome ? resolve(envDshHome) : join(homeDir, ".dsh");
    mirrorToDsh = resolve(meshHome) === resolve(defaultMeshHome(homeDir));
  } else if (envDshHome) {
    mode = "dsh-env";
    dshHome = resolve(envDshHome);
    meshRoot = join(dshHome, "profiles", prof, "mesh");
    meshHome = "";
  } else {
    mode = "default";
    meshHome = defaultMeshHome(homeDir);
    meshRoot = meshHome;
    dshHome = join(homeDir, ".dsh");
    mirrorToDsh = true;
  }

  const profileDir = join(dshHome, "profiles", prof);
  const defaultSocket = join(meshRoot, "daemon-node.sock");
  const runtimeDir = join(meshHome || meshRoot, "runtime");
  const legacyDirs = mode === "default" ? [join(dshHome, "profiles", prof, "mesh"), join(dshHome, "mesh")] : [];
  const manifestReadOpts = { meshHome, dshHome, profileDir };

  return {
    mode,
    profile: prof,
    meshHome,
    meshRoot,
    dshHome,
    profileDir,
    defaultSocket,
    runtimeDir,
    legacyDirs,
    mirrorToDsh,
    manifestReadOpts,
  };
}

/**
 * 仅从旧版 DSH 目录无损迁移状态文件与 *-stable-id 到 ~/.mesh。
 * - 不覆盖目标已存在文件（幂等）；
 * - 不删除源文件（可随时回滚）；
 * - 源目录不存在时静默跳过，绝不创建 ~/.dsh。
 */
export function migrateLegacyMeshFiles(meshRoot, legacyDirs = [], { log = () => {} } = {}) {
  if (!meshRoot || !Array.isArray(legacyDirs) || !legacyDirs.length) return [];
  const destRoot = resolve(meshRoot);
  const copied = [];
  let ensured = false;
  const ensureDir = () => {
    if (ensured) return;
    mkdirSync(destRoot, { recursive: true });
    ensured = true;
  };
  const copyOnce = (src, name) => {
    const dst = join(destRoot, name);
    if (existsSync(dst) || !existsSync(src)) return;
    try {
      ensureDir();
      writeFileSync(dst, readFileSync(src), { mode: 0o600 });
      copied.push(name);
    } catch {
      /* 单文件迁移失败不阻塞启动 */
    }
  };

  for (const dir of legacyDirs) {
    if (!dir || resolve(dir) === destRoot || !existsSync(dir)) continue;
    for (const name of STATIC_MIGRATE_FILES) {
      copyOnce(join(dir, name), name);
    }
    try {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile() || !STABLE_ID_RE.test(ent.name)) continue;
        copyOnce(join(dir, ent.name), ent.name);
      }
    } catch {
      /* 忽略不可读目录 */
    }
  }

  if (copied.length) {
    log(`已从旧 DSH 目录迁移到 ${destRoot}：${copied.join("、")}`);
  }
  return copied;
}
