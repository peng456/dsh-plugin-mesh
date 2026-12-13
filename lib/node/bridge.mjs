/**
 * bridge —— DSH 侧的「唤醒桥」传输层（Phase 3 的一半）。
 *
 * daemon-node 是独立节点；它叫不动 DSH 的会话（`agents.resume` 只在宿主内）。
 * 所以 DSH 插件退化成它的一个客户端：
 *
 *   daemon-node ──UDS── bridge ──回调── DSH：唤醒/接回会话 → 结果交回 bridge
 *
 * 本模块只做传输与生命周期（注册、认领、回执、ack），**不 import 宿主**，
 * 因而可以独立测试；真正的唤醒由调用方在 onTask 里做（index.js 接 ctx.agents）。
 */
import { registerWithNode, pollTasks, claimTasks, ackTasks, dispatchTask } from "./client.js";

/**
 * @param {{
 *   socketPath: string,
 *   agentId: string,
 *   stableId: string,
 *   onTask: (task: object, api: {ack:(ids:string[])=>Promise<void>, reply:(task:object, text:string, extra?:object)=>Promise<object>}) => Promise<void>,
 *   pollMs?: number,
 *   leaseMs?: number,
 *   log?: Function,
 * }} input
 */
export async function startBridge({ socketPath, agentId, stableId, onTask, pollMs = 1000, leaseMs = 5 * 60_000, log = () => {} }) {
  let stopped = false;
  let timer = null;

  await registerWithNode({ socketPath, agent: { agentId, stableId, kind: "dsh", tier: "full", label: "dsh", wakeLevel: 3 } });
  log(`bridge 已注册 agent=${agentId}`);

  const api = {
    ack: async (ids) => {
      if (!Array.isArray(ids) || !ids.length) return;
      await ackTasks({ socketPath, agentId, ids }).catch(() => {});
    },
    /** 回执：带 answers 交给 daemon，它按 taskId 找回发起方（本机或对端）。 */
    reply: async (task, text, extra = {}) =>
      dispatchTask({
        socketPath,
        stableId,
        peer: "local",
        toAgent: String(task?.toAgent ?? agentId),
        answers: String(task?.id ?? ""),
        task: String(text ?? ""),
        ...extra,
      }),
  };

  async function once() {
    let claimed = [];
    try {
      claimed = await claimTasks({ socketPath, agentId, leaseMs, by: agentId });
    } catch (err) {
      log(`桥认领失败：${err?.message ?? err}`);
      return;
    }
    for (const task of claimed) {
      try {
        await onTask(task, api);
      } catch (err) {
        log(`桥处理任务 ${task?.id ?? ""} 失败：${err?.message ?? err}`);
      }
    }
  }

  const loop = async () => {
    if (stopped) return;
    await once();
    if (!stopped) timer = setTimeout(loop, pollMs);
  };
  timer = setTimeout(loop, 0);

  return {
    api,
    once: () => once(),
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await ackTasks({ socketPath, agentId, ids: [] }).catch(() => {});
    },
  };
}
