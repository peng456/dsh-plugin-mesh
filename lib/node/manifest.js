/**
 * 节点 manifest —— 客户端靠它找到本机节点（方案 PDF 的"谁绑到端口谁是节点"的
 * 可发现性）。
 *
 * 为什么不用固定 socket 路径、也不塞进组播名片：
 *   · 固定路径把"一机一节点"退化成"一 profile 一节点"（两个 profile 两个 meshRoot）；
 *   · 组播名片对同机回环不可靠；
 *   · manifest 让节点在 bind 成功后把「socket 路径 + instanceId + 端口」落盘，
 *     客户端读它即可确定性连上；manifest 的 `at` 由节点定期刷新，客户端据此判断
 *     节点是否还活着（stale = 节点已死，不是"不存在"）。
 *
 * 这是纯模块（路径/读写的入参都是参数），便于单测。真正的"节点写 + 定期刷新 +
 * 客户端读 + 路由翻转"在接线层做，见实施进度 P1 最后一块。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFile } from "../state.js";

/** manifest 文件路径：<meshRoot>/node.json（与 state.json 同目录）。 */
export function manifestPath(meshRoot) {
  return join(meshRoot, "node.json");
}

/**
 * 机器级 manifest 的候选路径（按优先级）。
 *
 * 为什么是**机器级**而不是按 profile：一机一节点 —— 同一台机器上的其它 profile
 * 是节点下的 agent/客户端，必须能找到**同一个**节点的 socket。若 manifest 挂在
 * `<profile>/mesh/` 下，第二个 profile 压根看不见第一个节点的清单。
 *
 * 顺序：
 *   1. <MESH_HOME>/node.json         —— 共享底座主路径（默认 ~/.mesh/node.json）
 *   2. <DSH_HOME>/mesh/node.json     —— 兼容 DSH 机器级路径
 *   3. <DSH_HOME>/mesh-node.json     —— 兼容早期约定
 *   4. <profileDir>/mesh/node.json   —— 兼容旧版本（按 profile 写的那份）
 *
 * @param {{meshHome?: string, dshHome?: string, profileDir?: string}} input
 * @returns {string[]}
 */
export function nodeManifestCandidates({ meshHome = "", dshHome = "", profileDir = "" } = {}) {
  const out = [];
  const push = (p) => {
    if (p && !out.includes(p)) out.push(p);
  };
  if (meshHome) push(join(meshHome, "node.json"));
  if (dshHome) {
    push(join(dshHome, "mesh", "node.json"));
    push(join(dshHome, "mesh-node.json"));
  }
  if (profileDir) push(join(profileDir, "mesh", "node.json"));
  return out;
}

/**
 * 校验/清洗 manifest 内容 —— 它是本地进程写的，但仍按"不可信输入"处理：
 * 坏字段、超长、陈旧（`at` 超过 staleMs）一律判 null（节点没了），不猜。
 *
 * @param {unknown} raw
 * @param {number} now 毫秒时间戳
 * @param {number} staleMs 超过多久没刷新算"节点已死"
 */
export function sanitizeNodeManifest(raw, now = Date.now(), staleMs = 30_000) {
  if (!raw || typeof raw !== "object") return null;
  const instanceId = String(raw.instanceId ?? "").trim();
  const socketPath = String(raw.socketPath ?? "").trim();
  const port = Number(raw.port);
  const at = Date.parse(raw.at ?? "");
  if (!instanceId || !socketPath) return null;
  if (!Number.isFinite(port) || port < 1 || port > 65535) return null;
  if (!Number.isFinite(at) || now - at > staleMs) return null;
  return {
    nodeId: String(raw.nodeId ?? instanceId).trim().slice(0, 200),
    instanceId: instanceId.slice(0, 200),
    socketPath: socketPath.slice(0, 1000),
    port: Math.floor(port),
    at: new Date(at).toISOString(),
  };
}

/**
 * 写 manifest（原子写，与 state.json 同一套 tmp+rename）。节点 bind 成功后调用，
 * 之后按 announce 节奏刷新 `at`，让客户端能判断节点还活着。
 *
 * @returns {string} 写入的路径
 */
export function writeNodeManifest({ meshRoot, instanceId, socketPath, port, now = Date.now() }) {
  const path = manifestPath(meshRoot);
  writeJsonFile(path, {
    v: 1,
    // nodeId 是**机器级**身份（本节点唯一）；instanceId 保留同值，兼容旧读取方。
    nodeId: instanceId,
    instanceId,
    socketPath,
    port,
    pid: process.pid,
    at: new Date(now).toISOString(),
  });
  return path;
}

/**
 * 读 manifest。缺文件 / 坏 JSON / 字段非法 / 陈旧 → 一律 null（节点不可用）。
 * "读不到"和"节点不存在/已死"在这里是同一件事：没有可用的节点。
 */
export function readNodeManifest({ meshRoot, now = Date.now(), staleMs = 30_000 }) {
  try {
    const raw = JSON.parse(readFileSync(manifestPath(meshRoot), "utf8"));
    return sanitizeNodeManifest(raw, now, staleMs);
  } catch {
    return null;
  }
}

/**
 * 按候选路径依次读：返回**第一个可用的**清单（缺失/坏/陈旧则跳过下一个）。
 * 全部不可用 → null（节点不可用，调用方必须如实报错）。
 */
export function readNodeManifestFrom({ meshHome = "", dshHome = "", profileDir = "", meshRoot = "", now = Date.now(), staleMs = 30_000 } = {}) {
  const files = nodeManifestCandidates({ meshHome, dshHome, profileDir });
  if (meshRoot) {
    const p = manifestPath(meshRoot);
    if (!files.includes(p)) files.push(p);
  }
  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      const m = sanitizeNodeManifest(raw, now, staleMs);
      if (m) return m;
    } catch {
      /* 不存在/坏了：试下一个候选 */
    }
  }
  return null;
}
