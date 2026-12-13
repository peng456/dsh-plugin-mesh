/**
 * remote-node —— 把 daemon-node 伪装成 nodeRuntime（桥接模式用）。
 *
 * index.js 里 nodeRuntime 的用法只有几处：`.socketPath`（发 UDS 帧）、
 * `.enqueue(agentId, task)`（本机投递）、`.pendingSnapshot()`（状态页）、`.close()`。
 * 桥接模式下这些全部转给 daemon 的 UDS，语义不变。
 */
import { udsRequest } from "./uds-channel.js";
import { currentAgents } from "./registry.js";

export function createRemoteNode({ socketPath, log = () => {} }) {
  return {
    socketPath,
    /**
     * 本机投递：转成 daemon 的 `task` 帧。**同步返回**（调用方按字符串判断
     * "queued/pushed"），真实结果写日志 —— 不阻塞唤醒路径。
     */
    enqueue(agentId, task) {
      udsRequest({
        socketPath,
        message: {
          type: "task",
          task: {
            ...task,
            peer: "local",
            toAgent: String(agentId),
          },
        },
        timeoutMs: 5000,
      })
        .then((ack) => {
          if (!ack?.ok) log(`桥接投递失败（${agentId}）：${ack?.error ?? "无响应"}`);
        })
        .catch((err) => log(`桥接投递异常（${agentId}）：${err?.message ?? err}`));
      return "queued";
    },
    pendingSnapshot: () => ({}),
    agents: () => currentAgents(),
    card: () => ({ agents: currentAgents() }),
    close: async () => {},
  };
}
