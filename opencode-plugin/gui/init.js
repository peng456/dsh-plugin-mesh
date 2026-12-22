import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

const MESH_DATA_URL = "http://127.0.0.1:45917/mesh/v1/ui/data";
const OK_HEX = "#10b981";
const WARN_HEX = "#f59e0b";
const ERR_HEX = "#ef4444";
const IDLE_HEX = "#9ca3af";

function initial(name) {
  const s = String(name || "?").trim();
  return s ? Array.from(s)[0].toUpperCase() : "?";
}

function stateView(a) {
  if (!a || a.status === "offline" || a.presence === "offline") {
    return { text: "离线", variant: "neutral", dot: IDLE_HEX, rank: 4, reason: "无心跳或已离线" };
  }
  const hv = a.healthView;
  if (hv && hv.label) {
    return {
      text: hv.label,
      variant: hv.dot === "ok" ? "success" : hv.dot === "warn" ? "warning" : "neutral",
      dot: hv.dot === "ok" ? OK_HEX : hv.dot === "warn" ? WARN_HEX : IDLE_HEX,
      rank: typeof hv.rank === "number" ? hv.rank : 2,
      reason: hv.reason || hv.label,
    };
  }
  if (a.health && a.health.state === "limited") {
    return { text: "受限", variant: "warning", dot: WARN_HEX, rank: 2, reason: a.health.reason || "受限" };
  }
  if (a.status === "busy") {
    return { text: "忙", variant: "warning", dot: WARN_HEX, rank: 1, reason: "忙" };
  }
  if (a.delivery === "push" || a.delivery === "hook") {
    return { text: "实时", variant: "success", dot: OK_HEX, rank: 0, reason: "全双工实时" };
  }
  if (a.delivery === "poll" || a.presence === "standby") {
    return { text: "待命", variant: "neutral", dot: IDLE_HEX, rank: 3, reason: "半双工收件箱" };
  }
  return { text: "空闲", variant: "success", dot: OK_HEX, rank: 1, reason: "在线" };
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

function statusDot(color, size = 7) {
  return ui.frame({ w: size, h: size, radius: size, fill: ui.hex(color) }, []);
}

function avatarBox(label, dotColor, size = 28) {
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
      fill: "surface-1",
      border: "border-weak",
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
      pad: 8,
      gap: 2,
      fill: "bg-base",
      border: "border-weak",
      borderWidth: 1,
      radius: 8,
    },
    [
      ui.text(String(value), { size: 16, weight: "semibold", color: valueColor }),
      ui.text(label, { size: 10, color: "text-weak" }),
    ],
  );
}

function divider() {
  return ui.frame({ w: "full", h: 1, fill: "border-weak" }, []);
}

function agentRow(a) {
  const st = stateView(a);
  const name = a.label || a.agentId || a.kind || "agent";
  const roles = Array.isArray(a.roles) && a.roles.length ? a.roles.join(" · ") : "";
  const subParts = [a.agentId || ""];
  if (roles) subParts.push(roles);
  else if (a.note) subParts.push(a.note);
  else if (a.delivery) subParts.push(a.delivery === "push" ? "push 全双工" : a.delivery === "hook" ? "hook" : "poll 收件箱");
  return ui.row({ w: "full", align: "center", gap: 8 }, [
    avatarBox(name, st.dot, 28),
    ui.col({ grow: 1, gap: 1 }, [
      ui.text(name, { size: 12, weight: "semibold", color: "text-strong" }),
      ui.text(subParts.filter(Boolean).join(" · "), { size: 10, color: "text-weak" }),
    ]),
    ui.row({ align: "center", gap: 5 }, [
      statusDot(st.dot, 7),
      ui.text(st.text, { size: 11, color: st.variant === "success" ? "text-strong" : "text-weak" }),
    ]),
  ]);
}

function peerRow(p) {
  const online = p.online === true;
  const cnt = Array.isArray(p.agents) ? p.agents.length : 0;
  const sub = [p.host && p.port ? `${p.host}:${p.port}` : "地址未知", p.version ? `v${p.version}` : "", `${cnt} agent`].filter(Boolean).join(" · ");
  return ui.row({ w: "full", align: "center", gap: 8 }, [
    avatarBox(p.machine || p.id || "?", online ? OK_HEX : IDLE_HEX, 28),
    ui.col({ grow: 1, gap: 1 }, [
      ui.text(String(p.machine || p.id || "未知节点"), { size: 12, weight: "semibold", color: "text-strong" }),
      ui.text(sub, { size: 10, color: "text-weak" }),
    ]),
    ui.row({ align: "center", gap: 5 }, [
      statusDot(online ? OK_HEX : IDLE_HEX, 7),
      ui.text(online ? "在线" : "离线", { size: 11, color: online ? "text-strong" : "text-weak" }),
    ]),
  ]);
}

function taskRow(t) {
  const dir = t._dir === "in" ? "↓ 入站" : "↑ 出站";
  const who = t._dir === "in" ? (t.fromMachine || t.fromAgent || "对端") : (t.toMachine || t.toAgent || "目标");
  const age = shortAge(t.at || t.receivedAt || t.ts);
  return ui.col({ w: "full", gap: 2 }, [
    ui.row({ w: "full", align: "center", gap: 6 }, [
      ui.badge({ text: dir, variant: "neutral" }),
      ui.text(String(who), { size: 11, weight: "semibold", color: "text-strong" }),
      ui.col({ grow: 1 }, []),
      age ? ui.text(age, { size: 10, color: "text-weak" }) : null,
    ].filter(Boolean)),
    ui.text(String(t.task || "(无内容)").slice(0, 72), { size: 11, color: "text-weak" }),
  ]);
}

export default plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout");
  let Server = null;
  try { Server = ctx.GetService("Server"); } catch { /* ignore */ }
  let Net = null;
  try { Net = ctx.GetService("Network"); } catch { /* ignore */ }
  let Http = null;
  try { Http = ctx.GetService("Http"); } catch { /* ignore */ }

  let tab = "home"; // home | agents | tasks
  let data = null;
  let loading = false;
  let error = "";
  let version = 0;
  let started = false;
  let lastView = null;

  const bump = () => {
    version += 1;
    try { if (typeof ctx.render === "function") ctx.render(); } catch { /* ignore */ }
    try { if (lastView && typeof lastView.Invalidate === "function") lastView.Invalidate(); } catch { /* ignore */ }
  };

  async function doFetchJson(url) {
    if (typeof ctx.fetch === "function") {
      const r = await ctx.fetch(url);
      if (r && typeof r.json === "function") { if (r.ok === false) throw new Error(`HTTP ${r.status}`); return await r.json(); }
      return typeof r === "string" ? JSON.parse(r) : r;
    }
    if (typeof ctx.Fetch === "function") {
      const r = await ctx.Fetch(url);
      if (r && typeof r.json === "function") { if (r.ok === false) throw new Error(`HTTP ${r.status}`); return await r.json(); }
      return typeof r === "string" ? JSON.parse(r) : r;
    }
    if (Http && typeof Http.Get === "function") {
      const r = await Http.Get(url);
      return typeof r === "string" ? JSON.parse(r) : r;
    }
    if (Net && typeof Net.Fetch === "function") {
      const r = await Net.Fetch(url);
      if (r && typeof r.json === "function") { if (r.ok === false) throw new Error(`HTTP ${r.status}`); return await r.json(); }
      return typeof r === "string" ? JSON.parse(r) : r;
    }
    if (typeof fetch === "function") {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    }
    const ctxKeys = Object.keys(ctx || {}).join(",");
    const srvKeys = Server ? Object.keys(Server).join(",") : "(no Server)";
    throw new Error(`无 HTTP API | ctx=[${ctxKeys}] | Server=[${srvKeys}]`);
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    bump();
    try {
      data = await doFetchJson(MESH_DATA_URL);
      error = "";
    } catch (err) {
      error = String((err && err.message) || err || "未知连接错误");
    } finally {
      loading = false;
      bump();
    }
  }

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

  ctx.AddPanel({
    id: "main",
    title: "Mesh 工作台",
    render: (view) => {
      lastView = view;
      if (!started) {
        started = true;
        void refresh();
      }
      const key = `${tab}:${version}:${loading}:${Boolean(data)}:${error}`;
      return view.Memo("mesh-panel", key, () => {
        const self = (data && data.self) || {};
        const agents = sortAgents((data && data.agents) || []);
        const peers = Array.isArray(data && data.peers) ? data.peers : [];
        const inbound = (Array.isArray(data && data.inbound) ? data.inbound : []).map((t) => ({ ...t, _dir: "in" }));
        const outbound = (Array.isArray(data && data.outbound) ? data.outbound : []).map((t) => ({ ...t, _dir: "out" }));
        const tasks = [...inbound, ...outbound].sort((a, b) => Date.parse(b.at || "") - Date.parse(a.at || ""));

        const realtimeCnt = agents.filter((a) => stateView(a).text === "实时").length;
        const standbyCnt = agents.filter((a) => stateView(a).text === "待命").length;
        const onlinePeers = peers.filter((p) => p && p.online).length;
        const onlineNodes = onlinePeers + (data ? 1 : 0);

        const topBar = ui.row({ w: "full", align: "center", gap: 8 }, [
          avatarBox("M", data && !error ? OK_HEX : WARN_HEX, 26),
          ui.col({ grow: 1, gap: 0 }, [
            ui.text("Mesh 工作台", { size: 13, weight: "semibold", color: "text-strong" }),
            ui.text(self.machine ? `${self.machine}${self.version ? ` · v${self.version}` : ""}` : "等待本机 daemon-node", { size: 10, color: "text-weak" }),
          ]),
          ui.row({ align: "center", gap: 5 }, [
            statusDot(error ? ERR_HEX : data ? OK_HEX : IDLE_HEX, 7),
            ui.text(error ? "未连接" : loading ? "刷新中" : data ? "已连接" : "连接中", { size: 11, color: error ? ui.hex(ERR_HEX) : "text-weak" }),
          ]),
          ui.button({
            text: "刷新",
            size: "small",
            disabled: loading,
            onPress: view.Handler(() => { void refresh(); }),
          }),
        ]);

        const tabBtn = (id, label) =>
          ui.button({
            text: label,
            size: "small",
            variant: tab === id ? "primary" : "ghost",
            onPress: view.Handler(() => { tab = id; bump(); }),
          });

        const tabBar = ui.frame(
          { direction: "row", w: "full", pad: 3, gap: 4, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 9 },
          [
            tabBtn("home", "主页"),
            tabBtn("agents", `agent (${agents.length})`),
            tabBtn("tasks", `任务 (${tasks.length})`),
          ],
        );

        const items = [topBar, tabBar];

        if (error) {
          items.push(
            card([
              ui.text("无法读取本机 Mesh 状态（127.0.0.1:45917）", { size: 12, weight: "semibold", color: ui.hex(ERR_HEX) }),
              ui.text(error, { size: 11, color: "text-weak" }),
              ui.text("提示：可先确认 DSH daemon-node 在运行，或在浏览器打开 http://127.0.0.1:45917/mesh/v1/ui", { size: 10, color: "text-weak" }),
            ], { gap: 4 }),
          );
        }

        if (tab === "home") {
          items.push(
            card([
              ui.row({ w: "full", gap: 6 }, [
                statTile(realtimeCnt, "实时可唤醒", realtimeCnt ? ui.hex(OK_HEX) : "text-strong"),
                statTile(standbyCnt, "待命收件箱"),
                statTile(onlineNodes, "在线节点"),
              ]),
            ], { pad: 8 }),
          );

          const agentRows = [];
          const preview = agents.slice(0, 5);
          for (let i = 0; i < preview.length; i += 1) {
            if (i > 0) agentRows.push(divider());
            agentRows.push(agentRow(preview[i]));
          }
          items.push(
            card([
              ui.row({ w: "full", align: "center", gap: 6 }, [
                ui.text("本机 agent", { size: 12, weight: "semibold", color: "text-strong" }),
                ui.col({ grow: 1 }, []),
                ui.text(`${realtimeCnt} 实时 · ${standbyCnt} 待命`, { size: 10, color: "text-weak" }),
              ]),
              ...(agentRows.length ? agentRows : [ui.text("暂无注册 agent", { size: 11, color: "text-weak" })]),
              ...(agents.length > preview.length
                ? [ui.button({ text: `查看全部 ${agents.length} 个 agent`, size: "small", variant: "ghost", onPress: view.Handler(() => { tab = "agents"; bump(); }) })]
                : []),
            ]),
          );

          const peerRows = [];
          for (let i = 0; i < peers.length; i += 1) {
            if (i > 0) peerRows.push(divider());
            peerRows.push(peerRow(peers[i]));
          }
          items.push(
            card([
              ui.row({ w: "full", align: "center", gap: 6 }, [
                ui.text("对端节点", { size: 12, weight: "semibold", color: "text-strong" }),
                ui.col({ grow: 1 }, []),
                ui.text(`${onlinePeers} / ${peers.length} 在线`, { size: 10, color: "text-weak" }),
              ]),
              ...(peerRows.length ? peerRows : [ui.text("暂无发现的对端节点", { size: 11, color: "text-weak" })]),
            ]),
          );
        } else if (tab === "agents") {
          const allRows = [];
          for (let i = 0; i < agents.length; i += 1) {
            if (i > 0) allRows.push(divider());
            allRows.push(agentRow(agents[i]));
          }
          items.push(
            card([
              ui.text(`本机 · ${self.machine || "local"}（${agents.length}）`, { size: 12, weight: "semibold", color: "text-strong" }),
              ...(allRows.length ? allRows : [ui.text("暂无注册 agent", { size: 11, color: "text-weak" })]),
            ]),
          );
          if (peers.length) {
            const pRows = [];
            for (let i = 0; i < peers.length; i += 1) {
              if (i > 0) pRows.push(divider());
              pRows.push(peerRow(peers[i]));
            }
            items.push(card([ui.text(`其他节点（${peers.length}）`, { size: 12, weight: "semibold", color: "text-strong" }), ...pRows]));
          }
        } else {
          const tRows = [];
          for (let i = 0; i < tasks.length; i += 1) {
            if (i > 0) tRows.push(divider());
            tRows.push(taskRow(tasks[i]));
          }
          items.push(
            card([
              ui.text(`最近任务（${tasks.length}）`, { size: 12, weight: "semibold", color: "text-strong" }),
              ...(tRows.length ? tRows : [ui.text("暂无任务记录", { size: 11, color: "text-weak" })]),
            ]),
          );
        }

        return ui.col({ w: "full", pad: 12, gap: 10, fill: "bg-base" }, items);
      });
    },
  });
});
