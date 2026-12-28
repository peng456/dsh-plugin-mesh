/**
 * 本地客户端：连到本机节点，把"我是谁、我能干什么"注册上去。
 *
 * "一机一节点"里，本机的 CC/Codex/DSH 都是节点下面的**客户端**。它们不监听任何
 * 端口，只通过 UDS 和节点说话。这个模块是客户端侧的第一步：注册。
 *
 * 后续（路由翻转那一步）会在这里加"派任务/收结果"，那时客户端才真正具备
 * 完整能力；现在先把注册这条自洽、可测的链路立起来（见 _selftest-uds.mjs）。
 */
import { udsConnect, udsRequest } from "./uds-channel.js";
import { readNodeManifest, readNodeManifestFrom } from "./manifest.js";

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
export async function connectAsClient({ meshRoot, dshHome = "", profileDir = "", agent, timeoutMs = 5000, now = Date.now() }) {
  // 机器级清单优先（一机一节点）；meshRoot 是旧版按 profile 写的兼容路径。
  const manifest = readNodeManifestFrom({ dshHome, profileDir, meshRoot, now }) ?? readNodeManifest({ meshRoot, now });
  if (!manifest) {
    throw new Error("本机没有可用的 mesh 节点（manifest 缺失或已过期）");
  }
  const res = await registerWithNode({ socketPath: manifest.socketPath, agent, timeoutMs });
  return { manifest, ...res };
}

/** 对端列表（只读）：MCP resources 用。 */
export async function listPeers({ socketPath, timeoutMs = 5000 }) {
  const info = await listPeersInfo({ socketPath, timeoutMs });
  return info.peers;
}

/** 对端 + 本机 agent 信息（交互模糊匹配用）。 */
export async function listPeersInfo({ socketPath, timeoutMs = 5000 }) {
  const res = await udsRequest({ socketPath, message: { type: "peers" }, timeoutMs });
  if (!res || res.ok !== true) throw new Error(`读取对端列表失败：${res?.error ?? "无响应"}`);
  return {
    peers: Array.isArray(res.peers) ? res.peers : [],
    self: res.self ?? null,
  };
}

/** 工作台快照（与 DSH 面板同源）：给 MCP 资源 / Artifacts 用。 */
export async function getWorkbench({ socketPath, timeoutMs = 5000 }) {
  const res = await udsRequest({ socketPath, message: { type: "workbench" }, timeoutMs });
  if (!res || res.ok !== true) throw new Error(`读取工作台失败：${res?.error ?? "无响应"}`);
  return res.data ?? {};
}

/** 拉取该 agent 的收件箱（节点已投递的入站任务），拉过即清。 */
export async function pollTasks({ socketPath, agentId, peek = false, timeoutMs = 5000 }) {
  const res = await udsRequest({ socketPath, message: { type: "poll", agentId, ...(peek ? { peek: true } : {}) }, timeoutMs });
  if (!res || res.ok !== true) {
    throw new Error(`拉取收件箱失败：${res?.error ?? "无响应"}`);
  }
  return Array.isArray(res.tasks) ? res.tasks : [];
}

/** 认领（删除）指定 id 的收件箱消息；返回删除条数。 */
/**
 * 认领消息（带租约）：其它消费者在租约期内看不到它们；处理完用 ackTasks 收敛。
 * @param {{socketPath: string, agentId: string, ids?: string[], leaseMs?: number, maxAgeMs?: number, by?: string, timeoutMs?: number}} input
 */
export async function claimTasks({ socketPath, agentId, ids = [], leaseMs = 300_000, maxAgeMs = 0, by = "", timeoutMs = 5000 }) {
  const ack = await udsRequest({
    socketPath,
    timeoutMs,
    message: { type: "claim", agentId, ids, leaseMs, maxAgeMs, by },
  });
  if (!ack || ack.ok === false) throw new Error(`认领失败：${ack?.error ?? "节点无响应"}`);
  return Array.isArray(ack.tasks) ? ack.tasks : [];
}

export async function ackTasks({ socketPath, agentId, ids, timeoutMs = 5000 }) {
  const res = await udsRequest({ socketPath, message: { type: "ack", agentId, ids }, timeoutMs });
  if (!res || res.ok !== true) throw new Error(`认领失败：${res?.error ?? "无响应"}`);
  return Number(res.removed) || 0;
}

/** 短连接续约收件箱监听器（listen / unlisten），供无长连接场景切换/优雅退场。 */
export async function listenInbox({ socketPath, agentId, holderId = "default", ttlMs = 20_000, timeoutMs = 5000 }) {
  const res = await udsRequest({
    socketPath,
    message: { type: "listen", agentId, holderId, ttlMs, persistent: false },
    timeoutMs,
  });
  if (!res || res.ok !== true) throw new Error(`监听注册失败：${res?.error ?? "无响应"}`);
  return res;
}

export async function unlistenInbox({ socketPath, agentId, holderId = "default", graceMs = 0, timeoutMs = 3000 }) {
  const res = await udsRequest({
    socketPath,
    message: { type: "unlisten", agentId, holderId, graceMs },
    timeoutMs,
  });
  if (!res || res.ok !== true) throw new Error(`取消监听失败：${res?.error ?? "无响应"}`);
  return res;
}

/**
 * 打开持久的收件箱监听连接：节点据此实时判定该 agent 处于全双工唤醒态（delivery=hook）；
 * 一旦进程退出/断连或调用 stop({ graceMs: 0 })，节点会实时降级回 standby/poll。
 */
export async function openInboxListener({
  socketPath,
  agentId,
  holderId = `wait-${process.pid}`,
  ttlMs = 20_000,
  passive = false,
  onWakeup = null,
  onClose = null,
  timeoutMs = 5000,
}) {
  let closed = false;
  const conn = await udsConnect({
    socketPath,
    timeoutMs,
    onMessage: (msg) => {
      if (msg?.type === "wakeup") onWakeup?.(msg);
    },
    onClose: () => {
      closed = true;
      onClose?.();
    },
  });
  const passiveField = passive ? { passive: true } : {};
  conn.send({ type: "listen", agentId, holderId, ttlMs, persistent: true, ...passiveField });
  return {
    renew: (nextTtl = ttlMs) => {
      if (!closed) conn.send({ type: "listen", agentId, holderId, ttlMs: nextTtl, persistent: true, ...passiveField });
    },
    stop: async ({ graceMs = 0 } = {}) => {
      if (!closed) {
        try {
          if (graceMs > 0) {
            await unlistenInbox({ socketPath, agentId, holderId, graceMs, timeoutMs: 1500 }).catch(() => {});
          } else {
            conn.send({ type: "unlisten", agentId, holderId, graceMs: 0 });
          }
        } finally {
          closed = true;
          conn.close();
        }
      } else if (graceMs > 0) {
        await unlistenInbox({ socketPath, agentId, holderId, graceMs, timeoutMs: 1500 }).catch(() => {});
      }
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * **阻塞式派发**：派一条任务给对端，然后轮询本机节点，直到拿到这条任务的对端
 * 回执（`answers` 指回本任务 id）为止，或超时。
 *
 * 这是 CC/Codex 桌面端要的"同步调用"语义：agent 调 `mesh_run` 就当场拿到结果，
 * 不用自己再去拉一次收件箱。
 *
 * @param {{socketPath: string, agentId: string, stableId: string, peer: string,
 *          task: string, thread?: string, noWake?: boolean, timeoutMs?: number, pollMs?: number}} input
 * @returns {Promise<object>} 对端回执；超时返回 `{timedOut:true, taskId, note}`
 */
export async function dispatchAndWait({
  socketPath,
  agentId,
  stableId,
  peer,
  task,
  thread = "",
  noWake = false,
  toAgent = "",
  sender = null,
  // 会话级寻址：from=产生消息的会话，to=对端要投递到的会话，answers=在回答哪条任务
  fromSessionId = "",
  toSessionId = "",
  fromTurnId = "",
  answers = "",
  newSession = false,
  timeoutMs = 300_000,
  pollMs = 350,
  onProgress = null,
}) {
  const ack = await dispatchTask({
    socketPath,
    stableId,
    peer,
    task,
    thread,
    noWake,
    toAgent,
    sender,
    fromSessionId,
    toSessionId,
    fromTurnId,
    answers,
    newSession,
    syncWait: true,
  });
  const taskId = ack.id;
  // 这条本身就是回执（answers）：节点已经把它投给发起方，不会再回第二份。
  // 若不在这里返回，就会掉进 waitForReply 空等满 5 分钟（CC 侧实测卡住 4m48s）。
  if (ack.answered === true) {
    return { answered: true, taskId, note: "回执已送达发起方：这是回执本身，不会再收到第二份回执" };
  }
  // 目标只能主动拉取（MCP 客户端）：不会自动执行、也不会自动回执。别空等到超时 ——
  // 立刻如实返回，让调用方告诉用户去那边拉收件箱。
  if (ack.delivery === "queued") {
    return {
      queued: true,
      taskId,
      note: "已放入目标 agent 的收件箱：它只能主动拉取（在那边说『看下 mesh_inbox』才会执行），不会自动回执",
    };
  }
  // 本机 dsh（delegate）：已唤醒一个 DSH 会话处理，回复会出现在那台机器的对话里，
  // 不会通过 mesh 回执 —— 同样不必空等。
  if (ack.delivery === "woken") {
    if (ack.repliesViaMesh === true) {
      // DSH 会被提示用 answers 回执 → 与普通派发一样**阻塞等回执**。
      return await waitForReply({ socketPath, agentId, taskId, timeoutMs, pollMs, onProgress });
    }
    return {
      woken: true,
      taskId,
      repliesViaMesh: false,
      note: "已交给本机 DSH 会话处理：回复会出现在那台机器的对话里，不会通过 mesh 回执",
    };
  }
  // 对端把它挂成「待确认」：等它点允许之前**不会有回执**。别傻等到超时 ——
  // 立刻如实返回，让用户知道球在对方那边（这是最常见的"以为卡住"场景）。
  if (ack.pendingApproval === true) {
    return {
      pendingApproval: true,
      taskId,
      note: "对端还没允许这台机器：任务已送达，等对方在面板点「允许」后才会执行；之后用 mesh_inbox 或 mesh_wait 取结果",
    };
  }
  return await waitForReply({ socketPath, agentId, taskId, timeoutMs, pollMs, onProgress });
}

/**
 * 只派发、不等回执（`wait:false`）。返回 `{ id, status, pendingApproval? }`。
 * 长任务（构建/安装）用这条，配合 `waitForReply` 分段等。
 */
export async function dispatchTask({
  socketPath,
  stableId,
  peer,
  task,
  thread = "",
  noWake = false,
  toAgent = "",
  sender = null,
  fromSessionId = "",
  toSessionId = "",
  fromTurnId = "",
  answers = "",
  newSession = false,
  syncWait = false,
}) {
  const ack = await udsRequest({
    socketPath,
    message: {
      type: "task",
      task: {
        peer,
        task,
        thread,
        noWake,
        fromAgent: stableId,
        toAgent,
        ...(sender ? { sender } : {}),
        ...(fromSessionId ? { fromSessionId } : {}),
        ...(toSessionId ? { toSessionId } : {}),
        ...(fromTurnId ? { fromTurnId } : {}),
        ...(answers ? { answers } : {}),
        ...(newSession === true ? { newSession: true } : {}),
        ...(syncWait === true ? { syncWait: true } : {}),
      },
    },
  });
  if (ack?.type !== "task-ack" || !ack?.result?.ok) {
    throw new Error(`派发失败：${ack?.result?.error ?? ack?.error ?? "无响应"}`);
  }
  const r = ack.result;
  return {
    id: r.id,
    status: r.status,
    pendingApproval: r.pendingApproval === true,
    delivery: r.delivery ?? "",
    repliesViaMesh: r.repliesViaMesh === true,
    answered: r.answered === true,
    agentCompatNote: r.agentCompatNote ?? "",
    result: r,
  };
}

/**
 * 等某条已派发任务的回执（可按 id 分段等待）。超时返回 `{timedOut:true}`。
 *
 * @param {{socketPath: string, agentId: string, taskId: string, timeoutMs?: number, pollMs?: number}} input
 */
export async function waitForReply({ socketPath, agentId, taskId, timeoutMs = 120_000, pollMs = 1000, onProgress = null }) {
  const deadline = Date.now() + timeoutMs;
  const startedAt = Date.now();
  const wantTaskId = String(taskId);
  let polls = 0;
  let wakeResolve = null;
  let pendingWake = false;
  const triggerWake = () => {
    if (wakeResolve) {
      const fn = wakeResolve;
      wakeResolve = null;
      fn();
    } else {
      pendingWake = true;
    }
  };
  // 打开被动 UDS 监听（passive: true）：回执入队瞬间（<5ms）收到 wakeup 立即取回，
  // 消除 pollMs 轮询尾延迟，且绝不改动 poll agent 的 presence/delivery 状态。
  const listener = await openInboxListener({
    socketPath,
    agentId,
    holderId: `reply-${process.pid}-${wantTaskId}`,
    ttlMs: 25_000,
    passive: true,
    onWakeup: (msg) => {
      const ans = String(msg?.answers ?? "").trim();
      if (!ans || ans === wantTaskId) triggerWake();
    },
  }).catch(() => null);
  let lastRenewAt = Date.now();
  try {
    while (Date.now() < deadline) {
      pendingWake = false;
      // **必须 peek**：阻塞等回执期间，收件箱里可能还有别人刚派来的任务。
      // 用非 peek 的 poll 会把整箱取走，只挑 answers 命中的那条，其余消息就
      // 静默丢了（真机事故：DSH 派给 CC_desktop_code 的消息被正在等回执的
      // waitForReply 吃掉，定时任务随后 peek 什么都看不到）。
      const pending = await pollTasks({ socketPath, agentId, peek: true });
      const reply = pending.find((t) => String(t?.answers ?? "").trim() === wantTaskId);
      if (reply) {
        // 只认领这一条，其它消息留在收件箱。
        if (reply.id) {
          try {
            await ackTasks({ socketPath, agentId, ids: [String(reply.id)] });
          } catch {
            /* 认领失败只影响下次重复看到，不影响本次结果 */
          }
        }
        return reply;
      }
      polls += 1;
      try {
        onProgress?.(Math.round((Date.now() - startedAt) / 1000), polls);
      } catch {
        /* 进度回调失败不影响等待 */
      }
      if (listener && Date.now() - lastRenewAt >= 10_000) {
        listener.renew(25_000);
        lastRenewAt = Date.now();
      }
      const remain = deadline - Date.now();
      if (remain <= 0) break;
      if (pendingWake) continue;
      const fallbackMs = listener ? Math.min(Math.max(Number(pollMs) || 1000, 500), 1500) : Math.max(50, Number(pollMs) || 350);
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (wakeResolve === onWake) wakeResolve = null;
          resolve();
        }, Math.min(fallbackMs, remain));
        const onWake = () => {
          clearTimeout(timer);
          resolve();
        };
        wakeResolve = onWake;
      });
    }
    return { timedOut: true, taskId, note: "等回执超时，稍后可用 mesh_inbox 或 mesh_wait 再查" };
  } finally {
    await listener?.stop({ graceMs: 0 }).catch(() => {});
  }
}
