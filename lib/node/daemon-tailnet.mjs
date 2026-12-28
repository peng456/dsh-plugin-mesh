/**
 * daemon-node 托管的 Tailscale（tsnet）生命周期管理器。
 *
 * 职责：
 *   · 整机唯一持有 tsnet sidecar 进程（退出 DSH Desktop 不再断网，纯插件机也可使用）；
 *   · 统一管理多通道配置（state.json，绝不对外回传 authKey 明文）、启停、重新登录与自动启动；
 *   · 与 DSH / AGY / OpenCode / Cursor / /mesh/v1/ui / CLI / MCP 共享同一套控制面。
 */
import { randomBytes } from "node:crypto";
import { resolveTailnetChannels } from "../tsnet/channels.js";
import { binaryInfo } from "../tsnet/download.js";
import { TsnetNode, channelKey, channelSignature } from "../tsnet/manager.js";
import { resolveMeshSwitch } from "../switch.js";

function channelView(channel, node, livePeersCount) {
  const st = node && typeof node.status === "function" ? node.status() : null;
  const peers = Array.isArray(st?.peers) ? st.peers : [];
  return {
    id: channel.id,
    label: channel.label,
    enabled: channel.enabled !== false,
    controlUrl: channel.controlUrl || "",
    hostname: channel.hostname || "",
    authKeySaved: Boolean(channel.authKey),
    phase: st?.phase || (channel.enabled ? "stopped" : "disabled"),
    selfIpv4: String(st?.selfIpv4 || ""),
    authUrl: String(st?.authUrl || ""),
    error: String(st?.error || ""),
    hint: String(st?.hint || ""),
    peersCount: Number.isFinite(livePeersCount) ? livePeersCount : peers.length,
    reused: Boolean(st?.reused),
  };
}

export function createDaemonTailnet({
  loadState = () => ({}),
  saveState = () => ({}),
  discovery = null,
  getHttpPort = () => 0,
  getMachineName = () => "",
  log = () => {},
  warn = () => {},
  disabled = false,
  TsnetNodeClass = TsnetNode,
} = {}) {
  const nodes = new Map();
  const peerCounts = new Map();

  const currentChannels = () => resolveTailnetChannels({ config: {}, state: loadState() || {} });
  const isInternetOff = () => resolveMeshSwitch(loadState() || {}).internet === true;

  function setChannelPeers(id, count) {
    peerCounts.set(channelKey(id), Math.max(0, Number(count) || 0));
  }

  function syncMeta() {
    if (!discovery || typeof discovery.setMeta !== "function") return;
    const ips = [];
    for (const node of nodes.values()) {
      const st = typeof node.status === "function" ? node.status() : null;
      if (st?.selfIpv4) ips.push(String(st.selfIpv4));
    }
    const uniq = [...new Set(ips.filter(Boolean))];
    const cur = discovery.selfRecord?.()?.tailnetIps ?? [];
    if (JSON.stringify(cur) !== JSON.stringify(uniq)) {
      discovery.setMeta({ tailnetIps: uniq });
    }
  }

  function getStatus() {
    const channels = currentChannels().map((c) => channelView(c, nodes.get(c.id) ?? null, peerCounts.get(c.id)));
    const tailnetIps = [...new Set(channels.map((c) => c.selfIpv4).filter(Boolean))];
    let binaryReady = false;
    try {
      const info = binaryInfo();
      binaryReady = Boolean(info?.installed ?? info?.present ?? info?.exists ?? info?.ready);
    } catch { binaryReady = false; }
    return {
      ok: true,
      disabled: Boolean(disabled),
      internetOff: isInternetOff(),
      binaryReady,
      channels,
      tailnetIps,
    };
  }

  async function stopChannel(id = "") {
    const target = id ? channelKey(id) : "";
    const ids = target ? [target] : [...nodes.keys()];
    let stopped = 0;
    for (const k of ids) {
      const node = nodes.get(k);
      if (!node) continue;
      nodes.delete(k);
      try { await node.stop?.(); } catch { /* ignore */ }
      stopped += 1;
    }
    if (stopped > 0) syncMeta();
    return stopped;
  }

  async function startOne(channel) {
    const existing = nodes.get(channel.id);
    const sig = channelSignature(channel);
    const live = existing && ["running", "needs-login", "starting", "downloading"].includes(existing.phase);
    if (live && existing.signature === sig) {
      const port = Number(getHttpPort()) || 0;
      if (existing.phase === "running" && port > 0 && typeof existing.registerForward === "function") {
        await existing.registerForward(port).catch(() => {});
      }
      return { id: channel.id, ok: true, reused: true };
    }
    if (existing) {
      nodes.delete(channel.id);
      try { await existing.stop?.(); } catch { /* ignore */ }
    }
    const node = new TsnetNodeClass({
      config: {},
      channel,
      log: (m) => log(`[tailnet:${channel.label}] ${m}`),
      warn,
      machineName: String(getMachineName() || ""),
    });
    nodes.set(channel.id, node);
    node.on?.("status", (s) => {
      if (s?.phase === "error" && s?.error) warn(`通道 ${channel.label}：${s.error}`);
      syncMeta();
    });
    try {
      const res = await node.start();
      const port = Number(getHttpPort()) || 0;
      if (port > 0 && typeof node.registerForward === "function") {
        await node.registerForward(port);
      }
      syncMeta();
      return { id: channel.id, ok: true, reused: Boolean(res?.reused) };
    } catch (err) {
      syncMeta();
      return { id: channel.id, ok: false, error: String(err?.message ?? err) };
    }
  }

  async function saveConfig(body = {}) {
    if (Array.isArray(body?.channels)) {
      const existing = currentChannels();
      const byId = new Map(existing.map((c) => [c.id, c]));
      const used = new Set();
      const next = [];
      for (const item of body.channels) {
        if (!item || typeof item !== "object") continue;
        const rawLabel = String(item.label ?? "").trim().slice(0, 60);
        const rawControl = String(item.controlUrl ?? "").trim();
        let id = channelKey(item.id, "");
        if (!id) {
          do {
            id = `ch-${randomBytes(4).toString("hex")}`;
          } while (used.has(id) || (byId.has(id) && !item.id));
        }
        if (used.has(id)) {
          return { ok: false, status: 400, error: `通道 id 重复：${id}` };
        }
        used.add(id);
        const prev = byId.get(id);
        const incomingKey = typeof item.authKey === "string" ? item.authKey.trim() : "";
        const authKey = item.clearAuthKey === true ? "" : incomingKey || prev?.authKey || "";
        next.push({
          id,
          label: rawLabel || prev?.label || `Tailnet ${next.length + 1}`,
          authKey,
          controlUrl: rawControl || (item.controlUrl === "" ? "" : prev?.controlUrl || ""),
          hostname: String(item.hostname ?? "").trim() || (item.hostname === "" ? "" : prev?.hostname || ""),
          enabled: item.enabled !== false,
        });
      }
      if (next.length === 0) {
        await stopChannel("");
        saveState({
          tsnetChannels: [],
          tsnetEnabled: false,
          tsnetAuthKey: "",
          tsnetControlUrl: "",
          tsnetHostname: "",
        });
        log("tailnet 通道已全部清空");
        return { ...getStatus(), enabled: false, authKeySaved: false, controlUrl: "", hostname: "" };
      }
      saveState({
        tsnetChannels: next,
        tsnetEnabled: next.some((c) => c.enabled),
      });
      for (const [id, node] of [...nodes.entries()]) {
        const spec = next.find((c) => c.id === id);
        const keep = spec && spec.enabled && node.signature === channelSignature(spec);
        if (!keep) {
          nodes.delete(id);
          try { await node.stop?.(); } catch { /* ignore */ }
        }
      }
      syncMeta();
      const status = getStatus();
      return {
        ...status,
        enabled: next.some((c) => c.enabled),
        authKeySaved: status.channels.some((c) => c.authKeySaved),
        controlUrl: status.channels[0]?.controlUrl ?? "",
        hostname: status.channels[0]?.hostname ?? "",
      };
    }

    // 单通道增改（兼容旧表单 / CLI / MCP）
    const existing = currentChannels();
    const wantId = String(body?.id ?? "").trim() ? channelKey(body.id, "") : "";
    const next = existing.map((c) => ({
      id: c.id,
      label: c.label,
      authKey: c.authKey,
      controlUrl: c.controlUrl,
      hostname: c.hostname,
      enabled: c.enabled,
    }));
    let target = wantId ? next.find((c) => c.id === wantId) : (next.find((c) => c.id === "default") ?? next[0]);
    if (!target) {
      target = {
        id: wantId || "default",
        label: String(body?.label ?? "").trim().slice(0, 60) || "Tailscale",
        authKey: "",
        controlUrl: "",
        hostname: "",
        enabled: true,
      };
      next.push(target);
    }
    if (typeof body?.label === "string" && body.label.trim()) target.label = body.label.trim().slice(0, 60);
    if (typeof body?.authKey === "string" && body.authKey.trim()) target.authKey = body.authKey.trim();
    if (body?.clearAuthKey === true) target.authKey = "";
    if (typeof body?.controlUrl === "string") target.controlUrl = body.controlUrl.trim();
    if (typeof body?.hostname === "string") target.hostname = body.hostname.trim();
    if (typeof body?.enabled === "boolean") target.enabled = body.enabled;
    saveState({
      tsnetChannels: next,
      tsnetEnabled: next.some((c) => c.enabled),
    });
    const oldNode = nodes.get(target.id);
    if (oldNode && (!target.enabled || oldNode.signature !== channelSignature(target))) {
      nodes.delete(target.id);
      try { await oldNode.stop?.(); } catch { /* ignore */ }
    }
    syncMeta();
    const status = getStatus();
    return {
      ...status,
      enabled: next.some((c) => c.enabled),
      authKeySaved: status.channels.some((c) => c.authKeySaved),
      controlUrl: target.controlUrl || "",
      hostname: target.hostname || "",
    };
  }

  async function start({ id = "" } = {}) {
    if (disabled) {
      return { ok: false, status: 409, error: "当前 daemon 以 --no-tsnet 启动，已禁用 Tailscale" };
    }
    if (isInternetOff()) {
      return { ok: false, status: 409, closed: true, error: "互联网 mesh 已关闭 — 开启后再启动 Tailscale 通道" };
    }
    const wantId = String(id ?? "").trim();
    const all = currentChannels();
    const targets = wantId ? all.filter((c) => c.id === channelKey(wantId)) : all.filter((c) => c.enabled);
    if (targets.length === 0) {
      return {
        ok: false,
        status: 404,
        error: wantId ? `没有 id 为 ${wantId} 的通道` : "没有启用的 Tailscale 通道，请先配置通道",
      };
    }
    const results = [];
    for (const c of targets) {
      results.push(await startOne(c));
    }
    const ok = results.some((r) => r.ok);
    const status = getStatus();
    return {
      ...status,
      ok,
      results,
      ...(ok ? {} : { error: results.map((r) => `${r.id}: ${r.error}`).join("；") }),
    };
  }

  async function stop({ id = "" } = {}) {
    const stopped = await stopChannel(id);
    return { ...getStatus(), ok: true, stopped };
  }

  async function relogin({ id = "" } = {}) {
    const wantId = String(id ?? "").trim();
    const ids = wantId ? [channelKey(wantId)] : [...nodes.keys()];
    const active = ids.map((k) => nodes.get(k)).filter(Boolean);
    if (active.length === 0) {
      return { ok: false, status: 409, error: "Tailscale 通道尚未启动" };
    }
    const results = [];
    for (const node of active) {
      try {
        await node.relogin();
        const port = Number(getHttpPort()) || 0;
        if (port > 0 && typeof node.registerForward === "function") {
          await node.registerForward(port);
        }
        results.push({ id: node.channelKey || "", ok: true });
      } catch (err) {
        results.push({ id: node.channelKey || "", ok: false, error: String(err?.message ?? err) });
      }
    }
    syncMeta();
    return { ...getStatus(), ok: results.some((r) => r.ok), results };
  }

  async function bootAutoStart() {
    if (disabled || isInternetOff()) return;
    const enabled = currentChannels().filter((c) => c.enabled);
    if (!enabled.length) return;
    for (const c of enabled) {
      const r = await startOne(c);
      if (!r.ok) log(`[tailnet:${c.label}] 自动启动失败：${r.error}`);
    }
  }

  return {
    getStatus,
    saveConfig,
    start,
    stop,
    relogin,
    bootAutoStart,
    setChannelPeers,
    stopAll: () => stopChannel(""),
    syncMeta,
  };
}
