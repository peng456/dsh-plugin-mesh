/**
 * 修补「建出来时没写 cwd 的 mesh 会话」，让升级后的 DSH 还能打开它们。
 *
 * 背景（DSH 0.4.0-rc.2 起）：
 *   · session header 的 `cwd` 成了硬条件：api-session-controller 的
 *     `resumeObserved` 遇到 `header.cwd === undefined` 直接抛 ApiSessionNotFound
 *     → 聊天页显示「历史加载失败：session "…" not found（session/not-found）」；
 *   · 新版 Workspace 对象不再有 `.path`（目录挪到了 `environments`）——插件原来用
 *     `workspace.path` 当 `meta.cwd`，于是拿到 undefined → 新建的 mesh 会话
 *     header 里根本没有 cwd，并被存到 `<sessionsRoot>/_no-cwd/<id>/` 下。
 *
 * 这里做一次幂等的启动修复（只碰 `_no-cwd` 下、id 以 `mesh-` 开头、header 确实
 * 缺 cwd 的会话）：
 *   1. 读 header（第一行），补上 cwd = mesh 收到任务的统一工作区目录；
 *   2. 把整个会话目录从 `_no-cwd/` 挪到 DSH 按 cwd 推导出的项目目录
 *      （`projectKey(cwd)`，算法照抄 DSH 的 dsh-session-persistence-jsonl/format.ts）；
 *   3. 改前先备份原文件到 `<sessionsRoot>/../backups/mesh-cwd-repair/<id>/`。
 *      备份不能放进 sessionsRoot：DSH 会把 sessions/ 下除 `.dsh-mkdir-*` 外的每个子目录
 *      都当项目目录扫描，留在那里的备份会让同一 session id 出现在两个项目里，
 *      sessionPersistence.list() 抛 duplicate JSONL session id，整个 workspaceRegistry
 *      起不来（workspaceController / agents 等依赖它的服务全部不可用）。
 * 每次只处理最多 `limit` 个；失败只记 errors，不抛（不能在启动时把主流程搞挂）。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, isAbsolute, resolve } from "node:path";
import { zstdCompressSync, zstdDecompressSync, constants as zlibConstants } from "node:zlib";

const LOG_NAME_RE = /^session\.v(\d+)\.jsonl(\.zstd)?$/;

/** DSH `projectKey(cwd)` 的镜像（dsh-session-persistence-jsonl/src/format.ts）。 */
export function projectKey(cwd) {
  if (typeof cwd !== "string" || cwd.length === 0) throw new Error("cannot encode an empty project path");
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/, "") || "root";
  return `--${slug.slice(0, 251)}--`;
}

function findLogFile(dir) {
  let best = null;
  for (const name of readdirSync(dir)) {
    const m = LOG_NAME_RE.exec(name);
    if (!m) continue;
    const version = Number(m[1]);
    if (best === null || version > best.version) best = { name, version };
  }
  return best;
}

function readHeader(file) {
  const isZstd = file.endsWith(".zstd");
  const buf = readFileSync(file);
  const text = (isZstd ? zstdDecompressSync(buf) : buf).toString("utf8");
  const nl = text.indexOf("\n");
  const first = nl === -1 ? text : text.slice(0, nl);
  return { header: JSON.parse(first), text, nl, isZstd };
}

function writeRepaired(file, text, isZstd) {
  const out = isZstd
    ? zstdCompressSync(Buffer.from(text, "utf8"), {
        params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
      })
    : Buffer.from(text, "utf8");
  const tmp = file + ".mesh-cwd-tmp";
  writeFileSync(tmp, out, { mode: 0o600 });
  renameSync(tmp, file);
  return out.length;
}

/**
 * 扫描并修复 `_no-cwd` 下缺 cwd 的 mesh 会话。
 * @param {{sessionsRoot?: string, cwd?: string, dryRun?: boolean, limit?: number, log?: (m: string) => void}} opts
 * @returns {{scanned: number, fixed: number, skipped: number, errors: string[], moved: string[]}}
 */
export function repairMeshSessionCwds(opts = {}) {
  const { sessionsRoot, cwd, dryRun = false, limit = 200, log = () => {} } = opts;
  const result = { scanned: 0, fixed: 0, skipped: 0, errors: [], moved: [] };
  if (!sessionsRoot || !cwd || !isAbsolute(cwd)) return result;
  const noCwdRoot = join(sessionsRoot, "_no-cwd");
  if (!existsSync(noCwdRoot)) return result;
  let entries;
  try {
    entries = readdirSync(noCwdRoot, { withFileTypes: true });
  } catch (err) {
    result.errors.push(`读 ${noCwdRoot} 失败：${err?.message ?? err}`);
    return result;
  }
  const targetRoot = join(sessionsRoot, projectKey(cwd));
  const backupRoot = resolve(sessionsRoot, "..", "backups", "mesh-cwd-repair");
  for (const entry of entries) {
    if (result.fixed >= limit) break;
    if (!entry.isDirectory() || !entry.name.startsWith("mesh-")) continue;
    result.scanned += 1;
    const fromDir = join(noCwdRoot, entry.name);
    const toDir = join(targetRoot, entry.name);
    try {
      if (existsSync(toDir)) {
        result.skipped += 1;
        continue;
      }
      const found = findLogFile(fromDir);
      if (!found) {
        result.skipped += 1;
        continue;
      }
      const file = join(fromDir, found.name);
      const { header, text, nl } = readHeader(file);
      if (header.id !== entry.name || header.cwd !== undefined || nl === -1) {
        result.skipped += 1;
        continue;
      }
      const next = `${JSON.stringify({ ...header, cwd })}${text.slice(nl)}`;
      if (dryRun) {
        result.fixed += 1;
        result.moved.push(entry.name);
        log(`[dry-run] 会修 ${entry.name} → ${toDir}`);
        continue;
      }
      // 1) 备份原文件（不覆盖上一份备份）
      const backupDir = join(backupRoot, entry.name);
      mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      const backupFile = join(backupDir, found.name);
      if (!existsSync(backupFile)) copyFileSync(file, backupFile);
      // 2) 原地写回补了 cwd 的 header
      const bytes = writeRepaired(file, next, found.name.endsWith(".zstd"));
      // 3) 把整个会话目录挪进按 cwd 推导出的项目目录
      mkdirSync(dirname(toDir), { recursive: true });
      renameSync(fromDir, toDir);
      // 4) 回读验证：header.cwd 已写入，文件大小 > 0
      const back = readHeader(join(toDir, found.name));
      if (back.header.cwd !== cwd || statSync(join(toDir, found.name)).size !== bytes) {
        throw new Error("写后校验失败（header 或大小不符）");
      }
      result.fixed += 1;
      result.moved.push(entry.name);
      log(`已修 mesh 会话 ${entry.name}：补 cwd=${cwd}，挪到 ${toDir}`);
    } catch (err) {
      result.errors.push(`${entry.name}: ${err?.message ?? err}`);
    }
  }
  return result;
}

export default repairMeshSessionCwds;
