/**
 * 本地 UDS 通道的纯逻辑：socket 路径 + 帧编解码。
 *
 * 节点与本地客户端之间走 Unix domain socket（Windows 上用命名管道，路径函数
 * 同样适用）。这里只放**纯**的部分，真正 `net`/`listen`/`connect` 的集成留在
 * 后续批次：
 *
 *   · udsPath —— 由 nodeId 推导出确定、且**消毒过**的 socket 路径。nodeId 是
 *     持久 UUID（沿用现有 instanceId），本不该有危险字符；但路径要落盘，仍按
 *     白名单消毒，防止一个被污染的 nodeId 造成目录穿越。
 *   · encodeFrame / decodeFrames —— 长度前缀（4 字节大端）+ JSON 的流式帧。
 *     长度前缀让 TCP/UDS 流可以一次读出完整帧，半帧留到下次再拼。
 */
import { join } from "node:path";

/** 由 root + nodeId 推导 socket 路径；nodeId 只留 `[A-Za-z0-9_-]`，其余变 `_`。 */
export function udsPath(root, nodeId) {
  const safe = String(nodeId ?? "").replace(/[^A-Za-z0-9_-]/g, "_");
  return join(root, `mesh-${safe}.sock`);
}

/** 一条消息 → 一帧（4 字节大端长度 + JSON body）。 */
export function encodeFrame(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length, 0);
  return Buffer.concat([len, body]);
}

/**
 * 从缓冲区里解出尽可能多的完整帧。
 *
 * @param {Buffer|Array|string} buffer 累计收到的字节（可含半帧）
 * @returns {{messages: Array, rest: Buffer}} 完整帧的消息数组 + 未成帧的剩余字节
 */
export function decodeFrames(buffer) {
  let buf = Buffer.from(buffer ?? []);
  const messages = [];
  while (buf.length >= 4) {
    const len = buf.readUInt32BE(0);
    if (buf.length < 4 + len) break; // 半帧：留着，下次和更多字节一起拼
    const body = buf.subarray(4, 4 + len);
    messages.push(JSON.parse(body.toString("utf8")));
    buf = buf.subarray(4 + len);
  }
  return { messages, rest: buf };
}
