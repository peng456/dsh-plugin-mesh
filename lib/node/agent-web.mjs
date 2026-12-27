/**
 * Agent WebUI 发现、隧道转发与本地观看端回环代理。
 *
 * 覆盖两类场景：
 *   1) 对端 / 本机访问 DSH Desktop WebUI（dsh:default，默认只听 127.0.0.1 动态端口，靠 .credentials.yaml 签 dsh-auth-* 会话 Cookie）；
 *   2) 对端 / 本机访问 Antigravity WebUI —— LAN Mobile Bridge（antigravity:desktop，默认 18440 端口，支持 none / 6 位 code / token，靠 auth.json 签 lan_bridge_session Cookie，同时提供手机直连 URL）。
 *
 * 安全边界：
 *   · 公开名片（/health、组播、peers）只暴露脱敏布尔徽章 `webUi: { kind, label }`，绝不含端口、token 或验证码；
 *   · `/mesh/v1/web-url` 与 `/mesh/peer-web/*` 均受 `x-dsh-mesh-token`（AUTH_TOKEN）保护，隧道额外校验 12h HMAC 票据；
 *   · 观看端通过本机 `127.0.0.1:<随机端口>` 回环反代挂载根路径 `/`，前端根路径静态资源、`/api/*`、SSE（`/api/events`）与 WebSocket（`/api/remote.mux`）零路径改造即可工作，且支持经 tsnet `/__tsnet/dial` 穿透 Tailscale。
 */
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer, Agent as HttpAgent, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createSecretReader, signSessionCookie } from "../desktop-auth.js";
import {
  PEER_WEB_PREFIX,
  PEER_WEB_TICKET_HEADER,
  createPeerWebTicket,
  peerWebRemainder,
} from "../peer-web.js";
import { isTailnetAddress } from "../tsnet/bridge.js";

const execFileAsync = promisify(execFile);
const upstreamAgent = new HttpAgent({ keepAlive: true, maxSockets: 24, maxFreeSockets: 8, timeout: 30_000 });

export const AGENT_WEB_SUBPREFIX = `${PEER_WEB_PREFIX}/__agent`;

/** 解析隧道请求路径：兼容默认 `/mesh/peer-web/...`（dsh:default）与 `/mesh/peer-web/__agent/<agentId>/...`。 */
export function parseAgentWebTunnelUrl(rawUrl) {
  const text = String(rawUrl ?? "/");
  const qAt = text.indexOf("?");
  const pathname = qAt === -1 ? text : text.slice(0, qAt);
  if (pathname === AGENT_WEB_SUBPREFIX || pathname.startsWith(`${AGENT_WEB_SUBPREFIX}/`)) {
    const after = pathname.slice(AGENT_WEB_SUBPREFIX.length).replace(/^\/+/, "");
    const slash = after.indexOf("/");
    const encodedId = slash === -1 ? after : after.slice(0, slash);
    if (!encodedId) return null;
    let agentId = "";
    try {
      agentId = decodeURIComponent(encodedId);
    } catch {
      return null;
    }
    const restPath = slash === -1 ? "/" : after.slice(slash) || "/";
    if (qAt === -1) return { agentId, remainder: restPath };
    const kept = text
      .slice(qAt + 1)
      .split("&")
      .filter((part) => part && part !== "t" && !part.startsWith("t="));
    return { agentId, remainder: kept.length ? `${restPath}?${kept.join("&")}` : restPath };
  }
  const rem = peerWebRemainder(text);
  if (rem === undefined) return null;
  return { agentId: "dsh:default", remainder: rem };
}

/** 生成 LAN Mobile Bridge 的服务端会话 Cookie（与 lan-mobile-bridge/sidecars/web-bridge/server.mjs 同构）。 */
export function signLanMobileCookie({ mode = "none", code = "", token = "" } = {}) {
  if (mode === "none") return "";
  const secret = mode === "code" ? String(code || "").trim() : mode === "token" ? String(token || "").trim() : "";
  if (!secret) return "";
  const val = createHmac("sha256", secret).update(`lan-bridge:${mode}`).digest("hex");
  return `lan_bridge_session=${encodeURIComponent(val)}`;
}

/** 生成 LAN Mobile Bridge 供手机/浏览器直连的带参 URL（仅在已鉴权通道或本机回环返回）。 */
export function buildLanMobileDirectUrl({ host = "127.0.0.1", port = 18440, mode = "none", code = "", token = "" } = {}) {
  const base = `http://${host}:${port}/`;
  if (mode === "code" && code) return `${base}?code=${encodeURIComponent(String(code).trim())}`;
  if (mode === "token" && token) return `${base}?token=${encodeURIComponent(String(token).trim())}`;
  return base;
}

/** 快速探测本机回环端口是否在监听。 */
export function probeLoopbackPort(port, timeoutMs = 450) {
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const sock = netConnect({ host: "127.0.0.1", port: p });
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

/** 从指定进程 PID 反查其监听的 127.0.0.1 Web 端口（DSH Desktop 未写 webPort 时的零重启兜底）。 */
async function detectProcessLoopbackPort(pid, excludePorts = new Set()) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return 0;
  try {
    const { stdout } = await execFileAsync("lsof", ["-nP", "-a", "-p", String(n), "-iTCP", "-sTCP:LISTEN"], {
      timeout: 1500,
    });
    for (const line of String(stdout || "").split(/\r?\n/)) {
      const m = /(?:127\.0\.0\.1|\*|localhost):(\d+)\s+\(LISTEN\)/i.exec(line);
      if (!m) continue;
      const port = Number(m[1]);
      if (port > 0 && !excludePorts.has(port)) return port;
    }
  } catch {
    /* lsof 不可用或进程已退出 */
  }
  return 0;
}

function mergeCookieHeader(existingCookie, injectedPair) {
  if (!injectedPair) return existingCookie;
  const eq = injectedPair.indexOf("=");
  const key = eq > 0 ? injectedPair.slice(0, eq).trim() : "";
  const kept = String(existingCookie || "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s && (!key || !s.startsWith(`${key}=`)));
  kept.push(injectedPair);
  return kept.join("; ");
}

function readLanMobileAuth(lanBridgeDir) {
  const authFile = join(lanBridgeDir, "auth.json");
  try {
    if (!existsSync(authFile)) return { mode: "none", code: "", token: "" };
    const raw = JSON.parse(readFileSync(authFile, "utf8"));
    const mode = ["none", "code", "token"].includes(String(raw?.mode)) ? String(raw.mode) : "code";
    return {
      mode,
      code: String(raw?.code ?? "").trim(),
      token: String(raw?.token ?? "").trim(),
    };
  } catch {
    return { mode: "none", code: "", token: "" };
  }
}

export function createAgentWebRegistry({
  dshHome = join(homedir(), ".dsh"),
  meshDir = "",
  lanBridgeDir = join(homedir(), ".gemini", "config", "plugins", "lan-mobile-bridge", "sidecars", "web-bridge"),
  lanBridgePort = Number(process.env.LAN_BRIDGE_PORT || 18440) || 18440,
  dshWebPortOverride = 0,
  meshPortOf = () => 45917,
  lanHostOf = () => "127.0.0.1",
  selfMachineOf = () => "",
  secretOf = () => "",
  meshFetch = fetch,
  dialTailnet = null,
  log = () => {},
} = {}) {
  const readDshSecret = createSecretReader(join(dshHome, ".credentials.yaml"));
  let targetsCache = new Map();
  let lastProbeAt = 0;
  let probing = null;
  let cachedPidPort = { pid: 0, port: 0 };

  // 观看端回环代理缓存：key = `${peerKey}::${agentId}` -> { port, server, url, lanUrl, lastUsedAt }
  const viewers = new Map();

  function readBridgeState() {
    if (!meshDir) return null;
    const f = join(meshDir, "bridge-state.json");
    try {
      if (!existsSync(f)) return null;
      return JSON.parse(readFileSync(f, "utf8"));
    } catch {
      return null;
    }
  }

  function readCustomAgentWebConfig() {
    if (!meshDir) return {};
    const f = join(meshDir, "agent-web.json");
    try {
      if (!existsSync(f)) return {};
      const j = JSON.parse(readFileSync(f, "utf8"));
      return j && typeof j === "object" && !Array.isArray(j) ? j : {};
    } catch {
      return {};
    }
  }

  async function resolveDshWebTarget() {
    if (Number(dshWebPortOverride) > 0) {
      const ok = await probeLoopbackPort(dshWebPortOverride);
      if (ok) {
        return {
          agentId: "dsh:default",
          kind: "dsh-web",
          label: "DSH WebUI",
          port: Number(dshWebPortOverride),
          bind: "127.0.0.1",
          cookieFor: (authority) => {
            const sec = readDshSecret();
            return sec ? signSessionCookie(sec, authority).header : "";
          },
        };
      }
    }
    const bs = readBridgeState();
    let port = Number(bs?.webPort) || 0;
    const bind = String(bs?.webBind || "127.0.0.1");
    const pid = Number(bs?.pid) || 0;
    if (port > 0 && !(await probeLoopbackPort(port))) port = 0;
    if (!port && pid > 0) {
      if (cachedPidPort.pid === pid && cachedPidPort.port > 0 && (await probeLoopbackPort(cachedPidPort.port))) {
        port = cachedPidPort.port;
      } else {
        const meshPort = Number(meshPortOf()) || 45917;
        const detected = await detectProcessLoopbackPort(pid, new Set([meshPort]));
        if (detected > 0 && (await probeLoopbackPort(detected))) {
          cachedPidPort = { pid, port: detected };
          port = detected;
        }
      }
    }
    if (!port) return null;
    return {
      agentId: "dsh:default",
      kind: "dsh-web",
      label: "DSH WebUI",
      port,
      bind,
      cookieFor: (authority) => {
        const sec = readDshSecret();
        return sec ? signSessionCookie(sec, authority).header : "";
      },
    };
  }

  async function resolveLanMobileTarget() {
    if (!lanBridgePort || !(await probeLoopbackPort(lanBridgePort))) return null;
    const hasDir = lanBridgeDir && existsSync(lanBridgeDir);
    return {
      agentId: "antigravity:desktop",
      kind: "lan-mobile-bridge",
      label: "Antigravity WebUI (LAN Mobile)",
      port: lanBridgePort,
      bind: "0.0.0.0",
      getAuth: () => (hasDir ? readLanMobileAuth(lanBridgeDir) : { mode: "none", code: "", token: "" }),
      cookieFor: () => {
        const auth = hasDir ? readLanMobileAuth(lanBridgeDir) : { mode: "none", code: "", token: "" };
        return signLanMobileCookie(auth);
      },
    };
  }

  async function refreshLocalTargets({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - lastProbeAt < 10_000 && targetsCache.size > 0) return targetsCache;
    if (probing) return probing;
    probing = (async () => {
      const next = new Map();
      const [dshTarget, agyTarget] = await Promise.all([
        resolveDshWebTarget().catch(() => null),
        resolveLanMobileTarget().catch(() => null),
      ]);
      if (dshTarget) next.set(dshTarget.agentId, dshTarget);
      if (agyTarget) next.set(agyTarget.agentId, agyTarget);

      const custom = readCustomAgentWebConfig();
      for (const [agentId, cfg] of Object.entries(custom)) {
        const port = Number(cfg?.port) || 0;
        if (!agentId || port <= 0) continue;
        if (await probeLoopbackPort(port)) {
          next.set(agentId, {
            agentId,
            kind: String(cfg.kind || "custom-web").slice(0, 32),
            label: String(cfg.label || `${agentId} WebUI`).slice(0, 48),
            port,
            bind: String(cfg.bind || "127.0.0.1"),
            cookieFor: () => String(cfg.cookie || ""),
          });
        }
      }
      targetsCache = next;
      lastProbeAt = Date.now();
      return targetsCache;
    })().finally(() => {
      probing = null;
    });
    return probing;
  }

  /** 给公开名片用的脱敏徽章（绝不含端口、URL 或密钥）。 */
  function publicBadgeFor(agentId) {
    const hit = targetsCache.get(String(agentId ?? "").trim());
    if (!hit) return null;
    return { kind: hit.kind, label: hit.label };
  }

  /** 装饰 agent 列表：把本机已探活的 WebUI 脱敏徽章挂到对应 agent 上。 */
  function enrichAgentsWithWebUi(agents) {
    return (Array.isArray(agents) ? agents : []).map((a) => {
      if (!a || !a.agentId) return a;
      const badge = publicBadgeFor(a.agentId) || (a.webUi && a.webUi.label ? { kind: String(a.webUi.kind || "web"), label: String(a.webUi.label) } : null);
      return badge ? { ...a, webUi: badge } : a;
    });
  }

  function listPublicWebApps() {
    const lanHost = lanHostOf();
    return [...targetsCache.values()].map((t) => ({
      agentId: t.agentId,
      kind: t.kind,
      label: t.label,
      port: t.port,
      bind: t.bind,
      lanReachable: t.bind === "0.0.0.0" && Boolean(lanHost) && lanHost !== "127.0.0.1",
    }));
  }

  /** 已鉴权 `/mesh/v1/web-url` 响应构造：兼容旧版无参默认 DSH WebUI 与 `?agent=<agentId>` 指定 Agent WebUI。 */
  async function describeWebUrl({ agentId = "", fallbackAny = false } = {}) {
    await refreshLocalTargets();
    const webApps = listPublicWebApps();
    const wanted = String(agentId ?? "").trim();
    let target = wanted ? targetsCache.get(wanted) : targetsCache.get("dsh:default");
    if (!target && !wanted && fallbackAny && targetsCache.size > 0) {
      target = targetsCache.values().next().value;
    }
    if (!target) {
      return {
        ok: false,
        supported: false,
        agentId: wanted || "dsh:default",
        webApps,
        error: wanted
          ? `本机 agent「${wanted}」当前没有运行中的 WebUI`
          : webApps.length
            ? `本机 DSH WebUI 未就绪；可用其它 Agent WebUI：${webApps.map((w) => w.agentId).join(", ")}`
            : "本端当前没有可用的 WebUI",
      };
    }

    const lanHost = lanHostOf() || "127.0.0.1";
    const lanReachable = target.bind === "0.0.0.0" && Boolean(lanHost) && lanHost !== "127.0.0.1";
    const meshPort = Number(meshPortOf()) || 0;
    const secret = String(secretOf() ?? "");
    const isDefaultDsh = target.agentId === "dsh:default";
    const tunnelPrefix = meshPort > 0
      ? (isDefaultDsh ? PEER_WEB_PREFIX : `${AGENT_WEB_SUBPREFIX}/${encodeURIComponent(target.agentId)}`)
      : "";
    const ticket = tunnelPrefix ? createPeerWebTicket(secret) : "";
    const tunnelUrl = tunnelPrefix && lanHost && lanHost !== "127.0.0.1" && meshPort > 0
      ? `http://${lanHost}:${meshPort}${tunnelPrefix}/`
      : "";

    let url = `http://${lanReachable ? lanHost : "127.0.0.1"}:${target.port}/`;
    let authMode = "";
    if (target.kind === "lan-mobile-bridge" && typeof target.getAuth === "function") {
      const auth = target.getAuth();
      authMode = auth.mode;
      url = buildLanMobileDirectUrl({
        host: lanReachable ? lanHost : "127.0.0.1",
        port: target.port,
        mode: auth.mode,
        code: auth.code,
        token: auth.token,
      });
    }

    return {
      ok: true,
      supported: true,
      agentId: target.agentId,
      kind: target.kind,
      label: target.label,
      ...(authMode ? { authMode } : {}),
      url,
      directUrl: url,
      bind: target.bind,
      lanReachable,
      port: target.port,
      ...(ticket
        ? {
            tunnel: {
              ...(tunnelUrl ? { url: tunnelUrl } : {}),
              prefix: tunnelPrefix,
              ticket,
              header: PEER_WEB_TICKET_HEADER,
            },
          }
        : {}),
      webApps,
    };
  }

  function rewriteUpstreamHeaders(incoming, target) {
    const authority = `127.0.0.1:${target.port}`;
    const headers = { ...incoming, host: authority };
    headers.origin = `http://${authority}`;
    if (headers.referer !== undefined) headers.referer = `http://${authority}/`;
    if (String(headers["sec-fetch-site"] ?? "") === "cross-site") headers["sec-fetch-site"] = "same-origin";
    delete headers[PEER_WEB_TICKET_HEADER];
    delete headers["x-dsh-mesh-token"];
    // 压缩交给本地/直连处理，避免 HTML / SSE 被二次压缩或缓冲
    delete headers["accept-encoding"];
    const injectedCookie = typeof target.cookieFor === "function" ? target.cookieFor(authority) : "";
    if (injectedCookie) {
      headers.cookie = mergeCookieHeader(headers.cookie, injectedCookie);
    }
    return headers;
  }

  /** 处理入站 `/mesh/peer-web/*` HTTP 隧道请求（调用方已完成 token + ticket 鉴权）。 */
  async function handleTunnelHttp(req, res) {
    const parsed = parseAgentWebTunnelUrl(req.url ?? "/");
    if (!parsed) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found\n");
      return;
    }
    let target = targetsCache.get(parsed.agentId);
    if (!target) {
      await refreshLocalTargets({ force: true });
      target = targetsCache.get(parsed.agentId);
    }
    if (!target) {
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
      res.end(`本端没有可用的 WebUI（${parsed.agentId}）。\n`);
      return;
    }
    const headers = rewriteUpstreamHeaders(req.headers, target);
    const up = httpRequest(
      {
        host: "127.0.0.1",
        port: target.port,
        method: req.method,
        path: parsed.remainder,
        headers,
        agent: upstreamAgent,
      },
      (reply) => {
        const out = { ...reply.headers };
        delete out["set-cookie"];
        delete out["transfer-encoding"];
        const isSse = /^text\/event-stream/i.test(String(out["content-type"] ?? ""));
        res.writeHead(reply.statusCode ?? 502, out);
        if (isSse && typeof res.flushHeaders === "function") res.flushHeaders();
        reply.pipe(res);
      },
    );
    up.on("error", (err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      res.end(`连不上本机 WebUI（${target.agentId}）：${err?.message ?? err}\n`);
    });
    if (req.readableEnded) up.end();
    else req.pipe(up);
  }

  /** 处理入站 `/mesh/peer-web/*` WebSocket Upgrade（如 DSH `/api/remote.mux`）。 */
  async function handleTunnelUpgrade(req, socket, head) {
    const parsed = parseAgentWebTunnelUrl(req.url ?? "/");
    if (!parsed) {
      socket.destroy();
      return;
    }
    let target = targetsCache.get(parsed.agentId);
    if (!target) {
      await refreshLocalTargets({ force: true });
      target = targetsCache.get(parsed.agentId);
    }
    if (!target) {
      socket.destroy();
      return;
    }
    const headers = rewriteUpstreamHeaders(req.headers, target);
    const upSock = netConnect(target.port, "127.0.0.1", () => {
      const lines = [`${req.method} ${parsed.remainder} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) {
        if (v === undefined) continue;
        for (const item of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${item}`);
      }
      upSock.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head && head.length) upSock.write(head);
      upSock.pipe(socket);
      socket.pipe(upSock);
    });
    upSock.on("error", () => socket.destroy());
    socket.on("error", () => upSock.destroy());
  }

  /**
   * 为本机面板 / MCP 创建或复用一个 `127.0.0.1:<随机端口>/` 根路径观看代理：
   *   · peer === "local"：直通本机目标端口并自动附带服务端签名 Cookie，同时返回手机可用的 lanUrl；
   *   · peer === 远端机器：先调对端 `/mesh/v1/web-url` 拿隧道票据（支持 LAN 与 Tailscale），
   *     再在本机回环口挂载根路径反代，把每个请求与 WS Upgrade 加上配对码和票据转给对端隧道。
   */
  async function openViewer({ peer = "local", peerRecord = null, agentId = "" } = {}) {
    const isLocal = !peer || peer === "local" || peer === "本机";
    if (isLocal) {
      const desc = await describeWebUrl({ agentId, fallbackAny: !agentId });
      if (!desc.ok) return desc;
      const target = targetsCache.get(desc.agentId);
      const key = `local::${desc.agentId}`;
      const existing = viewers.get(key);
      if (existing && existing.targetPort === target.port) {
        existing.lastUsedAt = Date.now();
        return {
          ok: true,
          peer: "local",
          agentId: desc.agentId,
          kind: desc.kind,
          label: desc.label,
          url: existing.url,
          lanUrl: desc.lanReachable ? desc.directUrl : "",
          webApps: desc.webApps,
        };
      }
      if (existing) {
        try { existing.server.close(); } catch { /* ignore */ }
        viewers.delete(key);
      }
      const viewer = await startLoopbackProxy({
        connectHost: "127.0.0.1",
        connectPort: target.port,
        pathPrefix: "",
        buildHeaders: (inHeaders) => rewriteUpstreamHeaders(inHeaders, target),
      });
      const entry = {
        ...viewer,
        targetPort: target.port,
        lastUsedAt: Date.now(),
      };
      viewers.set(key, entry);
      return {
        ok: true,
        peer: "local",
        agentId: desc.agentId,
        kind: desc.kind,
        label: desc.label,
        url: viewer.url,
        lanUrl: desc.lanReachable ? desc.directUrl : "",
        webApps: desc.webApps,
      };
    }

    if (!peerRecord || !peerRecord.host || !peerRecord.port) {
      return { ok: false, error: `对端「${peer}」当前没有可达地址` };
    }
    const secret = String(secretOf() ?? "");
    const selfMachine = String(selfMachineOf?.() ?? "").trim();
    const qs = agentId ? `?agent=${encodeURIComponent(agentId)}` : "?fallback=1";
    const endpointUrl = `http://${peerRecord.host}:${peerRecord.port}/mesh/v1/web-url${qs}`;
    let rb = null;
    let status = 0;
    try {
      const r = await meshFetch(endpointUrl, {
        method: "GET",
        headers: {
          ...(secret ? { "x-dsh-mesh-token": secret } : {}),
          ...(selfMachine ? { "x-dsh-mesh-machine": selfMachine } : {}),
        },
        timeoutMs: 6000,
      });
      status = r.status;
      rb = await r.json().catch(() => ({}));
    } catch (err) {
      return { ok: false, error: `请求对端 ${peer} 的 /mesh/v1/web-url 失败：${err?.message ?? err}` };
    }
    if (!rb || rb.ok !== true) {
      const rawErr = String(rb?.error ?? "").trim();
      const isMissingRoute = status === 404 && (!rawErr || /没有这个接口|not found/i.test(rawErr));
      return {
        ok: false,
        supported: rb?.supported === true,
        webApps: Array.isArray(rb?.webApps) ? rb.webApps : [],
        error: isMissingRoute
          ? `对端「${peerRecord.machine || peer}」（版本 ${peerRecord.version || "未知"}）不支持 /mesh/v1/web-url 隧道，请升级对端 dsh-plugin-mesh 插件`
          : (rawErr || `对端未提供可用的 WebUI（HTTP ${status || "?"}）`),
      };
    }

    const resolvedAgent = String(rb.agentId || agentId || "dsh:default");
    const tunnel = rb.tunnel && typeof rb.tunnel === "object" ? rb.tunnel : null;
    // 若对端没有隧道但给出了局域网直连 URL（例如旧版 web profile 或直连 LAN Mobile），非 tailnet 时可直接返回
    if ((!tunnel || !tunnel.prefix || !tunnel.ticket) && rb.url && !isTailnetAddress(peerRecord.host)) {
      return {
        ok: true,
        peer: peerRecord.machine || peer,
        agentId: resolvedAgent,
        kind: String(rb.kind || "web"),
        label: String(rb.label || `${peerRecord.machine || peer} WebUI`),
        url: String(rb.url),
        directUrl: String(rb.url),
        webApps: Array.isArray(rb.webApps) ? rb.webApps : [],
      };
    }

    if (!tunnel || !tunnel.prefix || !tunnel.ticket) {
      return {
        ok: false,
        webApps: Array.isArray(rb.webApps) ? rb.webApps : [],
        error: `对端「${peerRecord.machine || peer}」未返回可用的 Mesh Web 隧道票据`,
      };
    }

    let connectHost = peerRecord.host;
    let connectPort = Number(peerRecord.port);
    if (isTailnetAddress(connectHost)) {
      if (typeof dialTailnet !== "function") {
        return { ok: false, error: `对端位于 Tailscale（${connectHost}），但本机 tsnet 流拨号不可用` };
      }
      const dialed = await dialTailnet(`${connectHost}:${connectPort}`);
      if (!dialed || !dialed.port) {
        return { ok: false, error: dialed?.error || `无法建立到 ${connectHost}:${connectPort} 的 Tailscale 隧道流` };
      }
      connectHost = "127.0.0.1";
      connectPort = dialed.port;
    }

    const prefix = String(tunnel.prefix).replace(/\/+$/, "");
    const ticketHeader = String(tunnel.header || PEER_WEB_TICKET_HEADER);
    const ticket = String(tunnel.ticket);
    const key = `${peerRecord.id || peerRecord.machine || peer}::${resolvedAgent}`;
    const signature = `${connectHost}:${connectPort}${prefix}#${ticket.slice(0, 16)}`;
    const existing = viewers.get(key);
    if (existing && existing.signature === signature) {
      existing.lastUsedAt = Date.now();
      return {
        ok: true,
        peer: peerRecord.machine || peer,
        agentId: resolvedAgent,
        kind: String(rb.kind || "web"),
        label: String(rb.label || `${peerRecord.machine || peer} WebUI`),
        url: existing.url,
        directUrl: !isTailnetAddress(peerRecord.host) && rb.lanReachable ? String(rb.url || "") : "",
        webApps: Array.isArray(rb.webApps) ? rb.webApps : [],
      };
    }
    if (existing) {
      try { existing.server.close(); } catch { /* ignore */ }
      viewers.delete(key);
    }

    const viewer = await startLoopbackProxy({
      connectHost,
      connectPort,
      pathPrefix: prefix,
      buildHeaders: (inHeaders) => {
        const h = { ...inHeaders, host: `${peerRecord.host}:${peerRecord.port}` };
        h[ticketHeader] = ticket;
        if (secret) h["x-dsh-mesh-token"] = secret;
        if (selfMachine) h["x-dsh-mesh-machine"] = selfMachine;
        return h;
      },
    });
    viewers.set(key, { ...viewer, signature, lastUsedAt: Date.now() });
    log(`已挂载对端 WebUI 回环代理：${peerRecord.machine || peer}/${resolvedAgent} -> ${viewer.url}`);
    return {
      ok: true,
      peer: peerRecord.machine || peer,
      agentId: resolvedAgent,
      kind: String(rb.kind || "web"),
      label: String(rb.label || `${peerRecord.machine || peer} WebUI`),
      url: viewer.url,
      directUrl: !isTailnetAddress(peerRecord.host) && rb.lanReachable ? String(rb.url || "") : "",
      webApps: Array.isArray(rb.webApps) ? rb.webApps : [],
    };
  }

  function sweepIdleViewers(maxIdleMs = 30 * 60_000) {
    const now = Date.now();
    for (const [k, v] of viewers.entries()) {
      if (now - v.lastUsedAt > maxIdleMs) {
        try { v.server.close(); } catch { /* ignore */ }
        viewers.delete(k);
      }
    }
  }

  function closeViewer({ peer = "local", agentId = "" } = {}) {
    let closed = 0;
    const isLocal = !peer || peer === "local" || peer === "本机";
    for (const [k, v] of viewers.entries()) {
      const [kPeer, kAgent] = k.split("::");
      const matchPeer = isLocal ? kPeer === "local" : (kPeer === peer || k.startsWith(`${peer}::`));
      const matchAgent = !agentId || kAgent === agentId;
      if (matchPeer && matchAgent) {
        try { v.server.close(); } catch { /* ignore */ }
        viewers.delete(k);
        closed += 1;
      }
    }
    return { ok: true, closed };
  }

  async function closeAll() {
    for (const v of viewers.values()) {
      try { v.server.close(); } catch { /* ignore */ }
    }
    viewers.clear();
  }

  const sweepTimer = setInterval(() => sweepIdleViewers(), 60_000);
  sweepTimer.unref?.();

  return {
    refreshLocalTargets,
    publicBadgeFor,
    enrichAgentsWithWebUi,
    listPublicWebApps,
    describeWebUrl,
    handleTunnelHttp,
    handleTunnelUpgrade,
    openViewer,
    closeViewer,
    closeAll,
  };
}

function stripFrameBlockingHeaders(headers) {
  const out = { ...headers };
  delete out["transfer-encoding"];
  // 回环代理专供 Mesh 面板内嵌 <iframe> 渲染，剥除跨端口拦截头（不影响原始端口直连安全）。
  delete out["x-frame-options"];
  if (typeof out["content-security-policy"] === "string") {
    const cleaned = out["content-security-policy"]
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s && !/^frame-ancestors\b/i.test(s))
      .join("; ");
    if (cleaned) out["content-security-policy"] = cleaned;
    else delete out["content-security-policy"];
  }
  return out;
}

function startLoopbackProxy({ connectHost, connectPort, pathPrefix = "", buildHeaders }) {
  return new Promise((resolve, reject) => {
    const srv = createServer((req, res) => {
      const rawPath = String(req.url || "/");
      const upstreamPath = pathPrefix ? `${pathPrefix}${rawPath.startsWith("/") ? rawPath : `/${rawPath}`}` : rawPath;
      const up = httpRequest(
        {
          host: connectHost,
          port: connectPort,
          method: req.method,
          path: upstreamPath,
          headers: buildHeaders(req.headers),
          agent: upstreamAgent,
        },
        (reply) => {
          const out = stripFrameBlockingHeaders(reply.headers);
          const isSse = /^text\/event-stream/i.test(String(out["content-type"] ?? ""));
          res.writeHead(reply.statusCode ?? 502, out);
          if (isSse && typeof res.flushHeaders === "function") res.flushHeaders();
          reply.pipe(res);
        },
      );
      up.on("error", (err) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        res.end(`WebUI 代理转发失败：${err?.message ?? err}\n`);
      });
      if (req.readableEnded) up.end();
      else req.pipe(up);
    });

    srv.on("upgrade", (req, socket, head) => {
      const rawPath = String(req.url || "/");
      const upstreamPath = pathPrefix ? `${pathPrefix}${rawPath.startsWith("/") ? rawPath : `/${rawPath}`}` : rawPath;
      const headers = buildHeaders(req.headers);
      const upSock = netConnect(connectPort, connectHost, () => {
        const lines = [`${req.method} ${upstreamPath} HTTP/1.1`];
        for (const [k, v] of Object.entries(headers)) {
          if (v === undefined) continue;
          for (const item of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${item}`);
        }
        upSock.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head && head.length) upSock.write(head);
        upSock.pipe(socket);
        socket.pipe(upSock);
      });
      upSock.on("error", () => socket.destroy());
      socket.on("error", () => upSock.destroy());
    });

    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      resolve({ server: srv, port, url: `http://127.0.0.1:${port}/` });
    });
  });
}
