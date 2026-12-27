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

/** kind → 中文显示名（交互模糊匹配用；用户可显式给 label 覆盖）。 */
export const KIND_LABELS = {
  dsh: "DSH 助手",
  "claude-code": "Claude 代码",
  codex: "Codex",
  cursor: "Cursor",
  copilot: "Copilot",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  gemini: "Gemini",
  workbuddy: "WorkBuddy",
  pi: "Pi",
  qwen: "Qwen Code",
  kimi: "Kimi Code",
  codebuddy: "CodeBuddy",
  qoder: "Qoder",
  trae: "Trae",
  zcode: "ZCode (GLM)",
  kiro: "Kiro",
  goose: "Goose",
  cline: "Cline",
  windsurf: "Windsurf",
  kilo: "Kilo Code",
  factory: "Factory Droid",
  probe: "探针",
};

/** 统一的 agent 心跳阈值（与 manifest.js 的 staleMs=30s 对齐）。 */
export const AGENT_STALE_MS = 30_000;
export const AGENT_OFFLINE_MS = 60_000;

const VALID_PRESENCE = new Set(["connected", "standby", "offline"]);
const VALID_DELIVERY = new Set(["push", "hook", "poll"]);
const VALID_HEALTH = new Set(["ok", "limited"]);

/** 把底层报错翻译成简洁人话的健康状态（供 UI 与 LLM 路由共用）。 */
export function classifyAgentError(err) {
  const raw = String(err?.message ?? err ?? "").trim();
  const s = raw.toLowerCase();
  if (!raw) return { state: "limited", code: "unknown", reason: "上次执行失败", retryAfterSec: 0 };
  if (/429|quota|rate[_ -]?limit|resource[_ -]?exhausted/.test(s)) {
    const m = /retry (?:in|after)\s+(\d+(?:\.\d+)?)\s*s/i.exec(raw);
    const retryAfterSec = m ? Math.max(1, Math.ceil(Number(m[1]))) : 0;
    const reason = retryAfterSec ? `触发限流/额度不足（约 ${retryAfterSec}s 后恢复）` : "触发限流或额度不足";
    return { state: "limited", code: "rate_limit", reason, retryAfterSec };
  }
  if (/unauth|authentication required|auth[_ -]?required|not authenticated|not logged in|please log(?: |-)?in|login|api[_ -]?key|401|invalid.*key|forbidden|403/.test(s)) {
    return { state: "limited", code: "auth", reason: "未登录或密钥无效", retryAfterSec: 0 };
  }
  if (/permission|denied|rejected/.test(s)) {
    return { state: "limited", code: "permission", reason: "工具权限被拒绝", retryAfterSec: 0 };
  }
  if (/timeout|超时|timed out/.test(s)) {
    return { state: "limited", code: "timeout", reason: "上次请求超时", retryAfterSec: 0 };
  }
  if (/enoent|not found|command not found/.test(s)) {
    return { state: "limited", code: "missing_bin", reason: "未找到可执行文件", retryAfterSec: 0 };
  }
  return { state: "limited", code: "error", reason: raw.slice(0, 80), retryAfterSec: 0 };
}

function normalizeHealth(raw) {
  if (!raw || typeof raw !== "object") return null;
  const state = VALID_HEALTH.has(String(raw.state ?? "")) ? String(raw.state) : "";
  if (!state) return null;
  const reason = String(raw.reason ?? "").trim().slice(0, 120);
  const code = String(raw.code ?? "").trim().slice(0, 32);
  const at = Number(raw.at) > 0 ? Number(raw.at) : 0;
  const retryAfterAt = Number(raw.retryAfterAt) > 0 ? Number(raw.retryAfterAt) : 0;
  return {
    state,
    ...(code ? { code } : {}),
    ...(reason ? { reason } : {}),
    ...(at ? { at } : {}),
    ...(retryAfterAt ? { retryAfterAt } : {}),
  };
}

/** 把一条注册申请归一化成安全的 agent 记录；坏数据返回 null。 */
export function normalizeAgent(entry, now = new Date().toISOString()) {
  if (!entry || typeof entry !== "object") return null;
  const agentId = String(entry.agentId ?? "").trim();
  const kind = String(entry.kind ?? "").trim();
  if (!agentId || !kind) return null;
  const wake = entry.wake && typeof entry.wake === "object" ? entry.wake : {};
  const wl = Number(entry.wakeLevel);
  const wakeLevel = wl === 2 || wl === 3 ? wl : 1; // 非法档位回落 L1，不猜
  // stableId：agent 的**稳定身份**（持久 UUID）。名字（agentId/kind）可改，这个
  // 不能改 —— 回执路由靠它定位"到底哪个 agent"。没给时退化为 agentId（老客户端）。
  const stableId = String(entry.stableId ?? "").trim().slice(0, 64) || agentId;
  // 中文显示名：交互里可以用「安卓」「Claude 代码」这种词模糊选 agent。
  const label = String(entry.label ?? KIND_LABELS[kind] ?? kind).trim().slice(0, 40) || kind;
  // 能力档位：full / dispatch / display（未知就空，不猜）。
  const rawTier = String(entry.tier ?? "").trim();
  const tier = ["full", "dispatch", "display"].includes(rawTier) ? rawTier : "";
  // 正交运行态（可选）：presence 表示真实宿主/桥是否在线；delivery 表示此刻实际投递方式。
  const rawPresence = String(entry.presence ?? "").trim();
  const presence = VALID_PRESENCE.has(rawPresence) ? rawPresence : "";
  const rawDelivery = String(entry.delivery ?? "").trim();
  const delivery = VALID_DELIVERY.has(rawDelivery) ? rawDelivery : "";
  const health = normalizeHealth(entry.health);
  const rawWebUi = entry.webUi && typeof entry.webUi === "object" && !Array.isArray(entry.webUi) ? entry.webUi : null;
  const webUi = rawWebUi && String(rawWebUi.label ?? "").trim()
    ? {
        kind: String(rawWebUi.kind ?? "web").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 32) || "web",
        label: String(rawWebUi.label ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 48),
      }
    : null;
  return {
    agentId,
    label,
    tier,
    kind,
    stableId,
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
    ...(presence ? { presence } : {}),
    ...(delivery ? { delivery } : {}),
    ...(health ? { health } : {}),
    ...(webUi ? { webUi } : {}),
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
  // 稳定身份优先：同一个 stableId = 同一个 agent，哪怕名字（agentId）改了也算
  // 同一个（改名/重启），不产生重复记录。老客户端没有 stableId 时退化为 agentId。
  const existing =
    list.find((a) => a.stableId === normalized.stableId) ?? list.find((a) => a.agentId === normalized.agentId);
  if (!existing) {
    return [...list, { ...normalized, registeredAt: now, lastSeenAt: now }];
  }
  return list.map((a) => {
    if (a.stableId !== existing.stableId && a.agentId !== existing.agentId) return a;
    // standby 占位心跳不能把已连接的宿主/桥降级成 standby，也不能把 full/push 刷掉。
    const keepConnected = existing.presence === "connected" && normalized.presence === "standby";
    const keepPush = existing.delivery === "push" && normalized.delivery === "poll" && normalized.presence === "standby";
    const presence = keepConnected ? "connected" : normalized.presence || existing.presence || "";
    const delivery = keepPush ? "push" : normalized.delivery || existing.delivery || "";
    const tier = keepConnected && existing.tier === "full" && normalized.tier !== "full" ? existing.tier : normalized.tier;
    const wakeLevel = keepConnected ? Math.max(Number(existing.wakeLevel) || 1, Number(normalized.wakeLevel) || 1) : normalized.wakeLevel;
    const health = normalized.health ?? (keepConnected ? existing.health ?? null : null);
    return {
      ...normalized,
      stableId: existing.stableId, // 稳定身份不变；名字/参数用新的（允许改名）
      sessionId: existing.sessionId ?? normalized.sessionId,
      registeredAt: existing.registeredAt,
      lastSeenAt: now,
      status: normalized.status,
      tier,
      wakeLevel,
      ...(presence ? { presence } : {}),
      ...(delivery ? { delivery } : {}),
      ...(health ? { health } : {}),
    };
  });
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

/** 派生统一的三层健康视图（UI 与 LLM 单一真相源，不落盘）。 */
export function agentHealthView(agent, now = new Date().toISOString(), ttlMs = AGENT_STALE_MS) {
  const st = agentStatus(agent, now, ttlMs);
  if (st === "offline" || agent?.presence === "offline") {
    return { state: "offline", dot: "idle", label: "离线", rank: 4, reason: "无心跳或已离线" };
  }
  const h = normalizeHealth(agent?.health);
  if (h && h.state === "limited") {
    const nowMs = Date.parse(now);
    const expired = h.retryAfterAt && Number.isFinite(nowMs) && nowMs >= h.retryAfterAt;
    if (!expired) {
      return {
        state: "limited",
        dot: "warn",
        label: "受限",
        rank: 2,
        reason: h.reason || "认证/额度或上次投递异常",
      };
    }
  }
  if (st === "busy") {
    return { state: "busy", dot: "warn", label: "忙", rank: 1, reason: "正在执行任务，新消息将排队" };
  }
  if (agent?.delivery === "push" || agent?.delivery === "hook") {
    return {
      state: "realtime",
      dot: "ok",
      label: "实时",
      rank: 0,
      reason: agent.delivery === "push" ? "全双工长连接（push），可立即唤醒回复" : "定时/等待器监听中（hook），可实时唤醒回复",
    };
  }
  if (agent?.delivery === "poll" || agent?.presence === "standby") {
    return {
      state: "standby",
      dot: "idle",
      label: "待命",
      rank: 3,
      reason: "半双工收件箱（poll）：需对方主动拉取或定时处理",
    };
  }
  return { state: "realtime", dot: "ok", label: "空闲", rank: 1, reason: "在线（对端未上报投递方式）" };
}

/** 派生可读性结论（给路由/UI 用，不落盘）：ready / queue_only / needs_attention / offline。 */
export function agentReadiness(agent, now = new Date().toISOString(), ttlMs = AGENT_STALE_MS) {
  const st = agentStatus(agent, now, ttlMs);
  if (st === "offline") return "offline";
  if (agent?.status === "blocked") return "needs_attention";
  const h = normalizeHealth(agent?.health);
  if (h && h.state === "limited") {
    const nowMs = Date.parse(now);
    if (!h.retryAfterAt || !Number.isFinite(nowMs) || nowMs < h.retryAfterAt) return "needs_attention";
  }
  if (agent?.presence === "standby") return "queue_only";
  if (st === "busy") return "queue_only";
  if (agent?.delivery === "push" || agent?.delivery === "hook") return "ready";
  if (agent?.delivery === "poll") return "queue_only";
  return Number(agent?.wakeLevel) >= 2 ? "ready" : "queue_only";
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
  const dshHit = online.find((a) => a.agentId === "dsh:default") ?? online.find((a) => a.kind === "dsh");
  if (dshHit) return done(dshHit);
  const best = [...online].sort(
    (a, b) => Number(b.wakeLevel) - Number(a.wakeLevel) || Date.parse(a.registeredAt) - Date.parse(b.registeredAt),
  )[0];
  return best ? done(best) : { agentId: null, waitingUser: false };
}

/**
 * 清洗对端名片里自报的 agents/defaultAgent —— **网络输入不能直接信**。
 *
 * 只留安全字段（agentId/kind/wakeLevel/status），掐掉非对象/超长/数量超限的，
 * 把非法档位回落 L1、非法状态回落 idle。与 agentCard 出站侧是同一套字段。
 */
export function sanitizeAgentCard(agents, defaultAgent) {
  const MAX_AGENTS = 32; // 一台机器上的 agent 是有限的，防恶意对端灌 10k 条
  const safe = [];
  for (const a of Array.isArray(agents) ? agents : []) {
    if (safe.length >= MAX_AGENTS) break;
    if (!a || typeof a !== "object") continue;
    const agentId = String(a.agentId ?? "").trim();
    const kind = String(a.kind ?? "").trim();
    if (!agentId || !kind) continue;
    const wl = Number(a.wakeLevel);
    const presence = VALID_PRESENCE.has(String(a.presence ?? "")) ? String(a.presence) : "";
    const delivery = VALID_DELIVERY.has(String(a.delivery ?? "")) ? String(a.delivery) : "";
    const health = normalizeHealth(a.health);
    const roles = sanitizeRoles(a.roles);
    const note = String(a.note ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 120);
    const rawWebUi = a.webUi && typeof a.webUi === "object" && !Array.isArray(a.webUi) ? a.webUi : null;
    const webUi = rawWebUi && String(rawWebUi.label ?? "").trim()
      ? {
          kind: String(rawWebUi.kind ?? "web").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 32) || "web",
          label: String(rawWebUi.label ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 48),
        }
      : null;
    safe.push({
      agentId: agentId.slice(0, 200),
      kind: kind.slice(0, 64),
      label: String(a.label ?? "").trim().slice(0, 40),
      tier: ["full", "dispatch", "display"].includes(String(a.tier ?? "")) ? String(a.tier) : "",
      wakeLevel: wl === 2 || wl === 3 ? wl : 1,
      status: a.status === "busy" || a.status === "offline" ? a.status : "idle",
      ...(presence ? { presence } : {}),
      ...(delivery ? { delivery } : {}),
      ...(health ? { health } : {}),
      ...(roles.length ? { roles } : {}),
      ...(note ? { note } : {}),
      ...(webUi ? { webUi } : {}),
    });
  }
  const def = String(defaultAgent ?? "").trim();
  return { agents: safe, defaultAgent: def ? def.slice(0, 200) : null };
}

/**
 * 磁盘恢复的 agent 列表与**实时**注册合并：已存在的 agentId 以实时为准，
 * 只补齐磁盘上多出来的（对方进程还活着但暂未重新注册的）。纯函数。
 */
export function seedAgents(existing, saved) {
  const list = Array.isArray(existing) ? [...existing] : [];
  const ids = new Set(list.map((a) => a && a.agentId).filter(Boolean));
  for (const a of Array.isArray(saved) ? saved : []) {
    if (!a || !a.agentId || ids.has(a.agentId)) continue;
    list.push(a);
    ids.add(a.agentId);
  }
  return list;
}

/**
 * 节点名片上的 agent 视图 —— **只露安全字段**。cmd/args/workspace/sessionId 是
 * 本机执行细节，绝不进对端可读的广播卡片（那条是明文组播，谁都能读）。
 */
export function agentCard(agents) {
  const list = (Array.isArray(agents) ? agents : []).filter((a) => a && a.agentId);
  return {
    agents: list.map((a) => ({
      agentId: a.agentId,
      kind: a.kind,
      label: a.label ?? a.kind,
      tier: a.tier ?? "",
      wakeLevel: a.wakeLevel,
      status: a.status,
      ...(VALID_PRESENCE.has(a.presence) ? { presence: a.presence } : {}),
      ...(VALID_DELIVERY.has(a.delivery) ? { delivery: a.delivery } : {}),
      ...(normalizeHealth(a.health) ? { health: normalizeHealth(a.health) } : {}),
      ...(sanitizeRoles(a.roles).length ? { roles: sanitizeRoles(a.roles) } : {}),
      ...(a.note ? { note: String(a.note).replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 120) } : {}),
      ...(a.webUi && a.webUi.label
        ? {
            webUi: {
              kind: String(a.webUi.kind ?? "web").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 32) || "web",
              label: String(a.webUi.label).replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 48),
            },
          }
        : {}),
    })),
    defaultAgent: selectDefaultAgent(list, {}).agentId ?? null,
  };
}

/**
 * 从磁盘恢复一个 agent：**保留原来的 lastSeenAt**（恢复 ≠ 上线）。
 *
 * registerAgent 会把 lastSeenAt 刷新成 now —— 用于活进程重新注册是对的，但用于
 * 磁盘恢复会把一个早就死掉的 agent 显示成"刚刚心跳过"。两者必须分开。
 */
export function seedAgent(agents, entry) {
  const list = Array.isArray(agents) ? [...agents] : [];
  const normalized = normalizeAgent(entry, entry?.registeredAt ?? entry?.lastSeenAt ?? new Date().toISOString());
  if (!normalized) return list;
  const restored = {
    ...normalized,
    registeredAt: entry?.registeredAt ?? normalized.registeredAt,
    lastSeenAt: entry?.lastSeenAt ?? normalized.lastSeenAt, // 磁盘上的，不刷新
  };
  const idx = list.findIndex((a) => a.agentId === restored.agentId || (restored.stableId && a.stableId === restored.stableId));
  if (idx >= 0) list[idx] = { ...list[idx], ...restored };
  else list.push(restored);
  return list;
}

// ── 运行期缓存（名片必须同步读，仿 capabilities.js 的 currentCapabilities）──
//
// 注册表本身是纯函数（入列表出列表），这份缓存是节点**运行时**持的那一份。
// 正常路径由 registerAgentRuntime 写入；自测用 setAgentsForTest 直接灌。
let agentsCache = [];

/** 同步读取当前 agent 列表（名片 / 路由用）。 */
/** 把心跳超时的 agent 从内存注册表里真正删掉（daemon 用时清理陈旧记录）。 */
export function pruneAgentCache(now = new Date().toISOString(), ttlMs = 60000) {
  agentsCache = pruneOffline(agentsCache, now, ttlMs).filter((a) => a.status !== "offline");
  return agentsCache;
}

export function currentAgents() {
  return agentsCache;
}

/** 直接写缓存（自测用；正常路径由 registerAgentRuntime 写）。 */
export function setAgentsForTest(value) {
  agentsCache = Array.isArray(value) ? value : [];
}

/** 直接改缓存里指定 agent 的实时运行态（如 push 连接断开时回落 poll/standby，不刷新心跳）。 */
export function patchAgentRuntime(agentId, patch) {
  if (!agentId || !patch || typeof patch !== "object") return agentsCache;
  agentsCache = agentsCache.map((a) => (a.agentId === agentId ? { ...a, ...patch } : a));
  return agentsCache;
}

/** 向运行期缓存注册/更新一个 agent（幂等，见 registerAgent）。 */
export function registerAgentRuntime(entry, now = new Date().toISOString()) {
  agentsCache = registerAgent(agentsCache, entry, now);
  return agentsCache;
}

/** 刷新运行期缓存里指定 agent 的活跃心跳（不改状态/字段，如 push ping 保活）。 */
export function heartbeatAgentRuntime(agentId, now = new Date().toISOString()) {
  if (!agentId) return agentsCache;
  agentsCache = heartbeatAgent(agentsCache, agentId, now);
  return agentsCache;
}

/** 供 UI 一键勾选的精简角色短标签（本质是给 LLM 选人看的语义提示）。 */
export const DEFAULT_ROLE_PRESETS = ["前端", "后端", "审查", "调研", "运维", "文档", "测试", "设计"];

const sanitizeRoles = (raw) => {
  const arr = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,，、\s]+/) : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const tag = String(item ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 16);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 6) break;
  }
  return out;
};

/** 归一化单个 agent 的自定义别名、角色短标签与简短备注（纯函数）。 */
export function normalizeAgentAlias(raw) {
  if (typeof raw === "string") {
    const label = raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 40);
    return label ? { label } : null;
  }
  if (!raw || typeof raw !== "object") return null;
  const label = String(raw.label ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 40);
  const note = String(raw.note ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 120);
  const roles = sanitizeRoles(raw.roles);
  if (!label && !note && !roles.length) return null;
  return {
    ...(label ? { label } : {}),
    ...(roles.length ? { roles } : {}),
    ...(note ? { note } : {}),
  };
}

/** 把 agent-aliases.json 映射叠加到 agent 列表（不改动 agentId / stableId，路由永不受影响）。 */
export function applyAgentAliases(agents, aliasMap) {
  const list = Array.isArray(agents) ? agents : [];
  if (!aliasMap || typeof aliasMap !== "object") return list;
  return list.map((a) => {
    if (!a || !a.agentId) return a;
    const alias = normalizeAgentAlias(aliasMap[a.agentId]);
    if (!alias) return a;
    const defaultLabel = a.defaultLabel ?? a.label ?? a.kind ?? a.agentId;
    return {
      ...a,
      defaultLabel,
      label: alias.label || defaultLabel,
      ...(alias.roles?.length ? { roles: alias.roles } : {}),
      ...(alias.note ? { note: alias.note } : {}),
    };
  });
}

/**
 * 检查自定义显示名是否与其他 agent 的显示名/agentId 冲突（忽略大小写，排除自身）。
 * @returns {{conflictAgentId: string, label: string} | null}
 */
export function findAliasConflict(agents, aliasMap, { agentId = "", label = "" } = {}) {
  const selfId = String(agentId ?? "").trim();
  const want = String(label ?? "").trim().toLowerCase();
  if (!want) return null;
  const map = aliasMap && typeof aliasMap === "object" ? aliasMap : {};
  const list = applyAgentAliases(agents, map);
  for (const a of list) {
    if (!a || !a.agentId || a.agentId === selfId) continue;
    const curLabel = String(a.label ?? "").trim();
    if (curLabel && curLabel.toLowerCase() === want) {
      return { conflictAgentId: a.agentId, label: curLabel };
    }
    if (String(a.agentId).toLowerCase() === want) {
      return { conflictAgentId: a.agentId, label: a.agentId };
    }
  }
  for (const [k, raw] of Object.entries(map)) {
    if (!k || k === selfId) continue;
    if (k.toLowerCase() === want) {
      return { conflictAgentId: k, label: k };
    }
    const norm = normalizeAgentAlias(raw);
    if (norm?.label && norm.label.toLowerCase() === want) {
      return { conflictAgentId: k, label: norm.label };
    }
  }
  return null;
}

/**
 * 解析本机目标 agent（支持 agentId / stableId / 自定义显示名 label 精确或唯一大小写不敏感匹配）。
 */
export function resolveAgentTarget(agents, aliasMap, want) {
  const q = String(want ?? "").trim();
  if (!q) return null;
  const list = applyAgentAliases(agents, aliasMap).filter((a) => a && a.agentId);
  const byId = list.find((a) => a.agentId === q);
  if (byId) return byId;
  const byStable = list.find((a) => a.stableId === q);
  if (byStable) return byStable;
  const byExactLabel = list.find((a) => String(a.label ?? "").trim() === q);
  if (byExactLabel) return byExactLabel;
  const ql = q.toLowerCase();
  const ciHits = list.filter((a) => String(a.label ?? "").trim().toLowerCase() === ql);
  return ciHits.length === 1 ? ciHits[0] : null;
}

/**
 * 面向 LLM 自动选人的精简「能力 + 角色 + 健康态」路由卡片（单一真相源）。
 */
export function agentRoutingCard(agent, now = new Date().toISOString(), ttlMs = AGENT_STALE_MS) {
  if (!agent || typeof agent !== "object") {
    return { readiness: "offline", health: "offline", duplex: "none", hint: "离线" };
  }
  const readiness = agentReadiness(agent, now, ttlMs);
  const hv = agentHealthView(agent, now, ttlMs);
  const presence = VALID_PRESENCE.has(String(agent.presence ?? "")) ? String(agent.presence) : "";
  const delivery = VALID_DELIVERY.has(String(agent.delivery ?? "")) ? String(agent.delivery) : "";
  const duplex =
    readiness === "offline"
      ? "none"
      : delivery === "push" || delivery === "hook" || Number(agent.wakeLevel) >= 3 && delivery !== "poll" && presence !== "standby"
        ? "full"
        : "half";
  const roles = sanitizeRoles(agent.roles);
  const note = String(agent.note ?? "").trim().slice(0, 120);
  return {
    readiness,
    health: hv.state,
    duplex,
    ...(presence ? { presence } : {}),
    ...(delivery ? { delivery } : {}),
    ...(roles.length ? { roles } : {}),
    ...(note ? { note } : {}),
    hint: hv.reason || hv.label,
  };
}

/** 从磁盘恢复（保留 lastSeenAt，恢复 ≠ 上线）。 */
export function seedAgentRuntime(entry) {
  agentsCache = seedAgent(agentsCache, entry);
  return agentsCache;
}
