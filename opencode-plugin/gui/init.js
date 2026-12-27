import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

const MESH_BASE_URL = "http://127.0.0.1:45917";
const MESH_UI_URL = `${MESH_BASE_URL}/mesh/v1/ui`;
const MESH_DATA_URL = `${MESH_BASE_URL}/mesh/v1/ui/data`;
const MESH_SCAN_URL = `${MESH_BASE_URL}/mesh/v1/scan`;
const MESH_SCAN_RANGES_URL = `${MESH_BASE_URL}/mesh/v1/scan-ranges`;
const MESH_ALIAS_URL = `${MESH_BASE_URL}/mesh/v1/agent-alias`;
const MESH_WEB_OPEN_URL = `${MESH_BASE_URL}/mesh/v1/ui/web-open`;
const MESH_TAILNET_URL = `${MESH_BASE_URL}/mesh/v1/tailnet`;
const ROLE_PRESETS = ["前端", "后端", "审查", "调研", "运维", "文档", "测试", "设计"];

function initial(name) {
  const s = String(name || "?").trim();
  return s ? Array.from(s)[0].toUpperCase() : "?";
}

function stateView(a) {
  if (!a || a.status === "offline" || a.presence === "offline") {
    return { text: "离线", badge: "neutral", dot: "text-weaker", rank: 4, reason: "无心跳或已离线" };
  }
  const hv = a.healthView;
  if (hv && hv.label) {
    const ok = hv.dot === "ok";
    const warn = hv.dot === "warn";
    return {
      text: hv.label,
      badge: ok ? "success" : warn ? "warning" : "neutral",
      dot: ok ? "status-success" : warn ? "status-warning" : "text-weaker",
      rank: typeof hv.rank === "number" ? hv.rank : 2,
      reason: hv.reason || hv.label,
    };
  }
  if (a.health && a.health.state === "limited") {
    return { text: "受限", badge: "warning", dot: "status-warning", rank: 2, reason: a.health.reason || "受限" };
  }
  if (a.status === "busy") {
    return { text: "忙", badge: "warning", dot: "status-warning", rank: 1, reason: "执行中" };
  }
  if (a.delivery === "push" || a.delivery === "hook") {
    return { text: "实时", badge: "success", dot: "status-success", rank: 0, reason: "全双工实时" };
  }
  if (a.delivery === "poll" || a.presence === "standby") {
    return { text: "待命", badge: "neutral", dot: "text-weaker", rank: 3, reason: "半双工收件箱" };
  }
  return { text: "空闲", badge: "success", dot: "status-success", rank: 1, reason: "在线" };
}

function sortAgents(list) {
  return [...(Array.isArray(list) ? list : [])].sort((a, b) => {
    const ra = stateView(a).rank;
    const rb = stateView(b).rank;
    if (ra !== rb) return ra - rb;
    return String(a.label || a.agentId || "").localeCompare(String(b.label || b.agentId || ""));
  });
}

function shortAge(iso) {
  const t = typeof iso === "number" ? iso : Date.parse(String(iso || ""));
  if (!t || !Number.isFinite(t)) return "";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 5) return "刚刚";
  if (s < 60) return `${s}s 前`;
  if (s < 3600) return `${Math.floor(s / 60)}m 前`;
  return `${Math.floor(s / 3600)}h 前`;
}

function statusDot(colorToken, size = 7) {
  return ui.frame({ w: size, h: size, radius: size, fill: colorToken }, []);
}

function avatarBox(label, size = 28) {
  return ui.frame(
    {
      w: size,
      h: size,
      radius: 8,
      fill: "bg-base",
      border: "border-weak",
      borderWidth: 1,
      align: "center",
      justify: "center",
      shrink: false,
    },
    [ui.text(initial(label), { size: 11, weight: "semibold", color: "text-weak" })],
  );
}

function card(children, opts = {}) {
  return ui.frame(
    {
      direction: "col",
      w: "full",
      pad: opts.pad ?? 11,
      gap: opts.gap ?? 8,
      fill: opts.fill ?? "surface-1",
      border: opts.border ?? "border-weak",
      borderWidth: 1,
      radius: 10,
    },
    children,
  );
}

function statTile(value, label, valueColor = "text-strong") {
  return ui.frame(
    {
      direction: "col",
      grow: 1,
      pad: 9,
      gap: 2,
      fill: "bg-base",
      border: "border-weak",
      borderWidth: 1,
      radius: 8,
    },
    [
      ui.metric({ value: Number(value) || 0, text: String(value), size: 16, weight: "semibold", color: valueColor }),
      ui.text(label, { size: 10, color: "text-weak" }),
    ],
  );
}

function agentRow(a, opts = {}) {
  const detailed = Boolean(opts.detailed);
  const st = stateView(a);
  const name = a.label || a.agentId || a.kind || "agent";
  const roles = Array.isArray(a.roles) ? a.roles.slice(0, 4) : [];
  const deliveryHint = a.delivery === "push" ? "push 全双工" : a.delivery === "hook" ? "hook" : a.delivery === "poll" ? "poll 收件箱" : "";
  const subParts = [a.agentId || ""];
  if (!detailed && roles.length) subParts.push(roles.join(" · "));
  else if (a.note) subParts.push(a.note);
  else if (deliveryHint) subParts.push(deliveryHint);

  const meta = [
    ui.text(name, { size: 12, weight: "semibold", color: "text-strong", truncate: true }),
    ui.text(subParts.filter(Boolean).join(" · "), { size: 10, color: "text-weak", truncate: true }),
  ];

  if (detailed && (roles.length || (st.badge === "warning" && st.reason))) {
    const chips = [];
    for (const r of roles) {
      chips.push(ui.badge({ text: String(r), variant: "subtle" }));
    }
    if (st.badge === "warning" && st.reason) {
      chips.push(ui.badge({ text: String(st.reason).slice(0, 28), variant: "warning" }));
    }
    if (chips.length) {
      meta.push(ui.row({ gap: 4, wrap: true }, chips));
    }
  }

  return ui.row({ w: "full", align: "center", gap: 8, py: 2 }, [
    avatarBox(name, 28),
    ui.col({ grow: 1, shrink: true, gap: 2 }, meta),
    ui.row({ align: "center", gap: 5, shrink: false }, [
      statusDot(st.dot, 7),
      ui.text(st.text, { size: 11, color: st.badge === "success" ? "text-strong" : "text-weak", noWrap: true }),
    ]),
    opts.onWebOpen
      ? ui.button({
        text: "Web",
        size: "small",
        variant: "ghost",
        onPress: opts.onWebOpen,
      })
      : null,
    opts.onEdit
      ? ui.button({
        text: opts.editing ? "收起" : "编辑",
        size: "small",
        variant: "ghost",
        onPress: opts.onEdit,
      })
      : null,
  ].filter(Boolean));
}

function peerRow(p) {
  const online = p.online === true;
  const cnt = Array.isArray(p.agents) ? p.agents.length : 0;
  const sub = [
    p.host && p.port ? `${p.host}:${p.port}` : "地址未知",
    p.version ? `v${p.version}` : "",
    `${cnt} agent`,
  ].filter(Boolean).join(" · ");

  return ui.row({ w: "full", align: "center", gap: 8, py: 2 }, [
    avatarBox(p.machine || p.id || "?", 28),
    ui.col({ grow: 1, shrink: true, gap: 2 }, [
      ui.text(String(p.machine || p.id || "未知节点"), { size: 12, weight: "semibold", color: "text-strong", truncate: true }),
      ui.text(sub, { size: 10, color: "text-weak", truncate: true }),
    ]),
    ui.row({ align: "center", gap: 5, shrink: false }, [
      statusDot(online ? "status-success" : "text-weaker", 7),
      ui.text(online ? "在线" : "离线", { size: 11, color: online ? "text-strong" : "text-weak", noWrap: true }),
    ]),
  ]);
}

function taskRow(t) {
  const isIn = t._dir === "in";
  const dirLabel = isIn ? "↓ 入站" : "↑ 出站";
  const who = isIn ? (t.fromMachine || t.fromAgent || "对端") : (t.toMachine || t.toAgent || "目标");
  const age = shortAge(t.at || t.receivedAt || t.ts);
  const status = t.status ? String(t.status) : "";
  const statusVariant = status === "error" || status === "failed" ? "danger" : status === "done" || status === "ok" || status === "200" ? "success" : "subtle";

  return ui.col({ w: "full", gap: 3, py: 2 }, [
    ui.row({ w: "full", align: "center", gap: 6 }, [
      ui.badge({ text: dirLabel, variant: isIn ? "accent" : "neutral" }),
      ui.text(String(who), { size: 11, weight: "semibold", color: "text-strong", truncate: true }),
      status ? ui.badge({ text: status, variant: statusVariant }) : null,
      ui.spacer(),
      age ? ui.text(age, { size: 10, color: "text-weaker", noWrap: true }) : null,
    ].filter(Boolean)),
    ui.text(String(t.task || "(无内容)").slice(0, 120), { size: 11, color: "text-weak", maxLines: 2 }),
  ]);
}

function rowsWithDividers(list, renderFn) {
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    if (i > 0) out.push(ui.divider({}));
    out.push(renderFn(list[i]));
  }
  return out;
}

function safeMentionToken(raw) {
  return String(raw || "").trim().replace(/\s+/g, "_");
}

function buildMentionItems(data, rawQuery) {
  const q = String(rawQuery || "").trim().toLowerCase();
  const self = (data && data.self) || {};
  const agents = sortAgents((data && data.agents) || []);
  const peers = Array.isArray(data && data.peers) ? data.peers : [];
  const candidates = [];

  const matchScore = (primaryTerms, secondaryTerms) => {
    if (!q) return 0;
    for (const term of primaryTerms) {
      const t = String(term || "").toLowerCase();
      if (!t) continue;
      if (t === q) return 0;
    }
    for (const term of primaryTerms) {
      const t = String(term || "").toLowerCase();
      if (!t) continue;
      if (t.startsWith(q)) return 1;
    }
    for (const term of primaryTerms) {
      const t = String(term || "").toLowerCase();
      if (!t) continue;
      if (t.includes(q)) return 2;
    }
    for (const term of secondaryTerms) {
      const t = String(term || "").toLowerCase();
      if (!t) continue;
      if (t.includes(q)) return 3;
    }
    return -1;
  };

  for (const a of agents) {
    const st = stateView(a);
    const isOffline = st.rank >= 4;
    if (!q && isOffline) continue;
    const name = String(a.label || a.agentId || a.kind || "agent");
    const agentId = String(a.agentId || name);
    const roles = Array.isArray(a.roles) ? a.roles.slice(0, 4).map(String) : [];
    const primary = [name, agentId, a.kind || ""];
    const secondary = [self.machine || "", "local", "本机", "mesh", a.note || "", ...roles];
    const tier = matchScore(primary, secondary);
    if (tier < 0) continue;

    const descParts = [st.text, "本机", agentId];
    if (roles.length) descParts.push(roles.slice(0, 2).join(" · "));
    const token = safeMentionToken(name);
    const noteParts = [
      `[Mesh agent] peer="local" agent="${agentId}" name="${name}" status="${st.text}"`,
    ];
    if (a.delivery) noteParts.push(`delivery="${a.delivery}"`);
    if (roles.length) noteParts.push(`roles="${roles.join(",")}"`);
    if (st.badge === "warning" && st.reason) noteParts.push(`reason="${st.reason}"`);
    const standbyHint = st.text === "待命" ? " (poll/inbox mode; may wait for manual pull)" : "";

    candidates.push({
      tier,
      rank: st.rank,
      localBias: 0,
      item: {
        id: `local:${agentId}`,
        label: name,
        description: descParts.filter(Boolean).join(" · "),
        text: `@${token}`,
        note: `${noteParts.join(" ")} -> Dispatch via mesh_run({ peer: "local", agent: "${agentId}", task: "..." })${standbyHint}.`,
      },
    });
  }

  for (const p of peers) {
    if (!p) continue;
    const peerName = String(p.machine || p.id || "");
    if (!peerName) continue;
    const online = p.online === true;
    const peerAgents = Array.isArray(p.agents) ? p.agents : [];
    const defaultAgent = String(p.defaultAgent || (peerAgents[0] && peerAgents[0].agentId) || "dsh:default");
    const addr = p.host && p.port ? `${p.host}:${p.port}` : "";

    if (q || online) {
      const pTier = matchScore(
        [peerName, p.id || ""],
        [addr, "peer", "node", "对端", "mesh", ...peerAgents.flatMap((pa) => [pa.label || "", pa.agentId || ""])],
      );
      if (pTier >= 0) {
        const descParts = [online ? "在线" : "离线", "对端节点"];
        if (addr) descParts.push(addr);
        descParts.push(`${peerAgents.length} agent`);
        candidates.push({
          tier: pTier,
          rank: online ? 0 : 4,
          localBias: 1,
          item: {
            id: `peer:${p.id || peerName}`,
            label: peerName,
            description: descParts.join(" · "),
            text: `@${safeMentionToken(peerName)}`,
            note: `[Mesh peer] peer="${peerName}" agent="${defaultAgent}" online=${online}${addr ? ` addr="${addr}"` : ""} -> Dispatch via mesh_run({ peer: "${peerName}", agent: "${defaultAgent}", task: "..." }).`,
          },
        });
      }
    }

    if (online && (q || peerAgents.length > 1)) {
      for (const pa of peerAgents) {
        if (!pa || !pa.agentId) continue;
        const paName = String(pa.label || pa.agentId);
        const pst = stateView(pa);
        const pRoles = Array.isArray(pa.roles) ? pa.roles.slice(0, 4).map(String) : [];
        const paTier = matchScore(
          [`${peerName}/${paName}`, paName, pa.agentId, `${peerName}/${pa.agentId}`],
          [peerName, pa.kind || "", pa.note || "", "mesh", ...pRoles],
        );
        if (paTier < 0) continue;
        const descParts = [pst.text, peerName, pa.agentId];
        if (pRoles.length) descParts.push(pRoles.slice(0, 2).join(" · "));
        candidates.push({
          tier: paTier,
          rank: pst.rank,
          localBias: 2,
          item: {
            id: `peer:${p.id || peerName}:${pa.agentId}`,
            label: `${peerName}/${paName}`,
            description: descParts.filter(Boolean).join(" · "),
            text: `@${safeMentionToken(peerName)}/${safeMentionToken(paName)}`,
            note: `[Mesh agent] peer="${peerName}" agent="${pa.agentId}" name="${paName}" status="${pst.text}"${pRoles.length ? ` roles="${pRoles.join(",")}"` : ""} -> Dispatch via mesh_run({ peer: "${peerName}", agent: "${pa.agentId}", task: "..." }).`,
          },
        });
      }
    }
  }

  candidates.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.localBias !== b.localBias) return a.localBias - b.localBias;
    return a.item.label.localeCompare(b.item.label);
  });

  const seen = new Set();
  const limit = q ? 16 : 12;
  const out = [];
  for (const c of candidates) {
    if (seen.has(c.item.id)) continue;
    seen.add(c.item.id);
    out.push(c.item);
    if (out.length >= limit) break;
  }
  return out;
}

export default plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout");
  let Http = null;
  try { Http = ctx.GetService("Http"); } catch { /* ignore */ }
  let System = null;
  try { System = ctx.GetService("System"); } catch { /* ignore */ }

  const changed = ctx.CreateSignal();
  const scanEditor = typeof ctx.CreateEditor === "function" ? ctx.CreateEditor("") : null;
  const labelEditor = typeof ctx.CreateEditor === "function" ? ctx.CreateEditor("") : null;
  const noteEditor = typeof ctx.CreateEditor === "function" ? ctx.CreateEditor("") : null;

  let tab = "home"; // home | agents | tasks
  let data = null;
  let loading = false;
  let error = "";
  let updatedAt = 0;
  let lastFetchAttempt = 0;
  let scanning = false;
  let scanMsg = "";
  let scanIsErr = false;
  let editingAgentId = "";
  let editingRoles = [];
  let savingAlias = false;
  let aliasMsg = "";
  let panelRef = null;

  const MENTION_CACHE_MS = 15000;
  const MENTION_RETRY_MS = 10000;

  const bump = () => {
    changed.Fire();
    try { if (panelRef && typeof panelRef.Refresh === "function") panelRef.Refresh(); } catch { /* ignore */ }
  };

  async function requestJson(url, opts = {}) {
    if (!Http || typeof Http.FetchAsync !== "function") {
      throw new Error("未授予 Http 服务权限（请确认 plugin.toml 包含 capabilities = [\"network\"] 并重启 OpenCode）");
    }
    const res = await Http.FetchAsync({
      url,
      method: opts.method || "GET",
      ...(opts.json !== undefined ? { json: opts.json } : {}),
      timeout: opts.timeout || 5,
    });
    const body = res && res.json !== undefined && res.json !== null ? res.json : (() => {
      try { return JSON.parse((res && res.text) || "{}"); } catch { return {}; }
    })();
    if (!res || !res.ok || body.ok === false) {
      const status = res && typeof res.status === "number" ? res.status : 0;
      const detail = body.error || (res && res.error) || (status ? `HTTP ${status}` : "连接被拒绝或超时");
      throw new Error(detail);
    }
    return body;
  }

  async function refresh(opts = {}) {
    const silent = Boolean(opts && opts.silent);
    if (loading) return;
    loading = true;
    lastFetchAttempt = Date.now();
    if (!silent) bump();
    try {
      const next = await requestJson(MESH_DATA_URL);
      data = next;
      error = "";
      updatedAt = Date.now();
      if (scanEditor && !scanEditor.Text() && Array.isArray(next.scanRanges) && next.scanRanges.length) {
        scanEditor.SetText(next.scanRanges.join(", "));
      }
    } catch (err) {
      error = String((err && err.message) || err || "未知连接错误");
    } finally {
      loading = false;
      bump();
    }
  }

  async function runScan(rawRanges) {
    if (scanning) return;
    scanning = true;
    scanMsg = "正在探测网段…";
    scanIsErr = false;
    bump();
    try {
      const out = await requestJson(MESH_SCAN_URL, {
        method: "POST",
        json: { ranges: String(rawRanges || "").trim() },
        timeout: 15,
      });
      scanIsErr = false;
      scanMsg = `已扫描 ${out.scanned || 0} 个地址，命中 ${out.found || 0} 台`;
      await refresh({ silent: true });
    } catch (err) {
      scanIsErr = true;
      scanMsg = String((err && err.message) || err || "扫描失败");
      bump();
    } finally {
      scanning = false;
      bump();
    }
  }

  async function clearScanRanges() {
    if (scanning) return;
    scanning = true;
    scanIsErr = false;
    scanMsg = "";
    bump();
    try {
      await requestJson(MESH_SCAN_RANGES_URL, { method: "POST", json: { ranges: "" }, timeout: 5 });
      if (scanEditor) scanEditor.SetText("");
      scanMsg = "已恢复自动网段扫描";
      await refresh({ silent: true });
    } catch (err) {
      scanIsErr = true;
      scanMsg = String((err && err.message) || err || "清空失败");
    } finally {
      scanning = false;
      bump();
    }
  }

  function startEditAgent(a) {
    const aid = String((a && a.agentId) || "");
    if (!aid) return;
    if (editingAgentId === aid) {
      editingAgentId = "";
      aliasMsg = "";
      bump();
      return;
    }
    editingAgentId = aid;
    editingRoles = Array.isArray(a.roles) ? [...a.roles] : [];
    aliasMsg = "";
    if (labelEditor) labelEditor.SetText(String(a.label || ""));
    if (noteEditor) noteEditor.SetText(String(a.note || ""));
    bump();
  }

  async function saveAlias({ reset = false } = {}) {
    if (!editingAgentId || savingAlias) return;
    savingAlias = true;
    aliasMsg = "";
    bump();
    try {
      const payload = reset
        ? { agentId: editingAgentId, label: "", roles: [], note: "" }
        : {
          agentId: editingAgentId,
          label: labelEditor ? labelEditor.Text() : "",
          roles: editingRoles,
          note: noteEditor ? noteEditor.Text() : "",
        };
      await requestJson(MESH_ALIAS_URL, { method: "POST", json: payload, timeout: 5 });
      editingAgentId = "";
      aliasMsg = "";
      await refresh({ silent: true });
    } catch (err) {
      aliasMsg = String((err && err.message) || err || "保存失败");
      bump();
    } finally {
      savingAlias = false;
      bump();
    }
  }

  if (typeof ctx.AddMentionProvider === "function") {
    ctx.AddMentionProvider({
      id: "mesh-agents",
      label: "Mesh",
      icon: "branch",
      query: (text) => {
        const now = Date.now();
        const stale = !data || now - updatedAt > MENTION_CACHE_MS;
        if (stale && !loading && now - lastFetchAttempt > MENTION_RETRY_MS) {
          void refresh({ silent: true });
        }
        return buildMentionItems(data, text);
      },
    });
  }

  void refresh({ silent: true });

  ctx.AddCommand({
    id: "open-panel",
    title: "Mesh: Toggle panel",
    bind: "mod+shift+m",
    slash: { name: "mesh" },
    run: () => {
      Layout.TogglePanel("main");
      void refresh();
    },
  });

  panelRef = ctx.AddPanel({
    id: "main",
    title: "Mesh 工作台",
    render: (view) => {
      const key = [
        changed.Version(),
        tab,
        loading,
        Boolean(data),
        error,
        scanning,
        scanMsg,
        editingAgentId,
        editingRoles.join(","),
        savingAlias,
        aliasMsg,
        scanEditor ? scanEditor.Version() : 0,
        labelEditor ? labelEditor.Version() : 0,
        noteEditor ? noteEditor.Version() : 0,
      ].join(":");

      return view.Memo("mesh-panel", key, () => {
        const self = (data && data.self) || {};
        const agents = sortAgents((data && data.agents) || []);
        const peers = Array.isArray(data && data.peers) ? data.peers : [];
        const savedRanges = Array.isArray(data && data.scanRanges) ? data.scanRanges : [];
        const inbound = (Array.isArray(data && data.inbound) ? data.inbound : []).map((t) => ({ ...t, _dir: "in" }));
        const outbound = (Array.isArray(data && data.outbound) ? data.outbound : []).map((t) => ({ ...t, _dir: "out" }));
        const tasks = [...inbound, ...outbound].sort((a, b) => Date.parse(b.at || "") - Date.parse(a.at || ""));

        const realtimeCnt = agents.filter((a) => stateView(a).text === "实时").length;
        const standbyCnt = agents.filter((a) => stateView(a).text === "待命").length;
        const onlinePeers = peers.filter((p) => p && p.online).length;
        const onlineNodes = onlinePeers + (data ? 1 : 0);

        const subParts = [];
        if (self.machine) subParts.push(self.machine);
        if (self.version) subParts.push(`v${self.version}`);
        if (updatedAt) subParts.push(`更新于 ${shortAge(updatedAt)}`);

        const topBar = ui.row({ w: "full", align: "center", gap: 8 }, [
          avatarBox("M", 26),
          ui.col({ grow: 1, shrink: true, gap: 0 }, [
            ui.text("Mesh 工作台", { size: 13, weight: "semibold", color: "text-strong", truncate: true }),
            ui.text(subParts.length ? subParts.join(" · ") : "连接本机 daemon-node…", { size: 10, color: "text-weak", truncate: true }),
          ]),
          ui.row({ align: "center", gap: 5, shrink: false }, [
            statusDot(error ? "status-danger" : data ? "status-success" : "text-weaker", 7),
            ui.text(error ? "未连接" : loading ? "刷新中" : data ? "已连接" : "连接中", {
              size: 11,
              color: error ? "status-danger" : "text-weak",
              noWrap: true,
            }),
          ]),
          ui.button({
            text: "刷新",
            size: "small",
            loading,
            onPress: view.Handler(() => { void refresh(); }),
          }),
        ]);

        const tabBar = ui.tabs({
          w: "full",
          variant: "pill",
          size: "small",
          value: tab,
          items: [
            { id: "home", label: "主页" },
            { id: "agents", label: "agent", badge: String(agents.length) },
            { id: "tasks", label: "任务", badge: String(tasks.length) },
          ],
          onChange: view.Handler((ev) => {
            if (ev && ev.value && ev.value !== tab) {
              tab = ev.value;
              bump();
            }
          }),
        });

        const items = [topBar, tabBar];

        if (error) {
          items.push(
            card([
              ui.text("无法读取本机 Mesh 状态（127.0.0.1:45917）", { size: 12, weight: "semibold", color: "status-danger-strong" }),
              ui.text(error, { size: 11, color: "text-weak" }),
              ui.row({ gap: 6 }, [
                ui.button({
                  text: "重试连接",
                  size: "small",
                  onPress: view.Handler(() => { void refresh(); }),
                }),
                System && typeof System.OpenExternal === "function"
                  ? ui.button({
                    text: "打开网页版",
                    size: "small",
                    variant: "ghost",
                    onPress: view.Handler(() => { System.OpenExternal(MESH_UI_URL); }),
                  })
                  : null,
              ].filter(Boolean)),
            ], { fill: "status-danger-bg", gap: 6 }),
          );
        }

        if (tab === "home") {
          items.push(
            card([
              ui.row({ w: "full", gap: 6 }, [
                statTile(realtimeCnt, "实时可唤醒", realtimeCnt ? "status-success" : "text-strong"),
                statTile(standbyCnt, "待命收件箱"),
                statTile(onlineNodes, "在线节点"),
              ]),
            ], { pad: 8 }),
          );

          const preview = agents.slice(0, 6);
          const agentRows = rowsWithDividers(preview, (a) => agentRow(a));
          items.push(
            card([
              ui.row({ w: "full", align: "center", gap: 6 }, [
                ui.text("本机 agent", { size: 12, weight: "semibold", color: "text-strong" }),
                ui.spacer(),
                ui.text(`${realtimeCnt} 实时 · ${standbyCnt} 待命`, { size: 10, color: "text-weak" }),
              ]),
              ...(agentRows.length ? agentRows : [ui.text(loading ? "正在读取本机 agent…" : "暂无注册 agent", { size: 11, color: "text-weak" })]),
              ...(agents.length > preview.length
                ? [ui.button({
                  text: `查看全部 ${agents.length} 个 agent（支持改名 / 贴标签）`,
                  size: "small",
                  variant: "ghost",
                  onPress: view.Handler(() => { tab = "agents"; bump(); }),
                })]
                : []),
            ]),
          );

          const peerRows = rowsWithDividers(peers, peerRow);
          const scanNodes = [];
          if (scanEditor) {
            scanNodes.push(
              ui.row({ w: "full", align: "center", gap: 6 }, [
                ui.field({
                  editor: scanEditor,
                  grow: 1,
                  size: "small",
                  placeholder: "自动网段，或填 192.168.1.0/24, 10.0.0.0/24",
                  onSubmit: view.Handler(() => { void runScan(scanEditor.Text()); }),
                }),
                ui.button({
                  text: "扫描",
                  size: "small",
                  loading: scanning,
                  onPress: view.Handler(() => { void runScan(scanEditor.Text()); }),
                }),
                savedRanges.length
                  ? ui.button({
                    text: "清空",
                    size: "small",
                    variant: "ghost",
                    disabled: scanning,
                    onPress: view.Handler(() => { void clearScanRanges(); }),
                  })
                  : null,
              ].filter(Boolean)),
            );
          }
          if (savedRanges.length) {
            scanNodes.push(
              ui.row({ w: "full", align: "center", gap: 4, wrap: true }, [
                ui.text("已固定网段：", { size: 10, color: "text-weak" }),
                ...savedRanges.map((r) => ui.badge({ text: String(r), variant: "subtle" })),
              ]),
            );
          }
          if (scanMsg) {
            scanNodes.push(ui.text(scanMsg, { size: 10, color: scanIsErr ? "status-danger" : "text-weak" }));
          }

          items.push(
            card([
              ui.row({ w: "full", align: "center", gap: 6 }, [
                ui.text("对端节点", { size: 12, weight: "semibold", color: "text-strong" }),
                ui.spacer(),
                ui.text(`${onlinePeers} / ${peers.length} 在线`, { size: 10, color: "text-weak" }),
              ]),
              ...scanNodes,
              ...(peerRows.length ? peerRows : [ui.text(loading ? "正在读取对端节点…" : "暂无发现的对端节点", { size: 11, color: "text-weak" })]),
            ]),
          );

          const ts = (data && data.tailnet) || {};
          const tsChs = Array.isArray(ts.channels) ? ts.channels : [];
          if (!ts.disabled) {
            const tsRows = tsChs.map((c) => {
              const running = c.phase === "running";
              return ui.row({ w: "full", align: "center", gap: 6 }, [
                ui.col({ grow: 1, shrink: true, gap: 1 }, [
                  ui.text(`${c.label || c.id}（${c.phase || "stopped"}）`, { size: 11, weight: "semibold", color: "text-strong", truncate: true }),
                  ui.text(c.selfIpv4 || c.authUrl || c.error || "未连接", { size: 10, color: "text-weak", truncate: true }),
                ]),
                c.authUrl && System && typeof System.OpenExternal === "function"
                  ? ui.button({ text: "登录", size: "small", variant: "outline", onPress: view.Handler(() => { System.OpenExternal(String(c.authUrl)); }) })
                  : null,
                ui.button({
                  text: running ? "停止" : "启动",
                  size: "small",
                  variant: running ? "outline" : "primary",
                  onPress: view.Handler(() => {
                    void requestJson(`${MESH_TAILNET_URL}/${running ? "stop" : "start"}`, { method: "POST", json: { id: c.id }, timeout: 25 })
                      .then(() => refresh({ silent: true }))
                      .catch(() => {});
                  }),
                }),
              ].filter(Boolean));
            });
            items.push(
              card([
                ui.row({ w: "full", align: "center", gap: 6 }, [
                  ui.text("Tailscale 跨网段", { size: 12, weight: "semibold", color: "text-strong" }),
                  ui.spacer(),
                  ui.text(`${tsChs.length} 条通道`, { size: 10, color: "text-weak" }),
                ]),
                ...(tsRows.length ? tsRows : [ui.text("尚未配置通道（可在网页版或 CLI dsh-mesh tailnet config 添加）", { size: 10, color: "text-weak" })]),
              ]),
            );
          }

          if (System && typeof System.OpenExternal === "function") {
            items.push(
              ui.row({ w: "full", justify: "end" }, [
                ui.button({
                  text: "在浏览器打开网页版",
                  size: "small",
                  variant: "ghost",
                  onPress: view.Handler(() => { System.OpenExternal(MESH_UI_URL); }),
                }),
              ]),
            );
          }
        } else if (tab === "agents") {
          const allRows = [];
          for (let i = 0; i < agents.length; i += 1) {
            const a = agents[i];
            if (i > 0) allRows.push(ui.divider({}));
            const isEditing = Boolean(a.agentId && editingAgentId === a.agentId);
            allRows.push(agentRow(a, {
              detailed: true,
              editing: isEditing,
              onWebOpen: a.webUi && a.webUi.label && System && typeof System.OpenExternal === "function"
                ? view.Handler(() => {
                  void requestJson(MESH_WEB_OPEN_URL, { method: "POST", json: { peer: "local", agent: a.agentId }, timeout: 8 })
                    .then((res) => { if (res && res.ok && res.url) System.OpenExternal(String(res.url)); })
                    .catch(() => {});
                })
                : null,
              onEdit: a.agentId ? view.Handler(() => startEditAgent(a)) : null,
            }));
            if (isEditing) {
              const roleBtns = ROLE_PRESETS.map((r) => {
                const active = editingRoles.includes(r);
                return ui.button({
                  text: r,
                  size: "small",
                  variant: active ? "primary" : "outline",
                  onPress: view.Handler(() => {
                    if (editingRoles.includes(r)) editingRoles = editingRoles.filter((x) => x !== r);
                    else if (editingRoles.length < 6) editingRoles = [...editingRoles, r];
                    bump();
                  }),
                });
              });
              allRows.push(
                card([
                  labelEditor
                    ? ui.field({ editor: labelEditor, w: "full", size: "small", placeholder: "显示名（如 Codex 后端）" })
                    : null,
                  ui.row({ w: "full", gap: 4, wrap: true }, roleBtns),
                  noteEditor
                    ? ui.field({ editor: noteEditor, w: "full", size: "small", placeholder: "给大模型路由看的分工备注（可选）" })
                    : null,
                  aliasMsg ? ui.text(aliasMsg, { size: 10, color: "status-danger" }) : null,
                  ui.row({ w: "full", gap: 6 }, [
                    ui.button({ text: "保存", size: "small", variant: "primary", loading: savingAlias, onPress: view.Handler(() => { void saveAlias(); }) }),
                    ui.button({ text: "恢复默认", size: "small", variant: "outline", disabled: savingAlias, onPress: view.Handler(() => { void saveAlias({ reset: true }); }) }),
                    ui.spacer(),
                    ui.button({ text: "取消", size: "small", variant: "ghost", disabled: savingAlias, onPress: view.Handler(() => { editingAgentId = ""; aliasMsg = ""; bump(); }) }),
                  ]),
                ].filter(Boolean), { fill: "bg-base", pad: 8, gap: 6 }),
              );
            }
          }
          items.push(
            card([
              ui.row({ w: "full", align: "center", gap: 6 }, [
                ui.text(`本机 · ${self.machine || "local"}`, { size: 12, weight: "semibold", color: "text-strong", truncate: true }),
                ui.spacer(),
                ui.text(`${agents.length} 个`, { size: 10, color: "text-weak" }),
              ]),
              ...(allRows.length ? allRows : [ui.text("暂无注册 agent", { size: 11, color: "text-weak" })]),
            ]),
          );
          if (peers.length) {
            items.push(
              card([
                ui.text(`其他节点（${peers.length}）`, { size: 12, weight: "semibold", color: "text-strong" }),
                ...rowsWithDividers(peers, peerRow),
              ]),
            );
          }
        } else {
          const tRows = rowsWithDividers(tasks.slice(0, 40), taskRow);
          items.push(
            card([
              ui.row({ w: "full", align: "center", gap: 6 }, [
                ui.text("最近任务", { size: 12, weight: "semibold", color: "text-strong" }),
                ui.spacer(),
                ui.text(`${tasks.length} 条`, { size: 10, color: "text-weak" }),
              ]),
              ...(tRows.length ? tRows : [ui.text("暂无任务记录", { size: 11, color: "text-weak" })]),
            ]),
          );
        }

        return ui.col({ w: "full", h: "full", pad: 12, gap: 10, fill: "bg-base", scrollY: true }, items);
      });
    },
  });
});
