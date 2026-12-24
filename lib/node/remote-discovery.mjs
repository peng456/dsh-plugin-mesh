/**
 * remote-discovery —— 桥接模式下替代 `MeshDiscovery` 的只读适配器。
 *
 * 全量搬（B 路线）后，发现/组播/扫描都归 daemon-node；DSH 插件不再自己听组播，
 * 但仍需要 `discovery.peers()` / `selfRecord()` / `instanceId` 这些形状（工具、
 * 面板、回执路由都在用）。所以给它一个**从 daemon 拉快照**的替身：
 *
 *   daemon /mesh/v1/peers  ──(每 2s)──▶ 缓存 ──▶ peers()/selfRecord()
 *
 * 写操作（note/forget/setMeta/start/…）在桥接模式下一律 no-op：真值在 daemon，
 * 插件这边只读，避免两份状态打架。
 */

const DEFAULT_INTERVAL = 2000;

/** 把 daemon 返回的对端记录归一成 MeshDiscovery 的形状（兼容新老版本能力与 agent 字段）。 */
export function normalizePeer(p) {
  const rawCaps = p?.capabilities;
  const capabilities = rawCaps && typeof rawCaps === "object" && !Array.isArray(rawCaps) ? rawCaps : null;
  return {
    id: String(p?.id ?? p?.nodeId ?? ""),
    machine: String(p?.machine ?? ""),
    host: String(p?.host ?? ""),
    port: Number(p?.port) || 0,
    online: p?.online !== false,
    restored: p?.restored === true,
    version: String(p?.version ?? ""),
    os: String(p?.os ?? ""),
    osInfo: p?.osInfo && typeof p.osInfo === "object" ? p.osInfo : null,
    systems: Array.isArray(p?.systems) ? p.systems : null,
    hostname: String(p?.hostname ?? ""),
    mac: String(p?.mac ?? ""),
    user: String(p?.user ?? ""),
    profile: String(p?.profile ?? ""),
    fingerprint: String(p?.fingerprint ?? ""),
    tailnetIps: Array.isArray(p?.tailnetIps) ? p.tailnetIps.map(String).filter(Boolean) : [],
    tailnetIp: String(p?.tailnetIp ?? ""),
    transports: Array.isArray(p?.transports) ? p.transports : [],
    endpoints: Array.isArray(p?.endpoints) ? p.endpoints : [],
    knownAddresses: Array.isArray(p?.knownAddresses) ? p.knownAddresses.map(String) : [],
    // 兼容旧版字符串数组（如 ["dsh:default"]）与新版结构化 agent 对象数组。
    agents: Array.isArray(p?.agents)
      ? p.agents.map((a) => (a && typeof a === "object" ? { ...a, agentId: String(a.agentId ?? "") } : String(a)))
      : [],
    defaultAgent: p?.defaultAgent ? String(p.defaultAgent) : null,
    legacyAgentDefault: p?.legacyAgentDefault === true,
    capabilities,
    capabilitiesStale: p?.capabilitiesStale === true,
    capabilitySummary: String(p?.capabilitySummary ?? ""),
    transport: p?.transport === null ? null : String(p?.transport ?? "lan"),
    channel: p?.channel ? String(p.channel) : null,
    lastSeen: Number(p?.lastSeen) || 0,
  };
}

/**
 * @param {{baseUrl: string, self?: object, intervalMs?: number, fetchImpl?: Function}} input
 */
export function createRemoteDiscovery({ baseUrl = "", socketPath = "", self = {}, intervalMs = DEFAULT_INTERVAL, fetchImpl = fetch }) {
  const selfState = { ...self };
  let cache = [];
  let timer = null;
  // 按事件分类：旧实现不区分 event，refresh 时把所有监听器都用**无参**调用了一遍，
  // 于是 diagnostics 的 warn(m) 收到 undefined，每 2 秒刷一条 "warn undefined"。
  const listeners = new Map();
  const emit = (event, arg) => {
    for (const fn of listeners.get(event) ?? []) {
      try { fn(arg); } catch { /* 监听器自己的错不影响刷新 */ }
    }
  };

  let udsRequest = null;
  async function snap() {
    if (socketPath) {
      if (!udsRequest) ({ udsRequest } = await import("./uds-channel.js"));
      const ack = await udsRequest({ socketPath, message: { type: "peers" }, timeoutMs: 1500 });
      if (!ack || ack.ok === false) return null;
      return { peers: Array.isArray(ack.peers) ? ack.peers : [], self: ack.self && typeof ack.self === "object" ? ack.self : null };
    }
    const r = await fetchImpl(`${baseUrl}/mesh/v1/peers`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    return r.json();
  }

  async function refresh() {
    try {
      const j = await snap();
      if (!j) return;
      const list = Array.isArray(j?.peers) ? j.peers : [];
      cache = list.map(normalizePeer).filter((p) => p.id || p.machine);
      if (j?.self && typeof j.self === "object") {
        Object.assign(selfState, {
          machine: String(j.self.machine ?? selfState.machine ?? ""),
          id: String(j.self.id ?? selfState.id ?? ""),
          hostname: String(j.self.hostname ?? selfState.hostname ?? ""),
          host: String(j.self.host ?? selfState.host ?? ""),
          port: Number(j.self.port ?? selfState.port ?? 0) || 0,
          version: String(j.self.version ?? selfState.version ?? ""),
          os: String(j.self.os ?? selfState.os ?? ""),
          osInfo: j.self.osInfo ?? selfState.osInfo ?? null,
          systems: Array.isArray(j.self.systems) ? j.self.systems : (selfState.systems ?? null),
          user: String(j.self.user ?? selfState.user ?? ""),
          profile: String(j.self.profile ?? selfState.profile ?? ""),
          mac: String(j.self.mac ?? selfState.mac ?? ""),
          fingerprint: String(j.self.fingerprint ?? selfState.fingerprint ?? ""),
          tailnetIps: Array.isArray(j.self.tailnetIps) ? j.self.tailnetIps : (selfState.tailnetIps ?? []),
          tailnetIp: String(j.self.tailnetIp ?? selfState.tailnetIp ?? ""),
          capabilities: j.self.capabilities !== undefined ? j.self.capabilities : (selfState.capabilities ?? null),
          capabilitySummary: String(j.self.capabilitySummary ?? selfState.capabilitySummary ?? ""),
          defaultAgent: j.self.defaultAgent !== undefined ? j.self.defaultAgent : (selfState.defaultAgent ?? null),
          // daemon 的 self.agents 是对象（agentId/kind/label/status/lastSeenAt）；别 map(String)
          // 否则面板/工具拿不到 agent 细节（旧实现全变成 "[object Object]"）。
          agents: Array.isArray(j.self.agents)
            ? j.self.agents.map((a) => (typeof a === "string" ? { agentId: a } : a)).filter((a) => a && a.agentId)
            : selfState.agents ?? [],
        });
      }
      emit("change");
    } catch {
      /* daemon 暂时不可用：保留上一次快照（离线判定交给 online 字段） */
    }
  }

  return {
    get instanceId() {
      return selfState.id || "";
    },
    get port() {
      return Number(selfState.port) || 0;
    },
    transports: ["lan"],
    selfRecord() {
      return {
        app: "dsh-mesh",
        v: 2,
        proto: "dsh-mesh",
        id: selfState.id || "",
        machine: selfState.machine || "",
        hostname: selfState.hostname || "",
        host: selfState.host || "",
        port: Number(selfState.port) || 0,
        version: selfState.version || "",
        os: selfState.os || "",
        osInfo: selfState.osInfo ?? null,
        systems: selfState.systems ?? null,
        user: selfState.user || "",
        profile: selfState.profile || "",
        mac: selfState.mac || "",
        fingerprint: selfState.fingerprint || "",
        tailnetIps: Array.isArray(selfState.tailnetIps) ? selfState.tailnetIps : [],
        tailnetIp: selfState.tailnetIp || "",
        capabilities: selfState.capabilities ?? null,
        capabilitySummary: selfState.capabilitySummary || "",
        agents: Array.isArray(selfState.agents) ? selfState.agents : [],
        defaultAgent: selfState.defaultAgent ?? null,
        transports: ["lan"],
      };
    },
    peers() {
      return cache.slice();
    },
    on(event, fn) {
      if (typeof fn !== "function") return this;
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
      return this;
    },
    start() {
      if (timer) return;
      void refresh();
      timer = setInterval(() => void refresh(), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    announceNow() {},
    note() {
      return false;
    },
    forget() {},
    markEndpoint() {},
    setPort() {},
    setMachine() {},
    setMeta() {},
    restore() {
      return 0;
    },
    isRestoredOnly() {
      return false;
    },
    /** 测试/桥接用：立刻刷新一次并返回 peers。 */
    async refreshNow() {
      await refresh();
      return cache.slice();
    },
  };
}
