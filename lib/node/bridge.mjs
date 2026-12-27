/**
 * bridge —— DSH 侧的「唤醒桥」：**一条常驻 UDS 长连接**，双向实时。
 *
 * 旧实现是每秒 `claim` 轮询（延迟最多 1s）。现在改成：
 *   · 连上后 `register` 并声明 `delivery: "push"`，daemon 记住这条连接；
 *   · daemon 有任务时直接推 `{type:"deliver", task}` —— 毫秒级；
 *   · 桥处理完在同一条连接上回 `{type:"ack"}`；
 *   · 连接断了按退避重连，重连后补一次 `claim` 把漏掉的捞回来；
 *   · 20 秒一次 `ping` 保活（daemon 回 pong）。
 *
 * 不 import 宿主，可独立测试。
 */
import { createConnection } from "node:net";
import { encodeFrame, decodeFrames } from "./uds.js";
import { claimTasks, ackTasks, dispatchTask } from "./client.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 打开一条持久连接；onFrame 收到的每帧都回调。 */
function connectLink({ socketPath, onFrame, onClose, log = () => {} }) {
  const sock = createConnection(socketPath);
  let buf = Buffer.alloc(0);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { sock.destroy(); } catch { /* ignore */ }
    onClose?.();
  };
  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    let out;
    try { out = decodeFrames(buf); } catch (err) { log(`帧解析失败：${err?.message ?? err}`); close(); return; }
    buf = Buffer.from(out.rest ?? []);
    for (const frame of out.messages ?? []) onFrame(frame);
  });
  sock.on("error", (err) => { log(`连接错误：${err?.message ?? err}`); close(); });
  sock.on("close", () => { if (!closed) { closed = true; onClose?.(); } });
  return {
    send: (msg) => { if (!closed) { try { sock.write(encodeFrame(msg)); } catch { close(); } } },
    close,
    get open() { return !closed; },
  };
}

/**
 * 建立/维持桥。返回 { ready, api, stop, reconnectNow }。
 * @param {{socketPath: string, agentId: string, stableId: string,
 *          agent?: {kind?: string, tier?: string, label?: string, wakeLevel?: number, presence?: string},
 *          onTask: Function, log?: Function,
 *          pollFallbackMs?: number, pingMs?: number}} input
 */
export function startBridge({
  socketPath,
  agentId,
  stableId,
  agent = {},
  onTask,
  log = () => {},
  onPeersChanged = null,
  pollFallbackMs = 30000,
  pingMs = 20000,
}) {
  const registerAgentMeta = {
    agentId,
    stableId,
    kind: String(agent?.kind || "dsh"),
    tier: String(agent?.tier || "full"),
    label: String(agent?.label || (agentId === "dsh:default" || String(agent?.kind || "dsh") === "dsh" ? "DSH_desktop" : agent?.kind || "dsh")),
    wakeLevel: Number(agent?.wakeLevel) || 3,
    presence: String(agent?.presence || "connected"),
    delivery: "push",
  };
  let link = null;
  let stopped = false;
  let backoff = 500;
  let pingTimer = null;
  let fallbackTimer = null;
  let registered = false;
  // 去重：at-least-once 语义下同一条可能被推送+补拉各送一次；10 分钟内同 id 只处理一次。
  const seen = new Map();

  const api = {
    ack: async (ids) => {
      const list = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
      if (!list.length) return;
      if (link?.open) link.send({ type: "ack", agentId, ids: list });
      else await ackTasks({ socketPath, agentId, ids: list }).catch(() => {});
    },
    /** 上报健康态（如限流/未登录/恢复正常），同步刷新 registerAgentMeta。 */
    reportHealth: (health) => {
      if (health && typeof health === "object") registerAgentMeta.health = health;
      else delete registerAgentMeta.health;
      if (link?.open) {
        link.send({ type: "register", delivery: "push", agent: registerAgentMeta });
      }
    },
    /** 回执：带 answers 交给 daemon，它按 taskId 找回发起方。 */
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

  async function handle(task) {
    const id = String(task?.id ?? "");
    if (id) {
      const at = seen.get(id);
      if (at && Date.now() - at < 10 * 60_000) {
        log(`重复任务 ${id}（补拉/重投），跳过处理但照常 ack`);
        await api.ack([id]).catch(() => {});
        return;
      }
      seen.set(id, Date.now());
      if (seen.size > 500) {
        const cutoff = Date.now() - 10 * 60_000;
        for (const [k, v] of seen) if (v < cutoff) seen.delete(k);
      }
    }
    try {
      await onTask(task, api);
    } catch (err) {
      log(`桥处理任务 ${task?.id ?? ""} 失败：${err?.message ?? err}`);
    }
  }

  async function drainQueue() {
    // 重连/兜底：把断线期间积在 daemon 里的任务捞回来。
    try {
      const claimed = await claimTasks({ socketPath, agentId, leaseMs: 5 * 60_000, by: agentId });
      for (const task of claimed) await handle(task);
    } catch (err) {
      log(`补拉失败：${err?.message ?? err}`);
    }
  }

  function scheduleReconnect() {
    if (stopped) return;
    registered = false;
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
    const wait = Math.min(backoff, 30000);
    backoff = Math.min(backoff * 2, 30000);
    setTimeout(() => { if (!stopped) connect(); }, wait).unref?.();
  }

  function connect() {
    if (stopped) return;
    link = connectLink({
      socketPath,
      log,
      onFrame: (frame) => {
        if (!frame || typeof frame !== "object") return;
        if (frame.type === "registered") {
          const firstRegister = !registered;
          registered = true;
          backoff = 500;
          // 仅首次连接或断线重连时打日志，避免保活心跳每 40s 刷屏淹没真实错误。
          if (firstRegister) log(`bridge 已注册 agent=${agentId} delivery=push`);
          return;
        }
        if (frame.type === "deliver") {
          void handle(frame.task);
          return;
        }
        if (frame.type === "pong") return;
        if (frame.type === "peers-changed") {
          // daemon 发现表变了（扫描到新机器/对端上线）：让宿主立刻刷新快照，
          // mesh_peers 不再等 2 秒轮询窗口。
          try { onPeersChanged?.(); } catch (err) { log(`peers-changed 处理失败：${err?.message ?? err}`); }
          return;
        }
        if (frame.ok === false && frame.error) log(`daemon 拒绝：${frame.error}`);
      },
      onClose: () => { if (!stopped) scheduleReconnect(); },
    });
    link.send({
      type: "register",
      delivery: "push",
      agent: registerAgentMeta,
    });
    if (pingTimer) clearInterval(pingTimer);
    // 心跳两件事：ping 保活 + **重新 register 刷新 daemon 侧的 lastSeenAt**。
    // 只 ping 不注册的话，daemon 里 agent 的 lastSeen 会停在注册那一刻，
    // 面板就会把一个活着的宿主/桥显示成"很久没见"。
    let tick = 0;
    let lastPingTickAt = Date.now();
    pingTimer = setInterval(() => {
      if (!link?.open) return;
      const now = Date.now();
      const jumped = now - lastPingTickAt > pingMs * 2.5;
      lastPingTickAt = now;
      tick += 1;
      // 正常心跳每 2 tick 刷新一次 register；若系统休眠唤醒出现时钟跳跃，立刻重发 register 避免假离线。
      if (jumped || tick % 2 === 0) {
        link.send({
          type: "register",
          delivery: "push",
          agent: registerAgentMeta,
        });
      } else {
        link.send({ type: "ping" });
      }
    }, pingMs);
    pingTimer.unref?.();
  }

  const ready = new Promise((resolve) => {
    const started = Date.now();
    const wait = () => {
      if (stopped) return resolve(false);
      if (registered) return resolve(true);
      if (Date.now() - started > 15000) return resolve(false);
      setTimeout(wait, 200).unref?.();
    };
    connect();
    drainQueue();
    wait();
  });

  // 兜底：长连接万一丢帧，30 秒补一次 claim（幂等，daemon 有租约去重）。
  fallbackTimer = setInterval(() => { if (!stopped) void drainQueue(); }, pollFallbackMs);
  fallbackTimer.unref?.();

  return {
    ready,
    api,
    once: drainQueue,
    reconnectNow: () => { try { link?.close(); } catch { /* ignore */ } },
    async stop() {
      stopped = true;
      if (pingTimer) clearInterval(pingTimer);
      if (fallbackTimer) clearInterval(fallbackTimer);
      try { link?.close(); } catch { /* ignore */ }
      link = null;
    },
  };
}
