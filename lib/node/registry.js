/**
 * 本机 agent 注册表 —— 纯函数，便于单测。
 *
 * "一机一节点"里，节点是唯一对外监听者，本机的 CC、Codex、DSH 等 agent 都是
 * 挂在它下面的**本地客户端**。这个模块维护"节点上有哪些 agent、各自什么状态"。
 *
 * 建模（方案 PDF 第 3 节）：
 *   agentId   = `kind:scope`（如 `claude-code:proj-x`），注册幂等键；
 *   wakeLevel = 1(L1 收件箱) / 2(L2 hook-pull) / 3(L3 自动唤醒)；
 *   sessionId = 会话绑定：同一 agentId 重新注册 = 重启，**保留**会话不换上下文；
 *   status    = idle / busy（显式），offline（由心跳超时**推导**）。
 *
 * 全部纯函数：入列表、出新列表，不改入参。这样"注册幂等 / 心跳 / 离线 / 默认
 * agent 选择"这些安全无关但容易写错的规则都有断言盯着。
 */

/** 把一条注册申请归一化成安全的 agent 记录；坏数据返回 null。 */
export function normalizeAgent(entry, now = new Date().toISOString()) {
  if (!entry || typeof entry !== "object") return null;
  const agentId = String(entry.agentId ?? "").trim();
  const kind = String(entry.kind ?? "").trim();
  if (!agentId || !kind) return null;
  const wake = entry.wake && typeof entry.wake === "object" ? entry.wake : {};
  const wl = Number(entry.wakeLevel);
  const wakeLevel = wl === 2 || wl === 3 ? wl : 1; // 非法档位回落 L1，不猜
  return {
    agentId,
    kind,
    workspace: String(entry.workspace ?? ""),
    wake: {
      mode: String(wake.mode ?? "inbox"),
      cmd: String(wake.cmd ?? ""),
      args: Array.isArray(wake.args) ? wake.args.map((x) => String(x)) : [],
      timeoutMs: Number(wake.timeoutMs) > 0 ? Number(wake.timeoutMs) : 900000,
      concurrency: Number(wake.concurrency) > 0 ? Number(wake.concurrency) : 1,
    },
    wakeLevel,
    sessionId: entry.sessionId != null ? String(entry.sessionId) : null,
    registeredAt: entry.registeredAt ?? now,
    lastSeenAt: entry.lastSeenAt ?? now,
    status: entry.status === "busy" ? "busy" : "idle",
  };
}

/**
 * 注册 / 更新一个 agent。同一 agentId 再注册 = 重启：不产生重复记录，保留会话
 * 绑定（sessionId）与最早注册时间，只更新唤醒参数、档位与心跳。
 */
export function registerAgent(agents, entry, now = new Date().toISOString()) {
  const list = Array.isArray(agents) ? agents : [];
  const normalized = normalizeAgent(entry, now);
  if (!normalized) return list;
  const existing = list.find((a) => a.agentId === normalized.agentId);
  if (!existing) {
    return [...list, { ...normalized, registeredAt: now, lastSeenAt: now }];
  }
  return list.map((a) =>
    a.agentId === normalized.agentId
      ? {
          ...normalized,
          sessionId: a.sessionId ?? normalized.sessionId,
          registeredAt: a.registeredAt,
          lastSeenAt: now,
          status: normalized.status,
        }
      : a,
  );
}

/** 心跳：更新 lastSeenAt；不认识的 agentId 不动列表。 */
export function heartbeatAgent(agents, agentId, now = new Date().toISOString()) {
  return (Array.isArray(agents) ? agents : []).map((a) =>
    a.agentId === agentId ? { ...a, lastSeenAt: now } : a,
  );
}

/** 显式改状态（idle / busy / offline）。 */
export function setAgentStatus(agents, agentId, status, now = new Date().toISOString()) {
  const s = status === "busy" || status === "offline" ? status : "idle";
  return (Array.isArray(agents) ? agents : []).map((a) =>
    a.agentId === agentId ? { ...a, status: s, lastSeenAt: now } : a,
  );
}

/** 当前状态：超时没心跳 = offline（由 lastSeenAt 推导），否则返回显式 idle/busy。 */
export function agentStatus(agent, now = new Date().toISOString(), ttlMs = 20000) {
  if (!agent) return "offline";
  const last = Date.parse(agent.lastSeenAt);
  const n = Date.parse(now);
  if (Number.isFinite(last) && Number.isFinite(n) && n - last > ttlMs) return "offline";
  return agent.status === "busy" ? "busy" : "idle";
}

/** 把超时没心跳的 agent 在列表里标成 offline（供直接读 `.status` 的调用方）。 */
export function pruneOffline(agents, now = new Date().toISOString(), ttlMs = 20000) {
  return (Array.isArray(agents) ? agents : []).map((a) =>
    agentStatus(a, now, ttlMs) === "offline" ? { ...a, status: "offline" } : a,
  );
}

/**
 * 默认 agent 选择（方案 PDF 第 3 节）：
 *   显式配置的 agentId → 有 dsh 就选 dsh → 档位最高、注册最早。
 * `waitingUser`：选中的是 L1（收件箱，无法自动唤醒）时为 true —— 任务仍接受，
 * 但状态标 waiting-user。
 *
 * @returns {{agentId: string|null, waitingUser: boolean}}
 */
export function selectDefaultAgent(agents, { explicit = "", preferKind = "" } = {}) {
  const list = (Array.isArray(agents) ? agents : []).filter((a) => a && a.agentId);
  const online = list.filter((a) => a.status !== "offline");
  const done = (hit) => ({ agentId: hit.agentId, waitingUser: Number(hit.wakeLevel) === 1 });

  const ex = String(explicit ?? "").trim();
  if (ex) {
    const hit = online.find((a) => a.agentId === ex) ?? list.find((a) => a.agentId === ex);
    return hit ? done(hit) : { agentId: null, waitingUser: false };
  }
  const pk = String(preferKind ?? "").trim();
  if (pk) {
    const hit = online.find((a) => a.kind === pk);
    if (hit) return done(hit);
  }
  const best = [...online].sort(
    (a, b) => Number(b.wakeLevel) - Number(a.wakeLevel) || Date.parse(a.registeredAt) - Date.parse(b.registeredAt),
  )[0];
  return best ? done(best) : { agentId: null, waitingUser: false };
}
