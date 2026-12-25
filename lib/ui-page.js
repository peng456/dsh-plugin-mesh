/**
 * 本机只读状态页：/mesh/v1/ui（HTML）与 /mesh/v1/ui/data（JSON）。
 *
 * 为什么要有它：任务派没派到、回执回没回、收件箱里堆着什么，现在只能靠
 * mesh_tasks / mesh_inbox 一条条问 agent；人想看"现在什么状态"没有地方看。
 *
 * 安全边界（必须保持）：
 *   · 只允许**回环**访问（127.0.0.1 / ::1）。页面里有任务正文，绝不能因为
 *     监听在 0.0.0.0 就变成整个网段可读 —— index.js 在调用前先查
 *     isLoopbackAddress(req.socket.remoteAddress)，非回环直接 403。
 *   · 只读：不提供派发、ack、改配置的入口。
 *   · 页面是本地静态文件（lib/ui.html），不引外部脚本/字体/图片。
 */
import { readFileSync, statSync } from "node:fs";

/** 回环判定：IPv4 / IPv6 / IPv4-mapped。空值一律 false（fail-closed）。 */
export function isLoopbackAddress(addr) {
  const a = String(addr ?? "").trim().toLowerCase();
  if (!a) return false;
  const v4 = a.startsWith("::ffff:") ? a.slice(7) : a;
  if (v4 === "::1" || v4 === "0:0:0:0:0:0:0:1") return true;
  return /^127\./.test(v4);
}

/** 距现在多少秒；解析不了返回 0（不假装有数据）。 */
const ageSeconds = (iso) => {
  const t = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.round((Date.now() - t) / 1000));
};

const clip = (s, n = 200) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};

/** 把内存里的事实收成页面要的形状（纯函数，便于单测）。 */
export function buildUiData({ self = {}, agents = [], peers = [], inbound = [], outbound = [], pending = {}, daemons = [], bridge = null } = {}) {
  const task = (t) => ({
    id: String(t?.id ?? ""),
    from: String(t?.from ?? ""),
    fromMachine: String(t?.fromMachine ?? ""),
    fromAgent: String(t?.fromAgent ?? t?.fromAgentId ?? ""),
    toAgent: String(t?.toAgent ?? ""),
    toMachine: String(t?.toMachine ?? ""),
    status: String(t?.status ?? ""),
    answers: String(t?.answers ?? ""),
    at: String(t?.receivedAt ?? t?.createdAt ?? t?.at ?? ""),
    route: clip(t?.routeDecision, 120),
    task: clip(t?.task, 240),
  });
  const boxes = Object.entries(pending && typeof pending === "object" ? pending : {})
    .map(([agentId, list]) => ({
      agentId,
      count: Array.isArray(list) ? list.length : 0,
      items: (Array.isArray(list) ? list : []).slice(-10).map((t) => ({
        id: String(t?.id ?? "(无 id)"),
        answers: String(t?.answers ?? ""),
        at: String(t?.receivedAt ?? ""),
        task: clip(t?.task, 160),
      })),
    }))
    .sort((a, b) => b.count - a.count);

  // 「队列中」= 还没被取走的收件箱消息 + 派出去但还没有回执的任务。
  // 光看收件箱不够：本机派给 DSH 的任务进的是会话而不是收件箱，
  // 它在"等回执"里；反过来远端 MCP 客户端只排队不执行，只在收件箱里。
  const answered = new Set(
    (inbound || []).map((t) => String(t?.answers ?? "").trim()).filter(Boolean),
  );
  const awaiting = (outbound || [])
    .filter((o) => {
      const id = String(o?.id ?? "").trim();
      return id && !answered.has(id);
    })
    .slice(-20)
    .reverse()
    .map((o) => ({ ...task(o), age: ageSeconds(o?.receivedAt ?? o?.createdAt ?? o?.at) }));

  return {
    ok: true,
    at: new Date().toISOString(),
    // 节点所在机器的时区：页面用它渲染时间，避免"浏览器时区"与本机不一致。
    timeZone: (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
      } catch {
        return "";
      }
    })(),
    // 桥接进度（宿主/daemon 透传）：页面顶栏的 chip 用它。
    bridge,
    queue: {
      pending: boxes.reduce((n, b) => n + b.count, 0),
      awaiting: awaiting.length,
    },
    self: {
      version: String(self?.version ?? ""),
      machine: String(self?.machine ?? ""),
      nodeId: String(self?.instanceId ?? ""),
      host: String(self?.host ?? ""),
      port: self?.port ?? null,
      os: String(self?.os ?? ""),
      transports: Array.isArray(self?.transports) ? self.transports : [],
      capabilities: self?.capabilities ?? null,
      capabilitySummary: String(self?.capabilitySummary ?? ""),
      ...(Array.isArray(self?.webApps) ? { webApps: self.webApps } : {}),
    },
    agents: (agents || []).map((a) => ({
      agentId: String(a?.agentId ?? ""),
      label: String(a?.label ?? ""),
      kind: String(a?.kind ?? ""),
      tier: String(a?.tier ?? ""),
      status: String(a?.status ?? ""),
      ...(a?.presence ? { presence: String(a.presence) } : {}),
      ...(a?.delivery ? { delivery: String(a.delivery) } : {}),
      ...(a?.healthView ? { healthView: a.healthView } : {}),
      ...(Array.isArray(a?.roles) && a.roles.length ? { roles: a.roles } : {}),
      ...(a?.note ? { note: String(a.note) } : {}),
      ...(a?.webUi && a.webUi.label ? { webUi: { kind: String(a.webUi.kind || "web"), label: String(a.webUi.label) } } : {}),
    })),
    peers: (peers || []).map((p) => ({
      machine: String(p?.machine ?? ""),
      host: String(p?.host ?? p?.address ?? ""),
      port: Number(p?.port) || 0,
      online: p?.online !== false,
      transport: p?.transport ?? null,
      version: String(p?.version ?? ""),
      os: String(p?.os ?? ""),
      user: String(p?.user ?? ""),
      capabilities: p?.capabilities ?? null,
      capabilitiesStale: p?.capabilitiesStale === true,
      capabilitySummary: String(p?.capabilitySummary ?? ""),
      agents: (Array.isArray(p?.agents) ? p.agents : []).map((x) => String(x?.agentId ?? x)),
    })),
    // MCP daemon（CC 侧接入层）：状态来自各 daemon 写的 mcp-daemon-*.json。
    daemons: (daemons || [])
      .map((d) => ({
        identity: String(d?.identity ?? ""),
        pid: Number(d?.pid) || 0,
        sessions: Number(d?.sessions) || 0,
        totalSessions: Number(d?.totalSessions) || 0,
        requests: Number(d?.requests) || 0,
        lastActivity: String(d?.lastActivity ?? ""),
        startedAt: String(d?.startedAt ?? ""),
        socket: String(d?.socket ?? ""),
        reachable: d?.reachable === true,
      }))
      .sort((a, b) => a.identity.localeCompare(b.identity)),
    pending: boxes,
    awaiting,
    inbound: (inbound || []).slice(-40).reverse().map(task),
    outbound: (outbound || []).slice(-40).reverse().map(task),
  };
}

/**
 * 页面正文：**按 mtime 热读**。
 *
 * 之前是 import 时读一次 —— 改错别字都得重启宿主。现在每请求 stat 一次，
 * 文件没变就用缓存；改完刷新浏览器即可看到。
 */
let htmlCache = { at: 0, size: -1, text: "" };
export function uiHtml() {
  const file = new URL("./ui.html", import.meta.url);
  try {
    const st = statSync(file);
    if (st.mtimeMs !== htmlCache.at || st.size !== htmlCache.size) {
      htmlCache = { at: st.mtimeMs, size: st.size, text: readFileSync(file, "utf8") };
    }
    return htmlCache.text;
  } catch {
    return htmlCache.text || "<!doctype html><p>ui.html 读取失败</p>";
  }
}

/** 兼容旧引用（测试用）；实际请求走 uiHtml()。 */
export const UI_HTML = (() => {
  try {
    return readFileSync(new URL("./ui.html", import.meta.url), "utf8");
  } catch {
    return "";
  }
})();
