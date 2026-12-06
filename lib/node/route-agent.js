/**
 * 入站任务按 agent 分发 —— 纯函数，便于单测。
 *
 * 背景：一台机器上的节点下有多个 agent（dsh、claude-code、codex…）。对端可以
 * 在任务里写 `toAgent` 指定交给哪个；不写就交给 dsh（与低版本对端兼容）。
 *
 * 规则（与方案 PDF 一致）：
 *   · 没写 toAgent            → dsh（缺省；低版本对端就是这样）
 *   · 命中某个 agent          → 按 kind 分流：dsh 走原唤醒路径，其余进客户端
 *                               队列（poll / push）
 *   · 写了但本机没有这个 agent → **报错并列出候选**，绝不回落到 dsh（不猜）
 *
 * 匹配同时认 agentId（名字）和 stableId（持久 UUID）—— 名字可改，stableId 不可改。
 */

/**
 * @param {Array} agents 本机注册表（currentAgents()）
 * @param {{toAgent?: string}} input
 * @returns {{target: "dsh"} | {target: "client", agentId: string, waitingUser: boolean}
 *          | {target: "none", error: string, candidates: string[]}}
 */
export function resolveInboundAgent(agents, { toAgent = "" } = {}) {
  const want = String(toAgent ?? "").trim();
  if (!want) return { target: "dsh" };
  const list = (Array.isArray(agents) ? agents : []).filter((a) => a && a.agentId);
  // 也认显示名（agentType，如 CC_desktop）—— @ 里插入的就是它。
  const hit = list.find((a) => a.stableId === want || a.agentId === want || a.label === want);
  if (!hit) {
    return {
      target: "none",
      error: `本机没有 agent「${want}」`,
      candidates: list.map((a) => a.agentId),
    };
  }
  if (hit.kind === "dsh") return { target: "dsh" };
  return {
    target: "client",
    agentId: hit.agentId,
    // L1（只有收件箱、不能自动唤醒）要如实告诉发送方：任务只是排进去了。
    waitingUser: Number(hit.wakeLevel) === 1,
  };
}

/**
 * 这次派发是不是**本机内部**的（agent 互发）？
 *
 * 本机互发不需要任何审批：它们共享同一个节点、同一个用户，信任边界已经在
 * 本机进程内。判据：peer 为空、或写成 `local`、或就是本机机器名。
 */
export function isLocalPeer({ peer = "", selfMachine = "" } = {}) {
  const p = String(peer ?? "").trim().toLowerCase();
  if (!p) return true;
  if (p === "local" || p === "本机" || p === "localhost") return true;
  return !!selfMachine && p === String(selfMachine).trim().toLowerCase();
}

/**
 * 本机派发的目标 agent：按 agentId 或 stableId 精确匹配。
 * 找不到返回 null（调用方要报错并列候选，不猜）。
 */
export function resolveLocalAgent(agents, { agent = "" } = {}) {
  const want = String(agent ?? "").trim();
  if (!want) return null;
  const list = (Array.isArray(agents) ? agents : []).filter((a) => a && a.agentId);
  return list.find((a) => a.agentId === want || a.stableId === want || a.label === want) ?? null;
}

/**
 * 发送方兼容判定：对端名片里有 `agents[]` 才说明它认识 toAgent（P1-3 之后才有）。
 * 没有就提醒"对端版本低，会按它的默认 agent 处理"—— 任务照发，但不假装按 agent
 * 路由成功。
 *
 * @param {object} peer 对端记录
 * @returns {string} 需要记入 outbound 的提示；空串 = 对端支持
 */
export function peerAgentSupportNote(peer) {
  return Array.isArray(peer?.agents) ? "" : "对端版本低（名片无 agents），任务将按对端默认 agent 处理";
}

/**
 * 本机任务的回执该送去哪里 —— 纯函数，便于单测。
 *
 *   · 有真实发起会话（且不等于 agent 身份）→ `session:<id>`：回执注入那个会话；
 *   · 发起方是客户端 agent（CC/Codex）→ 它的 stableId/agentId：进它的收件箱；
 *   · 发起方是 DSH 且没有会话 → `""`：调用方要**唤醒 DSH 会话**投递。
 *     绝不能返回 dsh 的 stableId —— dsh 不轮询收件箱，写进去回执就丢了。
 *
 * 为什么需要：回执依赖 localRoutes（内存态）。进程重启、或旧任务没登记路由时，
 * 不能把回执当成"缺 agent"直接报错拒掉。
 *
 * @param {string} originSession 产生任务的会话 id
 * @param {string} originAgent 产生任务的 agent（stableId 或 agentId）
 * @param {Array} agents 当前注册表（currentAgents()）
 * @returns {string} localRoutes 的值（"" = 唤醒 DSH）
 */
export function localReplyRoute(originSession, originAgent, agents = []) {
  const s = String(originSession ?? "").trim();
  const a = String(originAgent ?? "").trim();
  if (s && s !== a) return `session:${s}`;
  if (!a) return "";
  const hit = (Array.isArray(agents) ? agents : []).find((x) => x && (x.stableId === a || x.agentId === a));
  if (!hit || hit.kind === "dsh") return "";
  return a;
}
