/**
 * 节点运行时：把注册表、pending 队列、推送连接、UDS server、路由协议粘成一个
 * 完整、可测的"节点"。
 *
 * index.js 只负责把它实例化（bind 成功后），并把对端进出的任务交给它：
 *   · `enqueue(agentId, task)` —— 一条入站任务要交给某 agent，节点据此：能推
 *     （该 agent 有 push 连接）就推，不能推就进 pending 等它 poll；
 *   · `onTask` / `onReply` —— 出站派发与回执转发，由 index.js 注入（真正去
 *     peerFetch 的是它，节点自己不碰网络）。
 *
 * 这里不 import index.js、不碰网络，全部行为可单测（见 _selftest-uds.mjs）。
 */
import { startUdsServer } from "./uds-channel.js";
import { createNodeRouter } from "./node-router.js";
import { agentCard, registerAgentRuntime, currentAgents } from "./registry.js";

/**
 * @param {{
 *   socketPath: string,
 *   onTask: (task: object) => any|Promise<any>,
 *   onReply: (taskId: string, result: any) => void|Promise<void>,
 *   log?: Function,
 * }} input
 */
export function createNode({ socketPath, onTask, onReply, onPeers, onAgentsChanged, initialPending, onPendingChange, onWorkbench, log = () => {} }) {
  // 收件箱：agentId -> task[]。可以从磁盘恢复（节点重启不丢待收消息），
  // 每次变化回调 onPendingChange，调用方负责落盘。
  const pending = new Map();
  if (initialPending && typeof initialPending === "object") {
    for (const [agentId, list] of Object.entries(initialPending)) {
      if (Array.isArray(list) && list.length) pending.set(agentId, list.slice(-100));
    }
  }
  const snapshot = () => Object.fromEntries([...pending.entries()].map(([k, v]) => [k, v.slice(-100)]));
  const changed = () => {
    try {
      onPendingChange?.(snapshot());
    } catch {
      /* 落盘失败不阻断投递 */
    }
  };
  const conns = new Map(); // agentId -> send 函数（push 客户端的持久连接）
  const byStable = new Map(); // stableId -> agentId（回执路由把 stableId 解析成注册表键）

  const router = createNodeRouter({
    onRegister: (entry, delivery, send) => {
      // 写进**模块级缓存**（currentAgents），discovery 名片读的正是它 —— 否则
      // 客户端注册进来了、名片里却看不到（之前就是这里各维护一份，漏了）。
      registerAgentRuntime(entry);
      // 落盘：节点重启后注册表不会空（客户端未必会自动重注册）。失败不影响注册。
      try {
        onAgentsChanged?.(currentAgents());
      } catch {
        /* 落盘失败只影响重启恢复，不影响本次运行 */
      }
      // 稳定身份映射：stableId（回执路由用的）→ agentId（注册表/pending 键）。
      // 名字可改、stableId 不可改，回执靠 stableId 精确定位到"到底哪个 agent"。
      byStable.set(entry.stableId, entry.agentId);
      // push 客户端：记住它的连接，之后直接推；poll 客户端：忘掉旧连接（若有）。
      if (delivery === "push" && typeof send === "function") conns.set(entry.agentId, send);
      else conns.delete(entry.agentId);
    },
    onPoll: (agentId, { peek = false } = {}) => {
      const q = pending.get(agentId) ?? [];
      if (!peek) {
        // **取走必须留痕**：消息"凭空消失"时，这行日志是唯一能指认
        // "谁在哪一刻取走了它"的证据（真机事故：01:42 派给 CC 的任务
        // 1 秒后从收件箱消失，节点侧什么都没有记）。
        if (q.length) {
          log(`收件箱被取走：agent=${agentId} n=${q.length} ids=${q.map((t) => t?.id ?? "(no-id)").join(",")}`);
        }
        pending.delete(agentId);
        changed();
      }
      return q;
    },
    onTask,
    onReply,
    onPeers,
    onWorkbench,
    onAck: (agentId, ids) => {
      const q = pending.get(agentId) ?? [];
      const drop = new Set(ids.map(String));
      const kept = q.filter((t) => !drop.has(String(t?.id ?? "")));
      const removed = q.length - kept.length;
      if (kept.length) pending.set(agentId, kept);
      else pending.delete(agentId);
      changed();
      return removed;
    },
  });

  const server = startUdsServer({ socketPath, onMessage: router, log });

  return {
    socketPath,
    /** 节点收到一条要交给某 agent 的入站任务：能推就推，不能推进 pending。 */
    enqueue(id, task) {
      // id 可能是 stableId（回执路由用）或 agentId（旧调用）；统一解析成 agentId。
      const agentId = byStable.get(id) ?? id;
      const send = conns.get(agentId);
      if (send) {
        send({ type: "deliver", task });
        return "pushed"; // 对方保持连接：已实时送达
      }
      pending.set(agentId, [...(pending.get(agentId) ?? []), task]);
      changed();
      return "queued"; // 只能等对方主动拉取（MCP 客户端就是这种）
    },
    agents: () => currentAgents(),
    /** 收件箱快照（只读，给本机状态页用）：{ agentId: [task, …] }。 */
    pendingSnapshot: () =>
      Object.fromEntries(
        [...pending].map(([agentId, tasks]) => [
          agentId,
          (Array.isArray(tasks) ? tasks : []).map((t) => ({
            id: t?.id ?? "",
            task: t?.task ?? "",
            answers: t?.answers ?? "",
            receivedAt: t?.receivedAt ?? "",
          })),
        ]),
      ),
    card: () => agentCard(currentAgents()),
    close: () => server.close(),
  };
}
