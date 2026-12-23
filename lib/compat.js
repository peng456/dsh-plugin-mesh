/**
 * 对端兼容级：根据**对方报上来的东西**判断它能接什么，而不是只看版本号。
 *
 * 依据（字段存在即新）：
 *   · endpoints 表 —— 新版名片才有（多通道）；老版只有 host/port；
 *   · agents 数组 —— 新版才有（多 agent 寻址）；老版没有。
 *
 * 两样都没有 = legacy（0.5.27 及更早，含手机端老节点）。
 * 只看 version 不可靠：手机端/自编译版本号可能乱，字段才是能力事实。
 */
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ""));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function olderThan(v, ref) {
  const a = parseVersion(v);
  if (!a) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== ref[i]) return a[i] < ref[i];
  }
  return false;
}

export function peerCompat(peer) {
  const endpoints = peer?.endpoints && typeof peer.endpoints === "object" ? Object.keys(peer.endpoints).length : 0;
  const agents = Array.isArray(peer?.agents) ? peer.agents.filter((a) => a && a.agentId) : [];
  // legacy 的两个依据：
  //   1) 字段：没有 endpoints/agents（老名片）；
  //   2) 版本：明确早于 0.5.28（多 agent 协议从 0.5.28 起）。
  // 版本缺失/解析不了 → 不当 legacy（宁可多带字段，老端会忽略）。
  const legacy = (endpoints === 0 || agents.length === 0) && olderThan(peer?.version, [0, 5, 28]);
  return {
    level: legacy ? "legacy" : "modern",
    legacy,
    version: String(peer?.version ?? ""),
    agents,
    endpoints,
  };
}

/** 老对端不认识的字段：发出去前剥掉，避免触发它们的严格校验/日志噪音。 */
// 只剥**老端可能不认识会报错**的寻址字段。会话/回执相关（fromSessionId/originSession/
// workspace）老端即使不认识也只是忽略，剥掉反而会丢"回执落回原会话"的能力（实测回归）。
const MODERN_ONLY_FIELDS = ["toAgent", "toSessionId", "fromTurnId", "newSession"];

/**
 * 按对端兼容级裁剪**出站**任务。
 * @returns {{input: object, stripped: string[], level: "legacy"|"modern"}}
 */
export function outboundForPeer(peer, input = {}) {
  const c = peerCompat(peer);
  if (!c.legacy) return { input, stripped: [], level: c.level };
  const out = { ...input };
  const stripped = [];
  for (const k of MODERN_ONLY_FIELDS) {
    if (k in out) {
      delete out[k];
      stripped.push(k);
    }
  }
  return { input: out, stripped, level: c.level };
}

/**
 * 按对端兼容级解释**入站**消息：老对端不报 agents/toAgent，
 * 回执/任务都按"默认 agent"处理，不能因为缺字段就拒绝。
 */
export function inboundFromPeer(payload = {}, fallbackAgent = "dsh:default") {
  const toAgent = String(payload?.toAgent ?? "").trim() || fallbackAgent;
  const proto = String(payload?.proto ?? payload?.v ?? "");
  const legacy = !String(payload?.fromAgent ?? "").trim() && !String(payload?.fromSessionId ?? "").trim();
  return { toAgent, legacy, proto };
}

/**
 * 给"看不到 agent"的老对端补一个**默认 agent** 的展示项。
 * 老端（0.5.27 等）不上报 agents，界面/agent 列表里就一台空节点 —— 用户会觉得
 * "看不到它"。实际它的默认 agent 就是 dsh:default（派发会自动落到那里）。
 * 只在展示层补；发出去时仍按 legacy 规则裁掉 toAgent。
 */
export function withDefaultAgent(peer) {
  const agents = Array.isArray(peer?.agents) ? peer.agents : [];
  if (agents.length) return peer;
  return {
    ...peer,
    agents: [
      {
        agentId: "dsh:default",
        kind: "dsh",
        label: "默认 agent（旧版对端）",
        status: "idle",
        wakeLevel: 3,
        presence: "connected",
        delivery: "push",
      },
    ],
    legacyAgentDefault: true,
  };
}
