const vscode = require("vscode");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const DAEMON_URL = "http://127.0.0.1:45917";

function fetchJson(pathname, method = "GET", body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      DAEMON_URL + pathname,
      {
        method,
        headers: body ? { "content-type": "application/json" } : {},
        timeout: 4000,
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => { raw += c; });
        res.on("end", () => {
          try {
            const j = JSON.parse(raw || "{}");
            if (res.statusCode >= 400) reject(new Error(j?.error || `HTTP ${res.statusCode}`));
            else resolve(j);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("timeout", () => { req.destroy(); reject(new Error("请求本机 Mesh 节点超时")); });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function readSocketPath() {
  const meshHome = process.env.MESH_HOME || path.join(os.homedir(), ".mesh");
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  const candidates = [
    path.join(meshHome, "node.json"),
    path.join(dshHome, "mesh", "node.json"),
    path.join(dshHome, "profiles", "desktop", "mesh", "node.json"),
  ];
  for (const f of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(f, "utf8"));
      if (j && j.socketPath) return String(j.socketPath);
    } catch { /* ignore */ }
  }
  return "";
}

function udsPollPeek(socketPath, agentId) {
  return new Promise((resolve) => {
    if (!socketPath) { resolve([]); return; }
    const sock = net.createConnection(socketPath);
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { sock.destroy(); resolve([]); }, 1500);
    sock.once("connect", () => {
      sock.write(JSON.stringify({ type: "poll", agentId, peek: true }) + "\n");
    });
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf(10);
      if (idx >= 0) {
        clearTimeout(timer);
        const line = buf.slice(0, idx).toString("utf8");
        sock.destroy();
        try {
          const msg = JSON.parse(line);
          resolve(Array.isArray(msg?.tasks) ? msg.tasks : []);
        } catch { resolve([]); }
      }
    });
    sock.on("error", () => { clearTimeout(timer); resolve([]); });
  });
}

async function openComposerWithPrompt(text) {
  await vscode.env.clipboard.writeText(text);
  for (const cmd of ["composer.newAgentChat", "composer.startComposerPrompt2", "composer.focusComposer"]) {
    try {
      await vscode.commands.executeCommand(cmd);
      return true;
    } catch { /* 尝试下一个公开命令 */ }
  }
  return false;
}

function renderHtml(nonce) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-sideBar-background); margin: 0; padding: 10px; font-size: 12px; }
  .head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
  .title { font-weight: 600; font-size: 13px; }
  .btn { border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.35)); background: var(--vscode-button-secondaryBackground, transparent); color: var(--vscode-foreground); border-radius: 5px; padding: 3px 8px; cursor: pointer; font-size: 11px; }
  .btn:hover { opacity: .88; }
  .btn-primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: transparent; }
  .card { border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.25)); border-radius: 8px; padding: 8px 10px; margin-bottom: 10px; background: var(--vscode-editor-background); }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 6px; padding: 5px 0; border-top: 1px solid rgba(128,128,128,.15); }
  .row:first-child { border-top: 0; }
  .name { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sub { font-size: 11px; opacity: .7; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .actions { display: flex; gap: 4px; flex-shrink: 0; align-items: center; }
  .badge { font-size: 10.5px; padding: 1px 6px; border-radius: 999px; background: rgba(128,128,128,.15); }
  .badge.ok { color: #16a34a; background: rgba(22,163,74,.14); }
  .badge.warn { color: #d97706; background: rgba(217,119,6,.14); }
  select, textarea { width: 100%; box-sizing: border-box; margin-top: 6px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, rgba(128,128,128,.3)); border-radius: 5px; padding: 5px 7px; font-family: inherit; font-size: 12px; }
  textarea { min-height: 54px; resize: vertical; }
  .msg { margin-top: 5px; font-size: 11px; opacity: .85; }
</style>
</head>
<body>
  <div class="head">
    <span class="title">Mesh · Cursor</span>
    <button class="btn" id="refresh">刷新</button>
  </div>
  <div id="root">正在连接本机 Mesh 节点…</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const root = document.getElementById('root');
  let state = null;
  let dispatchStatus = '';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  document.getElementById('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
  window.addEventListener('message', (ev) => {
    const m = ev.data || {};
    if (m.type === 'state') { state = m.data; render(); }
    if (m.type === 'dispatchResult') { dispatchStatus = m.text || ''; render(); }
  });
  function render() {
    if (!state || !state.ok) {
      root.innerHTML = '<div class="card">无法连接本机 daemon-node (127.0.0.1:45917)：' + esc(state?.error || '未启动') + '</div>';
      return;
    }
    const agents = Array.isArray(state.agents) ? state.agents : [];
    const peers = Array.isArray(state.peers) ? state.peers : [];
    const opts = [];
    for (const a of agents) opts.push('<option value="' + esc('local|' + a.agentId) + '">本机 · ' + esc(a.label || a.agentId) + '</option>');
    for (const p of peers) {
      if (!p.online) continue;
      for (const a of (Array.isArray(p.agents) ? p.agents : [])) {
        opts.push('<option value="' + esc((p.machine || p.id) + '|' + a.agentId) + '">' + esc(p.machine || p.id) + ' · ' + esc(a.label || a.agentId) + '</option>');
      }
    }
    let html = '<div class="card"><div class="title" style="margin-bottom:4px">本机 Agents (' + agents.length + ')</div>';
    for (const a of agents) {
      const hv = a.healthView || {};
      const cls = hv.dot === 'ok' ? 'ok' : hv.dot === 'warn' ? 'warn' : '';
      const hasWeb = hv.label !== '离线' && a.webUi && a.webUi.label;
      html += '<div class="row">'
        + '<div style="min-width:0"><div class="name">' + esc(a.label || a.agentId) + '</div><div class="sub">' + esc(a.agentId) + '</div></div>'
        + '<div class="actions"><span class="badge ' + cls + '">' + esc(hv.label || a.delivery || '未知') + '</span>'
        + (hasWeb ? '<button class="btn" data-web="' + esc('local|' + a.agentId) + '">Web</button>' : '')
        + '<button class="btn" data-alias="' + esc(a.agentId) + '" data-cur-label="' + esc(a.label || '') + '" data-cur-roles="' + esc((a.roles || []).join(',')) + '">改名</button>'
        + '<button class="btn" data-copy="' + esc('@local/' + a.agentId + ' ') + '">@</button></div></div>';
    }
    html += '</div>';
    const ts = state.tailnet || {};
    const tsChs = Array.isArray(ts.channels) ? ts.channels : [];
    if (!ts.disabled) {
      html += '<div class="card"><div class="title" style="margin-bottom:4px">Tailscale 跨网段 (' + tsChs.length + ')</div>';
      if (!tsChs.length) {
        html += '<div class="sub">尚未配置通道（可在 /mesh/v1/ui 或 dsh-mesh tailnet config 添加）</div>';
      } else {
        for (const c of tsChs) {
          const ok = c.phase === 'running';
          html += '<div class="row"><div style="min-width:0"><div class="name">' + esc(c.label || c.id) + '</div><div class="sub">' + esc(c.selfIpv4 || c.phase || 'stopped') + '</div></div>'
            + '<div class="actions"><span class="badge ' + (ok ? 'ok' : c.phase === 'needs-login' ? 'warn' : '') + '">' + esc(c.phase || 'stopped') + '</span>'
            + (c.authUrl ? '<button class="btn" data-open-url="' + esc(c.authUrl) + '">登录</button>' : '')
            + '<button class="btn" data-ts="' + esc((ok ? 'stop|' : 'start|') + c.id) + '">' + (ok ? '停' : '启') + '</button></div></div>';
        }
      }
      html += '</div>';
    }
    if (peers.length) {
      html += '<div class="card"><div class="title" style="margin-bottom:4px">对端节点 (' + peers.length + ')</div>';
      for (const p of peers) {
        html += '<div class="row"><div style="min-width:0"><div class="name">' + esc(p.machine || p.id) + '</div><div class="sub">' + esc((p.host || '') + ':' + (p.port || '')) + '</div></div>'
          + '<div class="actions"><span class="badge ' + (p.online ? 'ok' : '') + '">' + (p.online ? '在线' : '离线') + '</span>'
          + (p.online ? '<button class="btn" data-web="' + esc((p.machine || p.id) + '|') + '">Web</button>' : '')
          + '<button class="btn" data-copy="' + esc('@' + (p.machine || p.id) + ' ') + '">@</button></div></div>';
      }
      html += '</div>';
    }
    html += '<div class="card"><div class="title">快捷派发</div>'
      + '<select id="target">' + opts.join('') + '</select>'
      + '<textarea id="task" placeholder="输入发往 Mesh 的任务…"></textarea>'
      + '<div style="margin-top:6px;display:flex;justify-content:flex-end"><button class="btn btn-primary" id="send">发送</button></div>'
      + (dispatchStatus ? '<div class="msg">' + esc(dispatchStatus) + '</div>' : '')
      + '</div>';
    root.innerHTML = html;
    root.querySelectorAll('[data-copy]').forEach((el) => el.addEventListener('click', () => vscode.postMessage({ type: 'copy', text: el.dataset.copy })));
    root.querySelectorAll('[data-web]').forEach((el) => el.addEventListener('click', () => {
      const [peer, agent] = String(el.dataset.web || 'local|').split('|');
      vscode.postMessage({ type: 'webOpen', peer, agent });
    }));
    root.querySelectorAll('[data-alias]').forEach((el) => el.addEventListener('click', () => {
      vscode.postMessage({ type: 'editAlias', agentId: el.dataset.alias, label: el.dataset.curLabel || '', roles: el.dataset.curRoles || '' });
    }));
    root.querySelectorAll('[data-ts]').forEach((el) => el.addEventListener('click', () => {
      const [op, id] = String(el.dataset.ts || '').split('|');
      vscode.postMessage({ type: 'tailnet', op, id });
    }));
    root.querySelectorAll('[data-open-url]').forEach((el) => el.addEventListener('click', () => {
      vscode.postMessage({ type: 'openUrl', url: el.dataset.openUrl });
    }));
    const sendBtn = document.getElementById('send');
    if (sendBtn) sendBtn.addEventListener('click', () => {
      const target = document.getElementById('target').value;
      const task = document.getElementById('task').value.trim();
      if (!target || !task) return;
      const [peer, agent] = target.split('|');
      vscode.postMessage({ type: 'dispatch', peer, agent, task });
    });
  }
  vscode.postMessage({ type: 'refresh' });
</script>
</body>
</html>`;
}

function activate(context) {
  let webviewView = null;
  const seenTasks = new Set();

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
  statusBar.command = "dshMesh.openPanel";
  statusBar.text = "$(plug) Mesh";
  statusBar.tooltip = "点击打开 DSH Mesh 工作台";
  statusBar.show();
  context.subscriptions.push(statusBar);

  async function refreshState() {
    try {
      const data = await fetchJson("/mesh/v1/ui/data");
      const list = Array.isArray(data?.agents) ? data.agents : [];
      const rt = list.filter((a) => a?.healthView?.label === "实时").length;
      const sb = list.filter((a) => a?.healthView?.label === "待命").length;
      statusBar.text = `$(plug) Mesh: ${rt} 实时 · ${sb} 待命`;
      if (webviewView) webviewView.webview.postMessage({ type: "state", data: { ok: true, ...data } });
    } catch (err) {
      statusBar.text = "$(warning) Mesh 离线";
      if (webviewView) webviewView.webview.postMessage({ type: "state", data: { ok: false, error: String(err?.message ?? err) } });
    }
  }

  const provider = {
    resolveWebviewView(view) {
      webviewView = view;
      view.webview.options = { enableScripts: true };
      const nonce = String(Date.now());
      view.webview.html = renderHtml(nonce);
      view.webview.onDidReceiveMessage(async (msg) => {
        if (msg?.type === "refresh") { await refreshState(); return; }
        if (msg?.type === "copy" && msg.text) {
          await vscode.env.clipboard.writeText(String(msg.text));
          vscode.window.setStatusBarMessage(`已复制 ${String(msg.text).trim()}`, 2200);
          return;
        }
        if (msg?.type === "openUrl" && msg.url) {
          await vscode.env.openExternal(vscode.Uri.parse(String(msg.url)));
          return;
        }
        if (msg?.type === "webOpen") {
          try {
            const res = await fetchJson("/mesh/v1/ui/web-open", "POST", { peer: msg.peer || "local", agent: msg.agent || "" });
            if (res?.ok && res.url) await vscode.env.openExternal(vscode.Uri.parse(String(res.url)));
            else vscode.window.showErrorMessage(`打开 WebUI 失败：${res?.error || "未知原因"}`);
          } catch (err) {
            vscode.window.showErrorMessage(`打开 WebUI 失败：${String(err?.message ?? err)}`);
          }
          return;
        }
        if (msg?.type === "editAlias" && msg.agentId) {
          const label = await vscode.window.showInputBox({ prompt: `设置 ${msg.agentId} 的显示名（留空恢复默认）`, value: String(msg.label || "") });
          if (label === undefined) return;
          const rolesRaw = await vscode.window.showInputBox({ prompt: "角色标签（逗号分隔，最多 6 个）", value: String(msg.roles || "") });
          if (rolesRaw === undefined) return;
          try {
            await fetchJson("/mesh/v1/agent-alias", "POST", {
              agentId: msg.agentId,
              label: label.trim(),
              roles: rolesRaw.split(/[,，、\s]+/).filter(Boolean),
            });
            vscode.window.showInformationMessage(`已更新 ${msg.agentId} 别名`);
            await refreshState();
          } catch (err) {
            vscode.window.showErrorMessage(`保存别名失败：${String(err?.message ?? err)}`);
          }
          return;
        }
        if (msg?.type === "tailnet" && msg.op) {
          try {
            const res = await fetchJson(`/mesh/v1/tailnet/${msg.op}`, "POST", msg.id ? { id: msg.id } : {});
            if (res?.ok === false) vscode.window.showErrorMessage(`Tailscale ${msg.op} 失败：${res.error || ""}`);
            await refreshState();
          } catch (err) {
            vscode.window.showErrorMessage(`Tailscale ${msg.op} 失败：${String(err?.message ?? err)}`);
          }
          return;
        }
        if (msg?.type === "dispatch") {
          try {
            const res = await fetchJson("/mesh/v1/task", "POST", {
              peer: msg.peer,
              toAgent: msg.agent,
              fromAgent: "cursor:desktop",
              task: msg.task,
            });
            view.webview.postMessage({ type: "dispatchResult", text: `已派发：${res.id || "ok"}（${res.delivery || "queued"}）` });
            await refreshState();
          } catch (err) {
            view.webview.postMessage({ type: "dispatchResult", text: `失败：${String(err?.message ?? err)}` });
          }
        }
      });
      void refreshState();
    },
  };

  context.subscriptions.push(vscode.window.registerWebviewViewProvider("dshMesh.workbench", provider));
  context.subscriptions.push(vscode.commands.registerCommand("dshMesh.openPanel", () => vscode.commands.executeCommand("dshMesh.workbench.focus")));
  context.subscriptions.push(vscode.commands.registerCommand("dshMesh.refresh", () => refreshState()));

  const pollInbox = async () => {
    const sock = readSocketPath();
    const tasks = await udsPollPeek(sock, "cursor:desktop");
    for (const t of tasks) {
      const id = String(t?.id ?? "");
      if (!id || seenTasks.has(id)) continue;
      seenTasks.add(id);
      const from = String(t?.fromMachine || t?.from || "对端");
      const prompt = `[Mesh 任务] ${id}（来自 ${from}）\n${String(t?.task ?? "").trim()}\n（处理完请调用 mesh_run(peer="${t?.local ? "local" : from}", answers="${id}") 回执并 mesh_inbox_ack(ids=["${id}"])）`;
      const action = await vscode.window.showInformationMessage(
        `收到发往 Cursor 桌面的 Mesh 任务（来自 ${from}）`,
        "复制并打开 Composer",
        "忽略",
      );
      if (action === "复制并打开 Composer") {
        await openComposerWithPrompt(prompt);
        vscode.window.showInformationMessage("任务提示已复制到剪贴板，请在 Composer 中按 ⌘V 粘贴并发送。");
      }
    }
  };

  const timer = setInterval(() => {
    void refreshState();
    void pollInbox();
  }, 6000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  void refreshState();
}

function deactivate() {}

module.exports = { activate, deactivate };
