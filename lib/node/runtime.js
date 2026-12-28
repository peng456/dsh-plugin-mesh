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
import { agentCard, registerAgentRuntime, heartbeatAgentRuntime, patchAgentRuntime, currentAgents } from "./registry.js";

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
  // 租约（claim）：agentId -> (taskId -> {until, by})。
  // 作用：会话/定时任务认领一条消息后，其他消费者在租约到期前看不到它 ——
  // 否则两个会话会同时"取"到同一条消息各处理一遍。ack 会清掉租约并删消息；
  // 租约过期（默认 5 分钟）消息自动回到可用队列（宁可重复，不可丢）。
  const claims = new Map();
  const liveClaims = (agentId, now = Date.now()) => {
    const m = claims.get(agentId);
    if (!m) return new Map();
    for (const [id, c] of [...m]) if (!c || c.until <= now) m.delete(id);
    if (!m.size) claims.delete(agentId);
    return m;
  };
  const available = (agentId) => {
    const q = pending.get(agentId) ?? [];
    const live = liveClaims(agentId);
    return live.size ? q.filter((t) => !live.has(String(t?.id ?? ""))) : q.slice();
  };
  const conns = new Map(); // agentId -> { send, isOpen }（push 客户端的持久连接）
  const sendOwners = new Map(); // send -> Set<agentId>（socket 关闭时精准清理）
  const listeners = new Map(); // agentId -> Map<holderId, { expiresAt, send?, isOpen? }>（定时任务 / waiter 实时监听）
  const sendListeners = new Map(); // send -> Set<string> (`${agentId}\0${holderId}`)
  const listenerTimers = new Map(); // agentId -> timeout handle
  const connIsOpen = (entry) => Boolean(entry && (typeof entry.isOpen === "function" ? entry.isOpen() : true));
  const dropConn = (agentId, onlySend = null) => {
    const cur = conns.get(agentId);
    if (!cur) return false;
    if (onlySend && cur.send !== onlySend) return false;
    conns.delete(agentId);
    const owned = sendOwners.get(cur.send);
    if (owned) {
      owned.delete(agentId);
      if (!owned.size) sendOwners.delete(cur.send);
    }
    return true;
  };
  const detachListenerSocket = (agentId, holderId, send) => {
    if (!send) return;
    const set = sendListeners.get(send);
    if (!set) return;
    set.delete(`${agentId}\0${holderId}`);
    if (!set.size) sendListeners.delete(send);
  };
  const pruneListeners = (agentId, now = Date.now()) => {
    const m = listeners.get(agentId);
    if (!m) return null;
    for (const [holderId, entry] of [...m.entries()]) {
      if (!entry || entry.expiresAt <= now || (entry.send && !connIsOpen(entry))) {
        detachListenerSocket(agentId, holderId, entry?.send);
        m.delete(holderId);
      }
    }
    if (!m.size) {
      listeners.delete(agentId);
      return null;
    }
    return m;
  };
  const hasLiveListener = (agentId, now = Date.now()) => {
    const m = pruneListeners(agentId, now);
    if (!m) return false;
    for (const entry of m.values()) {
      if (entry && !entry.passive) return true;
    }
    return false;
  };
  const syncAgentDelivery = (agentId) => {
    if (!agentId) return;
    if (connIsOpen(conns.get(agentId))) return;
    if (hasLiveListener(agentId)) {
      patchAgentRuntime(agentId, {
        presence: "connected",
        delivery: "hook",
        wakeLevel: 3,
        lastSeenAt: new Date().toISOString(),
      });
    } else {
      patchAgentRuntime(agentId, { delivery: "poll", presence: "standby" });
    }
  };
  const scheduleListenerCheck = (agentId) => {
    const oldTimer = listenerTimers.get(agentId);
    if (oldTimer) {
      clearTimeout(oldTimer);
      listenerTimers.delete(agentId);
    }
    const m = pruneListeners(agentId);
    if (!m || !m.size) {
      syncAgentDelivery(agentId);
      return;
    }
    let minExp = Infinity;
    for (const entry of m.values()) {
      if (entry.expiresAt < minExp) minExp = entry.expiresAt;
    }
    if (!Number.isFinite(minExp)) return;
    const delay = Math.max(10, Math.min(2_147_483_647, minExp - Date.now()));
    const t = setTimeout(() => {
      listenerTimers.delete(agentId);
      syncAgentDelivery(agentId);
      scheduleListenerCheck(agentId);
    }, delay);
    t.unref?.();
    listenerTimers.set(agentId, t);
  };
  // 推送租约：ack 前挂掉/断线，超过这个时间任务重新可被 claim（默认 120s，可 env 覆盖）。
  const PUSH_LEASE_MS = Math.max(1000, Number(process.env.MESH_PUSH_LEASE_MS) || 120_000);
  const byStable = new Map(); // stableId -> agentId（回执路由把 stableId 解析成注册表键）

  const router = createNodeRouter({
    onPing: (send) => {
      const owned = sendOwners.get(send);
      if (owned) {
        for (const agentId of owned) heartbeatAgentRuntime(agentId);
      }
      const listened = sendListeners.get(send);
      if (listened) {
        const now = Date.now();
        for (const key of listened) {
          const idx = key.indexOf("\0");
          if (idx <= 0) continue;
          const agentId = key.slice(0, idx);
          const holderId = key.slice(idx + 1);
          const entry = listeners.get(agentId)?.get(holderId);
          if (entry) {
            entry.expiresAt = Math.max(entry.expiresAt, now + 20_000);
            heartbeatAgentRuntime(agentId);
            scheduleListenerCheck(agentId);
          }
        }
      }
    },
    onListen: (agentId, { holderId = "default", ttlMs = 20_000, persistent = false, passive = false } = {}, send, ctx) => {
      const now = Date.now();
      const expiresAt = now + Math.max(500, Number(ttlMs) || 20_000);
      const m = listeners.get(agentId) ?? new Map();
      const prev = m.get(holderId);
      if (prev?.send && prev.send !== send) detachListenerSocket(agentId, holderId, prev.send);
      const entry = persistent && typeof send === "function"
        ? { expiresAt, send, isOpen: ctx?.isOpen ?? (() => true), passive: Boolean(passive) }
        : { expiresAt, passive: Boolean(passive) };
      m.set(holderId, entry);
      listeners.set(agentId, m);
      if (entry.send) {
        const set = sendListeners.get(entry.send) ?? new Set();
        set.add(`${agentId}\0${holderId}`);
        sendListeners.set(entry.send, set);
      }
      if (!passive) syncAgentDelivery(agentId);
      scheduleListenerCheck(agentId);
      return { active: hasLiveListener(agentId), holders: m.size, expiresAt };
    },
    onUnlisten: (agentId, { holderId = "default", graceMs = 0 } = {}, send) => {
      const m = listeners.get(agentId);
      if (m) {
        const prev = m.get(holderId);
        if (prev?.send) detachListenerSocket(agentId, holderId, prev.send);
        if (send && send !== prev?.send) detachListenerSocket(agentId, holderId, send);
        if (graceMs > 0) {
          m.set(holderId, { expiresAt: Date.now() + Math.min(60_000, graceMs) });
        } else {
          m.delete(holderId);
          if (!m.size) listeners.delete(agentId);
        }
      }
      syncAgentDelivery(agentId);
      scheduleListenerCheck(agentId);
      return { active: hasLiveListener(agentId) };
    },
    onRegister: (entry, delivery, send, ctx) => {
      const curConn = conns.get(entry.agentId);
      const hasLivePush = connIsOpen(curConn);
      if (curConn && !hasLivePush) dropConn(entry.agentId, curConn.send);
      const listening = !hasLivePush && hasLiveListener(entry.agentId);

      let nextEntry = entry;
      if (delivery === "push" && typeof send === "function") {
        // 新 push 连接接管该 agent：清理旧映射，记录新 socket 所有权。
        dropConn(entry.agentId);
        conns.set(entry.agentId, { send, isOpen: ctx?.isOpen ?? (() => true) });
        const owned = sendOwners.get(send) ?? new Set();
        owned.add(entry.agentId);
        sendOwners.set(send, owned);
        nextEntry = { ...entry, delivery: "push", presence: entry.presence || "connected" };
      } else if (hasLivePush || listening) {
        // 已有活跃 push 连接或定时任务/waiter 监听器时，standby/poll 心跳
        // 不能把在线唤醒能力覆盖或降级成 standby/poll。
        const existing = currentAgents().find(
          (a) => a.agentId === entry.agentId || (entry.stableId && a.stableId === entry.stableId),
        );
        nextEntry = {
          ...entry,
          delivery: hasLivePush ? "push" : "hook",
          presence: "connected",
          tier: existing?.tier === "full" ? "full" : entry.tier,
          wakeLevel: Math.max(Number(existing?.wakeLevel) || 1, Number(entry.wakeLevel) || 1, 3),
          ...(entry.health ?? existing?.health ? { health: entry.health ?? existing.health } : {}),
        };
      } else {
        nextEntry = { ...entry, delivery: entry.delivery || "poll" };
      }

      // 写进**模块级缓存**（currentAgents），discovery 名片读的正是它 —— 否则
      // 客户端注册进来了、名片里却看不到（之前就是这里各维护一份，漏了）。
      registerAgentRuntime(nextEntry);
      // 落盘：节点重启后注册表不会空（客户端未必会自动重注册）。失败不影响注册。
      try {
        onAgentsChanged?.(currentAgents());
      } catch {
        /* 落盘失败只影响重启恢复，不影响本次运行 */
      }
      // 稳定身份映射：stableId（回执路由用的）→ agentId（注册表/pending 键）。
      // 名字可改、stableId 不可改，回执靠 stableId 精确定位到"到底哪个 agent"。
      byStable.set(nextEntry.stableId, nextEntry.agentId);
    },
    onClaim: (agentId, { ids = [], leaseMs = 5 * 60_000, by = "", maxAgeMs = 0 } = {}) => {
      const now = Date.now();
      const live = liveClaims(agentId, now);
      const want = new Set((Array.isArray(ids) ? ids : []).map(String));
      const out = (pending.get(agentId) ?? []).filter((t) => {
        const id = String(t?.id ?? "");
        if (live.has(id)) return false; // 已被别人认领且未过期
        if (want.size && !want.has(id)) return false;
        if (!want.size && Number(t?._syncWaitUntil) > now) return false; // 同步 waitForReply 正在等，不让后台 drainQueue 抢走
        if (maxAgeMs > 0) {
          const at = Date.parse(String(t?.receivedAt ?? ""));
          if (Number.isFinite(at) && now - at < maxAgeMs) return false; // 太新，留给实时消费者
        }
        return true;
      });
      if (out.length) {
        const m = claims.get(agentId) ?? new Map();
        for (const t of out) m.set(String(t?.id ?? ""), { until: now + Math.max(1000, Number(leaseMs) || 300_000), by: String(by || "") });
        claims.set(agentId, m);
        log(`收件箱被认领：agent=${agentId} n=${out.length} ids=${out.map((t) => t?.id ?? "(no-id)").join(",")} lease=${leaseMs}ms`);
      }
      return out;
    },
    onPoll: (agentId, { peek = false } = {}) => {
      const q = available(agentId);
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
      const m = claims.get(agentId);
      if (m) {
        for (const id of drop) m.delete(id);
        if (!m.size) claims.delete(agentId);
      }
      const removed = q.length - kept.length;
      if (kept.length) pending.set(agentId, kept);
      else pending.delete(agentId);
      changed();
      return removed;
    },
  });

  const server = startUdsServer({
    socketPath,
    onMessage: router,
    onClose: ({ send }) => {
      const owned = sendOwners.get(send);
      if (owned) {
        for (const agentId of [...owned]) {
          if (dropConn(agentId, send)) {
            // 长连接断开：若有活跃监听器则保留 hook，否则回落 poll/standby。
            syncAgentDelivery(agentId);
          }
        }
      }
      const listened = sendListeners.get(send);
      if (listened) {
        sendListeners.delete(send);
        const touched = new Set();
        for (const key of listened) {
          const idx = key.indexOf("\0");
          if (idx <= 0) continue;
          const agentId = key.slice(0, idx);
          const holderId = key.slice(idx + 1);
          const m = listeners.get(agentId);
          if (m) {
            const cur = m.get(holderId);
            if (!cur || !cur.send || cur.send === send) {
              m.delete(holderId);
              if (!m.size) listeners.delete(agentId);
              touched.add(agentId);
            }
          }
        }
        for (const agentId of touched) scheduleListenerCheck(agentId);
      }
    },
    log,
  });
  /** 给所有保持 push 连接的客户端广播一帧（如 peers-changed）。 */
  const broadcast = (frame) => {
    for (const [agentId, conn] of [...conns.entries()]) {
      if (!connIsOpen(conn)) {
        dropConn(agentId, conn.send);
        patchAgentRuntime(agentId, { delivery: "poll", presence: "standby" });
        continue;
      }
      try { conn.send(frame); } catch { /* 单条连接挂了不影响其它 */ }
    }
  };

  return {
    socketPath,
    broadcast,
    /** 节点收到一条要交给某 agent 的入站任务：能推就推，不能或 queueOnly 时进 pending。 */
    enqueue(id, task, { queueOnly = false } = {}) {
      // id 可能是 stableId（回执路由用）或 agentId（旧调用）；统一解析成 agentId。
      const agentId = byStable.get(id) ?? id;
      const conn = conns.get(agentId);
      if (conn && !connIsOpen(conn)) {
        dropConn(agentId, conn.send);
        patchAgentRuntime(agentId, { delivery: "poll", presence: "standby" });
      }
      const storedTask = queueOnly ? { ...task, _syncWaitUntil: Date.now() + 60_000 } : task;
      const liveConn = queueOnly ? null : conns.get(agentId);
      if (liveConn) {
        // 队列仍是事实来源：推送前先入 pending 并打一个**短租约**。
        //   · 桥收到 → ack → 从 pending 删掉；
        //   · 桥在 ack 前挂掉 → 租约到期，任务重新对 claim 可见（不丢）；
        //   · 租约期内 fallback claim 看不到它（不重复推送）。
        pending.set(agentId, [...(pending.get(agentId) ?? []), storedTask]);
        const m = claims.get(agentId) ?? new Map();
        m.set(String(task?.id ?? ""), { until: Date.now() + PUSH_LEASE_MS, by: "push" });
        claims.set(agentId, m);
        changed();
        try {
          liveConn.send({ type: "deliver", task: storedTask });
          return "pushed"; // 对方保持连接：已实时送达
        } catch {
          dropConn(agentId, liveConn.send);
          patchAgentRuntime(agentId, { delivery: "poll", presence: "standby" });
          return "queued";
        }
      }
      pending.set(agentId, [...(pending.get(agentId) ?? []), storedTask]);
      changed();
      const liveM = pruneListeners(agentId);
      if (liveM && liveM.size > 0) {
        const wakeFrame = {
          type: "wakeup",
          agentId,
          taskId: String(task?.id ?? ""),
          ...(task?.answers ? { answers: String(task.answers) } : {}),
        };
        let hasActive = false;
        for (const entry of liveM.values()) {
          if (!entry) continue;
          if (!entry.passive) hasActive = true;
          if (queueOnly && !entry.passive) continue;
          if (entry.send && connIsOpen(entry)) {
            try { entry.send(wakeFrame); } catch { /* ignore */ }
          }
        }
        if (!queueOnly && hasActive) return "hook"; // 定时任务 / waiter 实时监听在线：立即唤醒并在队列待取
      }
      return "queued"; // 只能等对方主动拉取（MCP 客户端就是这种）
    },
    activeListeners: (agentId) => {
      const countActive = (m) => {
        if (!m) return 0;
        let n = 0;
        for (const e of m.values()) if (e && !e.passive) n += 1;
        return n;
      };
      if (agentId) return countActive(pruneListeners(agentId));
      const out = {};
      for (const id of [...listeners.keys()]) {
        const n = countActive(pruneListeners(id));
        if (n > 0) out[id] = n;
      }
      return out;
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
    close: () => {
      for (const t of listenerTimers.values()) clearTimeout(t);
      listenerTimers.clear();
      return server.close();
    },
  };
}
