/**
 * 陌生设备第一次派活时的「确认一下」闸门 —— 纯函数，便于单测。
 *
 * 为什么要有它：默认零配置意味着同一网段里任何连得上 45917 的机器都能让本机
 * 开一个 agent 会话跑东西。对"自己家三台电脑"这是方便，对"公司网络 / 合租 /
 * 咖啡厅"就是敞着门。原来的答案是"你去开配对码"，但那是个**设置项**，没人会
 * 主动打开 —— 而恐惧是装之前就有的，不是用完才有的。
 *
 * 所以它默认**开**：配置项 `requireApproval` 默认 true，陌生设备第一次派活 →
 * 本机弹一次确认（HTTP 202 needs-approval）；你点过「允许」之后，这台机器才
 * 不再问你。想回到"零确认"就设 `requireApproval: false`。
 * 配对码（requirePairing）比它更强，开了配对码就说明你已经用共享密钥表达过
 * 信任，不再多问一遍。
 *
 * 规则写在这里而不是埋进 3000 行的 index.js：这是安全相关判定，写错了会
 * "看起来拦住了、实际放行"，而这种错误没人会为它写测试。拆出来，单测它。
 */

/** 一次批准记录最多留多少条：设备是有限的，留太多只会让 state.json 变脏。 */
export const MAX_APPROVED_PEERS = 50;

/**
 * 从一条入站任务里取出"这是谁"。
 *
 * 识别优先级：机器名 > 来源地址。**机器名优先**，因为它稳定、可读，用户在
 * 确认框里看到的就是这个名字；地址只作为兜底（旧版本对端、或机器名没填）。
 *
 * @param {object} task `/mesh/v1/task` 落下来的任务对象
 * @returns {{machine: string, address: string, key: string}}
 */
export function peerOfTask(task = {}) {
  let machine = String(task?.fromMachine || "").trim() || String(task?.from || "").split("/")[0].trim();
  // "unknown" 是旧版本对端没填名字时的占位符，不能当成一台叫 unknown 的机器 ——
  // 否则所有老对端会共用一张信任记录。
  if (machine.toLowerCase() === "unknown") machine = "";
  const address = String(task?.sourceAddress || "").trim();
  return { machine, address, key: (machine || address).toLowerCase() };
}

/** 把磁盘上读出来的批准列表归一化 —— 坏数据不能让闸门炸掉。 */
export function normalizeApproved(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && typeof x === "object")
    .map((x) => ({
      machine: String(x.machine ?? "").trim(),
      address: String(x.address ?? "").trim(),
      at: typeof x.at === "string" ? x.at : "",
    }))
    .filter((x) => x.machine || x.address)
    .slice(-MAX_APPROVED_PEERS);
}

/**
 * 这台设备是否已经被允许过。
 *
 * **有机器名就只认机器名**；没有名字（旧版本对端）才退回地址。
 * 不能"任一命中"：tailnet 反代下多台对端的 sourceAddress 都是 127.0.0.1，
 * 按地址匹配会让允许一台 = 允许全部 —— 闸门形同虚设（本地联调时实测到了）。
 * 机器名大小写不敏感（Windows 上尤其重要）。
 *
 * @param {Array} approved state.json 里的 approvedPeers
 * @param {{machine: string, address: string}} peer peerOfTask 的返回值
 */
export function isApproved(approved, peer) {
  const list = normalizeApproved(approved);
  // 调用方可以只传 {machine, address}，不必先过 peerOfTask；
  // 认不出是谁才返回 false（宁可多问一次，也不默认放行）。
  const machine = String(peer?.machine || "").trim().toLowerCase();
  if (machine && machine !== "unknown") {
    return list.some((x) => x.machine && x.machine.toLowerCase() === machine);
  }
  const address = String(peer?.address || "").trim();
  if (!address) return false;
  return list.some((x) => !x.machine && x.address === address);
}

/** 追加一条批准记录（幂等；超过上限丢最旧的）。 */
export function approvePeer(approved, peer, at = new Date().toISOString()) {
  const machineKey = String(peer?.machine || "").trim().toLowerCase();
  const addressKey = String(peer?.address || "").trim();
  const list = normalizeApproved(approved).filter((x) => {
    // 和 isApproved 同一套规则：有机器名只按机器名去重，没名字才按地址。
    if (machineKey) return !(x.machine && x.machine.toLowerCase() === machineKey);
    return !(!x.machine && addressKey && x.address === addressKey);
  });
  const entry = {
    machine: String(peer?.machine ?? "").trim(),
    address: String(peer?.address ?? "").trim(),
    at,
  };
  if (!entry.machine && !entry.address) return normalizeApproved(approved);
  return [...list, entry].slice(-MAX_APPROVED_PEERS);
}

/**
 * 撤销一条批准（按机器名或地址，大小写不敏感）。
 *
 * @returns {Array} 新列表；没命中时原样返回
 */
export function revokePeer(approved, target) {
  const t = String(target ?? "").trim().toLowerCase();
  if (!t) return normalizeApproved(approved);
  return normalizeApproved(approved).filter(
    (x) => x.machine.toLowerCase() !== t && String(x.address).toLowerCase() !== t,
  );
}

/**
 * 这条任务要不要先问用户。
 *
 * 只看三件事：配置开关、配对码是否已生效、这台设备是否已被允许。
 * **不要**在这里判断"是不是自己派给自己"——那属于路由层，不属于信任层。
 *
 * @param {object} input
 * @param {boolean} input.enabled 闸门是否打开（调用方传 config.requireApproval，默认 true）
 * @param {Array}  input.approved state.json 的 approvedPeers
 * @param {object} input.peer peerOfTask 的返回值
 * @param {boolean} input.pairingRequired pairingRequired(config) 的结果
 * @returns {boolean}
 */
export function needsApproval({ enabled = false, approved = [], peer = {}, pairingRequired = false }) {
  // 只有显式打开才拦。这里的默认 false 只是"调用方没传 enabled"的兜底；
  // 系统级默认是 config.requireApproval = true（见 lib/index.js 的 Config 与
  // inboundNeedsApproval），真正决定开不开的是调用方。
  if (enabled !== true) return false;
  // 配对码是比"点一次允许"更强的信任动作：开了它就不再重复问。
  if (pairingRequired) return false;
  if (!peer || !(peer.machine || peer.address)) return true;
  return !isApproved(approved, peer);
}

// ── 两级审批策略（默认允许）───────────────────────────────────────────────
//
// 用户约定：
//   · 默认**允许**（不再默认弹确认）；
//   · 开关打开后才需要用户手动允许；
//   · 开关分两级：agent 整体级、agent 内对单个设备的级别；
//   · **整体级为 ask → 每一个设备都要允许**（单设备 allow 不豁免）；
//   · 整体级未开（allow/inherit）→ 看该设备的设置，没有设置就按节点级；
//   · 节点级默认 allow。
//
// 已批准过的设备（approvedPeers）仍然记住：点过一次「允许」的同台设备不再问。

export const APPROVAL_ALLOW = "allow";
export const APPROVAL_ASK = "ask";

/** 清洗 state.json 里的审批策略：坏数据既不能放宽也不能把闸门炸开。 */
export function sanitizeApprovalPolicy(raw) {
  const out = { mode: APPROVAL_ALLOW, peers: {}, agents: {} };
  if (!raw || typeof raw !== "object") return out;
  if (raw.mode === APPROVAL_ASK) out.mode = APPROVAL_ASK;
  // 节点级单设备设置（面板设备列表上的开关直接写这里）。
  const rawNodePeers = raw.peers && typeof raw.peers === "object" ? raw.peers : {};
  for (const [k, v] of Object.entries(rawNodePeers)) {
    if (v === APPROVAL_ASK || v === APPROVAL_ALLOW) out.peers[String(k).toLowerCase()] = v;
  }
  const agents = raw.agents && typeof raw.agents === "object" ? raw.agents : {};
  for (const [id, cfg] of Object.entries(agents)) {
    if (!cfg || typeof cfg !== "object") continue;
    const mode = cfg.mode === APPROVAL_ASK ? APPROVAL_ASK : cfg.mode === APPROVAL_ALLOW ? APPROVAL_ALLOW : "inherit";
    const peers = {};
    const rawPeers = cfg.peers && typeof cfg.peers === "object" ? cfg.peers : {};
    for (const [k, v] of Object.entries(rawPeers)) {
      if (v === APPROVAL_ASK || v === APPROVAL_ALLOW) peers[String(k).toLowerCase()] = v;
    }
    out.agents[String(id)] = { mode, peers };
  }
  return out;
}

/** 生效策略：配置里 requireApproval 钉死节点级 mode；否则用 state 里的。 */
export function resolveApprovalPolicy({ config = {}, state = {} } = {}) {
  const p = sanitizeApprovalPolicy(state?.approval);
  if (config?.requireApproval === true) p.mode = APPROVAL_ASK;
  else if (config?.requireApproval === false) p.mode = APPROVAL_ALLOW;
  return p;
}

/**
 * 这条入站任务要不要用户手动允许。
 *
 * @param {{policy: object, agentId?: string, peer?: object, approved?: Array, pairingRequired?: boolean}} input
 */
export function needsApprovalFor({ policy, agentId = "", peer = {}, approved = [], pairingRequired = false } = {}) {
  // 配对码是更强的信任动作：开了就不再问。
  if (pairingRequired) return false;
  const p = sanitizeApprovalPolicy(policy);
  const key = String(peer?.machine || peer?.address || "").trim().toLowerCase();
  const agent = p.agents[String(agentId || "")] ?? null;

  // 整体级 ask：每一个都要允许（单设备 allow 不豁免）。
  if (agent && agent.mode === APPROVAL_ASK) return !isApproved(approved, peer);

  // 单设备设置优先（agent 内 → 节点级）。
  if (key && agent && agent.peers[key]) {
    return agent.peers[key] === APPROVAL_ASK && !isApproved(approved, peer);
  }

  // agent 级 allow → 不问；其余（inherit/无配置）落到节点级。
  if (agent && agent.mode === APPROVAL_ALLOW) return false;
  if (key && p.peers[key]) return p.peers[key] === APPROVAL_ASK && !isApproved(approved, peer);
  if (p.mode === APPROVAL_ASK) return !isApproved(approved, peer);
  return false;
}

/**
 * 会话级寻址：回执要把会话 id 换回来。
 *
 * 原消息：fromSessionId=A（发起方会话）→ toSessionId=B（接收方会话）
 * 回执：  fromSessionId=B（接收方会话）→ toSessionId=A（回到发起方会话）
 *
 * 纯函数：入参是入站记录（带 fromSessionId/toSessionId），返回回执该带的值。
 * 任何一边缺失就留空，不猜（调用方按空值走原有的会话键逻辑）。
 */
export function replySessionIds(record = {}) {
  return {
    fromSessionId: String(record?.toSessionId ?? "").trim(),
    toSessionId: String(record?.fromSessionId ?? "").trim(),
  };
}

/** 没有 `answers` 声明时的认领窗口（毫秒）。超窗口的旧派发不再被认领，避免它永远吃掉同 thread 的新任务。 */
export const REPLY_WINDOW_MS = 30 * 60_000;

/**
 * 这条入站任务在回答哪一次派发？返回被它回答的那条派发记录；不是回执则返回
 * `null`。闸门只**查**不改，真正写 `replyAt` 的是处理阶段（见 index.js），
 * 这样"要不要审批"和"要不要当回执"看的是同一个判据。
 *
 * 两级判据：
 *
 * 1. **声明优先**：对端带了 `answers: <任务 id>`，按 id + 机器精确认领。这是
 *    D-001（issue #33）的治本路径 —— 意图由发送方声明，不靠历史推断。
 * 2. **老对端回退**：没有声明时，认领"同机器 + 同 thread"上最早一条**未认领**、
 *    且**本身不是回执**的派发（窗口 `windowMs` 内）。认领一次就写 `replyAt`，
 *    所以同一 thread 的第 2 轮起不会再被当成回执。
 *
 * 为什么"本身不是回执"要排除：我方发出去的回执（`answers` 非空）不期待别人
 * 再回一条。不排除的话，它会在发送方永远挂着，把之后每一轮都判成回执 ——
 * 这正是 issue #33 里那版补丁不管用的原因。
 *
 * @param {Array} outbound 本机发出的任务记录
 * @param {object} task 入站任务
 * @param {number} now 当前时间（毫秒），便于测试
 * @param {number} windowMs 回退判据的认领窗口
 */
export function replyClaim(outbound, task = {}, now = Date.now(), windowMs = REPLY_WINDOW_MS) {
  const list = Array.isArray(outbound) ? outbound : [];
  const machine = String(task?.fromMachine || String(task?.from || "").split("/")[0] || "").trim();
  // 发送方机器身份（nodeId）：**优先按它认**。机器名可改、多实例可同名，nodeId 不行。
  // 老对端不带 nodeId → 退回机器名（兼容）。
  // 兼容顺序：fromNodeId（新）→ sender.nodeId（新）→ instanceId（早期/中间版本）。
  const fromNodeId = String(task?.fromNodeId || task?.sender?.nodeId || task?.instanceId || "").trim();
  const samePeer = (o) => {
    const toNode = String(o?.toNodeId || "").trim();
    if (fromNodeId && toNode) return fromNodeId === toNode;
    return String(o?.toMachine || "").trim() === machine;
  };
  const declared = String(task?.answers || "").trim();
  if (declared) {
    // id 已经足够唯一，机器身份再挡一次伪造：陌生机器不能借一个我们发给别人的 id 绕过闸门。
    return list.find((o) => String(o?.id || "") === declared && samePeer(o)) ?? null;
  }
  const thread = String(task?.thread || "").trim();
  if (!machine || !thread) return null;
  const window = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : REPLY_WINDOW_MS;
  return (
    list.find((o) => {
      const at = Date.parse(o?.at ?? "");
      return (
        samePeer(o) &&
        String(o?.thread || "").trim() === thread &&
        o?.ok !== false && // 没送达的派发不期待回执
        !o?.answers && // 这一条本身是回执，不是待认领的派发
        !o?.replyAt && // 已经认领过
        Number.isFinite(at) &&
        now - at <= window
      );
    }) ?? null
  );
}

/**
 * 这条入站任务是不是在「回答问题」而不是派新活？
 *
 * 回执**必须绕过**首次确认闸门，否则对方把结果派回来时会被本机拦下，整条回路
 * 卡死在"等允许"。判据与 handleInboundTask 共用 `replyClaim`，避免两处漂移。
 *
 * @param {object} task 入站任务
 * @param {Array} outbound 本机发出的任务记录
 * @param {number} now 当前时间（毫秒）
 * @param {number} windowMs 回退判据的认领窗口
 */
export function isReplyToOutbound(task = {}, outbound = [], now = Date.now(), windowMs = REPLY_WINDOW_MS) {
  return replyClaim(outbound, task, now, windowMs) !== null;
}
