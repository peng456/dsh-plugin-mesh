/**
 * 本地 UDS 通道的**集成**部分：真正的 socket 监听 / 连接 + 帧收发。
 *
 * 纯的路径推导与帧编解码在 uds.js（有自测），这里只做"把 socket 接上"这一层，
 * 用一个很小的请求/响应语义：
 *
 *   · startUdsServer —— 节点在本地起一个 Unix socket，收到一帧就交给 onMessage，
 *     把返回值（同步或 Promise）编成响应帧写回去；handler 抛错则回 error 帧，
 *     绝不让一条坏消息把连接或节点带崩。
 *   · udsRequest —— 客户端连上去、发一帧、等第一帧响应；连不上/超时都 reject，
 *     "没回应"和"不存在"分开（AGENTS.md 硬约束 1）。
 *
 * 本机回环 socket，无 IP 网络，可进 `npm test`（与现有"私有组播组"同级的自证方式）。
 */
import { createServer, createConnection } from "node:net";
import { unlinkSync } from "node:fs";
import { encodeFrame, decodeFrames } from "./uds.js";

/**
 * 起一个本地 UDS 服务器。
 *
 * @param {{socketPath: string, onMessage: (msg:any)=>any|Promise<any>, log?: Function}} input
 * @returns {{path: string, close: () => Promise<void>}}
 */
export function startUdsServer({ socketPath, onMessage, log = () => {} }) {
  // 上次不干净退出可能留下陈旧 socket 文件，先清掉再听（节点对这条路径独占）。
  try {
    unlinkSync(socketPath);
  } catch {
    /* 本就不存在，忽略 */
  }
  const server = createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const { messages, rest } = decodeFrames(buf);
      buf = rest;
      for (const msg of messages) {
        Promise.resolve()
          .then(() => onMessage(msg))
          .then((reply) => {
            if (reply !== undefined && reply !== null) socket.write(encodeFrame(reply));
          })
          .catch((err) => socket.write(encodeFrame({ error: String(err?.message ?? err) })));
      }
    });
    socket.on("error", (err) => log(`uds socket error: ${err?.message ?? err}`));
  });
  server.on("error", (err) => log(`uds server error: ${err?.message ?? err}`));
  server.listen(socketPath);
  return {
    path: socketPath,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          try {
            unlinkSync(socketPath);
          } catch {
            /* 已不在 */
          }
          resolve();
        });
      }),
  };
}

/**
 * 连到本地 UDS 节点发一条请求，等第一帧响应。
 *
 * @param {{socketPath: string, message: any, timeoutMs?: number}} input
 * @returns {Promise<any>}
 */
export function udsRequest({ socketPath, message, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`uds ${socketPath} 超时（${timeoutMs}ms）`));
    }, timeoutMs);
    socket.on("connect", () => socket.write(encodeFrame(message)));
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const { messages } = decodeFrames(buf);
      if (messages.length >= 1) {
        clearTimeout(timer);
        socket.destroy();
        resolve(messages[0]);
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
