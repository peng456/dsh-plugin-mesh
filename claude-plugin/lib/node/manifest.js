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
