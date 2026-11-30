/**
 * 本地客户端：连到本机节点，把"我是谁、我能干什么"注册上去。
 *
 * "一机一节点"里，本机的 CC/Codex/DSH 都是节点下面的**客户端**。它们不监听任何
 * 端口，只通过 UDS 和节点说话。这个模块是客户端侧的第一步：注册。
 *
 * 后续（路由翻转那一步）会在这里加"派任务/收结果"，那时客户端才真正具备
 * 完整能力；现在先把注册这条自洽、可测的链路立起来（见 _selftest-uds.mjs）。
 */
import { udsRequest } from "./uds-channel.js";
import { readNodeManifest } from "./manifest.js";

/**
 * 向节点注册一个 agent。失败（连不上 / 节点拒了 / 无响应）一律抛错，
 * "没注册上"不能装成"注册好了"。
 *
 * @param {{socketPath: string, agent: object, timeoutMs?: number}} input
 * @returns {Promise<{ok:true, type:string, agentId:string}>}
 */
export async function registerWithNode({ socketPath, agent, timeoutMs = 5000 }) {
  const res = await udsRequest({ socketPath, message: { type: "register", agent }, timeoutMs });
  if (!res || res.ok !== true) {
    throw new Error(`节点注册失败：${res?.error ?? "无响应"}`);
  }
  return res;
}

/**
 * 客户端接入本机节点：读 manifest 拿到 socket 路径 → 连上 → 注册 agent。
 *
 * 这是"一机一节点"客户端侧的主入口。manifest 缺失/陈旧（节点死了）时抛错 ——
 * 客户端**没有**自己的 peer 端口，接不上节点就是真的不可用，不能装没事。
 *
 * @param {{meshRoot: string, agent: object, timeoutMs?: number, now?: number}} input
 * @returns {Promise<{manifest: object, ok: true, type: string, agentId: string}>}
 */
export async function connectAsClient({ meshRoot, agent, timeoutMs = 5000, now = Date.now() }) {
  const manifest = readNodeManifest({ meshRoot, now });
  if (!manifest) {
    throw new Error("本机没有可用的 mesh 节点（manifest 缺失或已过期）");
  }
  const res = await registerWithNode({ socketPath: manifest.socketPath, agent, timeoutMs });
  return { manifest, ...res };
}
