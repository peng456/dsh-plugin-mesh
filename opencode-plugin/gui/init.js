import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

const MESH_DATA_URL = "http://127.0.0.1:45917/mesh/v1/ui/data";

function stateBadge(a) {
  if (!a || a.status === "offline" || a.presence === "offline") {
    return { text: "离线", variant: "neutral", rank: 4 };
  }
  const hv = a.healthView;
  if (hv && hv.label) {
    return {
      text: hv.label,
      variant: hv.dot === "ok" ? "success" : hv.dot === "warn" ? "warning" : "neutral",
      rank: typeof hv.rank === "number" ? hv.rank : 2,
    };
  }
  if (a.health && a.health.state === "limited") {
    return { text: "受限", variant: "warning", rank: 2 };
  }
  if (a.status === "busy") {
    return { text: "忙", variant: "warning", rank: 1 };
  }
  if (a.delivery === "push" || a.delivery === "hook") {
    return { text: "实时", variant: "success", rank: 0 };
  }
  if (a.delivery === "poll" || a.presence === "standby") {
    return { text: "待命", variant: "neutral", rank: 3 };
  }
  return { text: "空闲", variant: "success", rank: 1 };
}

function sortAgents(list) {
  return [...(Array.isArray(list) ? list : [])].sort((a, b) => {
    const ra = stateBadge(a).rank;
    const rb = stateBadge(b).rank;
    if (ra !== rb) return ra - rb;
    return String(a.label || a.agentId || "").localeCompare(String(b.label || b.agentId || ""));
  });
}

export default plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout");

  let data = null;
  let loading = false;
  let error = "";
  let version = 0;

  async function refresh() {
    if (loading) return;
    loading = true;
    error = "";
    version += 1;
    try {
      const res = await fetch(MESH_DATA_URL);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
    } catch (err) {
      error = String((err && err.message) || err);
    } finally {
      loading = false;
      version += 1;
      if (typeof ctx.render === "function") ctx.render();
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
      if (!data && !loading && !error) {
        void refresh();
      }
      const key = `${version}:${loading}:${error}`;
      return view.Memo("mesh-panel", key, () => {
        const self = (data && data.self) || {};
        const agents = sortAgents((data && data.agents) || []);
        const peers = Array.isArray(data && data.peers) ? data.peers : [];
        const inbound = Array.isArray(data && data.inbound) ? data.inbound : [];
        const outbound = Array.isArray(data && data.outbound) ? data.outbound : [];
        const tasks = [...inbound, ...outbound].slice(-8).reverse();

        const header = ui.row({ w: "full", align: "center", gap: 8 }, [
          ui.text(`Mesh · ${self.machine || "本机"}`, { size: 13, color: "text-strong" }),
          ui.badge({
            text: error ? "未连接" : loading ? "刷新中" : "已连接",
            variant: error ? "warning" : data ? "success" : "neutral",
          }),
          ui.button({
            text: "刷新",
            size: "small",
            disabled: loading,
            onPress: view.Handler(() => { void refresh(); }),
          }),
        ]);

        const body = [];
        body.push(header);

        if (error) {
          body.push(ui.text(`无法连接本机 daemon-node（${error}）`, { size: 12, color: "warning" }));
        }

        body.push(ui.text(`本机 Agents（${agents.length}）`, { size: 11, color: "text-weak" }));
        if (agents.length === 0) {
          body.push(ui.text("暂无注册 agent", { size: 12, color: "text-weak" }));
        } else {
          for (const a of agents) {
            const st = stateBadge(a);
            const roles = Array.isArray(a.roles) && a.roles.length ? ` · ${a.roles.join("/")}` : "";
            const note = a.note ? ` · ${a.note}` : "";
            body.push(
              ui.row({ w: "full", align: "center", gap: 8 }, [
                ui.col({ gap: 2 }, [
                  ui.text(`${a.label || a.agentId}${roles}`, { size: 12, color: "text-strong" }),
                  ui.text(`${a.agentId}${note}`, { size: 11, color: "text-weak" }),
                ]),
                ui.badge({ text: st.text, variant: st.variant }),
              ]),
            );
          }
        }

        body.push(ui.text(`对端节点（${peers.length}）`, { size: 11, color: "text-weak" }));
        if (peers.length === 0) {
          body.push(ui.text("暂无发现的对端节点", { size: 12, color: "text-weak" }));
        } else {
          for (const p of peers) {
            body.push(
              ui.row({ w: "full", align: "center", gap: 8 }, [
                ui.col({ gap: 2 }, [
                  ui.text(String(p.machine || p.id || "未知节点"), { size: 12, color: "text-strong" }),
                  ui.text(`${p.host || ""}:${p.port || ""}`, { size: 11, color: "text-weak" }),
                ]),
                ui.badge({ text: p.online ? "在线" : "离线", variant: p.online ? "success" : "neutral" }),
              ]),
            );
          }
        }

        body.push(ui.text(`最近任务（${tasks.length}）`, { size: 11, color: "text-weak" }));
        if (tasks.length === 0) {
          body.push(ui.text("暂无任务记录", { size: 12, color: "text-weak" }));
        } else {
          for (const t of tasks) {
            body.push(
              ui.col({ gap: 2 }, [
                ui.text(`${t.toAgent || t.fromAgent || "task"} · ${String(t.id || "").slice(0, 12)}`, { size: 11, color: "text-strong" }),
                ui.text(String(t.task || "").slice(0, 60), { size: 11, color: "text-weak" }),
              ]),
            );
          }
        }

        return ui.col({ w: "full", pad: 12, gap: 10, fill: "bg-base" }, body);
      });
    },
  });
});
