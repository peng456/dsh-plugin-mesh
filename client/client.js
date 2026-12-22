/**
 * dsh-plugin-mesh —— 浏览器侧（Client half）
 *
 * 一个“层层相扣”的 Mesh 工作台：
 *   0 层：工作台外壳（顶栏 + 三个子页：设备 / 任务 / 连接）
 *   1 层：列表（设备 / 任务）
 *   2 层：详情（选中项的完整信息）
 *   3 层：动作面板（派发任务的 sheet、配对码确认、Tailscale 高级设置）
 *
 * 设计原则只有三条：
 *   1. 首屏只回答“谁在线、能不能派活”，设置永远在第二层之后；
 *   2. 一次只给一个主操作，其余收进折叠或列表；
 *   3. 颜色、边框、状态全部走主题 token，深色模式不用另写一套。
 *
 * 仍然是一个手写 bundle：只依赖 react，不引入构建步骤；
 * 样式通过一次注入的 <style> 提供，这样才有 :hover / :focus-visible /
 * @media / prefers-reduced-motion —— 内联样式做不到这些。
 */

window.__ModuleLoader__.load({
  id: "dsh-plugin-mesh",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const react = require("react");
    const h = react.createElement;

    const PANEL_ID = "mesh";
    // 对话右侧 · Mesh 会话页签（sidebarRightTabs 的 id / kind）
    const MESH_SESSION_TAB_ID = "dsh-plugin-mesh/mesh-session";
    const MESH_SESSION_TAB_KIND = "meshSession";
    const API = "/mesh/api";
    // 对端 DSH Web 的监听端口：dsh-web-app 的部署默认值就是 3080。对端用
    // `--port` 改过的话，在本机 localStorage 写 mesh.webPort 覆盖。
    const DSH_WEB_PORT = 3080;
    const WEB_PORT_KEY = "mesh.webPort";
    const inject = ["slots"];
    const TS_KEYS_URL = "https://console.tailscale.com/admin/settings/keys";
    const TRANSFER_KEY = "mesh.transfers.v1";
    const TRANSFER_LIMIT = 50;
    // 更新与反馈都指向同一个 GitHub 仓库；邮件是 GitHub 不通时的退路
    //（作者机器上 git-over-https 到 github.com 常被重置，见 AGENTS.md）。
    const RELEASE_REPO = "peng456/dsh-plugin-mesh";
    const NEW_ISSUE_URL = `https://github.com/${RELEASE_REPO}/issues/new`;
    const FEEDBACK_MAIL = "geekstartup@163.com";
    let pluginCtx = null;

    const HOME_PREF_KEY = "mesh.home.v1";
    const HOME_CARDS = [
      { id: "overview", title: "概览", icon: "mesh", full: true },
      { id: "devices", title: "agent", icon: "device" },
      { id: "tasks", title: "最近任务", icon: "tasks" },
      { id: "pairing", title: "配对码", icon: "key" },
      { id: "tsnet", title: "互联网组网", icon: "tailscale" },
      { id: "diagnostics", title: "诊断", icon: "terminal" },
    ];
    // 诊断默认收起：主页先给“现在要做什么”，排障信息按需加回。
    const DEFAULT_HOME = ["overview", "devices", "tasks", "pairing", "tsnet"];
    const HOME_IDS = new Set(HOME_CARDS.map((c) => c.id));
    const CUSTOM_TYPES = [
      { value: "note", label: "便签", icon: "note" },
      { value: "link", label: "链接", icon: "link" },
      { value: "status", label: "指标", icon: "activity" },
      { value: "peers", label: "agent", icon: "device" },
      { value: "tasks", label: "任务", icon: "tasks" },
    ];
    const CUSTOM_ICONS = ["note", "link", "activity", "device", "tasks", "key", "tailscale", "terminal", "home", "focus"];
    const HOME_METRICS = [
      { value: "online", label: "在线设备" },
      { value: "pairing", label: "配对码" },
      { value: "tsnet", label: "互联网组网" },
      { value: "updated", label: "上次更新" },
      { value: "port", label: "端口" },
    ];

    function newCustomId() {
      try {
        if (typeof crypto !== "undefined" && crypto.randomUUID) {
          return `custom-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
        }
      } catch {
        /* fall through */
      }
      return `custom-${Date.now().toString(36)}${Math.random().toString(16).slice(2, 6)}`;
    }

    function isCustomCard(card) {
      return !!(card && card.custom === true);
    }

    // ─────────────────────── 小工具 ───────────────────────

    function cls(...xs) {
      return xs.filter(Boolean).join(" ");
    }

    function tsOf(v) {
      if (!v) return 0;
      const n = typeof v === "number" ? v : Date.parse(String(v));
      return Number.isFinite(n) ? n : 0;
    }

    function ago(v, now) {
      const t = tsOf(v);
      if (!t) return "—";
      const s = Math.max(0, Math.round(((now || Date.now()) - t) / 1000));
      if (s < 5) return "刚刚";
      if (s < 60) return `${s} 秒前`;
      if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
      if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
      return `${Math.floor(s / 86400)} 天前`;
    }

    function fmtTime(v) {
      const t = tsOf(v);
      if (!t) return "—";
      try {
        return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      } catch {
        return new Date(t).toISOString();
      }
    }

    function fmtDateTime(v) {
      const t = tsOf(v);
      if (!t) return "—";
      try {
        return new Date(t).toLocaleString();
      } catch {
        return new Date(t).toISOString();
      }
    }

    function initial(name) {
      const s = String(name || "?").trim();
      return s ? Array.from(s)[0].toUpperCase() : "?";
    }

    function osLabel(os) {
      const s = String(os || "").toLowerCase();
      if (!s) return "系统未知";
      if (s.startsWith("darwin") || s.includes("mac")) return "macOS";
      if (s.startsWith("win")) return "Windows";
      if (s.includes("android")) return "Android";
      if (s.includes("linux")) return "Linux";
      return String(os).split(/\s+/)[0];
    }

    /** 结构化系统身份：新对端有 osInfo，老对端只有 os 字符串，回退解析。 */
    function osInfoLabel(peer) {
      const info = peer && peer.osInfo;
      if (!info) return osLabel(peer && peer.os);
      const label = [info.name, info.version].filter(Boolean).join(" ");
      return label || osLabel(peer && peer.os);
    }

    /**
     * 一台机器上的「额外系统」（目前是 WSL 发行版）。
     * 宿主机不在这里返回 —— 它已经由 osInfoLabel 表示了。
     */
    function extraSystems(peer) {
      const list = peer && Array.isArray(peer.systems) ? peer.systems : [];
      return list
        .filter((s) => s && s.kind && s.kind !== "host")
        .map((s, i) => ({
          key: `${s.kind}-${s.name || i}`,
          kind: s.kind,
          text: [s.kind === "wsl" ? "WSL" : s.kind, s.name, s.version].filter(Boolean).join(" "),
        }));
    }

    /** WSL 发行版里的运行时，压成一行；没有就返回空串。 */
    function wslSummary(caps) {
      const list = caps && Array.isArray(caps.wsl) ? caps.wsl : [];
      return list
        .map((w) => {
          const rts = Object.entries(w.runtimes || {})
            .map(([n, v]) => `${n} ${v}`)
            .join("、");
          return `${w.name}${rts ? `：${rts}` : ""}`;
        })
        .join(" · ");
    }

    function shortAddress(host, port) {
      if (!host) return "地址未知";
      return port ? `${host}:${port}` : String(host);
    }

    function peerAddress(peer) {
      if (!peer) return "地址未知";
      if (peer.host) return shortAddress(peer.host, peer.port);
      const eps = Array.isArray(peer.endpoints) ? peer.endpoints : [];
      const ep = eps.find((x) => x && x.host);
      return ep ? shortAddress(ep.host, ep.port) : "地址未知";
    }

    /** 对端的局域网主机名/IP（不带 mesh 端口）：优先 peer.host，其次第一个 endpoint。 */
    function peerHost(peer) {
      if (!peer) return "";
      if (peer.host) return String(peer.host);
      const eps = Array.isArray(peer.endpoints) ? peer.endpoints : [];
      const ep = eps.find((x) => x && x.host);
      return ep ? String(ep.host) : "";
    }

    /** 对端 DSH Web 的地址；没有地址时返回空串（不编一个出来）。 */
    function dshWebUrl(peer) {
      const host = peerHost(peer);
      if (!host) return "";
      let port = DSH_WEB_PORT;
      try {
        const custom = Number(localStorage.getItem(WEB_PORT_KEY));
        if (Number.isFinite(custom) && custom > 0 && custom < 65536) port = Math.floor(custom);
      } catch {
        /* 存储不可用就用默认端口 */
      }
      return `http://${host}:${port}/`;
    }

    /**
     * 要一条能直接打开的地址。
     *
     * 优先问本机宿主（/mesh/api/web-url）：它去对端的配对通道里取一条带启动
     * token 的地址，端口和 bind 都是对端自报的真值。对端是老版本插件、或者
     * 取不到时，退回按约定拼出来的 http://<host>:3080/——那种情况浏览器会
     * 停在 401 页，提示用户去对端取一次 token 地址。
     * @returns {{ url: string, source: string, lanReachable?: boolean, reason?: string }}
     */
    async function resolveWebUrl(peer) {
      const fallback = dshWebUrl(peer);
      try {
        const r = await api("/web-url", { peer: (peer && (peer.machine || peer.id)) || "" });
        if (r && r.ok === true && typeof r.url === "string" && r.url)
          return { url: r.url, source: "host", lanReachable: r.lanReachable === true };
        return { url: fallback, source: "computed", reason: (r && r.error) || "" };
      } catch (error) {
        return { url: fallback, source: "computed", reason: String((error && error.message) || error) };
      }
    }

    /**
     * 壳里的原生浏览器是否可用（只读探测）。
     *
     * 这台 Android 壳会明确报 browserWebViewAvailable=false（工位 WebView 未就绪），
     * 此时开 browser 页签只会落到一个"浏览器不可用"的空页面 —— 那比直接退回
     * 外部浏览器更糟。所以先问一句：**壳明确说不可用才降级**，问不出来照常试。
     */
    function nativeBrowserUsable(sessionId) {
      try {
        const bridge = window.androidBridge;
        if (!bridge || typeof bridge.browserHostCommand !== "function") return false;
        if (!sessionId) return true; // 没有会话就无从判断，按可用处理
        const raw = bridge.browserHostCommand(
          JSON.stringify({ action: "status", session: sessionId, uiTabId: "mesh-probe" }),
        );
        if (typeof raw !== "string" || raw === "") return true; // 没答上来：不据此降级
        const value = JSON.parse(raw);
        return !(value && value.available === false);
      } catch {
        return true;
      }
    }

    /**
     * 在对端的 DSH Web 上开一个页面。
     * 先走应用内浏览器（sidebar.right 的 browser 页签）——它就是壳里的那个
     * WebView，不跳出 DSH；浏览器页不可用时退回外部浏览器。
     * @returns {Promise<{ ok: boolean, how: string, url: string, lanReachable?: boolean, reason?: string }>}
     */
    async function openDshWebPage(peer) {
      const resolved = await resolveWebUrl(peer);
      const url = resolved.url;
      if (!url) return { ok: false, how: "none", url: "", reason: resolved.reason || "这台设备没有上报地址" };
      const extra = {
        lanReachable: resolved.lanReachable,
        viaHost: resolved.source === "host",
      };
      const sidebar = pluginCtx && pluginCtx.get ? pluginCtx.get("sidebarRight") : null;
      const sessionId = currentSessionId();
      const browserUsable = nativeBrowserUsable(sessionId);
      // 先试强校验的 openTab（没有在屏会话会抛），再退化到按 session 的 openTabIn。
      try {
        if (browserUsable && sidebar && typeof sidebar.openTab === "function") {
          sidebar.openTab("browser", { params: { url }, revealIfOpened: false });
          return { ok: true, how: "browser", url, ...extra };
        }
      } catch {
        /* 落到 openTabIn */
      }
      try {
        if (browserUsable && sidebar && typeof sidebar.openTabIn === "function" && sessionId) {
          sidebar.openTabIn(sessionId, "browser", { params: { url }, revealIfOpened: false });
          return { ok: true, how: "browser", url, ...extra };
        }
      } catch {
        /* 落到外部浏览器 */
      }
      const bridge = window.androidBridge;
      if (bridge && typeof bridge.openExternalLink === "function") {
        try {
          bridge.openExternalLink(url);
          return { ok: true, how: "external", url, ...extra, browserUnavailable: !browserUsable };
        } catch {
          return { ok: false, how: "none", url, reason: "外部浏览器也打不开" };
        }
      }
      if (typeof window.open === "function") {
        window.open(url, "_blank");
        return { ok: true, how: "window", url, ...extra };
      }
      return { ok: false, how: "none", url, reason: "没有可用的打开方式" };
    }

    /**
     * 后端真实地址 —— SSH 终端那条 WebSocket 必须用它拼。
     *
     * 桌面壳把界面挂在自定义 scheme 上（`dsh-app://app`），`location.host` 是
     * **"app"**：拼出来是 `ws://app/mesh/api/ssh/ws`，浏览器直接报错，
     * 界面上就只剩一句「连接通道错误（WebSocket）」（2026-11-29 实测）。
     * 宿主在 `__DSH_TRANSPORT__.streamBaseUrl` 里给了真地址（http://127.0.0.1:<port>），
     * 有就用它，没有才退回同源（普通 web profile 走的还是这条）。
     */
    function transportBase() {
      try {
        const base = window.__DSH_TRANSPORT__ && window.__DSH_TRANSPORT__.streamBaseUrl;
        if (typeof base === "string" && base) return base;
      } catch {
        /* 读不到就退回同源 */
      }
      return location.origin;
    }

    function apiErr(r) {
      return (r && (r.error || r.message)) || "未知错误";
    }

    async function parseApiResponse(r) {
      let j = {};
      try {
        j = await r.json();
      } catch {
        j = {};
      }
      if (!r.ok && !j.error) j.error = `HTTP ${r.status}`;
      return j;
    }

    async function api(path, body) {
      const r = await fetch(API + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body || {}),
      });
      return parseApiResponse(r);
    }

    /** 只读接口走 GET（/mesh/api/update 就是这一类：查一次版本，不改任何状态）。 */
    async function apiGet(path) {
      const r = await fetch(API + path, {
        headers: { accept: "application/json" },
        cache: "no-store",
      });
      return parseApiResponse(r);
    }

    async function copyText(text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          return true;
        }
      } catch {
        /* fall through */
      }
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    }

    // ─────────────────────── 锚定传输 ───────────────────────

    function transferId() {
      try {
        return `tr-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      } catch {
        return `tr-${Date.now().toString(36)}${Math.random().toString(16).slice(2, 6)}`;
      }
    }

    function escapeSel(value) {
      if (typeof CSS !== "undefined" && CSS.escape) return CSS.escape(value);
      return String(value).replace(/["\\]/g, "\\$&");
    }

    function selectorFor(el) {
      if (!el || el.nodeType !== 1) return "";
      if (el.id) return `#${escapeSel(el.id)}`;
      const parts = [];
      let node = el;
      for (let depth = 0; node && node.nodeType === 1 && depth < 6; depth += 1) {
        const testId = node.getAttribute && node.getAttribute("data-testid");
        let part = node.tagName ? node.tagName.toLowerCase() : "node";
        if (testId) {
          part += `[data-testid="${String(testId).replace(/"/g, '\\"')}"]`;
          parts.unshift(part);
          break;
        }
        const aria = node.getAttribute && node.getAttribute("aria-label");
        if (aria) part += `[aria-label="${String(aria).replace(/"/g, '\\"').slice(0, 80)}"]`;
        const parent = node.parentElement;
        if (parent) {
          const sameTag = Array.from(parent.children).filter((child) => child.tagName === node.tagName);
          if (sameTag.length > 1) part += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
        }
        parts.unshift(part);
        if (typeof document !== "undefined" && node === document.body) break;
        node = parent;
      }
      return parts.join(" > ");
    }

    function visibleText(el) {
      if (!el) return "";
      const raw = el.innerText ?? el.textContent ?? "";
      return String(raw).replace(/\s+/g, " ").trim().slice(0, 800);
    }

    function rectOf(el) {
      try {
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      } catch {
        return { x: 0, y: 0, width: 0, height: 0 };
      }
    }

    /**
     * Turn a DOM element into a mesh-domain anchor. Semantic data-mesh-*
     * attributes win; the CSS selector is only the human-readable fallback.
     */
    function deriveAnchor(el, state) {
      if (!el || el.nodeType !== 1) return null;
      const capEl = el.closest ? el.closest("[data-mesh-cap]") : null;
      const taskEl = el.closest ? el.closest("[data-mesh-task]") : null;
      const settingEl = el.closest ? el.closest("[data-mesh-setting]") : null;
      const peerEl = el.closest ? el.closest("[data-mesh-peer]") : null;
      const cardEl = el.closest ? el.closest("[data-mesh-card]") : null;
      const viewEl = el.closest ? el.closest("[data-mesh-view]") : null;
      const anchor = {
        kind: "element",
        view: (viewEl && viewEl.getAttribute("data-mesh-view")) || "mesh",
        selector: selectorFor(el).slice(0, 1200),
        text: visibleText(el),
        tag: (el.tagName || "").toLowerCase(),
        rect: rectOf(el),
        pageUrl: typeof location !== "undefined" ? location.href : "",
      };
      const attr = (node, name) => (node && node.getAttribute ? node.getAttribute(name) || "" : "");
      if (capEl) {
        anchor.kind = "capability";
        anchor.cap = attr(capEl, "data-mesh-cap");
        anchor.machine = attr(capEl, "data-mesh-peer") || attr(peerEl, "data-mesh-peer");
        anchor.instanceId = attr(capEl, "data-mesh-instance") || attr(peerEl, "data-mesh-instance");
      } else if (taskEl) {
        anchor.kind = "task";
        anchor.taskKey = attr(taskEl, "data-mesh-task");
        anchor.taskId = attr(taskEl, "data-mesh-task-id") || anchor.taskKey;
        anchor.thread = attr(taskEl, "data-mesh-thread");
        anchor.machine = attr(taskEl, "data-mesh-peer");
      } else if (settingEl) {
        anchor.kind = "setting";
        anchor.key = attr(settingEl, "data-mesh-setting");
      } else if (peerEl) {
        anchor.kind = "peer";
        anchor.machine = attr(peerEl, "data-mesh-peer");
        anchor.instanceId = attr(peerEl, "data-mesh-instance");
      } else if (cardEl) {
        anchor.kind = "card";
        anchor.card = attr(cardEl, "data-mesh-card");
      }
      if (!anchor.machine && anchor.kind === "element") {
        const self = state && state.self;
        if (self && self.machine) anchor.machine = self.machine;
      }
      return anchor;
    }

    function anchorLabel(anchor) {
      if (!anchor) return "未选择";
      if (anchor.kind === "capability") {
        return `${anchor.machine || "peer"} / capability:${anchor.cap || "?"}`;
      }
      if (anchor.kind === "task") {
        return `task:${anchor.taskId || anchor.taskKey || "?"}${anchor.thread ? ` / thread:${anchor.thread}` : ""}`;
      }
      if (anchor.kind === "setting") return `setting:${anchor.key || "?"}`;
      if (anchor.kind === "peer") return `peer:${anchor.machine || "?"}`;
      if (anchor.kind === "card") return `card:${anchor.card || "?"}`;
      return `element:${anchor.tag || "?"}${anchor.text ? ` · ${anchor.text.slice(0, 42)}` : ""}`;
    }

    function anchorKindLabel(anchor) {
      if (!anchor) return "元素";
      return {
        capability: "能力",
        task: "任务",
        setting: "设置",
        peer: "设备",
        card: "卡片",
        element: "元素",
      }[anchor.kind] || "元素";
    }

    /**
     * A compact snapshot of the entity at capture time. The receiver should
     * never have to re-query the sender to know what the anchor pointed at.
     */
    function snapshotFor(anchor, state) {
      const out = { capturedAt: new Date().toISOString() };
      if (!state || !anchor) return out;
      const peers = Array.isArray(state.peers) ? state.peers : [];
      const self = state.self || null;
      const peer =
        (anchor.instanceId && peers.find((p) => p.id === anchor.instanceId)) ||
        (anchor.machine && peers.find((p) => p.machine === anchor.machine)) ||
        null;
      const selfMatch = !!(self && anchor.machine && self.machine === anchor.machine);
      if (peer || selfMatch) {
        const p = peer || self;
        const caps = p.capabilities || {};
        out.peer = {
          machine: p.machine || anchor.machine,
          self: selfMatch,
          online: selfMatch || !!p.online,
          host: p.host || "",
          port: p.port || 0,
          os: p.os || p.platform || "",
          version: p.version || "",
          lastSeen: p.lastSeen || "",
          capabilitiesStale: !!p.capabilitiesStale,
          capabilitiesAt: caps.capabilitiesAt || "",
          runtimes: caps.runtimes && typeof caps.runtimes === "object" ? Object.keys(caps.runtimes).slice(0, 12) : [],
          gpu: (caps.gpu && caps.gpu.name) || "",
        };
      }
      if (anchor.kind === "task") {
        const task = taskList(state).find(
          (t) => t.key === anchor.taskKey || t.id === anchor.taskId,
        );
        if (task) {
          out.task = {
            id: task.id,
            dir: task.dir,
            peer: task.peer,
            thread: task.thread,
            at: task.at,
            status: task.status,
            text: String(task.text || "").slice(0, 600),
          };
        }
      }
      if (anchor.kind === "capability") {
        const caps = (peer && peer.capabilities) || (selfMatch && self && self.capabilities) || {};
        let value = "";
        if (anchor.cap === "gpu") value = (caps.gpu && caps.gpu.name) || "";
        else if (caps.runtimes) value = caps.runtimes[anchor.cap] || "";
        out.capability = { key: anchor.cap, value: String(value).slice(0, 200) };
      }
      if (anchor.kind === "setting") {
        const config = state.config || {};
        const value = config[anchor.key];
        out.setting = {
          key: anchor.key,
          value: value === undefined ? null : String(JSON.stringify(value)).slice(0, 300),
        };
      }
      try {
        if (JSON.stringify(out).length > 5000) {
          if (out.peer) out.peer.runtimes = [];
          if (out.task) out.task.text = out.task.text.slice(0, 200);
        }
      } catch {
        /* noop */
      }
      return out;
    }

    function transferThread(id) {
      return `transfer:${id}`;
    }

    function transferPrompt(record) {
      const a = record.anchor || {};
      const lines = [
        `[Mesh 锚定传输 #${record.id}]`,
        "这是一条从 Mesh 工作台直接点选的上下文；不需要再问“你指的是哪个元素”。",
        `目标: ${anchorLabel(a)}`,
        a.view ? `界面: ${a.view}` : "",
        a.selector ? `选择器: ${a.selector}` : "",
        a.text ? `引用: ${a.text}` : "",
        `现场: ${JSON.stringify(record.snapshot || {})}`,
        record.intent ? `用户意图: ${record.intent}` : "",
        record.route === "mesh" ? `线程: ${record.thread}（回复请沿用这个线程）` : "",
        "请据此处理；完成后回复结果。",
      ];
      return lines.filter(Boolean).join("\n").slice(0, 8000);
    }

    function transferMarkdown(record) {
      const a = record.anchor || {};
      const lines = [
        `> **锚定传输** \`${record.id}\` · ${anchorKindLabel(a)} · ${record.route === "mesh" ? "mesh 对端" : record.route === "agent" ? "当前会话" : "剪贴板"}`,
        `> 目标：${anchorLabel(a)}`,
        a.text ? `> 引用：${a.text}` : "",
        a.selector ? `> 选择器：\`${a.selector}\`` : "",
        `> 现场：\`${JSON.stringify(record.snapshot || {}).slice(0, 1200)}\``,
        "",
        record.intent ? `意图：${record.intent}` : "意图：（未填写）",
      ];
      return lines.filter((line) => line !== "").join("\n");
    }

    const TRANSFER_STATUS = {
      sent: ["已发送", "warn"],
      delivered: ["已送达", "ok"],
      replied: ["已回复", "ok"],
      failed: ["失败", "err"],
      prefilled: ["已填入输入框", "idle"],
      copied: ["已复制", "idle"],
    };

    function transferStatusMeta(status) {
      const m = TRANSFER_STATUS[status] || [status || "未知", "idle"];
      return { label: m[0], kind: m[1] };
    }

    function loadTransfers() {
      try {
        const raw = localStorage.getItem(TRANSFER_KEY);
        const list = raw ? JSON.parse(raw) : [];
        return Array.isArray(list) ? list.filter((item) => item && item.id).slice(0, TRANSFER_LIMIT) : [];
      } catch {
        return [];
      }
    }

    function saveTransfers(list) {
      try {
        localStorage.setItem(TRANSFER_KEY, JSON.stringify((list || []).slice(0, TRANSFER_LIMIT)));
      } catch {
        /* private mode */
      }
    }

    function currentSessionId() {
      try {
        const uiWorkspace = pluginCtx && pluginCtx.get ? pluginCtx.get("uiWorkspace") : null;
        const id = uiWorkspace && uiWorkspace.selection && uiWorkspace.selection.getSnapshot
          ? uiWorkspace.selection.getSnapshot().sessionId
          : "";
        if (id) return id;
      } catch {
        /* noop */
      }
      try {
        const sidebarRight = pluginCtx && pluginCtx.get ? pluginCtx.get("sidebarRight") : null;
        const id = sidebarRight && sidebarRight.mounted && sidebarRight.mounted.getSnapshot
          ? sidebarRight.mounted.getSnapshot()
          : "";
        if (id) return id;
      } catch {
        /* noop */
      }
      return "";
    }

    async function sendToAgent(prompt, sessionId) {
      const ctx = pluginCtx;
      const sessions = (ctx && ctx.get && ctx.get("sessions")) || (ctx && ctx.sessions);
      const conversation = ctx && ctx.get ? ctx.get("conversation") : null;
      if (!sessionId) throw new Error("没有当前会话（先打开一个会话）");
      const scope = sessions && sessions.scope ? sessions.scope(sessionId) : undefined;
      if (!conversation || !conversation.input || !scope) throw new Error("当前会话的输入服务不可用");
      const input = conversation.input.for(scope);
      input.setDraft(prompt);
      // Return to the conversation first: the composer must be mounted for the
      // enter transaction to have a live default sink. The draft is already in
      // the input store, so the composer shows the packet while it mounts.
      try {
        const layout = (ctx.get && ctx.get("layout")) || ctx.layout;
        layout?.selectPanel?.(null);
      } catch {
        /* noop */
      }
      await new Promise((resolve) => setTimeout(resolve, 140));
      if (typeof input.submit === "function") {
        try {
          input.submit("queue");
          return "sent";
        } catch {
          /* fall through to prefill */
        }
      }
      return "prefilled";
    }

    function transferRouteLabel(route, record) {
      if (route === "mesh") return record && record.anchor && record.anchor.machine ? record.anchor.machine : "mesh 对端";
      if (route === "agent") return "当前会话";
      return "剪贴板";
    }

    function buildDiagnostics(state) {
      const self = (state && state.self) || {};
      const cfg = (state && state.config) || {};
      const peers = state && Array.isArray(state.peers) ? state.peers : [];
      const ts = (state && state.tsnet) || {};
      return [
        `Mesh ${self.version || ""}`.trim(),
        self.diskVersion && self.diskVersion !== self.version
          ? `disk: ${self.diskVersion} (已升级，进程未重启)`
          : "",
        `machine: ${self.machine || ""}`,
        `address: ${shortAddress(self.host, self.port)}`,
        `hostname: ${self.hostname || ""}`,
        `mac: ${self.mac || ""}`,
        `platform: ${self.platform || ""}`,
        `discovery: ${cfg.useMulticast === false ? "scan" : "multicast+scan"}`,
        `scanIntervalMs: ${cfg.scanIntervalMs == null ? "" : cfg.scanIntervalMs}`,
        `pingIntervalMs: ${cfg.pingIntervalMs == null ? "" : cfg.pingIntervalMs}`,
        `pairing: ${cfg.requirePairing ? "on" : "off"}${cfg.requirePairingPinned ? " (pinned)" : ""}`,
        `tsnet: ${ts.enabled ? "enabled" : "off"}${ts.node && ts.node.phase ? ` / ${ts.node.phase}` : ""}`,
        `peers: ${peers.length} (online ${peers.filter((p) => p && p.online).length})`,
      ].join("\n");
    }

    // ─────────────────────── 样式 ───────────────────────

    const CSS = `
.mesh-root, .mesh-web-hosted {
  --mesh-bg: var(--dsw-alias-bg-base);
  --mesh-surface: var(--dsw-alias-bg-layer-1);
  --mesh-surface-2: var(--dsw-alias-bg-layer-2);
  --mesh-line: var(--dsw-alias-border-l1);
  --mesh-line-2: var(--dsw-alias-border-l2);
  --mesh-fg: var(--dsw-alias-label-primary);
  --mesh-muted: var(--dsw-alias-label-secondary);
  --mesh-accent: var(--dsw-alias-brand-primary);
  --mesh-ok: var(--dsw-alias-state-success-primary);
  --mesh-warn: var(--dsw-alias-state-warn-primary);
  --mesh-err: var(--dsw-alias-state-error-primary);
  --mesh-idle: var(--dsw-alias-state-idle-primary);
  --mesh-ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  --mesh-ease-inout: cubic-bezier(0.77, 0, 0.175, 1);
  --mesh-ease-drawer: cubic-bezier(0.32, 0.72, 0, 1);
  --mesh-dur-press: 120ms;
  --mesh-dur-fast: 160ms;
  --mesh-dur-base: 220ms;
  --mesh-dur-slow: 280ms;
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--mesh-bg);
  color: var(--mesh-fg);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  -webkit-text-size-adjust: 100%;
  overscroll-behavior: contain;
}
.mesh-root *, .mesh-root *::before, .mesh-root *::after { box-sizing: border-box; }
.mesh-root :where(button) { font: inherit; }
.mesh-root a { color: var(--mesh-accent); text-decoration: none; }
.mesh-root a:hover { text-decoration: underline; }
.mesh-root ::-webkit-scrollbar { width: 10px; height: 10px; }
.mesh-root ::-webkit-scrollbar-thumb {
  background: var(--mesh-line-2);
  border: 3px solid transparent;
  background-clip: content-box;
  border-radius: 999px;
}
.mesh-root ::-webkit-scrollbar-track { background: transparent; }
/* body 级常驻宿主：只借 .mesh-root 的变量与排版，不要它的布局（它是主面板外壳）。 */
.mesh-web-hosted {
  position: static; display: block; flex: none;
  min-height: 0; overflow: visible; background: none;
}

/* ── 顶栏 ── */
.mesh-topbar {
  position: relative;
  flex: 0 0 auto;
  height: 56px;
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 0 20px;
  border-bottom: 1px solid var(--mesh-line);
  background: var(--mesh-bg);
}
.mesh-brand { display: flex; align-items: center; gap: 8px; min-width: 0; }
/* 主面板的"出口"：宿主只给插件管理页注入返回键，Mesh 面板得自己带一个。 */
.mesh-panel-back {
  flex: 0 0 auto;
  display: inline-flex; align-items: center; gap: 4px;
  height: 30px; padding: 0 10px 0 7px;
  border: 1px solid var(--mesh-line); border-radius: 8px;
  background: var(--mesh-surface); color: var(--mesh-muted);
  font-size: 12px; line-height: 1; cursor: pointer;
  transition: background var(--mesh-dur-fast) var(--mesh-ease-out),
    color var(--mesh-dur-fast) var(--mesh-ease-out),
    transform var(--mesh-dur-press) var(--mesh-ease-out);
}
.mesh-panel-back:hover { background: var(--mesh-surface-2); color: var(--mesh-fg); }
.mesh-panel-back:active { transform: scale(0.97); }
.mesh-panel-back:focus-visible { outline: 2px solid var(--mesh-accent); outline-offset: 2px; }
/* ── 对端 DSH Web 的应用内面板 ── */
.mesh-web-layer {
  position: absolute; inset: 0; z-index: 60;
  display: flex; flex-direction: column;
  background: var(--mesh-bg);
}
/* 搬出 MeshApp 之后由 body 级宿主接管定位：盖住整屏，但仍低于应用自己的弹层（1000+）。 */
.mesh-web-hosted .mesh-web-layer { position: fixed; inset: 0; z-index: 900; }
.mesh-web-bar {
  flex: 0 0 auto;
  display: flex; align-items: center; gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--mesh-line);
  background: var(--mesh-bg);
}
.mesh-web-title {
  flex: 1 1 auto; min-width: 0;
  font-size: 12.5px; font-weight: 600;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.mesh-web-sub { color: var(--mesh-muted); font-weight: 400; }
.mesh-web-mark { flex: 0 0 auto; display: inline-flex; align-items: center; color: var(--mesh-fg); }
.mesh-web-frame { flex: 1 1 auto; width: 100%; min-height: 0; border: 0; background: var(--mesh-bg); }
/* 桌面壳的壳顶是一条窗口拖拽带（-webkit-app-region: drag）。它按**几何**判定、
   无视 z-index：面板控件落进那条带里，点击会被"拖窗口"吞掉，按钮看着好好的
   却点不动（DSH 自己的插件里也踩过同一个坑，见 0.9.4 的先例注释）。
   两道保险，缺一不可：
     1. 整层 no-drag —— 几何上给拖拽带打个洞；
     2. 顶栏再整体挪到带子下方 48px —— 万一打洞无效，物理上也够不着。 */
.mesh-web-layer { -webkit-app-region: no-drag; }
.mesh-web-layer .mesh-web-bar,
.mesh-web-layer .mesh-panel-back,
.mesh-web-layer button { -webkit-app-region: no-drag; }
.mesh-web-layer.is-desktop .mesh-web-bar { padding-left: 88px; }
/* webview 承载层：guest 是独立进程，但不给显式尺寸会塌成 0 高。 */
.mesh-web-guest { flex: 1 1 auto; display: flex; min-height: 0; }
.mesh-web-guest > .mesh-web-frame { width: 100%; height: 100%; }
.mesh-web-status {
  flex: 0 0 auto;
  display: flex; align-items: center; gap: 6px;
  padding: 8px 12px;
  font-size: 11.5px; line-height: 1.5;
  color: var(--mesh-muted);
}
.mesh-web-status.is-warn { color: var(--mesh-warn); }

/* ── SSH 终端面板 ── */
.mesh-ssh-form { display: flex; flex-direction: column; gap: 10px; padding: 16px; max-width: 520px; }
.mesh-ssh-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--mesh-muted); }
.mesh-ssh-field input {
  height: 36px; padding: 0 10px;
  border: 1px solid var(--mesh-line-2); border-radius: 8px;
  background: var(--mesh-surface); color: var(--mesh-fg); font-size: 14px;
}
.mesh-ssh-note { font-size: 11.5px; color: var(--mesh-muted); line-height: 1.5; }
.mesh-ssh-error { font-size: 12px; color: var(--mesh-err); }
.mesh-ssh-out {
  flex: 1 1 auto; min-height: 0; margin: 0; padding: 10px 12px;
  overflow: auto; white-space: pre-wrap; word-break: break-all;
  background: #111418; color: #d7dde5;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px; line-height: 1.5;
}
.mesh-ssh-inputrow {
  flex: 0 0 auto; display: flex; align-items: center; gap: 6px;
  padding: 8px 10px; border-top: 1px solid var(--mesh-line);
  background: var(--mesh-bg);
}
.mesh-ssh-inputrow input {
  flex: 1 1 auto; min-width: 0; height: 36px; padding: 0 10px;
  border: 1px solid var(--mesh-line-2); border-radius: 8px;
  background: var(--mesh-surface); color: var(--mesh-fg);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px;
}
.mesh-ssh-key, .mesh-ssh-send {
  flex: 0 0 auto; height: 36px; padding: 0 10px;
  border: 1px solid var(--mesh-line-2); border-radius: 8px;
  background: var(--mesh-surface); color: var(--mesh-fg); font-size: 12px; cursor: pointer;
}
.mesh-ssh-send { background: var(--mesh-fg); color: var(--mesh-bg); border-color: transparent; }

.mesh-logo {
  width: 26px; height: 26px; border-radius: 8px;
  display: grid; place-items: center;
  background: var(--mesh-surface-2);
  border: 1px solid var(--mesh-line);
  color: var(--mesh-fg);
}
.mesh-wordmark { font-size: 14px; font-weight: 600; letter-spacing: -0.01em; }
.mesh-wordsub { font-size: 11px; color: var(--mesh-muted); }
.mesh-tabs {
  display: flex; align-items: center; gap: 2px;
  padding: 3px; border-radius: 9px;
  background: var(--mesh-surface-2);
}
.mesh-tab {
  display: inline-flex; align-items: center; gap: 6px;
  border: 0; background: transparent; color: var(--mesh-muted);
  font-size: 12px; font-weight: 500; line-height: 1;
  padding: 6px 10px; border-radius: 7px; cursor: pointer;
  white-space: nowrap;
  transition: background var(--mesh-dur-fast) var(--mesh-ease-out),
    color var(--mesh-dur-fast) var(--mesh-ease-out),
    box-shadow var(--mesh-dur-fast) var(--mesh-ease-out),
    transform var(--mesh-dur-press) var(--mesh-ease-out);
}
.mesh-tab:active { transform: scale(0.98); }
.mesh-tab:hover { color: var(--mesh-fg); }
.mesh-tab[aria-selected="true"] {
  background: var(--mesh-surface);
  color: var(--mesh-accent);
  box-shadow: inset 0 -2px 0 var(--mesh-accent);
  font-weight: 600;
}
.mesh-count {
  min-width: 16px; padding: 0 5px; border-radius: 999px;
  background: var(--mesh-bg); color: var(--mesh-muted);
  font-size: 10px; line-height: 16px; text-align: center;
  font-variant-numeric: tabular-nums;
}
.mesh-topright { margin-left: auto; display: flex; align-items: center; gap: 8px; }
.mesh-health {
  display: inline-flex; align-items: center; gap: 7px;
  font-size: 11.5px; color: var(--mesh-muted); white-space: nowrap;
}
.mesh-health-text { color: var(--mesh-fg); font-weight: 500; }
.mesh-health-sub { color: var(--mesh-muted); font-variant-numeric: tabular-nums; }
.mesh-value { display: inline-block; animation: mesh-value-in var(--mesh-dur-fast) var(--mesh-ease-out) both; }
.mesh-progress {
  position: absolute; left: 0; right: 0; bottom: -1px;
  height: 2px; overflow: hidden; pointer-events: none; z-index: 6;
}
.mesh-progress-bar {
  display: block; width: 42%; height: 100%;
  background: linear-gradient(90deg, transparent, var(--mesh-accent), transparent);
  animation: mesh-progress 1.1s linear infinite;
}

/* ── 横幅 ── */
.mesh-banner {
  flex: 0 0 auto;
  display: flex; align-items: center; gap: 9px;
  padding: 7px 20px;
  border-bottom: 1px solid var(--mesh-line);
  background: var(--mesh-surface);
  font-size: 12px;
  animation: mesh-banner-in var(--mesh-dur-base) var(--mesh-ease-out) both;
}
.mesh-banner > svg { flex: 0 0 auto; color: var(--mesh-warn); }
.mesh-banner.is-error > svg { color: var(--mesh-err); }
.mesh-banner.is-warn > svg { color: var(--mesh-warn); }
.mesh-banner-main { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.mesh-banner-title { font-weight: 600; }
.mesh-banner-detail { color: var(--mesh-muted); font-size: 11.5px; }

/* ── 视图 / 分栏 ── */
.mesh-view { flex: 1; min-height: 0; display: flex; flex-direction: column; animation: mesh-view-in var(--mesh-dur-fast) var(--mesh-ease-out) both; }
.mesh-split { flex: 1; min-height: 0; display: flex; }
.mesh-list-pane {
  flex: 0 0 308px; width: 308px; min-height: 0;
  display: flex; flex-direction: column;
  background: var(--mesh-surface);
  border-right: 1px solid var(--mesh-line);
}
.mesh-pane-head {
  flex: 0 0 auto;
  display: flex; align-items: baseline; gap: 8px;
  padding: 15px 16px 9px;
}
.mesh-pane-title { font-size: 12px; font-weight: 600; letter-spacing: .01em; }
.mesh-pane-sub { margin-left: auto; font-size: 10.5px; color: var(--mesh-muted); white-space: nowrap; }
.mesh-list { flex: 1; min-height: 0; overflow-y: auto; padding: 2px 8px 12px; }
.mesh-list-heading {
  padding: 10px 8px 5px;
  font-size: 10px; font-weight: 600; letter-spacing: .08em;
  color: var(--mesh-muted);
}
.mesh-list-empty { padding: 10px 8px 12px; font-size: 11.5px; color: var(--mesh-muted); line-height: 1.6; }
.mesh-list-actions { padding: 10px 8px 0; }
.mesh-row {
  position: relative;
  width: 100%;
  display: flex; align-items: center; gap: 10px;
  padding: 8px;
  border: 1px solid transparent; border-radius: 10px;
  background: transparent; text-align: left; cursor: pointer;
  color: inherit;
  animation: mesh-row-in var(--mesh-dur-base) var(--mesh-ease-out) backwards;
  transition: background var(--mesh-dur-fast) ease,
    border-color var(--mesh-dur-fast) ease,
    transform var(--mesh-dur-press) var(--mesh-ease-out);
}
.mesh-row:hover { background: var(--mesh-surface-2); }
.mesh-row:active { transform: scale(0.995); }
.mesh-row.is-active { background: var(--mesh-surface-2); border-color: var(--mesh-line); }
.mesh-row.is-active::before {
  content: ""; position: absolute; left: 0; top: 9px; bottom: 9px;
  width: 2px; border-radius: 2px; background: var(--mesh-accent);
  transform-origin: center;
  animation: mesh-bar-in var(--mesh-dur-base) var(--mesh-ease-out) both;
}
.mesh-row.is-offline .mesh-row-name, .mesh-row.is-offline .mesh-avatar { opacity: .62; }
.mesh-row-name { transition: opacity .35s var(--mesh-ease-out); }
.mesh-avatar {
  position: relative; flex: 0 0 auto;
  width: 34px; height: 34px; border-radius: 10px;
  display: grid; place-items: center;
  background: var(--mesh-bg);
  border: 1px solid var(--mesh-line);
  color: var(--mesh-muted);
  font-size: 12px; font-weight: 600;
  transition: opacity .35s var(--mesh-ease-out), border-color var(--mesh-dur-fast) ease, background var(--mesh-dur-fast) ease;
}
.mesh-avatar .mesh-dot {
  position: absolute; right: -2px; bottom: -2px;
  box-shadow: 0 0 0 2px var(--mesh-surface-2);
}
.mesh-row-main { flex: 1; min-width: 0; }
.mesh-row-name {
  display: flex; align-items: center; gap: 6px;
  font-size: 12.5px; font-weight: 600;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.mesh-row-sub {
  display: flex; align-items: center; gap: 5px;
  margin-top: 2px;
  font-size: 10.5px; color: var(--mesh-muted);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.mesh-dot-sep { opacity: .5; }
.mesh-row-side { flex: 0 0 auto; color: var(--mesh-muted); display: flex; align-items: center; }

/* ── 详情 ── */
.mesh-detail-pane { flex: 1; min-width: 0; min-height: 0; overflow-y: auto; background: var(--mesh-bg); }
.mesh-detail { max-width: 860px; padding: 26px 30px 52px; animation: mesh-detail-in var(--mesh-dur-base) var(--mesh-ease-out) both; }
.mesh-back {
  display: none; align-items: center; gap: 3px;
  border: 0; background: transparent; color: var(--mesh-muted);
  font-size: 12px; padding: 0; margin-bottom: 10px; cursor: pointer;
}
.mesh-detail-head { display: flex; align-items: flex-start; gap: 14px; }
.mesh-detail-avatar {
  position: relative; flex: 0 0 auto;
  width: 48px; height: 48px; border-radius: 14px;
  display: grid; place-items: center;
  background: var(--mesh-surface-2);
  border: 1px solid var(--mesh-line);
  font-size: 18px; font-weight: 600; color: var(--mesh-muted);
}
.mesh-detail-avatar::after {
  content: ""; position: absolute; inset: -4px;
  border: 1px solid var(--mesh-line-2); border-radius: 18px;
  pointer-events: none; opacity: .35;
  animation: mesh-halo 4.2s ease-in-out infinite;
}
.mesh-detail-avatar .mesh-dot { position: absolute; right: -2px; bottom: -2px; box-shadow: 0 0 0 3px var(--mesh-bg); }
.mesh-detail-copy { flex: 1; min-width: 0; }
.mesh-eyebrow {
  font-size: 10px; font-weight: 600; letter-spacing: .1em;
  text-transform: uppercase; color: var(--mesh-muted);
  margin-bottom: 5px;
}
.mesh-h1 {
  margin: 0;
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  font-size: 24px; line-height: 1.2; font-weight: 600; letter-spacing: -0.02em;
  word-break: break-word;
}
.mesh-meta {
  display: flex; align-items: center; gap: 6px 10px; flex-wrap: wrap;
  margin-top: 7px;
  font-size: 11.5px; color: var(--mesh-muted);
}
.mesh-address { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
.mesh-detail-actions { display: flex; align-items: center; gap: 8px; margin-left: auto; flex: 0 0 auto; }

.mesh-section { border-top: 1px solid var(--mesh-line); padding: 18px 0; }
.mesh-section-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 10px; }
.mesh-section-title { font-size: 12px; font-weight: 600; letter-spacing: .01em; }

/* 本机 agent 列表（设备详情 · 本机） */
.mesh-agent-list { display: flex; flex-direction: column; gap: 6px; }
.mesh-agent-item {
  border-radius: 8px;
  background: var(--mesh-surface-2, transparent);
  border: 1px solid color-mix(in srgb, var(--mesh-fg) 10%, transparent);
  overflow: hidden;
}
.mesh-agent-row {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 10px;
}
.mesh-agent-meta { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
.mesh-agent-head { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.mesh-agent-label { font-size: 12.5px; font-weight: 600; white-space: nowrap; }
.mesh-agent-id {
  font-size: 11px; color: var(--mesh-muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
}
.mesh-agent-note {
  font-size: 11px; color: var(--mesh-muted);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.mesh-agent-roles { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 3px; }
.mesh-role-chip {
  display: inline-flex; align-items: center;
  padding: 1px 7px; border-radius: 999px;
  font-size: 10.5px; font-weight: 500;
  color: var(--mesh-muted);
  background: var(--mesh-surface);
  border: 1px solid var(--mesh-line);
}
.mesh-role-btn {
  padding: 2px 8px; border-radius: 999px;
  font-size: 11px; cursor: pointer;
  color: var(--mesh-muted);
  background: var(--mesh-surface);
  border: 1px solid var(--mesh-line-2);
  transition: all 120ms ease;
}
.mesh-role-btn:hover { color: var(--mesh-fg); border-color: var(--mesh-fg); }
.mesh-role-btn.is-on {
  color: var(--mesh-accent);
  border-color: var(--mesh-accent);
  background: color-mix(in srgb, var(--mesh-accent) 10%, transparent);
  font-weight: 600;
}
.mesh-agent-status { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--mesh-muted); flex: 0 0 auto; }
.mesh-agent-editbtn {
  border: 0; background: transparent; color: var(--mesh-muted);
  font-size: 11px; padding: 2px 6px; border-radius: 6px; cursor: pointer; flex: 0 0 auto;
}
.mesh-agent-editbtn:hover { color: var(--mesh-fg); background: color-mix(in srgb, var(--mesh-fg) 6%, transparent); }
.mesh-agent-edit {
  display: flex; flex-direction: column; gap: 6px;
  padding: 8px 10px 10px; border-top: 1px solid var(--mesh-line);
}
.mesh-agent-edit input {
  width: 100%; height: 30px; padding: 0 8px; border-radius: 7px;
  border: 1px solid var(--mesh-line-2); background: var(--mesh-surface);
  color: var(--mesh-fg); font-size: 12px;
}
.mesh-agent-edit-actions { display: flex; align-items: center; gap: 6px; justify-content: flex-end; }
/* 列表里的本机 agent 行：缩进表示从属于本机节点 */
.mesh-row--agent { padding-left: 30px; }
.mesh-avatar--agent { width: 22px; height: 22px; font-size: 10px; opacity: 0.85; }
.mesh-row--agent .mesh-row-name { font-size: 12.5px; font-weight: 500; }
.mesh-section-note { margin-left: auto; font-size: 10.5px; color: var(--mesh-muted); }
.mesh-p { margin: 0; color: var(--mesh-muted); font-size: 12px; line-height: 1.7; }

.mesh-note {
  display: flex; align-items: flex-start; gap: 8px;
  margin: 0 0 14px; padding: 9px 11px;
  border-radius: 8px;
  background: var(--mesh-surface-2);
  font-size: 11.5px; line-height: 1.6; color: var(--mesh-muted);
  animation: mesh-note-in var(--mesh-dur-base) var(--mesh-ease-out) both;
}
.mesh-note > svg { flex: 0 0 auto; margin-top: 1px; }
.mesh-note.is-warn { color: var(--mesh-warn); }
.mesh-note.is-err { color: var(--mesh-err); }
.mesh-note > span { flex: 1; }

.mesh-caps { display: flex; flex-direction: column; gap: 8px; }
.mesh-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.mesh-chip {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 8px; border-radius: 6px;
  background: var(--mesh-surface-2);
  font-size: 11px; line-height: 1.5; color: var(--mesh-fg);
}
.mesh-chip.is-muted { background: transparent; border: 1px solid var(--mesh-line); color: var(--mesh-muted); }
.mesh-chip-label { color: var(--mesh-muted); }
.mesh-chip-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10.5px; }
.mesh-chip-btn {
  cursor: pointer; border: 1px solid var(--mesh-line);
  background: transparent; color: var(--mesh-fg);
  transition: border-color 140ms ease, background 140ms ease;
}
.mesh-chip-btn:hover { border-color: var(--mesh-line-2); background: var(--mesh-surface-2); }
.mesh-specs { display: flex; flex-wrap: wrap; gap: 4px 10px; font-size: 11px; color: var(--mesh-muted); }
.mesh-text-btn {
  align-self: flex-start; border: 0; background: transparent;
  color: var(--mesh-muted); font-size: 11px; padding: 0; cursor: pointer;
}
.mesh-text-btn:hover { color: var(--mesh-fg); text-decoration: underline; }

.mesh-channel { display: flex; align-items: center; gap: 10px; padding: 9px 0; border-top: 1px solid var(--mesh-line); }
.mesh-channel:first-child { border-top: 0; padding-top: 0; }
.mesh-channel-icon {
  flex: 0 0 auto; width: 28px; height: 28px; border-radius: 8px;
  display: grid; place-items: center;
  background: var(--mesh-surface-2); color: var(--mesh-muted);
}
.mesh-channel-main { flex: 1; min-width: 0; }
.mesh-channel-title { display: flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 600; }
.mesh-channel-sub { margin-top: 1px; font-size: 10.5px; color: var(--mesh-muted); font-variant-numeric: tabular-nums; }

.mesh-fold { border-top: 1px solid var(--mesh-line); margin-top: 14px; padding-top: 4px; }
.mesh-fold-head {
  width: 100%; display: flex; align-items: center; gap: 7px;
  padding: 7px 0; border: 0; background: transparent;
  cursor: pointer; text-align: left; color: var(--mesh-muted);
}
.mesh-fold-head:hover { color: var(--mesh-fg); }
.mesh-fold-title { font-size: 11.5px; font-weight: 500; }
.mesh-fold-sub { margin-left: auto; font-size: 10.5px; color: var(--mesh-muted); }
.mesh-fold-status { margin-left: auto; }
.mesh-fold-chevron { margin-left: auto; display: inline-flex; transition: transform .16s ease; }
.mesh-fold-chevron.is-open { transform: rotate(90deg); }
.mesh-fold-status + .mesh-fold-chevron { margin-left: 0; }
.mesh-fold-body { padding: 4px 0 8px; }
.mesh-collapse {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows var(--mesh-dur-base) var(--mesh-ease-inout);
}
.mesh-collapse.is-open { grid-template-rows: 1fr; }
.mesh-collapse-inner { min-height: 0; overflow: hidden; }
.mesh-collapse-inner > * {
  opacity: 0;
  transform: translateY(-2px);
  transition: opacity var(--mesh-dur-fast) ease, transform var(--mesh-dur-base) var(--mesh-ease-out);
}
.mesh-collapse.is-open .mesh-collapse-inner > * { opacity: 1; transform: none; }
.mesh-kv { display: grid; grid-template-columns: 112px minmax(0, 1fr); gap: 7px 14px; margin: 0; font-size: 11.5px; }
.mesh-kv dd { overflow-wrap: anywhere; }
.mesh-kv dt { color: var(--mesh-muted); }
.mesh-kv dd { margin: 0; color: var(--mesh-fg); word-break: break-all; }

/* ── 状态 / 徽章 ── */
.mesh-dot {
  position: relative;
  display: inline-block; width: 6px; height: 6px; border-radius: 999px;
  background: var(--mesh-idle); flex: 0 0 auto;
  transition: background-color .25s ease, box-shadow .25s ease;
}
.mesh-dot.is-ok { background: var(--mesh-ok); }
.mesh-dot.is-warn { background: var(--mesh-warn); }
.mesh-dot.is-err { background: var(--mesh-err); }
.mesh-dot.is-idle { background: var(--mesh-idle); }
.mesh-row.is-active .mesh-dot.is-ok::after,
.mesh-health .mesh-dot.is-ok::after,
.mesh-detail-avatar .mesh-dot.is-ok::after {
  content: ""; position: absolute; inset: -2px;
  border: 1px solid var(--mesh-ok); border-radius: 999px;
  pointer-events: none; opacity: 0;
  animation: mesh-dot-ping 3.8s var(--mesh-ease-out) infinite;
}
.mesh-status { display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--mesh-fg); white-space: nowrap; }
.mesh-badge {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 1px 6px; border-radius: 999px;
  background: var(--mesh-surface-2);
  font-size: 10px; line-height: 1.6; font-weight: 500;
  color: var(--mesh-muted); white-space: nowrap;
  transition: color var(--mesh-dur-fast) ease, background var(--mesh-dur-fast) ease;
}
.mesh-badge.is-ok { color: var(--mesh-ok); }
.mesh-badge.is-warn { color: var(--mesh-warn); }
.mesh-badge.is-err { color: var(--mesh-err); }
.mesh-badge.is-accent { color: var(--mesh-accent); }

/* ── 按钮 ── */
.mesh-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  height: 30px; padding: 0 11px;
  border: 1px solid transparent; border-radius: 7px;
  background: transparent;
  color: var(--mesh-fg);
  font-size: 12px; font-weight: 500; line-height: 1;
  cursor: pointer; white-space: nowrap;
  transition: background var(--mesh-dur-fast) ease,
    border-color var(--mesh-dur-fast) ease,
    color var(--mesh-dur-fast) ease,
    opacity var(--mesh-dur-fast) ease,
    transform var(--mesh-dur-press) var(--mesh-ease-out);
}
.mesh-btn:active:not(:disabled) { transform: scale(0.97); }
.mesh-btn--icon:active:not(:disabled) { transform: scale(0.94); }
.mesh-btn:disabled { opacity: .42; cursor: not-allowed; }
/* 主按钮 = 固定的品牌蓝实心底 + 白字。
   原来写的是 background: var(--mesh-fg) / color: var(--mesh-bg) 的反相样式，
   它有两条会"整块看不见"的路径：
     1) 某些宿主/场景下 --dsw-alias-bg-base 取不到（或透明），color 跟着失效；
     2) --dsw-alias-brand-primary 在官方主题里就是"墨色"（浅色 #0f1115 /
        深色 #f9fafb），拿它当底色再配固定白字，深色主题下就是白底白字。
   所以这里两边都不跟主题走：底色是 DSH 的品牌蓝，文字固定白，外加描边与
   阴影 —— 在浅色卡片、深色卡片、透明壁纸底下都可辨。
   同一份样式也修好了「发任务」「保存」「检查更新」等主按钮。 */
.mesh-btn--primary {
  background: #4d6bfe;
  color: #fff;
  border-color: color-mix(in srgb, #000 18%, #4d6bfe);
  box-shadow: 0 1px 2px color-mix(in srgb, #000 22%, transparent);
}
.mesh-btn--primary:hover:not(:disabled) { background: #3d58e6; }
.mesh-btn--secondary { background: var(--mesh-surface); border-color: var(--mesh-line-2); color: var(--mesh-fg); }
.mesh-btn--secondary:hover:not(:disabled) { background: var(--mesh-surface-2); }
.mesh-btn--ghost { color: var(--mesh-muted); }
.mesh-btn--ghost:hover:not(:disabled) { background: var(--mesh-surface-2); color: var(--mesh-fg); }
.mesh-btn.is-active { background: var(--mesh-surface-2); color: var(--mesh-accent); }
.mesh-btn--danger { color: var(--mesh-err); border-color: color-mix(in srgb, var(--mesh-err) 34%, transparent); }
.mesh-btn--danger:hover:not(:disabled) { background: color-mix(in srgb, var(--mesh-err) 12%, transparent); }
/* 实心危险按钮：确认框里的「删除」。红底白字，深色主题下把红压暗一点保证可读 */
.mesh-btn--danger-fill {
  background: color-mix(in srgb, var(--mesh-err) 82%, #000);
  color: #fff;
  border-color: color-mix(in srgb, #000 20%, var(--mesh-err));
  box-shadow: 0 1px 2px color-mix(in srgb, #000 22%, transparent);
}
.mesh-btn--danger-fill:hover:not(:disabled) { background: color-mix(in srgb, var(--mesh-err) 68%, #000); }
/* 图标形式的「危险」态：删除设备的两步确认里，第一步要把这一点点亮 */
.mesh-btn--icon.is-danger { color: var(--mesh-err); background: color-mix(in srgb, var(--mesh-err) 14%, transparent); }
.mesh-btn--icon.is-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--mesh-err) 20%, transparent); }
.mesh-btn--sm { height: 26px; padding: 0 9px; font-size: 11.5px; border-radius: 6px; }
.mesh-btn--icon { width: 30px; padding: 0; }
.mesh-btn--icon.mesh-btn--sm { width: 26px; }
.mesh-btn:focus-visible, .mesh-tab:focus-visible, .mesh-row:focus-visible,
.mesh-task-row:focus-visible, .mesh-fold-head:focus-visible, .mesh-set-head:focus-visible,
.mesh-switch:focus-visible, .mesh-seg button:focus-visible, .mesh-text-btn:focus-visible,
.mesh-back:focus-visible, .mesh-toast-close:focus-visible, .mesh-toast-action:focus-visible {
  outline: 2px solid var(--mesh-accent); outline-offset: 2px;
}
.mesh-spinner {
  width: 12px; height: 12px; border-radius: 999px;
  border: 1.5px solid currentColor; border-top-color: transparent;
  animation: mesh-spin .7s linear infinite;
}

/* ── 表单 ── */
.mesh-input, .mesh-textarea {
  width: 100%;
  border: 1px solid var(--mesh-line-2); border-radius: 8px;
  background: var(--mesh-bg); color: var(--mesh-fg);
  padding: 8px 10px; font: inherit; font-size: 12.5px;
  transition: border-color .15s ease, box-shadow .15s ease;
}
.mesh-input::placeholder, .mesh-textarea::placeholder { color: var(--mesh-muted); opacity: .8; }
.mesh-input:focus, .mesh-textarea:focus {
  outline: none;
  border-color: var(--mesh-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--mesh-accent) 16%, transparent);
}
.mesh-textarea { min-height: 148px; resize: vertical; line-height: 1.65; }
.mesh-field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 12px; }
.mesh-field-label { font-size: 11.5px; font-weight: 600; color: var(--mesh-fg); }
.mesh-field-hint { font-size: 10.5px; color: var(--mesh-muted); line-height: 1.6; }
.mesh-switch {
  position: relative; flex: 0 0 auto;
  width: 34px; height: 20px; padding: 0;
  border: 1px solid var(--mesh-line-2); border-radius: 999px;
  background: var(--mesh-surface-2); cursor: pointer;
  transition: background .18s ease, border-color .18s ease;
}
.mesh-switch::after {
  content: ""; position: absolute; top: 2px; left: 2px;
  width: 14px; height: 14px; border-radius: 999px;
  background: var(--mesh-muted);
  transition: transform .18s ease, background .18s ease;
}
.mesh-switch[aria-checked="true"] { background: var(--mesh-fg); border-color: var(--mesh-fg); }
.mesh-switch[aria-checked="true"]::after { transform: translateX(14px); background: var(--mesh-bg); }
.mesh-switch:disabled { opacity: .4; cursor: not-allowed; }
.mesh-seg { display: inline-flex; gap: 2px; padding: 2px; border-radius: 8px; background: var(--mesh-surface-2); }
.mesh-seg button {
  border: 0; background: transparent; color: var(--mesh-muted);
  font-size: 11px; padding: 4px 8px; border-radius: 6px; cursor: pointer;
  white-space: nowrap;
  transition: background var(--mesh-dur-fast) ease, color var(--mesh-dur-fast) ease;
}
.mesh-seg button[aria-pressed="true"] {
  background: var(--mesh-surface); color: var(--mesh-fg);
  box-shadow: 0 1px 2px rgba(0,0,0,.06);
}
.mesh-seg-count { margin-left: 4px; color: var(--mesh-muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.mesh-list-toolbar { padding: 0 12px 8px; }

/* ── 派发 sheet ── */
.mesh-sheet-layer {
  position: absolute; inset: 0; z-index: 40;
  display: flex; justify-content: flex-end;
  background: rgba(0,0,0,.24);
  opacity: 0; pointer-events: none;
  transition: opacity var(--mesh-dur-base) ease;
}
.mesh-sheet-layer.is-open { opacity: 1; pointer-events: auto; }
.mesh-sheet {
  width: 440px; max-width: 100%; height: 100%;
  display: flex; flex-direction: column;
  background: var(--mesh-surface);
  border-left: 1px solid var(--mesh-line);
  box-shadow: -16px 0 48px rgba(0,0,0,.16);
  opacity: .55;
  transform: translateX(24px);
  transition: transform 200ms var(--mesh-ease-out), opacity 160ms ease;
}
.mesh-sheet-layer.is-open .mesh-sheet {
  opacity: 1;
  transform: none;
  transition: transform var(--mesh-dur-slow) var(--mesh-ease-drawer), opacity 200ms ease;
}
.mesh-sheet-head, .mesh-sheet-body, .mesh-sheet-foot {
  opacity: 0;
  transform: translateY(6px);
  transition: opacity 160ms ease, transform 200ms var(--mesh-ease-out);
}
.mesh-sheet-layer.is-open .mesh-sheet-head { opacity: 1; transform: none; transition-delay: 40ms; }
.mesh-sheet-layer.is-open .mesh-sheet-body { opacity: 1; transform: none; transition-delay: 60ms; }
.mesh-sheet-layer.is-open .mesh-sheet-foot { opacity: 1; transform: none; transition-delay: 80ms; }
.mesh-sheet-head {
  flex: 0 0 auto;
  display: flex; align-items: flex-start; gap: 12px;
  padding: 20px 20px 14px;
  border-bottom: 1px solid var(--mesh-line);
}
.mesh-sheet-head .mesh-detail-avatar { width: 38px; height: 38px; border-radius: 11px; font-size: 14px; }
.mesh-sheet-title { flex: 1; min-width: 0; }
.mesh-sheet-eyebrow { font-size: 10px; letter-spacing: .1em; text-transform: uppercase; color: var(--mesh-muted); margin-bottom: 3px; }
.mesh-sheet-name { font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
.mesh-sheet-body { flex: 1; min-height: 0; overflow-y: auto; padding: 18px 20px; }
.mesh-sheet-foot { flex: 0 0 auto; padding: 14px 20px 18px; border-top: 1px solid var(--mesh-line); }
.mesh-sheet-error { margin-top: 10px; font-size: 11.5px; color: var(--mesh-err); animation: mesh-note-in var(--mesh-dur-fast) var(--mesh-ease-out) both; }
.mesh-target {
  display: flex; align-items: center; gap: 8px;
  padding: 9px 10px; margin-bottom: 14px;
  border-radius: 8px; background: var(--mesh-surface-2);
  font-size: 11.5px; color: var(--mesh-muted);
}
.mesh-target strong { color: var(--mesh-fg); font-weight: 600; }
.mesh-hint { margin: 8px 0 0; font-size: 10.5px; color: var(--mesh-muted); line-height: 1.6; }

/* ── 任务 ── */
.mesh-task-row {
  position: relative;
  width: 100%;
  display: flex; align-items: flex-start; gap: 9px;
  padding: 9px 8px;
  border: 1px solid transparent; border-radius: 10px;
  background: transparent; text-align: left; cursor: pointer;
  animation: mesh-row-in var(--mesh-dur-base) var(--mesh-ease-out) backwards;
  transition: background var(--mesh-dur-fast) ease,
    border-color var(--mesh-dur-fast) ease,
    transform var(--mesh-dur-press) var(--mesh-ease-out);
}
.mesh-task-row:hover { background: var(--mesh-surface-2); }
.mesh-task-row:active { transform: scale(0.995); }
.mesh-task-row.is-active { background: var(--mesh-surface-2); border-color: var(--mesh-line); }
.mesh-task-row.is-active::before {
  content: ""; position: absolute; left: 0; top: 10px; bottom: 10px;
  width: 2px; border-radius: 2px; background: var(--mesh-accent);
  transform-origin: center;
  animation: mesh-bar-in var(--mesh-dur-base) var(--mesh-ease-out) both;
}
.mesh-task-icon {
  flex: 0 0 auto; width: 27px; height: 27px; border-radius: 8px;
  display: grid; place-items: center;
  background: var(--mesh-bg); border: 1px solid var(--mesh-line); color: var(--mesh-muted);
}
.mesh-task-main { flex: 1; min-width: 0; }
.mesh-task-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.mesh-task-peer { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mesh-task-time { margin-left: auto; font-size: 10px; color: var(--mesh-muted); white-space: nowrap; }
.mesh-task-preview { margin-top: 0; font-size: 10.5px; color: var(--mesh-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.mesh-task-status {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 1px 6px; border-radius: 999px;
  background: var(--mesh-bg); color: var(--mesh-muted);
  font-size: 9.5px; white-space: nowrap; flex: 0 0 auto;
  transition: color var(--mesh-dur-fast) ease, background var(--mesh-dur-fast) ease;
}
.mesh-task-status.is-ok { color: var(--mesh-ok); }
.mesh-task-status.is-warn { color: var(--mesh-warn); }
.mesh-task-status.is-err { color: var(--mesh-err); }
.mesh-task-text {
  margin: 18px 0;
  padding: 14px 16px;
  border: 1px solid var(--mesh-line); border-radius: 10px;
  background: var(--mesh-surface);
  font-size: 12.5px; line-height: 1.7;
  white-space: pre-wrap; word-break: break-word;
}
.mesh-task-error {
  margin: 0 0 16px; padding: 10px 12px;
  border-radius: 8px; background: var(--mesh-surface-2);
  font-size: 11.5px; line-height: 1.6; color: var(--mesh-err);
  white-space: pre-wrap; word-break: break-word;
}
.mesh-recent {
  width: 100%; display: flex; align-items: flex-start; gap: 9px;
  padding: 9px 0; border: 0; border-top: 1px solid var(--mesh-line);
  background: transparent; text-align: left; cursor: pointer;
  transition: background var(--mesh-dur-fast) ease, transform var(--mesh-dur-press) var(--mesh-ease-out);
}
.mesh-recent:hover { background: var(--mesh-surface-2); }
.mesh-recent:active { transform: scale(0.997); }
.mesh-recent-icon {
  flex: 0 0 auto; width: 24px; height: 24px; border-radius: 7px;
  display: grid; place-items: center;
  background: var(--mesh-surface-2); color: var(--mesh-muted);
}
.mesh-recent-main { flex: 1; min-width: 0; }
.mesh-recent-top { display: flex; align-items: center; gap: 7px; }
.mesh-recent-time { margin-left: auto; font-size: 10px; color: var(--mesh-muted); white-space: nowrap; }
.mesh-recent-preview { display: block; margin-top: 2px; font-size: 11px; color: var(--mesh-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mesh-notice {
  flex: 0 0 auto;
  margin: 10px 14px 0;
  padding: 10px 12px;
  border: 1px solid var(--mesh-line); border-left: 2px solid var(--mesh-warn);
  border-radius: 8px;
  background: var(--mesh-surface);
  animation: mesh-note-in var(--mesh-dur-base) var(--mesh-ease-out) both;
}
.mesh-notice-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mesh-notice-head > svg { flex: 0 0 auto; color: var(--mesh-warn); }
.mesh-notice-title { font-size: 12px; font-weight: 600; }
.mesh-notice-sub { font-size: 10.5px; color: var(--mesh-muted); }
.mesh-notice-list { margin-top: 8px; border-top: 1px solid var(--mesh-line); max-height: 190px; overflow-y: auto; }
.mesh-notice-item {
  display: flex; align-items: center; gap: 10px;
  padding: 8px 0; border-bottom: 1px solid var(--mesh-line);
  font-size: 11.5px;
}
.mesh-notice-item:last-child { border-bottom: 0; }
.mesh-notice-thread { flex: 1; min-width: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mesh-notice-meta { color: var(--mesh-muted); font-size: 10.5px; white-space: nowrap; }

/* ── 连接 / 设置 ── */
.mesh-settings-scroll { flex: 1; min-height: 0; overflow-y: auto; }
.mesh-settings { max-width: 840px; margin: 0 auto; padding: 28px 32px 64px; }
.mesh-settings-head { margin-bottom: 10px; }
.mesh-settings-head h1 { margin: 0; font-size: 24px; line-height: 1.2; font-weight: 600; letter-spacing: -0.02em; }
.mesh-settings-head p { margin: 6px 0 0; font-size: 12px; color: var(--mesh-muted); }
.mesh-set { border-top: 1px solid var(--mesh-line); }
.mesh-set-head {
  width: 100%; display: flex; align-items: center; gap: 12px;
  padding: 16px 0; border: 0; background: transparent;
  cursor: pointer; text-align: left;
  transition: color var(--mesh-dur-fast) ease;
}
.mesh-set-head:hover .mesh-set-title { color: var(--mesh-accent); }
.mesh-set-title { transition: color var(--mesh-dur-fast) ease; }
.mesh-set-icon {
  flex: 0 0 auto; width: 30px; height: 30px; border-radius: 8px;
  display: grid; place-items: center;
  color: var(--mesh-accent);
  background: color-mix(in srgb, var(--mesh-accent) 8%, transparent);
}
.mesh-set-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.mesh-set-title { font-size: 13px; font-weight: 600; color: var(--mesh-fg); }
.mesh-set-sub { font-size: 11.5px; color: var(--mesh-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mesh-set-status { flex: 0 0 auto; }
.mesh-set-body { padding: 0 0 20px 42px; }
.mesh-me { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
.mesh-me-name { font-size: 18px; font-weight: 600; letter-spacing: -0.01em; }
.mesh-me-actions { margin-left: auto; display: flex; gap: 8px; }
.mesh-inline-form { display: flex; align-items: center; gap: 8px; }
.mesh-inline-form .mesh-input { flex: 1; min-width: 0; }
.mesh-code {
  display: block; padding: 8px 10px; border-radius: 7px;
  background: var(--mesh-surface-2);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px; line-height: 1.6;
  word-break: break-all; color: var(--mesh-fg);
}
.mesh-code-row { display: flex; align-items: center; gap: 8px; margin: 10px 0; }
.mesh-code-row .mesh-code { flex: 1; min-width: 0; }
.mesh-log {
  display: flex; flex-direction: column; gap: 4px;
  max-height: 160px; overflow-y: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px; line-height: 1.6; color: var(--mesh-muted);
}
.mesh-log-row { padding-bottom: 4px; border-bottom: 1px solid var(--mesh-line); word-break: break-word; }
.mesh-actions-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
.mesh-divider { height: 1px; background: var(--mesh-line); margin: 14px 0; }

/* ── 一键关闭（kill switch）── */
.mesh-switch-list {
  display: flex; flex-direction: column; gap: 8px; margin-top: 12px;
}
.mesh-switch-row {
  display: flex; align-items: flex-start; gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--mesh-line); border-radius: 11px;
  background: var(--mesh-surface);
  transition: border-color var(--mesh-dur-fast) ease, background var(--mesh-dur-fast) ease;
}
/* 关闭中的一行用左侧警示条标出来：列表里三行很像，必须一眼看出哪条关了 */
.mesh-switch-row.is-off { border-left: 2px solid var(--mesh-warn); }
.mesh-switch-row-icon {
  flex: 0 0 auto; width: 26px; height: 26px; border-radius: 8px;
  display: grid; place-items: center;
  color: var(--mesh-accent);
  background: color-mix(in srgb, var(--mesh-accent) 8%, transparent);
}
.mesh-switch-row.is-off .mesh-switch-row-icon { color: var(--mesh-warn); background: color-mix(in srgb, var(--mesh-warn) 10%, transparent); }
.mesh-switch-row-main { flex: 1; min-width: 0; }
.mesh-switch-row-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mesh-switch-row-title { font-size: 12.5px; font-weight: 600; }
.mesh-switch-row-desc { margin-top: 3px; font-size: 11px; line-height: 1.6; color: var(--mesh-muted); }
.mesh-switch-row-meta {
  margin-top: 5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px; color: var(--mesh-muted);
  word-break: break-word;
}
.mesh-switch-row-action { flex: 0 0 auto; align-self: center; }
@media (max-width: 560px) {
  .mesh-switch-row { flex-wrap: wrap; }
  .mesh-switch-row-action { width: 100%; }
  .mesh-switch-row-action .mesh-btn { width: 100%; }
}

/* ── 主页（卡片工作台） ── */
.mesh-home { flex: 1; min-height: 0; overflow-y: auto; }
.mesh-home-inner { max-width: 1040px; margin: 0 auto; padding: 26px 30px 60px; }
.mesh-home-head { display: flex; align-items: flex-start; gap: 16px; margin-bottom: 16px; }
.mesh-home-title { margin: 0; font-size: 24px; line-height: 1.2; font-weight: 600; letter-spacing: -0.02em; }
.mesh-home-sub { margin: 6px 0 0; font-size: 11.5px; color: var(--mesh-muted); line-height: 1.6; }
.mesh-home-actions { margin-left: auto; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.mesh-focus-toggle { display: inline-flex; align-items: center; gap: 7px; font-size: 11.5px; color: var(--mesh-muted); }
.mesh-focus-toggle.is-on { color: var(--mesh-accent); }
.mesh-home-edit-hint { margin: -4px 0 14px; font-size: 11px; color: var(--mesh-muted); line-height: 1.6; }
.mesh-home-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; align-items: stretch; }
.mesh-card {
  display: flex; flex-direction: column; gap: 10px;
  min-width: 0; min-height: 148px;
  padding: 15px 16px 14px;
  border: 1px solid var(--mesh-line); border-radius: 14px;
  background: var(--mesh-surface);
  animation: mesh-card-in var(--mesh-dur-base) var(--mesh-ease-out) backwards;
  transition: transform var(--mesh-dur-fast) var(--mesh-ease-out),
    box-shadow var(--mesh-dur-fast) var(--mesh-ease-out),
    border-color var(--mesh-dur-fast) ease;
}
.mesh-card:hover {
  transform: translateY(-1px);
  box-shadow: 0 10px 26px rgba(0,0,0,.07);
  border-color: var(--mesh-line-2);
}
.mesh-card:active { transform: translateY(0); }
.mesh-card.is-full { grid-column: 1 / -1; min-height: 168px; }
.mesh-card.is-editing { border-style: dashed; }
.mesh-card.is-editing .mesh-card-body { opacity: .72; pointer-events: none; }
.mesh-card-head { display: flex; align-items: center; gap: 10px; min-width: 0; }
.mesh-card-logo {
  flex: 0 0 auto; width: 36px; height: 36px; border-radius: 10px;
  display: grid; place-items: center;
  color: var(--mesh-accent);
  background: color-mix(in srgb, var(--mesh-accent) 9%, transparent);
}
.mesh-card.is-full .mesh-card-logo { width: 42px; height: 42px; border-radius: 12px; }
.mesh-card-headtext { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.mesh-card-title { font-size: 13px; font-weight: 600; letter-spacing: -0.01em; }
.mesh-card-sub { font-size: 10.5px; color: var(--mesh-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mesh-card-status { margin-left: auto; flex: 0 0 auto; }
.mesh-card-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.mesh-card-text { margin: 0; font-size: 11.5px; line-height: 1.65; color: var(--mesh-muted); }
.mesh-card-foot { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 2px; }
.mesh-card-tools { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 2px; }
.mesh-card-tools .mesh-btn { color: var(--mesh-muted); }
.mesh-hero-row { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.mesh-hero-name { font-size: 22px; line-height: 1.2; font-weight: 600; letter-spacing: -0.02em; }
.mesh-hero-address { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: var(--mesh-muted); }
.mesh-hero-stats { display: flex; flex-wrap: wrap; gap: 22px; margin-top: 14px; }
.mesh-hero-stat { display: flex; flex-direction: column; gap: 2px; min-width: 54px; }
.mesh-hero-stat-value { font-size: 17px; font-weight: 600; line-height: 1.2; font-variant-numeric: tabular-nums; }
.mesh-hero-stat-label { font-size: 10px; color: var(--mesh-muted); }

/* ── 概览卡上的一键关闭快捷条 ── */
.mesh-home-switch {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
  margin-top: 14px; padding-top: 11px;
  border-top: 1px dashed var(--mesh-line);
}
.mesh-home-switch-label {
  font-size: 10px; color: var(--mesh-muted); letter-spacing: .02em;
  margin-right: 2px;
}
.mesh-home-switch-pill {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 9px;
  border: 1px solid var(--mesh-line); border-radius: 999px;
  background: var(--mesh-surface-2); color: var(--mesh-fg);
  font-size: 11px; line-height: 1.5; cursor: pointer;
  transition: border-color var(--mesh-dur-fast) ease, background var(--mesh-dur-fast) ease,
    transform var(--mesh-dur-press) var(--mesh-ease-out);
}
.mesh-home-switch-pill:hover { border-color: var(--mesh-accent); }
.mesh-home-switch-pill:active { transform: scale(0.97); }
.mesh-home-switch-pill:disabled { cursor: progress; opacity: .7; }
.mesh-home-switch-pill.is-off { border-color: var(--mesh-warn); }
.mesh-home-switch-pill.is-off .mesh-home-switch-name { color: var(--mesh-warn); }
.mesh-home-switch-pill.is-stalled { border-color: var(--mesh-warn); }
.mesh-home-switch-name { font-weight: 600; }
.mesh-home-switch-state { color: var(--mesh-muted); font-variant-numeric: tabular-nums; }
.mesh-home.is-dense .mesh-home-switch { margin-top: 9px; padding-top: 8px; gap: 4px; }
.mesh-mini-row { display: flex; align-items: center; gap: 8px; padding: 5px 0; border-top: 1px solid var(--mesh-line); font-size: 11.5px; min-width: 0; }
.mesh-mini-row:first-child { border-top: 0; padding-top: 0; }
.mesh-mini-name { flex: 1; min-width: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mesh-mini-meta { flex: 0 0 auto; font-size: 10.5px; color: var(--mesh-muted); }
.mesh-mini-actions { display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; }
/* 审批开关组：文字标签 + 真正的开关（钥匙图标表达不出开/关） */
.mesh-mini-approval { display: inline-flex; align-items: center; gap: 6px; flex: 0 0 auto; }
.mesh-mini-approval .mesh-switch { flex: 0 0 auto; }
.mesh-approval-label {
  font-size: 10.5px;
  line-height: 1;
  white-space: nowrap;
  color: var(--mesh-muted);
}
.mesh-mini-approval.is-on .mesh-approval-label { color: var(--mesh-warn); }
.mesh-mini-act {
  width: 28px; height: 28px; display: grid; place-items: center;
  border: 1px solid var(--mesh-line); border-radius: 7px;
  background: var(--mesh-surface); color: var(--mesh-muted); cursor: pointer;
}
.mesh-mini-act:active:not(:disabled) { transform: scale(0.95); }
.mesh-mini-act:disabled { opacity: .4; cursor: not-allowed; }
/* 主页卡片里的删除图标：常态低调，hover 才提示它是个动作 */
.mesh-mini-forget:hover:not(:disabled) { color: var(--mesh-err); border-color: color-mix(in srgb, var(--mesh-err) 38%, transparent); }
.mesh-home-hidden {
  margin-top: 18px; padding-top: 14px;
  border-top: 1px solid var(--mesh-line);
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
}
.mesh-home-hidden-title { font-size: 10.5px; color: var(--mesh-muted); font-weight: 600; margin-right: 2px; }
.mesh-home-empty { margin-top: 16px; border: 1px dashed var(--mesh-line-2); border-radius: 14px; padding: 28px; text-align: center; }
.mesh-home-empty p { margin: 0 0 12px; font-size: 12px; color: var(--mesh-muted); }
.mesh-home .mesh-firstrun { margin: 0 0 16px; }

/* ── 演示（单机也能看见完整闭环） ── */
.mesh-demo-layer {
  position: absolute; inset: 0; z-index: 50;
  display: flex; align-items: center; justify-content: center;
  padding: 22px;
  background: rgba(12, 14, 18, .46);
  animation: mesh-view-in 160ms ease both;
}
.mesh-demo-card {
  width: min(560px, 100%); max-height: min(88vh, 780px);
  display: flex; flex-direction: column;
  background: var(--mesh-surface);
  color: var(--mesh-fg);
  border: 1px solid var(--mesh-line);
  border-radius: 18px;
  box-shadow: 0 24px 80px rgba(0,0,0,.34);
  overflow: hidden;
  animation: mesh-detail-in 220ms var(--mesh-ease-out) both;
}
.mesh-demo-head {
  flex: 0 0 auto;
  display: flex; align-items: center; gap: 10px;
  padding: 15px 18px 12px;
  border-bottom: 1px solid var(--mesh-line);
}
.mesh-demo-eyebrow { font-size: 10px; letter-spacing: .1em; text-transform: uppercase; color: var(--mesh-muted); }
.mesh-demo-title { font-size: 14px; font-weight: 600; letter-spacing: -0.01em; }
.mesh-demo-body { flex: 1; min-height: 0; overflow-y: auto; padding: 16px 18px 6px; display: flex; flex-direction: column; gap: 12px; }
.mesh-demo-peer {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 12px; border: 1px solid var(--mesh-line); border-radius: 12px;
  background: var(--mesh-bg);
}
.mesh-demo-peer-name { font-size: 13px; font-weight: 600; }
.mesh-demo-peer-meta { margin-left: auto; font-size: 11px; color: var(--mesh-muted); }
.mesh-demo-task {
  align-self: flex-end; max-width: 86%;
  padding: 9px 13px; border-radius: 14px 14px 4px 14px;
  background: var(--mesh-accent-soft, var(--mesh-surface));
  border: 1px solid var(--mesh-line);
  font-size: 12.5px; line-height: 1.6;
}
.mesh-demo-steps { display: flex; flex-direction: column; gap: 7px; padding: 2px 2px 0; }
.mesh-demo-step { display: flex; align-items: center; gap: 9px; font-size: 12px; color: var(--mesh-muted); }
.mesh-demo-step.is-active { color: var(--mesh-fg); font-weight: 550; }
.mesh-demo-step.is-done { color: var(--mesh-fg); }
.mesh-demo-step-dot {
  width: 16px; height: 16px; flex: 0 0 auto; border-radius: 50%;
  border: 1.5px solid var(--mesh-line-2);
  display: flex; align-items: center; justify-content: center;
  font-size: 9px; color: transparent;
}
.mesh-demo-step.is-active .mesh-demo-step-dot { border-color: var(--mesh-accent); }
.mesh-demo-step.is-done .mesh-demo-step-dot { border-color: var(--mesh-accent); background: var(--mesh-accent); color: var(--mesh-bg); }
.mesh-demo-spin { width: 8px; height: 8px; border-radius: 50%; border: 1.5px solid var(--mesh-accent); border-top-color: transparent; animation: mesh-spin .8s linear infinite; }
.mesh-demo-result {
  border: 1px solid var(--mesh-line); border-radius: 13px;
  padding: 13px 14px; background: var(--mesh-bg);
  animation: mesh-detail-in 220ms ease both;
}
.mesh-demo-result-head { display: flex; align-items: center; gap: 8px; margin-bottom: 9px; }
.mesh-demo-result-title { font-size: 12.5px; font-weight: 600; }
.mesh-demo-result-rows { display: flex; flex-direction: column; gap: 5px; }
.mesh-demo-result-row { display: flex; gap: 10px; font-size: 11.5px; line-height: 1.5; }
.mesh-demo-result-k { flex: 0 0 66px; color: var(--mesh-muted); }
.mesh-demo-result-v { flex: 1; min-width: 0; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.mesh-demo-caption { font-size: 11px; line-height: 1.65; color: var(--mesh-muted); }
.mesh-demo-code {
  display: flex; align-items: center; gap: 8px;
  padding: 9px 11px; border: 1px dashed var(--mesh-line-2); border-radius: 10px;
  font: 11.5px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  background: var(--mesh-code-bg, var(--mesh-bg));
  overflow-wrap: anywhere;
}
.mesh-demo-code code { flex: 1; min-width: 0; }
.mesh-demo-foot { flex: 0 0 auto; display: flex; gap: 8px; justify-content: flex-end; padding: 12px 18px 16px; border-top: 1px solid var(--mesh-line); flex-wrap: wrap; }
.mesh-demo-note { margin-right: auto; font-size: 10.5px; color: var(--mesh-muted); align-self: center; }

/* ── 安装确认弹窗：一次点击 → 一个说清楚要发生什么的弹窗 ── */
.mesh-confirm-layer {
  position: fixed; inset: 0; z-index: 2147482700;
  display: flex; align-items: center; justify-content: center;
  padding: 22px; background: rgba(12, 14, 18, .46);
  animation: mesh-view-in 140ms ease both;
}
.mesh-confirm-card {
  width: min(430px, 100%);
  background: var(--mesh-surface); color: var(--mesh-fg);
  border: 1px solid var(--mesh-line); border-radius: 16px;
  box-shadow: 0 24px 70px rgba(0,0,0,.34);
  overflow: hidden; animation: mesh-detail-in 180ms var(--mesh-ease-out) both;
}
.mesh-confirm-head { display: flex; align-items: center; gap: 9px; padding: 16px 18px 6px; }
.mesh-confirm-title { font-size: 14px; font-weight: 600; letter-spacing: -.01em; }
.mesh-confirm-body { padding: 4px 18px 14px; font-size: 12px; line-height: 1.7; }
.mesh-confirm-body p { margin: 0 0 8px; color: var(--mesh-muted); }
.mesh-confirm-ver {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px; color: var(--mesh-fg);
}
.mesh-confirm-list { margin: 0 0 10px; padding-left: 18px; color: var(--mesh-muted); }
.mesh-confirm-list li { margin: 2px 0; }
.mesh-confirm-warn { color: var(--mesh-warn); font-size: 11.5px; margin: 0; }
/* agent 拓扑 · 全屏管理页（星空 + 发光节点 + 流动粒子） */
.mesh-topo-full {
  position: fixed; inset: 0; z-index: 2147483000;
  display: flex; flex-direction: column; color: #e8edff; overflow: hidden;
  background:
    radial-gradient(1100px 620px at 50% -10%, #24306b 0%, rgba(18,24,52,0.65) 42%, rgba(6,9,18,0) 72%),
    radial-gradient(900px 700px at 85% 115%, #1d2a5e 0%, rgba(10,14,30,0) 65%),
    radial-gradient(700px 520px at 10% 110%, #241c50 0%, rgba(10,14,30,0) 60%),
    #060912;
}
.mesh-topo-full::after {
  content: ""; position: absolute; inset: -20%; pointer-events: none; opacity: 0.7;
  background-image:
    radial-gradient(1.4px 1.4px at 18% 26%, rgba(190,205,255,0.9) 50%, transparent 51%),
    radial-gradient(1.1px 1.1px at 72% 14%, rgba(160,190,255,0.7) 50%, transparent 51%),
    radial-gradient(1.6px 1.6px at 84% 62%, rgba(255,255,255,0.75) 50%, transparent 51%),
    radial-gradient(1px 1px at 32% 78%, rgba(160,190,255,0.6) 50%, transparent 51%),
    radial-gradient(1.2px 1.2px at 58% 88%, rgba(255,255,255,0.6) 50%, transparent 51%),
    radial-gradient(1px 1px at 6% 58%, rgba(190,205,255,0.55) 50%, transparent 51%),
    radial-gradient(1.3px 1.3px at 45% 8%, rgba(255,255,255,0.65) 50%, transparent 51%),
    radial-gradient(1px 1px at 92% 34%, rgba(160,190,255,0.5) 50%, transparent 51%);
  background-size: 320px 320px, 260px 260px, 380px 380px, 300px 300px, 340px 340px, 280px 280px, 360px 360px, 240px 240px;
  animation: meshDrift 90s linear infinite;
}
@keyframes meshDrift { to { background-position: 320px 320px, -260px 260px, 380px -380px, -300px 300px, 340px 340px, -280px 280px, 360px -360px, -240px 240px; } }
.mesh-topo-full::before {
  content: ""; position: absolute; inset: 0; pointer-events: none;
  background-image:
    linear-gradient(rgba(140,160,255,0.05) 1px, transparent 1px),
    linear-gradient(90deg, rgba(140,160,255,0.05) 1px, transparent 1px);
  background-size: 44px 44px;
  mask-image: radial-gradient(circle at 50% 45%, #000 30%, transparent 74%);
}
.mesh-topo-topbar { position: relative; z-index: 3; display: flex; align-items: center; gap: 14px; padding: 16px 20px; }
.mesh-topo-back {
  display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-size: 13px;
  padding: 8px 13px; border-radius: 11px; color: #dfe6ff;
  background: rgba(120,145,255,0.10); border: 1px solid rgba(150,175,255,0.28);
  transition: background .15s ease, transform .15s ease;
}
.mesh-topo-back:hover { background: rgba(120,145,255,0.22); transform: translateX(-2px); }
.mesh-topo-title { display: flex; align-items: baseline; gap: 12px; }
.mesh-topo-title-main {
  font-size: 18px; font-weight: 800; letter-spacing: 1px;
  background: linear-gradient(90deg, #ffffff 0%, #9fb4ff 55%, #6d8bff 100%);
  -webkit-background-clip: text; background-clip: text; color: transparent;
}
.mesh-topo-title-sub { font-size: 12px; color: #8b94b3; }
.mesh-topo-canvas { position: relative; z-index: 2; flex: 1; overflow: hidden; }
.mesh-topo-svg { display: block; width: 100%; height: 100%; }
.mesh-topo-node { cursor: pointer; transform-box: fill-box; transform-origin: center; transition: transform .18s ease, opacity .18s ease, filter .18s ease; }
.mesh-topo-node:hover { transform: scale(1.16); }
.mesh-topo-node.is-selected { transform: scale(1.3); filter: brightness(1.15); }
.mesh-topo-node.is-dim { opacity: 0.16; filter: saturate(0.35); }
.mesh-topo-halo { opacity: 0.3; filter: blur(1px); transform-box: fill-box; transform-origin: center; }
.mesh-topo-node.is-online .mesh-topo-halo { animation: meshPulse 2.6s ease-in-out infinite; }
.mesh-topo-node.is-off .mesh-topo-dot { opacity: 0.38; }
@keyframes meshPulse {
  0%, 100% { opacity: 0.18; transform: scale(1); }
  50% { opacity: 0.55; transform: scale(1.22); }
}
.mesh-topo-edge { stroke: rgba(130,155,255,0.35); stroke-width: 1.3; stroke-dasharray: 5 7; animation: meshFlow 2.6s linear infinite; }
.mesh-topo-edge.is-agent { stroke: rgba(130,155,255,0.16); stroke-dasharray: 2 5; animation: none; }
.mesh-topo-edge.is-off { stroke: rgba(120,130,160,0.18); stroke-dasharray: 3 7; animation: none; }
.mesh-topo-edge.is-active { stroke: rgba(170,195,255,0.95); stroke-width: 2.2; filter: drop-shadow(0 0 6px rgba(120,150,255,0.7)); }
@keyframes meshFlow { to { stroke-dashoffset: -24; } }
.mesh-topo-label { font-size: 11.5px; fill: #eef2ff; font-weight: 700; paint-order: stroke; stroke: rgba(5,8,18,0.85); stroke-width: 3px; }
.mesh-topo-sub { font-size: 9.5px; fill: #93a0c6; paint-order: stroke; stroke: rgba(5,8,18,0.85); stroke-width: 3px; }
.mesh-topo-node.is-node .mesh-topo-label { font-size: 13px; }
.mesh-topo-orbit { fill: none; stroke: rgba(140,165,255,0.10); stroke-width: 1; stroke-dasharray: 2 10; animation: meshOrbit 60s linear infinite; transform-origin: center; }
@keyframes meshOrbit { to { transform: rotate(360deg); } }
.mesh-topo-info {
  position: absolute; right: 20px; top: 8px; width: 340px; max-height: calc(100% - 24px); overflow: auto;
  padding: 16px 18px 14px; border-radius: 16px; backdrop-filter: blur(16px);
  background: linear-gradient(180deg, rgba(24,32,64,0.92), rgba(12,17,34,0.88));
  border: 1px solid rgba(140,170,255,0.32);
  box-shadow: 0 24px 60px rgba(0,0,0,0.55), 0 0 40px rgba(90,120,255,0.16), inset 0 1px 0 rgba(255,255,255,0.06);
}
.mesh-topo-info::before {
  content: ""; display: block; height: 3px; margin: -16px -18px 12px; border-radius: 16px 16px 0 0;
  background: linear-gradient(90deg, #4fd1a5, #6d8bff, #b07bff);
  opacity: 0.9;
}
.mesh-topo-info-head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.mesh-topo-info-dot { width: 9px; height: 9px; border-radius: 50%; background: #4fd1a5; box-shadow: 0 0 12px rgba(79,209,165,0.9); }
.mesh-topo-info-dot.is-self { background: #6d8bff; box-shadow: 0 0 12px rgba(109,139,255,0.9); }
.mesh-topo-info-dot.is-peer { background: #38bdf8; box-shadow: 0 0 12px rgba(56,189,248,0.8); }
.mesh-topo-info-dot.is-agent { background: #4fd1a5; }
.mesh-topo-info-dot.is-off { background: #5a627e; box-shadow: none; }
.mesh-topo-info-title { flex: 1; font-size: 16px; font-weight: 800; letter-spacing: 0.4px; }
.mesh-topo-info-close { background: none; border: 0; color: #8b94b3; font-size: 20px; line-height: 1; cursor: pointer; }
.mesh-topo-info-close:hover { color: #fff; }
.mesh-topo-info-row { display: flex; gap: 8px; padding: 4px 0; font-size: 12.5px; }
.mesh-topo-info-key { flex: 0 0 68px; color: #8b94b3; }
.mesh-topo-info-val { color: #eef2ff; word-break: break-all; }
.mesh-topo-info-agents { margin-top: 12px; padding-top: 12px; border-top: 1px solid rgba(140,160,255,0.18); }
.mesh-topo-info-agents-title { margin-bottom: 8px; font-size: 11px; letter-spacing: 0.6px; color: #8b94b3; text-transform: uppercase; }
.mesh-topo-agent-row { display: flex; align-items: center; gap: 7px; padding: 6px 8px; margin: 0 -8px; border-radius: 8px; font-size: 12.5px; }
.mesh-topo-agent-row:hover { background: rgba(140,165,255,0.08); }
.mesh-topo-agent-name { font-weight: 700; }
.mesh-topo-agent-id { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10.5px; color: #8b94b3; }
.mesh-topo-agent-status { font-size: 10.5px; color: #9fb4ff; }
.mesh-topo-empty { margin: 0; font-size: 12px; line-height: 1.65; color: #8b94b3; }
.mesh-topo-legend { position: relative; z-index: 3; display: flex; gap: 20px; padding: 12px 20px 18px; font-size: 11.5px; color: #8b94b3; }
.mesh-topo-legend-item { display: inline-flex; align-items: center; gap: 7px; }
.mesh-topo-legend-item i { display: inline-block; width: 9px; height: 9px; border-radius: 50%; box-shadow: 0 0 8px currentColor; }
.mesh-topo-legend-item i.is-self { background: #6d8bff; color: #6d8bff; }
.mesh-topo-legend-item i.is-peer { background: #38bdf8; color: #38bdf8; }
.mesh-topo-legend-item i.is-agent { background: #4fd1a5; color: #4fd1a5; }
.mesh-topo-legend-item i.is-off { background: #6b7494; color: transparent; box-shadow: none; }
.mesh-confirm-foot {
  display: flex; gap: 8px; justify-content: flex-end;
  padding: 12px 18px 16px; border-top: 1px solid var(--mesh-line);
}

/* 主页底部的派发面板：视觉上跟卡片同级，但不参与拖动/隐藏。 */
.mesh-dispatch {
  margin-top: 16px;
  padding: 15px 16px 13px;
  border: 1px solid var(--mesh-line);
  border-radius: 14px;
  background: var(--mesh-surface);
  display: flex; flex-direction: column; gap: 11px;
  min-width: 0;
}
.mesh-dispatch-head { display: flex; align-items: center; gap: 10px; min-width: 0; }
.mesh-dispatch-icon {
  flex: 0 0 auto; width: 32px; height: 32px; border-radius: 9px;
  display: grid; place-items: center;
  color: var(--mesh-accent);
  background: color-mix(in srgb, var(--mesh-accent) 9%, transparent);
}
.mesh-dispatch-title { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.mesh-dispatch-name { font-size: 13px; font-weight: 600; letter-spacing: -0.01em; }
.mesh-dispatch-sub { font-size: 10.5px; color: var(--mesh-muted); line-height: 1.5; }
.mesh-dispatch-status { flex: 0 0 auto; margin-left: auto; }
.mesh-dispatch-form { display: grid; grid-template-columns: minmax(150px, 210px) minmax(0, 1fr); gap: 12px; align-items: start; }
.mesh-dispatch-form .mesh-field { min-width: 0; }
.mesh-dispatch-text { min-height: 92px; }
.mesh-dispatch-msg { font-size: 11.5px; line-height: 1.6; }
.mesh-dispatch-msg.is-ok { color: var(--mesh-ok); }
.mesh-dispatch-msg.is-err { color: var(--mesh-err); }
.mesh-dispatch-foot { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.mesh-dispatch-hint { font-size: 10.5px; color: var(--mesh-muted); line-height: 1.6; min-width: 0; }
.mesh-dispatch-actions { margin-left: auto; display: flex; align-items: center; gap: 8px; }
.mesh-home.is-dense .mesh-dispatch { padding: 11px 12px 10px; gap: 8px; border-radius: 12px; }
.mesh-home.is-dense .mesh-dispatch-text { min-height: 76px; }
.mesh-home.is-dense .mesh-home-grid { gap: 10px; }
.mesh-home.is-dense .mesh-card { padding: 11px 12px; gap: 7px; min-height: 0; border-radius: 12px; }
.mesh-home.is-dense .mesh-card-title { font-size: 12px; }
.mesh-home.is-dense .mesh-card-sub,
.mesh-home.is-dense .mesh-card-text,
.mesh-home.is-dense .mesh-mini-row { font-size: 10.5px; }
.mesh-home.is-dense .mesh-hero-name { font-size: 19px; }
.mesh-home.is-dense .mesh-hero-stats { gap: 14px; margin-top: 9px; }
.mesh-home.is-dense .mesh-hero-stat-value { font-size: 15px; }
.mesh-card { position: relative; }
.mesh-card.is-wide { grid-column: 1 / -1; }
.mesh-card.is-sized { min-height: 0; overflow: hidden; }
.mesh-card.is-sized .mesh-card-body { min-height: 0; overflow-y: auto; }
.mesh-card-head, .mesh-card-foot, .mesh-card-tools { flex: 0 0 auto; }
.mesh-card.is-dragging { opacity: .45; }
.mesh-card.is-drop-target { outline: 2px dashed var(--mesh-accent); outline-offset: 2px; }
.mesh-card.is-resizing { outline: 2px solid var(--mesh-accent); outline-offset: 2px; }
.mesh-card-drag { color: var(--mesh-muted); cursor: grab; display: inline-flex; margin-left: 2px; }
.mesh-card-drag:active { cursor: grabbing; }
.mesh-card-resize {
  position: absolute; right: 4px; bottom: 4px;
  width: 22px; height: 22px; display: grid; place-items: center;
  border-radius: 6px; color: var(--mesh-muted);
  cursor: nwse-resize; opacity: .6; touch-action: none;
}
.mesh-card-resize:hover { opacity: 1; background: var(--mesh-surface-2); color: var(--mesh-fg); }
.mesh-home.is-dense .mesh-card-resize { width: 18px; height: 18px; }
.mesh-home-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: -2px 0 14px; }
.mesh-home-density { display: inline-flex; align-items: center; gap: 7px; font-size: 10.5px; color: var(--mesh-muted); }
.mesh-drop-end {
  margin-top: 12px; padding: 10px; text-align: center;
  border: 1px dashed var(--mesh-line-2); border-radius: 10px;
  font-size: 11px; color: var(--mesh-muted);
}
.mesh-drop-end.is-over {
  border-color: var(--mesh-accent);
  color: var(--mesh-accent);
  background: color-mix(in srgb, var(--mesh-accent) 7%, transparent);
}
.mesh-icon-pick {
  width: 30px; height: 30px; border-radius: 8px;
  border: 1px solid var(--mesh-line-2); background: transparent;
  color: var(--mesh-muted); display: grid; place-items: center; cursor: pointer;
}
.mesh-icon-pick.is-on {
  border-color: var(--mesh-accent);
  color: var(--mesh-accent);
  background: color-mix(in srgb, var(--mesh-accent) 9%, transparent);
}
.mesh-editor-layer {
  position: fixed; inset: 0; z-index: 90;
  display: flex; align-items: center; justify-content: center;
  padding: 24px; background: rgba(0,0,0,.32);
  animation: mesh-note-in 160ms var(--mesh-ease-out) both;
}
.mesh-editor {
  width: min(480px, 100%); max-height: 88vh; overflow-y: auto;
  padding: 20px;
  border: 1px solid var(--mesh-line); border-radius: 16px;
  background: var(--mesh-surface);
  box-shadow: 0 24px 70px rgba(0,0,0,.24);
  animation: mesh-detail-in 200ms var(--mesh-ease-out) both;
}
.mesh-editor h2 { margin: 0 0 4px; font-size: 18px; font-weight: 600; letter-spacing: -0.01em; }
.mesh-editor > p { margin: 0 0 16px; font-size: 11.5px; color: var(--mesh-muted); }
.mesh-editor-error { margin: 8px 0; font-size: 11.5px; color: var(--mesh-err); }
.mesh-editor-foot { display: flex; align-items: center; gap: 8px; justify-content: flex-end; margin-top: 18px; flex-wrap: wrap; }
.mesh-card-text.is-pre { white-space: pre-wrap; }
/* 主页页头的轻入口：只有文字，没有边框/底色，和「专注」「自定义」同一行 */
.mesh-home-meta { display: inline-flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.mesh-meta-link {
  appearance: none; -webkit-appearance: none;
  border: 0; background: none; padding: 2px 0; margin: 0;
  font: inherit; font-size: 11px; line-height: 1.5;
  color: var(--mesh-muted); cursor: pointer;
  text-decoration: none; white-space: nowrap;
  transition: color var(--mesh-dur-fast) ease;
}
.mesh-meta-link:hover { color: var(--mesh-accent); text-decoration: underline; text-underline-offset: 2px; }
.mesh-meta-link:focus-visible { outline: 2px solid var(--mesh-accent); outline-offset: 2px; border-radius: 4px; }
.mesh-meta-link:disabled { cursor: default; opacity: .6; }
.mesh-meta-link.is-update { color: var(--mesh-accent); font-weight: 600; }
.mesh-meta-link.is-warn { color: var(--mesh-warn); }
.mesh-meta-link.is-busy { opacity: .65; }
.mesh-meta-pill { font-size: 11px; line-height: 1.5; color: var(--mesh-accent); font-weight: 600; white-space: nowrap; }
.mesh-card-link { color: var(--mesh-accent); text-decoration: none; }
.mesh-card-link:hover { text-decoration: underline; }
.mesh-focus .mesh-dot.is-ok::after,
.mesh-focus .mesh-health .mesh-dot.is-ok::after,
.mesh-focus .mesh-detail-avatar .mesh-dot.is-ok::after,
.mesh-focus .mesh-detail-avatar::after,
.mesh-focus .mesh-empty-icon::after { animation: none !important; }
.mesh-focus .mesh-card:hover { transform: none; box-shadow: none; }

/* ── 空状态 / 加载 / 错误 ── */
.mesh-empty {
  height: 100%; min-height: 280px;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  padding: 36px; text-align: center;
  animation: mesh-detail-in var(--mesh-dur-base) var(--mesh-ease-out) both;
}
.mesh-empty-icon {
  position: relative;
  width: 46px; height: 46px; border-radius: 13px;
  display: grid; place-items: center;
  background: var(--mesh-surface-2); color: var(--mesh-muted);
  margin-bottom: 12px;
}
.mesh-empty-icon::after {
  content: ""; position: absolute; inset: -6px;
  border: 1px solid var(--mesh-line-2); border-radius: 17px;
  pointer-events: none; opacity: .2;
  animation: mesh-ping 3.4s var(--mesh-ease-out) infinite;
}
.mesh-empty h3 { margin: 0 0 6px; font-size: 14px; font-weight: 600; letter-spacing: -0.01em; }
.mesh-empty p { margin: 0 0 14px; max-width: 330px; font-size: 11.5px; line-height: 1.65; color: var(--mesh-muted); }
.mesh-loading {
  flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 12px; color: var(--mesh-muted); font-size: 12px;
}
.mesh-spinner-lg {
  width: 22px; height: 22px; border-radius: 999px;
  border: 2px solid var(--mesh-line-2); border-top-color: var(--mesh-accent);
  animation: mesh-spin .8s linear infinite;
}
.mesh-error { flex: 1; display: flex; align-items: center; justify-content: center; padding: 32px; }
.mesh-error-card {
  width: 100%; max-width: 520px;
  padding: 24px; border: 1px solid var(--mesh-line); border-radius: 14px;
  background: var(--mesh-surface);
  animation: mesh-detail-in var(--mesh-dur-base) var(--mesh-ease-out) both;
}
.mesh-error-card h2 { margin: 12px 0 6px; font-size: 16px; font-weight: 600; }
.mesh-error-card p { margin: 0 0 12px; font-size: 12px; color: var(--mesh-muted); line-height: 1.6; }
.mesh-error-detail {
  margin: 0 0 14px; padding: 10px;
  background: var(--mesh-surface-2); border-radius: 8px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px; line-height: 1.6;
  color: var(--mesh-muted); white-space: pre-wrap; word-break: break-word;
  max-height: 160px; overflow-y: auto;
}

/* ── 首次使用 ── */
.mesh-firstrun {
  flex: 0 0 auto;
  display: flex; align-items: center; gap: 10px;
  margin: 12px 16px 0; padding: 10px 12px;
  border: 1px solid var(--mesh-line); border-left: 2px solid var(--mesh-accent);
  border-radius: 9px; background: var(--mesh-surface);
  animation: mesh-banner-in var(--mesh-dur-base) var(--mesh-ease-out) both;
}
.mesh-firstrun-icon {
  flex: 0 0 auto; width: 28px; height: 28px; border-radius: 8px;
  display: grid; place-items: center;
  background: var(--mesh-surface-2); color: var(--mesh-accent);
}
.mesh-firstrun-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.mesh-firstrun-text strong { font-size: 12px; font-weight: 600; }
.mesh-firstrun-text span { font-size: 10.5px; color: var(--mesh-muted); }
.mesh-firstrun .mesh-input { flex: 0 1 220px; width: 220px; }

/* ── Toast ── */
/* ── 删除确认框 ── */
.mesh-confirm-layer {
  position: absolute; inset: 0; z-index: 56;
  display: flex; align-items: center; justify-content: center;
  padding: 22px;
  background: rgba(12, 14, 18, .46);
  animation: mesh-view-in 140ms ease both;
}
.mesh-confirm-card {
  width: min(430px, 100%);
  display: flex; flex-direction: column; gap: 12px;
  padding: 18px;
  background: var(--mesh-surface);
  color: var(--mesh-fg);
  border: 1px solid var(--mesh-line);
  border-radius: 16px;
  box-shadow: 0 24px 80px rgba(0,0,0,.34);
  animation: mesh-detail-in 200ms var(--mesh-ease-out) both;
}
.mesh-confirm-head { display: flex; align-items: flex-start; gap: 11px; }
.mesh-confirm-icon {
  flex: 0 0 auto; width: 34px; height: 34px; border-radius: 10px;
  display: grid; place-items: center;
  color: var(--mesh-err);
  background: color-mix(in srgb, var(--mesh-err) 12%, transparent);
}
.mesh-confirm-titles { min-width: 0; }
.mesh-confirm-title { font-size: 14px; font-weight: 600; letter-spacing: -0.01em; }
.mesh-confirm-sub { margin-top: 3px; font-size: 11px; color: var(--mesh-muted); }
.mesh-confirm-text { margin: 0; font-size: 12px; line-height: 1.7; color: var(--mesh-muted); }
.mesh-confirm-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }

.mesh-toasts {
  position: absolute; right: 18px; bottom: 18px; z-index: 60;
  width: min(344px, calc(100% - 36px));
  display: flex; flex-direction: column; gap: 8px;
}
.mesh-toast {
  position: relative; overflow: hidden;
  display: flex; align-items: flex-start; gap: 8px;
  padding: 10px 11px;
  border: 1px solid var(--mesh-line-2); border-radius: 10px;
  background: var(--dsw-alias-bg-overlay);
  box-shadow: 0 12px 34px rgba(0,0,0,.16);
  opacity: 0; transform: translateY(8px) scale(.98);
  transition: opacity 180ms var(--mesh-ease-out), transform 180ms var(--mesh-ease-out);
}
.mesh-toast.is-shown { opacity: 1; transform: none; }
.mesh-toast.is-leaving {
  opacity: 0; transform: translateY(6px) scale(.98);
  transition-duration: 140ms;
}
.mesh-toast-progress {
  position: absolute; left: 0; right: 0; bottom: 0; height: 2px;
  background: var(--mesh-accent); opacity: .5;
  transform-origin: left;
  animation: mesh-toast-timer linear forwards;
}
.mesh-toast.is-error .mesh-toast-progress { background: var(--mesh-err); }
.mesh-toast.is-leaving .mesh-toast-progress { opacity: 0; }
.mesh-toast-icon { flex: 0 0 auto; margin-top: 1px; color: var(--mesh-muted); }
.mesh-toast.is-success .mesh-toast-icon { color: var(--mesh-ok); }
.mesh-toast.is-error .mesh-toast-icon { color: var(--mesh-err); }
.mesh-toast.is-warn .mesh-toast-icon { color: var(--mesh-warn); }
.mesh-toast-text { flex: 1; min-width: 0; font-size: 11.5px; line-height: 1.55; word-break: break-word; }
.mesh-toast-action {
  align-self: center; border: 0; background: transparent;
  color: var(--mesh-accent); font-size: 11px; font-weight: 600;
  padding: 0; cursor: pointer; white-space: nowrap;
}
.mesh-toast-close {
  flex: 0 0 auto; border: 0; background: transparent;
  color: var(--mesh-muted); padding: 0; cursor: pointer;
  display: grid; place-items: center;
}

/* ── 动效 ── */
@keyframes mesh-spin { to { transform: rotate(360deg); } }
@keyframes mesh-view-in { from { opacity: .72; transform: translateY(2px); } to { opacity: 1; transform: none; } }
@keyframes mesh-detail-in { from { opacity: .68; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@keyframes mesh-row-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@keyframes mesh-card-in { from { opacity: .7; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@keyframes mesh-banner-in { from { opacity: 0; transform: translateY(-5px); } to { opacity: 1; transform: none; } }
@keyframes mesh-note-in { from { opacity: 0; transform: translateY(-3px); } to { opacity: 1; transform: none; } }
@keyframes mesh-value-in { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: none; } }
@keyframes mesh-bar-in { from { transform: scaleY(0); opacity: 0; } to { transform: scaleY(1); opacity: 1; } }
@keyframes mesh-dot-ping {
  0% { transform: scale(.8); opacity: .5; }
  70% { transform: scale(2.2); opacity: 0; }
  100% { opacity: 0; }
}
@keyframes mesh-halo {
  0%, 100% { opacity: .24; transform: scale(.98); }
  50% { opacity: .65; transform: scale(1.01); }
}
@keyframes mesh-ping {
  0% { transform: scale(.92); opacity: .5; }
  70% { transform: scale(1.14); opacity: 0; }
  100% { opacity: 0; }
}
@keyframes mesh-progress {
  from { transform: translateX(-110%); }
  to { transform: translateX(260%); }
}
@keyframes mesh-toast-timer {
  from { transform: scaleX(1); }
  to { transform: scaleX(0); }
}
@keyframes mesh-push-in {
  from { opacity: 0; transform: translateX(16px); }
  to { opacity: 1; transform: none; }
}
@keyframes mesh-push-back {
  from { opacity: 0; transform: translateX(-12px); }
  to { opacity: 1; transform: none; }
}

/* ── 窄屏：从“两栏”收成“一栏两层” ── */
/* ─────────────── 锚定传输 ─────────────── */
.mesh-btn--icon { position: relative; }
.mesh-icon-badge {
  position: absolute; top: -3px; right: -3px;
  min-width: 14px; height: 14px; padding: 0 4px;
  border-radius: 999px; background: var(--mesh-accent); color: var(--mesh-bg);
  font-size: 9px; line-height: 14px; text-align: center; font-weight: 700;
  box-shadow: 0 0 0 2px var(--mesh-bg);
}
.mesh-transfer-sheet { width: 540px; }
.mesh-transfer-log-sheet { width: 580px; }
.mesh-transfer-kind {
  display: inline-flex; align-items: center;
  padding: 1px 6px; border-radius: 4px;
  border: 1px solid var(--mesh-line); background: var(--mesh-surface);
  color: var(--mesh-muted); font-size: 9.5px; white-space: nowrap;
}
.mesh-transfer-anchor {
  padding: 10px 11px; margin-bottom: 14px;
  border-left: 2px solid var(--mesh-accent);
  border-radius: 0 8px 8px 0; background: var(--mesh-surface-2);
}
.mesh-transfer-text { font-size: 12px; line-height: 1.55; word-break: break-word; }
.mesh-transfer-sel {
  margin-top: 5px; color: var(--mesh-muted);
  font: 9.5px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.mesh-transfer-targets { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
.mesh-transfer-target {
  display: flex; align-items: center; gap: 9px;
  padding: 9px 10px; border: 1px solid var(--mesh-line); border-radius: 9px;
  background: var(--mesh-bg); color: inherit; text-align: left; cursor: pointer;
  transition: border-color var(--mesh-dur-fast) ease, background var(--mesh-dur-fast) ease, box-shadow var(--mesh-dur-fast) ease;
}
.mesh-transfer-target:hover:not(:disabled) { background: var(--mesh-surface-2); }
.mesh-transfer-target.is-active {
  border-color: var(--mesh-accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--mesh-accent) 18%, transparent);
  background: var(--mesh-surface);
}
.mesh-transfer-target:disabled { opacity: .45; cursor: not-allowed; }
.mesh-transfer-target-main { font-size: 12px; font-weight: 600; }
.mesh-transfer-target-hint { margin-left: auto; color: var(--mesh-muted); font-size: 10px; }
.mesh-transfer-preview { margin-top: 12px; padding-top: 9px; border-top: 1px solid var(--mesh-line); }
.mesh-transfer-preview summary { cursor: pointer; color: var(--mesh-muted); font-size: 10.5px; }
.mesh-transfer-preview pre {
  margin: 8px 0 0; padding: 9px; max-height: 220px; overflow: auto;
  border-radius: 7px; background: var(--mesh-surface-2);
  font: 10px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: pre-wrap; word-break: break-word;
}
.mesh-transfer-log { display: flex; flex-direction: column; gap: 8px; }
.mesh-transfer-log-row {
  display: flex; align-items: flex-start; gap: 9px;
  padding: 9px; border: 1px solid var(--mesh-line); border-radius: 9px;
  background: var(--mesh-bg);
}
.mesh-transfer-log-main { flex: 1; min-width: 0; }
.mesh-transfer-log-top { display: flex; align-items: baseline; gap: 8px; }
.mesh-transfer-log-top b { font-size: 12px; font-weight: 600; }
.mesh-transfer-log-time { color: var(--mesh-muted); font-size: 9.5px; }
.mesh-transfer-log-anchor {
  margin-top: 2px; color: var(--mesh-muted);
  font: 9.5px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.mesh-transfer-log-intent { margin-top: 4px; font-size: 11.5px; line-height: 1.55; }
.mesh-transfer-log-error { margin-top: 3px; color: var(--mesh-err); font-size: 10.5px; }
.mesh-transfer-log-actions { display: flex; flex-direction: column; gap: 2px; flex: 0 0 auto; }

@media (max-width: 900px) {
  .mesh-topbar { height: 52px; padding: 0 12px; gap: 10px; }
  .mesh-wordsub { display: none; }
  .mesh-tabs { margin-left: 0; }
  .mesh-tab { padding: 6px 8px; font-size: 11.5px; }
  .mesh-count { display: none; }
  .mesh-health-sub { display: none; }
  .mesh-split { display: block; }
  .mesh-list-pane { width: 100%; height: 100%; border-right: 0; }
  .mesh-detail-pane { height: 100%; }
  .mesh-split[data-pane="list"] .mesh-detail-pane { display: none; }
  .mesh-split[data-pane="detail"] .mesh-list-pane { display: none; }
  .mesh-split[data-pane="detail"] .mesh-detail-pane { animation: mesh-push-in var(--mesh-dur-base) var(--mesh-ease-out) both; }
  .mesh-split[data-pane="list"] .mesh-list-pane { animation: mesh-push-back var(--mesh-dur-fast) var(--mesh-ease-out) both; }
  .mesh-back { display: inline-flex; }
  .mesh-detail { padding: 18px 18px 44px; animation: none; }
  .mesh-detail-head { flex-wrap: wrap; }
  .mesh-detail-actions { width: 100%; margin: 10px 0 0; }
  .mesh-h1 { font-size: 21px; }
  .mesh-settings { padding: 22px 18px 48px; }
  .mesh-home-inner { padding: 20px 18px 48px; }
  .mesh-home-head { flex-wrap: wrap; }
  .mesh-home-actions { width: 100%; margin-left: 0; }
  .mesh-home-grid { grid-template-columns: 1fr; }
  .mesh-card.is-full { grid-column: auto; min-height: 0; }
  .mesh-card.is-wide { grid-column: auto; }
  .mesh-card { min-height: 0; }
  .mesh-card-sub { white-space: normal; }
  .mesh-set-body { padding-left: 0; }
  .mesh-set-sub { white-space: normal; }
  .mesh-firstrun { flex-wrap: wrap; }
  .mesh-firstrun .mesh-input { flex: 1 1 180px; width: auto; }
  .mesh-sheet { width: 100%; height: auto; max-height: 90%; align-self: flex-end; border-left: 0; border-top: 1px solid var(--mesh-line); border-radius: 16px 16px 0 0; transform: translateY(28px); }
  .mesh-sheet-layer.is-open .mesh-sheet { transform: none; animation: none; }
  .mesh-sheet-layer { align-items: flex-end; }
  .mesh-transfer-sheet, .mesh-transfer-log-sheet { width: 100%; }
  .mesh-transfer-log-actions { flex-direction: row; flex-wrap: wrap; }
  .mesh-toasts { right: 12px; bottom: 12px; }
  .mesh-banner { padding: 7px 12px; }
  .mesh-notice { margin: 8px 10px 0; }
}
@media (max-width: 640px) {
  .mesh-topbar {
    height: auto;
    flex-wrap: wrap;
    padding: 8px 12px;
    gap: 8px;
  }
  .mesh-brand { order: 1; }
  .mesh-panel-back { order: 0; height: 28px; padding: 0 8px 0 6px; font-size: 11.5px; }
  .mesh-topright { order: 2; }
  .mesh-tabs { order: 3; flex: 0 0 100%; width: 100%; }
  .mesh-tab { flex: 1 1 0; justify-content: center; padding: 7px 6px; }
  .mesh-health { font-size: 11px; }
  .mesh-editor-layer { padding: 0; align-items: flex-end; }
  .mesh-editor { width: 100%; max-height: 92vh; border-radius: 16px 16px 0 0; }
}

@media (max-width: 720px) {
  /* 窄屏上「发给」和「内容」上下排，否则两个输入框都挤得没法用。 */
  .mesh-dispatch-form { grid-template-columns: 1fr; }
  .mesh-dispatch-actions { margin-left: 0; width: 100%; justify-content: flex-end; }
}

/* ── 手机端：安全区 / 触控 / 键盘 ──
   只作用于窄屏或粗指针；桌面鼠标端不受影响。 */
@media (max-width: 767px) {
  .mesh-root {
    max-height: 100dvh;
    --mesh-safe-top: env(safe-area-inset-top, 0px);
    --mesh-safe-bottom: env(safe-area-inset-bottom, 0px);
    --mesh-safe-left: env(safe-area-inset-left, 0px);
    --mesh-safe-right: env(safe-area-inset-right, 0px);
  }
  .mesh-topbar {
    padding-top: calc(8px + var(--mesh-safe-top));
    padding-left: calc(12px + var(--mesh-safe-left));
    padding-right: calc(12px + var(--mesh-safe-right));
  }
  .mesh-detail,
  .mesh-home-inner,
  .mesh-settings {
    padding-left: calc(18px + var(--mesh-safe-left));
    padding-right: calc(18px + var(--mesh-safe-right));
    padding-bottom: calc(48px + var(--mesh-safe-bottom));
  }
  .mesh-banner,
  .mesh-notice { margin-left: calc(10px + var(--mesh-safe-left)); margin-right: calc(10px + var(--mesh-safe-right)); }
  .mesh-sheet {
    max-height: calc(100dvh - var(--mesh-safe-top) - 8px);
    padding-bottom: 0;
  }
  .mesh-sheet-head { padding-top: calc(20px + var(--mesh-safe-top)); }
  .mesh-sheet-body { padding-bottom: calc(18px + var(--mesh-safe-bottom)); }
  .mesh-sheet-foot { padding-bottom: calc(18px + var(--mesh-safe-bottom)); }
  .mesh-toasts { bottom: calc(12px + var(--mesh-safe-bottom)); }
  .mesh-list-pane,
  .mesh-detail-pane,
  .mesh-settings-scroll,
  .mesh-sheet-body { overscroll-behavior: contain; }
  .mesh-tabs {
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    -webkit-overflow-scrolling: touch;
  }
  .mesh-tabs::-webkit-scrollbar { display: none; }
  .mesh-tab { flex: 0 0 auto; min-width: 58px; }
}

@media (pointer: coarse) {
  .mesh-tab,
  .mesh-btn,
  .mesh-icon-btn,
  .mesh-back,
  .mesh-text-btn,
  .mesh-fold-head,
  .mesh-row,
  .mesh-task-row {
    touch-action: manipulation;
  }
  .mesh-panel-back { touch-action: manipulation; }
  .mesh-tab { min-height: 44px; }
  .mesh-btn,
  .mesh-btn--sm,
  .mesh-icon-btn,
  .mesh-icon-btn.mesh-btn--sm { min-height: 44px; }
  .mesh-icon-btn,
  .mesh-icon-btn.mesh-btn--sm { width: 44px; }
  .mesh-row,
  .mesh-task-row { min-height: 56px; }
  .mesh-back { min-height: 44px; }
  .mesh-input,
  .mesh-textarea { font-size: 16px; line-height: 1.5; }
  .mesh-textarea { resize: none; }
  .mesh-sheet { width: 100%; }
}

@media (prefers-reduced-motion: reduce) {
  .mesh-root *, .mesh-root *::before, .mesh-root *::after {
    animation-duration: 120ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 120ms !important;
  }
  .mesh-row, .mesh-task-row, .mesh-detail, .mesh-view, .mesh-sheet,
  .mesh-sheet-head, .mesh-sheet-body, .mesh-sheet-foot, .mesh-toast,
  .mesh-banner, .mesh-note, .mesh-notice, .mesh-empty, .mesh-value,
  .mesh-collapse-inner > *, .mesh-empty-icon::after, .mesh-detail-avatar::after {
    transform: none !important;
  }
  .mesh-progress-bar, .mesh-dot.is-ok::after, .mesh-empty-icon::after,
  .mesh-detail-avatar::after, .mesh-row.is-active::before,
  .mesh-task-row.is-active::before { animation: none !important; }
  .mesh-collapse { transition: none !important; }
  .mesh-toast-progress { animation: none !important; opacity: 0 !important; }
}

/* ── 对话右侧 · Mesh 会话页签 ── */
.mesh-rt { padding: 12px; gap: 10px; overflow-y: auto; }
.mesh-rt-head { display: flex; align-items: center; gap: 8px; }
.mesh-rt-head strong { font-size: 13px; }
.mesh-rt-muted { color: var(--mesh-muted); font-size: 11px; }
.mesh-rt-err { color: var(--mesh-err); font-size: 11.5px; }
.mesh-rt-sec { border: 1px solid var(--mesh-line); border-radius: 10px; padding: 10px; display: flex; flex-direction: column; gap: 6px; background: var(--mesh-surface); }
.mesh-rt-sec-h { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; }
.mesh-rt-count { color: var(--mesh-muted); font-weight: 400; font-size: 11px; }
.mesh-rt-row { display: flex; align-items: flex-start; gap: 6px; font-size: 12px; padding-top: 6px; border-top: 1px dashed var(--mesh-line); }
.mesh-rt-sec-h + .mesh-rt-row { border-top: 0; padding-top: 0; }
.mesh-rt-dir { color: var(--mesh-muted); flex: 0 0 auto; width: 12px; text-align: center; }
.mesh-rt-main { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: 2px; }
.mesh-rt-text { overflow-wrap: anywhere; }
.mesh-rt-meta { color: var(--mesh-muted); font-size: 10.5px; }
.mesh-rt-empty { color: var(--mesh-muted); font-size: 11.5px; }
.mesh-rt-form { display: flex; flex-direction: column; gap: 6px; }
.mesh-rt-select { width: 100%; }
.mesh-rt .mesh-textarea.mesh-rt-ta { min-height: 72px; resize: vertical; }
.mesh-rt-btns { display: flex; gap: 6px; justify-content: flex-end; }
.mesh-rt-note { font-size: 11px; }
.mesh-rt-note.is-ok { color: var(--mesh-ok); }
.mesh-rt-note.is-err { color: var(--mesh-err); }

/* ── 本会话任务流转图 ── */
.mesh-rt-flowwrap { display: flex; flex-direction: column; gap: 8px; }
.mesh-rt-flow { display: block; width: 100%; height: auto; overflow: visible; }
.mesh-rt-edgegroup { cursor: pointer; }
.mesh-flow-edge { fill: none; stroke: var(--mesh-line-2); stroke-width: 1.4; stroke-linecap: round; transition: stroke-width .15s ease; }
.mesh-flow-edge.is-ok { stroke: var(--mesh-ok); }
.mesh-flow-edge.is-accent { stroke: var(--mesh-accent); }
.mesh-flow-edge.is-warn { stroke: var(--mesh-warn); }
.mesh-flow-edge.is-err { stroke: var(--mesh-err); }
.mesh-flow-edge.is-selected { stroke-width: 2.8; }
.mesh-flow-edge-hit { fill: none; stroke: transparent; stroke-width: 16; }
.mesh-flow-arrow { fill: var(--mesh-line-2); }
.mesh-flow-arrow.is-ok { fill: var(--mesh-ok); }
.mesh-flow-arrow.is-accent { fill: var(--mesh-accent); }
.mesh-flow-arrow.is-warn { fill: var(--mesh-warn); }
.mesh-flow-arrow.is-err { fill: var(--mesh-err); }
.mesh-flow-node { fill: var(--mesh-surface-2); stroke: var(--mesh-line); }
.mesh-flow-node.is-self { fill: var(--mesh-surface); stroke: var(--mesh-line-2); }
.mesh-flow-ntext { fill: var(--mesh-fg); font-size: 11px; font-weight: 600; }
.mesh-flow-nsub { fill: var(--mesh-muted); font-size: 9.5px; }
.mesh-rt-flowlist { display: flex; flex-direction: column; gap: 2px; }
.mesh-flow-row { display: flex; align-items: center; gap: 6px; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; padding: 5px 6px; border-radius: 7px; cursor: pointer; width: 100%; }
.mesh-flow-row:hover { background: var(--mesh-surface-2); }
.mesh-flow-row.is-selected { background: var(--mesh-surface-2); }
.mesh-flow-row-dir { flex: 0 0 auto; width: 12px; text-align: center; font-size: 12px; }
.mesh-flow-row-dir.is-ok { color: var(--mesh-ok); }
.mesh-flow-row-dir.is-accent { color: var(--mesh-accent); }
.mesh-flow-row-dir.is-warn { color: var(--mesh-warn); }
.mesh-flow-row-dir.is-err { color: var(--mesh-err); }
.mesh-flow-row-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mesh-flow-row-meta { flex: 0 0 auto; color: var(--mesh-muted); font-size: 10px; white-space: nowrap; }
.mesh-rt-flowdetail { border-top: 1px solid var(--mesh-line); margin-top: 2px; padding-top: 8px; display: flex; flex-direction: column; gap: 6px; }
.mesh-rt-flowdetail-top { display: flex; align-items: center; gap: 6px; }
.mesh-flow-badge { font-size: 10px; line-height: 1.5; border-radius: 999px; padding: 0 6px; border: 1px solid currentColor; white-space: nowrap; }
.mesh-flow-badge.is-ok { color: var(--mesh-ok); }
.mesh-flow-badge.is-accent { color: var(--mesh-accent); }
.mesh-flow-badge.is-warn { color: var(--mesh-warn); }
.mesh-flow-badge.is-err { color: var(--mesh-err); }
.mesh-rt-flowdetail-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; color: var(--mesh-muted); }
.mesh-rt-flowdetail-time { font-size: 10px; color: var(--mesh-muted); white-space: nowrap; }
.mesh-rt-flowdetail-text { font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 120px; overflow-y: auto; }
.mesh-rt-flowdetail-meta { font-size: 10.5px; color: var(--mesh-muted); overflow-wrap: anywhere; }
.mesh-rt-stepper { display: flex; align-items: center; gap: 3px; flex-wrap: nowrap; overflow: hidden; }
.mesh-rt-stage { display: inline-flex; align-items: center; gap: 4px; font-size: 10.5px; color: var(--mesh-muted); white-space: nowrap; }
.mesh-rt-stage.is-done { color: var(--mesh-fg); }
.mesh-rt-stage.is-warn { color: var(--mesh-warn); }
.mesh-rt-stage.is-fail { color: var(--mesh-err); }
.mesh-rt-stage-dot { width: 7px; height: 7px; border-radius: 50%; border: 1px solid var(--mesh-line-2); display: inline-block; flex: 0 0 auto; }
.mesh-rt-stage.is-done .mesh-rt-stage-dot { background: var(--mesh-ok); border-color: var(--mesh-ok); }
.mesh-rt-stage.is-warn .mesh-rt-stage-dot { background: var(--mesh-warn); border-color: var(--mesh-warn); }
.mesh-rt-stage.is-fail .mesh-rt-stage-dot { background: var(--mesh-err); border-color: var(--mesh-err); }
.mesh-rt-stage-label { font-style: normal; }
.mesh-rt-stage-line { flex: 1 1 6px; min-width: 4px; height: 1px; background: var(--mesh-line-2); }
.mesh-rt-stage-line.is-done { background: var(--mesh-ok); }
`;

    function installStyle() {
      if (typeof document === "undefined" || !document.head) return;
      const existing = document.getElementById("dsh-mesh-ui");
      if (existing) {
        if (existing.textContent !== CSS) existing.textContent = CSS;
        return;
      }
      const el = document.createElement("style");
      el.id = "dsh-mesh-ui";
      el.textContent = CSS;
      document.head.appendChild(el);
    }

    installStyle();

    // ─────────────────────── 数据 ───────────────────────

    function useMeshState(intervalMs) {
      const [state, setState] = react.useState(null);
      const [error, setError] = react.useState(null);
      const [lastOk, setLastOk] = react.useState(0);
      const [loading, setLoading] = react.useState(true);
      const [refreshing, setRefreshing] = react.useState(false);
      const alive = react.useRef(true);

      const load = react.useCallback(async (silent) => {
        if (!silent) setLoading(true);
        try {
          const r = await fetch(`${API}/state`, {
            headers: { accept: "application/json" },
            cache: "no-store",
          });
          const j = await r.json();
          if (!alive.current) return;
          if (j && j.ok === false) {
            setError(String(j.error || "主机返回错误"));
          } else {
            setState(j);
            setError(null);
            setLastOk(Date.now());
          }
        } catch (e) {
          if (alive.current) setError(String((e && e.message) || e));
        } finally {
          if (alive.current) setLoading(false);
        }
      }, []);

      react.useEffect(() => {
        alive.current = true;
        load(false);
        const tick = () => {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          load(true);
        };
        const t = setInterval(tick, intervalMs || 3000);
        return () => {
          alive.current = false;
          clearInterval(t);
        };
      }, [load, intervalMs]);

      const reload = react.useCallback(async () => {
        setRefreshing(true);
        try {
          await load(true);
        } finally {
          if (alive.current) setRefreshing(false);
        }
      }, [load]);

      return { state, error, lastOk, loading, refreshing, reload };
    }

    function useNow(ms) {
      const [now, setNow] = react.useState(Date.now());
      react.useEffect(() => {
        const t = setInterval(() => setNow(Date.now()), ms || 5000);
        return () => clearInterval(t);
      }, [ms]);
      return now;
    }

    // ─────────────────────── 聊天窗口 @ 设备 ───────────────────────
    //
    // composer 里打 @ 时，菜单把**在线的 mesh 机器**列出来。选中只插入
    // `@机器名 ` 这段文本；真正的派发在宿主侧：agent/pre-step 认出消息开头的
    // @机器名，把正文直接发给那台机器（见 lib/at-mention.js）。
    //
    // 候选数据来自和面板同一个 /mesh/api/state，但带 2.5 秒缓存 —— 补全是按键
    // 触发的，不能让每个字符都打一次接口（那还会顺带读盘）。

    const AT_STATE_TTL_MS = 2500;
    const AT_SECTION = "Mesh Agent";
    let atPeersCache = { at: 0, rows: [] };

    /**
     * /mesh/api/state → @ 候选的行数据（纯函数，便于单测）。
     *
     * 本机 agent 以「local 行」参与：不要求 online（在线由 status 表达），只排除
     * DSH 宿主自己（kind=dsh）和离线的；映射后必须保留 local 标记，否则候选会把
     * 它当成一台"本机整机"（真踩过：filter 只认 online === true，本机行被丢掉）。
     */
    function atRowsFromState(j) {
      const peers = j && Array.isArray(j.peers) ? j.peers : [];
      const selfMachine = String((j && j.self && j.self.machine) || "").trim();
      const locals = (j && Array.isArray(j.localAgents) ? j.localAgents : [])
        .filter((a) => a && a.agentId && a.kind !== "dsh" && a.status !== "offline")
        .map((a) => ({
          machine: selfMachine,
          address: "本机",
          system: "本机",
          user: "",
          local: true,
          agents: [{ agentId: String(a.agentId), label: String(a.label || a.kind || ""), kind: String(a.kind || "") }],
        }));
      return [...locals, ...peers]
        .filter((p) => p && (p.online === true || p.local === true) && String(p.machine || "").trim())
        .map((p) => ({
          machine: String(p.machine).trim(),
          address: p.local === true ? "本机" : peerAddress(p),
          system: p.local === true ? "本机" : osInfoLabel(p),
          user: String(p.user || "").trim(),
          local: p.local === true,
          agents: (Array.isArray(p.agents) ? p.agents : [])
            .filter((a) => a && a.agentId)
            .map((a) => ({ agentId: String(a.agentId), label: String(a.label || a.kind || ""), kind: String(a.kind || "") })),
        }))
        .sort((a, b) => a.machine.localeCompare(b.machine));
    }

    /** 读一次在线设备列表（带短缓存）；失败沿用上一份缓存，不把错误抛给补全管线。 */
    async function loadOnlinePeers(signal) {
      if (atPeersCacheFresh()) return atPeersCache.rows;
      try {
        const r = await fetch(`${API}/state`, {
          headers: { accept: "application/json" },
          cache: "no-store",
          ...(signal ? { signal } : {}),
        });
        const j = await r.json();
        const rows = atRowsFromState(j);
        atPeersCache = { at: Date.now(), rows };
        return rows;
      } catch {
        // 网络/宿主不可用：沿用上一次的列表（可能为空）。候选失败必须静默，
        // 否则每敲一个字都弹一次错误。
        return atPeersCache.rows;
      }
    }

    function resetAtPeersCache() {
      atPeersCache = { at: 0, rows: [] };
    }

    /** 缓存是否还新鲜（空列表也要缓存：没有在线设备时别每敲一个字都打接口）。 */
    function atPeersCacheFresh() {
      return atPeersCache.at > 0 && Date.now() - atPeersCache.at < AT_STATE_TTL_MS;
    }

    /**
     * 一个 `@` 源：在线设备 → 插入 `@名字 `。
     *
     * `showGroupTitle: false` + 每行带 section：菜单里显示的是我们自己的分组名，
     * 而不是触发管线按 source 名（"mesh"）反查出来的原始 key。
     */
    /**
     * @ 候选的纯函数部分：机器一行；对端上报了 agent 的，再给每个 agent 一行
     * `machine/agentId`（选中后插入 `@machine/agentId `，派发时精确到 agent）。
     * 抽出来便于单测（宿主是否支持 @ 源与这里无关）。
     */
    function atCandidatesFromRows(rows, query) {
      const needle = String(query || "").trim().toLocaleLowerCase();
      const out = [];
      for (const row of Array.isArray(rows) ? rows : []) {
        const machine = String(row && row.machine || "").trim();
        if (!machine) continue;
        const agents = Array.isArray(row.agents) ? row.agents : [];
        const hit =
          needle === "" ||
          machine.toLocaleLowerCase().includes(needle) ||
          String(row.address || "").toLocaleLowerCase().includes(needle) ||
          agents.some((a) => `${a.agentId} ${a.label || ""}`.toLocaleLowerCase().includes(needle));
        if (!hit) continue;
        if (row.local !== true) {
          out.push({
            name: machine,
            description: [row.address, row.system, row.user ? `user=${row.user}` : ""].filter(Boolean).join(" · "),
            section: AT_SECTION,
            value: machine,
          });
        }
        for (const a of agents) {
          // 插入用**显示名**（agentType，如 CC_desktop）；显示名含空格/中文等
          // 不能进 mention 语法时退回 agentId。派发端按 label / agentId / stableId 都能认。
          const pick = /^[A-Za-z0-9._:-]+$/.test(String(a.label || "").trim()) ? String(a.label).trim() : a.agentId;
          out.push({
            name: row.local === true ? `本机/${pick}` : `${machine}/${pick}`,
            description: [a.label || a.kind || a.agentId, row.local === true ? "本机 · 免确认" : row.address]
              .filter(Boolean)
              .join(" · "),
            section: AT_SECTION,
            value: `${machine}/${pick}`,
          });
        }
      }
      return out;
    }

    function buildAtPeerSource() {
      return {
        trigger: "@",
        name: "mesh",
        showGroupTitle: false,
        async candidates(_session, { query, quoted, signal }) {
          // @"..." 是文件路径语法（见 @deepseek-ai/dsh-client-ui-reference），让给文件引用。
          if (quoted === true) return [];
          const rows = await loadOnlinePeers(signal);
          if (signal && signal.aborted) return [];
          return atCandidatesFromRows(rows, query);
        },
        onPick({ candidate }) {
          const machine = String((candidate && candidate.value) || "").trim();
          if (!machine) return undefined;
          return { text: `@${machine} ` };
        },
      };
    }

    /**
     * 注册 @ 源。宿主没有触发管线（老版本 DSH）时安静跳过 —— 不能因为多了
     * 一个可选增强，让整个 Mesh 面板起不来。
     */
    function registerAtPeerSource(ctx) {
      if (!ctx || typeof ctx.inject !== "function") return;
      try {
        ctx.inject(["inputTriggers"], (scoped) => {
          const inputTriggers =
            (scoped && (scoped.inputTriggers || (scoped.get && scoped.get("inputTriggers")))) || null;
          if (!inputTriggers || typeof inputTriggers.registerSource !== "function") return;
          scoped.effect(() => inputTriggers.registerSource(buildAtPeerSource()), "mesh: @ 在线设备");
        });
      } catch (err) {
        // 触发管线是可选的：注册失败只记一条日志，不能让 Mesh 面板跟着挂掉。
        console.warn("mesh client: 聊天窗口 @ 设备注册失败（面板不受影响）", err);
      }
    }

    function prefersReducedMotion() {
      try {
        return typeof window !== "undefined" && window.matchMedia
          ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
          : false;
      } catch {
        return false;
      }
    }

    /** Keep an element mounted long enough to play its exit transition. */
    function usePresence(open, ms) {
      const [mounted, setMounted] = react.useState(!!open);
      const [visible, setVisible] = react.useState(false);
      react.useEffect(() => {
        if (open) {
          setMounted(true);
          let raf2;
          const raf1 = requestAnimationFrame(() => {
            raf2 = requestAnimationFrame(() => setVisible(true));
          });
          return () => {
            cancelAnimationFrame(raf1);
            if (raf2) cancelAnimationFrame(raf2);
          };
        }
        setVisible(false);
        const timer = setTimeout(() => setMounted(false), ms || 240);
        return () => clearTimeout(timer);
      }, [open, ms]);
      return { mounted, visible };
    }

    function sanitizeCustomCards(raw) {
      if (!Array.isArray(raw)) return [];
      const types = new Set(CUSTOM_TYPES.map((t) => t.value));
      const out = [];
      for (const item of raw.slice(0, 8)) {
        if (!item || typeof item !== "object") continue;
        const id = typeof item.id === "string" && item.id.startsWith("custom-") ? item.id : "";
        if (!id || out.some((c) => c.id === id)) continue;
        const type = types.has(item.type) ? item.type : "note";
        const fallback = CUSTOM_TYPES.find((t) => t.value === type) || CUSTOM_TYPES[0];
        const icon = CUSTOM_ICONS.includes(item.icon) ? item.icon : fallback.icon;
        const title = String(item.title || "").trim().slice(0, 40) || fallback.label;
        let url = String(item.url || "").slice(0, 800);
        if (type === "link") {
          try {
            const parsed = new URL(url);
            if (!/^https?:$/.test(parsed.protocol)) url = "";
          } catch {
            url = "";
          }
        }
        out.push({
          id,
          custom: true,
          type,
          icon,
          title,
          text: String(item.text || "").slice(0, 1000),
          url,
          metric: HOME_METRICS.some((m) => m.value === item.metric) ? item.metric : "online",
          filter: ["all", "online", "in", "out"].includes(item.filter) ? item.filter : "all",
        });
      }
      return out;
    }

    function sanitizeSizes(raw, known) {
      const out = {};
      if (!raw || typeof raw !== "object") return out;
      for (const [id, value] of Object.entries(raw)) {
        if (!known.has(id) || !value || typeof value !== "object") continue;
        const h = Number(value.h);
        out[id] = {
          w: value.w === 2 ? 2 : 1,
          h: Number.isFinite(h) && h >= 140 && h <= 520 ? Math.round(h) : null,
        };
      }
      return out;
    }

    function readHomePrefs() {
      const fallback = {
        layout: DEFAULT_HOME.slice(),
        focus: false,
        sizes: {},
        customCards: [],
        density: "comfortable",
      };
      try {
        if (typeof localStorage === "undefined") return fallback;
        const raw = localStorage.getItem(HOME_PREF_KEY);
        if (!raw) return fallback;
        const parsed = JSON.parse(raw);
        const customCards = sanitizeCustomCards(parsed.customCards);
        const known = new Set([...HOME_IDS, ...customCards.map((c) => c.id)]);
        const layout = Array.isArray(parsed.layout)
          ? [...new Set(parsed.layout.filter((id) => known.has(id)))]
          : fallback.layout.slice();
        return {
          layout,
          focus: parsed.focus === true,
          sizes: sanitizeSizes(parsed.sizes, known),
          customCards,
          density: parsed.density === "compact" ? "compact" : "comfortable",
        };
      } catch {
        return fallback;
      }
    }

    function useHomePrefs() {
      const [prefs, setPrefs] = react.useState(readHomePrefs);
      react.useEffect(() => {
        try {
          if (typeof localStorage !== "undefined") localStorage.setItem(HOME_PREF_KEY, JSON.stringify(prefs));
        } catch {
          /* private mode or quota */
        }
      }, [prefs]);
      const setLayout = react.useCallback((next) => {
        setPrefs((p) => ({ ...p, layout: typeof next === "function" ? next(p.layout) : next }));
      }, []);
      const setFocus = react.useCallback((next) => {
        setPrefs((p) => ({ ...p, focus: !!next }));
      }, []);
      const setSize = react.useCallback((id, size) => {
        setPrefs((p) => {
          const sizes = { ...p.sizes };
          if (!size) {
            delete sizes[id];
          } else {
            const h = Number(size.h);
            sizes[id] = {
              w: size.w === 2 ? 2 : 1,
              h: Number.isFinite(h) && h >= 140 && h <= 520 ? Math.round(h) : null,
            };
          }
          return { ...p, sizes };
        });
      }, []);
      const setCustomCards = react.useCallback((next) => {
        setPrefs((p) => ({ ...p, customCards: typeof next === "function" ? next(p.customCards) : next }));
      }, []);
      const setDensity = react.useCallback((next) => {
        setPrefs((p) => ({ ...p, density: next === "compact" ? "compact" : "comfortable" }));
      }, []);
      const reset = react.useCallback(() => {
        setPrefs((p) => ({
          layout: DEFAULT_HOME.slice(),
          focus: false,
          sizes: {},
          density: "comfortable",
          customCards: p.customCards,
        }));
      }, []);
      return {
        layout: prefs.layout,
        focus: prefs.focus,
        sizes: prefs.sizes,
        customCards: prefs.customCards,
        density: prefs.density,
        setLayout,
        setFocus,
        setSize,
        setCustomCards,
        setDensity,
        reset,
      };
    }

    function useToasts() {
      const [items, setItems] = react.useState([]);
      const seq = react.useRef(0);
      const close = react.useCallback((id) => {
        setItems((xs) => xs.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
        setTimeout(() => setItems((xs) => xs.filter((t) => t.id !== id)), 180);
      }, []);
      const push = react.useCallback((kind, text, action) => {
        const id = ++seq.current;
        const duration = kind === "error" ? 7000 : 4500;
        setItems((xs) => [...xs.slice(-3), { id, kind: kind || "info", text, action, duration, shown: false }]);
        const show = () => setItems((xs) => xs.map((t) => (t.id === id ? { ...t, shown: true } : t)));
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => requestAnimationFrame(show));
        } else {
          show();
        }
        setTimeout(() => close(id), duration);
      }, [close]);
      return { items, push, close };
    }

    // ─────────────────────── 图标 ───────────────────────

    function iconChildren(name) {
      switch (name) {
        case "mesh":
          return [
            h("circle", { key: "a", cx: 12, cy: 5, r: 2.2 }),
            h("circle", { key: "b", cx: 5.5, cy: 18.5, r: 2.2 }),
            h("circle", { key: "c", cx: 18.5, cy: 18.5, r: 2.2 }),
            h("path", { key: "d", d: "M12 7.2 6.4 16.3M12 7.2l5.6 9.1M7.7 18.5h8.6" }),
          ];
        case "device":
          return [
            h("rect", { key: "a", x: 3, y: 4, width: 18, height: 12, rx: 2 }),
            h("path", { key: "b", d: "M8 20h8M12 16v4" }),
          ];
        case "home":
          return [
            h("path", { key: "a", d: "M3 10.5 12 3l9 7.5" }),
            h("path", { key: "b", d: "M5 9.5V21h14V9.5" }),
            h("path", { key: "c", d: "M10 21v-6h4v6" }),
          ];
        case "tailscale":
          return [
            [7, 7], [12, 7], [17, 7],
            [7, 12], [12, 12], [17, 12],
            [7, 17], [12, 17], [17, 17],
          ].map(([cx, cy], i) =>
            h("circle", { key: `d${i}`, cx, cy, r: 1.5, fill: "currentColor", stroke: "none" }),
          );
        case "focus":
          return [
            h("path", { key: "a", d: "M21 12.8A8.5 8.5 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" }),
          ];
        case "edit":
          return [
            h("path", { key: "a", d: "M4 6h16M4 12h16M4 18h16" }),
            h("circle", { key: "b", cx: 9, cy: 6, r: 2 }),
            h("circle", { key: "c", cx: 15, cy: 12, r: 2 }),
            h("circle", { key: "d", cx: 8, cy: 18, r: 2 }),
          ];
        case "arrowUp":
          return [
            h("path", { key: "a", d: "M12 19V5" }),
            h("path", { key: "b", d: "m6 11 6-6 6 6" }),
          ];
        case "arrowDown":
          return [
            h("path", { key: "a", d: "M12 5v14" }),
            h("path", { key: "b", d: "m6 13 6 6 6-6" }),
          ];
        case "hide":
          return [
            h("path", { key: "a", d: "M3 3l18 18" }),
            h("path", { key: "b", d: "M10.6 10.6a2 2 0 0 0 2.8 2.8" }),
            h("path", { key: "c", d: "M9.9 5.2A10.4 10.4 0 0 1 12 5c5.5 0 9 7 9 7a17 17 0 0 1-2.2 3.1" }),
            h("path", { key: "d", d: "M6.6 6.7A17.6 17.6 0 0 0 3 12s3.5 7 9 7a10 10 0 0 0 3.4-.6" }),
          ];
        case "plus":
          return [
            h("path", { key: "a", d: "M12 5v14" }),
            h("path", { key: "b", d: "M5 12h14" }),
          ];
        case "note":
          return [
            h("path", { key: "a", d: "M6 3h9l4 4v14H6z" }),
            h("path", { key: "b", d: "M14 3v5h5" }),
            h("path", { key: "c", d: "M9 13h6M9 17h5" }),
          ];
        case "link":
          return [
            h("path", { key: "a", d: "M10.5 13.5a4.5 4.5 0 0 0 6.4 0l2.2-2.2a4.5 4.5 0 0 0-6.4-6.4l-1.1 1.1" }),
            h("path", { key: "b", d: "M13.5 10.5a4.5 4.5 0 0 0-6.4 0l-2.2 2.2a4.5 4.5 0 0 0 6.4 6.4l1.1-1.1" }),
          ];
        case "activity":
          return [h("path", { key: "a", d: "M3 12h4l2.5-7 4 14 2.5-7h5" })];
        case "grip":
          return [9, 12, 15].flatMap((cy) =>
            [8, 16].map((cx) => h("circle", { key: `g${cx}-${cy}`, cx, cy, r: 1.35, fill: "currentColor", stroke: "none" })),
          );
        case "resize":
          return [
            h("path", { key: "a", d: "M15 21h6v-6" }),
            h("path", { key: "b", d: "M9 3H3v6" }),
            h("path", { key: "c", d: "M21 21 14 14M3 3l7 7" }),
          ];
        case "trash":
          return [
            h("path", { key: "a", d: "M4 7h16" }),
            h("path", { key: "b", d: "M9 7V4h6v3" }),
            h("path", { key: "c", d: "M7 7l1 14h8l1-14" }),
            h("path", { key: "d", d: "M10 11v6M14 11v6" }),
          ];
        case "tasks":
          return [
            h("path", { key: "a", d: "M8 6h12" }),
            h("path", { key: "b", d: "M4 6h.01" }),
            h("path", { key: "c", d: "M8 12h9" }),
            h("path", { key: "d", d: "M4 12h.01" }),
            h("path", { key: "e", d: "M8 18h12" }),
            h("path", { key: "f", d: "M4 18h.01" }),
          ];
        case "plug":
          return [
            h("path", { key: "a", d: "M10.5 13.5a4.5 4.5 0 0 0 6.4 0l2.2-2.2a4.5 4.5 0 0 0-6.4-6.4l-1.1 1.1" }),
            h("path", { key: "b", d: "M13.5 10.5a4.5 4.5 0 0 0-6.4 0l-2.2 2.2a4.5 4.5 0 0 0 6.4 6.4l1.1-1.1" }),
          ];
        case "scan":
          // 局域网探测：中心一个点、两侧扩散的弧线（像雷达/无线电波）。
          // 原来那个「四角 + 一条横线」的取景框在 13px 下几乎就是个二维码，
          // 真机上第一眼容易误读，所以换成这个。
          return [
            h("path", { key: "a", d: "M4.9 19.1C1 15.2 1 8.8 4.9 4.9" }),
            h("path", { key: "b", d: "M7.8 16.2C5.5 13.9 5.5 10.1 7.8 7.8" }),
            h("path", { key: "c", d: "M16.2 7.8c2.3 2.3 2.3 6.1 0 8.4" }),
            h("path", { key: "d", d: "M19.1 4.9C23 8.8 23 15.1 19.1 19" }),
            h("circle", { key: "e", cx: 12, cy: 12, r: 2 }),
          ];
        case "probe":
          // 单台设备的能力探测：准星。与网段级别的「局域网探测」区分开。
          return [
            h("circle", { key: "a", cx: 12, cy: 12, r: 7.5 }),
            h("path", { key: "b", d: "M12 2v3.2M12 18.8V22M2 12h3.2M18.8 12H22" }),
            h("circle", { key: "c", cx: 12, cy: 12, r: 2.2 }),
          ];
        case "refresh":
          return [
            h("path", { key: "a", d: "M20 11a8 8 0 1 0-2.4 5.7" }),
            h("path", { key: "b", d: "M20 5v6h-6" }),
          ];
        case "send":
          return [
            h("path", { key: "a", d: "M22 2 11 13" }),
            h("path", { key: "b", d: "M22 2 15 22l-4-9-9-4 20-7z" }),
          ];
        case "chevron":
          return [h("path", { key: "a", d: "M9 6l6 6-6 6" })];
        case "back":
          return [h("path", { key: "a", d: "M15 6l-6 6 6 6" })];
        case "close":
          return [
            h("path", { key: "a", d: "M6 6l12 12" }),
            h("path", { key: "b", d: "M18 6 6 18" }),
          ];
        case "copy":
          return [
            h("rect", { key: "a", x: 9, y: 9, width: 12, height: 12, rx: 2 }),
            h("path", { key: "b", d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" }),
          ];
        case "check":
          return [h("path", { key: "a", d: "M20 6 9 17l-5-5" })];
        case "alert":
          return [
            h("path", { key: "a", d: "M12 9v4" }),
            h("path", { key: "b", d: "M12 17h.01" }),
            h("path", { key: "c", d: "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" }),
          ];
        case "arrowIn":
          return [
            h("path", { key: "a", d: "M12 3v12" }),
            h("path", { key: "b", d: "m7 10 5 5 5-5" }),
            h("path", { key: "c", d: "M5 21h14" }),
          ];
        case "arrowOut":
          return [
            h("path", { key: "a", d: "M12 21V9" }),
            h("path", { key: "b", d: "m7 14 5-5 5 5" }),
            h("path", { key: "c", d: "M5 3h14" }),
          ];
        case "globe":
          return [
            h("circle", { key: "a", cx: 12, cy: 12, r: 9 }),
            h("path", { key: "b", d: "M3 12h18" }),
            h("path", { key: "c", d: "M12 3a15 15 0 0 1 0 18" }),
            h("path", { key: "d", d: "M12 3a15 15 0 0 0 0 18" }),
          ];
        case "wifi":
          return [
            h("path", { key: "a", d: "M5 12.5a10 10 0 0 1 14 0" }),
            h("path", { key: "b", d: "M8.5 16a5 5 0 0 1 7 0" }),
            h("path", { key: "c", d: "M12 19h.01" }),
          ];
        case "power":
          return [
            h("path", { key: "a", d: "M12 3v9" }),
            h("path", { key: "b", d: "M6.3 6.8a8 8 0 1 0 11.4 0" }),
          ];
        case "key":
          return [
            h("circle", { key: "a", cx: 8, cy: 15, r: 4 }),
            h("path", { key: "b", d: "m10.8 12.2 9.2-9.2" }),
            h("path", { key: "c", d: "m16 7 3 3" }),
          ];
        case "terminal":
          return [
            h("rect", { key: "a", x: 3, y: 4, width: 18, height: 16, rx: 2 }),
            h("path", { key: "b", d: "m7 9 3 3-3 3" }),
            h("path", { key: "c", d: "M13 15h4" }),
          ];
        case "clock":
          return [
            h("circle", { key: "a", cx: 12, cy: 12, r: 9 }),
            h("path", { key: "b", d: "M12 7v5l3 2" }),
          ];
        case "chip":
          return [
            h("rect", { key: "a", x: 6, y: 6, width: 12, height: 12, rx: 2 }),
            h("path", { key: "b", d: "M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" }),
          ];
        case "spark":
          return [
            h("path", { key: "a", d: "M12 3v4M12 17v4M3 12h4M17 12h4" }),
            h("path", { key: "b", d: "m5.6 5.6 2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8" }),
          ];
        default:
          return [h("circle", { key: "a", cx: 12, cy: 12, r: 8 })];
      }
    }

    const DSHPATH =
      "M48.8354 10.0479C48.3232 9.79199 48.1025 10.2798 47.8032 10.5278C47.7007 10.6079 47.6143 10.7119 47.5273 10.8076C46.7793 11.624 45.9048 12.1597 44.7622 12.0957C43.0923 12 41.666 12.5356 40.4058 13.8398C40.1377 12.2319 39.2476 11.272 37.8926 10.6558C37.1836 10.3359 36.4668 10.0156 35.9702 9.31982C35.6235 8.82373 35.5293 8.27197 35.356 7.72754C35.2456 7.3999 35.1353 7.06396 34.7651 7.00781C34.3633 6.94385 34.2056 7.2876 34.0479 7.57568C33.418 8.75195 33.1733 10.0479 33.1973 11.3599C33.2524 14.312 34.4736 16.6641 36.8999 18.3359C37.1758 18.5278 37.2466 18.7197 37.1597 19C36.9946 19.5757 36.7974 20.1357 36.624 20.7119C36.5137 21.0801 36.3486 21.1597 35.9624 21C34.6309 20.4321 33.481 19.5918 32.4644 18.5757C30.7393 16.8721 29.1792 14.9917 27.2334 13.52C26.7764 13.1758 26.3193 12.856 25.8467 12.5518C23.8618 10.584 26.1069 8.96777 26.627 8.77588C27.1704 8.57568 26.8159 7.8877 25.0591 7.896C23.3022 7.90381 21.6953 8.50391 19.647 9.30371C19.3477 9.42383 19.0322 9.51172 18.7095 9.58398C16.8501 9.22363 14.9199 9.14355 12.9033 9.37598C9.10596 9.80762 6.07275 11.6396 3.84326 14.7681C1.16455 18.5278 0.53418 22.7998 1.30664 27.2559C2.11768 31.9521 4.46582 35.8398 8.07373 38.8799C11.8159 42.0322 16.1255 43.5762 21.041 43.2803C24.0269 43.104 27.3516 42.6963 31.1016 39.4561C32.0469 39.936 33.0396 40.1279 34.686 40.272C35.9546 40.3921 37.1758 40.208 38.1211 40.0078C39.6021 39.688 39.4995 38.2881 38.9639 38.0322C34.623 35.9678 35.5762 36.8081 34.71 36.1279C36.9155 33.4639 40.2402 30.6958 41.54 21.728C41.6426 21.0161 41.5557 20.5679 41.54 19.9917C41.5322 19.6396 41.6108 19.5039 42.0049 19.4639C43.0923 19.3359 44.1479 19.0317 45.1167 18.4878C47.9292 16.9199 49.064 14.3438 49.3315 11.2559C49.3711 10.7837 49.3237 10.2959 48.8354 10.0479ZM24.3262 37.8398C20.1196 34.4639 18.0791 33.3521 17.2358 33.3999C16.4482 33.4482 16.5898 34.3682 16.7632 34.9678C16.9443 35.5601 17.1812 35.9683 17.5117 36.4878C17.7402 36.832 17.8979 37.3442 17.2832 37.728C15.9282 38.584 13.5728 37.4399 13.4624 37.3838C10.7207 35.7358 8.42822 33.5601 6.81348 30.584C5.25342 27.7197 4.34766 24.6479 4.19775 21.3677C4.1582 20.5757 4.38672 20.2959 5.15869 20.1519C6.17529 19.96 7.22314 19.9199 8.23926 20.0718C12.5327 20.7119 16.1885 22.6719 19.2529 25.7759C21.002 27.5439 22.3252 29.6558 23.6885 31.7202C25.1377 33.9121 26.6978 36 28.6831 37.7119C29.3843 38.312 29.9434 38.7681 30.479 39.104C28.8643 39.2881 26.1699 39.3281 24.3262 37.8398ZM26.3433 24.6001C26.3433 24.248 26.6191 23.9678 26.9658 23.9678C27.0444 23.9678 27.1152 23.9839 27.1782 24.0078C27.2651 24.04 27.3438 24.0879 27.4067 24.1602C27.5171 24.272 27.5801 24.4321 27.5801 24.6001C27.5801 24.9521 27.3042 25.2319 26.9575 25.2319C26.6108 25.2319 26.3433 24.9521 26.3433 24.6001ZM32.6064 27.8799C32.2046 28.0479 31.8027 28.1919 31.4165 28.208C30.8179 28.2397 30.1641 27.9922 29.8096 27.688C29.2583 27.2158 28.8643 26.9521 28.6987 26.1279C28.6279 25.7759 28.6675 25.2319 28.7305 24.9199C28.8721 24.248 28.7144 23.8159 28.2495 23.4238C27.8716 23.104 27.3911 23.0161 26.8633 23.0161C26.666 23.0161 26.4849 22.9277 26.3511 22.856C26.1304 22.7441 25.9492 22.4639 26.1226 22.1201C26.1777 22.0078 26.4458 21.7358 26.5088 21.688C27.2256 21.272 28.0527 21.4077 28.8169 21.7197C29.5259 22.0161 30.0615 22.5601 30.834 23.3281C31.6216 24.2559 31.7632 24.5117 32.2124 25.208C32.5669 25.752 32.8901 26.312 33.1104 26.9521C33.2446 27.3521 33.0713 27.6802 32.6064 27.8799Z";

    /** DSH 官方图标（来自 dist/favicon.svg 的单条 path），颜色跟随 currentColor。 */
    function DshMark({ size }) {
      return h(
        "svg",
        {
          width: size || 16,
          height: size || 16,
          viewBox: "0 0 50 50",
          fill: "none",
          "aria-hidden": "true",
          focusable: "false",
        },
        h("path", { d: DSHPATH, fill: "currentColor" }),
      );
    }

    function Icon({ name, size, stroke, className }) {
      return h(
        "svg",
        {
          className,
          width: size || 14,
          height: size || 14,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: stroke || 1.7,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
          focusable: "false",
        },
        iconChildren(name),
      );
    }

    // ─────────────────────── 基础组件 ───────────────────────

    function Button({ variant, size, icon, loading, disabled, children, onClick, title }) {
      return h(
        "button",
        {
          type: "button",
          className: cls("mesh-btn", `mesh-btn--${variant || "secondary"}`, size === "sm" && "mesh-btn--sm"),
          disabled: disabled || loading,
          onClick,
          title,
          "aria-busy": loading || undefined,
        },
        loading ? h("span", { className: "mesh-spinner" }) : icon ? h(Icon, { name: icon, size: 14 }) : null,
        children ? h("span", null, children) : null,
      );
    }

    function IconButton({ icon, iconNode, label, onClick, disabled, loading, active, badge, danger }) {
      return h(
        "button",
        {
          type: "button",
          className: cls("mesh-btn", "mesh-btn--ghost", "mesh-btn--icon", active && "is-active", danger && "is-danger"),
          onClick,
          disabled: disabled || loading,
          title: label,
          "aria-label": label,
          "aria-pressed": active === undefined ? undefined : !!active,
        },
        loading ? h("span", { className: "mesh-spinner" }) : iconNode || h(Icon, { name: icon, size: 15 }),
        badge ? h("span", { className: "mesh-icon-badge" }, badge > 9 ? "9+" : String(badge)) : null,
      );
    }

    function Dot({ kind }) {
      return h("span", { className: cls("mesh-dot", `is-${kind || "idle"}`) });
    }

    function Status({ kind, children }) {
      return h("span", { className: "mesh-status" }, h(Dot, { kind }), h("span", null, children));
    }

    function Badge({ kind, children, title }) {
      return h("span", { className: cls("mesh-badge", `is-${kind || "muted"}`), title }, children);
    }

    function Segmented({ value, onChange, items, label }) {
      return h(
        "div",
        { className: "mesh-seg", role: "group", "aria-label": label },
        (items || []).map((it) =>
          h(
            "button",
            {
              key: it.value,
              type: "button",
              "aria-pressed": value === it.value,
              onClick: () => onChange(it.value),
            },
            it.label,
            it.count == null ? null : h("span", { className: "mesh-seg-count" }, it.count),
          ),
        ),
      );
    }

    function Switch({ checked, onChange, disabled, label }) {
      return h("button", {
        type: "button",
        role: "switch",
        "aria-checked": !!checked,
        "aria-label": label,
        className: "mesh-switch",
        disabled,
        onClick: () => onChange(!checked),
      });
    }

    function Collapse({ open, children, className }) {
      return h(
        "div",
        {
          className: cls("mesh-collapse", open && "is-open", className),
          "aria-hidden": !open,
          inert: open ? undefined : "true",
        },
        h("div", { className: "mesh-collapse-inner" }, h("div", { className: "mesh-collapse-content" }, children)),
      );
    }

    function Fold({ title, children, defaultOpen, right, className }) {
      const [open, setOpen] = react.useState(!!defaultOpen);
      return h(
        "div",
        { className: cls("mesh-fold", className) },
        h(
          "button",
          {
            type: "button",
            className: "mesh-fold-head",
            "aria-expanded": open,
            onClick: () => setOpen((v) => !v),
          },
          h("span", { className: "mesh-fold-title" }, title),
          right ? h("span", { className: "mesh-fold-status" }, right) : null,
          h("span", { className: cls("mesh-fold-chevron", open && "is-open") }, h(Icon, { name: "chevron", size: 13 })),
        ),
        h(Collapse, { open }, h("div", { className: "mesh-fold-body" }, children)),
      );
    }

    function ConfirmButton({ label, confirmLabel, onConfirm, disabled, variant }) {
      const [armed, setArmed] = react.useState(false);
      react.useEffect(() => {
        if (!armed) return;
        const t = setTimeout(() => setArmed(false), 4000);
        return () => clearTimeout(t);
      }, [armed]);
      return h(
        Button,
        {
          variant: armed ? "danger" : variant || "ghost",
          size: "sm",
          disabled,
          onClick: () => {
            if (armed) {
              setArmed(false);
              onConfirm();
            } else {
              setArmed(true);
            }
          },
        },
        armed ? confirmLabel || "再点一次确认" : label,
      );
    }

    function Field({ label, hint, children }) {
      return h(
        "div",
        { className: "mesh-field" },
        label ? h("div", { className: "mesh-field-label" }, label) : null,
        children,
        hint ? h("div", { className: "mesh-field-hint" }, hint) : null,
      );
    }

    function Toasts({ items, onClose }) {
      return h(
        "div",
        { className: "mesh-toasts", "aria-live": "polite", "aria-atomic": "false" },
        (items || []).map((t) =>
          h(
            "div",
            { key: t.id, className: cls("mesh-toast", `is-${t.kind}`, t.shown && "is-shown", t.leaving && "is-leaving"), role: "status" },
            h("span", { className: "mesh-toast-icon" }, h(Icon, { name: t.kind === "error" ? "alert" : t.kind === "success" ? "check" : "clock", size: 14 })),
            h("span", { className: "mesh-toast-text" }, t.text),
            t.action
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "mesh-toast-action",
                    onClick: () => {
                      onClose(t.id);
                      t.action.onClick();
                    },
                  },
                  t.action.label,
                )
              : null,
            h(
              "button",
              { type: "button", className: "mesh-toast-close", onClick: () => onClose(t.id), "aria-label": "关闭提示" },
              h(Icon, { name: "close", size: 13 }),
            ),
            h("span", {
              className: "mesh-toast-progress",
              style: { animationDuration: `${t.duration || 4500}ms` },
            }),
          ),
        ),
      );
    }

    function Banner({ kind, title, detail, action }) {
      return h(
        "div",
        { className: cls("mesh-banner", kind === "error" && "is-error", kind === "warn" && "is-warn"), role: kind === "error" ? "alert" : "status" },
        h(Icon, { name: kind === "error" ? "alert" : "clock", size: 14 }),
        h(
          "div",
          { className: "mesh-banner-main" },
          h("span", { className: "mesh-banner-title" }, title),
          detail ? h("span", { className: "mesh-banner-detail" }, detail) : null,
        ),
        action ? h(Button, { variant: "ghost", size: "sm", onClick: action.onClick }, action.label) : null,
      );
    }

    function EmptyState({ icon, title, children, action }) {
      return h(
        "div",
        { className: "mesh-empty" },
        h("div", { className: "mesh-empty-icon" }, h(Icon, { name: icon || "device", size: 21 })),
        h("h3", null, title),
        children ? h("p", null, children) : null,
        action || null,
      );
    }

    /**
     * 陌生设备第一次派活的确认条。
     *
     * 默认会拦（判定在 lib/approval.js）。这里只负责把「谁、要干什么」摆清楚，
     * 给两个按钮；点完立刻调接口 —— 任务要么当场开始跑，要么被拒。
     */
    function ApprovalBar({ items, busy, onDecide }) {
      const list = Array.isArray(items) ? items : [];
      const first = list[0];
      if (!first) return null;
      const name = first.fromMachine || String(first.from || "").split("/")[0] || "一台设备";
      const more = list.length > 1 ? `（还有 ${list.length - 1} 条待确认）` : "";
      const preview = String(first.task || "").replace(/\s+/g, " ").slice(0, 68);
      return h(
        "div",
        { className: "mesh-banner is-warn", role: "status", "data-mesh-approval": first.id },
        h(Icon, { name: "alert", size: 14 }),
        h(
          "div",
          { className: "mesh-banner-main" },
          h("span", { className: "mesh-banner-title" }, `「${name}」想派一个任务过来${more}`),
          h("span", { className: "mesh-banner-detail" }, `允许后这台设备以后不再问：${preview}`),
        ),
        h(Button, { variant: "primary", size: "sm", loading: busy, onClick: () => onDecide(first.id, "allow") }, "允许"),
        h(Button, { variant: "ghost", size: "sm", disabled: busy, onClick: () => onDecide(first.id, "deny") }, "拒绝"),
      );
    }

    /**
     * 「看演示」：没有第二台机器也能看见完整闭环。
     *
     * 这是唯一能让单机用户理解产品的东西。它**不连网络、不建会话、不花 token**，
     * 但结果里的数字是这台机器的真实数据（走 GET /mesh/api/demo），所以看起来
     * 不像编的。装好第二台之后，同一条链路会真的在那边跑。
     */
    function DemoOverlay({ open, onClose }) {
      const [phase, setPhase] = react.useState("loading");
      const [data, setData] = react.useState(null);
      const [error, setError] = react.useState("");
      const [run, setRun] = react.useState(0);
      const [copied, setCopied] = react.useState(false);

      react.useEffect(() => {
        if (!open) return undefined;
        let alive = true;
        const timers = [];
        setPhase("loading");
        setError("");
        setCopied(false);
        apiGet("/demo")
          .then((r) => {
            if (!alive) return;
            if (!r || !r.ok) {
              setError(apiErr(r));
              setPhase("error");
              return;
            }
            setData(r);
            setPhase("queued");
            timers.push(setTimeout(() => alive && setPhase("running"), 900));
            timers.push(setTimeout(() => alive && setPhase("done"), 3000));
          })
          .catch((e) => {
            if (!alive) return;
            setError(String((e && e.message) || e));
            setPhase("error");
          });
        return () => {
          alive = false;
          timers.forEach((t) => clearTimeout(t));
        };
      }, [open, run]);

      if (!open) return null;

      const stage = phase === "done" ? 2 : phase === "running" ? 1 : phase === "queued" ? 0 : -1;
      const stepClass = (i) => cls("mesh-demo-step", stage === i && "is-active", stage > i && "is-done");
      const dot = (i) => (stage === i ? h("span", { className: "mesh-demo-spin" }) : stage > i ? "✓" : "");
      const install = "dsh plugin add dsh-plugin-mesh";

      return h(
        "div",
        { className: "mesh-demo-layer", role: "dialog", "aria-modal": "true", "aria-label": "Mesh 演示", onClick: (e) => e.target === e.currentTarget && onClose() },
        h(
          "div",
          { className: "mesh-demo-card" },
          h(
            "div",
            { className: "mesh-demo-head" },
            h(Dot, { kind: "ok" }),
            h(
              "div",
              { style: { flex: 1, minWidth: 0 } },
              h("div", { className: "mesh-demo-eyebrow" }, "演示 · 不连接其他机器"),
              h("div", { className: "mesh-demo-title" }, "一次跨机派发长什么样"),
            ),
            h(IconButton, { icon: "close", label: "关闭演示", onClick: onClose }),
          ),
          h(
            "div",
            { className: "mesh-demo-body" },
            h(
              "div",
              { className: "mesh-demo-peer" },
              h(Dot, { kind: "ok" }),
              h("span", { className: "mesh-demo-peer-name" }, "演示机 · Studio"),
              h("span", { className: "mesh-demo-peer-meta" }, "在线 · 示例"),
            ),
            h("div", { className: "mesh-demo-task" }, "报一下你的系统和负载"),
            h(
              "div",
              { className: "mesh-demo-steps" },
              h("div", { className: stage >= 0 ? "mesh-demo-step is-done" : "mesh-demo-step" }, h("span", { className: "mesh-demo-step-dot" }, stage >= 0 ? "✓" : ""), "已送达对端"),
              h("div", { className: stepClass(1) }, h("span", { className: "mesh-demo-step-dot" }, dot(1)), stage === 1 ? "对端正在跑" : "对端执行完毕"),
              h("div", { className: stepClass(2) }, h("span", { className: "mesh-demo-step-dot" }, dot(2)), "结果回到这里"),
            ),
            phase === "error"
              ? h("div", { className: "mesh-demo-caption" }, `取不到本机数据：${error}（演示依赖插件主机在线）`)
              : null,
            phase === "done" && data
              ? h(
                  "div",
                  { className: "mesh-demo-result" },
                  h(
                    "div",
                    { className: "mesh-demo-result-head" },
                    h(Icon, { name: "check", size: 14 }),
                    h("span", { className: "mesh-demo-result-title" }, "任务完成 · 结果卡"),
                  ),
                  h(
                    "div",
                    { className: "mesh-demo-result-rows" },
                    h("div", { className: "mesh-demo-result-row" }, h("span", { className: "mesh-demo-result-k" }, "机器"), h("span", { className: "mesh-demo-result-v" }, `${data.hostname || data.machine} · ${osLabel(data.platform)} ${data.release}`)),
                    h("div", { className: "mesh-demo-result-row" }, h("span", { className: "mesh-demo-result-k" }, "CPU"), h("span", { className: "mesh-demo-result-v" }, `${data.cpuModel || "未知型号"} · ${data.cpuCores} 核`)),
                    h("div", { className: "mesh-demo-result-row" }, h("span", { className: "mesh-demo-result-k" }, "内存"), h("span", { className: "mesh-demo-result-v" }, `${data.memFreeGb} GB 可用 / ${data.memTotalGb} GB`)),
                    h("div", { className: "mesh-demo-result-row" }, h("span", { className: "mesh-demo-result-k" }, "负载"), h("span", { className: "mesh-demo-result-v" }, `${data.load1}（1 分钟）· 已运行 ${data.uptimeHours} 小时`)),
                    h("div", { className: "mesh-demo-result-row" }, h("span", { className: "mesh-demo-result-k" }, "运行时"), h("span", { className: "mesh-demo-result-v" }, (data.runtimes || []).map((r) => `${r.name} ${r.version}`).join(" · ") || "未探测到")),
                  ),
                )
              : null,
            phase === "done"
              ? h(
                  "div",
                  null,
                  h("p", { className: "mesh-demo-caption" }, "上面的数字来自这台机器本身 —— 演示只证明流程，不假装有第二台。装好第二台之后，同一句话会真的在那边跑，结果回到这里；合上笔记本也不影响。"),
                  h(
                    "div",
                    { className: "mesh-demo-code" },
                    h("code", null, install),
                    h(
                      Button,
                      {
                        variant: "ghost",
                        size: "sm",
                        icon: copied ? "check" : "copy",
                        onClick: async () => {
                          const ok = await copyText(install);
                          setCopied(ok);
                        },
                      },
                      copied ? "已复制" : "复制",
                    ),
                  ),
                )
              : h("p", { className: "mesh-demo-caption" }, "派发出去之后这里会变成「在跑」，跑完自动变成结果卡 —— 你不用盯着。"),
          ),
          h(
            "div",
            { className: "mesh-demo-foot" },
            h("span", { className: "mesh-demo-note" }, "演示不会唤醒 agent，也不花 token。"),
            h(Button, { variant: "ghost", size: "sm", icon: "refresh", onClick: () => setRun((n) => n + 1) }, "再看一遍"),
            h(Button, { variant: "primary", size: "sm", onClick: onClose }, "知道了"),
          ),
        ),
      );
    }

    function LoadingView() {
      return h("div", { className: "mesh-loading" }, h("span", { className: "mesh-spinner-lg" }), h("span", null, "正在读取 Mesh 状态…"));
    }

    function ErrorView({ error, onRetry, onCopy }) {
      return h(
        "div",
        { className: "mesh-error" },
        h(
          "div",
          { className: "mesh-error-card" },
          h(Icon, { name: "alert", size: 20 }),
          h("h2", null, "读不到 Mesh 状态"),
          h("p", null, "主机侧插件没有返回状态。确认 dsh-plugin-mesh 已经加载，然后重试。"),
          h("div", { className: "mesh-error-detail" }, String(error || "（没有错误信息）")),
          h(
            "div",
            { className: "mesh-actions-row" },
            h(Button, { variant: "primary", icon: "refresh", onClick: onRetry }, "重试"),
            h(Button, { variant: "ghost", icon: "copy", onClick: onCopy }, "复制错误"),
          ),
        ),
      );
    }

    // ─────────────────────── 能力 ───────────────────────

    function runtimeEntries(caps) {
      const raw = caps && caps.runtimes;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
      return Object.entries(raw);
    }

    function CapabilityChips({ caps, peer }) {
      const [all, setAll] = react.useState(false);
      const runtimes = runtimeEntries(caps);
      const shown = all ? runtimes : runtimes.slice(0, 6);
      const specs = [];
      if (caps && caps.cpuCores) specs.push(`${caps.cpuCores} 核`);
      if (caps && caps.memMb) specs.push(`${Math.round(caps.memMb / 1024)} GB 内存`);
      if (caps && caps.arch) specs.push(String(caps.arch));

      return h(
        "div",
        {
          className: "mesh-caps",
          "data-mesh-view": "devices",
          "data-mesh-peer": (peer && peer.machine) || "",
          "data-mesh-instance": (peer && (peer.instanceId || peer.id)) || "",
        },
        h(
          "div",
          { className: "mesh-chips" },
          shown.map(([name, ver]) =>
            h(
              "span",
              {
                key: `rt-${name}`,
                className: "mesh-chip",
                "data-mesh-cap": name,
                "data-mesh-peer": (peer && peer.machine) || "",
                "data-mesh-instance": (peer && (peer.instanceId || peer.id)) || "",
              },
              h("span", { className: "mesh-chip-label" }, name),
              h("span", { className: "mesh-chip-mono" }, String(ver)),
            ),
          ),
          caps && caps.gpu && caps.gpu.name
            ? h(
                "span",
                {
                  className: "mesh-chip",
                  title: caps.gpu.vramMb ? `${caps.gpu.vramMb} MB 显存` : undefined,
                  "data-mesh-cap": "gpu",
                  "data-mesh-peer": (peer && peer.machine) || "",
                  "data-mesh-instance": (peer && (peer.instanceId || peer.id)) || "",
                },
                h(Icon, { name: "chip", size: 12 }),
                String(caps.gpu.name),
              )
            : null,
          !runtimes.length ? h("span", { className: "mesh-chip is-muted" }, "未探到运行时") : null,
        ),
        // WSL 发行版里的运行时单独一行：Windows 上的 Python 和 WSL 里的 Python
        // 是两个环境，混进同一排 chip 会让人以为"装过了"，从而把任务派到没有它的地方。
        wslSummary(caps)
          ? h(
              "div",
              { className: "mesh-chips", style: { marginTop: 6 } },
              h("span", { className: "mesh-chip is-muted" }, `WSL · ${wslSummary(caps)}`),
            )
          : null,
        runtimes.length > 6
          ? h(
              "button",
              { type: "button", className: "mesh-text-btn", onClick: () => setAll((v) => !v) },
              all ? "收起" : `展开全部 ${runtimes.length} 项`,
            )
          : null,
        specs.length ? h("div", { className: "mesh-specs" }, specs.join("  ·  ")) : null,
      );
    }

    /**
     * 本机 agent 列表：同一节点下的 DSH / CC / Codex，彼此可见、可互发（免审批）。
     * 只在「本机」设备详情里显示。
     */
    /** 诚实区分「实时可唤醒」与「仅收件箱待命」（兼容旧版未上报 delivery/presence 的节点）。 */
    function agentStateView(a) {
      if (a && a.healthView && a.healthView.label) {
        return {
          dot: a.healthView.dot || "idle",
          label: a.healthView.label,
          title: a.healthView.reason || a.healthView.label,
        };
      }
      if (!a || a.status === "offline" || a.presence === "offline") {
        return { dot: "idle", label: "离线", title: "无心跳或已离线" };
      }
      if (a.status === "busy") {
        return { dot: "warn", label: "忙", title: "正在执行任务，新消息将排队" };
      }
      if (a.delivery === "push" || a.delivery === "hook") {
        return {
          dot: "ok",
          label: "实时",
          title: a.delivery === "push" ? "全双工长连接（push），可立即唤醒回复" : "hook 通道，可唤醒回复",
        };
      }
      if (a.delivery === "poll" || a.presence === "standby") {
        return {
          dot: "idle",
          label: "待命",
          title: "半双工收件箱（poll）：不能即时回复，需对方主动拉取或定时处理",
        };
      }
      return { dot: "ok", label: "空闲", title: "在线（旧版节点未上报实时通道）" };
    }

    const ROLE_PRESETS = ["前端", "后端", "审查", "调研", "运维", "文档", "测试", "设计"];

    function LocalAgentsSection({ agents, push, reload }) {
      const list = Array.isArray(agents) ? agents.filter((a) => a && a.agentId) : [];
      const [editingId, setEditingId] = react.useState("");
      const [labelDraft, setLabelDraft] = react.useState("");
      const [rolesDraft, setRolesDraft] = react.useState([]);
      const [noteDraft, setNoteDraft] = react.useState("");
      const [saving, setSaving] = react.useState(false);

      const startEdit = (a) => {
        setEditingId(a.agentId);
        setLabelDraft(a.label || a.defaultLabel || a.kind || "");
        setRolesDraft(Array.isArray(a.roles) ? [...a.roles] : []);
        setNoteDraft(a.note || "");
      };

      const toggleRole = (tag) => {
        setRolesDraft((cur) => (cur.includes(tag) ? cur.filter((t) => t !== tag) : cur.length >= 6 ? cur : [...cur, tag]));
      };

      const saveAlias = async (agentId, label, roles, note) => {
        setSaving(true);
        try {
          const r = await api("/agent-alias", { agentId, label, roles, note });
          if (!r || r.ok === false) {
            push?.("err", (r && r.error) || "保存 agent 名字失败");
            return;
          }
          setEditingId("");
          push?.("ok", label || note || (roles && roles.length) ? "已更新 agent 卡片" : "已恢复默认名称");
          await reload?.();
        } catch (err) {
          push?.("err", String((err && err.message) || err));
        } finally {
          setSaving(false);
        }
      };

      return h(
        "section",
        { className: "mesh-section" },
        h(
          "div",
          { className: "mesh-section-head" },
          h("span", { className: "mesh-section-title" }, "本机 agent"),
          h("span", { className: "mesh-section-note" }, "彼此可见 · 免确认互发 · 可改名"),
        ),
        list.length
          ? h(
              "div",
              { className: "mesh-agent-list" },
              list.map((a) => {
                const sv = agentStateView(a);
                const isEditing = editingId === a.agentId;
                const roles = Array.isArray(a.roles) ? a.roles : [];
                return h(
                  "div",
                  { key: a.agentId, className: "mesh-agent-item", "data-mesh-agent": a.agentId },
                  h(
                    "div",
                    { className: "mesh-agent-row" },
                    h(
                      "div",
                      { className: "mesh-agent-meta" },
                      h(
                        "div",
                        { className: "mesh-agent-head" },
                        h("span", { className: "mesh-agent-label" }, a.label || a.kind || a.agentId),
                        h("span", { className: "mesh-agent-id" }, a.agentId),
                      ),
                      roles.length
                        ? h("div", { className: "mesh-agent-roles" }, roles.map((t) => h("span", { key: t, className: "mesh-role-chip" }, t)))
                        : null,
                      a.note ? h("span", { className: "mesh-agent-note" }, a.note) : null,
                    ),
                    h(
                      "span",
                      { className: "mesh-agent-status", title: sv.title },
                      h(Dot, { kind: sv.dot }),
                      sv.label,
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "mesh-agent-editbtn",
                        onClick: () => (isEditing ? setEditingId("") : startEdit(a)),
                      },
                      isEditing ? "收起" : "改名",
                    ),
                  ),
                  isEditing
                    ? h(
                        "div",
                        { className: "mesh-agent-edit" },
                        h("input", {
                          value: labelDraft,
                          maxLength: 40,
                          placeholder: `显示名（默认：${a.defaultLabel || a.kind || a.agentId}）`,
                          onChange: (e) => setLabelDraft(e.target.value),
                        }),
                        h(
                          "div",
                          { className: "mesh-agent-roles" },
                          ROLE_PRESETS.map((tag) =>
                            h(
                              "button",
                              {
                                key: tag,
                                type: "button",
                                className: cls("mesh-role-btn", rolesDraft.includes(tag) && "is-on"),
                                onClick: () => toggleRole(tag),
                              },
                              tag,
                            ),
                          ),
                        ),
                        h("input", {
                          value: noteDraft,
                          maxLength: 120,
                          placeholder: "简短备注（可选，给 LLM 选人参考，如：擅长重构与单测）",
                          onChange: (e) => setNoteDraft(e.target.value),
                        }),
                        h(
                          "div",
                          { className: "mesh-agent-edit-actions" },
                          a.defaultLabel || a.note || roles.length
                            ? h(
                                Button,
                                {
                                  variant: "ghost",
                                  size: "sm",
                                  disabled: saving,
                                  onClick: () => saveAlias(a.agentId, "", [], ""),
                                },
                                "恢复默认",
                              )
                            : null,
                          h(Button, { variant: "ghost", size: "sm", disabled: saving, onClick: () => setEditingId("") }, "取消"),
                          h(
                            Button,
                            {
                              variant: "primary",
                              size: "sm",
                              disabled: saving,
                              onClick: () => saveAlias(a.agentId, labelDraft, rolesDraft, noteDraft),
                            },
                            saving ? "保存中…" : "保存",
                          ),
                        ),
                      )
                    : null,
                );
              }),
            )
          : h("p", { className: "mesh-p" }, "还没有其他 agent 注册到这个节点。CC / Codex 启动后会自动注册。"),
        h("p", { className: "mesh-p mesh-note" }, "自定义名字、短标签与备注供 LLM 自动选人参考，不改变 agentId 路由。"),
      );
    }

    function CapabilitySection({ peer, isSelf }) {
      const caps = peer && peer.capabilities;
      const stale = !!(peer && peer.capabilitiesStale);
      const incomplete = !!(caps && caps.runtimesIncomplete);

      return h(
        "section",
        { className: "mesh-section" },
        h(
          "div",
          { className: "mesh-section-head" },
          h("span", { className: "mesh-section-title" }, "能做什么"),
          h("span", { className: "mesh-section-note" }, caps ? (stale ? "数据可能已过期" : "对端上报") : "尚未上报"),
        ),
        caps
          ? h(CapabilityChips, { caps, peer })
          : h("p", { className: "mesh-p" }, isSelf ? "正在采集本机能力。" : "对端还没有上报能力名片。旧版本插件或刚启动时可能如此——这不代表它什么都跑不了。"),
        stale
          ? h(
              "div",
              { className: "mesh-note is-warn" },
              h(Icon, { name: "clock", size: 13 }),
              h("span", null, `能力名片采集于 ${caps && caps.capabilitiesAt ? ago(caps.capabilitiesAt, Date.now()) : "之前"}。如果对端中途装了新运行时，这里可能还没更新。`),
            )
          : null,
        incomplete
          ? h(
              "div",
              { className: "mesh-note is-warn" },
              h(Icon, { name: "alert", size: 13 }),
              h("span", null, "对端有探测项没探准（多半是当时机器忙、探测超时）。所以这里“没有某个运行时”不能当结论用。"),
            )
          : null,
        caps
          ? h(
              Fold,
              { title: "能力详情" },
              h(
                "dl",
                { className: "mesh-kv" },
                h("dt", null, "操作系统"),
                h("dd", null, caps.os || "未上报"),
                h("dt", null, "显卡"),
                h("dd", null, caps.gpu && caps.gpu.name ? `${caps.gpu.name}${caps.gpu.vramMb ? ` · ${caps.gpu.vramMb} MB` : ""}` : "未探到或没有独立显卡"),
                h("dt", null, "常用目录"),
                h("dd", null, Array.isArray(caps.workspaceHints) && caps.workspaceHints.length ? caps.workspaceHints.join("  ") : "未上报"),
                h("dt", null, "采集时间"),
                h("dd", null, caps.capabilitiesAt ? fmtDateTime(caps.capabilitiesAt) : "未知"),
              ),
            )
          : null,
      );
    }

    function ChannelSection({ peer, isSelf, now }) {
      const eps = peer && Array.isArray(peer.endpoints) ? peer.endpoints : [];
      const addresses = peer && Array.isArray(peer.addresses) ? peer.addresses : [];

      return h(
        "section",
        { className: "mesh-section" },
        h(
          "div",
          { className: "mesh-section-head" },
          h("span", { className: "mesh-section-title" }, isSelf ? "本机地址" : "连接"),
          h("span", { className: "mesh-section-note" }, isSelf ? `${addresses.length} 个网络地址` : "任意一条通即可派发"),
        ),
        isSelf
          ? h(
              "div",
              null,
              h(
                "div",
                { className: "mesh-channel" },
                h("span", { className: "mesh-channel-icon" }, h(Icon, { name: "wifi", size: 14 })),
                h(
                  "span",
                  { className: "mesh-channel-main" },
                  h("span", { className: "mesh-channel-title" }, "首选地址"),
                  h("span", { className: "mesh-channel-sub" }, shortAddress(peer.host, peer.port)),
                ),
              ),
              addresses.length
                ? h("div", { className: "mesh-specs", style: { marginTop: 8 } }, addresses.join("  ·  "))
                : null,
            )
          : eps.length === 0
            ? h("p", { className: "mesh-p" }, "对端还没有报告通道信息。等它下一次广播后会出现。")
            : eps.map((ep, i) => {
                const cooling = ep.downUntil && now < ep.downUntil;
                // 多 tailnet：通道 key 才是端点身份（lan / tsnet:<id>），
                // 只比 transport 会把"局域网在用"错标到每条 tailnet 上。
                const epKey = ep.channel || ep.transport || "";
                const active = !!(peer.online && (peer.channel || peer.transport) && epKey === (peer.channel || peer.transport));
                const state = active ? "在用" : cooling ? "冷却中" : ep.verified === false ? "未探测" : "备用";
                const kind = active ? "ok" : cooling ? "warn" : "idle";
                const channelTag =
                  ep.transport === "tsnet"
                    ? epKey.startsWith("tsnet:cand:")
                      ? "候选地址"
                      : epKey.startsWith("tsnet:")
                        ? epKey.slice("tsnet:".length)
                        : ""
                    : "";
                const label = ep.transport === "tsnet" ? (channelTag ? `互联网 · ${channelTag}` : "互联网") : "局域网";
                return h(
                  "div",
                  { key: `ep-${epKey}-${i}`, className: "mesh-channel" },
                  h("span", { className: "mesh-channel-icon" }, h(Icon, { name: ep.transport === "tsnet" ? "tailscale" : "wifi", size: 14 })),
                  h(
                    "span",
                    { className: "mesh-channel-main" },
                    h(
                      "span",
                      { className: "mesh-channel-title" },
                      label,
                      h(Badge, { kind }, state),
                    ),
                    h(
                      "span",
                      { className: "mesh-channel-sub" },
                      `${shortAddress(ep.host, ep.port)}${ep.rttMs ? `  ·  ${ep.rttMs}ms` : ""}  ·  成功 ${ep.okCount || 0} / 失败 ${ep.failCount || 0}`,
                    ),
                  ),
                );
              }),
      );
    }

    function IdentitySection({ peer, isSelf }) {
      const rows = [
        ["主机名", peer.hostname],
        ["系统用户", peer.user],
        ["DSH profile", peer.profile],
        ["MAC", peer.mac],
        ["设备 ID", peer.id],
        ["版本", peer.version],
      ].filter(([k, v]) => v && v !== "?" && !(isSelf && k === "设备 ID"));

      if (!rows.length) return null;

      return h(
        Fold,
        { title: "身份与诊断", className: "mesh-section" },
        h(
          "dl",
          { className: "mesh-kv" },
          rows.map(([k, v]) =>
            h(react.Fragment, { key: k },
              h("dt", null, k),
              h("dd", null, String(v)),
            ),
          ),
          isSelf ? h(react.Fragment, null, h("dt", null, "来源"), h("dd", null, "本机直接读取")) : null,
        ),
      );
    }

    // ─────────────────────── 设备 ───────────────────────

    function RecentTasks({ tasks, now, onOpenTask, onAll }) {
      if (!tasks || !tasks.length) return null;
      return h(
        "section",
        { className: "mesh-section" },
        h(
          "div",
          { className: "mesh-section-head" },
          h("span", { className: "mesh-section-title" }, "最近任务"),
          h("button", { type: "button", className: "mesh-text-btn", style: { marginLeft: "auto" }, onClick: onAll }, "查看全部"),
        ),
        tasks.map((t) => {
          const meta = taskMeta(t);
          return h(
            "button",
            { key: t.key, type: "button", className: "mesh-recent", onClick: () => onOpenTask(t.key) },
            h("span", { className: "mesh-recent-icon" }, h(Icon, { name: t.dir === "out" ? "arrowOut" : "arrowIn", size: 12 })),
            h(
              "span",
              { className: "mesh-recent-main" },
              h(
                "span",
                { className: "mesh-recent-top" },
                h("span", { className: cls("mesh-task-status", `is-${meta.kind}`) }, meta.label),
                h("span", { className: "mesh-recent-time" }, ago(t.at, now)),
              ),
              h("span", { className: "mesh-recent-preview" }, t.text.replace(/\s+/g, " ").trim().slice(0, 80) || "（空任务）"),
            ),
          );
        }),
      );
    }

    /**
     * 「从列表删除这台设备」——两步确认，和面板里其它破坏性操作同一个形状。
     *
     * 语义只到"删掉本机这份记录"：宿主侧 `/mesh/api/forget` 走的是
     * `discovery.forget()`，不写任何黑名单。所以对方只要还在广播，几秒后
     * 会自己回来 —— 按钮的提示文案必须把这一点说出来，否则用户会以为
     * 删了以后它不该再出现（那是"拉黑"，是另一个功能）。
     *
     * 三种形态同一套确认逻辑：
     *   icon  —— 设备页列表行尾的小图标（IconButton）
     *   text  —— 设备详情里的文字按钮
     *   mini  —— 主页「设备」卡片里那一行的小按钮（mini act）
     */
    function ForgetPeerButton({ peer, onForget, busy, compact, variant }) {
      const shape = variant || (compact ? "icon" : "text");
      const name = (peer && peer.machine) || "这台设备";
      // 点一下只是"发起删除"：真正的删除在 ConfirmForgetDialog 里点「删除」才发生。
      // 早先是"再点一次同一个按钮"，用户反馈看不出第二次点位在哪（尤其在设备行
      // 尾部的小图标上），所以改成弹确认框。
      const fire = (event) => {
        if (event && event.stopPropagation) event.stopPropagation();
        if (busy || !onForget) return;
        onForget(peer);
      };
      const label = `从列表删除 ${name}（只删本机这份记录）`;
      if (shape === "icon") {
        return h(IconButton, { icon: "trash", loading: busy, disabled: busy, label, onClick: fire });
      }
      if (shape === "mini") {
        return h(
          "button",
          {
            type: "button",
            className: cls("mesh-mini-act", "mesh-mini-forget"),
            title: label,
            "aria-label": label,
            disabled: busy,
            onClick: fire,
          },
          busy ? h("span", { className: "mesh-spinner" }) : h(Icon, { name: "trash", size: 13 }),
        );
      }
      return h(
        Button,
        {
          variant: "ghost",
          size: "sm",
          icon: "trash",
          loading: busy,
          disabled: busy,
          title: `只删本机这份记录；${name} 若还在广播会重新出现`,
          onClick: fire,
        },
        "从列表删除",
      );
    }

    /**
     * 删除设备的确认框。
     *
     * 为什么是弹层而不是"再点一次"：那种做法只在按钮本身上变红/变文字，用户
     * （真机反馈）根本没注意到"还要再点一次"，于是以为按钮没反应。弹层把
     * 设备名、这条操作到底改了什么、"删完它会不会回来"一次说清，且「删除」
     * 是独立的一颗红按钮。
     *
     * Esc / 点遮罩 = 取消；删除进行中两颗按钮都禁用，避免连点。
     */
    function ConfirmForgetDialog({ peer, busy, onCancel, onConfirm }) {
      react.useEffect(() => {
        if (!peer) return undefined;
        const onKey = (e) => {
          if (e && e.key === "Escape") onCancel();
        };
        const target = typeof window !== "undefined" ? window : null;
        target?.addEventListener?.("keydown", onKey);
        return () => target?.removeEventListener?.("keydown", onKey);
      }, [peer, onCancel]);

      if (!peer) return null;
      const name = peer.machine || "这台设备";
      return h(
        "div",
        {
          className: "mesh-confirm-layer",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": `从列表删除 ${name}`,
          onClick: (e) => e.target === e.currentTarget && !busy && onCancel(),
        },
        h(
          "div",
          { className: "mesh-confirm-card" },
          h(
            "div",
            { className: "mesh-confirm-head" },
            h("span", { className: "mesh-confirm-icon" }, h(Icon, { name: "trash", size: 16 })),
            h(
              "div",
              { className: "mesh-confirm-titles" },
              h("div", { className: "mesh-confirm-title" }, `从列表删除「${name}」？`),
              h(
                "div",
                { className: "mesh-confirm-sub" },
                peer.online ? "当前在线 · 删掉后它还会自己回来" : "当前离线 · 删掉后记录不再显示",
              ),
            ),
          ),
          h(
            "p",
            { className: "mesh-confirm-text" },
            "只删本机这份记录：不动对端、不拉黑、不卸载。对方只要还在广播，下一个心跳周期就会重新出现在列表里；想让它永远别出现，去那台机器上关掉 Mesh。",
          ),
          h(
            "div",
            { className: "mesh-confirm-foot" },
            h(Button, { variant: "ghost", onClick: onCancel, disabled: busy }, "取消"),
            h(Button, { variant: "danger-fill", icon: "trash", loading: busy, onClick: () => onConfirm(peer) }, "删除"),
          ),
        ),
      );
    }


    /**
     * agent 拓扑图：本机节点 + 它的 agent，远端节点 + 它们上报的 agent（旧版对端
     * 画一个「默认 agent」）。纯 SVG，不引第三方库。
     */
    /**
     * 拓扑布局：**第一层是节点，且节点平权** —— 本机与所有对端在同一圈上等距
     * 分布，没有"中心节点"；第二层是各节点下的 agent。
     *
     * 连线：节点之间两两相连（mesh 本来就是全互联），节点→agent 为隶属关系。
     * 纯函数，坐标确定，便于测试。
     */
    function buildTopology({ self, peers = [], localAgents = [] } = {}) {
      const W = 760;
      const H = 460;
      const cx = W / 2;
      const cy = H / 2;
      const nodes = [];
      const edges = [];
      const ps = Array.isArray(peers) ? peers : [];
      const la = (Array.isArray(localAgents) ? localAgents : []).filter((a) => a && a.agentId);

      // 第一层：节点平权 —— 本机排在第一位，但布局与其它节点完全一致。
      const machines = [
        { key: "self", kind: "self", label: (self && self.machine) || "本机", online: true, host: (self && self.host) || "", port: self && self.port },
        ...ps.map((p) => ({ key: `peer:${p.id || p.machine}`, kind: "peer", label: p.machine || "未命名", online: !!p.online, host: p.host || "", port: p.port, peer: p })),
      ];
      const n = machines.length;
      const R = Math.max(120, Math.min(170, 90 + n * 9));
      const pos = new Map();
      machines.forEach((m, i) => {
        const ang = (Math.PI * 2 * i) / Math.max(n, 1) - Math.PI / 2;
        const x = cx + Math.cos(ang) * R;
        const y = cy + Math.sin(ang) * (R * 0.74);
        pos.set(m.key, { x, y, ang });
        const node = {
          id: m.key,
          kind: m.kind,
          label: m.label,
          sub: m.host ? `${m.host}${m.port ? `:${m.port}` : ""}` : m.kind === "self" ? "本机" : "",
          x,
          y,
          online: m.online,
          peer: m.peer,
        };
        nodes.push(node);
      });

      // 节点两两相连（平权：不区分主从）
      for (let i = 0; i < machines.length; i += 1) {
        for (let j = i + 1; j < machines.length; j += 1) {
          const a = machines[i];
          const b = machines[j];
          edges.push({ from: a.key, to: b.key, kind: a.online && b.online ? "link" : "link-off" });
        }
      }

      // 第二层：agent 挂在节点外侧。**节点内只有一个 agent 时合并显示**：
      // 该 agent 直接出现在节点位置（不再画一个节点 + 一个叶子）。
      const placeAgents = (ownerKey, ownerOnline, list) => {
        const { x, y, ang } = pos.get(ownerKey);
        const outer = 58;
        const count = list.length;
        list.forEach((a, j) => {
          const spread = count === 1 ? 0 : (Math.PI / 3) * ((j / (count - 1)) - 0.5) * 2;
          const aa = ang + spread;
          const ax = x + Math.cos(aa) * outer;
          const ay = y + Math.sin(aa) * (outer * 0.8);
          nodes.push({
            id: `${ownerKey}:${a.id}`,
            kind: "agent",
            label: a.label,
            sub: a.sub || "",
            x: ax,
            y: ay,
            online: ownerOnline && a.status !== "offline",
            status: a.status,
            peer: a.peer,
            ownerSelf: ownerKey === "self",
            agent: a.agent,
          });
          edges.push({ from: ownerKey, to: `${ownerKey}:${a.id}`, kind: "agent" });
        });
      };

      const mergeInto = (ownerKey, agent, machineLabel) => {
        const node = nodes.find((n) => n.id === ownerKey);
        if (!node) return;
        // 单 agent：节点位置直接显示这个 agent；机器名进副标题，信息卡里仍可看到节点。
        node.label = agent.label;
        node.sub = `${machineLabel}${agent.agentId ? ` · ${agent.agentId}` : ""}`;
        node.agent = agent.raw;
        node.merged = true;
      };

      const selfAgentList = la.map((a) => ({ id: a.agentId, label: a.label || a.kind || a.agentId, sub: a.agentId, status: a.status, agent: a }));
      if (selfAgentList.length === 1) mergeInto("self", selfAgentList[0], (self && self.machine) || "本机");
      else placeAgents("self", true, selfAgentList);

      machines
        .filter((m) => m.kind === "peer")
        .forEach((m) => {
          const p = m.peer || {};
          const ags = (Array.isArray(p.agents) ? p.agents : []).filter((a) => a && a.agentId);
          if (ags.length === 1) {
            mergeInto(m.key, { id: ags[0].agentId, label: ags[0].label || ags[0].kind || ags[0].agentId, agentId: ags[0].agentId, raw: ags[0] }, m.label);
          } else if (ags.length > 1) {
            placeAgents(m.key, !!m.online, ags.map((a) => ({ id: a.agentId, label: a.label || a.kind || a.agentId, sub: a.agentId, status: a.status, agent: a, peer: p })));
          } else {
            // 旧版对端不报 agents：节点本身表达"交给默认 agent"，不再画假叶子。
            const node = nodes.find((n) => n.id === m.key);
            if (node) node.sub = `${node.sub ? `${node.sub} · ` : ""}默认 agent`;
          }
        });

      return { width: W, height: H, nodes, edges };
    }

    /**
     * 节点信息卡片：点击拓扑里的节点后展示。以**节点**为基点 —— 节点是主角，
     * agent 是挂在它下面的成员。
     */
    function TopologyInfo({ node, onClose }) {
      if (!node) return null;
      const lines = [];
      let agents = [];
      let legacy = false;
      if (node.kind === "self") {
        lines.push(["角色", "本机节点"]);
        if (node.selfHost) lines.push(["地址", node.selfHost]);
        agents = node.localAgents || [];
      } else if (node.kind === "peer") {
        const p = node.peer || {};
        lines.push(["状态", p.online ? "在线" : "离线"]);
        if (p.host) lines.push(["地址", `${p.host}${p.port ? `:${p.port}` : ""}`]);
        if (p.os) lines.push(["系统", osLabel(p.os)]);
        if (p.version) lines.push(["版本", p.version]);
        agents = Array.isArray(p.agents) ? p.agents : [];
        legacy = agents.length === 0;
      } else {
        // agent 节点：展示它所属的节点 + 自身信息
        const p = node.peer;
        if (p) {
          lines.push(["所属节点", p.machine || "未命名"]);
          lines.push(["节点状态", p.online ? "在线" : "离线"]);
        } else {
          lines.push(["所属节点", "本机"]);
        }
        if (node.agent) {
          if (node.agent.kind) lines.push(["类型", node.agent.kind]);
          if (node.agent.agentId) lines.push(["agentId", node.agent.agentId]);
          lines.push(["状态", agentStateView(node.agent).label]);
        }
        legacy = node.legacy === true;
      }
      return h(
        "aside",
        { className: "mesh-topo-info", "data-topo-info": node.id },
        h(
          "div",
          { className: "mesh-topo-info-head" },
          h("span", { className: cls("mesh-topo-info-dot", `is-${node.kind}`, !node.online && "is-off") }),
          h("span", { className: "mesh-topo-info-title" }, node.label),
          onClose ? h("button", { type: "button", className: "mesh-topo-info-close", "aria-label": "关闭节点信息", onClick: onClose }, "×") : null,
        ),
        lines.map(([k, v], i) => h("div", { key: i, className: "mesh-topo-info-row" }, h("span", { className: "mesh-topo-info-key" }, k), h("span", { className: "mesh-topo-info-val" }, String(v)))),
        h(
          "div",
          { className: "mesh-topo-info-agents" },
          h("div", { className: "mesh-topo-info-agents-title" }, `agent${agents.length ? `（${agents.length}）` : ""}`),
          agents.length
            ? agents.map((a) =>
                h(
                  "div",
                  { key: a.agentId, className: "mesh-topo-agent-row" },
                  h("span", { className: cls("mesh-topo-info-dot", "is-agent", a.status === "offline" && "is-off") }),
                  h("span", { className: "mesh-topo-agent-name" }, a.label || a.kind || a.agentId),
                  h("span", { className: "mesh-topo-agent-id" }, a.agentId),
                  h("span", { className: "mesh-topo-agent-status", title: agentStateView(a).title }, agentStateView(a).label),
                ),
              )
            : h("p", { className: "mesh-topo-empty" }, legacy ? "对端版本较旧，没有上报 agent；派活会交给它的默认 agent。" : "这个节点上还没有注册 agent。"),
        ),
      );
    }

    /**
     * 全屏 Mesh 管理页：以节点为基点的拓扑。
     *  · 点击节点 → 右侧节点信息卡（节点 + 它下面的多个 agent）
     *  · 左上角「返回」，Esc 也可退出；点空白处取消选中
     *  · 暗色发光背景、脉冲节点、流动连线（纯 CSS/SVG，不引第三方库）
     */
    function TopologyView({ open, onClose, self, peers, localAgents, initialSelected }) {
      const [selected, setSelected] = react.useState(initialSelected || "");
      react.useEffect(() => {
        if (!open) return undefined;
        const onKey = (e) => {
          if (!e) return;
          if (e.key === "Escape") {
            if (selected) setSelected("");
            else onClose && onClose();
          }
        };
        const target = typeof window !== "undefined" ? window : null;
        target?.addEventListener?.("keydown", onKey);
        return () => target?.removeEventListener?.("keydown", onKey);
      }, [open, selected, onClose]);
      if (!open) return null;

      const { width, height, nodes, edges } = buildTopology({ self, peers, localAgents });
      // 节点自身可携带的数据（buildTopology 已带上 peer/agent；本机需要补地址）
      const selfNode = nodes.find((n) => n.kind === "self");
      if (selfNode) {
        selfNode.selfHost = self && self.host ? `${self.host}${self.port ? `:${self.port}` : ""}` : "";
        selfNode.localAgents = (Array.isArray(localAgents) ? localAgents : []).filter((a) => a && a.agentId);
      }
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const selectedNode = byId.get(selected) || null;
      const dim = (n) => selected && n.id !== selected && !(n.kind === "agent" && n.peer && selected === `peer:${n.peer.id || n.peer.machine}`);
      const kinds = {
        self: "var(--mesh-topo-self, #6d8bff)",
        peer: "var(--mesh-topo-peer, #38bdf8)",
        agent: "var(--mesh-topo-agent, #4fd1a5)",
      };
      return h(
        "div",
        { className: "mesh-topo-full", role: "dialog", "aria-modal": "true", "aria-label": "Mesh 管理 · agent 拓扑", "data-mesh-topology": "" },
        h(
          "header",
          { className: "mesh-topo-topbar" },
          h(
            "button",
            { type: "button", className: "mesh-topo-back", onClick: onClose, "aria-label": "返回 Mesh 面板" },
            h(Icon, { name: "back", size: 15 }),
            h("span", null, "返回"),
          ),
          h(
            "div",
            { className: "mesh-topo-title" },
            h("span", { className: "mesh-topo-title-main" }, "Mesh 管理"),
            h("span", { className: "mesh-topo-title-sub" }, `${nodes.filter((n) => n.kind === "agent").length} agent · ${peers.length} 节点 · 点击节点查看详情`),
          ),
        ),
        h(
          "div",
          { className: "mesh-topo-canvas", onClick: (e) => e.target === e.currentTarget && setSelected("") },
          h(
            "svg",
            { viewBox: `0 0 ${width} ${height}`, className: "mesh-topo-svg", role: "img", "aria-label": "agent 网络拓扑" },
            h(
              "defs",
              null,
              h("radialGradient", { id: "meshTopoGlow", cx: "50%", cy: "50%", r: "60%" },
                h("stop", { offset: "0%", stopColor: "#3b4b8f", stopOpacity: "0.55" }),
                h("stop", { offset: "100%", stopColor: "#0b1020", stopOpacity: "0" }),
              ),
              h("filter", { id: "meshTopoBlur", x: "-60%", y: "-60%", width: "220%", height: "220%" },
                h("feGaussianBlur", { stdDeviation: "5" })),
              h("radialGradient", { id: "meshTopoSelf", cx: "35%", cy: "30%", r: "75%" },
                h("stop", { offset: "0%", stopColor: "#b9c8ff" }),
                h("stop", { offset: "55%", stopColor: "#6d8bff" }),
                h("stop", { offset: "100%", stopColor: "#3b55c9" })),
              h("radialGradient", { id: "meshTopoPeer", cx: "35%", cy: "30%", r: "75%" },
                h("stop", { offset: "0%", stopColor: "#c9f4ff" }),
                h("stop", { offset: "55%", stopColor: "#38bdf8" }),
                h("stop", { offset: "100%", stopColor: "#0369a1" })),
              h("radialGradient", { id: "meshTopoOff", cx: "35%", cy: "30%", r: "75%" },
                h("stop", { offset: "0%", stopColor: "#9aa3bd" }),
                h("stop", { offset: "60%", stopColor: "#6b7494" }),
                h("stop", { offset: "100%", stopColor: "#3d4460" })),
              h("radialGradient", { id: "meshTopoAgent", cx: "35%", cy: "30%", r: "75%" },
                h("stop", { offset: "0%", stopColor: "#bfffe4" }),
                h("stop", { offset: "55%", stopColor: "#4fd1a5" }),
                h("stop", { offset: "100%", stopColor: "#1d8a66" })),
            ),
            h("circle", { cx: width / 2, cy: height / 2, r: 300, fill: "url(#meshTopoGlow)" }),
            h("ellipse", { cx: width / 2, cy: height / 2, rx: 250, ry: 185, className: "mesh-topo-orbit" }),
            edges.map((e, i) => {
              const a = byId.get(e.from);
              const b = byId.get(e.to);
              if (!a || !b) return null;
              return h(
                "g",
                { key: `e${i}` },
                h("line", {
                  x1: a.x, y1: a.y, x2: b.x, y2: b.y,
                  className: cls(
                    "mesh-topo-edge",
                    e.kind === "agent" ? "is-agent" : e.kind === "link-off" ? "is-off" : "is-link",
                    selected && (e.from === selected || e.to === selected) && "is-active",
                  ),
                }),
                e.kind === "link"
                  ? h(
                      "circle",
                      { r: 2.4, fill: "#a9bdff", opacity: 0.9 },
                      h("animateMotion", {
                        dur: `${3 + (i % 4)}s`,
                        repeatCount: "indefinite",
                        path: `M${a.x},${a.y} L${b.x},${b.y}`,
                      }),
                    )
                  : null,
              );
            }),
            nodes.map((n) => {
              const r = n.kind === "agent" ? 12 : 22; // 节点同一层同一大小（平权）
              const isSel = n.id === selected;
              return h(
                "g",
                {
                  key: n.id,
                  className: cls(
                    "mesh-topo-node",
                    n.kind === "self" && "is-self",
                    n.kind !== "agent" && "is-node",
                    n.online && "is-online",
                    isSel && "is-selected",
                    !n.online && "is-off",
                    dim(n) && "is-dim",
                  ),
                  "data-topo-kind": n.kind,
                  "data-topo-id": n.id,
                  role: "button",
                  tabIndex: 0,
                  "aria-label": `${n.label}${n.kind === "agent" ? "（agent）" : n.kind === "self" ? "（本机节点）" : "（节点）"}`,
                  onClick: (ev) => {
                    if (ev && ev.stopPropagation) ev.stopPropagation();
                    setSelected(n.id);
                  },
                  onKeyDown: (ev) => {
                    if (ev && (ev.key === "Enter" || ev.key === " ")) {
                      ev.preventDefault();
                      setSelected(n.id);
                    }
                  },
                },
                h("circle", {
                  cx: n.x, cy: n.y, r: n.kind === "agent" ? r + 5 : r + 10,
                  className: "mesh-topo-halo",
                  fill: n.online ? kinds[n.kind] : "#5a627e",
                  filter: "url(#meshTopoBlur)",
                }),
                h("circle", {
                  cx: n.x, cy: n.y, r,
                  fill: !n.online
                    ? "url(#meshTopoOff)"
                    : n.kind === "self"
                      ? "url(#meshTopoSelf)"
                      : n.kind === "peer"
                        ? "url(#meshTopoPeer)"
                        : "url(#meshTopoAgent)",
                  stroke: "rgba(255,255,255,0.55)",
                  strokeWidth: n.kind === "agent" ? 0.6 : 1.1,
                  className: "mesh-topo-dot",
                }),
                isSel
                  ? h("circle", {
                      cx: n.x, cy: n.y, r: r + 7,
                      fill: "none",
                      stroke: "#9fb4ff",
                      strokeWidth: 1.4,
                      strokeDasharray: "4 5",
                      className: "mesh-topo-orbit",
                    })
                  : null,
                h("text", { x: n.x, y: n.y + r + 15, textAnchor: "middle", className: "mesh-topo-label" }, n.label),
                n.sub ? h("text", { x: n.x, y: n.y + r + 27, textAnchor: "middle", className: "mesh-topo-sub" }, n.sub) : null,
              );
            }),
          ),
          h(TopologyInfo, { node: selectedNode, onClose: () => setSelected("") }),
        ),
        h(
          "footer",
          { className: "mesh-topo-legend" },
          h("span", { className: "mesh-topo-legend-item" }, h("i", { className: "is-self" }), "本机节点"),
          h("span", { className: "mesh-topo-legend-item" }, h("i", { className: "is-peer" }), "在线节点"),
          h("span", { className: "mesh-topo-legend-item" }, h("i", { className: "is-agent" }), "agent"),
          h("span", { className: "mesh-topo-legend-item" }, h("i", { className: "is-off" }), "离线"),
        ),
      );
    }

    function DeviceRow({ peer, isSelf, active, onSelect, onWeb, onSsh, onForget, forgetBusy, now, index, approvalAsk, onToggleApproval }) {
      const online = !!peer.online || !!isSelf;
      const name = peer.machine || "未命名设备";
      const webUrl = isSelf ? "" : dshWebUrl(peer);
      const select = () => onSelect(peer.id);
      return h(
        "div",
        {
          role: "button",
          tabIndex: 0,
          className: cls("mesh-row", active && "is-active", !online && "is-offline"),
          onClick: select,
          onKeyDown: (event) => {
            // 只处理落在行本身上的回车/空格；行内按钮自己处理自己的键盘事件。
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
              event.preventDefault();
              select();
            }
          },
          "aria-label": `${name}，${online ? "在线" : "离线"}`,
          "aria-pressed": !!active,
          "data-mesh-view": "devices",
          "data-mesh-peer": peer.machine || "",
          "data-mesh-instance": peer.instanceId || peer.id || "",
          style: { animationDelay: `${Math.min(index || 0, 8) * 28}ms` },
        },
        h(
          "span",
          { className: "mesh-avatar" },
          initial(name),
          h(Dot, { kind: online ? "ok" : "idle" }),
        ),
        h(
          "span",
          { className: "mesh-row-main" },
          h("span", { className: "mesh-row-name" }, name, isSelf ? h(Badge, { kind: "accent" }, "本机") : null),
          h(
            "span",
            { className: "mesh-row-sub" },
            h("span", null, online ? "在线" : "离线"),
            h("span", { className: "mesh-dot-sep" }, "·"),
            h("span", null, osLabel(peer.os)),
            h("span", { className: "mesh-dot-sep" }, "·"),
            h("span", null, isSelf ? "现在" : ago(peer.lastSeen, now)),
          ),
        ),
        h(
          "span",
          { className: "mesh-row-side" },
          // 「访问 DSH Web」：不选中设备，直接在对端的 DSH Web 上开一个页面。
          webUrl && onWeb
            ? h(IconButton, {
                // 用 DSH 官方 logo 而不是地球：这一格代表的是"那台机器上的 DSH"
                iconNode: h(DshMark, { size: 14 }),
                label: `访问 ${name} 的 DSH Web（${webUrl}）`,
                disabled: !online,
                onClick: (event) => {
                  event.stopPropagation();
                  onWeb(peer);
                },
              })
            : null,
          // SSH 终端：与「访问 DSH Web」同一位置；端口默认 22，面板里可改
          !isSelf && onSsh
            ? h(IconButton, {
                icon: "terminal",
                label: `SSH 连接到 ${name}`,
                disabled: !online,
                onClick: (event) => {
                  event.stopPropagation();
                  onSsh(peer);
                },
              })
            : null,
          // 审批开关：这台设备发来的任务要不要手动允许（默认免确认）。
          // 写节点级的单设备设置，不影响其它设备。用真正的开关 + 文字标签，
          // 钥匙图标表达不出"开/关"。
          !isSelf && onToggleApproval
            ? h(
                "span",
                { className: "mesh-mini-approval", onClick: (event) => event.stopPropagation() },
                h("span", { className: "mesh-approval-label" }, approvalAsk ? "需允许" : "免确认"),
                h(Switch, {
                  checked: !!approvalAsk,
                  label: approvalAsk ? `${name}：需要手动允许（点击改为免确认）` : `${name}：免确认（点击改为需要允许）`,
                  onChange: () => onToggleApproval(peer),
                }),
              )
            : null,
          // 删除：只清本机这份记录；点一下弹确认框（见 ConfirmForgetDialog）
          !isSelf && onForget
            ? h(ForgetPeerButton, { peer, onForget, busy: forgetBusy, variant: "icon" })
            : null,
          h(Icon, { name: "chevron", size: 13 }),
        ),
      );
    }

    function DeviceList({ selfPeer, peers, selectedId, onSelect, onWeb, onSsh, onForget, forgetBusy, now, lastOk, onScan, scanning, onDemo, approvalMode, onToggleApprovalMode, approvalAskOf, onToggleApproval, localAgents }) {
      const askAll = approvalMode === "ask";
      return h(
        "aside",
        { className: "mesh-list-pane" },
        h(
          "div",
          { className: "mesh-pane-head" },
          // tab 已经叫「设备」了，这里只留台数，不再重复标题。
          h("span", { className: "mesh-pane-title" }, `${peers.length} 个节点`),
          // 全局审批开关：打开后每台陌生设备派活都要手动允许。
          h(
            "span",
            { className: "mesh-mini-approval" },
            h("span", { className: "mesh-approval-label" }, askAll ? "全部需允许" : "免确认"),
            h(Switch, {
              checked: askAll,
              label: askAll ? "所有设备都需要手动允许（点击关闭）" : "所有设备免确认（点击开启审批）",
              onChange: onToggleApprovalMode,
            }),
          ),
          h("span", { className: "mesh-pane-sub", title: `更新于 ${ago(lastOk, now)}` },
            h("span", { key: peers.length, className: "mesh-value" }, `更新于 ${ago(lastOk, now)}`),
          ),
        ),
        h(
          "div",
          { className: "mesh-list" },
          selfPeer
            ? h(
                react.Fragment,
                null,
                h("div", { className: "mesh-list-heading" }, "本机"),
                h(DeviceRow, { peer: selfPeer, isSelf: true, active: selectedId === "self", onSelect, onWeb, onSsh, now, index: 0 }),
                // 本机 agent 也列在这里（彼此可见、免确认互发）；点它打开本机详情。
                (Array.isArray(localAgents) ? localAgents : []).map((a, i) =>
                  h(
                    "div",
                    {
                      key: a.agentId,
                      className: "mesh-row mesh-row--agent",
                      role: "button",
                      tabIndex: 0,
                      "data-mesh-agent": a.agentId,
                      onClick: () => onSelect(selfPeer && selfPeer.id),
                      onKeyDown: (event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          onSelect(selfPeer && selfPeer.id);
                        }
                      },
                      style: { animationDelay: `${Math.min(i, 8) * 28}ms` },
                      "aria-label": `本机 agent ${a.label || a.kind}（${a.agentId}），${agentStateView(a).label}`,
                    },
                    h("span", { className: "mesh-avatar mesh-avatar--agent" }, initial(a.label || a.kind || "A")),
                    h(
                      "span",
                      { className: "mesh-row-main" },
                      h("span", { className: "mesh-row-name" }, a.label || a.kind || a.agentId),
                      h("span", { className: "mesh-row-sub" }, h("span", null, a.agentId), h("span", { className: "mesh-dot-sep" }, "·"), h("span", null, "本机")),
                    ),
                    h(
                      "span",
                      { className: "mesh-row-side", title: agentStateView(a).title },
                      h(Dot, { kind: agentStateView(a).dot }),
                      h("span", { className: "mesh-approval-label" }, agentStateView(a).label),
                    ),
                  ),
                ),
              )
            : null,
          h("div", { className: "mesh-list-heading" }, "其他节点"),
          peers.length
            ? peers.map((p, i) =>
                h(DeviceRow, {
                  key: p.id,
                  peer: p,
                  active: selectedId === p.id,
                  onSelect,
                  onWeb,
                  onSsh,
                  onForget,
                  forgetBusy: forgetBusy === p.id,
                  now,
                  index: i + 1,
                  approvalAsk: approvalAskOf ? approvalAskOf(p) : false,
                  onToggleApproval,
                }),
              )
            : h(
                "div",
                { className: "mesh-list-empty" },
                h("div", null, "还没有发现其他节点。"),
                h("div", { style: { marginTop: 8 } },
                  onDemo
                    ? h(Button, { variant: "primary", size: "sm", icon: "arrowOut", onClick: onDemo }, "看 60 秒演示")
                    : null,
                ),
                h("div", { style: { marginTop: 6, fontSize: 10.5 } }, "或者在另一台电脑上装一次，它们会自己找到彼此。"),
              ),
          h(
            "div",
            { className: "mesh-list-actions" },
            peers.length === 0
              ? h(Button, { variant: "ghost", size: "sm", icon: "scan", loading: scanning, onClick: onScan }, "局域网探测")
              : null,
          ),
        ),
      );
    }

    function DeviceDetail({ peer, isSelf, onCompose, onProbe, probe, hostDown, now, onBack, onRename, onScan, onForget, forgetBusy, recentTasks, onOpenTask, onAllTasks, localAgents, push, reload }) {
      const paneRef = react.useRef(null);
      react.useEffect(() => {
        const el = paneRef.current;
        if (!el || !el.scrollTo) return;
        el.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
      }, [peer && peer.id]);

      if (!peer) {
        return h(
          "section",
          { className: "mesh-detail-pane", ref: paneRef },
          h(
            EmptyState,
            {
              icon: "device",
              title: "选择一台设备",
              action: onScan ? h(Button, { variant: "secondary", icon: "scan", onClick: onScan }, "局域网探测") : null,
            },
            "在左侧选一台设备，查看它的能力、连接方式，或直接派一个任务。",
          ),
        );
      }

      const online = !!peer.online || !!isSelf;
      const probeFor = probe && probe.id === peer.id ? probe : null;
      const address = peerAddress(peer);

      return h(
        "section",
        {
          className: "mesh-detail-pane",
          ref: paneRef,
          "data-mesh-view": "devices",
          "data-mesh-peer": peer.machine || "",
          "data-mesh-instance": peer.instanceId || peer.id || "",
        },
        h(
          "div",
          { className: "mesh-detail", key: peer.id },
          h(
            "button",
            { type: "button", className: "mesh-back", onClick: onBack },
            h(Icon, { name: "chevron", size: 13 }),
            "设备",
          ),
          h(
            "header",
            { className: "mesh-detail-head" },
            h("span", { className: "mesh-detail-avatar" }, initial(peer.machine), h(Dot, { kind: online ? "ok" : "idle" })),
            h(
              "div",
              { className: "mesh-detail-copy" },
              h("div", { className: "mesh-eyebrow" }, isSelf ? "本机" : "节点"),
              h("h1", { className: "mesh-h1" }, peer.machine || "未命名设备", isSelf ? h(Badge, { kind: "accent" }, "本机") : null),
              h(
                "div",
                { className: "mesh-meta" },
                h(Status, { kind: online ? "ok" : "idle" }, isSelf ? "运行中" : online ? "在线" : "离线"),
                h("span", null, osInfoLabel(peer)),
                h("span", { className: "mesh-address" }, address),
                isSelf ? null : h("span", null, `最后心跳 ${ago(peer.lastSeen, now)}`),
                peer.capabilitiesStale ? h(Badge, { kind: "warn" }, "能力可能过期") : null,
              ),
              // 同一台机器上的其它系统（WSL）。分开显示：Windows 上的 Python 和
              // WSL 里的 Python 是两个环境，混成一行会让 Placement 判断错。
              extraSystems(peer).length
                ? h(
                    "div",
                    { className: "mesh-meta" },
                    extraSystems(peer).map((sys) =>
                      h("span", { key: sys.key, className: "mesh-chip" }, h("span", { className: "mesh-chip-label" }, sys.text)),
                    ),
                  )
                : null,
            ),
            h(
              "div",
              { className: "mesh-detail-actions" },
              isSelf
                ? h(Button, { variant: "secondary", icon: "key", onClick: onRename }, "改名")
                : h(
                    react.Fragment,
                    null,
                    h(
                      Button,
                      { variant: "ghost", icon: "probe", onClick: () => onProbe(peer), loading: probeFor && probeFor.pending, disabled: hostDown },
                      "探测",
                    ),
                    h(
                      Button,
                      {
                        variant: "primary",
                        icon: "send",
                        onClick: () => onCompose(peer),
                        disabled: !online || hostDown,
                        title: !online ? "设备离线，无法派发" : hostDown ? "与主机失去联系" : "派发任务",
                      },
                      "发任务",
                    ),
                    // 删除放在最后：它是清理动作，不该抢「发任务」的位置。
                    onForget
                      ? h(ForgetPeerButton, { peer, onForget, busy: forgetBusy })
                      : null,
                  ),
            ),
          ),
          !online
            ? h(
                "div",
                { className: "mesh-note" },
                h(Icon, { name: "clock", size: 13 }),
                h("span", null, `这台设备当前离线，最后心跳 ${ago(peer.lastSeen, now)}。能力信息可能已经不新鲜，派发会失败。`),
              )
            : null,
          probeFor
            ? h(
                "div",
                { className: cls("mesh-note", !probeFor.pending && (probeFor.reachable ? (probeFor.paired ? "" : "is-warn") : "is-err")) },
                probeFor.pending ? h("span", { className: "mesh-spinner" }) : h(Icon, { name: probeFor.reachable ? (probeFor.paired ? "check" : "alert") : "alert", size: 13 }),
                h(
                  "span",
                  null,
                  probeFor.pending
                    ? "正在探测…"
                    : probeFor.reachable
                      ? probeFor.paired
                        ? "可达，配对码一致。"
                        : "可达，但两端配对码不一致——派发会被拒绝。去「连接 → 配对码」对齐。"
                      : `不可达：${probeFor.error || "未知原因"}`,
                ),
              )
            : null,
          isSelf ? h(LocalAgentsSection, { agents: localAgents, push, reload }) : null,
          h(CapabilitySection, { peer, isSelf }),
          h(ChannelSection, { peer, isSelf, now }),
          h(RecentTasks, { tasks: recentTasks, now, onOpenTask, onAll: onAllTasks }),
          h(IdentitySection, { peer, isSelf }),
        ),
      );
    }

    function FirstRun({ self, onSave, onLater, busy }) {
      const [name, setName] = react.useState((self && (self.hostname || self.machine)) || "");
      return h(
        "div",
        { className: "mesh-firstrun" },
        h("span", { className: "mesh-firstrun-icon" }, h(Icon, { name: "spark", size: 15 })),
        h(
          "span",
          { className: "mesh-firstrun-text" },
          h("strong", null, "先给这台电脑起个名字"),
          h("span", null, "其他设备会用它来找到你。"),
        ),
        h("input", {
          className: "mesh-input",
          value: name,
          placeholder: "例如 livingroom-mac",
          onChange: (e) => setName(e.target.value),
          onKeyDown: (e) => {
            if (e.key === "Enter" && name.trim()) onSave(name);
          },
          "aria-label": "本机名字",
        }),
        h(Button, { variant: "primary", size: "sm", loading: busy, disabled: !name.trim(), onClick: () => onSave(name) }, "保存"),
        h(Button, { variant: "ghost", size: "sm", onClick: onLater }, "稍后"),
      );
    }

    function DeviceView(props) {
      const { selfPeer, peers, selectedPeer, selectedId, onSelect, onWeb, onSsh, onForget, forgetBusy, mobilePane, onBack, onCompose, onProbe, probe, hostDown, now, lastOk, onScan, scanning, onDemo, firstRun, onRename, recentTasks, onOpenTask, onAllTasks, approvalPolicy, localAgents, push, reload } = props;
      // 两级审批：节点级（列表头部开关）+ 单设备（每行钥匙图标）。
      // 取值规则与服务端一致：单设备设置 > 节点级模式；默认免确认。
      const policy = approvalPolicy || { mode: "allow", peers: {} };
      const askOf = (peer) => {
        const key = String((peer && peer.machine) || "").toLowerCase();
        const v = policy.peers && policy.peers[key];
        if (v === "ask") return true;
        if (v === "allow") return false;
        return policy.mode === "ask";
      };
      const mergePolicy = async (body, what) => {
        try {
          const r = await api("/approval/policy", body);
          if (r && r.ok) push && push("success", what);
          else push && push("error", apiErr(r));
        } catch (e) {
          push && push("error", String((e && e.message) || e));
        }
        if (reload) await reload();
      };
      const toggleMode = () => mergePolicy({ mode: policy.mode === "ask" ? "allow" : "ask" }, policy.mode === "ask" ? "已关闭审批：所有设备免确认" : "已开启审批：每台未批准的设备都要手动允许");
      const togglePeer = (peer) =>
        mergePolicy(
          { peer: String((peer && peer.machine) || "").toLowerCase(), mode: askOf(peer) ? "allow" : "ask" },
          askOf(peer) ? `${peer.machine} 已改为免确认` : `${peer.machine} 已改为需要手动允许`,
        );
      return h(
        react.Fragment,
        null,
        firstRun,
        h(
          "div",
          { className: "mesh-split", "data-pane": mobilePane },
          h(DeviceList, {
            selfPeer,
            peers,
            selectedId,
            onSelect,
            onWeb,
            onSsh,
            onForget,
            forgetBusy,
            now,
            lastOk,
            onScan,
            scanning,
            onDemo,
            approvalMode: policy.mode,
            onToggleApprovalMode: toggleMode,
            approvalAskOf: askOf,
            onToggleApproval: togglePeer,
            localAgents,
          }),
          h(DeviceDetail, {
            peer: selectedPeer,
            isSelf: selectedId === "self",
            onCompose,
            onProbe,
            probe,
            hostDown,
            now,
            onBack,
            onRename,
            onScan,
            onForget,
            forgetBusy: forgetBusy === (selectedPeer && selectedPeer.id),
            recentTasks,
            onOpenTask,
            onAllTasks,
            localAgents,
            push,
            reload,
          }),
        ),
      );
    }

    // ─────────────────────── 派发 sheet ───────────────────────

    function Composer({ target: incomingTarget, onClose, onSent, hostDown, open }) {
      const [task, setTask] = react.useState("");
      const [thread, setThread] = react.useState("");
      const [busy, setBusy] = react.useState(false);
      const [sent, setSent] = react.useState(false);
      const [error, setError] = react.useState("");
      const taRef = react.useRef(null);
      const lastTarget = react.useRef(null);
      const returnFocus = react.useRef(null);
      const { mounted, visible } = usePresence(open, 260);
      if (incomingTarget) lastTarget.current = incomingTarget;
      const target = incomingTarget || lastTarget.current;
      const targetId = incomingTarget && incomingTarget.id;

      react.useEffect(() => {
        if (!open) return;
        setTask("");
        setThread("");
        setError("");
        setSent(false);
        returnFocus.current = typeof document !== "undefined" ? document.activeElement : null;
        const t = setTimeout(() => {
          if (taRef.current) taRef.current.focus();
        }, 80);
        return () => {
          clearTimeout(t);
          const previous = returnFocus.current;
          if (previous && typeof previous.focus === "function") {
            try {
              previous.focus();
            } catch {
              /* the trigger may be gone */
            }
          }
        };
      }, [open, targetId]);

      react.useEffect(() => {
        if (!mounted) return;
        const onKey = (e) => {
          if (e.key === "Escape") onClose();
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
      }, [mounted, onClose]);

      if (!mounted || !target) return null;

      const online = !!target.online;
      const canSend = !!task.trim() && online && !hostDown && !busy && !sent;

      const send = async () => {
        if (!canSend) return;
        setBusy(true);
        setError("");
        try {
          const r = await api("/send", { peer: target.machine, task, thread: thread.trim() });
          if (r && r.ok) {
            setSent(true);
            setTimeout(() => onSent(r), 360);
          } else {
            setError(`派发失败：${apiErr(r)}`);
          }
        } catch (e) {
          setError(`派发失败：${String((e && e.message) || e)}`);
        } finally {
          setBusy(false);
        }
      };

      return h(
        "div",
        {
          className: cls("mesh-sheet-layer", visible && "is-open"),
          "aria-hidden": !visible,
          onMouseDown: (e) => {
            if (e.target === e.currentTarget) onClose();
          },
        },
        h(
          "div",
          { className: "mesh-sheet", role: "dialog", "aria-modal": "true", "aria-label": "派发任务", inert: visible ? undefined : "true" },
          h(
            "div",
            { className: "mesh-sheet-head" },
            h("span", { className: "mesh-detail-avatar" }, initial(target.machine), h(Dot, { kind: online ? "ok" : "idle" })),
            h(
              "div",
              { className: "mesh-sheet-title" },
              h("div", { className: "mesh-sheet-eyebrow" }, "派发任务"),
              h("div", { className: "mesh-sheet-name" }, target.machine || "未命名设备"),
              h("div", { className: "mesh-meta" }, h(Status, { kind: online ? "ok" : "idle" }, online ? "在线" : "离线"), h("span", { className: "mesh-address" }, peerAddress(target))),
            ),
            h(IconButton, { icon: "close", label: "关闭", onClick: onClose }),
          ),
          h(
            "div",
            { className: "mesh-sheet-body" },
            h(
              "div",
              { className: "mesh-target" },
              h(Icon, { name: "send", size: 13 }),
              h("span", null, "发给 "),
              h("strong", null, target.machine || "?"),
              h("span", { style: { marginLeft: "auto" } }, online ? "对端会在自己的会话里执行" : "设备离线"),
            ),
            h(
              "div",
              { className: "mesh-chips", style: { marginBottom: 8 } },
              [
                "在 Windows 那台编译，产物和报错都发我",
                "装到 Android 上启动一下，截图和日志发我",
                "在另一台装新版本插件，重启后确认版本",
              ].map((preset) =>
                h(
                  "button",
                  {
                    key: preset,
                    type: "button",
                    className: "mesh-chip mesh-chip-btn",
                    onClick: () => setTask(preset),
                    title: "填入这句话",
                  },
                  preset,
                ),
              ),
            ),
            h(
              Field,
              { label: "要对方做什么？" },
              h("textarea", {
                ref: taRef,
                className: "mesh-textarea",
                value: task,
                readOnly: sent,
                placeholder: "例如：拉取最新代码，重新构建并重启 web 服务，然后把结果回报给我。",
                onChange: (e) => setTask(e.target.value),
                onKeyDown: (e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    send();
                  }
                },
                "aria-label": "任务内容",
              }),
            ),
            h(
              Fold,
              { title: "高级", right: "线程标识" },
              h(
                Field,
                { hint: "同一个线程标识会把多次派发串成一段对话。不填也可以。" },
                h("input", {
                  className: "mesh-input",
                  value: thread,
                  placeholder: "例如 build-web",
                  onChange: (e) => setThread(e.target.value),
                }),
              ),
            ),
            error ? h("div", { className: "mesh-sheet-error" }, error) : null,
            h("p", { className: "mesh-hint" }, "派发是异步的：这里成功只代表对端收了。它跑完会把结果派回来，出现在「任务」里。⌘/Ctrl + Enter 发送。"),
          ),
          h(
            "div",
            { className: "mesh-sheet-foot" },
            h(
              "div",
              { style: { display: "flex", gap: 8, justifyContent: "flex-end" } },
              h(Button, { variant: "ghost", onClick: onClose }, "取消"),
              h(
                Button,
                {
                  variant: sent ? "secondary" : "primary",
                  icon: sent ? "check" : "send",
                  loading: busy,
                  disabled: !canSend,
                  onClick: send,
                },
                sent ? "已发送" : busy ? "派发中…" : "发送",
              ),
            ),
          ),
        ),
      );
    }

    // ─────────────────────── 锚定传输 UI ───────────────────────

    function TransferLayer({ active, state, onPick, onCancel }) {
      const stateRef = react.useRef(state);
      const pickRef = react.useRef(onPick);
      const cancelRef = react.useRef(onCancel);
      stateRef.current = state;
      pickRef.current = onPick;
      cancelRef.current = onCancel;

      react.useEffect(() => {
        if (!active) return undefined;
        const layer = document.createElement("div");
        layer.setAttribute("data-mesh-transfer-ui", "");
        layer.style.cssText = [
          "position:fixed", "inset:0", "z-index:2147482600", "pointer-events:none",
          "font:12px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif",
        ].join(";");

        const box = document.createElement("div");
        box.style.cssText = [
          "position:fixed", "display:none", "pointer-events:none",
          "border:1.5px solid var(--mesh-accent,#4f6bff)", "border-radius:7px",
          "background:color-mix(in srgb, var(--mesh-accent,#4f6bff) 8%, transparent)",
          "box-shadow:0 0 0 3px color-mix(in srgb, var(--mesh-accent,#4f6bff) 16%, transparent)",
          "transition:left .04s linear,top .04s linear,width .04s linear,height .04s linear",
        ].join(";");

        const label = document.createElement("div");
        label.style.cssText = [
          "position:fixed", "display:none", "pointer-events:none", "max-width:70vw",
          "padding:4px 8px", "border-radius:5px", "background:#14181f", "color:#fff",
          "font:11px/1.35 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace",
          "white-space:nowrap", "overflow:hidden", "text-overflow:ellipsis",
          "box-shadow:0 8px 22px rgba(0,0,0,.28)",
        ].join(";");

        const bar = document.createElement("div");
        bar.setAttribute("data-mesh-transfer-ui", "");
        bar.style.cssText = [
          "position:fixed", "top:14px", "left:50%", "transform:translateX(-50%)",
          "display:flex", "align-items:center", "gap:12px", "pointer-events:auto",
          "padding:9px 12px", "border-radius:10px",
          "background:rgba(20,24,31,.96)", "color:#fff",
          "box-shadow:0 12px 34px rgba(0,0,0,.3)", "border:1px solid rgba(255,255,255,.12)",
        ].join(";");
        const barText = document.createElement("span");
        barText.textContent = "锚定传输：点选设备 / 任务 / 能力 / 设置，把现场和一句意图发出去";
        barText.style.cssText = "font-size:12px;white-space:nowrap;max-width:70vw;overflow:hidden;text-overflow:ellipsis";
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.textContent = "Esc 取消";
        cancel.style.cssText = [
          "pointer-events:auto", "border:1px solid rgba(255,255,255,.24)",
          "background:rgba(255,255,255,.08)", "color:#fff", "border-radius:6px",
          "padding:4px 8px", "cursor:pointer", "font-size:11px",
        ].join(";");
        bar.appendChild(barText);
        bar.appendChild(cancel);
        layer.appendChild(box);
        layer.appendChild(label);
        layer.appendChild(bar);
        document.body.appendChild(layer);

        const previousUserSelect = document.body.style.userSelect;
        const previousCursor = document.body.style.cursor;
        document.body.style.userSelect = "none";
        document.body.style.cursor = "crosshair";
        let cleaned = false;

        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          document.body.style.userSelect = previousUserSelect;
          document.body.style.cursor = previousCursor;
          document.removeEventListener("mousemove", onMove, true);
          document.removeEventListener("click", onClick, true);
          document.removeEventListener("keydown", onKey, true);
          layer.remove();
        };

        const hide = () => {
          box.style.display = "none";
          label.style.display = "none";
        };

        const onMove = (event) => {
          const el = document.elementFromPoint(event.clientX, event.clientY);
          if (!el || el === document.documentElement || el === document.body || el.closest?.("[data-mesh-transfer-ui], .mesh-sheet-layer")) {
            hide();
            return;
          }
          const anchor = deriveAnchor(el, stateRef.current);
          if (!anchor) {
            hide();
            return;
          }
          const r = el.getBoundingClientRect();
          box.style.display = "block";
          box.style.left = `${Math.max(0, r.left - 2)}px`;
          box.style.top = `${Math.max(0, r.top - 2)}px`;
          box.style.width = `${Math.max(0, r.width + 4)}px`;
          box.style.height = `${Math.max(0, r.height + 4)}px`;
          label.style.display = "block";
          label.textContent = anchorLabel(anchor);
          const top = r.top > 34 ? r.top - 30 : r.bottom + 8;
          label.style.left = `${Math.min(window.innerWidth - 120, Math.max(8, r.left))}px`;
          label.style.top = `${Math.max(5, top)}px`;
        };

        const onClick = (event) => {
          const el = document.elementFromPoint(event.clientX, event.clientY);
          if (!el || el === document.documentElement || el === document.body || el.closest?.("[data-mesh-transfer-ui], .mesh-sheet-layer")) return;
          const anchor = deriveAnchor(el, stateRef.current);
          if (!anchor) return;
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          const draft = { anchor, snapshot: snapshotFor(anchor, stateRef.current) };
          cleanup();
          pickRef.current?.(draft);
        };

        const onKey = (event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            cleanup();
            cancelRef.current?.();
          }
        };

        cancel.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          cleanup();
          cancelRef.current?.();
        });

        document.addEventListener("mousemove", onMove, true);
        document.addEventListener("click", onClick, true);
        document.addEventListener("keydown", onKey, true);
        return cleanup;
      }, [active]);

      return null;
    }

    function TransferComposer({ draft, state, sessionId, onClose, onSend }) {
      const anchor = draft && draft.anchor;
      const snapshot = draft && draft.snapshot;
      const selfMachine = (state && state.self && state.self.machine) || "";
      const meshTarget = anchor && anchor.machine && anchor.machine !== selfMachine ? anchor.machine : "";
      const peerOnline = !snapshot || !snapshot.peer || snapshot.peer.online !== false;
      const targets = [
        { id: "agent", label: "当前会话", hint: sessionId ? "注入当前对话" : "没有当前会话", icon: "send", disabled: !sessionId },
        meshTarget ? { id: "mesh", label: meshTarget, hint: peerOnline ? "作为任务派发" : "对端离线", icon: "globe", disabled: !peerOnline } : null,
        { id: "clipboard", label: "剪贴板", hint: "复制 Markdown", icon: "copy", disabled: false },
      ].filter(Boolean);
      const defaultRoute = meshTarget && peerOnline ? "mesh" : sessionId ? "agent" : "clipboard";
      const initialRoute = draft && draft.route && targets.some((item) => item.id === draft.route && !item.disabled)
        ? draft.route
        : defaultRoute;
      const [route, setRoute] = react.useState(initialRoute);
      const [intent, setIntent] = react.useState((draft && draft.intent) || "");
      const [busy, setBusy] = react.useState(false);
      const [error, setError] = react.useState("");
      const taRef = react.useRef(null);

      react.useEffect(() => {
        const timer = setTimeout(() => taRef.current && taRef.current.focus(), 80);
        const onKey = (event) => {
          if (event.key === "Escape") onClose();
        };
        document.addEventListener("keydown", onKey);
        return () => {
          clearTimeout(timer);
          document.removeEventListener("keydown", onKey);
        };
      }, [onClose]);

      if (!draft || !anchor) return null;

      const send = async () => {
        if (busy) return;
        const target = targets.find((item) => item.id === route);
        if (!target || target.disabled) return;
        setBusy(true);
        setError("");
        try {
          await onSend(route, intent.trim());
        } catch (err) {
          setError(String((err && err.message) || err));
        } finally {
          setBusy(false);
        }
      };

      const previewRecord = {
        id: "预览",
        route,
        thread: "transfer:预览",
        anchor,
        snapshot,
        intent,
      };

      return h(
        "div",
        {
          className: "mesh-sheet-layer is-open",
          "data-mesh-transfer-ui": "",
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) onClose();
          },
        },
        h(
          "div",
          { className: "mesh-sheet mesh-transfer-sheet", role: "dialog", "aria-modal": "true", "aria-label": "锚定传输" },
          h(
            "div",
            { className: "mesh-sheet-head" },
            h("span", { className: "mesh-detail-avatar" }, h(Icon, { name: "send", size: 17 })),
            h(
              "div",
              { className: "mesh-sheet-title" },
              h("div", { className: "mesh-sheet-eyebrow" }, "锚定传输"),
              h("div", { className: "mesh-sheet-name" }, anchorLabel(anchor)),
              h(
                "div",
                { className: "mesh-meta" },
                h("span", { className: "mesh-transfer-kind" }, anchorKindLabel(anchor)),
                anchor.view ? h("span", { className: "mesh-address" }, `view:${anchor.view}`) : null,
                snapshot && snapshot.peer ? h(Status, { kind: snapshot.peer.online ? "ok" : "idle" }, snapshot.peer.online ? "对端在线" : "对端离线") : null,
              ),
            ),
            h(IconButton, { icon: "close", label: "关闭", onClick: onClose }),
          ),
          h(
            "div",
            { className: "mesh-sheet-body" },
            h(
              "div",
              { className: "mesh-transfer-anchor" },
              h("span", { className: "mesh-transfer-kind" }, anchorKindLabel(anchor)),
              h("div", { className: "mesh-transfer-text" }, anchor.text || "（这个元素没有可见文字）"),
              anchor.selector ? h("div", { className: "mesh-transfer-sel" }, anchor.selector) : null,
            ),
            h(
              "div",
              { className: "mesh-transfer-targets" },
              h("div", { className: "mesh-field-label" }, "发到"),
              targets.map((item) =>
                h(
                  "button",
                  {
                    key: item.id,
                    type: "button",
                    className: cls("mesh-transfer-target", route === item.id && "is-active"),
                    disabled: item.disabled,
                    onClick: () => setRoute(item.id),
                    title: item.hint,
                  },
                  h(Icon, { name: item.icon, size: 14 }),
                  h("span", { className: "mesh-transfer-target-main" }, item.label),
                  h("span", { className: "mesh-transfer-target-hint" }, item.hint),
                ),
              ),
            ),
            h(
              Field,
              { label: "一句话意图（可选）", hint: "只写你要对方做什么；指到的对象和现场由锚点携带。" },
              h("textarea", {
                ref: taRef,
                className: "mesh-textarea",
                rows: 3,
                value: intent,
                placeholder: "例如：显存信息过期了，重新探一下；或：这个卡片间距不对，和上面那行对齐。",
                onChange: (event) => setIntent(event.target.value),
                onKeyDown: (event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    event.preventDefault();
                    send();
                  }
                },
              }),
            ),
            h(
              "details",
              { className: "mesh-transfer-preview" },
              h("summary", null, "查看将发送的内容"),
              h("pre", null, transferPrompt(previewRecord)),
            ),
            error ? h("div", { className: "mesh-sheet-error" }, error) : null,
          ),
          h(
            "div",
            { className: "mesh-sheet-foot" },
            h(
              "div",
              { style: { display: "flex", gap: 8, justifyContent: "flex-end", alignItems: "center" } },
              h("span", { className: "mesh-hint", style: { marginRight: "auto" } }, "⌘/Ctrl + Enter 发送"),
              h(Button, { variant: "ghost", onClick: onClose }, "取消"),
              h(Button, { variant: "primary", icon: "send", loading: busy, disabled: busy, onClick: send }, busy ? "发送中…" : "发送"),
            ),
          ),
        ),
      );
    }

    /** 是不是 Electron 桌面壳（macOS 交通灯压着左上角，顶栏要让位）。 */
    const DESKTOP_SHELL = (() => {
      try {
        return /Electron/i.test(String(navigator.userAgent || ""));
      } catch {
        return false;
      }
    })();

    /**
     * 交给系统浏览器打开（面板右上角那个「在浏览器打开」）。
     *
     * DSH Desktop 的主窗口把 `window.open(http/https)` 接到 `shell.openExternal`
     * （app.asar/lib/main.js 的 setWindowOpenHandler），所以桌面端这一句就是
     * "在默认浏览器里打开" —— 面板真卡住时的逃生口。
     */
    function openExternal(url) {
      if (!url) return;
      try {
        window.open(url, "_blank");
      } catch {
        /* 被弹窗拦截就只能靠用户手动点一次 */
      }
    }

    /**
     * 对端 DSH Web 的应用内面板。
     *
     * 承载方式是同源 iframe —— 指向**本机**的一个回环反代端口（宿主起的），所以这里
     * 不需要 token、不受对端 cookie SameSite 限制。
     *
     * 试过用 Electron 的 `<webview>` 换独立进程，实测在 DSH Desktop 里**是死的**：
     * 元素注册了、能建、能进 DOM、有尺寸，但 `dom-ready` 永不触发、
     * `getWebContentsId()` 抛 "must be attached to the DOM"、CDP 里看不到 guest
     * target —— 面板就是整块白屏（2026-11-28 用 --remote-debugging-port 实测）。
     * 而 iframe 在这台机器上本身就是独立渲染进程（实测两个 renderer），对端
     * 13.4MB 加载期间主线程 ping 稳定 0–5ms。所以老老实实用 iframe；
     * 真要逃命用右上角「在系统浏览器里打开」。
     */
    function WebPanel({ panel, onClose, onReload, onOpenExternal }) {
      if (!panel) return null;
      const ready = panel.state === "ready";
      const name = panel.name || "对端";
      return h(
        "div",
        {
          className: cls("mesh-web-layer", DESKTOP_SHELL && "is-desktop"),
          role: "dialog",
          "aria-modal": "true",
          "aria-label": `${name} 的 DSH Web`,
          "data-mesh-view": "web",
          // 收起来的面板只隐藏、不卸载：卸载会销毁 iframe，对端页面要重新加载，
          // 会话状态和滚动位置全丢。宿主侧同时保留代理宽限期，两边配套。
          style: panel.hidden ? { display: "none" } : undefined,
        },
        h(
          "div",
          { className: "mesh-web-bar" },
          h(
            "button",
            { type: "button", className: "mesh-panel-back", onClick: onClose, "aria-label": "关闭面板" },
            h(Icon, { name: "back", size: 14 }),
            h("span", null, "返回"),
          ),
          h("span", { className: "mesh-web-mark", "aria-hidden": "true" }, h(DshMark, { size: 16 })),
          h(
            "span",
            { className: "mesh-web-title", title: panel.remote || "" },
            name,
            h("span", { className: "mesh-web-sub" }, " · DSH Web"),
          ),
          h(IconButton, { icon: "arrowOut", label: "在系统浏览器里打开", onClick: () => onOpenExternal && onOpenExternal() }),
          h(IconButton, { icon: "refresh", label: "重新加载面板", onClick: onReload }),
          // 右上角关闭：左侧「返回」在 macOS 壳里靠近交通灯，万一被原生按钮
          // 吃掉点击，这里永远点得到。
          h(IconButton, { icon: "close", label: "关闭面板", onClick: onClose }),
        ),
        !ready
          ? h(
              "div",
              { className: "mesh-web-status" },
              h("span", { className: "mesh-spinner" }),
              h("span", null, "正在起回环代理…"),
            )
          : null,
        ready && panel.hasSession === false
          ? h(
              "div",
              { className: "mesh-web-status is-warn" },
              h(Icon, { name: "alert", size: 14 }),
              h("span", null, panel.note || "对端没给出可用 token，面板可能停在登录页。"),
            )
          : null,
        ready
          ? h("iframe", {
              key: panel.reloadKey || 0,
              className: "mesh-web-frame",
              src: panel.url,
              title: `${name} 的 DSH Web`,
              // 对端界面里要用剪贴板（复制命令/日志），别让它被静默拒绝。
              allow: "clipboard-read; clipboard-write; fullscreen",
              // 不能是 no-referrer：宿主把界面挂在 dsh-app:// 上时，这个回环端口
              // 在 iframe 里是第三方上下文，门禁 cookie 可能被拦；代理靠 Referer
              // 里的 ?k=<nonce> 兜底，清掉 Referer 就等于把兜底也清了。
              referrerPolicy: "strict-origin-when-cross-origin",
            })
          : null,
      );
    }

    // ─────────────────────── 常驻 Web 面板层 ───────────────────────

    /** 空闲多久拆掉面板（毫秒）；localStorage 写 mesh.webPanelIdleMs = 0 表示「收起即拆」。 */
    const WEB_PANEL_IDLE_KEY = "mesh.webPanelIdleMs";
    const WEB_PANEL_IDLE_DEFAULT = 10 * 60 * 1000;
    /** 可见期间的心跳上限：面板开着就定期把宿主的宽限期续上（见 startBeat）。 */
    const WEB_PANEL_HEARTBEAT_MAX = 4 * 60 * 1000;

    function readWebPanelIdleMs() {
      try {
        const raw = window.localStorage.getItem(WEB_PANEL_IDLE_KEY);
        // 注意：没设置时 getItem 返回 null，而 Number(null) === 0 —— 直接 Number()
        // 会把「没配置」读成「收起即拆」，于是每次 hide() 立刻销毁 iframe，秒切失效。
        if (raw !== null && String(raw).trim() !== "") {
          const ms = Number(raw);
          if (Number.isFinite(ms) && ms >= 0) return ms;
        }
      } catch {
        /* 没有 localStorage（隐私模式 / 非浏览器宿主）：用默认值 */
      }
      return WEB_PANEL_IDLE_DEFAULT;
    }

    /** 让宿主回收这块面板的回环反代与 tailnet 出站流（keepalive：页面正在关也发得出去）。 */
    function closePeerPanel(peer, force) {
      if (!peer || typeof fetch !== "function") return;
      try {
        fetch(`${API}/web-panel/close`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(force ? { peer, force: true } : { peer }),
          keepalive: true,
        }).catch(() => {});
      } catch {
        /* 尽力而为：宿主自己的空闲 sweep 会兜底回收 */
      }
    }

    /**
     * 常驻 Web 面板层：对端 DSH Web 的 iframe 挂在 document.body 上，
     * **不随 MeshApp 卸载**。
     *
     * 为什么必须搬出来：main 这个 slot 是 keyed 渲染（dsh-client-ui-layout），
     * activePanelId 一旦离开 mesh（点侧栏任何一个会话、切别的面板、换 workspace），
     * MeshApp 就整棵卸载，组件里的 iframe 跟着销毁、对端页面从头重载 —— 而宿主
     * 那边的回环反代明明还在 10 分钟宽限期里。iframe 的寿命不能挂在一个会被卸载
     * 的组件上。
     *
     * 时效销毁（三层，缺一不可）：
     *   1. 收起（面板「返回」或 MeshApp 被卸载）→ 只 display:none，iframe、对端
     *      会话、滚动位置全留着；IDLE_MS 内再打开就是原样显示（不请求宿主、不重建
     *      iframe）—— 这才是「秒切」；
     *   2. 空闲超过 IDLE_MS（默认 10 分钟，与宿主 WEB_PANEL_IDLE_MS 对齐）→ 卸载
     *      iframe + force-close 宿主反代，不留孤儿端口和 tailnet 出站流；
     *   3. 页面 pagehide → 尽力 force-close（keepalive），双保险。
     */
    function createWebPanelLayer() {
      let hostEl = null; // body 级容器
      let root = null; // 独立 React root：与 MeshApp 的生命周期无关
      let timer = null; // 空闲销毁计时器
      let beat = null; // 可见期间的心跳计时器
      let beatMiss = 0; // 连续失败次数（对端短暂掉出发现列表时别一击必杀）
      let beatOverride = 0; // 仅自测用：覆盖心跳间隔
      let panel = null; // 当前面板；null = 没有 iframe
      let hooks = null; // { push, fallback }：MeshApp 挂载时注册，卸载即清空
      let pagehideBound = false;
      let escBound = false; // Esc 监听只挂一次

      const keyOf = (peer) => (peer && (peer.machine || peer.id)) || "";
      const nameOf = (peer) => (peer && (peer.machine || peer.id)) || "对端";

      function ensureHost() {
        if (hostEl !== null) return true;
        if (typeof document === "undefined" || !document.body) return false;
        // Esc 关面板：顶栏被交通灯挡住 / 面板全屏时的逃生口。
        if (!escBound) {
          escBound = true;
          document.addEventListener("keydown", (event) => {
            if (event.key !== "Escape") return;
            if (panel === null || panel.hidden) return;
            event.stopPropagation();
            hide();
          }, true);
        }
        hostEl = document.createElement("div");
        hostEl.className = "mesh-web-hosted";
        document.body.appendChild(hostEl);
        root = require("react-dom/client").createRoot(hostEl);
        if (!pagehideBound) {
          pagehideBound = true;
          window.addEventListener("pagehide", () => {
            // 页面要走了：先把 iframe 的引用扔掉，再尽力让宿主立刻回收。
            const key = panel ? panel.key : "";
            panel = null;
            if (key) closePeerPanel(key, true);
          });
        }
        return true;
      }

      function paint() {
        if (root === null) return;
        root.render(h(WebPanel, { panel, onClose: hide, onReload: reload, onOpenExternal: () => openExternal(panel && panel.url) }));
      }

      function clearTimer() {
        if (timer === null) return;
        clearTimeout(timer);
        timer = null;
      }

      function startIdleTimer() {
        clearTimer();
        // 现读而不是插件加载时读一次：改 mesh.webPanelIdleMs 不用重载界面。
        const idleMs = readWebPanelIdleMs();
        if (!(idleMs > 0)) {
          destroy();
          return;
        }
        timer = setTimeout(() => {
          timer = null;
          destroy();
        }, idleMs);
      }

      /** 心跳间隔：取宽限期的一半，夹在 15s–4min 之间（后台标签页的定时器会被节流）。 */
      function beatInterval() {
        if (beatOverride > 0) return beatOverride;
        const idleMs = readWebPanelIdleMs();
        const half = idleMs > 0 ? idleMs / 2 : WEB_PANEL_HEARTBEAT_MAX;
        return Math.max(15 * 1000, Math.min(WEB_PANEL_HEARTBEAT_MAX, half));
      }

      function clearBeat() {
        if (beat === null) return;
        clearInterval(beat);
        beat = null;
      }

      function startBeat() {
        clearBeat();
        beatMiss = 0;
        beat = setInterval(() => {
          void ensureAlive();
        }, beatInterval());
      }

      /**
       * 续命 + 自愈。
       *
       * 宿主的回收按 lastUsedAt 的「空闲 10 分钟」算，它不知道面板是不是正开在
       * 屏幕上 —— 只在打开那一刻刷新的话，一直开着的面板会在第 10 分钟被
       * sweep 掉反代（画面还在，后续请求开始失败）。所以可见期间定期打一次
       * /web-panel：命中复用分支只刷新 lastUsedAt，不重建、不换端口。
       *
       * 顺便自愈：如果反代真被回收后重建过，返回的地址会变，这里把 iframe
       * 指过去（页面重载一次），而不是让用户对着一个死地址。
       */
      async function ensureAlive() {
        if (panel === null || panel.state !== "ready") return;
        const key = panel.key;
        const url = panel.url;
        let r = null;
        try {
          r = await api("/web-panel", { peer: key });
        } catch {
          return; // 网络抖动不算失效，下一次心跳再试
        }
        if (panel === null || panel.key !== key || panel.state !== "ready") return;
        if (r && r.ok === true && typeof r.url === "string") {
          beatMiss = 0;
          if (r.url === url) return;
          panel = { ...panel, url: r.url, remote: r.remote || panel.remote, reloadKey: (panel.reloadKey || 0) + 1 };
          paint();
          notify("info", "宿主那边的反代被回收过，已重新建连并重载页面。");
          return;
        }
        // 对端可能只是短暂掉出发现列表（peers 有 TTL）：连续两次问不到才判死。
        beatMiss += 1;
        if (beatMiss < 2) return;
        destroy();
        notify("warn", "这块面板的反代已被宿主收回，请重新打开。");
      }

      function notify(kind, text) {
        try {
          if (hooks && typeof hooks.push === "function") hooks.push(kind, text);
        } catch {
          /* toast 只是提示，失败不影响面板 */
        }
      }

      /** 拆掉 iframe 并让宿主回收反代：空闲到期、插件卸载、换设备都走这里。 */
      function destroy() {
        clearTimer();
        clearBeat();
        const key = panel ? panel.key : "";
        panel = null;
        if (root !== null) {
          try {
            root.unmount();
          } catch {
            /* 已经不在渲染树里也无所谓 */
          }
          root = null;
        }
        if (hostEl !== null && hostEl.parentNode) hostEl.parentNode.removeChild(hostEl);
        hostEl = null;
        if (key) closePeerPanel(key, true);
      }

      /** 收起：只隐藏。iframe 与对端会话留着，等 IDLE_MS 到期才真拆。 */
      function hide() {
        if (panel === null || panel.hidden) return;
        clearBeat();
        panel = { ...panel, hidden: true, hiddenAt: Date.now() };
        paint();
        startIdleTimer();
      }

      /** 重载同一个地址（对端重启过、iframe 白屏时用），不动宿主反代。 */
      function reload() {
        if (panel === null || !panel.url) return;
        clearTimer();
        panel = { ...panel, state: "ready", hidden: false, hiddenAt: 0, reloadKey: (panel.reloadKey || 0) + 1 };
        paint();
        startBeat();
      }

      async function open(peer, opts) {
        const force = !!(opts && opts.force);
        const key = keyOf(peer);
        if (!key) return;
        if (!ensureHost()) {
          notify("error", "当前宿主没有可用的 document.body，打不开应用内面板。");
          return;
        }
        // 快路：同一台设备、iframe 还活着（IDLE_MS 内）→ 直接显示，不请求宿主、
        // 不重建 iframe。页面状态、滚动位置、对端会话原样都在。
        if (panel !== null && panel.key === key && panel.state === "ready") {
          clearTimer();
          if (force) {
            reload();
            return;
          }
          panel = { ...panel, peer, name: nameOf(peer), hidden: false, hiddenAt: 0 };
          paint();
          startBeat();
          // 收起过一段时间的（接近宽限期）从这一刻起续命，别刚打开就被宿主 sweep。
          void ensureAlive();
          return;
        }
        // 换设备：旧面板的反代先还给宿主，别留一个孤儿端口。
        if (panel !== null && panel.key !== key) closePeerPanel(panel.key, true);
        clearTimer();
        panel = {
          key,
          peer,
          name: nameOf(peer),
          state: "loading",
          url: "",
          remote: "",
          hasSession: true,
          note: "",
          hidden: false,
          hiddenAt: 0,
          reloadKey: 0,
        };
        paint();
        let r = null;
        try {
          r = await api("/web-panel", { peer: key });
        } catch (error) {
          r = { ok: false, error: String((error && error.message) || error) };
        }
        // 期间被收起并到期拆掉、或又换了设备：这次响应作废。
        if (panel === null || panel.key !== key || panel.state !== "loading") return;
        if (r && r.ok === true && typeof r.url === "string") {
          panel = {
            ...panel,
            state: "ready",
            url: r.url,
            remote: r.remote || "",
            hasSession: r.hasSession !== false,
            note: r.note || "",
            hidden: false,
            reloadKey: 0,
          };
          paint();
          startBeat();
          if (panel.hasSession === false) {
            notify("warn", `${panel.name} 那边没给出可用 token，面板可能停在登录页。`);
          }
          return;
        }
        const detail = (r && r.error) || "未知原因";
        panel = null;
        paint();
        notify("warn", `应用内面板起不来（${detail}），改用外部方式打开。`);
        try {
          if (hooks && typeof hooks.fallback === "function") await hooks.fallback(peer);
        } catch (error) {
          notify("error", `外部方式也打不开：${String((error && error.message) || error)}`);
        }
      }

      return {
        open,
        hide,
        reload,
        /** 当前面板的只读快照（不把 live 引用交给外部）。 */
        current: () =>
          panel === null
            ? null
            : { key: panel.key, name: panel.name, hidden: !!panel.hidden, hasSession: panel.hasSession !== false },
        /** MeshApp 挂载时注册 toast / 兜底打开；卸载时清空。 */
        setHooks: (next) => {
          hooks = next || null;
        },
        clearHooks: () => {
          hooks = null;
        },
        /** 插件被卸载/热更：拆干净，别在 body 上留一个 iframe。 */
        dispose: () => {
          hooks = null;
          destroy();
        },
        /** 仅供自测：面板是否处于「iframe 活着」的状态。 */
        __alive: () => panel !== null && panel.state === "ready",
        /** 仅供自测：覆盖心跳间隔（0 = 恢复自动）。 */
        __setHeartbeatMs: (ms) => {
          beatOverride = Number(ms) > 0 ? Number(ms) : 0;
          if (panel !== null && !panel.hidden) startBeat();
        },
      };
    }

    const webPanelLayer = createWebPanelLayer();

    /** 去掉终端控制序列：没有 xterm 时，把 ANSI 转义剥掉才不会满屏乱码。 */
    function stripAnsi(text) {
      return String(text)
        .replace(/\u001b\][^\u0007]*\u0007/g, "")
        .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
        .replace(/\r(?!\n)/g, "");
    }

    /**
     * 应用内 SSH 终端。
     *
     * 传输走同源 WebSocket（/mesh/api/ssh/ws），SSH 本身由本机宿主发起；
     * 这里只是个"哑终端"：输出按行渲染、输入整行发送，另给 Ctrl+C / Tab 两个键。
     * 没做完整 VT100（没有 xterm 依赖），够用来跑命令、看日志。
     */
    function SshPanel({ peer, onClose }) {
      const machine = (peer && peer.machine) || "";
      const [phase, setPhase] = react.useState("form");
      const [username, setUsername] = react.useState("");
      const [password, setPassword] = react.useState("");
      // SSH 端口：默认 22，可改（对端 sshd 不一定在 22 上，比如手机侧是 8022）
      const [port, setPort] = react.useState("22");
      const [hasKey, setHasKey] = react.useState(false);
      // 密钥属于哪个用户名：换了用户名就不能再拿它去认证（否则只会得到认证失败）
      const [keyUser, setKeyUser] = react.useState("");
      // 密钥失效时不至于卡死：允许手动切回密码登录
      const [forcePassword, setForcePassword] = react.useState(false);
      const [output, setOutput] = react.useState("");
      const [line, setLine] = react.useState("");
      const [error, setError] = react.useState("");
      const wsRef = react.useRef(null);
      const idRef = react.useRef("");
      const outRef = react.useRef(null);
      // 自动连接的标记：同一台设备只自动试一次，失败了就停在表单上等人操作
      const autoRef = react.useRef("");
      // 上一次连接用的是密钥还是密码：失败时据此决定要不要直接把密码框摊开
      const usedKeyRef = react.useRef(false);

      // 点开面板就先连：这台设备已经记住用户名、且公钥已确认部署时，不需要再看表单。
      // 连不上才退回表单——错误会一起显示，并给「改用密码连接」的入口。
      react.useEffect(() => {
        let alive = true;
        autoRef.current = "";
        api("/ssh/known", { machine })
          .then((r) => {
            if (!alive || !r || !r.ok) return;
            if (r.username) {
              setUsername(r.username);
              setKeyUser(r.username);
            }
            if (r.hasKey) setHasKey(true);
            // 记住上次用过的端口，下次连同一台设备不用重填
            if (Number(r.port) > 0) setPort(String(r.port));
            if (r.username && r.hasKey && autoRef.current !== machine) {
              autoRef.current = machine;
              // 用 known 里的值显式传参：此刻 setUsername/setPort 还没落地
              connect({
                username: r.username,
                port: Number(r.port) > 0 ? Number(r.port) : 22,
                useKey: true,
              });
            }
          })
          .catch(() => {});
        return () => {
          alive = false;
        };
      }, [machine]);

      react.useEffect(() => {
        const el = outRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }, [output]);

      const closeSocket = () => {
        try {
          wsRef.current?.close();
        } catch {
          /* 已关 */
        }
        wsRef.current = null;
        idRef.current = "";
      };

      react.useEffect(() => () => closeSocket(), []);

      const connect = (next) => {
        // next 允许"自动连接"直接给定参数：那一刻 state 还没落地（setState 是异步的），
        // 靠 state 读到的还是空用户名/默认端口。
        const opts = next || {};
        const wantUser = String(opts.username ?? username).trim();
        const wantPort = Number(opts.port ?? port) > 0 ? Number(opts.port ?? port) : 22;
        const wantPassword = opts.password ?? password;
        const wantKey = opts.useKey ?? (keyApplies && !forcePassword);
        usedKeyRef.current = wantKey;
        setError("");
        setOutput("");
        setPhase("connecting");
        let ws;
        try {
          const base = new URL("/mesh/api/ssh/ws", transportBase());
          base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
          ws = new WebSocket(base.href);
        } catch (e) {
          setError(String(e && e.message ? e.message : e));
          setPhase("error");
          return;
        }
        wsRef.current = ws;
        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              type: "open",
              machine,
              host: peer.host || "",
              port: wantPort,
              username: wantUser,
              password: wantKey ? "" : wantPassword,
              cols: 100,
              rows: 30,
            }),
          );
        };
        ws.onmessage = (event) => {
          let msg;
          try {
            msg = JSON.parse(event.data);
          } catch {
            return;
          }
          if (msg.type === "ready") {
            idRef.current = msg.id;
            setPhase("open");
            if (msg.buffer) setOutput(stripAnsi(msg.buffer));
            return;
          }
          if (msg.type === "data") {
            setOutput((prev) => (prev + stripAnsi(msg.data)).slice(-200000));
            return;
          }
          if (msg.type === "exit") {
            setPhase("closed");
            return;
          }
          if (msg.type === "error") {
            setError(String(msg.message || "未知错误"));
            setPhase("error");
            // 这次是拿密钥试的，既然失败就直接把密码框展开，不用再点一次「改用密码连接」
            if (usedKeyRef.current) setForcePassword(true);
          }
        };
        ws.onerror = () => {
          setError("连接通道错误（WebSocket）");
          setPhase("error");
          if (usedKeyRef.current) setForcePassword(true);
        };
        ws.onclose = () => {
          setPhase((prev) => (prev === "error" ? prev : "closed"));
        };
      };

      const sendInput = (data) => {
        const ws = wsRef.current;
        if (!ws || ws.readyState !== 1 || !idRef.current) return;
        ws.send(JSON.stringify({ type: "input", id: idRef.current, data }));
      };

      const submit = (event) => {
        event.preventDefault();
        if (!line.trim()) return;
        sendInput(line + "\r");
        setLine("");
      };

      const disconnect = () => {
        const id = idRef.current;
        if (id) sendInput.call(null, ""); // 占位，避免 eslint 抱怨
        try {
          if (id) wsRef.current?.send(JSON.stringify({ type: "close", id }));
        } catch {
          /* 忽略 */
        }
        closeSocket();
        onClose();
      };

      const keyApplies = hasKey && keyUser !== "" && username.trim() === keyUser;
      const name = machine || "对端";
      return h(
        "div",
        { className: "mesh-web-layer", role: "dialog", "aria-modal": "true", "aria-label": `${name} 的 SSH 终端` },
        h(
          "div",
          { className: "mesh-web-bar" },
          h("button", { type: "button", className: "mesh-panel-back", onClick: disconnect }, h(Icon, { name: "back", size: 14 }), h("span", null, "返回")),
          h("span", { className: "mesh-web-title" }, name, h("span", { className: "mesh-web-sub" }, " · SSH")),
          phase === "open"
            ? h(IconButton, { icon: "close", label: "断开连接", onClick: disconnect })
            : null,
        ),
        phase === "form" || phase === "connecting" || phase === "error"
          ? h(
              "div",
              { className: "mesh-ssh-form" },
              h(
                "div",
                { className: "mesh-ssh-note" },
                keyApplies && !forcePassword
                  ? "已部署本机公钥，直接连接即可（免密）。"
                  : forcePassword && hasKey
                    ? "密钥登录没通过；输入密码登录后会重新部署本机公钥，下次恢复免密。"
                    : hasKey
                      ? `公钥属于 ${keyUser}；当前用户名不同，请输入密码。`
                      : "首次连接需要用户名和密码；成功后会自动把本机公钥写到对端，之后免密。",
              ),
              h("label", { className: "mesh-ssh-field" }, h("span", null, "用户名"), h("input", { value: username, onChange: (e) => setUsername(e.target.value), autoCapitalize: "none", spellCheck: false })),
              h(
                "label",
                { className: "mesh-ssh-field" },
                h("span", null, "端口"),
                h("input", {
                  value: port,
                  inputMode: "numeric",
                  autoCapitalize: "none",
                  spellCheck: false,
                  placeholder: "22",
                  onChange: (e) => setPort(e.target.value.replace(/[^0-9]/g, "")),
                }),
              ),
              keyApplies && !forcePassword
                ? null
                : h("label", { className: "mesh-ssh-field" }, h("span", null, "密码"), h("input", { type: "password", value: password, onChange: (e) => setPassword(e.target.value) })),
              keyApplies && !forcePassword && (phase === "error" || phase === "form")
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "mesh-ssh-key",
                      onClick: () => {
                        setForcePassword(true);
                        setError("");
                        setPhase("form");
                      },
                    },
                    "改用密码连接",
                  )
                : null,
              error ? h("div", { className: "mesh-ssh-error" }, error) : null,
              h(
                Button,
                { variant: "primary", onClick: connect, disabled: !username.trim() || phase === "connecting" },
                phase === "connecting" ? "连接中…" : "连接",
              ),
            )
          : null,
        phase === "open" || phase === "closed"
          ? h(
              react.Fragment,
              null,
              h("pre", { className: "mesh-ssh-out", ref: outRef }, output || "已连接，等输出…"),
              phase === "closed" ? h("div", { className: "mesh-ssh-note" }, "会话已结束") : null,
              h(
                "form",
                { className: "mesh-ssh-inputrow", onSubmit: submit },
                h("input", { value: line, onChange: (e) => setLine(e.target.value), placeholder: "输入命令，回车执行", autoCapitalize: "none", spellCheck: false }),
                h("button", { type: "button", className: "mesh-ssh-key", onClick: () => sendInput("\u0003") }, "Ctrl-C"),
                h("button", { type: "button", className: "mesh-ssh-key", onClick: () => sendInput("\t") }, "Tab"),
                h("button", { type: "submit", className: "mesh-ssh-send" }, "发送"),
              ),
            )
          : null,
      );
    }

    function TransferLog({ items, onClose, onRetry, onLocate, onCopy }) {
      return h(
        "div",
        {
          className: "mesh-sheet-layer is-open",
          "data-mesh-transfer-ui": "",
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) onClose();
          },
        },
        h(
          "div",
          { className: "mesh-sheet mesh-transfer-log-sheet", role: "dialog", "aria-modal": "true", "aria-label": "传输记录" },
          h(
            "div",
            { className: "mesh-sheet-head" },
            h("span", { className: "mesh-detail-avatar" }, h(Icon, { name: "clock", size: 17 })),
            h(
              "div",
              { className: "mesh-sheet-title" },
              h("div", { className: "mesh-sheet-eyebrow" }, "传输记录"),
              h("div", { className: "mesh-sheet-name" }, `最近 ${items.length} 条`),
              h("div", { className: "mesh-meta" }, "只存在本机浏览器；重试会从原锚点重新生成同一份上下文。"),
            ),
            h(IconButton, { icon: "close", label: "关闭", onClick: onClose }),
          ),
          h(
            "div",
            { className: "mesh-sheet-body" },
            items.length === 0
              ? h(EmptyState, { icon: "send", title: "还没有传输记录" }, "在 Mesh 里点右上角的发送图标，指一个设备、任务、能力或设置，写下意图发出去。")
              : h(
                  "div",
                  { className: "mesh-transfer-log" },
                  items.map((item) => {
                    const status = transferStatusMeta(item.status);
                    const canRetry = item.status === "failed" || item.status === "sent";
                    return h(
                      "div",
                      { key: item.id, className: "mesh-transfer-log-row" },
                      h(Status, { kind: status.kind }, status.label),
                      h(
                        "div",
                        { className: "mesh-transfer-log-main" },
                        h(
                          "div",
                          { className: "mesh-transfer-log-top" },
                          h("b", null, transferRouteLabel(item.route, item)),
                          h("span", { className: "mesh-transfer-log-time" }, ago(item.at, Date.now())),
                        ),
                        h("div", { className: "mesh-transfer-log-anchor" }, anchorLabel(item.anchor)),
                        item.intent ? h("div", { className: "mesh-transfer-log-intent" }, item.intent) : null,
                        item.error ? h("div", { className: "mesh-transfer-log-error" }, item.error) : null,
                      ),
                      h(
                        "div",
                        { className: "mesh-transfer-log-actions" },
                        h(Button, { variant: "ghost", size: "sm", onClick: () => onLocate(item) }, "定位"),
                        canRetry ? h(Button, { variant: "ghost", size: "sm", onClick: () => onRetry(item) }, "重试") : null,
                        h(Button, { variant: "ghost", size: "sm", icon: "copy", onClick: () => onCopy(item) }, "复制"),
                      ),
                    );
                  }),
                ),
          ),
          h(
            "div",
            { className: "mesh-sheet-foot" },
            h(
              "div",
              { style: { display: "flex", justifyContent: "flex-end" } },
              h(Button, { variant: "secondary", onClick: onClose }, "关闭"),
            ),
          ),
        ),
      );
    }

    // ─────────────────────── 任务 ───────────────────────

    const TASK_STATUS = {
      delivered: ["已送达", "ok"],
      failed: ["派发失败", "err"],
      "pairing-mismatch": ["配对不一致", "err"],
      accepted: ["已接收", "ok"],
      throttled: ["已限速", "warn"],
      "noted-only": ["仅记录", "idle"],
      "stored-only": ["已存收件箱", "idle"],
      busy: ["忙碌 · 已排队", "warn"],
      "queued-for-session": ["已排队", "idle"],
      dispatched: ["已派发", "ok"],
      "queued-lost": ["排队丢失", "err"],
      "dispatch-failed": ["派发失败", "err"],
      // 信任闸门：发出去的还在等对端点「允许」，收到的等本机点「允许」
      "awaiting-approval": ["等对端确认", "warn"],
      "needs-approval": ["待本机确认", "warn"],
      rejected: ["已拒绝", "err"],
    };

    function taskList(state) {
      const inbound = (state && Array.isArray(state.inbound) ? state.inbound : []).map((t, i) => ({
        key: `in-${t.id}-${i}`,
        dir: "in",
        id: t.id,
        // 入站记录的 from 形如「机器名/用户」，而设备行的 machine 只有机器名 ——
        // 之前直接拿 from 当 peer 去和 machine 比较，永远不相等，于是「最近任务」
        // 永远是空的（真机反馈 #1）。优先用 fromMachine，回退时再去掉 /user 后缀。
        peer: t.fromMachine || String(t.from || "").split("/")[0] || "未知设备",
        at: tsOf(t.receivedAt),
        text: String(t.task || ""),
        thread: t.thread || "",
        status: t.status || "accepted",
        raw: t,
      }));
      const outbound = (state && Array.isArray(state.outbound) ? state.outbound : []).map((t, i) => ({
        key: `out-${t.id}-${i}`,
        dir: "out",
        id: t.id,
        peer: t.toMachine || "未知设备",
        at: tsOf(t.at),
        text: String(t.task || ""),
        thread: t.thread || "",
        status: t.ok
          ? t.remoteStatus === "needs-approval"
            ? "awaiting-approval"
            : "delivered"
          : t.status === 403
            ? "pairing-mismatch"
            : "failed",
        raw: t,
      }));
      return [...inbound, ...outbound].sort((a, b) => b.at - a.at);
    }

    function taskMeta(task) {
      if (task.dir === "in" && task.status === "dispatched") return { label: "已交给本机", kind: "ok" };
      const m = TASK_STATUS[task.status] || [String(task.status || "未知"), "idle"];
      return { label: m[0], kind: m[1] };
    }

    function TaskRow({ task, active, onSelect, now, index }) {
      const meta = taskMeta(task);
      return h(
        "button",
        {
          type: "button",
          className: cls("mesh-task-row", active && "is-active"),
          onClick: () => onSelect(task.key),
          "data-mesh-view": "tasks",
          "data-mesh-task": task.key,
          "data-mesh-task-id": task.id,
          "data-mesh-thread": task.thread || "",
          "data-mesh-peer": (task.raw && (task.raw.toMachine || task.raw.fromMachine)) || "",
          style: { animationDelay: `${Math.min(index || 0, 8) * 28}ms` },
        },
        h("span", { className: "mesh-task-icon" }, h(Icon, { name: task.dir === "out" ? "arrowOut" : "arrowIn", size: 13 })),
        h(
          "span",
          { className: "mesh-task-main" },
          h(
            "span",
            { className: "mesh-task-top" },
            h("span", { className: "mesh-task-peer" }, task.dir === "out" ? `→ ${task.peer}` : `← ${task.peer}`),
            h("span", { className: "mesh-task-time" }, ago(task.at, now)),
          ),
          h(
            "span",
            { className: "mesh-task-top", style: { marginTop: 3 } },
            h("span", { className: cls("mesh-task-status", `is-${meta.kind}`) }, meta.label),
            h("span", { className: "mesh-task-preview" }, task.text.replace(/\s+/g, " ").trim().slice(0, 80) || "（空任务）"),
          ),
        ),
      );
    }

    function TaskDetail({ task, now, onCopy, onRetry, onBack }) {
      const paneRef = react.useRef(null);
      react.useEffect(() => {
        const el = paneRef.current;
        if (!el || !el.scrollTo) return;
        el.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
      }, [task && task.key]);

      if (!task) {
        return h(
          "section",
          { className: "mesh-detail-pane", ref: paneRef },
          h(EmptyState, { icon: "tasks", title: "选择一条任务" }, "左侧是最近的收发记录。选一条查看全文、状态和失败原因。"),
        );
      }
      const meta = taskMeta(task);
      const raw = task.raw || {};
      const failed = task.dir === "out" && !raw.ok;
      return h(
        "section",
        {
          className: "mesh-detail-pane",
          ref: paneRef,
          "data-mesh-view": "tasks",
          "data-mesh-task": task.key,
          "data-mesh-task-id": task.id,
          "data-mesh-thread": task.thread || "",
          "data-mesh-peer": raw.toMachine || raw.fromMachine || "",
        },
        h(
          "div",
          { className: "mesh-detail", key: task.key },
          h("button", { type: "button", className: "mesh-back", onClick: onBack }, h(Icon, { name: "chevron", size: 13 }), "任务"),
          h(
            "header",
            { className: "mesh-detail-head" },
            h(
              "div",
              { className: "mesh-detail-copy" },
              h("div", { className: "mesh-eyebrow" }, task.dir === "out" ? "发出" : "收到"),
              h("h1", { className: "mesh-h1" }, task.dir === "out" ? `派给 ${task.peer}` : `来自 ${task.peer}`),
              h(
                "div",
                { className: "mesh-meta" },
                h(Badge, { kind: meta.kind }, meta.label),
                h("span", null, fmtDateTime(task.at)),
                task.thread ? h("span", { className: "mesh-address" }, task.thread) : null,
              ),
            ),
            h(
              "div",
              { className: "mesh-detail-actions" },
              h(Button, { variant: "ghost", icon: "copy", onClick: () => onCopy(task.text) }, "复制任务"),
              failed
                ? h(Button, { variant: "secondary", icon: "refresh", onClick: () => onRetry(task.peer) }, "重试")
                : null,
            ),
          ),
          h("div", { className: "mesh-task-text" }, task.text || "（空任务）"),
          failed && raw.error ? h("div", { className: "mesh-task-error" }, `失败原因：${raw.error}`) : null,
          h(
            "dl",
            { className: "mesh-kv" },
            h("dt", null, "任务 ID"),
            h("dd", null, String(task.id || "—")),
            h("dt", null, "方向"),
            h("dd", null, task.dir === "out" ? "本机发出" : "对端发来"),
            h("dt", null, "线程"),
            h("dd", null, task.thread || "未指定"),
            h("dt", null, "时间"),
            h("dd", null, `${fmtDateTime(task.at)}（${ago(task.at, now)}）`),
          ),
          h(
            Fold,
            { title: "技术信息" },
            h(
              "dl",
              { className: "mesh-kv" },
              h("dt", null, "状态码"),
              h("dd", null, String(task.status || "—")),
              task.dir === "out"
                ? h(react.Fragment, null, h("dt", null, "HTTP 状态"), h("dd", null, raw.status == null ? "—" : String(raw.status)))
                : h(react.Fragment, null,
                    h("dt", null, "来源地址"), h("dd", null, raw.sourceAddress || "—"),
                    h("dt", null, "通道"), h("dd", null, raw.transport === "tsnet" ? "互联网" : raw.transport === "lan" ? "局域网" : raw.transport || "—"),
                  ),
            ),
          ),
          h(
            Fold,
            { title: "路由与回信" },
            h(
              "dl",
              { className: "mesh-kv" },
              h("dt", null, "会话决策"),
              h("dd", null, raw.routeDecision || "—"),
              raw.dispatchError
                ? h(react.Fragment, null, h("dt", null, "派发错误"), h("dd", null, raw.dispatchError))
                : null,
              raw.replyTo
                ? h(
                    react.Fragment,
                    null,
                    h("dt", null, "回信地址"),
                    h("dd", null, `${raw.replyTo.machine || "?"}${raw.replyTo.thread ? ` · ${raw.replyTo.thread}` : ""}`),
                  )
                : null,
            ),
          ),
        ),
      );
    }

    function ThrottleNotice({ items, push, reload }) {
      const [open, setOpen] = react.useState(false);
      const [busy, setBusy] = react.useState("");
      if (!items || !items.length) return null;

      const run = async (thread, path) => {
        setBusy(thread);
        try {
          const r = await api(path, { thread });
          if (r && r.ok) {
            push("success", path.endsWith("raise") ? `已提高 ${thread} 的自动唤醒上限` : `已忽略 ${thread} 的限速提示`);
            await reload();
          } else {
            push("error", apiErr(r));
          }
        } catch (e) {
          push("error", String((e && e.message) || e));
        } finally {
          setBusy("");
        }
      };

      return h(
        "div",
        { className: "mesh-notice" },
        h(
          "div",
          { className: "mesh-notice-head" },
          h(Icon, { name: "alert", size: 14 }),
          h("span", { className: "mesh-notice-title" }, `${items.length} 个对话触发了自动唤醒上限`),
          h("span", { className: "mesh-notice-sub" }, "新任务仍会进入收件箱，但不会自动开跑。"),
          h(
            "button",
            { type: "button", className: "mesh-text-btn", style: { marginLeft: "auto" }, onClick: () => setOpen((v) => !v) },
            open ? "收起" : "查看",
          ),
        ),
        h(
          Collapse,
          { open },
          h(
            "div",
            { className: "mesh-notice-list" },
            items.map((it) =>
              h(
                "div",
                { key: it.thread, className: "mesh-notice-item" },
                h("span", { className: "mesh-notice-thread" }, it.thread),
                h("span", { className: "mesh-notice-meta" }, `已挡下 ${it.blocked || 0} 条 · 上限 ${it.cap || 0} 次 / ${Math.round((it.windowMs || 0) / 60000)} 分钟`),
                h(
                  Button,
                  { variant: "ghost", size: "sm", loading: busy === it.thread, onClick: () => run(it.thread, "/throttle/raise") },
                  "提高上限",
                ),
                h(
                  Button,
                  { variant: "ghost", size: "sm", disabled: busy === it.thread, onClick: () => run(it.thread, "/throttle/dismiss") },
                  "忽略",
                ),
              ),
            ),
          ),
        ),
      );
    }

    function TasksView({ state, filter, onFilter, selectedKey, onSelect, pane, onBack, onRetry, onCopy, push, reload, now, onGoDevices }) {
      const tasks = taskList(state);
      const filtered = filter === "all" ? tasks : tasks.filter((t) => t.dir === filter);
      const selected = filtered.find((t) => t.key === selectedKey) || null;

      return h(
        react.Fragment,
        null,
        h(ThrottleNotice, { items: state.throttled || [], push, reload }),
        h(
          "div",
          { className: "mesh-split", "data-pane": pane },
          h(
            "aside",
            { className: "mesh-list-pane" },
            h(
              "div",
              { className: "mesh-pane-head" },
              // tab 已经叫「任务」了，这里只留条数。
              h("span", { className: "mesh-pane-title" }, `${tasks.length} 条任务`),
              h(
                "span",
                { className: "mesh-pane-sub" },
                h("span", { key: tasks.length, className: "mesh-value" }, `收到 ${tasks.filter((t) => t.dir === "in").length} · 发出 ${tasks.filter((t) => t.dir === "out").length}`),
              ),
            ),
            h(
              "div",
              { className: "mesh-list-toolbar" },
              h(Segmented, {
                value: filter,
                onChange: onFilter,
                label: "任务筛选",
                items: [
                  { value: "all", label: "全部", count: tasks.length },
                  { value: "in", label: "收到", count: tasks.filter((t) => t.dir === "in").length },
                  { value: "out", label: "发出", count: tasks.filter((t) => t.dir === "out").length },
                ],
              }),
            ),
            h(
              "div",
              { className: "mesh-list" },
              filtered.length
                ? filtered.map((t, i) => h(TaskRow, { key: t.key, task: t, active: selectedKey === t.key, onSelect, now, index: i }))
                : h("div", { className: "mesh-list-empty" }, tasks.length ? "这个筛选下没有任务。" : "还没有任务。去「设备」里给某台机器派一个。"),
              tasks.length === 0
                ? h(
                    "div",
                    { className: "mesh-list-actions" },
                    h(Button, { variant: "ghost", size: "sm", icon: "send", onClick: onGoDevices }, "去派发任务"),
                  )
                : null,
            ),
          ),
          h(TaskDetail, { task: selected, now, onCopy, onRetry, onBack }),
        ),
      );
    }

    // ─────────────────────── 连接 / 设置 ───────────────────────

    /**
     * 一键关闭（kill switch）。
     *
     * 三个范围与宿主 lib/switch.js 一致：all / lan / internet。
     * 刻意**不做二次确认**：这个功能最需要的时刻是"我怀疑有人能连上我"，
     * 那一刻要的是快；误点的代价只是再点一次打开（配置、会话都不丢）。
     * 牙口留给别处：按钮文案写清楚会发生什么，关闭后顶部横幅常驻提示。
     */
    const MESH_SWITCH_ROWS = [
      {
        scope: "all",
        title: "全部 Mesh",
        icon: "power",
        desc: "局域网 + 互联网一起关。关掉后这台机器不再被任何设备发现，也不再接受任务。",
      },
      {
        scope: "lan",
        title: "局域网 Mesh",
        icon: "wifi",
        desc: "停发组播、停止扫描与 ping，对端端口从局域网收回（只绑本机回环）。",
      },
      {
        scope: "internet",
        title: "互联网 Mesh",
        icon: "tailscale",
        desc: "停掉全部 tailnet sidecar。通道与授权码保留，打开即恢复，不用重新登录。",
      },
    ];

    function SwitchRow({ row, off, badge, meta, note, busy, onToggle }) {
      return h(
        "div",
        { className: cls("mesh-switch-row", off && "is-off"), "data-mesh-switch": row.scope },
        h("span", { className: "mesh-switch-row-icon" }, h(Icon, { name: row.icon, size: 15 })),
        h(
          "div",
          { className: "mesh-switch-row-main" },
          h(
            "div",
            { className: "mesh-switch-row-top" },
            h("span", { className: "mesh-switch-row-title" }, row.title),
            h(Badge, { kind: off ? "warn" : "ok" }, badge),
          ),
          h("div", { className: "mesh-switch-row-desc" }, row.desc),
          meta ? h("div", { className: "mesh-switch-row-meta" }, meta) : null,
          note ? h("div", { className: "mesh-note is-warn", style: { marginTop: 8 } }, h(Icon, { name: "alert", size: 13 }), h("span", null, note)) : null,
        ),
        h(
          "div",
          { className: "mesh-switch-row-action" },
          h(
            Button,
            {
              variant: off ? "secondary" : "danger",
              size: "sm",
              icon: off ? "check" : "power",
              loading: busy,
              onClick: () => onToggle(row.scope, !off),
            },
            off ? "打开" : `一键关闭${row.scope === "all" ? " Mesh" : ""}`,
          ),
        ),
      );
    }

    function SwitchBody({ sw, push, reload }) {
      const st = sw || {};
      const lan = st.lan || {};
      const net = st.internet || {};
      const [busy, setBusy] = react.useState("");
      const [error, setError] = react.useState("");

      const apply = async (scope, off) => {
        setBusy(scope);
        setError("");
        try {
          const r = await api("/switch", { scope, off });
          if (r && r.ok) {
            const label = scope === "all" ? "Mesh" : scope === "lan" ? "局域网 Mesh" : "互联网 Mesh";
            push(
              "success",
              `${label}已${off ? "关闭" : "打开"}${r.changed === false ? "（本来就是这个状态）" : ""}`,
              // 误点一键关闭时，"撤销"要在一处就能点回来，而不是去翻三个开关
              { label: "撤销", onClick: () => apply(scope, !off) },
            );
            await reload();
          } else {
            setError(apiErr(r));
          }
        } catch (e) {
          setError(String((e && e.message) || e));
        } finally {
          setBusy("");
        }
      };

      const LAN_META = () =>
        lan.off
          ? `对端端口${lan.port ? ` ${lan.bind || "回环"}:${lan.port}` : "已停"} · 组播已停`
          : `监听 ${lan.bind || "—"}:${lan.port || "—"} · 组播 ${lan.multicast ? "开" : "关"}`;
      const NET_META = () =>
        `运行中 ${net.running || 0} / 已启用 ${net.configured || 0} 条通道` + (net.off ? " · sidecar 已停" : "");

      // 「全部」这一行不能复用单条的 active：两条都开着才叫全部开启，
      // 只关了一条要显示「部分关闭」而不是含糊的「开启」。
      const partial = !st.all && (!!lan.off || !!net.off);
      const values = {
        all: {
          off: !!st.all,
          badge: st.all ? "已关闭" : partial ? "部分关闭" : "全部开启",
          meta: `${lan.off ? "局域网已关" : "局域网开着"} · ${net.off ? "互联网已关" : "互联网开着"}`,
        },
        lan: { off: !!lan.off, badge: lan.off ? "已关闭" : lan.active ? "运行中" : "开启（未监听）", meta: LAN_META(), note: lan.note || "" },
        internet: {
          off: !!net.off,
          badge: net.off ? "已关闭" : net.active ? "运行中" : net.stalled ? "启动受阻" : "开启（未连接）",
          meta: NET_META(),
          note: net.note || "",
        },
      };

      return h(
        "div",
        null,
        h(
          "p",
          { className: "mesh-p", style: { marginBottom: 4 } },
          "关闭立即生效，并写入本机状态 —— 重启 DSH 后仍保持关闭，直到在这里打开。面板本身始终可用。",
        ),
        error ? h("div", { className: "mesh-note is-err", style: { marginTop: 10 } }, h(Icon, { name: "alert", size: 13 }), h("span", null, error)) : null,
        h(
          "div",
          { className: "mesh-switch-list" },
          MESH_SWITCH_ROWS.map((row) =>
            h(SwitchRow, {
              key: row.scope,
              row,
              off: values[row.scope].off,
              badge: values[row.scope].badge,
              meta: values[row.scope].meta,
              note: values[row.scope].note,
              busy: busy === row.scope,
              onToggle: apply,
            }),
          ),
        ),
        st.by
          ? h("p", { className: "mesh-hint", style: { marginTop: 10 } }, `最近一次操作：${st.at ? new Date(st.at).toLocaleString() : "—"}（${st.by === "tool" ? "agent 调用" : st.by === "ui" ? "界面" : st.by}）`)
          : null,
      );
    }

    /**
     * 手动对端：用户填一个 `ip:port`，宿主立刻探一次并登记。
     *
     * 为什么需要它：自动发现只有组播、网段扫描、tailnet 三条路。两台机器之间
     * 若只有一条确定的通路（ssh 端口转发、VPN 固定地址、跨网映射），自动发现
     * 永远看不见对方——这里让用户直接把那条通路写进来，宿主用**用户填的端口**
     * 登记（而不是对端自报的端口），隧道场景才不会指错地方。
     */
    function ManualPeersBody({ cfg, push, reload }) {
      const list = Array.isArray(cfg && cfg.manualPeers) ? cfg.manualPeers : [];
      const [value, setValue] = react.useState("");
      const [busy, setBusy] = react.useState("");
      const [scanRange, setScanRange] = react.useState("");
      const [savedRanges, setSavedRanges] = react.useState([]);
      const [scanBusy, setScanBusy] = react.useState(false);

      react.useEffect(() => {
        let alive = true;
        api("/scan-ranges", { action: "get" })
          .then((r) => {
            if (!alive || !r || !r.ok || !Array.isArray(r.ranges)) return;
            setSavedRanges(r.ranges);
          })
          .catch(() => {});
        return () => { alive = false; };
      }, []);

      const removeScanRange = async (cidr) => {
        const next = savedRanges.filter((x) => x !== cidr);
        try {
          const r = await api("/scan-ranges", { ranges: next });
          if (r && r.ok && Array.isArray(r.ranges)) {
            setSavedRanges(r.ranges);
            push("success", r.ranges.length ? `已移除网段 ${cidr}` : "已清空自定义网段，恢复自动扫描");
          }
        } catch (e) {
          push("error", `移除失败：${String((e && e.message) || e)}`);
        }
      };

      const scanSubnet = async () => {
        if (scanBusy) return;
        setScanBusy(true);
        try {
          const r = await api("/scan", scanRange.trim() ? { range: scanRange.trim() } : {});
          if (r && r.ok) {
            if (Array.isArray(r.ranges)) setSavedRanges(r.ranges);
            push("success", `扫描完成：发现 ${r.found ?? 0} 台（探测 ${r.scanned ?? "?"} 个地址${r.range ? "，已保存网段 " + r.range : ""}）`);
            if (scanRange.trim()) setScanRange("");
            await reload();
          } else {
            push("error", `扫描失败：${apiErr(r)}`);
          }
        } catch (e) {
          push("error", `扫描失败：${String((e && e.message) || e)}`);
        } finally {
          setScanBusy(false);
        }
      };

      const add = async () => {
        const address = value.trim();
        if (!address || busy) return;
        setBusy("add");
        try {
          const r = await api("/peers/manual", { address });
          if (r && r.ok) {
            push("success", r.duplicate ? `${address} 已经在列表里` : `已添加 ${address}，正在探测`);
            setValue("");
            await reload();
          } else {
            push("error", `添加失败：${apiErr(r)}`);
          }
        } catch (e) {
          push("error", `添加失败：${String((e && e.message) || e)}`);
        } finally {
          setBusy("");
        }
      };

      const remove = async (address) => {
        if (busy) return;
        setBusy(address);
        try {
          const r = await api("/peers/manual/remove", { address });
          if (r && r.ok) {
            // 配置里钉着的条目删完还会在，必须说清楚，否则用户会以为按钮坏了
            push(
              r.pinnedByConfig ? "warn" : "success",
              r.pinnedByConfig ? `${address} 已移除，但插件配置里仍钉着这一条` : `已移除 ${address}`,
            );
            await reload();
          } else {
            push("error", `移除失败：${apiErr(r)}`);
          }
        } catch (e) {
          push("error", `移除失败：${String((e && e.message) || e)}`);
        } finally {
          setBusy("");
        }
      };

      return h(
        "div",
        null,
        h(
          "p",
          { className: "mesh-hint" },
          "填对方可直连的 ip:port。跨网时最常用的是 ssh 转发出来的本地口：",
          h("br"),
          h("code", null, "ssh -L 127.0.0.1:45931:127.0.0.1:45917 root@<对方>"),
          " 之后这里填 ",
          h("code", null, "127.0.0.1:45931"),
          "。",
        ),
        h(
          "div",
          { className: "mesh-inline-form", style: { marginTop: 10 } },
          h("input", {
            className: "mesh-input",
            value,
            placeholder: "127.0.0.1:45931",
            "aria-label": "手动对端地址",
            onChange: (e) => setValue(e.target.value),
            onKeyDown: (e) => {
              if (e.key === "Enter") add();
            },
          }),
          h(
            Button,
            { variant: "primary", size: "sm", loading: busy === "add", disabled: !value.trim(), onClick: add },
            "添加",
          ),
        ),
        h(
          "div",
          { className: "mesh-inline-form", style: { marginTop: 10 } },
          h("input", {
            className: "mesh-input",
            value: scanRange,
            placeholder: "多个网段用逗号分隔，如 192.168.1.0/24, 10.0.0.0/24（留空=自动）",
            "aria-label": "扫描网段",
            onChange: (e) => setScanRange(e.target.value),
            onKeyDown: (e) => {
              if (e.key === "Enter") scanSubnet();
            },
          }),
          h(
            Button,
            { variant: "ghost", size: "sm", loading: scanBusy, onClick: scanSubnet },
            "扫描网段",
          ),
        ),
        savedRanges.length
          ? h(
              "div",
              { className: "mesh-agent-roles", style: { marginTop: 8 } },
              savedRanges.map((cidr) =>
                h(
                  "span",
                  { key: cidr, className: "mesh-role-chip", style: { gap: 4 } },
                  cidr,
                  h(
                    "button",
                    {
                      type: "button",
                      "aria-label": `移除 ${cidr}`,
                      style: { border: 0, background: "transparent", color: "inherit", cursor: "pointer", padding: 0, lineHeight: 1 },
                      onClick: () => removeScanRange(cidr),
                    },
                    "×",
                  ),
                ),
              ),
            )
          : null,
        list.length === 0
          ? h("p", { className: "mesh-hint", style: { marginTop: 10 } }, "还没有手动对端。")
          : h(
              "div",
              { style: { marginTop: 10, display: "flex", flexDirection: "column", gap: 6 } },
              list.map((address) =>
                h(
                  "div",
                  { key: address, style: { display: "flex", alignItems: "center", gap: 8 } },
                  h("code", { style: { flex: "1 1 auto" } }, address),
                  h(
                    Button,
                    { variant: "ghost", size: "sm", loading: busy === address, onClick: () => remove(address) },
                    "移除",
                  ),
                ),
              ),
            ),
      );
    }

    function SettingsSection({ id, icon, title, subtitle, status, open, onToggle, children }) {
      return h(
        "section",
        {
          className: "mesh-set",
          "data-mesh-view": "connect",
          "data-mesh-setting": id,
        },
        h(
          "button",
          { type: "button", className: "mesh-set-head", "aria-expanded": open, onClick: onToggle },
          h("span", { className: "mesh-set-icon" }, h(Icon, { name: icon, size: 15 })),
          h(
            "span",
            { className: "mesh-set-copy" },
            h("span", { className: "mesh-set-title" }, title),
            subtitle ? h("span", { className: "mesh-set-sub" }, subtitle) : null,
          ),
          status ? h("span", { className: "mesh-set-status" }, status) : null,
          h("span", { className: cls("mesh-fold-chevron", open && "is-open") }, h(Icon, { name: "chevron", size: 14 })),
        ),
        h(Collapse, { open }, h("div", { className: "mesh-set-body" }, children)),
      );
    }

    function NameEditor({ self, onSave, busy, push }) {
      const [editing, setEditing] = react.useState(false);
      const [value, setValue] = react.useState((self && self.machine) || "");

      react.useEffect(() => {
        setValue((self && self.machine) || "");
      }, [self && self.machine]);

      if (self && self.machineSource === "config") {
        return h(
          "div",
          { className: "mesh-me" },
          h("span", { className: "mesh-me-name" }, self.machine || "?"),
          h("span", { className: "mesh-set-sub" }, "由插件配置 machineName 指定"),
        );
      }

      const save = async () => {
        const ok = await onSave(value);
        if (ok) setEditing(false);
      };

      return h(
        "div",
        null,
        h(
          "div",
          { className: "mesh-me" },
          h("span", { className: "mesh-me-name" }, (self && self.machine) || "未命名"),
          self && self.needsName ? h(Badge, { kind: "warn" }, "待命名") : null,
          h(
            "span",
            { className: "mesh-me-actions" },
            editing
              ? null
              : h(Button, { variant: "ghost", size: "sm", icon: "key", onClick: () => { setValue((self && self.machine) || ""); setEditing(true); } }, "改名"),
            h(
              Button,
              {
                variant: "ghost",
                size: "sm",
                icon: "copy",
                onClick: async () => {
                  const ok = await copyText((self && self.machine) || "");
                  push(ok ? "success" : "error", ok ? "已复制名字" : "复制失败，请手动选择");
                },
              },
              "复制名字",
            ),
          ),
        ),
        self && self.needsName ? h("p", { className: "mesh-hint" }, "第一次使用，建议起一个好记的名字。其他设备就是靠它找到你的。") : null,
        editing
          ? h(
              "div",
              { className: "mesh-inline-form", style: { marginTop: 4 } },
              h("input", {
                className: "mesh-input",
                value,
                autoFocus: true,
                placeholder: "例如 livingroom-mac",
                onChange: (e) => setValue(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === "Enter" && value.trim()) save();
                  if (e.key === "Escape") setEditing(false);
                },
                "aria-label": "本机名字",
              }),
              h(Button, { variant: "primary", size: "sm", loading: busy, disabled: !value.trim(), onClick: save }, "保存"),
              h(Button, { variant: "ghost", size: "sm", onClick: () => setEditing(false) }, "取消"),
            )
          : null,
      );
    }

    function PairingBody({ self, cfg, push, reload }) {
      const secret = (self && self.secret) || "";
      const required = !!(cfg && cfg.requirePairing);
      const pinned = !!(cfg && cfg.requirePairingPinned);
      const [confirming, setConfirming] = react.useState(false);
      const [reveal, setReveal] = react.useState(false);
      const [paste, setPaste] = react.useState("");
      const [busy, setBusy] = react.useState("");
      const [error, setError] = react.useState("");

      const copy = async () => {
        if (!secret) return push("error", "还没有生成配对码");
        const ok = await copyText(secret);
        push(ok ? "success" : "error", ok ? "本机配对码已复制" : "复制失败，请手动选择文本");
      };

      const enable = async () => {
        setBusy("enable");
        setError("");
        try {
          const r = await api("/pairing", { enabled: true });
          if (r && r.ok) {
            setConfirming(false);
            setReveal(false);
            push("success", "配对码已启用。把本机配对码粘贴到另一台机器的同一位置。");
            await reload();
          } else {
            setError(apiErr(r));
          }
        } catch (e) {
          setError(String((e && e.message) || e));
        } finally {
          setBusy("");
        }
      };

      const disable = async () => {
        setBusy("disable");
        setError("");
        try {
          const r = await api("/pairing", { enabled: false });
          if (r && r.ok) {
            push("success", "配对码已停用。同网设备发现即可派发。");
            await reload();
          } else {
            setError(apiErr(r));
          }
        } catch (e) {
          setError(String((e && e.message) || e));
        } finally {
          setBusy("");
        }
      };

      const saveSecret = async () => {
        if (paste.trim().length < 16) return;
        setBusy("secret");
        setError("");
        try {
          const r = await api("/secret", { secret: paste.trim() });
          if (r && r.ok) {
            setPaste("");
            push("success", "已保存对端配对码，正在重新广播。");
            await reload();
          } else {
            setError(apiErr(r));
          }
        } catch (e) {
          setError(String((e && e.message) || e));
        } finally {
          setBusy("");
        }
      };

      return h(
        "div",
        null,
        h(
          "p",
          { className: "mesh-p", style: { marginBottom: 12 } },
          required
            ? "已开启。两端必须使用同一个配对码，否则派发会被直接拒绝。"
            : "同一局域网默认无需配对：发现即可派发。若网络不完全可信（合租 / 公司 / 有访客设备），再开启。",
        ),
        pinned
          ? h("p", { className: "mesh-hint", style: { marginBottom: 10 } }, "由插件配置 requirePairing: true 固定开启，界面不能关闭。")
          : null,
        !required && !confirming
          ? h(
              "div",
              { className: "mesh-actions-row" },
              h(Button, { variant: "secondary", icon: "key", disabled: pinned, onClick: () => setConfirming(true) }, "启用配对码"),
            )
          : null,
        h(
          Collapse,
          { open: !required && confirming },
          h(
            "div",
            null,
            h("div", { className: "mesh-note is-warn" }, h(Icon, { name: "alert", size: 13 }), h("span", null, "开启后，这台机器会要求两端配对码一致。先把本机配对码复制到另一台机器，再点启用——否则对方会立刻派不进来。")),
            h(
              "div",
              { className: "mesh-code-row" },
              h("code", { className: "mesh-code" }, reveal ? secret || "尚未生成" : secret ? "••••••••••••••••" : "尚未生成"),
              h(Button, { variant: "ghost", size: "sm", onClick: () => setReveal((v) => !v) }, reveal ? "隐藏" : "显示"),
              h(Button, { variant: "ghost", size: "sm", icon: "copy", onClick: copy }, "复制"),
            ),
            h(
              "div",
              { className: "mesh-actions-row" },
              h(Button, { variant: "primary", size: "sm", loading: busy === "enable", onClick: enable }, "我已复制，启用配对码"),
              h(Button, { variant: "ghost", size: "sm", onClick: () => setConfirming(false) }, "取消"),
            ),
          ),
        ),
        h(
          Collapse,
          { open: required },
          h(
            "div",
            null,
            h(
              "div",
              { className: "mesh-code-row" },
              h("code", { className: "mesh-code" }, reveal ? secret || "尚未生成" : secret ? "••••••••••••••••" : "尚未生成"),
              h(Button, { variant: "ghost", size: "sm", onClick: () => setReveal((v) => !v) }, reveal ? "隐藏" : "显示"),
              h(Button, { variant: "ghost", size: "sm", icon: "copy", onClick: copy }, "复制"),
            ),
            h(
              "div",
              { className: "mesh-inline-form", style: { marginTop: 12 } },
              h("input", {
                className: "mesh-input",
                value: paste,
                placeholder: "把另一台机器的配对码粘贴到这里",
                onChange: (e) => setPaste(e.target.value),
                "aria-label": "对端配对码",
              }),
              h(Button, { variant: "secondary", size: "sm", loading: busy === "secret", disabled: paste.trim().length < 16, onClick: saveSecret }, "保存对端配对码"),
            ),
            h("p", { className: "mesh-hint" }, "两台都保存同一个码后，派发才会通过。开启/停用和保存都立即生效，不用重启。"),
            h(
              "div",
              { className: "mesh-actions-row" },
              h(Button, { variant: "ghost", size: "sm", disabled: pinned, loading: busy === "disable", onClick: disable }, "停用配对码"),
            ),
          ),
        ),
        error ? h("div", { className: "mesh-sheet-error" }, error) : null,
      );
    }

    /** 单条通道的阶段 → 文案/颜色。 */
    function channelPhase(ch) {
      const p = ch && ch.node && ch.node.phase ? ch.node.phase : ch && ch.enabled ? "idle" : "off";
      // 卡在控制面上时 phase 仍然会是 starting —— 光看 phase 会一直显示「正在启动」。
      // node.stalled 是宿主按时间+证据给的结论，优先级更高（真机反馈 2026-10-29）。
      const stalled = !!(ch && ch.node && ch.node.stalled);
      const map = {
        off: ["未启用", "idle"],
        idle: ["未连接", "idle"],
        starting: ["正在启动", "warn"],
        downloading: ["正在下载组件", "warn"],
        "needs-login": ["需要授权", "warn"],
        stalled: ["启动受阻", "err"],
        running: ["已连接", "ok"],
        exited: ["已停止", "idle"],
        error: ["出错", "err"],
      };
      const key = stalled && p !== "running" ? "stalled" : p;
      const m = map[key] || [p, "idle"];
      return { phase: key, label: m[0], kind: m[1] };
    }

    /**
     * 汇总多条 tailnet 通道的状态。
     *
     * 多 tailnet 之后"连上没连上"不再是一个布尔值：3 条通道里连上 2 条，
     * 既要显示"已连接"，又要让用户看见还差一条。所以标签带分数。
     */
    function tsnetPhase(tsnet) {
      if (!tsnet) return { phase: "off", label: "未启用", kind: "idle", channels: [], running: 0 };
      const channels = Array.isArray(tsnet.channels) ? tsnet.channels.slice() : [];
      // 旧主机只有单节点字段：合成一个通道视图，界面逻辑不分叉
      if (channels.length === 0 && tsnet.node) {
        channels.push({
          id: "default",
          label: "Tailscale",
          enabled: tsnet.enabled === true,
          authKeySaved: tsnet.authKeySaved === true,
          controlUrl: tsnet.controlUrl || "",
          hostname: (tsnet.node && tsnet.node.hostname) || "",
          node: tsnet.node,
          recentEvents: tsnet.recentEvents || [],
        });
      }
      const phases = channels.map((c) => channelPhase(c).phase);
      const running = phases.filter((p) => p === "running").length;
      let phase = tsnet.enabled ? "idle" : "off";
      if (running > 0) phase = "running";
      else if (phases.includes("needs-login")) phase = "needs-login";
      else if (phases.includes("downloading")) phase = "downloading";
      else if (phases.includes("stalled")) phase = "stalled";
      else if (phases.includes("starting")) phase = "starting";
      else if (phases.includes("error")) phase = "error";
      else if (phases.includes("exited")) phase = "exited";
      else if (channels.length === 0) phase = tsnet.enabled ? "idle" : "off";
      const base = channelPhase({ enabled: tsnet.enabled, node: null });
      const map = {
        off: ["未启用", "idle"],
        idle: ["已启用 · 未启动", "idle"],
        starting: ["正在启动", "warn"],
        downloading: ["正在下载组件", "warn"],
        "needs-login": ["需要授权", "warn"],
        stalled: ["启动受阻", "err"],
        running: ["已连接", "ok"],
        exited: ["已停止", "idle"],
        error: ["出错", "err"],
      };
      const m = map[phase] || base;
      let label = m[0];
      if (phase === "running" && channels.length > 1) label = `已连接 ${running}/${channels.length} 条`;
      return { phase, label, kind: m[1], channels, running };
    }

    /** 通道列表的公共视图：旧主机没有 channels 时用旧字段兜底。 */
    function tsnetChannelsOf(tsnet) {
      const list = tsnet && Array.isArray(tsnet.channels) ? tsnet.channels.slice() : [];
      if (list.length > 0) return list;
      if (tsnet && tsnet.node) {
        return [
          {
            id: "default",
            label: "Tailscale",
            enabled: tsnet.enabled === true,
            authKeySaved: tsnet.authKeySaved === true,
            controlUrl: tsnet.controlUrl || "",
            hostname: (tsnet.node && tsnet.node.hostname) || "",
            node: tsnet.node,
            recentEvents: tsnet.recentEvents || [],
          },
        ];
      }
      return [];
    }

    /** 已连接通道的 tailnet 地址（供设置页/卡片显示一行摘要）。 */
    function tsnetAddressList(tsnet) {
      return tsnetChannelsOf(tsnet)
        .filter((c) => c.node && c.node.phase === "running")
        .map((c) => (c.node && c.node.selfIpv4) || "")
        .filter(Boolean);
    }

    function TsnetBody({ tsnet, push, reload }) {
      const [busy, setBusy] = react.useState("");
      const [error, setError] = react.useState("");
      const [draftLabel, setDraftLabel] = react.useState("");
      const [draftKey, setDraftKey] = react.useState("");
      const [draftControl, setDraftControl] = react.useState("");

      if (!tsnet) {
        return h("p", { className: "mesh-p" }, "当前主机版本还没有跨网络组网能力。升级插件后会出现在这里。");
      }

      const channels = tsnetChannelsOf(tsnet);
      const phase = tsnetPhase(tsnet);
      const running = phase.running;
      const events = (channels.find((c) => c.node && c.node.phase === "running")?.recentEvents || channels[0]?.recentEvents || tsnet.recentEvents || []).slice(-6);

      const run = async (path, body, okText) => {
        const tag = `${path}${body && body.id ? `:${body.id}` : ""}`;
        setBusy(tag);
        setError("");
        try {
          const r = await api(path, body || {});
          if (r && r.ok) {
            push("success", okText || "完成");
            await reload();
            return r;
          }
          setError(apiErr(r));
          return r;
        } catch (e) {
          setError(String((e && e.message) || e));
          return null;
        } finally {
          setBusy("");
        }
      };

      // 保存通道列表时只回传非敏感字段；授权码留空 = 保留原值（宿主按 id 合并）。
      const payloadOf = (list) =>
        list.map((c) => ({
          id: c.id,
          label: c.label,
          controlUrl: c.controlUrl || "",
          hostname: c.hostname || "",
          enabled: c.enabled !== false,
        }));

      const addChannel = async () => {
        if (!draftKey.trim()) {
          setError("先填入授权码。");
          return;
        }
        setBusy("add");
        setError("");
        try {
          const next = [
            ...payloadOf(channels),
            {
              label: draftLabel.trim() || `Tailnet ${channels.length + 1}`,
              authKey: draftKey.trim(),
              controlUrl: draftControl.trim(),
              enabled: true,
            },
          ];
          const saved = await api("/tsnet/config", { channels: next });
          if (!saved || !saved.ok) {
            setError(`保存失败：${apiErr(saved)}`);
            return;
          }
          const created = (saved.channels || []).find((c) => !channels.some((x) => x.id === c.id));
          if (created) {
            const started = await api("/tsnet/start", { id: created.id });
            if (started && started.ok) push("success", `通道「${created.label}」已开始连接。授权码只保存在本机。`);
            else push("error", `通道已保存，但启动失败：${apiErr(started)}`);
          }
          setDraftLabel("");
          setDraftKey("");
          setDraftControl("");
          await reload();
        } catch (e) {
          setError(String((e && e.message) || e));
        } finally {
          setBusy("");
        }
      };

      const removeChannel = async (ch) => {
        const next = payloadOf(channels.filter((c) => c.id !== ch.id));
        // 最后一条也允许删：宿主会顺带清掉旧版单通道字段并关闭组网，
        // 否则"删不掉、也关不干净"会变成又一处静默残留。
        await run(
          "/tsnet/config",
          { channels: next },
          next.length === 0 ? "所有通道已删除，跨网络组网已关闭" : `通道「${ch.label || ch.id}」已删除`,
        );
      };

      const updateEnabled = async (ch, enabled) => {
        const next = payloadOf(channels).map((c) => (c.id === ch.id ? { ...c, enabled } : c));
        await run("/tsnet/config", { channels: next }, enabled ? "通道已启用" : "通道已停用");
      };

      return h(
        "div",
        null,
        h(
          "p",
          { className: "mesh-p", style: { marginBottom: 12 } },
          "让不在同一网络的电脑也能互相派发任务。使用同一套设备列表，不需要另装 Tailscale 客户端。一台机器可以同时加入多个 tailnet：设备身份仍然只有一个，每条通道只是它的一条路。",
        ),
        channels.length === 0
          ? h(
              "div",
              { className: "mesh-note" },
              h(Icon, { name: "key", size: 13 }),
              h("span", null,
                "还没有配置 tailnet 通道。需要一个 Tailscale 授权码：打开 ",
                h("a", { href: TS_KEYS_URL, target: "_blank", rel: "noreferrer" }, TS_KEYS_URL),
                " 登录后点 Generate auth key；生成时勾选 Reusable，如果后台开了设备审批再勾 Pre-approved。",
              ),
            )
          : null,
        channels.map((ch) => {
          const cp = channelPhase(ch);
          const node = ch.node || null;
          const isBusy = !!busy;
          return h(
            "div",
            { key: ch.id, className: "mesh-channel-card", style: { marginBottom: 10 } },
            h(
              "div",
              { className: "mesh-channel" },
              h("span", { className: "mesh-channel-icon" }, h(Icon, { name: "tailscale", size: 14 })),
              h(
                "span",
                { className: "mesh-channel-main" },
                h(
                  "span",
                  { className: "mesh-channel-title" },
                  ch.label || "Tailscale",
                  h(Badge, { kind: cp.kind }, cp.label),
                  ch.id !== "default" ? h("span", { className: "mesh-channel-sub", style: { marginLeft: 6 } }, ch.id) : null,
                ),
                h(
                  "span",
                  { className: "mesh-channel-sub" },
                  node && node.selfIpv4
                    ? [node.selfIpv4, node.selfDnsName].filter(Boolean).join("  ·  ")
                    : ch.authKeySaved
                      ? `已保存授权码${ch.controlUrl ? ` · ${ch.controlUrl}` : " · 官方 Tailscale"}`
                      : "未设置授权码",
                ),
              ),
              cp.phase === "running"
                ? h(
                    Button,
                    {
                      variant: "ghost",
                      size: "sm",
                      loading: busy === `/tsnet/stop:${ch.id}`,
                      disabled: isBusy && busy !== `/tsnet/stop:${ch.id}`,
                      onClick: () => run("/tsnet/stop", { id: ch.id }, `通道「${ch.label || ch.id}」已断开`),
                    },
                    "断开",
                  )
                : h(
                    Button,
                    {
                      variant: "ghost",
                      size: "sm",
                      loading: busy === `/tsnet/start:${ch.id}`,
                      disabled: isBusy && busy !== `/tsnet/start:${ch.id}`,
                      onClick: () => run("/tsnet/start", { id: ch.id }, `通道「${ch.label || ch.id}」已启动`),
                    },
                    cp.phase === "stalled" ? "重试连接" : "连接",
                  ),
            ),
            node && node.authUrl
              ? h(
                  "div",
                  { className: "mesh-note is-warn" },
                  h(Icon, { name: "alert", size: 13 }),
                  h("span", null,
                    "这条通道需要你授权加入 tailnet：",
                    h("a", { href: node.authUrl, target: "_blank", rel: "noreferrer", style: { marginLeft: 4, wordBreak: "break-all" } }, "打开授权页"),
                  ),
                )
              : null,
            node && node.stalled
              ? h(
                  "div",
                  { className: "mesh-note is-err" },
                  h(Icon, { name: "alert", size: 13 }),
                  h(
                    "span",
                    null,
                    `启动受阻：${node.stalledReason || "控制面一直没有回应"}`,
                    node.stalledHint ? h("div", { className: "mesh-hint", style: { marginTop: 4 } }, node.stalledHint) : null,
                  ),
                )
              : null,
            node && node.error
              ? h(
                  "div",
                  { className: "mesh-note is-err" },
                  h(Icon, { name: "alert", size: 13 }),
                  h("span", null, String(node.error)),
                )
              : null,
            cp.phase === "downloading"
              ? h(
                  "div",
                  { className: "mesh-note" },
                  h("span", { className: "mesh-spinner" }),
                  h("span", null, `正在下载组件${node && node.downloadPercent ? ` · ${node.downloadPercent}%` : ""}。第一次使用会稍慢，之后不再下载。`),
                )
              : null,
            h(
              Fold,
              { title: "通道设置", right: ch.controlUrl ? "自定义控制服务器" : "官方 Tailscale" },
              h(
                "dl",
                { className: "mesh-kv" },
                h("dt", null, "通道 id"), h("dd", null, ch.id),
                h("dt", null, "节点名"), h("dd", null, (node && node.hostname) || ch.hostname || "—"),
                h("dt", null, "控制服务器"), h("dd", null, ch.controlUrl || "官方"),
                h("dt", null, "授权码"), h("dd", null, ch.authKeySaved ? "已保存（不会显示内容）" : "未设置"),
              ),
              h(
                "div",
                { className: "mesh-actions-row" },
                h(Button, { variant: "ghost", size: "sm", disabled: !!busy || cp.phase !== "running", loading: busy === `/tsnet/scan:${ch.id}`, onClick: () => run("/tsnet/scan", { id: ch.id }, "已扫描该通道") }, "扫描该通道"),
                h(ConfirmButton, {
                  label: "重新登录",
                  confirmLabel: "确认清除身份？",
                  disabled: !!busy || !ch.authKeySaved,
                  onConfirm: () => run("/tsnet/relogin", { id: ch.id }, "已清除节点身份，等待重新授权"),
                }),
                h(ConfirmButton, {
                  label: "删除通道",
                  confirmLabel: "确认删除？",
                  disabled: !!busy,
                  onConfirm: () => removeChannel(ch),
                }),
              ),
            ),
          );
        }),
        h(
          Fold,
          { title: channels.length ? "添加通道" : "配置第一条通道", right: "多 tailnet", defaultOpen: channels.length === 0 },
          h(
            "div",
            null,
            h(
              "div",
              { className: "mesh-note" },
              h(Icon, { name: "key", size: 13 }),
              h("span", null,
                "每条通道对应一个 tailnet（一把 tskey 一把钥匙，但可以加多条）。名称只用于本机显示；重命名不影响设备身份。",
              ),
            ),
            h(
              Field,
              { label: "名称（可选）", hint: "例如「个人」「公司」；留空自动命名。" },
              h("input", {
                className: "mesh-input",
                value: draftLabel,
                placeholder: "公司 tailnet",
                onChange: (e) => setDraftLabel(e.target.value),
              }),
            ),
            h(
              Field,
              { label: "授权码", hint: "只保存在本机；粘贴新值会新增一条通道。" },
              h("input", {
                className: "mesh-input",
                type: "password",
                autoComplete: "off",
                value: draftKey,
                placeholder: "tskey-auth-…",
                onChange: (e) => setDraftKey(e.target.value),
              }),
            ),
            h(
              Field,
              { label: "控制服务器（可选）", hint: "留空用官方 Tailscale；Headscale 用户填自己的地址。" },
              h("input", {
                className: "mesh-input",
                value: draftControl,
                placeholder: "https://controlplane.tailscale.com",
                onChange: (e) => setDraftControl(e.target.value),
              }),
            ),
            h(
              "div",
              { className: "mesh-actions-row" },
              h(
                Button,
                { variant: "primary", icon: "plug", loading: busy === "add", disabled: !!busy || !draftKey.trim(), onClick: addChannel },
                "添加并连接",
              ),
            ),
          ),
        ),
        h(
          Fold,
          { title: "维护", right: running ? "扫描与组件" : undefined },
          h(
            "div",
            { className: "mesh-actions-row" },
            h(Button, { variant: "ghost", size: "sm", disabled: !!busy || running === 0, loading: busy === "/tsnet/scan", onClick: () => run("/tsnet/scan", {}, "已扫描所有通道") }, "扫描所有通道"),
            h(ConfirmButton, {
              label: "重新下载组件",
              confirmLabel: "确认重新下载？",
              disabled: !!busy,
              onConfirm: () => run("/tsnet/reinstall", {}, "已重新下载组件"),
            }),
          ),
          events.length
            ? h(
                "div",
                { className: "mesh-log", style: { marginTop: 12 } },
                events.map((ev, i) =>
                  h("div", { key: i, className: "mesh-log-row" }, `${fmtTime(ev.at)}  ${ev.event}${ev.message ? `  ${ev.message}` : ""}`),
                ),
              )
            : null,
        ),
        error ? h("div", { className: "mesh-sheet-error" }, error) : null,
      );
    }

    function Diagnostics({ state, push }) {
      const self = (state && state.self) || {};
      const cfg = (state && state.config) || {};
      const peers = state && Array.isArray(state.peers) ? state.peers : [];
      const copyAll = async () => {
        const ok = await copyText(buildDiagnostics(state));
        push(ok ? "success" : "error", ok ? "诊断信息已复制" : "复制失败，请手动选择");
      };
      return h(
        "div",
        null,
        h(
          "dl",
          { className: "mesh-kv" },
          h("dt", null, "发现方式"), h("dd", null, cfg.useMulticast === false ? "主动扫描" : "组播 + 扫描"),
          h("dt", null, "扫描间隔"), h("dd", null, cfg.scanIntervalMs ? `${Math.round(cfg.scanIntervalMs / 1000)} 秒` : "关闭"),
          h("dt", null, "保活"), h("dd", null, cfg.pingIntervalMs ? `每 ${Math.round(cfg.pingIntervalMs / 1000)} 秒` : "关闭"),
          h("dt", null, "端口"), h("dd", null, String(self.port || "—")),
          h("dt", null, "主机名"), h("dd", null, self.hostname || "—"),
          h("dt", null, "MAC"), h("dd", null, self.mac || "—"),
          h("dt", null, "版本（进程）"), h("dd", null, self.version || "—"),
          // 进程版本 ≠ 磁盘版本 = 升级了没重启。光看一个版本号永远发现不了，
          // 于是用户会拿旧行为当新版本的 bug 报上来（真踩过）。
          h("dt", null, "版本（磁盘）"), h("dd", null, self.diskVersion || "—"),
          h("dt", null, "对端"), h("dd", null, `${peers.length} 台，在线 ${peers.filter((p) => p && p.online).length} 台`),
        ),
        self.versionDrift
          ? h(
              "div",
              { className: "mesh-notice", role: "status" },
              `磁盘上是 ${self.diskVersion}，当前进程还在跑 ${self.version}：重启 DSH 后新版本才生效。`,
            )
          : null,
        h(
          "div",
          { className: "mesh-actions-row" },
          h(Button, { variant: "ghost", size: "sm", icon: "copy", onClick: copyAll }, "复制诊断信息"),
        ),
        h("p", { className: "mesh-hint" }, "这些信息只在排障时需要。遇到连接问题时，把复制出来的内容发给开发者。"),
      );
    }

    function SettingsView({ state, open, onOpen, onSaveName, nameBusy, push, reload }) {
      const self = (state && state.self) || {};
      const cfg = (state && state.config) || {};
      const tsnet = state && state.tsnet;
      const sw = state && state.switch;
      const phase = tsnetPhase(tsnet);
      const toggle = (id) => onOpen(open === id ? null : id);
      // 关闭状态的摘要要能一眼看出"哪一条被关了"，而不是只说"有东西关了"
      const swOff = Boolean(sw && (sw.lan.off || sw.internet.off));
      const swSubtitle = !sw
        ? "本机 mesh 开关"
        : sw.all
          ? "全部已关闭 · 不广播、不监听、不接受任务"
          : sw.lan.off
            ? "局域网已关闭 · 互联网仍可用"
            : sw.internet.off
              ? "互联网已关闭 · 局域网仍可用"
              : "全部开启 · 局域网 + 互联网";

      return h(
        "div",
        { className: "mesh-settings-scroll" },
        h(
          "div",
          { className: "mesh-settings" },
          h(
            "header",
            { className: "mesh-settings-head" },
            // tab 已经叫「连接」了，标题再写一遍是重复；这里只留一句说明。
            h("p", null, "本机身份、配对码与跨网络互联。改动立即生效，不需要重启。"),
          ),
          sw
            ? h(
                SettingsSection,
                {
                  id: "switch",
                  icon: "power",
                  title: "一键关闭",
                  subtitle: swSubtitle,
                  status: h(Badge, { kind: swOff ? "warn" : "ok" }, sw.all ? "全部关闭" : swOff ? "部分关闭" : "全部开启"),
                  open: open === "switch",
                  onToggle: () => toggle("switch"),
                },
                h(SwitchBody, { sw, push, reload }),
              )
            : null,
          h(
            SettingsSection,
            {
              id: "me",
              icon: "device",
              title: "本机",
              subtitle: `${self.machine || "未命名"} · ${shortAddress(self.host, self.port)}`,
              status: self.needsName ? h(Badge, { kind: "warn" }, "待命名") : null,
              open: open === "me",
              onToggle: () => toggle("me"),
            },
            h(NameEditor, { self, onSave: onSaveName, busy: nameBusy, push }),
            h(
              "dl",
              { className: "mesh-kv", style: { marginTop: 14 } },
              h("dt", null, "地址"), h("dd", null, shortAddress(self.host, self.port)),
              h("dt", null, "系统"), h("dd", null, osLabel(self.platform)),
              h("dt", null, "版本"), h("dd", null, self.version || "—"),
              h("dt", null, "其他地址"), h("dd", null, Array.isArray(self.addresses) && self.addresses.length ? self.addresses.join("  ·  ") : "—"),
            ),
          ),
          h(
            SettingsSection,
            {
              id: "pairing",
              icon: "key",
              title: "配对码",
              subtitle: cfg.requirePairing ? "已开启 · 两端需使用同一个配对码" : "未开启 · 同一局域网发现即可派发",
              status: h(Badge, { kind: cfg.requirePairing ? "ok" : "muted" }, cfg.requirePairing ? "开" : "关"),
              open: open === "pairing",
              onToggle: () => toggle("pairing"),
            },
            h(PairingBody, { self, cfg, push, reload }),
          ),
          h(
            SettingsSection,
            {
              id: "manual",
              icon: "plug",
              title: "手动对端",
              subtitle: Array.isArray(cfg.manualPeers) && cfg.manualPeers.length
                ? `${cfg.manualPeers.length} 个地址 · 自动发现够不着时用`
                : "自动发现够不着对方时，手填 ip:port",
              status: Array.isArray(cfg.manualPeers) && cfg.manualPeers.length
                ? h(Badge, { kind: "ok" }, String(cfg.manualPeers.length))
                : null,
              open: open === "manual",
              onToggle: () => toggle("manual"),
            },
            h(ManualPeersBody, { cfg, push, reload }),
          ),
          tsnet
            ? h(
                SettingsSection,
                {
                  id: "tsnet",
                  icon: "tailscale",
                  title: "互联网组网",
                  subtitle: tsnet.enabled || tsnetAddressList(tsnet).length
                    ? `${phase.label}${tsnetAddressList(tsnet).length ? ` · ${tsnetAddressList(tsnet)[0]}` : ""}`
                    : "未启用 · 跨网络互联（Tailscale）",
                  status: h(Badge, { kind: phase.kind }, phase.label),
                  open: open === "tsnet",
                  onToggle: () => toggle("tsnet"),
                },
                h(TsnetBody, { tsnet, push, reload }),
              )
            : null,
          h(
            SettingsSection,
            {
              id: "diag",
              icon: "terminal",
              title: "诊断",
              subtitle: "发现方式、端口、版本与对端统计",
              open: open === "diag",
              onToggle: () => toggle("diag"),
            },
            h(Diagnostics, { state, push }),
          ),
        ),
      );
    }

    // ─────────────────────── 主页（卡片） ───────────────────────

    function HomeStat({ label, value }) {
      return h(
        "div",
        { className: "mesh-hero-stat" },
        h("span", { className: "mesh-hero-stat-value" }, value),
        h("span", { className: "mesh-hero-stat-label" }, label),
      );
    }

    /**
     * 概览卡上的「一键关闭」快捷条。
     *
     * 为什么放主页概览：用户想关 mesh 的时候通常就在主页，不在设置页 ——
     * 要的是"一眼看见状态、一下点掉"，而不是先找到连接页再展开折叠。
     * 设置页里那份保留：那里有端口/组播/受阻原因等细节。
     *
     * 三个胶囊都**没有二次确认**：这是紧急动作，误点的成本只是再点一次。
     */
    function HomeSwitchBar({ sw, push, reload }) {
      const [busy, setBusy] = react.useState("");
      if (!sw) return null; // 老宿主没有这个能力：不占位、也不显示一个点了没用的按钮
      const lan = sw.lan || {};
      const net = sw.internet || {};
      const rows = [
        { scope: "all", label: "全部", off: !!sw.all },
        { scope: "lan", label: "局域网", off: !!lan.off },
        { scope: "internet", label: "互联网", off: !!net.off, stalled: !net.off && !!net.stalled },
      ];
      const toggle = async (scope, off) => {
        setBusy(scope);
        try {
          const r = await api("/switch", { scope, off });
          if (r && r.ok) {
            const name = scope === "all" ? "Mesh" : scope === "lan" ? "局域网 Mesh" : "互联网 Mesh";
            push("success", `${name}已${off ? "关闭" : "打开"}`, {
              label: "撤销",
              onClick: () => toggle(scope, !off),
            });
            await reload();
          } else {
            push("error", apiErr(r));
          }
        } catch (e) {
          push("error", String((e && e.message) || e));
        } finally {
          setBusy("");
        }
      };
      return h(
        "div",
        { className: "mesh-home-switch", "data-mesh-home-switch": "1" },
        h("span", { className: "mesh-home-switch-label" }, "一键关闭"),
        rows.map((r) => {
          const stateText = r.off ? "已关" : r.stalled ? "受阻" : "开";
          return h(
            "button",
            {
              key: r.scope,
              type: "button",
              className: cls("mesh-home-switch-pill", r.off && "is-off", r.stalled && "is-stalled", busy === r.scope && "is-busy"),
              disabled: !!busy,
              title: `${r.off ? "打开" : "关闭"}${r.scope === "all" ? " Mesh（局域网 + 互联网）" : r.scope === "lan" ? "局域网 Mesh" : "互联网 Mesh"}`,
              onClick: () => toggle(r.scope, !r.off),
            },
            h(Dot, { kind: r.off ? "idle" : r.stalled ? "warn" : "ok" }),
            h("span", { className: "mesh-home-switch-name" }, r.label),
            h("span", { className: "mesh-home-switch-state" }, busy === r.scope ? "…" : stateText),
          );
        }),
      );
    }

    function HomeCard({ card, subtitle, status, editing, index, count, onMove, onHide, children, footer }) {
      return h(
        "article",
        {
          className: cls("mesh-card", card.full && "is-full", editing && "is-editing"),
          "data-mesh-view": "home",
          "data-mesh-card": card.id,
          style: { animationDelay: `${Math.min(index || 0, 8) * 26}ms` },
        },
        h(
          "div",
          { className: "mesh-card-head" },
          h("span", { className: "mesh-card-logo" }, h(Icon, { name: card.icon, size: card.full ? 19 : 17 })),
          h(
            "div",
            { className: "mesh-card-headtext" },
            h("div", { className: "mesh-card-title" }, card.title),
            subtitle ? h("div", { className: "mesh-card-sub" }, subtitle) : null,
          ),
          status ? h("span", { className: "mesh-card-status" }, status) : null,
        ),
        h("div", { className: "mesh-card-body" }, children),
        editing
          ? h(
              "div",
              { className: "mesh-card-tools" },
              h(Button, { variant: "ghost", size: "sm", icon: "arrowUp", disabled: index === 0, onClick: () => onMove(card.id, -1) }, "上移"),
              h(Button, { variant: "ghost", size: "sm", icon: "arrowDown", disabled: index === count - 1, onClick: () => onMove(card.id, 1) }, "下移"),
              h(Button, { variant: "ghost", size: "sm", icon: "hide", onClick: () => onHide(card.id) }, "隐藏"),
            )
          : footer
            ? h("div", { className: "mesh-card-foot" }, footer)
            : null,
      );
    }

    function HomeView({
      state,
      self,
      peers,
      tasks,
      now,
      lastOk,
      focus,
      layout,
      onLayoutChange,
      onFocusChange,
      onReset,
      onDevices,
      onTasks,
      onConnect,
      onWeb,
      onSsh,
      onForget,
      forgetBusy,
      onScan,
      scanning,
      firstRun,
    }) {
      const [editing, setEditing] = react.useState(false);
      const cfg = (state && state.config) || {};
      const tsnet = state && state.tsnet;
      const phase = tsnetPhase(tsnet);
      const online = peers.filter((p) => p && p.online).length;
      const cards = layout.map((id) => HOME_CARDS.find((c) => c.id === id)).filter(Boolean);
      const hidden = HOME_CARDS.filter((c) => !layout.includes(c.id));

      const move = (id, dir) => {
        const i = layout.indexOf(id);
        const j = i + dir;
        if (i < 0 || j < 0 || j >= layout.length) return;
        const next = layout.slice();
        [next[i], next[j]] = [next[j], next[i]];
        onLayoutChange(next);
      };
      const hide = (id) => onLayoutChange(layout.filter((x) => x !== id));
      const show = (id) => onLayoutChange([...layout, id]);

      const renderCard = (card, index) => {
        const common = {
          key: card.id,
          card,
          editing,
          index,
          count: cards.length,
          onMove: move,
          onHide: hide,
        };

        if (card.id === "overview") {
          return h(HomeCard, {
            ...common,
            subtitle: `${osLabel(self.platform)} · 本机`,
            status: h(Status, { kind: "ok" }, "本机在线"),
            children: h(
              react.Fragment,
              null,
              h(
                "div",
                { className: "mesh-hero-row" },
                h("span", { className: "mesh-hero-name" }, self.machine || "本机"),
                h("span", { className: "mesh-hero-address" }, shortAddress(self.host, self.port)),
              ),
              h(
                "div",
                { className: "mesh-hero-stats" },
                h(HomeStat, { label: "在线设备", value: `${online} / ${peers.length}` }),
                h(HomeStat, { label: "配对码", value: cfg.requirePairing ? "开" : "关" }),
                h(HomeStat, { label: "跨网络", value: tsnet ? phase.label : "未启用" }),
                h(HomeStat, { label: "更新", value: ago(lastOk, now) }),
              ),
            ),
            footer: h(
              react.Fragment,
              null,
              h(Button, { variant: "secondary", icon: "scan", loading: scanning, onClick: onScan }, "局域网探测"),
              h(Button, { variant: "primary", icon: "device", onClick: onDevices }, "查看设备"),
            ),
          });
        }

        if (card.id === "devices") {
          return h(HomeCard, {
            ...common,
            subtitle: `${peers.length} 台其他设备`,
            status: h(Badge, { kind: online ? "ok" : "muted" }, `${online} 在线`),
            children: peers.length
              ? peers.slice(0, 3).map((p) =>
                  h(
                    "div",
                    { key: p.id, className: "mesh-mini-row" },
                    h(Dot, { kind: p.online ? "ok" : "idle" }),
                    h("span", { className: "mesh-mini-name" }, p.machine || "未命名设备"),
                    h("span", { className: "mesh-mini-meta" }, p.online ? `在线 · ${osLabel(p.os)}` : `${ago(p.lastSeen, now)}`),
                    // 主页也要能清理脏记录，不必先跳到设备页
                    onForget
                      ? h(
                          "span",
                          { className: "mesh-mini-actions" },
                          h(ForgetPeerButton, { peer: p, onForget, busy: forgetBusy === p.id, variant: "mini" }),
                        )
                      : null,
                  ),
                )
              : h(
                  "div",
                  null,
                  h("p", { className: "mesh-card-text" }, "还没有发现其他节点。扫描本网段，或让对方也打开 Mesh。"),
                  onDemo
                    ? h(Button, { variant: "secondary", size: "sm", icon: "arrowOut", onClick: onDemo }, "看演示：一次派发长什么样")
                    : null,
                ),
            footer: h(Button, { variant: "ghost", size: "sm", icon: "device", onClick: onDevices }, "查看全部设备"),
          });
        }

        if (card.id === "tasks") {
          return h(HomeCard, {
            ...common,
            subtitle: `${tasks.length} 条记录`,
            children: tasks.length
              ? tasks.slice(0, 2).map((t) => {
                  const meta = taskMeta(t);
                  return h(
                    "div",
                    { key: t.key, className: "mesh-mini-row" },
                    h(Icon, { name: t.dir === "out" ? "arrowOut" : "arrowIn", size: 12 }),
                    h("span", { className: "mesh-mini-name" }, t.peer),
                    h("span", { className: "mesh-mini-meta" }, `${meta.label} · ${ago(t.at, now)}`),
                  );
                })
              : h("p", { className: "mesh-card-text" }, "还没有任务。去设备页给某台电脑派一个。"),
            footer: h(Button, { variant: "ghost", size: "sm", icon: "tasks", onClick: onTasks }, "查看全部任务"),
          });
        }

        if (card.id === "pairing") {
          return h(HomeCard, {
            ...common,
            subtitle: cfg.requirePairing ? "已开启 · 两端需使用同一个码" : "未开启 · 同一局域网直接派发",
            status: h(Badge, { kind: cfg.requirePairing ? "ok" : "muted" }, cfg.requirePairing ? "开" : "关"),
            children: h(
              "p",
              { className: "mesh-card-text" },
              cfg.requirePairing
                ? "同一内网也要两端码一致才能派发。把本机配对码复制到另一台机器的同一位置。"
                : "默认无需配对：发现即可派发。网络不完全可信（合租 / 公司 / 访客设备）时再开启。",
            ),
            footer: h(Button, { variant: "ghost", size: "sm", icon: "key", onClick: () => onConnect("pairing") }, "管理配对码"),
          });
        }

        if (card.id === "tsnet") {
          return h(HomeCard, {
            ...common,
            subtitle: tsnet ? "Tailscale · 跨网络互联" : "当前主机版本不支持",
            status: h(Badge, { kind: phase.kind }, phase.label),
            children: h(
              "p",
              { className: "mesh-card-text" },
              tsnetAddressList(tsnet).length
                ? `已连接 ${tsnetAddressList(tsnet).length} 条通道 · ${tsnetAddressList(tsnet).join(" · ")}`
                : "让不在同一网络的电脑也能互相派发任务。需要免费的 Tailscale 账号，授权码只保存一次。",
            ),
            footer: h(Button, { variant: "ghost", size: "sm", icon: "tailscale", onClick: () => onConnect("tsnet") }, "设置互联网组网"),
          });
        }

        return h(HomeCard, {
          ...common,
          subtitle: "发现方式、端口与版本",
          status: h(Badge, { kind: "muted" }, "只读"),
          children: h(
            react.Fragment,
            null,
            h("div", { className: "mesh-mini-row" }, h("span", { className: "mesh-mini-name" }, "发现"), h("span", { className: "mesh-mini-meta" }, cfg.useMulticast === false ? "主动扫描" : "组播 + 扫描")),
            h("div", { className: "mesh-mini-row" }, h("span", { className: "mesh-mini-name" }, "端口"), h("span", { className: "mesh-mini-meta" }, String(self.port || "—"))),
            h("div", { className: "mesh-mini-row" }, h("span", { className: "mesh-mini-name" }, "版本"), h("span", { className: "mesh-mini-meta" }, self.version || "—")),
          ),
          footer: h(Button, { variant: "ghost", size: "sm", icon: "terminal", onClick: () => onConnect("diag") }, "查看诊断"),
        });
      };

      return h(
        "div",
        { className: "mesh-home" },
        h(
          "div",
          { className: "mesh-home-inner" },
          firstRun,
          h(
            "div",
            { className: "mesh-home-head" },
            h(
              "div",
              null,
              h("h1", { className: "mesh-home-title" }, "主页"),
              h(
                "p",
                { className: "mesh-home-sub" },
                `${self.machine || "本机"} · 在线 ${online} / ${peers.length}`,
                focus ? " · 专注模式 · 每 15 秒刷新" : ` · 更新于 ${ago(lastOk, now)}`,
              ),
            ),
            h(
              "div",
              { className: "mesh-home-actions" },
              h(
                "div",
                { className: cls("mesh-focus-toggle", focus && "is-on") },
                h(Switch, { checked: focus, onChange: onFocusChange, label: "专注模式" }),
                h("span", { style: { cursor: "pointer" }, onClick: () => onFocusChange(!focus) }, focus ? "专注模式" : "专注"),
              ),
              editing
                ? h(Button, { variant: "primary", size: "sm", icon: "check", onClick: () => setEditing(false) }, "完成")
                : h(Button, { variant: "secondary", size: "sm", icon: "edit", onClick: () => setEditing(true) }, "自定义"),
              editing ? h(Button, { variant: "ghost", size: "sm", onClick: onReset }, "恢复默认") : null,
            ),
          ),
          editing
            ? h(
                "p",
                { className: "mesh-home-edit-hint" },
                "用 ↑ ↓ 调整顺序，用眼睛图标隐藏卡片；诊断默认隐藏，可以在下面加回来。专注模式会放慢刷新、关闭环境动效。",
              )
            : null,
          cards.length
            ? h("div", { className: "mesh-home-grid" }, cards.map((card, i) => renderCard(card, i)))
            : h(
                "div",
                { className: "mesh-home-empty" },
                h("p", null, "主页上的卡片都收起来了。"),
                h(Button, { variant: "secondary", size: "sm", onClick: onReset }, "恢复默认"),
              ),
          editing && hidden.length
            ? h(
                "div",
                { className: "mesh-home-hidden" },
                h("span", { className: "mesh-home-hidden-title" }, "已隐藏"),
                hidden.map((c) =>
                  h(Button, { key: c.id, variant: "ghost", size: "sm", icon: "plus", onClick: () => show(c.id) }, c.title),
                ),
              )
            : null,
        ),
      );
    }

    // ─────────────────────── 主页（自由卡片） ───────────────────────

    function HomeEditor({ mode, draft, onClose, onSave, onDelete }) {
      const [value, setValue] = react.useState(draft);
      const [error, setError] = react.useState("");
      const titleRef = react.useRef(null);
      const isEdit = mode === "edit";
      const typeDef = CUSTOM_TYPES.find((t) => t.value === value.type) || CUSTOM_TYPES[0];

      react.useEffect(() => {
        const t = setTimeout(() => {
          if (titleRef.current) titleRef.current.focus();
        }, 80);
        return () => clearTimeout(t);
      }, []);

      react.useEffect(() => {
        const onKey = (e) => {
          if (e.key === "Escape") onClose();
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
      }, [onClose]);

      const set = (key, next) => setValue((v) => ({ ...v, [key]: next }));
      const changeType = (next) => {
        const def = CUSTOM_TYPES.find((t) => t.value === next) || CUSTOM_TYPES[0];
        setValue((v) => ({ ...v, type: next, icon: def.icon }));
      };

      const save = () => {
        const title = String(value.title || "").trim();
        if (!title) {
          setError("先给卡片起个标题。");
          return;
        }
        const url = String(value.url || "").trim();
        if (value.type === "link") {
          try {
            const parsed = new URL(url);
            if (!/^https?:$/.test(parsed.protocol)) throw new Error("scheme");
          } catch {
            setError("链接必须是 http(s):// 开头。");
            return;
          }
        }
        onSave({
          ...value,
          title,
          url,
          text: String(value.text || "").slice(0, 1000),
          icon: value.icon || typeDef.icon,
        });
      };

      return h(
        "div",
        {
          className: "mesh-editor-layer",
          onMouseDown: (e) => {
            if (e.target === e.currentTarget) onClose();
          },
        },
        h(
          "div",
          { className: "mesh-editor", role: "dialog", "aria-modal": "true", "aria-label": isEdit ? "编辑卡片" : "新建卡片" },
          h("h2", null, isEdit ? "编辑卡片" : "新建卡片"),
          h("p", null, "选一种内容，填标题和图标；保存后会出现在主页。"),
          h(
            Field,
            { label: "类型" },
            h(Segmented, {
              value: value.type,
              onChange: changeType,
              label: "卡片类型",
              items: CUSTOM_TYPES.map((t) => ({ value: t.value, label: t.label })),
            }),
          ),
          h(
            Field,
            { label: "标题" },
            h("input", {
              ref: titleRef,
              className: "mesh-input",
              value: value.title,
              maxLength: 40,
              placeholder: "例如：本周构建任务",
              onChange: (e) => set("title", e.target.value),
            }),
          ),
          h(
            Field,
            { label: "图标" },
            h(
              "div",
              { className: "mesh-chips" },
              CUSTOM_ICONS.map((icon) =>
                h(
                  "button",
                  {
                    key: icon,
                    type: "button",
                    className: cls("mesh-icon-pick", value.icon === icon && "is-on"),
                    onClick: () => set("icon", icon),
                    title: icon,
                  },
                  h(Icon, { name: icon, size: 15 }),
                ),
              ),
            ),
          ),
          value.type === "note"
            ? h(
                Field,
                { label: "内容" },
                h("textarea", {
                  className: "mesh-textarea",
                  style: { minHeight: 100 },
                  value: value.text,
                  placeholder: "写点什么…",
                  onChange: (e) => set("text", e.target.value),
                }),
              )
            : null,
          value.type === "link"
            ? h(
                react.Fragment,
                null,
                h(
                  Field,
                  { label: "链接地址" },
                  h("input", {
                    className: "mesh-input",
                    value: value.url,
                    placeholder: "https://…",
                    onChange: (e) => set("url", e.target.value),
                  }),
                ),
                h(
                  Field,
                  { label: "说明（可选）" },
                  h("textarea", {
                    className: "mesh-textarea",
                    style: { minHeight: 72 },
                    value: value.text,
                    placeholder: "这个链接是做什么的",
                    onChange: (e) => set("text", e.target.value),
                  }),
                ),
              )
            : null,
          value.type === "status"
            ? h(
                Field,
                { label: "显示指标" },
                h(
                  "select",
                  { className: "mesh-input", value: value.metric, onChange: (e) => set("metric", e.target.value) },
                  HOME_METRICS.map((m) => h("option", { key: m.value, value: m.value }, m.label)),
                ),
              )
            : null,
          value.type === "peers"
            ? h(
                Field,
                { label: "显示哪些设备" },
                h(
                  "select",
                  { className: "mesh-input", value: value.filter, onChange: (e) => set("filter", e.target.value) },
                  h("option", { value: "all" }, "全部设备"),
                  h("option", { value: "online" }, "仅在线"),
                ),
              )
            : null,
          value.type === "tasks"
            ? h(
                Field,
                { label: "显示哪些任务" },
                h(
                  "select",
                  { className: "mesh-input", value: value.filter, onChange: (e) => set("filter", e.target.value) },
                  h("option", { value: "all" }, "全部"),
                  h("option", { value: "in" }, "收到"),
                  h("option", { value: "out" }, "发出"),
                ),
              )
            : null,
          error ? h("div", { className: "mesh-editor-error" }, error) : null,
          h(
            "div",
            { className: "mesh-editor-foot" },
            isEdit
              ? h(
                  "div",
                  { style: { marginRight: "auto" } },
                  h(ConfirmButton, {
                    label: "删除卡片",
                    confirmLabel: "确认删除？",
                    variant: "danger",
                    onConfirm: () => onDelete(value.id),
                  }),
                )
              : null,
            h(Button, { variant: "ghost", onClick: onClose }, "取消"),
            h(Button, { variant: "primary", icon: "check", onClick: save }, "保存"),
          ),
        ),
      );
    }

    function BoardCard({
      card,
      subtitle,
      status,
      editing,
      index,
      count,
      onMove,
      onHide,
      onEdit,
      onDelete,
      custom,
      size,
      onResizeStart,
      onResetSize,
      drag,
      onDragStart,
      onDragEnd,
      onDragOver,
      onDrop,
      onDragEndZone,
      children,
      footer,
    }) {
      const wide = size && size.w === 2;
      const height = size && size.h;
      const isDragging = drag && drag.draggingId === card.id;
      const isDropTarget = drag && drag.dropId === card.id;
      const isResizing = drag && drag.resizingId === card.id;
      const beginDrag = (e) => {
        if (!editing) return;
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", card.id);
        onDragStart(card.id);
      };
      return h(
        "article",
        {
          className: cls(
            "mesh-card",
            card.full && "is-full",
            wide && !card.full && "is-wide",
            height && "is-sized",
            editing && "is-editing",
            isDragging && "is-dragging",
            isDropTarget && "is-drop-target",
            isResizing && "is-resizing",
          ),
          "data-mesh-view": "home",
          "data-mesh-card": card.id,
          style: {
            animationDelay: `${Math.min(index || 0, 8) * 26}ms`,
            ...(height ? { height } : null),
          },
          draggable: editing || undefined,
          onDragStart: (e) => {
            if (!editing) return;
            if (e.target.closest("button, input, textarea, .mesh-card-resize")) {
              e.preventDefault();
              return;
            }
            beginDrag(e);
          },
          onDragEnd: () => onDragEnd(),
          onDragOver: (e) => {
            if (!editing) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            onDragOver(card.id);
          },
          onDrop: (e) => {
            if (!editing) return;
            e.preventDefault();
            onDrop(card.id);
          },
        },
        h(
          "div",
          { className: "mesh-card-head" },
          h("span", { className: "mesh-card-logo" }, h(Icon, { name: card.icon, size: card.full ? 19 : 17 })),
          h(
            "div",
            { className: "mesh-card-headtext" },
            h("div", { className: "mesh-card-title" }, card.title),
            subtitle ? h("div", { className: "mesh-card-sub" }, subtitle) : null,
          ),
          status ? h("span", { className: "mesh-card-status" }, status) : null,
          editing
            ? h(
                "span",
                {
                  className: "mesh-card-drag",
                  title: "拖动排序",
                  draggable: editing || undefined,
                  onDragStart: (e) => {
                    e.stopPropagation();
                    beginDrag(e);
                  },
                },
                h(Icon, { name: "grip", size: 13 }),
              )
            : null,
        ),
        h("div", { className: "mesh-card-body" }, children),
        editing
          ? h(
              "div",
              { className: "mesh-card-tools" },
              h(Button, { variant: "ghost", size: "sm", icon: "arrowUp", disabled: index === 0, onClick: () => onMove(card.id, -1) }, "上移"),
              h(Button, { variant: "ghost", size: "sm", icon: "arrowDown", disabled: index === count - 1, onClick: () => onMove(card.id, 1) }, "下移"),
              h(Button, { variant: "ghost", size: "sm", icon: "hide", onClick: () => onHide(card.id) }, "隐藏"),
              custom && onEdit ? h(Button, { variant: "ghost", size: "sm", icon: "edit", onClick: () => onEdit(card.id) }, "编辑") : null,
              custom && onDelete
                ? h(ConfirmButton, {
                    label: "删除",
                    confirmLabel: "确认删除？",
                    variant: "danger",
                    onConfirm: () => onDelete(card.id),
                  })
                : null,
            )
          : footer
            ? h("div", { className: "mesh-card-foot" }, footer)
            : null,
        editing
          ? h(
              "span",
              {
                className: "mesh-card-resize",
                title: "拖动调整大小；双击恢复自适应",
                onPointerDown: (e) => onResizeStart(card, e),
                onDoubleClick: (e) => {
                  e.stopPropagation();
                  onResetSize(card.id);
                },
              },
              h(Icon, { name: "resize", size: 12 }),
            )
          : null,
      );
    }

    // ─────────────────────── 主页 · 问题反馈 / 检查更新（轻入口） ───────────────────────

    /**
     * 主页页头的两个轻入口：只占一行文字，不占卡片。
     *
     * 它们最初是两张卡片，真机上看太占首屏 —— 主页要回答的是"谁在线、能不能
     * 派活"，更新和反馈是偶尔用一次的事。于是收成和「专注」「自定义」同一行的
     * 两个小字，功能一个不少：
     *   · 问题反馈 → GitHub 新建 Issue（标题/正文预填，带诊断、不含 secret）；
     *   · 检查更新 → 查一次 registry；有更新时旁边多出「新版本 vX」，点它复制
     *     升级命令；失败时多出「检查失败」，点它重试。
     * 失败**不会**显示成"已是最新"：徽标、tooltip、toast 说的都是"没查到"。
     */

    /** 反馈正文：与「诊断」同一份数据，Issue 链接里预填。 */
    function feedbackBody(state) {
      return [
        "### 发生了什么",
        "",
        "<!-- 一句话描述：做了什么、期望什么、实际发生了什么 -->",
        "",
        "### 复现步骤",
        "",
        "1. ",
        "",
        "### 诊断信息（可删掉不想公开的行）",
        "",
        "```",
        buildDiagnostics(state),
        "```",
      ].join("\n");
    }

    function feedbackIssueUrl(state) {
      const self = (state && state.self) || {};
      const title = `[反馈] Mesh ${self.version || ""}${self.machine ? ` · ${self.machine}` : ""}`.trim();
      const params = new URLSearchParams({ title, body: feedbackBody(state) });
      return `${NEW_ISSUE_URL}?${params.toString()}`;
    }

    /** 问题反馈：一个链接，直接打开预填好的新建 Issue 页。 */
    function FeedbackLink({ state }) {
      return h(
        "a",
        {
          className: "mesh-meta-link",
          href: feedbackIssueUrl(state),
          target: "_blank",
          rel: "noreferrer",
          title: `在 GitHub 提 Issue（打不开可以邮件 ${FEEDBACK_MAIL}）`,
        },
        "问题反馈",
      );
    }

    /**
     * 检查更新的展示层（纯 props）：自测可以直接给各种现场，不用联网。
     *
     * 状态优先级（写在这里是为了让"该装 / 已装待重启 / 已装待重载"不会互相盖住）：
     *   pendingUpgrade（磁盘已是目标版）→ 只给「重启」或「重载界面」；
     *   否则 hasUpdate → 给「新版本 vX」，点第一下变确认、第二下才开始装；
     *   失败 → 明确写「安装失败」，点一下重试（绝不悄悄回到"有新版本"）。
     */
    function UpdateLinkView({ phase, report, install, onCheck, onInstall, onRestart, onReload }) {
      const checking = phase === "checking";
      const state = (install && install.state) || "idle";
      const running = state === "running";
      const installFailed = state === "failed";
      const busy = checking || running;
      const pending =
        report && report.ok === true && report.pendingUpgrade && (!report.latest || report.pendingUpgrade.version === report.latest)
          ? report.pendingUpgrade
          : null;
      const hasUpdate = !!report && report.ok === true && report.hasUpdate === true;
      const failed = !!report && report.ok !== true;
      const incomparable = !!report && report.ok === true && report.comparable === false;
      const canInstall = hasUpdate && !pending && report.diskVersion !== report.latest;
      // 查完「没有新版本」以前什么都不渲染，看上去就像检查没生效；
      // 这里补一个结果：已是最新 vX（点完能看见查到的版本号）。
      const upToDate =
        !!report && report.ok === true && !hasUpdate && !incomparable && !pending && !!(report.latest || report.current);
      const label = checking ? "检查中…" : "检查更新";
      const title = failed
        ? `上次检查失败：${String(report.error || "未知原因")}（点一下重试）`
        : incomparable
          ? `当前 v${report.current} 与 registry 返回的 v${report.latest} 无法比较，点一下重新检查`
          : hasUpdate
            ? `当前 v${report.current} → 最新 v${report.latest}；点一下重新检查`
            : "查一下有没有新版本";
      return h(
        react.Fragment,
        null,
        h(
          "button",
          {
            type: "button",
            className: cls("mesh-meta-link", busy && "is-busy"),
            onClick: onCheck,
            disabled: busy,
            title,
            "aria-label": "检查更新",
            "aria-busy": busy || undefined,
          },
          label,
        ),
        pending
          ? h(
              "span",
              { className: "mesh-meta-pill", title: pending.at ? `安装于 ${pending.at}` : undefined },
              `已安装 v${pending.version}`,
            )
          : null,
        upToDate
          ? h(
              "span",
              {
                className: "mesh-meta-pill",
                title: `当前 v${report.current}；registry 最新 v${report.latest || report.current}${report.cached ? "（本次为缓存结果）" : ""}`,
              },
              `已是最新 v${report.latest || report.current}`,
            )
          : null,
        pending && pending.restartRequired
          ? h(
              "button",
              {
                type: "button",
                className: "mesh-meta-link is-update",
                onClick: onRestart,
                title: "重启 DSH 让新版本生效（会中断当前会话）",
              },
              "重启生效",
            )
          : null,
        pending && !pending.restartRequired
          ? h(
              "button",
              {
                type: "button",
                className: "mesh-meta-link is-update",
                onClick: onReload,
                title: "这次只改了界面，重载界面即可生效",
              },
              "重载界面",
            )
          : null,
        !pending && canInstall
          ? h(
              "button",
              {
                type: "button",
                className: cls("mesh-meta-link is-update", installFailed && "is-warn"),
                onClick: onInstall,
                disabled: running,
                title: installFailed
                  ? `上次安装失败：${String(install.error || "未知原因")}；点一下重试`
                  : `安装 v${report.latest}（先弹确认，再下载、校验、替换）`,
                "aria-label": `安装 v${report.latest}`,
              },
              installFailed ? "安装失败" : running ? "安装中…" : `新版本 v${report.latest}`,
            )
          : null,
        failed && !canInstall
          ? h(
              "button",
              { type: "button", className: "mesh-meta-link is-warn", onClick: onCheck, title: report.error },
              "检查失败",
            )
          : null,
        incomparable
          ? h(
              "button",
              { type: "button", className: "mesh-meta-link is-warn", onClick: onCheck, title },
              "无法比较",
            )
          : null,
      );
    }

    /**
     * 安装确认弹窗：一次点击就打开，把"要发生什么"说清楚再动手。
     *
     * 为什么不是"点两下"：旧版把第一次点击做成静默确认态，按钮文案虽然变了，
     * 但没有别的提示，很多人点一下就以为装完了（真机反馈：点一次就重启，
     * 结果还是旧版本）。确认应该是一个看得见的弹窗，而不是一个容易错过的按钮状态。
     */
    function InstallConfirm({ report, busy, onCancel, onConfirm }) {
      const to = report && report.latest ? String(report.latest) : "";
      const from = report ? String(report.current || report.diskVersion || "?") : "?";
      react.useEffect(() => {
        const onKey = (e) => {
          if (e.key === "Escape" && !busy) onCancel();
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
      }, [busy, onCancel]);
      if (!report || report.hasUpdate !== true || !to) return null;
      return h(
        "div",
        {
          className: "mesh-confirm-layer",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": `安装 v${to}`,
          onClick: (e) => {
            if (e.target === e.currentTarget && !busy) onCancel();
          },
        },
        h(
          "div",
          { className: "mesh-confirm-card" },
          h(
            "div",
            { className: "mesh-confirm-head" },
            h(Icon, { name: "arrowUp", size: 15 }),
            h("span", { className: "mesh-confirm-title" }, `安装 Mesh v${to}？`),
          ),
          h(
            "div",
            { className: "mesh-confirm-body" },
            h(
              "p",
              null,
              "当前 ",
              h("span", { className: "mesh-confirm-ver" }, `v${from}`),
              " → 目标 ",
              h("span", { className: "mesh-confirm-ver" }, `v${to}`),
            ),
            h(
              "ul",
              { className: "mesh-confirm-list" },
              h("li", null, "从 npm 下载，并校验 sha512"),
              h("li", null, "可加载检查通过后才替换文件；旧版本会备份，可回滚"),
              h("li", null, "装完在顶部点「重启生效」；只改界面时会提示重载即可"),
            ),
            h("p", { className: "mesh-confirm-warn" }, "重启 DSH 会中断当前会话。"),
          ),
          h(
            "div",
            { className: "mesh-confirm-foot" },
            h(Button, { variant: "ghost", disabled: busy, onClick: onCancel }, "取消"),
            h(
              Button,
              { variant: "primary", loading: busy, onClick: onConfirm },
              busy ? "安装中…" : `安装 v${to}`,
            ),
          ),
        ),
      );
    }

    /**
     * 检查更新的容器：进主页**静默**查一次（宿主机缓存 30 分钟），点一下强查。
     * 点「新版本」→ 弹确认框 → 点「安装」才真的动手。
     */
    function UpdateLink({ push }) {
      const [phase, setPhase] = react.useState("idle");
      const [report, setReport] = react.useState(null);
      const [install, setInstall] = react.useState({ state: "idle", error: "" });
      // 安装确认弹窗：点「新版本」打开，点「安装」才真的开始
      const [confirmOpen, setConfirmOpen] = react.useState(false);
      const alive = react.useRef(true);
      const run = react.useCallback(
        async (force, announce) => {
          setPhase("checking");
          try {
            const r = await apiGet(`/update${force ? "?force=1" : ""}`);
            if (!alive.current) return;
            const next = r && typeof r === "object" ? r : { ok: false, error: "主机没有返回结果" };
            setReport(next);
            setPhase("done");
            if (!announce) return;
            if (next.ok !== true) {
              push("error", `没查到最新版本：${String(next.error || "未知原因")}`);
            } else if (next.comparable === false) {
              push("error", `版本号无法比较：v${next.current} vs v${next.latest}，请到 Release 页面确认`);
            } else if (next.pendingUpgrade && (!next.latest || next.pendingUpgrade.version === next.latest)) {
              push(
                "success",
                next.pendingUpgrade.restartRequired
                  ? `已安装 v${next.pendingUpgrade.version}，重启 DSH 后生效`
                  : `已安装 v${next.pendingUpgrade.version}，重载界面后生效`,
              );
            } else if (next.hasUpdate) {
              push("success", `有新版本 v${next.latest}（当前 v${next.current}），点「新版本」一键安装`);
            } else {
              push("success", `已是最新（v${next.current}）`);
            }
          } catch (e) {
            if (!alive.current) return;
            setReport({ ok: false, error: String((e && e.message) || e) });
            setPhase("done");
            if (announce) push("error", `没查到最新版本：${String((e && e.message) || e)}`);
          }
        },
        [push],
      );
      react.useEffect(() => {
        alive.current = true;
        run(false, false);
        return () => {
          alive.current = false;
        };
      }, [run]);
      const startInstall = react.useCallback(async () => {
        if (!report || report.ok !== true || !report.latest) return;
        setConfirmOpen(false);
        setInstall({ state: "running", error: "" });
        try {
          const r = await api("/upgrade", { version: report.latest });
          if (!alive.current) return;
          if (!r || r.ok !== true) {
            setInstall({ state: "failed", error: apiErr(r) });
            push("error", `安装失败：${apiErr(r)}`);
            return;
          }
          setInstall({ state: "idle", error: "" });
          if (r.upToDate || r.installed === false) {
            push("success", `v${report.latest} 已经在磁盘上，不用重复安装`);
          } else if (r.restartRequired) {
            push("success", `已安装 v${r.version}，重启 DSH 后生效（旧版已备份，可回滚）`);
          } else if (r.reloadRequired) {
            push("success", `已安装 v${r.version}，点「重载界面」即可生效`);
          } else {
            push("success", `已安装 v${r.version}`);
          }
          await run(true, false);
        } catch (e) {
          if (!alive.current) return;
          setInstall({ state: "failed", error: String((e && e.message) || e) });
          push("error", `安装失败：${String((e && e.message) || e)}`);
        }
      }, [push, report, run]);

      const restart = react.useCallback(async () => {
        try {
          const r = await api("/upgrade/restart", {});
          if (r && r.ok) push("success", "正在重启 DSH，窗口会自动回来…");
          else push("error", (r && r.error) || "当前宿主没有可用的重启入口，请手动重启 DSH");
        } catch (e) {
          push("error", String((e && e.message) || e));
        }
      }, [push]);

      const reload = react.useCallback(async () => {
        // 先问宿主有没有内置重载入口（DSH Desktop 有：和「开发者选项 → 重新加载
        // 界面」同一个动作）；没有才用页面自身 reload。两种都只重载渲染器，
        // 不重启宿主。
        try {
          const r = await api("/upgrade/reload", {});
          if (r && r.ok) {
            push("success", "正在重新加载界面…");
            return;
          }
        } catch {
          /* 落到页面自身重载 */
        }
        try {
          window.location.reload();
        } catch {
          push("error", "无法自动重载，请按 Cmd/Ctrl+R 手动重载界面");
        }
      }, [push]);

      return h(
        react.Fragment,
        null,
        h(UpdateLinkView, {
          phase,
          report,
          install,
          onCheck: () => run(true, true),
          onInstall: () => setConfirmOpen(true),
          onRestart: restart,
          onReload: reload,
        }),
        confirmOpen
          ? h(InstallConfirm, {
              report,
              busy: install.state === "running",
              onCancel: () => setConfirmOpen(false),
              onConfirm: startInstall,
            })
          : null,
      );
    }

    function HomeMetaLinks({ state, push }) {
      return h("div", { className: "mesh-home-meta" }, h(FeedbackLink, { state }), h(UpdateLink, { push }));
    }

    // ─────────────────────── 主页 · 派发任务 ───────────────────────

    /**
     * 主页底部的常驻派发入口。
     *
     * 设备页的派发是「先选设备再写指令」的弹层；主页这里反过来——目标默认取
     * 第一台设备，写完成文直接 ⌘/Ctrl+Enter 发出去。所以目标选择器必须显示
     * 在线状态，离线时按钮禁用并说明原因，不能静默失败。
     */
    function DispatchPanel({ peers, hostDown, disabled, onScan, scanning, onDispatched, density }) {
      const targets = (peers || []).filter((p) => p && !p.self);
      const onlineCount = targets.filter((p) => p.online).length;
      const [peerId, setPeerId] = react.useState("");
      const [task, setTask] = react.useState("");
      const [thread, setThread] = react.useState("");
      const [busy, setBusy] = react.useState(false);
      const [note, setNote] = react.useState(null);
      const taRef = react.useRef(null);

      const chosen = targets.find((p) => p.id === peerId) || targets[0] || null;
      const canSend = !!chosen && !!chosen.online && !!String(task).trim() && !busy && !hostDown && !disabled;

      const send = async () => {
        if (!canSend) return;
        setBusy(true);
        setNote(null);
        try {
          const r = await api("/send", { peer: chosen.machine, task, thread: String(thread).trim() });
          if (r && r.ok) {
            setNote({ ok: true, text: `已派发给 ${chosen.machine}${r.id ? `（${r.id}）` : ""}，回执会进入新会话` });
            setTask("");
            if (onDispatched) onDispatched(chosen, r);
          } else {
            setNote({ ok: false, text: `派发失败：${apiErr(r)}` });
          }
        } catch (e) {
          setNote({ ok: false, text: `派发失败：${String((e && e.message) || e)}` });
        } finally {
          setBusy(false);
        }
      };

      const reason = hostDown
        ? "与主机失去联系，暂时发不出去"
        : disabled
          ? "当前不可用"
          : !targets.length
            ? "还没有发现其他设备，先让对端也打开 Mesh"
            : !chosen || !chosen.online
              ? `${(chosen && chosen.machine) || "这台设备"}当前离线，换一台在线设备`
              : "";

      return h(
        "section",
        { className: cls("mesh-dispatch", density === "compact" && "is-dense"), "aria-label": "派发任务" },
        h(
          "div",
          { className: "mesh-dispatch-head" },
          h("span", { className: "mesh-dispatch-icon" }, h(Icon, { name: "send", size: 15 })),
          h(
            "div",
            { className: "mesh-dispatch-title" },
            h("div", { className: "mesh-dispatch-name" }, "派发任务"),
            h(
              "div",
              { className: "mesh-dispatch-sub" },
              targets.length
                ? `${onlineCount} / ${targets.length} 台在线 · 指令交给对端执行，结果由对端回派`
                : "还没有发现其他设备，先让对端也打开 Mesh",
            ),
          ),
          targets.length
            ? h(
                "div",
                { className: "mesh-dispatch-status" },
                h(Badge, { kind: chosen && chosen.online ? "ok" : "muted" }, chosen && chosen.online ? "在线" : "离线"),
              )
            : h(Button, { variant: "secondary", size: "sm", icon: "scan", onClick: onScan, loading: !!scanning }, "局域网探测"),
        ),
        h(
          "div",
          { className: "mesh-dispatch-form" },
          h(
            Field,
            { label: "发给" },
            h(
              "select",
              {
                className: "mesh-input",
                value: chosen ? chosen.id : "",
                disabled: !targets.length,
                onChange: (e) => setPeerId(e.target.value),
                "aria-label": "目标设备",
              },
              targets.length
                ? targets.map((p) =>
                    h("option", { key: p.id, value: p.id }, `${p.machine || "未命名设备"}${p.online ? "" : "（离线）"}`),
                  )
                : h("option", { value: "" }, "暂无设备"),
            ),
          ),
          h(
            Field,
            { label: "要对方做什么？" },
            h("textarea", {
              ref: taRef,
              className: "mesh-textarea mesh-dispatch-text",
              value: task,
              placeholder: "例如：拉取最新代码，重新构建并重启 web 服务，然后把结果回报给我。",
              onChange: (e) => setTask(e.target.value),
              onKeyDown: (e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  send();
                }
              },
              "aria-label": "任务内容",
            }),
          ),
        ),
        h(
          Fold,
          { title: "高级", right: String(thread).trim() ? String(thread).trim() : "线程标识" },
          h(
            Field,
            { hint: "同一个线程标识会把多次派发串成一段对话。留空也可以。" },
            h("input", {
              className: "mesh-input",
              value: thread,
              placeholder: "例如 build-web",
              onChange: (e) => setThread(e.target.value),
            }),
          ),
        ),
        note
          ? h("div", { className: cls("mesh-dispatch-msg", note.ok ? "is-ok" : "is-err"), role: "status" }, note.text)
          : null,
        h(
          "div",
          { className: "mesh-dispatch-foot" },
          h(
            "span",
            { className: "mesh-dispatch-hint" },
            reason || "派发是异步的：这里成功只代表对端已接收。⌘/Ctrl + Enter 发送。",
          ),
          h(
            "div",
            { className: "mesh-dispatch-actions" },
            h(Button, { variant: "ghost", size: "sm", disabled: !String(task) || busy, onClick: () => setTask("") }, "清空"),
            h(
              Button,
              { variant: "primary", size: "sm", icon: "send", loading: busy, disabled: !canSend, onClick: send },
              busy ? "派发中…" : "发送",
            ),
          ),
        ),
      );
    }

    function HomeBoard({
      state,
      self,
      peers,
      tasks,
      now,
      lastOk,
      focus,
      layout,
      sizes = {},
      customCards = [],
      density = "comfortable",
      onLayoutChange,
      onFocusChange,
      onSizesChange,
      onCustomCardsChange,
      onDensityChange,
      onReset,
      onDevices,
      onTasks,
      onConnect,
      onWeb,
      onSsh,
      onForget,
      forgetBusy,
      onScan,
      scanning,
      onDemo,
      firstRun,
      hostDown,
      onDispatched,
      push,
      reload,
      approvalPolicy,
    }) {
      const [editing, setEditing] = react.useState(false);
      const [drag, setDrag] = react.useState({ draggingId: null, dropId: null, resizingId: null });
      const dragRef = react.useRef({ draggingId: null, dropId: null, resizingId: null });
      const [resizing, setResizing] = react.useState(null);
      const [editor, setEditor] = react.useState(null);
      const [topoOpen, setTopoOpen] = react.useState(false);
      // 主页 agent 栏的「＋」：手动对端地址 + 当前选择的扫描网段。
      const [manualOpen, setManualOpen] = react.useState(false);
      const [manualAddr, setManualAddr] = react.useState("");
      const [manualBusy, setManualBusy] = react.useState(false);
      const [manualNote, setManualNote] = react.useState(null);
      const [scanRange, setScanRange] = react.useState(() => {
        try { return localStorage.getItem("mesh.scanRange") || ""; } catch { return ""; }
      });
      const [rangeBusy, setRangeBusy] = react.useState(false);
      const saveScanRange = (v) => {
        setScanRange(v);
        try { localStorage.setItem("mesh.scanRange", v); } catch { /* 无痕模式等 */ }
      };
      const addManualPeerNow = async () => {
        const addr = String(manualAddr || "").trim();
        if (!addr || manualBusy) return;
        setManualBusy(true);
        setManualNote(null);
        try {
          const r = await api("/peers/manual", { address: addr });
          if (r && r.ok) {
            setManualNote({ ok: true, text: r.duplicate ? `${addr} 已在列表里` : `已添加 ${addr}，正在探测` });
            setManualAddr("");
            if (reload) await reload();
          } else {
            setManualNote({ ok: false, text: `添加失败：${apiErr(r)}` });
          }
        } catch (e) {
          setManualNote({ ok: false, text: `添加失败：${String((e && e.message) || e)}` });
        } finally {
          setManualBusy(false);
        }
      };
      const scanRangeNow = async () => {
        if (rangeBusy) return;
        setRangeBusy(true);
        try {
          const r = await api("/scan", String(scanRange || "").trim() ? { range: String(scanRange).trim() } : {});
          if (r && r.ok) {
            push && push("success", `扫描完成：发现 ${r.found ?? 0} 台（探测 ${r.scanned ?? "?"} 个地址${String(scanRange || "").trim() ? "，网段 " + String(scanRange).trim() : ""}）`);
            if (reload) await reload();
          } else {
            push && push("error", `扫描失败：${apiErr(r)}`);
          }
        } catch (e) {
          push && push("error", `扫描失败：${String((e && e.message) || e)}`);
        } finally {
          setRangeBusy(false);
        }
      };
      const cfg = (state && state.config) || {};
      // 与「设备」页同一套两级审批：主页的设备卡也能直接开关。
      const approval = approvalPolicy || (state && state.approvalPolicy) || { mode: "allow", peers: {} };
      const approvalAskOf = (peer) => {
        const key = String((peer && peer.machine) || "").toLowerCase();
        const v = approval.peers && approval.peers[key];
        if (v === "ask") return true;
        if (v === "allow") return false;
        return approval.mode === "ask";
      };
      const setApproval = async (body, okText) => {
        try {
          const r = await api("/approval/policy", body);
          if (r && r.ok) push && push("success", okText);
          else push && push("error", apiErr(r));
        } catch (e) {
          push && push("error", String((e && e.message) || e));
        }
        if (reload) await reload();
      };
      const toggleApprovalMode = () =>
        setApproval(
          { mode: approval.mode === "ask" ? "allow" : "ask" },
          approval.mode === "ask" ? "已关闭审批：所有设备免确认" : "已开启审批：每台未批准的设备都要手动允许",
        );
      const toggleApprovalPeer = (peer) =>
        setApproval(
          { peer: String((peer && peer.machine) || "").toLowerCase(), mode: approvalAskOf(peer) ? "allow" : "ask" },
          approvalAskOf(peer) ? `${peer.machine} 已改为免确认` : `${peer.machine} 已改为需要手动允许`,
        );
      const tsnet = state && state.tsnet;
      const phase = tsnetPhase(tsnet);
      const online = peers.filter((p) => p && p.online).length;
      const allCards = [...HOME_CARDS, ...customCards];
      const cards = layout.map((id) => allCards.find((c) => c.id === id)).filter(Boolean);
      const hidden = allCards.filter((c) => !layout.includes(c.id));

      const move = (id, dir) => {
        const i = layout.indexOf(id);
        const j = i + dir;
        if (i < 0 || j < 0 || j >= layout.length) return;
        const next = layout.slice();
        [next[i], next[j]] = [next[j], next[i]];
        onLayoutChange(next);
      };
      const hide = (id) => onLayoutChange(layout.filter((x) => x !== id));
      const show = (id) => onLayoutChange([...layout, id]);

      const dragStart = (id) => {
        dragRef.current = { ...dragRef.current, draggingId: id, dropId: null };
        setDrag((d) => ({ ...d, draggingId: id, dropId: null }));
      };
      const dragOver = (id) => {
        dragRef.current = { ...dragRef.current, dropId: id };
        setDrag((d) => (d.dropId === id ? d : { ...d, dropId: id }));
      };
      const dragEnd = () => {
        dragRef.current = { draggingId: null, dropId: null, resizingId: null };
        setDrag({ draggingId: null, dropId: null, resizingId: null });
      };
      const dropCard = (targetId) => {
        const draggingId = dragRef.current.draggingId;
        const from = layout.indexOf(draggingId);
        if (from < 0) {
          dragEnd();
          return;
        }
        const to = targetId === "__end__" ? layout.length : layout.indexOf(targetId);
        if (to < 0) {
          dragEnd();
          return;
        }
        const next = layout.slice();
        const [item] = next.splice(from, 1);
        const insertAt = targetId === "__end__" ? next.length : to;
        next.splice(insertAt, 0, item);
        onLayoutChange(next);
        dragEnd();
      };

      const startResize = (card, e) => {
        e.preventDefault();
        e.stopPropagation();
        const el = e.currentTarget.closest(".mesh-card");
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const base = sizes[card.id] || { w: card.full ? 2 : 1, h: null };
        const start = {
          id: card.id,
          x: e.clientX,
          y: e.clientY,
          w: base.w === 2 ? 2 : 1,
          h: rect.height,
          full: !!card.full,
        };
        let last = { w: start.w, h: Math.round(rect.height) };
        setResizing({ ...start, ...last });
        dragRef.current = { ...dragRef.current, resizingId: card.id };
        setDrag((d) => ({ ...d, resizingId: card.id }));
        const move = (ev) => {
          const dx = ev.clientX - start.x;
          const dy = ev.clientY - start.y;
          const w = start.full ? 2 : dx > 90 ? 2 : dx < -90 ? 1 : start.w;
          const h = Math.max(140, Math.min(520, Math.round((start.h + dy) / 8) * 8));
          last = { w, h };
          setResizing({ ...start, w, h });
        };
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", finish);
          window.removeEventListener("pointercancel", finish);
          onSizesChange(card.id, { w: last.w, h: last.h });
          setResizing(null);
          dragRef.current = { ...dragRef.current, resizingId: null };
          setDrag((d) => ({ ...d, resizingId: null }));
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", finish);
        window.addEventListener("pointercancel", finish);
      };

      const sizeFor = (card) => {
        if (resizing && resizing.id === card.id) return { w: resizing.w, h: resizing.h };
        const s = sizes[card.id];
        return s || { w: card.full ? 2 : 1, h: null };
      };

      const openNew = () =>
        setEditor({
          mode: "new",
          draft: {
            id: newCustomId(),
            custom: true,
            type: "note",
            icon: "note",
            title: "",
            text: "",
            url: "",
            metric: "online",
            filter: "all",
          },
        });
      const openEdit = (id) => {
        const card = customCards.find((c) => c.id === id);
        if (card) setEditor({ mode: "edit", draft: { ...card } });
      };
      const saveCustom = (value) => {
        if (editor && editor.mode === "new") {
          const card = { ...value, custom: true };
          onCustomCardsChange([...customCards, card]);
          onLayoutChange([...layout, card.id]);
        } else {
          onCustomCardsChange(customCards.map((c) => (c.id === value.id ? { ...c, ...value, custom: true } : c)));
        }
        setEditor(null);
      };
      const removeCustom = (id) => {
        onCustomCardsChange(customCards.filter((c) => c.id !== id));
        onLayoutChange(layout.filter((x) => x !== id));
        onSizesChange(id, null);
      };

      const metricValue = (metric) => {
        if (metric === "online") return `${online} / ${peers.length}`;
        if (metric === "pairing") return cfg.requirePairing ? "开" : "关";
        if (metric === "tsnet") return tsnet ? phase.label : "未启用";
        if (metric === "updated") return ago(lastOk, now);
        return String(self.port || "—");
      };
      const metricLabel = (metric) => (HOME_METRICS.find((m) => m.value === metric) || HOME_METRICS[0]).label;

      // 本机 agent（节点注册表）：概览与 agent 卡片都要展示。
      const localAgents = (state && Array.isArray(state.localAgents) ? state.localAgents : []).filter((a) => a && a.agentId);
      const selfName = (self && self.machine) || "本机";

      /**
       * 按 agent 展开的卡片行：本机 agent 在前，远端按对端上报的 agents 展开；
       * 旧版对端不报 agents → 一行「机器名（默认 agent）」。
       */
      const agentRows = (filter) => {
        const rows = [];
        for (const a of localAgents) {
          const sv = agentStateView(a);
          rows.push({
            key: `local:${a.agentId}`,
            label: a.label || a.kind || a.agentId,
            machine: selfName,
            agentId: a.agentId,
            status: a.status,
            presence: a.presence || "",
            delivery: a.delivery || "",
            stateView: sv,
            realtime: a.delivery === "push" || a.delivery === "hook",
            // 本机 agent 也要按心跳判在线：注册过 ≠ 进程还活着。
            online: a.status !== "offline",
            local: true,
          });
        }
        for (const p of peers.filter((x) => filter !== "online" || x.online)) {
          const ags = (Array.isArray(p.agents) ? p.agents : []).filter((a) => a && a.agentId);
          if (ags.length) {
            for (const a of ags) {
              const sv = p.online ? agentStateView(a) : { dot: "idle", label: "离线", title: "所属节点离线" };
              rows.push({
                key: `${p.id}:${a.agentId}`,
                label: a.label || a.kind || a.agentId,
                machine: p.machine,
                agentId: a.agentId,
                status: a.status,
                presence: a.presence || "",
                delivery: a.delivery || "",
                stateView: sv,
                realtime: !!p.online && (a.delivery === "push" || a.delivery === "hook"),
                online: !!p.online,
                local: false,
                peer: p,
              });
            }
          } else {
            rows.push({
              key: p.id,
              label: p.machine || "未命名节点",
              machine: p.machine,
              agentId: "",
              status: "",
              stateView: { dot: p.online ? "ok" : "idle", label: p.online ? "在线" : "离线", title: p.online ? "旧版节点默认 agent" : "节点离线" },
              realtime: false,
              online: !!p.online,
              local: false,
              legacy: true,
              peer: p,
            });
          }
        }
        // 主页 agent list：在线优先，其次实时可唤醒（push/hook）优先，再本机优先、名字稳定排序。
        rows.sort(
          (a, b) =>
            Number(b.online) - Number(a.online) ||
            Number(b.realtime) - Number(a.realtime) ||
            Number(b.local) - Number(a.local) ||
            String(a.machine || "").localeCompare(String(b.machine || "")) ||
            String(a.agentId || "").localeCompare(String(b.agentId || "")),
        );
        return rows;
      };

      const miniAgentRows = (filter) => {
        const rows = agentRows(filter);
        if (!rows.length) {
          return h("p", { className: "mesh-card-text" }, "还没有发现 agent。本机 CC / Codex 启动后会自动出现；远端装上新版也会上报。");
        }
        return rows.slice(0, 5).map((r) => {
          const sv = r.stateView || { dot: r.online ? "ok" : "idle", label: r.online ? "在线" : "离线", title: "" };
          const metaText = r.local
            ? `本机 · ${sv.label}`
            : r.legacy
              ? "默认 agent"
              : `${r.machine}${r.agentId ? ` · ${r.agentId}` : ""} · ${sv.label}`;
          return h(
            "div",
            { key: r.key, className: "mesh-mini-row", "data-mesh-agent": r.agentId || "", title: sv.title },
            h(Dot, { kind: sv.dot }),
            h("span", { className: "mesh-mini-name" }, r.label),
            h("span", { className: "mesh-mini-meta" }, metaText),
            !r.local && r.peer && onForget
              ? h(ForgetPeerButton, { peer: r.peer, onForget, busy: forgetBusy === r.peer.id, variant: "mini" })
              : null,
          );
        });
      };

      const miniPeers = (filter) => {
        const list = peers.filter((p) => filter !== "online" || p.online);
        return list.length
          ? list.slice(0, 3).map((p) =>
              h(
                "div",
                { key: p.id, className: "mesh-mini-row" },
                h(Dot, { kind: p.online ? "ok" : "idle" }),
                h("span", { className: "mesh-mini-name" }, p.machine || "未命名设备"),
                h("span", { className: "mesh-mini-meta" }, p.online ? `在线 · ${osLabel(p.os)}` : `${ago(p.lastSeen, now)}`),
                // 与「设备」页同一组入口：访问 DSH Web / SSH 终端
                h(
                  "span",
                  { className: "mesh-mini-actions" },
                  onWeb
                    ? h(
                        "button",
                        {
                          type: "button",
                          className: "mesh-mini-act",
                          title: `访问 ${p.machine || "对端"} 的 DSH Web`,
                          "aria-label": `访问 ${p.machine || "对端"} 的 DSH Web`,
                          disabled: !p.online,
                          onClick: () => onWeb(p),
                        },
                        h(DshMark, { size: 14 }),
                      )
                    : null,
                  onSsh
                    ? h(
                        "button",
                        {
                          type: "button",
                          className: "mesh-mini-act",
                          title: `SSH 连接到 ${p.machine || "对端"}`,
                          "aria-label": `SSH 连接到 ${p.machine || "对端"}`,
                          disabled: !p.online,
                          onClick: () => onSsh(p),
                        },
                        h(Icon, { name: "terminal", size: 14 }),
                      )
                    : null,
                  // 审批开关：与设备页同一个策略（节点级单设备），默认免确认。
                  onForget
                    ? h(
                        "span",
                        { className: "mesh-mini-approval", onClick: (e) => e.stopPropagation() },
                        h("span", { className: "mesh-approval-label" }, approvalAskOf(p) ? "需允许" : "免确认"),
                        h(Switch, {
                          checked: approvalAskOf(p),
                          label: approvalAskOf(p)
                            ? `${p.machine || "对端"}：需要手动允许（点击改为免确认）`
                            : `${p.machine || "对端"}：免确认（点击改为需要允许）`,
                          onChange: () => toggleApprovalPeer(p),
                        }),
                      )
                    : null,
                  // 与设备页同一个入口：只删本机这份记录，两步确认
                  onForget ? h(ForgetPeerButton, { peer: p, onForget, busy: forgetBusy === p.id, variant: "mini" }) : null,
                ),
              ),
            )
          : h("p", { className: "mesh-card-text" }, "还没有发现其他节点。扫描本网段，或让对方也打开 Mesh。");
      };
      const miniTasks = (filter) => {
        const list = tasks.filter((t) => filter === "all" || t.dir === filter);
        return list.length
          ? list.slice(0, 2).map((t) => {
              const meta = taskMeta(t);
              return h(
                "div",
                { key: t.key, className: "mesh-mini-row" },
                h(Icon, { name: t.dir === "out" ? "arrowOut" : "arrowIn", size: 12 }),
                h("span", { className: "mesh-mini-name" }, t.peer),
                h("span", { className: "mesh-mini-meta" }, `${meta.label} · ${ago(t.at, now)}`),
              );
            })
          : h("p", { className: "mesh-card-text" }, filter === "all" ? "还没有任务。去设备页给某台电脑派一个。" : "这个方向还没有任务。");
      };

      const renderCard = (card, index) => {
        const common = {
          key: card.id,
          card,
          editing,
          index,
          count: cards.length,
          onMove: move,
          onHide: hide,
          size: sizeFor(card),
          onResizeStart: startResize,
          onResetSize: (id) => onSizesChange(id, null),
          drag,
          onDragStart: dragStart,
          onDragEnd: dragEnd,
          onDragOver: dragOver,
          onDrop: dropCard,
        };

        if (isCustomCard(card)) {
          let subtitle = "自定义卡片";
          let status = h(Badge, { kind: "accent" }, "自定义");
          let children = null;
          let footer = null;
          if (card.type === "note") {
            subtitle = "便签";
            children = h("p", { className: "mesh-card-text is-pre" }, card.text || "空便签");
          } else if (card.type === "link") {
            subtitle = "链接";
            children = h(
              react.Fragment,
              null,
              card.text ? h("p", { className: "mesh-card-text" }, card.text) : null,
              card.url
                ? h("a", { className: "mesh-card-link", href: card.url, target: "_blank", rel: "noreferrer" }, "打开链接 ↗")
                : h("p", { className: "mesh-card-text" }, "还没有填写链接"),
            );
          } else if (card.type === "status") {
            subtitle = metricLabel(card.metric);
            children = h(
              "div",
              { className: "mesh-hero-stat" },
              h("span", { className: "mesh-hero-stat-value" }, metricValue(card.metric)),
              h("span", { className: "mesh-hero-stat-label" }, metricLabel(card.metric)),
            );
          } else if (card.type === "peers") {
            const list = peers.filter((p) => card.filter !== "online" || p.online);
            subtitle = `${list.length} ${card.filter === "online" ? "个在线节点" : "个节点"}`;
            // 全局审批开关也放在主页设备卡里（不只是「设备」页）。
            status = h(
              react.Fragment,
              null,
              h(Badge, { kind: list.length ? "ok" : "muted" }, `${list.length}`),
              h(
                "span",
                { className: "mesh-mini-approval" },
                h("span", { className: "mesh-approval-label" }, approval.mode === "ask" ? "全部需允许" : "免确认"),
                h(Switch, {
                  checked: approval.mode === "ask",
                  label:
                    approval.mode === "ask"
                      ? "所有设备都需要手动允许（点击关闭）"
                      : "所有设备免确认（点击开启审批）",
                  onChange: toggleApprovalMode,
                }),
              ),
            );
            children = miniAgentRows(card.filter);
            footer = h(Button, { variant: "ghost", size: "sm", icon: "device", onClick: onDevices }, "查看全部设备");
          } else {
            const list = tasks.filter((t) => card.filter === "all" || t.dir === card.filter);
            subtitle = `${list.length} 条任务`;
            status = h(Badge, { kind: "muted" }, `${list.length}`);
            children = miniTasks(card.filter);
            footer = h(Button, { variant: "ghost", size: "sm", icon: "tasks", onClick: onTasks }, "查看全部任务");
          }
          return h(BoardCard, {
            ...common,
            subtitle,
            status,
            custom: true,
            onEdit: openEdit,
            onDelete: removeCustom,
            children,
            footer,
          });
        }

        if (card.id === "overview") {
          return h(BoardCard, {
            ...common,
            subtitle: `${osLabel(self.platform)} · 本机`,
            status: h(Status, { kind: "ok" }, "本机在线"),
            children: h(
              react.Fragment,
              null,
              h(
                "div",
                { className: "mesh-hero-row" },
                h("span", { className: "mesh-hero-name" }, self.machine || "本机"),
                h("span", { className: "mesh-hero-address" }, shortAddress(self.host, self.port)),
              ),
              h(
                "div",
                { className: "mesh-hero-stats" },
                h(HomeStat, { label: "在线节点", value: `${online} / ${peers.length}` }),
                h(HomeStat, { label: "本机 agent", value: `${localAgents.length}` }),
                h(HomeStat, { label: "配对码", value: cfg.requirePairing ? "开" : "关" }),
                h(HomeStat, { label: "跨网络", value: tsnet ? phase.label : "未启用" }),
              ),
              localAgents.length
                ? h(
                    "p",
                    { className: "mesh-card-text", "data-mesh-local-agents": "" },
                    `本机 agent：${localAgents.map((a) => a.label || a.kind || a.agentId).join("、")}`,
                  )
                : null,
              h(HomeSwitchBar, { sw: state && state.switch, push, reload }),
              h(
                "div",
                { className: "mesh-range-row", style: { display: "flex", gap: 6, alignItems: "center", marginTop: 10, flexWrap: "wrap" } },
                h("span", { className: "muted" }, "扫描网段"),
                h("input", {
                  className: "mesh-input",
                  list: "mesh-range-options",
                  style: { flex: "1 1 160px", minWidth: 140 },
                  value: scanRange,
                  placeholder: "自动（可填 192.168.1.0/24）",
                  "aria-label": "扫描网段",
                  onChange: (e) => saveScanRange(e.target.value),
                  onKeyDown: (e) => {
                    if (e.key === "Enter") scanRangeNow();
                  },
                }),
                h(
                  "datalist",
                  { id: "mesh-range-options" },
                  (Array.isArray(cfg.scanRanges) ? cfg.scanRanges : []).map((r) => h("option", { key: String(r), value: String(r) })),
                ),
                h(
                  Button,
                  { variant: "ghost", size: "sm", icon: "scan", loading: rangeBusy, onClick: scanRangeNow },
                  "按网段扫描",
                ),
              ),
            ),
            footer: h(
              react.Fragment,
              null,
              h(Button, { variant: "secondary", icon: "scan", loading: scanning, onClick: onScan }, "局域网探测"),
              h(Button, { variant: "primary", icon: "device", onClick: onDevices }, "查看 agent"),
              h(Button, { variant: "ghost", icon: "mesh", onClick: () => setTopoOpen(true) }, "agent 拓扑"),
            ),
          });
        }

        if (card.id === "devices") {
          const rows = agentRows("all");
          return h(BoardCard, {
            ...common,
            subtitle: `${rows.length} 个 agent`,
            status: h(
              react.Fragment,
              null,
              h(Badge, { kind: online ? "ok" : "muted" }, `${online} 节点在线`),
              h(
                Button,
                {
                  variant: "ghost",
                  size: "sm",
                  onClick: () => setManualOpen((v) => !v),
                  title: "手动添加对端地址（ip:port）；组播/扫描够不着时用",
                  "aria-label": "手动添加对端地址",
                },
                "＋",
              ),
            ),
            children: h(
              react.Fragment,
              null,
              miniAgentRows("all"),
              manualOpen
                ? h(
                    "div",
                    { className: "mesh-manual-add", style: { marginTop: 10, display: "flex", flexDirection: "column", gap: 6 } },
                    h(
                      "div",
                      { style: { display: "flex", gap: 6, alignItems: "center" } },
                      h("input", {
                        className: "mesh-input",
                        style: { flex: "1 1 auto", minWidth: 0 },
                        value: manualAddr,
                        placeholder: "对端地址 ip:port，如 192.168.1.50:45917",
                        "aria-label": "手动对端地址",
                        onChange: (e) => setManualAddr(e.target.value),
                        onKeyDown: (e) => {
                          if (e.key === "Enter") addManualPeerNow();
                        },
                      }),
                      h(
                        Button,
                        { variant: "primary", size: "sm", loading: manualBusy, disabled: !String(manualAddr || "").trim(), onClick: addManualPeerNow },
                        "添加",
                      ),
                    ),
                    manualNote
                      ? h("div", { className: cls("mesh-dispatch-msg", manualNote.ok ? "is-ok" : "is-err"), role: "status" }, manualNote.text)
                      : null,
                  )
                : null,
            ),
            footer: h(Button, { variant: "ghost", size: "sm", icon: "device", onClick: onDevices }, "查看全部 agent"),
          });
        }

        if (card.id === "tasks") {
          return h(BoardCard, {
            ...common,
            subtitle: `${tasks.length} 条记录`,
            children: miniTasks("all"),
            footer: h(Button, { variant: "ghost", size: "sm", icon: "tasks", onClick: onTasks }, "查看全部任务"),
          });
        }

        if (card.id === "pairing") {
          return h(BoardCard, {
            ...common,
            subtitle: cfg.requirePairing ? "已开启 · 两端需使用同一个码" : "未开启 · 同一局域网直接派发",
            status: h(Badge, { kind: cfg.requirePairing ? "ok" : "muted" }, cfg.requirePairing ? "开" : "关"),
            children: h(
              "p",
              { className: "mesh-card-text" },
              cfg.requirePairing
                ? "同一内网也要两端码一致才能派发。把本机配对码复制到另一台机器的同一位置。"
                : "默认无需配对：发现即可派发。网络不完全可信（合租 / 公司 / 访客设备）时再开启。",
            ),
            footer: h(Button, { variant: "ghost", size: "sm", icon: "key", onClick: () => onConnect("pairing") }, "管理配对码"),
          });
        }

        if (card.id === "tsnet") {
          return h(BoardCard, {
            ...common,
            subtitle: tsnet ? "Tailscale · 跨网络互联" : "当前主机版本不支持",
            status: h(Badge, { kind: phase.kind }, phase.label),
            children: h(
              "p",
              { className: "mesh-card-text" },
              tsnetAddressList(tsnet).length
                ? `已连接 ${tsnetAddressList(tsnet).length} 条通道 · ${tsnetAddressList(tsnet).join(" · ")}`
                : "让不在同一网络的电脑也能互相派发任务。需要免费的 Tailscale 账号，授权码只保存一次。",
            ),
            footer: h(Button, { variant: "ghost", size: "sm", icon: "tailscale", onClick: () => onConnect("tsnet") }, "设置互联网组网"),
          });
        }

        return h(BoardCard, {
          ...common,
          subtitle: "发现方式、端口与版本",
          status: h(Badge, { kind: "muted" }, "只读"),
          children: h(
            react.Fragment,
            null,
            h("div", { className: "mesh-mini-row" }, h("span", { className: "mesh-mini-name" }, "发现"), h("span", { className: "mesh-mini-meta" }, cfg.useMulticast === false ? "主动扫描" : "组播 + 扫描")),
            h("div", { className: "mesh-mini-row" }, h("span", { className: "mesh-mini-name" }, "端口"), h("span", { className: "mesh-mini-meta" }, String(self.port || "—"))),
            h("div", { className: "mesh-mini-row" }, h("span", { className: "mesh-mini-name" }, "版本"), h("span", { className: "mesh-mini-meta" }, self.version || "—"))),
          footer: h(Button, { variant: "ghost", size: "sm", icon: "terminal", onClick: () => onConnect("diag") }, "查看诊断"),
        });
      };

      return h(
        react.Fragment,
        null,
        h(
          "div",
          { className: cls("mesh-home", density === "compact" && "is-dense") },
          h(
            "div",
            { className: "mesh-home-inner" },
            firstRun,
            h(
              "div",
              { className: "mesh-home-head" },
              h(
                "div",
                null,
                // 不再重复写「主页」：tab 上已经写了一次，页面里再来一遍只是噪音。
                h(
                  "p",
                  { className: "mesh-home-sub", style: { margin: 0 } },
                  h(
                    react.Fragment,
                    null,
                    h("span", null, `${self.machine || "本机"} · 在线 ${online} / ${peers.length}`),
                    self.version
                      ? h("span", { style: { marginLeft: 18, opacity: 0.75 } }, `v${self.version}`)
                      : null,
                  ),
                  focus ? " · 专注模式 · 每 15 秒刷新" : ` · 更新于 ${ago(lastOk, now)}`,
                ),
              ),
              h(
                "div",
                { className: "mesh-home-actions" },
                h(
                  "div",
                  { className: cls("mesh-focus-toggle", focus && "is-on") },
                  h(Switch, { checked: focus, onChange: onFocusChange, label: "专注模式" }),
                  h("span", { style: { cursor: "pointer" }, onClick: () => onFocusChange(!focus) }, focus ? "专注模式" : "专注"),
                ),
                editing
                  ? h(Button, { variant: "primary", size: "sm", icon: "check", onClick: () => setEditing(false) }, "完成")
                  : h(Button, { variant: "secondary", size: "sm", icon: "edit", onClick: () => setEditing(true) }, "自定义"),
                editing ? h(Button, { variant: "ghost", size: "sm", onClick: onReset }, "恢复默认") : null,
                h(HomeMetaLinks, { state, push }),
              ),
            ),
            h(
              "div",
              {
                className: "mesh-star-banner",
                    title: "这是对作者最直接的反馈",
                    style: {
                      margin: "8px 0 10px",
                      padding: "6px 10px",
                      borderRadius: 8,
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      minHeight: 0,
                      background: "var(--dsw-alias-bg-secondary, #f6f7f9)",
                      border: "1px solid var(--dsw-alias-border-secondary, #e6e8eb)",
                      fontSize: 12,
                      lineHeight: "18px",
                    },
                  },
                  h("span", { style: { fontSize: 13, lineHeight: 1 } }, "⭐"),
                  h("span", { style: { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, "觉得有用？在 GitHub 给 Mesh 点个 Star"),
                  h(
                    "a",
                    {
                      href: "https://github.com/peng456/dsh-plugin-mesh",
                      target: "_blank",
                      rel: "noreferrer",
                      className: "mesh-star-link",
                      title: "在浏览器中打开 GitHub 仓库",
                      style: {
                        color: "var(--dsw-alias-state-info-primary, #0969da)",
                        textDecoration: "underline",
                        textUnderlineOffset: 2,
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      },
                    },
                    "peng456/dsh-plugin-mesh",
                  ),
                ),
            editing
              ? h(
                  "div",
                  { className: "mesh-home-toolbar" },
                  h(Button, { variant: "secondary", size: "sm", icon: "plus", onClick: openNew }, "添加卡片"),
                  h(
                    "div",
                    { className: "mesh-home-density" },
                    h("span", null, "密度"),
                    h(Segmented, {
                      value: density,
                      onChange: onDensityChange,
                      label: "卡片密度",
                      items: [
                        { value: "comfortable", label: "舒适" },
                        { value: "compact", label: "紧凑" },
                      ],
                    }),
                  ),
                  h("span", { className: "mesh-home-edit-hint", style: { margin: 0 } }, "拖动卡片排序，拖右下角改大小；双击右下角恢复自适应。"),
                )
              : null,
            cards.length
              ? h(
                  "div",
                  { className: "mesh-home-grid" },
                  cards.map((card, i) => renderCard(card, i)),
                  editing && drag.draggingId
                    ? h(
                        "div",
                        {
                          className: cls("mesh-drop-end", drag.dropId === "__end__" && "is-over"),
                          onDragOver: (e) => {
                            e.preventDefault();
                            dragOver("__end__");
                          },
                          onDrop: (e) => {
                            e.preventDefault();
                            dropCard("__end__");
                          },
                        },
                        "拖到这里放到最后",
                      )
                    : null,
                )
              : h(
                  "div",
                  { className: "mesh-home-empty" },
                  h("p", null, "主页上的卡片都收起来了。"),
                  h(Button, { variant: "secondary", size: "sm", onClick: onReset }, "恢复默认"),
                ),
            editing && hidden.length
              ? h(
                  "div",
                  { className: "mesh-home-hidden" },
                  h("span", { className: "mesh-home-hidden-title" }, "已隐藏"),
                  hidden.map((c) =>
                    h(Button, { key: c.id, variant: "ghost", size: "sm", icon: "plus", onClick: () => show(c.id) }, c.title),
                  ),
                )
              : null,
            // 派发放最底下：先看设备状态，再写指令，最后才是这个动作面板。
            h(DispatchPanel, {
              peers,
              hostDown: !!hostDown,
              disabled: !!hostDown,
              onScan,
              scanning,
              onDispatched,
              density,
            }),
          ),
        ),
        editor
          ? h(HomeEditor, {
              mode: editor.mode,
              draft: editor.draft,
              onClose: () => setEditor(null),
              onSave: saveCustom,
              onDelete: (id) => {
                removeCustom(id);
                setEditor(null);
              },
            })
          : null,
        h(TopologyView, {
          open: topoOpen,
          onClose: () => setTopoOpen(false),
          self,
          peers,
          localAgents,
        }),
      );
    }

    // ─────────────────────── 工作台外壳 ───────────────────────

    function TopBar({ view, onView, online, total, taskCount, error, lastOk, now, refreshing, onRefresh, scanning, onScan, disabled, busy, focus, onToggleFocus, onTransfer, transferActive, onLog, transferCount, onExit }) {
      const tabs = [
        { value: "home", label: "主页", icon: "home" },
        { value: "devices", label: "agent", icon: "device", count: total },
        { value: "tasks", label: "任务", icon: "tasks", count: taskCount },
        { value: "connect", label: "连接", icon: "plug" },
      ];
      const healthText = error ? "连接中断" : total === 0 ? "未发现设备" : `${online} / ${total} 在线`;

      return h(
        "header",
        { className: "mesh-topbar", "aria-busy": !!busy },
        // 主面板是"点进去出不来"的：宿主只在插件管理页注入返回键，Mesh 这个
        // 主面板没有，窄屏上连侧边栏都被抽屉挡住。这里自带一个，直接回到会话。
        onExit
          ? h(
              "button",
              {
                type: "button",
                className: "mesh-panel-back",
                onClick: onExit,
                title: "返回会话（退出 Mesh 面板）",
                "aria-label": "返回会话",
                "data-mesh-view": "back",
              },
              h(Icon, { name: "back", size: 14 }),
              h("span", { className: "mesh-panel-back-text" }, "返回"),
            )
          : null,
        h(
          "div",
          { className: "mesh-brand" },
          h("span", { className: "mesh-logo" }, h(Icon, { name: "mesh", size: 16 })),
          h("span", { className: "mesh-wordmark" }, "Mesh"),
          h("span", { className: "mesh-wordsub" }, "工作台"),
        ),
        h(
          "nav",
          { className: "mesh-tabs", role: "tablist", "aria-label": "Mesh 子页" },
          tabs.map((t) =>
            h(
              "button",
              {
                key: t.value,
                type: "button",
                role: "tab",
                "aria-selected": view === t.value,
                className: "mesh-tab",
                onClick: () => onView(t.value),
              },
              h(Icon, { name: t.icon, size: 13 }),
              t.label,
              t.count ? h("span", { className: "mesh-count" }, t.count) : null,
            ),
          ),
        ),
        h(
          "div",
          { className: "mesh-topright" },
          h(
            "span",
            { className: "mesh-health", title: lastOk ? `更新于 ${ago(lastOk, now)}` : "还没有成功更新" },
            h(Dot, { kind: error ? "warn" : online > 0 ? "ok" : "idle" }),
            h("span", { key: healthText, className: "mesh-health-text mesh-value" }, healthText),
          ),
          h(IconButton, {
            icon: "send",
            label: transferActive ? "退出锚定传输" : "锚定传输：点选元素发出去",
            active: transferActive,
            onClick: onTransfer,
            disabled: disabled,
          }),
          h(IconButton, {
            icon: "clock",
            label: "传输记录",
            onClick: onLog,
            badge: transferCount,
          }),
          h(IconButton, {
            icon: "focus",
            label: focus ? "退出专注模式" : "进入专注模式",
            active: focus,
            onClick: onToggleFocus,
          }),
          h(IconButton, { icon: "refresh", label: "刷新状态", onClick: onRefresh, loading: refreshing, disabled }),
          h(IconButton, { icon: "scan", label: scanning ? "正在探测局域网" : "局域网探测", onClick: onScan, loading: scanning, disabled }),
        ),
        busy
          ? h(
              "span",
              { className: "mesh-progress", role: "progressbar", "aria-label": "正在刷新 Mesh 状态" },
              h("span", { className: "mesh-progress-bar" }),
            )
          : null,
      );
    }

    function MeshApp() {
      const {
        layout,
        focus,
        sizes,
        customCards,
        density,
        setLayout,
        setFocus,
        setSize,
        setCustomCards,
        setDensity,
        reset: resetHome,
      } = useHomePrefs();
      const { state, error, lastOk, loading, refreshing, reload } = useMeshState(focus ? 15000 : 3000);
      const now = useNow(5000);
      const { items: toasts, push, close } = useToasts();

      react.useEffect(() => {
        if (!state) return;
        setTransfers((prev) => {
          let changed = false;
          const next = prev.map((item) => {
            if (item.route !== "mesh" || item.status === "replied") return item;
            const inbound = Array.isArray(state.inbound) ? state.inbound : [];
            const outbound = Array.isArray(state.outbound) ? state.outbound : [];
            if (item.thread && inbound.some((task) => task && task.thread === item.thread)) {
              changed = true;
              return { ...item, status: "replied", repliedAt: new Date().toISOString(), error: "" };
            }
            const sent = outbound.find(
              (task) => task && (task.id === item.taskId || (item.thread && task.thread === item.thread)),
            );
            if (sent) {
              if (sent.ok && item.status !== "delivered") {
                changed = true;
                return { ...item, status: "delivered", error: "" };
              }
              if (!sent.ok && item.status !== "failed") {
                changed = true;
                return { ...item, status: "failed", error: String(sent.error || `HTTP ${sent.status || "?"}`) };
              }
            }
            return item;
          });
          if (changed) saveTransfers(next);
          return changed ? next : prev;
        });
      }, [state]);

      const [view, setView] = react.useState("home");
      const [selectedId, setSelectedId] = react.useState(null);
      const [mobilePane, setMobilePane] = react.useState("list");
      const [selectedTaskKey, setSelectedTaskKey] = react.useState(null);
      const [taskPane, setTaskPane] = react.useState("list");
      const [taskFilter, setTaskFilter] = react.useState("all");
      const [composer, setComposer] = react.useState(null);
      const [probe, setProbe] = react.useState(null);
      // 对端 DSH Web 的面板不在这里：它由 webPanelLayer 挂在 document.body 上，
      // 这样 Mesh 面板被卸载（点侧栏任何会话）时 iframe 不会被销毁。
      // SSH 终端面板：null 或某个 peer
      const [sshPeer, setSshPeer] = react.useState(null);
      const [scanning, setScanning] = react.useState(false);
      // 正在删除的设备 id（"" = 没有在删）
      const [forgetBusy, setForgetBusy] = react.useState("");
      // 等待二次确认的设备（null = 没有确认框）
      const [forgetTarget, setForgetTarget] = react.useState(null);
      const [nameBusy, setNameBusy] = react.useState(false);
      const [nameDismissed, setNameDismissed] = react.useState(false);
      const [settingsOpen, setSettingsOpen] = react.useState(null);
      const [transferMode, setTransferMode] = react.useState(false);
      const [transferDraft, setTransferDraft] = react.useState(null);
      const [transferLogOpen, setTransferLogOpen] = react.useState(false);
      const [transfers, setTransfers] = react.useState(() => loadTransfers());
      // 「看演示」：单机用户也能看见完整闭环（不连网络、不建会话）
      const [demoOpen, setDemoOpen] = react.useState(false);
      // 陌生设备首次派活的确认动作进行中
      const [approvalBusy, setApprovalBusy] = react.useState(false);
      const sessionId = currentSessionId();

      const self = state && state.self ? state.self : null;
      const peers = state && Array.isArray(state.peers) ? state.peers : [];
      const online = peers.filter((p) => p && p.online).length;
      const sw = state && state.switch ? state.switch : null;
      const tasks = react.useMemo(() => taskList(state), [state]);
      const sortedPeers = react.useMemo(
        () =>
          // 只按「在线 → 机器名」排：lastSeen 每 3 秒轮询都会变，
          // 用它当主键会让两台设备在列表里反复互换位置，看起来就是「频繁闪烁」。
          [...peers].sort((a, b) => {
            if (!!a.online !== !!b.online) return a.online ? -1 : 1;
            return String(a.machine || "").localeCompare(String(b.machine || ""));
          }),
        [peers],
      );

      const selfPeer = react.useMemo(
        () =>
          self
            ? {
                id: "self",
                machine: self.machine || "本机",
                self: true,
                online: true,
                host: self.host || "",
                port: self.port || 0,
                hostname: self.hostname || "",
                mac: self.mac || "",
                os: self.platform || "",
                user: "",
                profile: "",
                lastSeen: now,
                version: self.version || "",
                capabilities: self.capabilities || null,
                capabilitiesStale: false,
                endpoints: [],
                addresses: Array.isArray(self.addresses) ? self.addresses : [],
                machineSource: self.machineSource,
                needsName: self.needsName,
              }
            : null,
        [self, now],
      );

      react.useEffect(() => {
        if (!state) return;
        if (selectedId === "self" && state.self) return;
        if (selectedId && peers.some((p) => p.id === selectedId)) return;
        const first = peers.find((p) => p.online) || peers[0];
        setSelectedId(first ? first.id : state.self ? "self" : null);
      }, [state]);

      react.useEffect(() => {
        if (!state) return;
        if (selectedTaskKey && tasks.some((t) => t.key === selectedTaskKey)) return;
        setSelectedTaskKey(tasks[0] ? tasks[0].key : null);
      }, [state]);

      const selectedPeer = selectedId === "self" ? selfPeer : sortedPeers.find((p) => p.id === selectedId) || null;
      const selectedTask = tasks.find((t) => t.key === selectedTaskKey) || null;
      const recentTasks = selectedPeer && !selectedPeer.self
        ? tasks.filter((t) => String(t.peer).split("/")[0] === selectedPeer.machine).slice(0, 3)
        : [];
      const composerTarget = composer
        ? composer.id === "self"
          ? selfPeer
          : sortedPeers.find((p) => p.id === composer.id) || peers.find((p) => p.id === composer.id) || null
        : null;
      const hostDown = !!error;

      /**
       * 陌生设备第一次派活的确认。
       *
       * 允许 = 对端写进本机信任列表并立刻开始执行；拒绝 = 只标记，不执行。
       * 两种情况都刷新一次状态，让确认条和任务列表同时更新。
       */
      const decideApproval = async (id, action) => {
        if (!id || approvalBusy) return;
        setApprovalBusy(true);
        try {
          const r = await api("/approval", { id, action });
          if (r && r.ok) {
            push("success", action === "allow" ? "已允许这台设备，任务开始执行" : "已拒绝这次派发");
          } else {
            push("error", apiErr(r));
          }
          await reload();
        } catch (e) {
          push("error", String((e && e.message) || e));
        } finally {
          setApprovalBusy(false);
        }
      };

      const saveName = async (raw) => {
        const name = String(raw || "").trim();
        if (!name) return false;
        setNameBusy(true);
        try {
          const r = await api("/name", { name });
          if (r && r.ok) {
            push("success", `本机名字已改为「${r.name || name}」`);
            await reload();
            return true;
          }
          push("error", `改名失败：${apiErr(r)}`);
          return false;
        } catch (e) {
          push("error", `改名失败：${String((e && e.message) || e)}`);
          return false;
        } finally {
          setNameBusy(false);
        }
      };

      const firstRunNode = self && self.needsName && !nameDismissed
        ? h(FirstRun, {
            self,
            busy: nameBusy,
            onSave: async (v) => {
              const ok = await saveName(v);
              if (ok) setNameDismissed(true);
            },
            onLater: () => setNameDismissed(true),
          })
        : null;

      const doScan = async () => {
        if (hostDown) return;
        setScanning(true);
        try {
          const r = await api("/scan", {});
          if (r && r.ok) {
            push("success", `局域网探测完成：发现 ${r.found ?? 0} 台（探测了 ${r.scanned ?? "?"} 个地址）`);
            await reload();
          } else {
            push("error", `局域网探测失败：${apiErr(r)}`);
          }
        } catch (e) {
          push("error", `局域网探测失败：${String((e && e.message) || e)}`);
        } finally {
          setScanning(false);
        }
      };

      const doProbe = async (peer) => {
        if (!peer || peer.self || hostDown) return;
        setProbe({ id: peer.id, pending: true });
        try {
          const r = await api("/probe", { peer: peer.machine });
          setProbe({ id: peer.id, pending: false, ...r });
        } catch (e) {
          setProbe({ id: peer.id, pending: false, reachable: false, error: String((e && e.message) || e) });
        }
      };

      /**
       * 从设备列表删掉一台设备。
       *
       * 只调 `/mesh/api/forget`（宿主 → discovery.forget()），**不写任何黑名单**：
       * 对端还在广播就会自己回来，所以成功提示里要说清这一点，不能让用户以为
       * "删过就不再出现"。失败一律如实报错，不静默吞掉。
       */
      const forgetPeer = async (peer) => {
        if (!peer || peer.self || !peer.id || hostDown || forgetBusy) return;
        const name = peer.machine || "这台设备";
        setForgetBusy(peer.id);
        try {
          const r = await api("/forget", { id: peer.id });
          if (!r || r.ok !== true) {
            push("error", `删除失败：${apiErr(r)}`);
            return;
          }
          if (!r.removed) {
            push("info", `「${name}」已经不在列表里了`);
          } else if (peer.online) {
            push("success", `已从列表删除「${name}」—— 它还在广播，几秒后可能重新出现`);
          } else {
            push("success", `已从列表删除「${name}」`);
          }
          await reload();
        } catch (e) {
          push("error", `删除失败：${String((e && e.message) || e)}`);
        } finally {
          setForgetBusy("");
        }
      };

      /** 界面上点「删除」只到这一步：先弹确认框，不直接动手。 */
      const askForget = (peer) => {
        if (!peer || peer.self || !peer.id) return;
        setForgetTarget(peer);
      };

      /** 确认框里点「删除」才真的走接口；无论成败都关掉确认框。 */
      const confirmForget = async (peer) => {
        try {
          await forgetPeer(peer);
        } finally {
          setForgetTarget(null);
        }
      };

      const selectPeer = (id) => {
        setSelectedId(id);
        setMobilePane("detail");
      };

      const selectTask = (key) => {
        setSelectedTaskKey(key);
        setTaskPane("detail");
      };

      const openTask = (key) => {
        setView("tasks");
        setTaskFilter("all");
        setSelectedTaskKey(key);
        setTaskPane("detail");
      };

      const openAllTasks = () => {
        setView("tasks");
        setTaskFilter("all");
      };

      const openConnect = (section) => {
        setView("connect");
        setSettingsOpen(section || null);
      };

      const goDevices = () => {
        setView("devices");
        setMobilePane("list");
      };

      const goTasks = () => {
        setView("tasks");
        setTaskFilter("all");
        setTaskPane("list");
      };

      const changeTaskFilter = (f) => {
        setTaskFilter(f);
        const list = taskList(state).filter((t) => f === "all" || t.dir === f);
        setSelectedTaskKey(list[0] ? list[0].key : null);
      };

      const openComposer = (peer) => {
        if (!peer || peer.self) return;
        setComposer({ id: peer.id });
      };

      /**
       * 打开对端的 DSH Web。
       *
       * 面板本身由 webPanelLayer（body 级常驻层）持有：这里只做转交。之所以
       * 不在组件里管，是因为主面板 slot 是 keyed 渲染，MeshApp 一卸载 iframe
       * 就会跟着销毁 —— 而宿主那边的回环反代还在宽限期里，本来可以秒切。
       */
      const openWeb = (peer, opts) => webPanelLayer.open(peer, opts);

      /** 应用内面板起不来时，退回旧的"浏览器页签 / 外部浏览器"那条链。 */
      const openWebFallback = async (peer) => {
        const name = (peer && peer.machine) || "对端";
        let result;
        try {
          result = await openDshWebPage(peer);
        } catch (error) {
          push("error", `打不开 ${name} 的 Web：${String((error && error.message) || error)}`);
          return;
        }
        if (!result.ok) {
          push("error", `打不开 ${name} 的 Web：${result.reason || "未知原因"}`);
          return;
        }
        if (result.lanReachable === false) {
          push("warn", `${name} 只监听 127.0.0.1，手机连不通；在那边把 webserver.host 改成 0.0.0.0 再重启。`);
          return;
        }
        if (result.browserUnavailable) {
          push("warn", `这台壳没有可用的浏览器 WebView，已改用外部浏览器打开 ${result.url}`);
          return;
        }
        if (result.how === "browser" && result.viaHost) {
          push("success", `已打开 ${result.url}`);
          return;
        }
        if (result.how === "browser") {
          push("info", `已打开 ${result.url}`);
          return;
        }
        push("info", `应用内浏览器不可用，已用外部浏览器打开 ${result.url}`);
      };

      /**
       * 回到会话：上游 layout.selectPanel(null)。
       *
       * 宿主（Android 壳）只会给**插件管理页**注入返回键，任何其它主面板都得
       * 自己带出口——否则窄屏上点进 Mesh 就只剩浏览器的返回手势。
       */
      const leavePanel = () => {
        try {
          const layout = (pluginCtx && pluginCtx.get ? pluginCtx.get("layout") : null) || null;
          if (layout && typeof layout.selectPanel === "function") {
            layout.selectPanel(null);
            return;
          }
        } catch (error) {
          // 落到下面的兜底提示，不要静默失效
        }
        push("warn", "当前宿主没有 layout 服务，无法自动回到会话；用侧边栏切回对话即可。");
      };

      // 面板层用的 toast 与兜底：push 是 useCallback 稳定的，这里只挂一次。
      react.useEffect(() => {
        webPanelLayer.setHooks({ push, fallback: openWebFallback });
        return () => webPanelLayer.clearHooks();
      }, [push]);

      // Mesh 面板被卸载（点侧栏任何会话、切别的面板、换 workspace）→ 只收起，
      // 不拆 iframe：宽限期内再打开就是原样秒切。
      react.useEffect(() => () => webPanelLayer.hide(), []);

      /** 派发成功的统一收尾：toast + 让轮询立刻刷新。
       * 设备页弹层和主页的派发面板共用它，免得两处提示文案慢慢走散。
       */
      const notifyDispatched = (name, r) => {
        // 202 = 对端收到了，但在等人点「允许」。不能把「送达」说成「开跑」。
        const pending = !!(r && r.pendingApproval);
        push(pending ? "info" : "success", pending
          ? `已送达 ${name || "对端"}，等它那边点一次「允许」`
          : `已派发给 ${name || "对端"}${r && r.id ? `（${r.id}）` : ""}`, {
          label: "查看任务",
          onClick: () => {
            setView("tasks");
            setTaskFilter("all");
          },
        });
        reload();
      };

      const onSent = (r) => {
        const name = composerTarget && composerTarget.machine ? composerTarget.machine : "对端";
        setComposer(null);
        notifyDispatched(name, r);
      };

      const sendTransfer = async (route, intent) => {
        const draft = transferDraft;
        if (!draft) throw new Error("没有待发送的锚点");
        const id = transferId();
        const record = {
          id,
          at: new Date().toISOString(),
          route,
          target: {
            machine: route === "mesh" ? draft.anchor.machine || "" : "",
            sessionId: route === "agent" ? sessionId : "",
          },
          anchor: draft.anchor,
          snapshot: draft.snapshot,
          intent: intent || "",
          thread: route === "mesh" ? transferThread(id) : "",
          status: "sent",
          error: "",
        };
        try {
          if (route === "mesh") {
            const r = await api("/send", {
              peer: draft.anchor.machine,
              task: transferPrompt(record),
              thread: record.thread,
              // 回执要落回**当前这个会话**。不带的话宿主无法登记绑定，
              // 对端回传时只能新开一个 mesh-* 会话（真机反馈 #4）。
              originSession: sessionId || "",
            });
            record.taskId = r && r.id ? r.id : "";
            // 宿主会同回一个它**预建**的会话 id；回执会注入那里。
            record.sessionId = r && r.sessionId ? r.sessionId : "";
            if (!r || !r.ok) throw new Error(apiErr(r));
            record.status = "sent";
            if (record.sessionId) push("ok", "已预建会话，回执会进入其中", null);
          } else if (route === "agent") {
            record.status = await sendToAgent(transferPrompt(record), sessionId);
          } else {
            const ok = await copyText(transferMarkdown(record));
            if (!ok) throw new Error("复制失败");
            record.status = "copied";
          }
          setTransfers((prev) => {
            const next = [record, ...prev].slice(0, TRANSFER_LIMIT);
            saveTransfers(next);
            return next;
          });
          setTransferDraft(null);
          setTransferMode(false);
          push(
            "success",
            route === "mesh"
              ? `已派发给 ${draft.anchor.machine || "对端"}`
              : route === "agent"
                ? record.status === "prefilled"
                  ? "已填入输入框，按 Enter 发送"
                  : "已注入当前会话"
                : "已复制锚定上下文",
          );
          reload();
        } catch (e) {
          record.status = "failed";
          record.error = String((e && e.message) || e);
          setTransfers((prev) => {
            const next = [record, ...prev].slice(0, TRANSFER_LIMIT);
            saveTransfers(next);
            return next;
          });
          throw e;
        }
      };

      const retryTransfer = (item) => {
        setTransferLogOpen(false);
        setTransferDraft({
          anchor: item.anchor,
          snapshot: item.snapshot,
          intent: item.intent || "",
          route: item.route,
        });
      };

      const locateTransfer = (item) => {
        const a = (item && item.anchor) || {};
        if (a.kind === "task") {
          setView("tasks");
          setTaskFilter("all");
          setSelectedTaskKey(a.taskKey || null);
          setTaskPane("detail");
        } else if (a.kind === "setting") {
          setView("connect");
          setSettingsOpen(a.key || null);
        } else if (a.kind === "card") {
          setView("home");
        } else {
          setView("devices");
          const peer = peers.find(
            (p) => (a.instanceId && p.id === a.instanceId) || (a.machine && p.machine === a.machine),
          );
          if (peer) setSelectedId(peer.id);
          else if (a.machine && self && a.machine === self.machine) setSelectedId("self");
          setMobilePane("detail");
        }
        setTransferLogOpen(false);
      };

      const copyTransfer = async (item) => {
        const ok = await copyText(transferMarkdown(item));
        push(ok ? "success" : "error", ok ? "已复制锚定上下文" : "复制失败");
      };

      const retryTask = (machine) => {
        const p = peers.find((x) => x.machine === machine);
        if (!p) {
          push("error", "对端已不在设备列表里，无法重试。");
          return;
        }
        setView("devices");
        setSelectedId(p.id);
        setMobilePane("detail");
        setComposer({ id: p.id });
      };

      const copy = async (text) => {
        const ok = await copyText(String(text || ""));
        push(ok ? "success" : "error", ok ? "已复制到剪贴板" : "复制失败，请手动选择文本");
      };

      if (!state) {
        return h(
          "div",
          { className: cls("mesh-root", focus && "mesh-focus") },
          h(TopBar, {
            view,
            onView: setView,
            online: 0,
            total: 0,
            taskCount: 0,
            error,
            lastOk,
            now,
            refreshing,
            onRefresh: reload,
            scanning: false,
            onScan: doScan,
            disabled: true,
            busy: loading,
            focus,
            onToggleFocus: () => setFocus(!focus),
            onTransfer: () => {},
            transferActive: false,
            onLog: () => setTransferLogOpen(true),
            transferCount: transfers.length,
            onExit: leavePanel,
          }),
          loading ? h(LoadingView) : h(ErrorView, { error, onRetry: reload, onCopy: () => copy(error) }),
        );
      }

      return h(
        "div",
        { className: cls("mesh-root", focus && "mesh-focus"), "data-mesh-view": view },
        h(TopBar, {
          view,
          onView: (v) => {
            setComposer(null);
            setView(v);
          },
          online,
          total: peers.length,
          taskCount: tasks.length,
          error,
          lastOk,
          now,
          refreshing,
          onRefresh: reload,
          scanning,
          onScan: doScan,
          disabled: false,
          busy: refreshing || scanning,
          focus,
          onToggleFocus: () => setFocus(!focus),
          onTransfer: () => {
            setTransferLogOpen(false);
            setTransferMode((value) => !value);
          },
          transferActive: transferMode,
          onLog: () => {
            setTransferMode(false);
            setTransferLogOpen(true);
          },
          transferCount: transfers.filter((item) => item.status === "sent" || item.status === "delivered").length,
          onExit: leavePanel,
        }),
        error
          ? h(Banner, {
              kind: "warn",
              title: "与主机失去联系，正在重试",
              detail: lastOk ? `上次更新 ${ago(lastOk, now)}` : "还没有成功更新",
              action: { label: "重试", onClick: reload },
            })
          : null,
        sw && (sw.lan.off || sw.internet.off)
          ? h(Banner, {
              kind: "warn",
              title: sw.all
                ? "Mesh 已全部关闭"
                : sw.lan.off
                  ? "局域网 Mesh 已关闭"
                  : "互联网 Mesh 已关闭",
              // 关掉之后"没有设备"是正常的，不是故障 —— 这一句把两者区分开
              detail: `${sw.summary || ""} · 关闭期间不广播、不接受任务；重启后仍保持`.trim(),
              action: {
                label: "去打开",
                onClick: () => {
                  setView("connect");
                  setSettingsOpen("switch");
                },
              },
            })
          : null,
        state.stateHealth && state.stateHealth.ok === false
          ? h(Banner, {
              kind: "error",
              title: "state.json 损坏，配对已强制开启",
              detail:
                `${state.stateHealth.error || "无法解析"}。旧文件已另存为 state.json.corrupt-*；` +
                "如果配对码已重建，需要把它重新复制到对端，否则两边都会连不上。",
            })
          : null,
        state.stateHealth && state.stateHealth.ok && state.stateHealth.recovered
          ? h(Banner, {
              kind: "warn",
              title: "state.json 曾损坏，已从备份恢复",
              detail: `${state.stateHealth.error || ""}（来源：state.json.bak）`,
            })
          : null,
        state.duplicateNames && state.duplicateNames.length
          ? h(Banner, {
              kind: "warn",
              title: `有重名设备：${state.duplicateNames.join("、")}`,
              detail: "派发时可能分不清目标。",
              action: {
                label: "去改名",
                onClick: () => {
                  setView("connect");
                  setSettingsOpen("me");
                },
              },
            })
          : null,
        state.approvals && state.approvals.length
          ? h(ApprovalBar, { items: state.approvals, busy: approvalBusy, onDecide: decideApproval })
          : null,
        h(
          "main",
          { key: view, className: "mesh-view", role: "tabpanel", "aria-label": view === "home" ? "主页" : view === "devices" ? "agent" : view === "tasks" ? "任务" : "连接" },
          view === "home"
            ? h(HomeBoard, {
                state,
                self: self || {},
                peers: sortedPeers,
                tasks,
                now,
                lastOk,
                focus,
                layout,
                sizes,
                customCards,
                density,
                onLayoutChange: setLayout,
                onFocusChange: setFocus,
                onSizesChange: setSize,
                onCustomCardsChange: setCustomCards,
                onDensityChange: setDensity,
                onReset: resetHome,
                onDevices: goDevices,
                onTasks: goTasks,
                onConnect: openConnect,
                onWeb: openWeb,
                onSsh: (peer) => setSshPeer(peer),
                onForget: askForget,
                forgetBusy,
                onScan: doScan,
                scanning,
                onDemo: () => setDemoOpen(true),
                firstRun: firstRunNode,
                hostDown,
                approvalPolicy: (state && state.approvalPolicy) || null,
                onDispatched: (peer, r) => notifyDispatched((peer && peer.machine) || "", r),
                push,
                reload,
              })
            : view === "devices"
            ? h(DeviceView, {
                selfPeer,
                peers: sortedPeers,
                selectedPeer,
                selectedId,
                onSelect: selectPeer,
                onWeb: openWeb,
                onSsh: (peer) => setSshPeer(peer),
                onForget: askForget,
                forgetBusy,
                mobilePane,
                onBack: () => setMobilePane("list"),
                onCompose: openComposer,
                onProbe: doProbe,
                probe,
                hostDown,
                now,
                lastOk,
                onScan: doScan,
                scanning,
                onDemo: () => setDemoOpen(true),
                recentTasks,
                onOpenTask: openTask,
                onAllTasks: openAllTasks,
                firstRun: firstRunNode,
                onRename: () => openConnect("me"),
                approvalPolicy: (state && state.approvalPolicy) || null,
                localAgents: (state && state.localAgents) || [],
                push,
                reload,
              })
            : view === "tasks"
              ? h(TasksView, {
                  state,
                  filter: taskFilter,
                  onFilter: changeTaskFilter,
                  selectedKey: selectedTaskKey,
                  onSelect: selectTask,
                  pane: taskPane,
                  onBack: () => setTaskPane("list"),
                  onRetry: retryTask,
                  onCopy: copy,
                  push,
                  reload,
                  now,
                  onGoDevices: () => setView("devices"),
                })
              : h(SettingsView, {
                  state,
                  open: settingsOpen,
                  onOpen: setSettingsOpen,
                  onSaveName: saveName,
                  nameBusy,
                  push,
                  reload,
                }),
        ),
        h(Composer, {
          target: composerTarget,
          open: !!composer,
          onClose: () => setComposer(null),
          onSent,
          hostDown,
        }),
        h(TransferLayer, {
          active: transferMode,
          state,
          onPick: (draft) => {
            setTransferMode(false);
            setTransferDraft(draft);
          },
          onCancel: () => setTransferMode(false),
        }),
        transferDraft
          ? h(TransferComposer, {
              draft: transferDraft,
              state,
              sessionId,
              onClose: () => setTransferDraft(null),
              onSend: sendTransfer,
            })
          : null,
        transferLogOpen
          ? h(TransferLog, {
              items: transfers,
              onClose: () => setTransferLogOpen(false),
              onRetry: retryTransfer,
              onLocate: locateTransfer,
              onCopy: copyTransfer,
            })
          : null,
        sshPeer ? h(SshPanel, { peer: sshPeer, onClose: () => setSshPeer(null) }) : null,
        h(Toasts, { items: toasts, onClose: close }),
        h(ConfirmForgetDialog, {
          peer: forgetTarget,
          busy: !!forgetTarget && forgetBusy === forgetTarget.id,
          onCancel: () => setForgetTarget(null),
          onConfirm: confirmForget,
        }),
        h(DemoOverlay, { open: demoOpen, onClose: () => setDemoOpen(false) }),
      );
    }

    // ─────────────────────── 对话右侧 · Mesh 会话页签 ───────────────────────
    //
    // 会话作用域：只回答「这个对话里 mesh 发生了什么 / 还有什么要处理 /
    // 现在派给谁能马上接」。设备/设置/诊断这类全局内容留在左侧 Mesh 工作台。
    // 数据全走现成的 /mesh/api/state；快速派发走 /mesh/api/local-send（本机
    // agent）或 /mesh/api/send（对端）。

    function meshTaskInSession(t, sid) {
      if (!t || !sid) return false;
      const raw = t.raw && typeof t.raw === "object" ? t.raw : t;
      return raw.toSessionId === sid || raw.fromSessionId === sid || raw.originSession === sid;
    }

    /** 可派发目标：本机在线 agent（本地 + 对端上报的 agent/节点）。 */
    function meshSessionTargets(state) {
      const out = [];
      const localAgents = state && Array.isArray(state.localAgents) ? state.localAgents : [];
      for (const a of localAgents) {
        if (!a || !a.agentId) continue;
        if (a.status === "offline" || a.presence === "offline") continue;
        const sv = agentStateView(a);
        out.push({
          value: "local|" + a.agentId,
          kind: "local",
          agentId: a.agentId,
          machine: "",
          label: `${a.label || a.kind || a.agentId} · 本机`,
          hint: sv.label,
        });
      }
      for (const p of state && Array.isArray(state.peers) ? state.peers : []) {
        if (!p || p.self || p.online !== true) continue;
        const ags = Array.isArray(p.agents) ? p.agents.filter((a) => a && a.agentId) : [];
        if (ags.length) {
          for (const a of ags) {
            out.push({
              value: "peer|" + p.machine + "|" + a.agentId,
              kind: "peer",
              agentId: a.agentId,
              machine: p.machine,
              label: `${a.label || a.agentId} · ${p.machine}`,
              hint: "对端",
            });
          }
        } else {
          out.push({
            value: "peer|" + p.machine + "|",
            kind: "peer",
            agentId: "",
            machine: p.machine,
            label: p.machine,
            hint: "对端默认 agent",
          });
        }
      }
      return out;
    }

    /** 把 state 裁成本会话需要的那几块（纯函数，便于自测）。 */
    function meshSessionSummary(state, sid) {
      const all = state ? taskList(state) : [];
      const tasks = sid ? all.filter((t) => meshTaskInSession(t, sid)) : [];
      const approvals = state && Array.isArray(state.approvals) ? state.approvals : [];
      const waitingOut =
        sid && state && Array.isArray(state.outbound)
          ? state.outbound.filter((t) => meshTaskInSession({ raw: t }, sid) && t.remoteStatus === "needs-approval")
          : [];
      return { tasks, approvals, waitingOut, targets: meshSessionTargets(state) };
    }

    // ── 本会话任务流转图 ──
    //
    // 把本会话相关的任务（inbound/outbound）画成一张「本会话 ⇄ 目标」的流向图：
    //   · 每条连线 = 一条任务；颜色 = 流转到哪一步（回执/已送达/等确认/失败）
    //   · 点连线（或下面的任务行）→ 选中 → 展开这条任务的阶段条与明细
    //   · 阶段条：派发 → 送达 → 受理 → 回执（入站则是 收到 → 路由 → 入会话 → 回执）

    function sessionFlowStages(t, answered) {
      const raw = t.raw && typeof t.raw === "object" ? t.raw : {};
      if (t.dir === "out") {
        const failed = raw.ok === false;
        const delivered = raw.ok === true;
        const replied = !!raw.replyAt || answered.has(String(t.id));
        const waitingApproval = raw.remoteStatus === "needs-approval";
        const accepted = delivered && !waitingApproval && (replied || (!!raw.remoteStatus && raw.remoteStatus !== "noted-only"));
        return [
          { key: "sent", label: "派发", state: "done" },
          { key: "delivered", label: "送达", state: failed ? "fail" : delivered ? "done" : "todo" },
          { key: "accepted", label: "受理", state: waitingApproval ? "warn" : accepted ? "done" : "todo" },
          { key: "replied", label: "回执", state: replied ? "done" : "todo" },
        ];
      }
      const st = String(raw.status || "");
      const rejected = st === "rejected" || st === "failed" || st === "dispatch-failed";
      const waiting = st === "needs-approval" || st === "throttled";
      const routed = !!st && st !== "accepted" && !waiting && !rejected;
      const injected = st.indexOf("injected") === 0 || st === "delivered-agent" || st === "dispatched";
      const replied = answered.has(String(t.id));
      return [
        { key: "received", label: "收到", state: "done" },
        { key: "routed", label: "路由", state: rejected ? "fail" : routed ? "done" : waiting ? "warn" : "todo" },
        { key: "injected", label: "入会话", state: injected ? "done" : "todo" },
        { key: "replied", label: "回执", state: replied ? "done" : "todo" },
      ];
    }

    function sessionFlowTone(t, answered) {
      const raw = t.raw && typeof t.raw === "object" ? t.raw : {};
      if (t.dir === "out") {
        if (raw.ok === false) return "err";
        if (raw.replyAt || answered.has(String(t.id))) return "ok";
        if (raw.remoteStatus === "needs-approval") return "warn";
        return raw.ok === true ? "accent" : "warn";
      }
      const st = String(raw.status || "");
      if (st === "rejected" || st === "failed" || st === "dispatch-failed") return "err";
      if (st.indexOf("injected") === 0) return "ok";
      if (st === "needs-approval" || st === "throttled") return "warn";
      return "accent";
    }

    function sessionFlowModel(state, sid) {
      const sum = meshSessionSummary(state, sid);
      const picked = sum.tasks.slice(0, 24);
      const answered = new Set();
      for (const t of sum.tasks) {
        const raw = t.raw && typeof t.raw === "object" ? t.raw : {};
        if (raw.answers) answered.add(String(raw.answers));
      }
      const names = new Map();
      const addName = (a) => {
        if (a && a.agentId) names.set(String(a.agentId), String(a.label || a.kind || a.agentId));
      };
      for (const a of state && Array.isArray(state.localAgents) ? state.localAgents : []) addName(a);
      for (const p of state && Array.isArray(state.peers) ? state.peers : []) {
        for (const a of p && Array.isArray(p.agents) ? p.agents : []) addName(a);
      }
      const lanes = [];
      const laneBy = new Map();
      const tasks = picked.map((t) => {
        const raw = t.raw && typeof t.raw === "object" ? t.raw : {};
        const isOut = t.dir === "out";
        const machine = String((isOut ? raw.toMachine : raw.fromMachine) || t.peer || "未知").trim() || "未知";
        const agentId = String((isOut ? raw.toAgent : raw.fromAgent) || "").trim();
        const laneKey = machine + "|" + agentId;
        let lane = laneBy.get(laneKey);
        if (!lane) {
          lane = { key: laneKey, machine, agentId, label: names.get(agentId) || agentId || machine, count: 0 };
          laneBy.set(laneKey, lane);
          lanes.push(lane);
        }
        lane.count += 1;
        return {
          ...t,
          raw,
          laneKey,
          tone: sessionFlowTone(t, answered),
          stages: sessionFlowStages(t, answered),
        };
      });
      return { tasks, lanes };
    }

    function flowClip(value, n) {
      const s = String(value == null ? "" : value);
      return s.length > n ? s.slice(0, Math.max(1, n - 1)) + "…" : s;
    }

    /**
     * 本会话任务流转图（SVG）：左「本会话」节点，右「目标 agent」泳道；
     * 每条边一条任务，入站任务画成回程箭头。点边或列表行可选中看详情。
     */
    function SessionFlowDiagram({ flow, selected, onSelect, now }) {
      const W = 340;
      const laneH = 42;
      const gap = 10;
      const n = flow.lanes.length || 1;
      const H = Math.max(110, n * (laneH + gap) - gap + 24);
      const leftW = 60;
      const leftCy = H / 2;
      const rightX = W - 112;
      const rightW = 112;
      const midX = (leftW + rightX) / 2;
      const laneCy = new Map();
      flow.lanes.forEach((lane, i) => {
        const top = (H - (n * (laneH + gap) - gap)) / 2 + i * (laneH + gap);
        laneCy.set(lane.key, top + laneH / 2);
      });
      const totalByLane = new Map();
      for (const t of flow.tasks) totalByLane.set(t.laneKey, (totalByLane.get(t.laneKey) || 0) + 1);
      const seen = new Map();

      const edgeEls = flow.tasks.map((t) => {
        const k = seen.get(t.laneKey) || 0;
        seen.set(t.laneKey, k + 1);
        const m = totalByLane.get(t.laneKey) || 1;
        const off = (k - (m - 1) / 2) * 5;
        const y0 = leftCy + off;
        const y1 = (laneCy.get(t.laneKey) == null ? leftCy : laneCy.get(t.laneKey)) + off;
        const isOut = t.dir === "out";
        const x0 = isOut ? leftW : rightX;
        const x1 = isOut ? rightX : leftW;
        const d = "M " + x0 + " " + y0 + " C " + midX + " " + y0 + " " + midX + " " + y1 + " " + x1 + " " + y1;
        const tipX = isOut ? rightX : leftW;
        const dir = isOut ? 1 : -1;
        const pts = tipX + "," + y1 + " " + (tipX - dir * 7) + "," + (y1 - 4) + " " + (tipX - dir * 7) + "," + (y1 + 4);
        const sel = selected && selected.key === t.key;
        return h(
          "g",
          { key: "edge-" + t.key, className: "mesh-rt-edgegroup", onClick: () => onSelect(t.key) },
          h("path", { d, className: "mesh-flow-edge is-" + t.tone + (sel ? " is-selected" : "") }),
          h("path", { d, className: "mesh-flow-edge-hit" }),
          h("polygon", { points: pts, className: "mesh-flow-arrow is-" + t.tone + (sel ? " is-selected" : "") }),
        );
      });

      const laneEls = flow.lanes.map((lane) =>
        h(
          "g",
          { key: "lane-" + lane.key },
          h("rect", {
            x: rightX,
            y: (laneCy.get(lane.key) || leftCy) - laneH / 2,
            width: rightW,
            height: laneH,
            rx: 10,
            className: "mesh-flow-node",
          }),
          h("text", { x: rightX + 10, y: (laneCy.get(lane.key) || leftCy) - 2, className: "mesh-flow-ntext" }, flowClip(lane.label, 13)),
          h(
            "text",
            { x: rightX + 10, y: (laneCy.get(lane.key) || leftCy) + 12, className: "mesh-flow-nsub" },
            flowClip(lane.machine, 10) + " · " + lane.count + " 条",
          ),
        ),
      );

      return h(
        "div",
        { className: "mesh-rt-flowwrap" },
        h(
          "svg",
          { className: "mesh-rt-flow", viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": "本会话任务流转图" },
          edgeEls,
          laneEls,
          h(
            "g",
            { key: "self" },
            h("rect", { x: 0, y: leftCy - 20, width: leftW, height: 40, rx: 10, className: "mesh-flow-node is-self" }),
            h("text", { x: leftW / 2, y: leftCy + 4, textAnchor: "middle", className: "mesh-flow-ntext" }, "本会话"),
          ),
        ),
        h(
          "div",
          { className: "mesh-rt-flowlist" },
          flow.tasks.map((t) =>
            h(
              "button",
              {
                type: "button",
                key: "row-" + t.key,
                className: "mesh-flow-row" + (selected && selected.key === t.key ? " is-selected" : ""),
                onClick: () => onSelect(t.key),
                title: String(t.text || ""),
              },
              h("span", { className: "mesh-flow-row-dir is-" + t.tone }, t.dir === "out" ? "→" : "←"),
              h("span", { className: "mesh-flow-row-text" }, flowClip(t.text || "(空消息)", 44)),
              h("span", { className: "mesh-flow-row-meta" }, taskMeta(t).label + " · " + ago(t.at, now)),
            ),
          ),
        ),
        selected
          ? h(
              "div",
              { className: "mesh-rt-flowdetail" },
              h(
                "div",
                { className: "mesh-rt-flowdetail-top" },
                h("span", { className: "mesh-flow-badge is-" + selected.tone }, taskMeta(selected).label),
                h("span", { className: "mesh-rt-flowdetail-id" }, String(selected.id || "")),
                h("span", { style: { flex: "1 1 auto" } }),
                h("span", { className: "mesh-rt-flowdetail-time" }, ago(selected.at, now)),
              ),
              h("div", { className: "mesh-rt-flowdetail-text" }, String(selected.text || "(空消息)")),
              h(
                "div",
                { className: "mesh-rt-stepper" },
                selected.stages.reduce((kids, stage, idx) => {
                  if (idx > 0) kids.push(h("span", { key: "ln-" + stage.key, className: "mesh-rt-stage-line" + (stage.state === "done" ? " is-done" : "") }));
                  kids.push(
                    h(
                      "span",
                      { key: "st-" + stage.key, className: "mesh-rt-stage is-" + stage.state },
                      h("i", { className: "mesh-rt-stage-dot" }),
                      h("em", { className: "mesh-rt-stage-label" }, stage.label),
                    ),
                  );
                  return kids;
                }, []),
              ),
              h(
                "div",
                { className: "mesh-rt-flowdetail-meta" },
                (selected.dir === "out" ? "发往 " : "来自 ") + (selected.peer || "?") +
                  (selected.raw.toAgent || selected.raw.fromAgent ? " · " + (selected.raw.toAgent || selected.raw.fromAgent) : ""),
              ),
              selected.raw.thread
                ? h("div", { className: "mesh-rt-flowdetail-meta" }, "thread · " + String(selected.raw.thread))
                : null,
              selected.raw.replyAt
                ? h("div", { className: "mesh-rt-flowdetail-meta" }, "回执 · " + ago(selected.raw.replyAt, now))
                : null,
            )
          : null,
      );
    }

    function MeshSessionTab(props) {
      const sid = String((props && props.sessionId) || currentSessionId() || "");
      const { state, error, loading, refreshing, reload } = useMeshState(4000);
      const now = useNow(5000);
      const [targetValue, setTargetValue] = react.useState("");
      const [text, setText] = react.useState("");
      const [busy, setBusy] = react.useState(false);
      const [note, setNote] = react.useState(null);
      const [flowKey, setFlowKey] = react.useState("");

      const summary = meshSessionSummary(state, sid);
      const flow = sessionFlowModel(state, sid);
      const flowSelected = flow.tasks.find((t) => t.key === flowKey) || flow.tasks[0] || null;
      const targets = summary.targets;
      const chosen = targets.find((t) => t.value === targetValue) || targets[0] || null;
      const canSend = !!chosen && !!String(text).trim() && !busy;

      const submit = async () => {
        if (!canSend) return;
        setBusy(true);
        setNote(null);
        try {
          const r =
            chosen.kind === "local"
              ? await api("/local-send", { agent: chosen.agentId, task: text.trim(), sessionId: sid })
              : await api("/send", {
                  peer: chosen.machine,
                  task: text.trim(),
                  ...(chosen.agentId ? { agent: chosen.agentId } : {}),
                  ...(sid ? { originSession: sid } : {}),
                });
          if (r && r.ok) {
            setNote({ ok: true, text: r.id ? `已派发（${r.id}）` : "已派发" });
            setText("");
            await reload();
          } else {
            setNote({ ok: false, text: "派发失败：" + apiErr(r) });
          }
        } catch (e) {
          setNote({ ok: false, text: "派发失败：" + String((e && e.message) || e) });
        } finally {
          setBusy(false);
        }
      };

      const decide = async (id, action) => {
        if (!id || busy) return;
        setBusy(true);
        try {
          const r = await api("/approval", { id, action });
          if (r && r.ok) {
            setNote({ ok: true, text: action === "allow" ? "已允许这台设备" : "已拒绝这次派发" });
            await reload();
          } else {
            setNote({ ok: false, text: apiErr(r) });
          }
        } catch (e) {
          setNote({ ok: false, text: String((e && e.message) || e) });
        } finally {
          setBusy(false);
        }
      };

      const row = (key, dir, textValue, metaLine) =>
        h(
          "div",
          { key, className: "mesh-rt-row" },
          h("span", { className: "mesh-rt-dir" }, dir),
          h(
            "div",
            { className: "mesh-rt-main" },
            h("div", { className: "mesh-rt-text" }, textValue),
            h("div", { className: "mesh-rt-meta" }, metaLine),
          ),
        );

      const pendingRows = [
        ...summary.approvals.map((a) =>
          h(
            "div",
            { key: "ap-" + a.id, className: "mesh-rt-row" },
            h("span", { className: "mesh-rt-dir" }, "!"),
            h(
              "div",
              { className: "mesh-rt-main" },
              h("div", { className: "mesh-rt-text" }, String(a.task || "")),
              h("div", { className: "mesh-rt-meta" }, `${a.from || "对端"} · 等本机允许`),
              h(
                "div",
                { className: "mesh-rt-btns" },
                h(
                  "button",
                  { type: "button", className: "mesh-btn mesh-btn--secondary mesh-btn--sm", disabled: busy, onClick: () => decide(a.id, "deny") },
                  "拒绝",
                ),
                h(
                  "button",
                  { type: "button", className: "mesh-btn mesh-btn--primary mesh-btn--sm", disabled: busy, onClick: () => decide(a.id, "allow") },
                  "允许",
                ),
              ),
            ),
          ),
        ),
        ...summary.waitingOut.map((t) =>
          row("wo-" + String(t.id || ""), "…", String(t.task || ""), `${t.toMachine || "对端"} · 等对端允许`),
        ),
      ];

      return h(
        "div",
        { className: "mesh-root mesh-rt", "data-mesh-view": "session-tab" },
        h(
          "div",
          { className: "mesh-rt-head" },
          h("strong", null, "Mesh 会话"),
          h("span", { className: "mesh-rt-muted" }, sid ? `会话 ${String(sid).slice(0, 10)}…` : "没有当前会话"),
          h("span", { style: { flex: "1 1 auto" } }),
          h(
            "button",
            { type: "button", className: "mesh-btn mesh-btn--ghost mesh-btn--sm", disabled: refreshing, onClick: () => reload() },
            refreshing ? "刷新中" : "刷新",
          ),
        ),
        error ? h("div", { className: "mesh-rt-err" }, String(error)) : null,
        !state && loading ? h("div", { className: "mesh-rt-empty" }, "读取中…") : null,
        pendingRows.length
          ? h(
              "section",
              { className: "mesh-rt-sec", "data-mesh-rt": "pending" },
              h("div", { className: "mesh-rt-sec-h" }, "待处理", h("span", { className: "mesh-rt-count" }, String(pendingRows.length))),
              pendingRows,
            )
          : null,
        h(
          "section",
          { className: "mesh-rt-sec", "data-mesh-rt": "tasks" },
          h(
            "div",
            { className: "mesh-rt-sec-h" },
            "本会话任务流转",
            h("span", { className: "mesh-rt-count" }, String(flow.tasks.length) + (summary.tasks.length > flow.tasks.length ? " / " + summary.tasks.length : "")),
          ),
          flow.tasks.length
            ? h(SessionFlowDiagram, { flow, selected: flowSelected, onSelect: setFlowKey, now })
            : h(
                "div",
                { className: "mesh-rt-empty" },
                sid ? "本会话还没有 mesh 任务 —— 用下面的「快速派发」发一条，这里会出现它的流转图" : "需要先打开一个会话",
              ),
        ),
        h(
          "section",
          { className: "mesh-rt-sec", "data-mesh-rt": "dispatch" },
          h("div", { className: "mesh-rt-sec-h" }, "快速派发"),
          targets.length
            ? h(
                "div",
                { className: "mesh-rt-form" },
                h(
                  "select",
                  {
                    className: "mesh-input mesh-rt-select",
                    value: chosen ? chosen.value : "",
                    onChange: (e) => setTargetValue(e.target.value),
                  },
                  targets.map((t) => h("option", { key: t.value, value: t.value }, `${t.label}（${t.hint}）`)),
                ),
                h("textarea", {
                  className: "mesh-textarea mesh-rt-ta",
                  placeholder: "要对方做什么…",
                  value: text,
                  onChange: (e) => setText(e.target.value),
                }),
                h(
                  "div",
                  { className: "mesh-rt-btns" },
                  h(
                    "button",
                    { type: "button", className: "mesh-btn mesh-btn--primary mesh-btn--sm", disabled: !canSend, onClick: submit },
                    busy ? "派发中…" : "派发",
                  ),
                ),
                note ? h("div", { className: "mesh-rt-note " + (note.ok ? "is-ok" : "is-err") }, note.text) : null,
              )
            : h("div", { className: "mesh-rt-empty" }, "没有可派发的目标（本机 agent 与在线对端都不可用）"),
        ),
      );
    }

    function meshSessionTabDefinition() {
      return {
        id: MESH_SESSION_TAB_ID,
        kind: MESH_SESSION_TAB_KIND,
        priority: "builtin",
        title: () => "Mesh 会话",
        guide: [
          {
            id: "session",
            order: 40,
            title: () => "Mesh 会话",
            description: () => "本会话的 mesh 任务 · 待处理 · 快速派发",
          },
        ],
      };
    }

    // ─────────────────────── 侧栏图标 ───────────────────────

    function MeshIcon(props) {
      const size = (props && props.size) || 16;
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.7,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
          focusable: "false",
        },
        iconChildren("mesh"),
      );
    }

    // ─────────────────────── 注册 ───────────────────────

    function apply(ctx) {
      pluginCtx = ctx;
      ctx.slots.inject("sidebar.panellist", () =>
        ctx.slots.register(
          { name: "sidebar.panellist", id: PANEL_ID, order: 50, label: "Mesh" },
          MeshIcon,
        ),
      );
      ctx.slots.inject("main", () =>
        ctx.slots.register({ name: "main", key: PANEL_ID }, MeshApp),
      );
      // 对话右侧 · Mesh 会话页签。
      //
      // sidebarRightTabs 是宿主较新版本才提供的可选服务：不能写进 exports.inject
      // （老宿主上会一直等它，连整个 Mesh 工作台都不加载）。用 ctx.inject 等它就绪
      // 再注册 —— 没有这个服务的宿主上这块静默跳过，别的功能照常。
      try {
        const registerMeshRightTab = (tabCtx) => {
          const rightTabs = tabCtx.sidebarRightTabs;
          if (!rightTabs || typeof rightTabs.register !== "function") return;
          tabCtx.effect(() => rightTabs.register(meshSessionTabDefinition()), "mesh: 右侧会话页签类型");
          tabCtx.slots.inject("sidebar.right.pane.tab", () =>
            tabCtx.slots.register({ name: "sidebar.right.pane.tab", key: MESH_SESSION_TAB_ID }, MeshSessionTab),
          );
          tabCtx.logger?.info?.("mesh client: 已注册右侧 Mesh 会话页签");
        };
        if (typeof ctx.inject === "function") {
          ctx.inject(["slots", "sidebarRightTabs"], registerMeshRightTab);
        }
      } catch (err) {
        ctx.logger?.warn?.("mesh client: 右侧 Mesh 会话页签注册失败 " + String((err && err.message) || err));
      }
      registerAtPeerSource(ctx);
      // 常驻层不走 slot 的生命周期：插件停用/热更时要自己把 body 上的 iframe 收掉。
      if (typeof ctx.effect === "function") {
        ctx.effect(() => () => webPanelLayer.dispose(), "mesh: 常驻 Web 面板层");
      }
      ctx.logger?.info?.("mesh client: 已注册 Mesh 工作台");
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.__test = {
      MeshApp,
      MeshSessionTab,
      meshSessionTabDefinition,
      meshSessionTargets,
      meshSessionSummary,
      meshTaskInSession,
      sessionFlowModel,
      sessionFlowStages,
      sessionFlowTone,
      SessionFlowDiagram,
      HomeView,
      HomeBoard,
      DispatchPanel,
      DemoOverlay,
      ApprovalBar,
      DeviceList,
      TasksView,
      DeviceDetail,
      DeviceRow,
      ForgetPeerButton,
      ConfirmForgetDialog,
      TopologyView,
      TopologyInfo,
      atCandidatesFromRows,
      atRowsFromState,
      buildTopology,
      dshWebUrl,
      resolveWebUrl,
      openDshWebPage,
      WebPanel,
      webPanelLayer,
      createWebPanelLayer,
      readWebPanelIdleMs,
      WEB_PANEL_IDLE_DEFAULT,
      CapabilityChips,
      TaskRow,
      TaskDetail,
      SettingsView,
      Diagnostics,
      Composer,
      TopBar,
      TransferLayer,
      TransferComposer,
      TransferLog,
      deriveAnchor,
      snapshotFor,
      anchorLabel,
      transferPrompt,
      transferMarkdown,
      transferStatusMeta,
      loadTransfers,
      saveTransfers,
      currentSessionId,
      sendToAgent,
      PairingBody,
      TsnetBody,
      SwitchBody,
      SwitchRow,
      HomeSwitchBar,
      HomeMetaLinks,
      UpdateLink,
      UpdateLinkView,
      InstallConfirm,
      FeedbackLink,
      feedbackBody,
      feedbackIssueUrl,
      buildAtPeerSource,
      loadOnlinePeers,
      resetAtPeersCache,
    };
    return module.exports;
  },
});
;
//# sourceMappingURL=??dsh-plugin-mesh/client.js.map&rev=81fe4f4a3488
