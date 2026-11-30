/**
 * 节点侧的 UDS 消息路由：把客户端发来的帧按 `type` 分派。
 *
 * 这是节点的本地 IPC 入口。现在只接 `register`（客户端注册自己的 agent）；
 * 后续路由翻转会加 `task`（派活）与 `reply`（回执）等。未知类型一律回明确错误，
 * 不让一条不认识的消息静默被吞掉 —— "没接这条消息"必须可见。
 */
import { normalizeAgent } from "./registry.js";

/**
 * @param {{onRegister?: (entry: object) => void|Promise<void>}} handlers
 * @returns {(msg: any) => Promise<object>}
 */
export function createNodeRouter({ onRegister } = {}) {
  return async (msg) => {
    if (!msg || typeof msg !== "object") return { ok: false, error: "空消息" };
    if (msg.type === "register") {
      const entry = normalizeAgent(msg.agent);
      if (!entry) return { ok: false, error: "agent 缺 agentId 或 kind" };
      try {
        if (typeof onRegister === "function") await onRegister(entry);
        return { ok: true, type: "registered", agentId: entry.agentId };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    }
    return { ok: false, error: `未知消息类型：${msg.type ?? ""}` };
  };
}
