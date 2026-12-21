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
 * `onMessage(msg, { send, close })`：
 *   · 返回值（同步或 Promise）仍会被编成响应帧写回（向后兼容）；
 *   · `send(frame)` 可以向**这条**连接主动写一帧 —— 供"持久连接推送"（delivery=push）
 *     场景用：handler 记下 send，之后随时把任务推给这个客户端；
 *   · `close()` 关掉这条连接。
 *
 * @param {{socketPath: string, onMessage: Function, onClose?: Function, log?: Function}} input
 * @returns {{path: string, close: () => Promise<void>}}
 */
export function startUdsServer({ socketPath, onMessage, onClose, log = () => {} }) {
  // 上次不干净退出可能留下陈旧 socket 文件，先清掉再听（节点对这条路径独占）。
  try {
    unlinkSync(socketPath);
  } catch {
    /* 本就不存在，忽略 */
  }
  const server = createServer((socket) => {
    let buf = Buffer.alloc(0);
    const send = (frame) => {
      if (!socket.destroyed) socket.write(encodeFrame(frame));
    };
    const isOpen = () => !socket.destroyed && !socket.writableEnded;
    const close = () => socket.destroy();
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const { messages, rest } = decodeFrames(buf);
      buf = rest;
      for (const msg of messages) {
        Promise.resolve()
          .then(() => onMessage(msg, { send, close, isOpen }))
          .then((reply) => {
            if (reply !== undefined && reply !== null) send(reply);
          })
          .catch((err) => send({ error: String(err?.message ?? err) }));
      }
    });
    socket.once("close", () => {
      try {
        onClose?.({ send, close });
      } catch (err) {
        log(`uds onClose error: ${err?.message ?? err}`);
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

/**
 * 打开一条**持久**连接（不在一帧后自动断开），用于"节点主动推送"（delivery=push）。
 *
 * @param {{socketPath: string, onMessage?: (msg:any)=>void, onClose?: ()=>void, timeoutMs?: number}} input
 * @returns {Promise<{send: (msg:any)=>void, close: ()=>void}>}
 */
export function udsConnect({ socketPath, onMessage, onClose, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buf = Buffer.alloc(0);
    const send = (msg) => {
      if (!socket.destroyed) socket.write(encodeFrame(msg));
    };
    const api = { send, close: () => socket.destroy() };
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`uds ${socketPath} 连接超时（${timeoutMs}ms）`));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(api);
    });
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const { messages, rest } = decodeFrames(buf);
      buf = rest;
      for (const m of messages) onMessage?.(m);
    });
    socket.once("close", () => onClose?.());
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
