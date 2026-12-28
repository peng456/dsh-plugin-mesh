/**
 * 节点侧的 UDS 消息路由：把客户端发来的帧按 `type` 分派。
 *
 * 这是"一机一节点"的本地 IPC 协议。客户端能力不同，投递分两种（用户已确认
 * A、B 都要支持）：
 *
 *   · register —— 客户端注册 agent，并声明 delivery：`push`（能保持连接，节点
 *     经 send 主动推任务）或 `poll`（客户端定时来拉）。
 *   · poll     —— A 轮询：客户端问"有没有我的任务"，节点回 pending 任务并清掉。
 *   · task     —— 出站：客户端要派任务给某台对端，节点替它走 peerFetch，回结果。
 *   · reply    —— 回执：客户端的 agent 跑完，把结果交回节点，节点转发给原对端。
 *
 * `deliver`（B 推送）不在这里面：它由节点用 register 时记下的 `send` 主动发，
 * 客户端收到后执行、再回 `reply`。
 *
 * 这个模块只做**分派与校验**，所有副作用（写注册表、存连接、派任务、转回执、
 * 出队列）都通过注入的回调，保证可单测、可复用。
 */
import { normalizeAgent } from "./registry.js";

/**
 * @param {{
 *   onRegister?: (entry: object, delivery: "push"|"poll", send?: Function) => void|Promise<void>,
 *   onPoll?: (agentId: string) => Array|Promise<Array>,
 *   onTask?: (task: object) => any|Promise<any>,
 *   onReply?: (taskId: string, result: any) => void|Promise<void>,
 * }} handlers
 * @returns {(msg: any, ctx?: {send?: Function, close?: Function}) => Promise<object>}
 */
export function createNodeRouter({ onRegister, onPing, onListen, onUnlisten, onPoll, onClaim, onTask, onReply, onPeers, onAck, onWorkbench } = {}) {
  return async (msg, ctx) => {
    if (!msg || typeof msg !== "object") return { ok: false, error: "空消息" };
    const send = ctx?.send;

    if (msg.type === "ping") {
      try { onPing?.(send, ctx); } catch { /* 保活刷新失败不阻断 pong */ }
      return { ok: true, type: "pong", ts: Date.now() };
    }

    if (msg.type === "listen") {
      const agentId = String(msg.agentId ?? "").trim();
      if (!agentId) return { ok: false, error: "listen 缺 agentId" };
      const holderId = String(msg.holderId ?? "").trim() || "default";
      const ttlMs = Number(msg.ttlMs) > 0 ? Number(msg.ttlMs) : 20_000;
      const persistent = msg.persistent === true;
      const passive = msg.passive === true;
      try {
        const res = typeof onListen === "function" ? await onListen(agentId, { holderId, ttlMs, persistent, passive }, send, ctx) : null;
        return { ok: true, type: "listening", agentId, ...(res && typeof res === "object" ? res : {}) };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    }

    if (msg.type === "unlisten") {
      const agentId = String(msg.agentId ?? "").trim();
      if (!agentId) return { ok: false, error: "unlisten 缺 agentId" };
      const holderId = String(msg.holderId ?? "").trim() || "default";
      const graceMs = Math.max(0, Number(msg.graceMs) || 0);
      try {
        const res = typeof onUnlisten === "function" ? await onUnlisten(agentId, { holderId, graceMs }, send, ctx) : null;
        return { ok: true, type: "unlistened", agentId, ...(res && typeof res === "object" ? res : {}) };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    }

    if (msg.type === "register") {
      const entry = normalizeAgent(msg.agent);
      if (!entry) return { ok: false, error: "agent 缺 agentId 或 kind" };
      const delivery = msg.delivery === "push" ? "push" : "poll";
      try {
        if (typeof onRegister === "function") await onRegister(entry, delivery, send, ctx);
        return { ok: true, type: "registered", agentId: entry.agentId, delivery };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    }

    if (msg.type === "poll") {
      const agentId = String(msg.agentId ?? "").trim();
      if (!agentId) return { ok: false, error: "poll 缺 agentId" };
      try {
        // peek: true = 只看不清（hook 用：注入上下文但不能把消息从收件箱拿走）。
        const tasks = typeof onPoll === "function" ? await onPoll(agentId, { peek: msg.peek === true }) : [];
        return { ok: true, type: "poll-ack", tasks: Array.isArray(tasks) ? tasks : [] };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    }

    if (msg.type === "ack") {
      // 按 id 认领（等待器打印完再删）：避免"取走但没处理"或"重复投递"。
      const agentId = String(msg.agentId ?? "").trim();
      const ids = Array.isArray(msg.ids) ? msg.ids.map((x) => String(x)) : [];
      if (!agentId || !ids.length) return { ok: false, error: "ack 需要 agentId 与 ids" };
      try {
        const removed = typeof onAck === "function" ? await onAck(agentId, ids) : 0;
        return { ok: true, type: "ack-ack", removed: Number(removed) || 0 };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    }

    if (msg.type === "claim") {
      // 认领（带租约）：拿到消息后其它消费者在租约期内看不到它。
      // ids 为空 = 认领该 agent 当前所有可用的；maxAgeMs > 0 时只认领"够老"的
      // （定时任务用它避开正常会话正在等的实时消息）。
      const agentId = String(msg.agentId ?? "").trim();
      if (!agentId) return { ok: false, error: "claim 缺 agentId" };
      try {
        const tasks =
          typeof onClaim === "function"
            ? await onClaim(agentId, {
                ids: Array.isArray(msg.ids) ? msg.ids.map(String) : [],
                leaseMs: Number(msg.leaseMs) > 0 ? Number(msg.leaseMs) : 5 * 60_000,
                by: String(msg.by ?? ""),
                maxAgeMs: Number(msg.maxAgeMs) > 0 ? Number(msg.maxAgeMs) : 0,
              })
            : [];
        return { ok: true, type: "claim-ack", tasks: Array.isArray(tasks) ? tasks : [] };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    }

    if (msg.type === "task") {
      if (!msg.task || typeof msg.task !== "object") return { ok: false, error: "task 缺 task" };
      try {
        const result = typeof onTask === "function" ? await onTask(msg.task) : null;
        return { ok: true, type: "task-ack", result };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    }

    if (msg.type === "peers") {
      // 对端列表（只读、本机回环）：供 MCP resources / 模糊选择用。
      // onPeers 可以返回数组（旧形态）或 { peers, self }（含本机 agent）。
      try {
        const out = typeof onPeers === "function" ? await onPeers() : [];
        if (Array.isArray(out)) return { ok: true, type: "peers-ack", peers: out, self: null };
        return {
          ok: true,
          type: "peers-ack",
          peers: Array.isArray(out?.peers) ? out.peers : [],
          self: out?.self ?? null,
        };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    }

    if (msg.type === "workbench") {
      // 工作台快照（只读、本机回环）：给 MCP 资源 / Artifacts 做数据源，
      // 与 DSH 面板同源（peers / localAgents / 最近任务）。
      try {
        const data = typeof onWorkbench === "function" ? await onWorkbench() : {};
        return { ok: true, type: "workbench-ack", data: data ?? {} };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    }

    if (msg.type === "reply") {
      const taskId = String(msg.taskId ?? "").trim();
      if (!taskId) return { ok: false, error: "reply 缺 taskId" };
      try {
        if (typeof onReply === "function") await onReply(taskId, msg.result);
        return { ok: true, type: "reply-ack" };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    }

    return { ok: false, error: `未知消息类型：${msg.type ?? ""}` };
  };
}
