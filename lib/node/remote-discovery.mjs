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

/** 把 daemon 返回的对端记录归一成 MeshDiscovery 的形状（工具只认这些字段）。 */
export function normalizePeer(p) {
  return {
    id: String(p?.id ?? p?.nodeId ?? ""),
    machine: String(p?.machine ?? ""),
    host: String(p?.host ?? ""),
    port: Number(p?.port) || 0,
    online: p?.online !== false,
    version: String(p?.version ?? ""),
    os: String(p?.os ?? ""),
    agents: Array.isArray(p?.agents) ? p.agents.map(String) : [],
    transport: String(p?.transport ?? "lan"),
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
  const listeners = new Set();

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
          host: String(j.self.host ?? selfState.host ?? ""),
          port: Number(j.self.port ?? selfState.port ?? 0) || 0,
          version: String(j.self.version ?? selfState.version ?? ""),
          agents: Array.isArray(j.self.agents) ? j.self.agents.map(String) : selfState.agents ?? [],
        });
      }
      for (const fn of listeners) {
        try {
          fn();
        } catch {
          /* 监听器自己的错不该影响刷新 */
        }
      }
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
        host: selfState.host || "",
        port: Number(selfState.port) || 0,
        version: selfState.version || "",
        agents: Array.isArray(selfState.agents) ? selfState.agents : [],
        transports: ["lan"],
      };
    },
    peers() {
      return cache.slice();
    },
    on(_event, fn) {
      if (typeof fn === "function") listeners.add(fn);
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
