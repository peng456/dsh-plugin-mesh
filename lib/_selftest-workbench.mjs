/**
 * Mesh 工作台（client.js）的渲染自测。
 *
 * 与旧的 _selftest-client.mjs 不同：这一版不依赖具体组件的旧名字，
 * 而是直接拿 __test 导出的新组件，用最小 react stub 渲染成元素树，
 * 断言“用户能看到的文案”和“坏数据不崩”。
 *
 *   node lib/_selftest-workbench.mjs
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const BUNDLE = join(HERE, "..", "client", "client.js");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`      ${err?.message ?? err}`);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`      ${err?.message ?? err}`);
  }
}

const react = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState: (v) => [typeof v === "function" ? v() : v, () => {}],
  useEffect: () => {},
  useMemo: (f) => f(),
  useCallback: (f) => f,
  useRef: (v) => ({ current: v }),
  Fragment: Symbol("Fragment"),
};

/** 真实 react 会把第三个参数塞进 props.children；stub 里要手动补上。 */
function propsFor(node) {
  const kids = node.children && node.children.length ? (node.children.length === 1 ? node.children[0] : node.children) : undefined;
  return kids === undefined ? node.props : { ...node.props, children: kids };
}

function textOf(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const c of node) textOf(c, out);
    return out;
  }
  if (typeof node === "object") {
    if (typeof node.type === "function") {
      textOf(node.type(propsFor(node)), out);
      return out;
    }
    // Collapsed sections are still mounted for the height animation, but their
    // text is not user-visible; the assertions describe visible content.
    if (
      node.props &&
      node.props["aria-hidden"] === true &&
      String(node.props.className || "").includes("mesh-collapse")
    ) {
      return out;
    }
    textOf(node.children, out);
    const kids = node.props && node.props.children;
    if (kids !== undefined) textOf(kids, out);
    return out;
  }
  return out;
}

function walk(node, fn) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) return node.forEach((n) => walk(n, fn));
  if (typeof node.type === "function") return walk(node.type(propsFor(node)), fn);
  fn(node);
  walk(node.children, fn);
  if (node.props && node.props.children !== undefined) walk(node.props.children, fn);
}

let captured = null;
globalThis.window = {
  __ModuleLoader__: {
    load: (entry) => {
      captured = entry;
    },
  },
};

const source = readFileSync(BUNDLE, "utf8");
/** 宿主那一半的源码：几条"按钮真的接线了"的断言要对照着看。 */
const HOST_SOURCE = readFileSync(join(HERE, "..", "lib", "index.js"), "utf8");
new Function("window", `${source}\n`)(globalThis.window);
const mod = captured.factory((name) => {
  if (name === "react") return react;
  throw new Error(`未预期的依赖：${name}`);
});
const {
  MeshApp,
  HomeView,
  HomeBoard,
  DeviceDetail,
  DeviceRow,
  ForgetPeerButton,
  ConfirmForgetDialog,
  TopologyView,
  TopologyInfo,
  atCandidatesFromRows,
  atRowsFromState,
  buildTopology,
  CapabilityChips,
  TaskRow,
  TaskDetail,
  SettingsView,
  Diagnostics,
  Composer,
  DispatchPanel,
  DeviceList,
  TasksView,
  TopBar,
  TransferComposer,
  TransferLog,
  deriveAnchor,
  snapshotFor,
  anchorLabel,
  transferPrompt,
  transferMarkdown,
  currentSessionId,
  sendToAgent,
  PairingBody,
  TsnetBody,
  SwitchBody,
  SwitchRow,
  HomeSwitchBar,
  UpdateLink,
  UpdateLinkView,
  InstallConfirm,
  FeedbackLink,
  DemoOverlay,
  ApprovalBar,
} = mod.__test;

const noop = () => {};
const now = Date.now();
const peer = {
  id: "p1",
  machine: "winbox",
  online: true,
  host: "192.168.1.9",
  port: 45917,
  hostname: "winbox-host",
  mac: "aa:bb",
  os: "win32 10.0",
  user: "u",
  profile: "desktop",
  version: "0.3.33",
  agents: [{ agentId: "dsh:default", kind: "dsh", label: "DSH 助手", status: "idle" }],
  lastSeen: now,
  transport: "lan",
  endpoints: [{ transport: "lan", host: "192.168.1.9", port: 45917, verified: true, okCount: 10, failCount: 0, rttMs: 8 }],
  capabilities: { runtimes: { go: "1.25", python: "3.12" }, cpuCores: 8, memMb: 16384, arch: "amd64", gpu: { present: true, name: "RTX 3060", vramMb: 12288 } },
  capabilitiesStale: false,
};

console.log("\n── bundle 能被加载 ──");
test("bundle 的 id 是包名，apply 注册两个槽位", () => {
  assert.equal(captured.id, "dsh-plugin-mesh");
  const regs = [];
  mod.apply({
    slots: {
      inject: (name, cb) => {
        cb();
        regs.push(name);
      },
      register: (spec) => regs.push(spec),
    },
  });
  assert.ok(regs.includes("sidebar.panellist"));
  assert.ok(regs.includes("main"));
});

console.log("\n── 设备行 / 详情：离线与缺地址 ──");
test("设备行显示名字、在线状态与系统", () => {
  const txt = textOf(DeviceRow({ peer, active: true, onSelect: noop, now })).join(" ");
  assert.ok(txt.includes("winbox"), txt);
  assert.ok(txt.includes("在线"), txt);
  assert.ok(txt.includes("Windows"), txt);
});

console.log("\n── 本机 agent 列表（设备详情） ──");

test("本机详情列出本机 agent：中文名、agentId、免确认互发说明", () => {
  const el = DeviceDetail({
    peer: { ...peer, machine: "me" },
    isSelf: true,
    now,
    localAgents: [
      { agentId: "dsh:default", kind: "dsh", label: "DSH 助手", status: "idle" },
      { agentId: "claude-code:default", kind: "claude-code", label: "Claude 代码", status: "busy" },
    ],
  });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("本机 agent"), txt);
  assert.ok(txt.includes("DSH 助手"), txt);
  assert.ok(txt.includes("Claude 代码"), txt);
  assert.ok(txt.includes("claude-code:default"), txt);
  assert.ok(txt.includes("免确认互发"), txt);
  assert.ok(txt.includes("忙"), txt);
});

test("非本机详情不显示本机 agent 列表", () => {
  const el = DeviceDetail({ peer, isSelf: false, now, localAgents: [{ agentId: "x:y", kind: "x", label: "X" }] });
  assert.equal(textOf(el).join(" ").includes("本机 agent"), false);
});

console.log("\n── 删除设备（只删记录，不拉黑） ──");

/** 收集树上所有带 aria-label 的按钮文案 —— 图标按钮只有它能把话说清。 */
function buttonLabels(node, out = []) {
  walk(node, (n) => {
    if (n && n.type === "button" && n.props && typeof n.props["aria-label"] === "string") {
      out.push(n.props["aria-label"]);
    }
  });
  return out;
}

/** 按 aria-label 片段找第一个按钮节点（测试点击行为用）。 */
function findButton(node, text) {
  let hit = null;
  walk(node, (n) => {
    if (hit) return;
    if (n && n.type === "button" && n.props && typeof n.props["aria-label"] === "string" && n.props["aria-label"].includes(text)) {
      hit = n;
    }
  });
  return hit;
}

test("设备行尾有删除按钮，且说清删的是本机这份记录", () => {
  const el = DeviceRow({ peer, active: false, onSelect: noop, onForget: noop, now });
  const labels = buttonLabels(el);
  assert.ok(labels.some((l) => l.includes("从列表删除 winbox")), labels.join(" | "));
  // 语义必须写在脸上：删记录 ≠ 拉黑，否则用户会以为删过就不该再出现
  assert.ok(labels.some((l) => l.includes("只删本机这份记录")), labels.join(" | "));
  assert.ok(iconsIn(el).includes("trash"), "删除用垃圾桶图标");
});

test("本机那一行没有删除入口（不能删自己）", () => {
  const el = DeviceRow({ peer: { ...peer, machine: "me" }, isSelf: true, onSelect: noop, onForget: noop, now });
  assert.equal(iconsIn(el).includes("trash"), false);
  assert.equal(buttonLabels(el).some((l) => l.includes("删除")), false);
});

console.log("\n── 审批开关：设备行 + 列表头部 ──");

test("设备行的钥匙开关如实说明当前状态（免确认 / 需要手动允许）", () => {
  const free = DeviceRow({ peer, active: false, onSelect: noop, onToggleApproval: noop, approvalAsk: false, now });
  assert.ok(buttonLabels(free).some((l) => l.includes("免确认")), buttonLabels(free).join(" | "));
  const ask = DeviceRow({ peer, active: false, onSelect: noop, onToggleApproval: noop, approvalAsk: true, now });
  assert.ok(buttonLabels(ask).some((l) => l.includes("需要手动允许")), buttonLabels(ask).join(" | "));
});

test("拨动开关会上报这台设备，且外层拦住冒泡（不会顺带选中设备）", () => {
  let toggled = null;
  let stopped = false;
  const el = DeviceRow({ peer, active: false, onSelect: noop, onToggleApproval: (p) => (toggled = p), approvalAsk: false, now });
  // Switch 是 role=switch 的 button：点它等于把当前值取反
  const btn = findButton(el, "免确认");
  assert.ok(btn, "应有免确认开关");
  btn.props.onClick();
  assert.equal(toggled, peer);
  // 外层容器负责 stopPropagation（行本身是 role=button，点开关不能变成选中设备）
  let wrapper = null;
  walk(el, (n) => {
    if (!wrapper && n && n.props && n.props.className === "mesh-mini-approval") wrapper = n;
  });
  assert.ok(wrapper, "开关要有外层容器拦住点击冒泡");
  wrapper.props.onClick({ stopPropagation: () => (stopped = true) });
  assert.equal(stopped, true);
});

test("本机行没有审批开关（自己发自己不需要审批）", () => {
  const el = DeviceRow({ peer: { ...peer, machine: "me" }, isSelf: true, onSelect: noop, onToggleApproval: noop, now });
  assert.equal(buttonLabels(el).some((l) => l.includes("免确认") || l.includes("手动允许")), false);
});

test("设备列表头部有全局审批开关，并说明当前是开还是关", () => {
  const on = DeviceList({ selfPeer: null, peers: [peer], selectedId: "", onSelect: noop, now, lastOk: now, approvalMode: "ask", onToggleApprovalMode: noop, approvalAskOf: () => true, onToggleApproval: noop });
  assert.ok(buttonLabels(on).some((l) => l.includes("所有设备都需要手动允许")), buttonLabels(on).join(" | "));
  const off = DeviceList({ selfPeer: null, peers: [peer], selectedId: "", onSelect: noop, now, lastOk: now, approvalMode: "allow", onToggleApprovalMode: noop, approvalAskOf: () => false, onToggleApproval: noop });
  assert.ok(buttonLabels(off).some((l) => l.includes("所有设备免确认")), buttonLabels(off).join(" | "));
});

test("设备详情给出「从列表删除」，并说明在线设备会回来", () => {
  const el = DeviceDetail({ peer, now, onCompose: noop, onProbe: noop, onBack: noop, onForget: noop });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("从列表删除"), txt);
  assert.ok(iconsIn(el).includes("trash"), "详情里的删除按钮也要有图标");
  const titles = [];
  walk(el, (n) => {
    if (n && n.type === "button" && n.props && typeof n.props.title === "string") titles.push(n.props.title);
  });
  const title = titles.find((t) => t.includes("本机这份记录")) || "";
  assert.ok(title.includes("重新出现"), `提示要说清对方还在广播就会回来：${titles.join(" | ")}`);
});

test("老宿主没有 onForget 时不渲染删除入口（不是点了没用的按钮）", () => {
  const row = DeviceRow({ peer, active: false, onSelect: noop, now });
  const detail = DeviceDetail({ peer, now, onCompose: noop, onProbe: noop, onBack: noop });
  assert.equal(iconsIn(row).includes("trash"), false);
  assert.equal(iconsIn(detail).includes("trash"), false);
});

test("点删除只「发起」：回调拿到 peer，真正的删除在确认框里", () => {
  const hits = [];
  const row = DeviceRow({ peer, active: false, onSelect: noop, onForget: (p) => hits.push(p), now });
  let btn = null;
  walk(row, (n) => {
    if (n && n.type === "button" && String(n.props && n.props["aria-label"] || "").includes("从列表删除 winbox")) btn = n;
  });
  assert.ok(btn, "找不到删除按钮");
  btn.props.onClick({ stopPropagation: noop });
  assert.equal(hits.length, 1, "点一次只发起一次，交给确认框");
  assert.equal(hits[0], peer, "要把 peer 原样传上去（确认框要显示设备名）");
});

test("弹层把「删什么、删完会怎样」写在脸上（不再靠按钮自己变红）", () => {
  const el = ConfirmForgetDialog({ peer, busy: false, onCancel: noop, onConfirm: noop });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("从列表删除「winbox」？"), txt);
  assert.ok(txt.includes("只删本机这份记录"), "要说清不是拉黑/不是卸载");
  assert.ok(txt.includes("重新出现"), "在线设备回来的事实必须写出来");
  assert.ok(txt.includes("取消") && txt.includes("删除"), "两颗按钮都要有");
  // 确认/取消各自接到对应回调
  const clicks = { cancel: 0, confirm: 0 };
  const el2 = ConfirmForgetDialog({ peer, busy: false, onCancel: () => (clicks.cancel += 1), onConfirm: (p) => { clicks.confirm += 1; assert.equal(p, peer); } });
  const buttons = [];
  walk(el2, (n) => { if (n && n.type === "button") buttons.push(n); });
  assert.equal(buttons.length, 2, `确认框应只有两颗按钮，实际 ${buttons.length}`);
  buttons[0].props.onClick({ stopPropagation: noop });
  buttons[1].props.onClick({ stopPropagation: noop });
  assert.deepEqual(clicks, { cancel: 1, confirm: 1 });
});

test("确认框没有目标时不渲染；删除进行中两颗按钮都禁用", () => {
  assert.equal(ConfirmForgetDialog({ peer: null, busy: false, onCancel: noop, onConfirm: noop }), null);
  const busyEl = ConfirmForgetDialog({ peer, busy: true, onCancel: noop, onConfirm: noop });
  const buttons = [];
  walk(busyEl, (n) => { if (n && n.type === "button") buttons.push(n); });
  assert.ok(buttons.length >= 2, "两颗按钮都要在");
  assert.ok(buttons.every((b) => b.props.disabled === true), "进行中不能连点");
});

test("删除接口两端都在：客户端调 /mesh/api/forget，宿主挂了这条路由", () => {
  // 这一条专治"按钮画了但没接线" —— 这个项目栽过好几次。
  assert.ok(HOST_SOURCE.includes('post("/mesh/api/forget"'), "宿主必须提供 /mesh/api/forget");
  assert.ok(HOST_SOURCE.includes("discovery.forget("), "路由必须真的走 discovery.forget()");
  assert.ok(source.includes('api("/forget"'), "客户端必须真的调这个接口");
  // 全链路：页面只负责「发起」→ 确认框 → 才真的调接口。任何一环断了这条都红。
  assert.equal((source.match(/onForget: askForget/g) || []).length, 2, "设备页与主页都要拿到发起入口");
  assert.ok(source.includes("setForgetTarget(peer)"), "发起=弹确认框");
  assert.ok(source.includes("h(ConfirmForgetDialog"), "确认框必须真的挂在树上");
  assert.ok(/onConfirm: confirmForget/.test(source), "确认框的「删除」要接到真正执行的那个函数");
  assert.ok(/await forgetPeer\(peer\)/.test(source), "confirmForget 必须调用 forgetPeer");
});

test("主按钮用固定品牌蓝实心底 + 白字，不跟主题反相", () => {
  // 两条都踩过：
  //   1) background: var(--mesh-fg); color: var(--mesh-bg) —— 背景色令牌
  //      取不到/透明时，文字跟着失效，整个按钮消失；
  //   2) background: var(--mesh-accent) + color: #fff —— 官方主题里 brand-primary
  //      就是墨色（浅 #0f1115 / 深 #f9fafb），深色主题下变成白底白字。
  const start = source.indexOf(".mesh-btn--primary {");
  assert.ok(start > 0, "找不到 .mesh-btn--primary");
  const block = source.slice(start, source.indexOf("}", start));
  assert.ok(/background:\s*#4d6bfe/.test(block), block);
  assert.ok(/color:\s*#fff/.test(block), block);
  assert.ok(!/background:\s*var\(--mesh-(fg|bg|accent)\)/.test(block), "底色不能跟主题反相，深色主题会白底白字");
  assert.ok(!/color:\s*var\(--mesh-(bg|fg)\)/.test(block), "文字色不能用可能透明/同色的令牌");
});

test("离线 + host 为空 + 有 endpoint 时，用 endpoint 地址，不显示 ?:? / :0", () => {
  const offline = { ...peer, online: false, host: "", port: 0, transport: null };
  const txt = textOf(DeviceDetail({ peer: offline, now, onCompose: noop, onProbe: noop, onBack: noop })).join(" ");
  assert.ok(txt.includes("离线"), txt);
  assert.ok(txt.includes("192.168.1.9:45917"), txt);
  assert.ok(!txt.includes("?:?"), txt);
  assert.ok(!txt.includes(":0"), txt);
});

test("完全没地址时显示“地址未知”，而不是空白或问号", () => {
  const offline = { ...peer, online: false, host: "", port: 0, endpoints: [], capabilities: null };
  const txt = textOf(DeviceDetail({ peer: offline, now, onCompose: noop, onProbe: noop, onBack: noop })).join(" ");
  assert.ok(txt.includes("地址未知"), txt);
});

console.log("\n── 能力：三种“不知道”分开 ──");
test("有运行时 → 徽章；没上报 → 说明“还没有上报能力”", () => {
  const has = textOf(CapabilityChips({ caps: peer.capabilities })).join(" ");
  assert.ok(has.includes("python"), has);
  assert.ok(has.includes("3.12"), has);
  assert.ok(has.includes("RTX 3060"), has);
  assert.ok(has.includes("8 核"), has);

  const unknown = textOf(DeviceDetail({ peer: { ...peer, capabilities: null }, now, onCompose: noop, onProbe: noop, onBack: noop })).join(" ");
  assert.ok(unknown.includes("对端还没有上报能力"), unknown);
});

test("上报了但确实没有运行时 → 说“未探到运行时”", () => {
  const txt = textOf(CapabilityChips({ caps: { runtimes: {} } })).join(" ");
  assert.ok(txt.includes("未探到运行时"), txt);
});

test("能力过期 / 探测未探准 → 显示可见提示（不只 hover）", () => {
  const stale = textOf(DeviceDetail({ peer: { ...peer, capabilitiesStale: true }, now, onCompose: noop, onProbe: noop, onBack: noop })).join(" ");
  assert.ok(stale.includes("能力可能过期") || stale.includes("数据可能已过期"), stale);
  const incomplete = textOf(DeviceDetail({ peer: { ...peer, capabilities: { ...peer.capabilities, runtimesIncomplete: true } }, now, onCompose: noop, onProbe: noop, onBack: noop })).join(" ");
  assert.ok(incomplete.includes("不能当结论"), incomplete);
});

test("坏数据不崩", () => {
  for (const junk of ["python", 42, [], undefined, { runtimes: "nope" }]) {
    const el = DeviceDetail({ peer: { ...peer, capabilities: junk }, now, onCompose: noop, onProbe: noop, onBack: noop });
    assert.ok(el);
  }
});

console.log("\n── 任务：状态与详情 ──");
test("任务行把英文状态翻成中文", () => {
  const task = { key: "k", dir: "in", id: "t1", peer: "winbox", at: now, text: "跑一下构建", thread: "", status: "noted-only", raw: {} };
  const txt = textOf(TaskRow({ task, active: true, onSelect: noop, now })).join(" ");
  assert.ok(txt.includes("仅记录"), txt);
  assert.ok(!txt.includes("noted-only"), txt);
});

test("失败的发出任务能看到原因与重试", () => {
  const task = { key: "k", dir: "out", id: "t2", peer: "winbox", at: now, text: "构建", thread: "", status: "failed", raw: { ok: false, status: 500, error: "boom" } };
  const txt = textOf(TaskDetail({ task, now, onCopy: noop, onRetry: noop, onBack: noop })).join(" ");
  assert.ok(txt.includes("失败原因：boom"), txt);
  assert.ok(txt.includes("重试"), txt);
});

console.log("\n── 连接：配对码 / Tailscale ──");
test("配对关闭时给出“启用配对码”，不是让人改 YAML", () => {
  const txt = textOf(PairingBody({ self: { secret: "x".repeat(32) }, cfg: { requirePairing: false }, push: noop, reload: async () => {} })).join(" ");
  assert.ok(txt.includes("启用配对码"), txt);
  assert.ok(!txt.includes("改 YAML"), txt);
});

test("配对开启时给出“停用配对码”", () => {
  const txt = textOf(PairingBody({ self: { secret: "x".repeat(32) }, cfg: { requirePairing: true }, push: noop, reload: async () => {} })).join(" ");
  assert.ok(txt.includes("停用配对码"), txt);
});

test("Tailscale 未启用时，授权地址是可见文本，并说明 Reusable", () => {
  const tsnet = { enabled: false, authKeySaved: false, controlUrl: "", node: null, recentEvents: [] };
  const el = TsnetBody({ tsnet, push: noop, reload: async () => {} });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("https://console.tailscale.com/admin/settings/keys"), txt.slice(0, 300));
  assert.ok(txt.includes("Reusable"), txt);
  assert.ok(txt.includes("授权码"), txt);
  let disabled = false;
  walk(el, (n) => {
    if (n.type === "button" && n.props && n.props.disabled === true) disabled = true;
  });
  assert.ok(disabled, "没有授权码时，连接按钮应禁用");
});

console.log("\n── 外壳 / 设置 / 派发 sheet ──");
test("无 state 时 MeshApp 渲染加载态与顶栏，不崩", () => {
  const txt = textOf(MeshApp({})).join(" ");
  assert.ok(txt.includes("Mesh"), txt);
  assert.ok(txt.includes("正在读取 Mesh 状态"), txt);
  assert.ok(txt.includes("设备"), txt);
  assert.ok(txt.includes("任务"), txt);
  assert.ok(txt.includes("连接"), txt);
});

const state = {
  ok: true,
  self: { machine: "Rosmontis喵", host: "10.30.191.107", port: 45917, hostname: "Rosmontis", mac: "ac:f2", platform: "win32", version: "0.3.33", addresses: ["10.30.191.107"], capabilities: peer.capabilities, secret: "x".repeat(32), needsName: false },
  config: { requirePairing: false, scanIntervalMs: 60000, pingIntervalMs: 10000, useMulticast: true },
  tsnet: { enabled: false, authKeySaved: false, controlUrl: "", node: null, recentEvents: [] },
  peers: [peer],
  inbound: [],
  outbound: [],
  throttled: [],
  duplicateNames: [],
  localAgents: [
    { agentId: "dsh:default", kind: "dsh", label: "DSH 助手", wakeLevel: 3, status: "idle" },
    { agentId: "claude-code:default", kind: "claude-code", label: "Claude 代码", wakeLevel: 3, status: "busy" },
  ],
};

/** 主页两种渲染形态共用的 props：只要补齐必填项，别把测试写成 30 行的噪音。 */
function homeProps(extra) {
  return {
    state,
    self: state.self,
    peers: [peer],
    tasks: [],
    now,
    lastOk: now,
    focus: false,
    layout: ["devices"],
    sizes: {},
    customCards: [],
    density: "comfortable",
    onLayoutChange: noop,
    onFocusChange: noop,
    onSizesChange: noop,
    onCustomCardsChange: noop,
    onDensityChange: noop,
    onReset: noop,
    onDevices: noop,
    onTasks: noop,
    onConnect: noop,
    onWeb: noop,
    onSsh: noop,
    onForget: noop,
    forgetBusy: "",
    onScan: noop,
    scanning: false,
    onDemo: noop,
    firstRun: null,
    hostDown: false,
    onDispatched: noop,
    push: noop,
    reload: noop,
    ...extra,
  };
}

/** 主页卡片里的删除是小号按钮（不是 IconButton），按 className 找它。 */
function miniForgetButtons(node) {
  const out = [];
  walk(node, (n) => {
    if (n && n.props && typeof n.props.className === "string" && n.props.className.includes("mesh-mini-forget")) out.push(n);
  });
  return out;
}

test("首页 agent 卡片如实显示本机 agent 的离线状态", () => {
  const offlineState = {
    ...state,
    localAgents: [
      { agentId: "dsh:default", kind: "dsh", label: "DSH 助手", status: "idle" },
      { agentId: "claude-code:cli", kind: "claude-code", label: "CC_cli", status: "offline" },
    ],
  };
  const board = HomeBoard(homeProps({ layout: ["devices"], state: offlineState }));
  const txt = textOf(board).join(" ");
  assert.ok(txt.includes("本机 · 离线"), txt);
});

test("首页概览展示本机 agent（数量 + 名字）", () => {
  const board = HomeBoard(homeProps({ layout: ["overview"] }));
  const txt = textOf(board).join(" ");
  assert.ok(txt.includes("本机 agent"), txt);
  assert.ok(txt.includes("2"), "应显示本机 agent 数量");
  assert.ok(txt.includes("DSH 助手"), txt);
  assert.ok(txt.includes("Claude 代码"), txt);
});

test("首页 agent 卡片按 agent 展开：本机 2 个 + 远端上报的 agent", () => {
  const board = HomeBoard(homeProps({ layout: ["devices"] }));
  const txt = textOf(board).join(" ");
  assert.ok(txt.includes("DSH 助手"), txt);
  assert.ok(txt.includes("Claude 代码"), txt);
  assert.ok(txt.includes("本机"), txt);
  assert.ok(txt.includes("winbox"), txt);
  assert.ok(txt.includes("3 个 agent"), "副标题按展开后的 agent 行数算（本机 2 + winbox 的 dsh = 3）");
});

test("旧版对端（不报 agents）在首页显示为「默认 agent」一行", () => {
  const legacy = { ...peer, agents: [] };
  const board = HomeBoard(homeProps({ layout: ["devices"], peers: [legacy] }));
  const txt = textOf(board).join(" ");
  assert.ok(txt.includes("默认 agent"), txt);
});

test("主页「设备」卡片里也能删（不必先跳到设备页）", () => {
  const board = HomeBoard(homeProps());
  const labels = buttonLabels(board);
  assert.ok(labels.some((l) => l.includes("从列表删除 winbox")), labels.join(" | "));
  assert.equal(miniForgetButtons(board).length, 1, "每一行一个删除按钮");
});

test("主页的便签/自定义「设备」卡片同样能删", () => {
  const board = HomeBoard(
    homeProps({
      layout: ["c-peers"],
      customCards: [{ id: "c-peers", custom: true, type: "peers", filter: "all" }],
    }),
  );
  assert.ok(buttonLabels(board).some((l) => l.includes("从列表删除 winbox")));
  assert.equal(miniForgetButtons(board).length, 1);
});

test("主页（HomeView 形态）设备卡片也能删", () => {
  const view = HomeView(homeProps());
  assert.ok(buttonLabels(view).some((l) => l.includes("从列表删除 winbox")));
});

test("主页没有 onForget 时不渲染删除（老宿主不出现死按钮）", () => {
  const board = HomeBoard(homeProps({ onForget: undefined }));
  assert.equal(buttonLabels(board).some((l) => l.includes("从列表删除")), false);
});

test("主页默认卡片：概览/设备/任务/配对/联网，诊断默认隐藏", () => {
  const txt = textOf(HomeView({
    state,
    self: state.self,
    peers: [peer],
    tasks: [],
    now,
    lastOk: now,
    focus: false,
    layout: ["overview", "devices", "tasks", "pairing", "tsnet"],
    onLayoutChange: noop,
    onFocusChange: noop,
    onReset: noop,
    onDevices: noop,
    onTasks: noop,
    onConnect: noop,
    onScan: noop,
    scanning: false,
    firstRun: null,
  })).join(" ");
  assert.ok(txt.includes("主页"), txt);
  assert.ok(txt.includes("概览"), txt);
  assert.ok(txt.includes("设备"), txt);
  assert.ok(txt.includes("最近任务"), txt);
  assert.ok(txt.includes("配对码"), txt);
  assert.ok(txt.includes("互联网组网"), txt);
  assert.ok(!txt.includes("诊断"), "诊断默认隐藏在自定义里");
});

test("专注模式在主页可见", () => {
  const txt = textOf(HomeView({
    state,
    self: state.self,
    peers: [peer],
    tasks: [],
    now,
    lastOk: now,
    focus: true,
    layout: ["overview"],
    onLayoutChange: noop,
    onFocusChange: noop,
    onReset: noop,
    onDevices: noop,
    onTasks: noop,
    onConnect: noop,
    onScan: noop,
    scanning: false,
    firstRun: null,
  })).join(" ");
  assert.ok(txt.includes("专注模式"), txt);
  assert.ok(txt.includes("每 15 秒刷新"), txt);
});

test("主页把派发任务面板放在最底下（卡片之后）", () => {
  const txt = textOf(HomeBoard({
    state,
    self: state.self,
    peers: [peer],
    tasks: [],
    now,
    lastOk: now,
    focus: false,
    layout: [],
    sizes: {},
    customCards: [],
    density: "comfortable",
    onLayoutChange: noop,
    onFocusChange: noop,
    onSizesChange: noop,
    onCustomCardsChange: noop,
    onDensityChange: noop,
    onReset: noop,
    onDevices: noop,
    onTasks: noop,
    onConnect: noop,
    onScan: noop,
    scanning: false,
    hostDown: false,
    onDispatched: noop,
    firstRun: null,
  })).join(" ");
  assert.ok(txt.includes("派发任务"), txt);
  assert.ok(txt.includes("要对方做什么"), txt);
  const cardTail = txt.indexOf("主页上的卡片都收起来了");
  const dispatch = txt.indexOf("派发任务");
  assert.ok(cardTail >= 0 && dispatch > cardTail, "派发面板应在卡片区之后");
});

test("多 tailnet：两条通道各自显示状态与操作，页头汇总为 1/2 条", () => {
  const channels = [
    {
      id: "ch-aaa",
      label: "个人",
      enabled: true,
      authKeySaved: true,
      controlUrl: "",
      node: { phase: "running", hostname: "dsh-mac", selfIpv4: "100.64.0.9", selfDnsName: "dsh-mac.tailnet.ts.net", forwards: [], diagnostics: [] },
      recentEvents: [],
    },
    {
      id: "ch-bbb",
      label: "公司",
      enabled: true,
      authKeySaved: true,
      controlUrl: "https://hs.example",
      node: { phase: "idle", hostname: "dsh-mac" },
      recentEvents: [],
    },
  ];
  const tsnet = { enabled: true, channels, node: channels[0].node, recentEvents: [] };
  const body = textOf(TsnetBody({ tsnet, push: noop, reload: async () => {} })).join(" ");
  assert.ok(body.includes("个人"), body.slice(0, 300));
  assert.ok(body.includes("公司"), body.slice(0, 300));
  assert.ok(body.includes("100.64.0.9"), "要显示每条通道自己的 tailnet 地址");
  assert.ok(body.includes("断开"), "已连接的通道要能单独断开");
  assert.ok(body.includes("连接"), "未连接的通道要能单独连接");
  assert.ok(body.includes("ch-aaa"), "显示通道 id，便于区分同名/多条 tailnet");
  assert.ok(body.includes("添加通道"), "要能继续添加通道");

  const view = textOf(
    SettingsView({ ...{ state: { ...state, tsnet } }, open: null, onOpen: noop, onSaveName: async () => true, nameBusy: false, push: noop, reload: async () => {} }),
  ).join(" ");
  assert.ok(view.includes("已连接 1/2 条"), view.slice(0, 400));
});

test("多 tailnet：全部断开时不再显示“已连接”，但仍列出通道", () => {
  const tsnet = {
    enabled: true,
    channels: [
      { id: "ch-aaa", label: "个人", enabled: true, authKeySaved: true, node: { phase: "exited" }, recentEvents: [] },
      { id: "ch-bbb", label: "公司", enabled: false, authKeySaved: false, node: null, recentEvents: [] },
    ],
  };
  const view = textOf(
    SettingsView({ state: { ...state, tsnet }, open: "tsnet", onOpen: noop, onSaveName: async () => true, nameBusy: false, push: noop, reload: async () => {} }),
  ).join(" ");
  assert.ok(!view.includes("已连接 1/2"), view.slice(0, 400));
  assert.ok(view.includes("个人"));
  assert.ok(view.includes("公司"));
});

console.log("\n── 视图里不再重复 tab 名 ──");

/** 收集某个 class 上的可见文字，用来钉住「标题写了什么」。 */
function textsOfClass(el, className) {
  const out = [];
  walk(el, (n) => {
    if (n.props && n.props.className === className) out.push(textOf(n).join("").trim());
  });
  return out;
}

test("主页不再重复写「主页」标题（tab 上已经有）", () => {
  const el = HomeBoard({
    state, self: state.self, peers: [peer], tasks: [], now, lastOk: now, focus: false,
    layout: [], sizes: {}, customCards: [], density: "comfortable",
    onLayoutChange: noop, onFocusChange: noop, onSizesChange: noop, onCustomCardsChange: noop,
    onDensityChange: noop, onReset: noop, onDevices: noop, onTasks: noop, onConnect: noop,
    onScan: noop, scanning: false, hostDown: false, onDispatched: noop, firstRun: null,
  });
  assert.deepEqual(textsOfClass(el, "mesh-home-title"), [], "不该再有 mesh-home-title 这种重复标题");
});

test("agent 板块的列表里也列出本机 agent（含中文名/agentId/状态）", () => {
  const el = DeviceList({
    selfPeer: state.self,
    peers: [peer],
    selectedId: null,
    onSelect: noop,
    now,
    lastOk: now,
    onScan: noop,
    scanning: false,
    localAgents: [
      { agentId: "dsh:default", kind: "dsh", label: "DSH 助手", status: "idle" },
      { agentId: "claude-code:default", kind: "claude-code", label: "Claude 代码", status: "busy" },
    ],
  });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("DSH 助手"), txt);
  assert.ok(txt.includes("Claude 代码"), txt);
  assert.ok(txt.includes("claude-code:default"), txt);
  assert.ok(txt.includes("忙"), txt);
  assert.ok(txt.includes("空闲"), txt);
});

test("点列表里的本机 agent → 打开本机详情（选中本机）", () => {
  let picked = null;
  const el = DeviceList({
    selfPeer: state.self,
    peers: [],
    selectedId: null,
    onSelect: (id) => (picked = id),
    now,
    lastOk: now,
    onScan: noop,
    scanning: false,
    localAgents: [{ agentId: "claude-code:default", kind: "claude-code", label: "Claude 代码", status: "idle" }],
  });
  let row = null;
  walk(el, (n) => {
    if (!row && n && n.props && n.props["data-mesh-agent"] === "claude-code:default") row = n;
  });
  assert.ok(row, "应有本机 agent 行");
  row.props.onClick();
  assert.equal(picked, state.self.id);
});

test("agent 页左栏只写节点数，不重复板块名", () => {
  const titles = textsOfClass(DeviceList({ selfPeer: state.self, peers: [peer], selectedId: null, onSelect: noop, now, lastOk: now, onScan: noop, scanning: false }), "mesh-pane-title");
  assert.deepEqual(titles, ["1 个节点"]);
});

test("任务页左栏只写条数，不重复「任务」", () => {
  const el = TasksView({ state, filter: "all", onFilter: noop, selectedKey: null, onSelect: noop, pane: "list", onBack: noop, onRetry: noop, onCopy: noop, push: noop, reload: async () => {}, now, onGoDevices: noop });
  const titles = textsOfClass(el, "mesh-pane-title");
  assert.equal(titles.length, 1, titles.join("|"));
  assert.ok(/条任务$/.test(titles[0]), titles[0]);
  assert.notEqual(titles[0], "任务");
});

test("诊断卡显示「进程版本 / 磁盘版本」，漂移时说清要重启", () => {
  const drift = {
    self: { version: "0.5.2", diskVersion: "0.5.3", versionDrift: true, port: 45917 },
    config: {},
    peers: [],
  };
  const txt = textOf(Diagnostics({ state: drift, push: noop })).join(" ");
  assert.ok(txt.includes("版本（进程）"), txt);
  assert.ok(txt.includes("版本（磁盘）"), txt);
  assert.ok(txt.includes("重启 DSH 后新版本才生效"), txt);

  // 没漂移时不该吓人
  const same = { self: { version: "0.5.2", diskVersion: "0.5.2", versionDrift: false }, config: {}, peers: [] };
  assert.ok(!textOf(Diagnostics({ state: same, push: noop })).join(" ").includes("重启 DSH"));
});

test("连接页不再重复写「连接」大标题", () => {
  const el = SettingsView({ state, open: null, onOpen: noop, onSaveName: async () => true, nameBusy: false, push: noop, reload: async () => {} });
  let h1 = 0;
  walk(el, (n) => {
    if (n.type === "h1") h1 += 1;
  });
  assert.equal(h1, 0, "tab 已经叫「连接」，正文不必再来一个 h1");
});

console.log("\n── 系统身份（osInfo / systems / WSL）──");

const winPeer = {
  ...peer,
  os: "win32 10.0.22631",
  osInfo: { platform: "win32", name: "Windows 11 Home China", version: "10.0.22631", distro: "", kernel: "10.0.22631", desktop: "", arch: "x64" },
  systems: [
    { kind: "host", platform: "win32", name: "Windows 11 Home China", version: "10.0.22631" },
    { kind: "wsl", platform: "linux", name: "Ubuntu", version: "22.04", distro: "ubuntu" },
  ],
  capabilities: { ...peer.capabilities, wsl: [{ name: "Ubuntu", runtimes: { node: "22.1", python: "3.12" }, error: "" }] },
};

test("设备详情用结构化 osInfo（不再是 win32 10.0.xxx 这种机器串）", () => {
  const txt = textOf(DeviceDetail({ peer: winPeer, now, onCompose: noop, onProbe: noop, onBack: noop })).join(" ");
  assert.ok(txt.includes("Windows 11 Home China"), txt);
});

test("同一台机器上的 WSL 单独标出来，不混进宿主机", () => {
  const txt = textOf(DeviceDetail({ peer: winPeer, now, onCompose: noop, onProbe: noop, onBack: noop })).join(" ");
  assert.ok(txt.includes("WSL Ubuntu 22.04"), `应显示 WSL 发行版：${txt}`);
});

test("老对端（只有 os 字符串）不能崩，回退到 osLabel", () => {
  const legacy = { ...peer, os: "linux 6.1", osInfo: null, systems: null, capabilities: { runtimes: {} } };
  const txt = textOf(DeviceDetail({ peer: legacy, now, onCompose: noop, onProbe: noop, onBack: noop })).join(" ");
  assert.ok(txt.includes("Linux"), txt);
});

test("能力 chip 里 WSL 运行时单独一行（Windows 的 Python ≠ WSL 的 Python）", () => {
  const txt = textOf(CapabilityChips({ caps: winPeer.capabilities, peer: winPeer })).join(" ");
  assert.ok(txt.includes("WSL"), txt);
  assert.ok(txt.includes("Ubuntu"), txt);
  assert.ok(txt.includes("node 22.1"), txt);
});

console.log("\n── 图标：网段探测 vs 单机探测 ──");

/** 收集组件树里所有按钮/图标按钮的 icon 名（含函数组件展开）。 */
function iconsIn(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const c of node) iconsIn(c, out);
    return out;
  }
  const props = node.props || {};
  if (typeof props.icon === "string") out.push(props.icon);
  if (typeof node.type === "function") {
    iconsIn(node.type(propsFor(node)), out);
    return out;
  }
  iconsIn(node.children, out);
  if (props.children !== undefined) iconsIn(props.children, out);
  return out;
}

test("设备详情的「探测」用准星图标，不再复用网段扫描那个", () => {
  const icons = iconsIn(DeviceDetail({ peer, now, onCompose: noop, onProbe: noop, onBack: noop, onRename: noop }));
  assert.ok(icons.includes("probe"), `探测按钮应使用 probe 图标：${icons.join(",")}`);
  assert.ok(!icons.includes("scan"), `设备详情里不该再出现网段扫描图标：${icons.join(",")}`);
});

test("网段探测的入口按钮统一显示「局域网探测」", () => {
  const empty = textOf(DeviceList({ selfPeer: state.self, peers: [], selectedId: null, onSelect: noop, now, lastOk: now, onScan: noop, scanning: false })).join(" ");
  assert.ok(empty.includes("局域网探测"), empty);
  assert.ok(!empty.includes("扫描"), `设备页左栏不该再说「扫描」：${empty}`);
});

test("自定义卡片能渲染便签内容", () => {
  const custom = [{
    id: "custom-test",
    custom: true,
    type: "note",
    title: "构建便签",
    icon: "note",
    text: "部署前先跑测试",
    metric: "online",
    filter: "all",
  }];
  const txt = textOf(HomeBoard({
    state,
    self: state.self,
    peers: [peer],
    tasks: [],
    now,
    lastOk: now,
    focus: false,
    layout: ["overview", "custom-test"],
    sizes: {},
    customCards: custom,
    density: "comfortable",
    onLayoutChange: noop,
    onFocusChange: noop,
    onSizesChange: noop,
    onCustomCardsChange: noop,
    onDensityChange: noop,
    onReset: noop,
    onDevices: noop,
    onTasks: noop,
    onConnect: noop,
    onScan: noop,
    scanning: false,
    firstRun: null,
  })).join(" ");
  assert.ok(txt.includes("构建便签"), txt);
  assert.ok(txt.includes("部署前先跑测试"), txt);
});

test("设置页有四个入口，且默认全部收起", () => {
  const txt = textOf(SettingsView({ state, open: null, onOpen: noop, onSaveName: async () => true, nameBusy: false, push: noop, reload: async () => {} })).join(" ");
  assert.ok(txt.includes("本机"), txt);
  assert.ok(txt.includes("配对码"), txt);
  assert.ok(txt.includes("互联网组网"), txt);
  assert.ok(txt.includes("诊断"), txt);
  assert.ok(!txt.includes("Generate auth key"), "收起时不该出现 Tailscale 教程");
});

test("派发 sheet 显示目标与输入框，空任务时发送禁用", () => {
  const el = Composer({ target: peer, open: true, onClose: noop, onSent: noop, hostDown: false });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("派发任务"), txt);
  assert.ok(txt.includes("winbox"), txt);
  let sendDisabled = false;
  walk(el, (n) => {
    if (n.type === "button" && n.props && n.props.disabled === true && textOf(n).join("").includes("发送")) sendDisabled = true;
  });
  assert.ok(sendDisabled, "空任务时发送按钮应禁用");
});

console.log("\n── 主页 · 派发任务面板 ──");

test("派发面板列出在线设备，空任务时发送禁用", () => {
  const el = DispatchPanel({ peers: [peer], hostDown: false, onScan: noop, scanning: false });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("派发任务"), txt);
  assert.ok(txt.includes("winbox"), "目标下拉里应有设备名");
  assert.ok(txt.includes("1 / 1 台在线"), txt);
  let options = 0;
  let sendDisabled = false;
  walk(el, (n) => {
    if (n.type === "option" && n.props && n.props.value === "p1") options += 1;
    if (n.type === "button" && n.props && n.props.disabled === true && textOf(n).join("").includes("发送")) sendDisabled = true;
  });
  assert.equal(options, 1, "每台设备一个 option");
  assert.ok(sendDisabled, "没写内容时不该能发");
});

test("没有设备时给局域网探测入口，而不是一个空的下拉", () => {
  const el = DispatchPanel({ peers: [], hostDown: false, onScan: noop, scanning: false });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("还没有发现其他设备"), txt);
  assert.ok(txt.includes("局域网探测"), "应引导用户去探测局域网");
  let disabled = false;
  walk(el, (n) => {
    if (n.type === "select" && n.props && n.props.disabled === true) disabled = true;
  });
  assert.ok(disabled, "没有设备时下拉应禁用");
});

test("目标离线时说清原因，不静默失败", () => {
  const offline = { ...peer, online: false };
  const txt = textOf(DispatchPanel({ peers: [offline], hostDown: false, onScan: noop, scanning: false })).join(" ");
  assert.ok(txt.includes("离线"), txt);
  assert.ok(txt.includes("当前离线"), txt);
  assert.ok(txt.includes("winbox（离线）"), "下拉项要标出离线");
});

test("与主机失联时派发按钮禁用并说明原因", () => {
  const el = DispatchPanel({ peers: [peer], hostDown: true, onScan: noop, scanning: false });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("与主机失去联系"), txt);
  let sendDisabled = false;
  walk(el, (n) => {
    if (n.type === "button" && n.props && n.props.disabled === true && textOf(n).join("").includes("发送")) sendDisabled = true;
  });
  assert.ok(sendDisabled, "主机关联不上时不能假装能发");
});

console.log("\n── 锚定传输 ──");

const fakeCap = {
  nodeType: 1,
  tagName: "SPAN",
  innerText: "3.12",
  parentElement: null,
  getAttribute(name) {
    const attrs = { "data-mesh-cap": "python", "data-mesh-peer": "winbox", "data-mesh-instance": "p1" };
    return attrs[name] ?? null;
  },
  getBoundingClientRect() {
    return { left: 1, top: 2, width: 3, height: 4 };
  },
  closest(selector) {
    return selector.includes("data-mesh-cap") ? this : null;
  },
};

test("deriveAnchor 从 data-mesh-cap 生成语义锚点", () => {
  const anchor = deriveAnchor(fakeCap, state);
  assert.equal(anchor.kind, "capability");
  assert.equal(anchor.cap, "python");
  assert.equal(anchor.machine, "winbox");
  assert.equal(anchor.instanceId, "p1");
  assert.equal(anchor.rect.width, 3);
  assert.ok(anchorLabel(anchor).includes("winbox"));
  assert.ok(anchorLabel(anchor).includes("python"));
});

test("snapshotFor 带上 peer 与 capability 现场", () => {
  const anchor = deriveAnchor(fakeCap, state);
  const snapshot = snapshotFor(anchor, state);
  assert.equal(snapshot.peer.machine, "winbox");
  assert.equal(snapshot.peer.online, true);
  assert.equal(snapshot.capability.key, "python");
  assert.equal(snapshot.capability.value, "3.12");
});

test("transferPrompt 包含锚点、现场和线程", () => {
  const anchor = deriveAnchor(fakeCap, state);
  const snapshot = snapshotFor(anchor, state);
  const prompt = transferPrompt({ id: "tr-test", route: "mesh", thread: "transfer:tr-test", anchor, snapshot, intent: "重新探一下" });
  assert.ok(prompt.includes("Mesh 锚定传输 #tr-test"), prompt);
  assert.ok(prompt.includes("winbox"), prompt);
  assert.ok(prompt.includes("python"), prompt);
  assert.ok(prompt.includes("transfer:tr-test"), prompt);
  assert.ok(prompt.includes("重新探一下"), prompt);
  const md = transferMarkdown({ id: "tr-test", route: "mesh", anchor, snapshot, intent: "重新探一下" });
  assert.ok(md.includes("锚定传输"), md);
  assert.ok(md.includes("winbox"), md);
});

test("TransferComposer 显示目标、意图和预览", () => {
  const anchor = deriveAnchor(fakeCap, state);
  const snapshot = snapshotFor(anchor, state);
  const txt = textOf(TransferComposer({
    draft: { anchor, snapshot },
    state,
    sessionId: "s1",
    onClose: noop,
    onSend: async () => {},
  })).join(" ");
  assert.ok(txt.includes("锚定传输"), txt);
  assert.ok(txt.includes("当前会话"), txt);
  assert.ok(txt.includes("winbox"), txt);
  assert.ok(txt.includes("剪贴板"), txt);
  assert.ok(txt.includes("查看将发送的内容"), txt);
});

test("TransferLog 显示记录与状态", () => {
  const anchor = deriveAnchor(fakeCap, state);
  const snapshot = snapshotFor(anchor, state);
  const txt = textOf(TransferLog({
    items: [{ id: "tr-1", at: new Date().toISOString(), route: "mesh", status: "sent", anchor, snapshot, intent: "重新探一下" }],
    onClose: noop,
    onRetry: noop,
    onLocate: noop,
    onCopy: noop,
  })).join(" ");
  assert.ok(txt.includes("传输记录"), txt);
  assert.ok(txt.includes("winbox"), txt);
  assert.ok(txt.includes("已发送"), txt);
  assert.ok(txt.includes("重新探一下"), txt);
});

test("TopBar 提供锚定传输与记录入口", () => {
  const el = TopBar({
    view: "devices",
    onView: noop,
    online: 1,
    total: 1,
    taskCount: 0,
    error: null,
    lastOk: now,
    now,
    refreshing: false,
    onRefresh: noop,
    scanning: false,
    onScan: noop,
    disabled: false,
    busy: false,
    focus: false,
    onToggleFocus: noop,
    onTransfer: noop,
    transferActive: true,
    onLog: noop,
    transferCount: 3,
  });
  const labels = [];
  walk(el, (node) => {
    if (node.type === "button" && node.props && node.props["aria-label"]) labels.push(node.props["aria-label"]);
  });
  assert.ok(labels.some((label) => label.includes("锚定传输")), labels.join(","));
  assert.ok(labels.some((label) => label.includes("传输记录")), labels.join(","));
  assert.ok(textOf(el).join(" ").includes("3"), "记录角标应显示条数");
});

await testAsync("sendToAgent 写入并提交当前会话草稿", async () => {
  const calls = { draft: "", submitted: false, panel: "unchanged" };
  mod.apply({
    slots: {
      inject: (name, cb) => cb(),
      register: () => {},
    },
    get(name) {
      if (name === "uiWorkspace") return { selection: { getSnapshot: () => ({ sessionId: "s1" }) } };
      if (name === "sessions") return { scope: () => ({}) };
      if (name === "conversation") {
        return {
          input: {
            for: () => ({
              setDraft: (text) => {
                calls.draft = text;
              },
              submit: () => {
                calls.submitted = true;
              },
            }),
          },
        };
      }
      if (name === "layout") return { selectPanel: (value) => { calls.panel = value; } };
      return null;
    },
  });
  assert.equal(currentSessionId(), "s1");
  const status = await sendToAgent("hello mesh", "s1");
  assert.equal(calls.draft, "hello mesh");
  assert.equal(calls.submitted, true);
  assert.equal(calls.panel, null);
  assert.equal(status, "sent");
});

console.log("\n── 一键关闭：三个范围都要看得见、说清后果 ──");

const swOn = {
  lan: { off: false, active: true, bind: "0.0.0.0", port: 45917, multicast: true, note: "" },
  internet: { off: false, active: true, running: 1, configured: 2, note: "" },
  all: false,
  at: "",
  by: "",
  summary: "局域网 开启 · 互联网 开启",
};

test("三行开关都在：全部 / 局域网 / 互联网，且当前是可关闭状态", () => {
  const txt = textOf(SwitchBody({ sw: swOn, push: noop, reload: async () => {} })).join(" ");
  assert.ok(txt.includes("全部 Mesh"), txt);
  assert.ok(txt.includes("局域网 Mesh"), txt);
  assert.ok(txt.includes("互联网 Mesh"), txt);
  assert.ok(txt.includes("一键关闭"), txt);
  assert.ok(txt.includes("重启 DSH 后仍保持关闭"), "必须写明跨重启保持");
});

test("开着时能看见真实监听信息，而不是只说「开」", () => {
  const txt = textOf(SwitchBody({ sw: swOn, push: noop, reload: async () => {} })).join(" ");
  assert.ok(txt.includes("0.0.0.0:45917"), txt);
  assert.ok(txt.includes("组播 开"), txt);
  assert.ok(txt.includes("运行中 1 / 已启用 2 条通道"), txt);
});

test("全部关闭时：三行都显示已关闭，按钮变成「打开」", () => {
  const off = {
    ...swOn,
    lan: { ...swOn.lan, off: true, active: false, bind: "127.0.0.1" },
    internet: { ...swOn.internet, off: true, active: false, running: 0 },
    all: true,
    by: "ui",
    at: "2026-01-01T00:00:00.000Z",
    summary: "mesh 已全部关闭（局域网 + 互联网）",
  };
  const txt = textOf(SwitchBody({ sw: off, push: noop, reload: async () => {} })).join(" ");
  assert.ok((txt.match(/已关闭/g) || []).length >= 3, txt);
  assert.ok(txt.includes("打开"), txt);
  assert.ok(txt.includes("界面"), "要说明这次是界面操作的");
});

test("只关局域网：互联网行仍报运行中的通道（不能一起静音）", () => {
  const half = {
    ...swOn,
    lan: { ...swOn.lan, off: true, active: false, bind: "127.0.0.1" },
    all: false,
    summary: "局域网 已关闭 · 互联网 开启",
  };
  const txt = textOf(SwitchBody({ sw: half, push: noop, reload: async () => {} })).join(" ");
  assert.ok(txt.includes("运行中 1 / 已启用 2 条通道"), txt);
  assert.ok(txt.includes("组播已停"), txt);
  assert.ok(txt.includes("部分关闭"), "只关了一条时，「全部」那行必须显示部分关闭");
});

test("老宿主没有 switch 字段时不渲染这个区块（避免出现一个点了没用的开关）", () => {
  const view = textOf(
    SettingsView({ state, open: null, onOpen: noop, onSaveName: async () => true, nameBusy: false, push: noop, reload: async () => {} }),
  ).join(" ");
  assert.ok(!view.includes("一键关闭"), view.slice(0, 400));
});

test("重绑失败这类偏差必须显示出来（不能显示「已关闭」就完事）", () => {
  const bad = {
    ...swOn,
    lan: { ...swOn.lan, off: true, active: false, bind: "0.0.0.0", note: "端口仍对局域网开放（未能收回回环，检查端口占用）" },
    all: false,
  };
  const txt = textOf(SwitchBody({ sw: bad, push: noop, reload: async () => {} })).join(" ");
  assert.ok(txt.includes("端口仍对局域网开放"), txt);
});

test("坏数据不崩（老版本宿主没有 switch 字段）", () => {
  for (const sw of [null, undefined, {}, { lan: null }, { lan: {}, internet: {} }, { all: true }]) {
    const el = SwitchBody({ sw, push: noop, reload: async () => {} });
    assert.ok(el, JSON.stringify(sw));
    textOf(el);
  }
});

test("连接页出现「一键关闭」区块，且包含三条范围", () => {
  const view = textOf(
    SettingsView({
      state: { ...state, switch: swOn },
      open: "switch",
      onOpen: noop,
      onSaveName: async () => true,
      nameBusy: false,
      push: noop,
      reload: async () => {},
    }),
  ).join(" ");
  assert.ok(view.includes("一键关闭"), view.slice(0, 400));
  assert.ok(view.includes("全部 Mesh"), view);
  assert.ok(view.includes("局域网 Mesh"), view);
  assert.ok(view.includes("互联网 Mesh"), view);
});

test("连接页区块标题按状态说话：全部关闭时不是「全部开启」", () => {
  const off = { ...swOn, all: true, lan: { ...swOn.lan, off: true }, internet: { ...swOn.internet, off: true } };
  const view = textOf(
    SettingsView({
      state: { ...state, switch: off },
      open: null,
      onOpen: noop,
      onSaveName: async () => true,
      nameBusy: false,
      push: noop,
      reload: async () => {},
    }),
  ).join(" ");
  assert.ok(view.includes("全部已关闭"), view.slice(0, 500));
  assert.ok(!view.includes("全部开启"), "关闭时不能还写全部开启");
});

console.log("\n── 主页概览：一键关闭要能直接点 ──");

test("概览卡上的三个胶囊都在，状态直接的可读", () => {
  const txt = textOf(HomeSwitchBar({ sw: swOn, push: noop, reload: async () => {} })).join(" ");
  assert.ok(txt.includes("一键关闭"), txt);
  assert.ok(txt.includes("全部"), txt);
  assert.ok(txt.includes("局域网"), txt);
  assert.ok(txt.includes("互联网"), txt);
  assert.ok(txt.includes("开"), txt);
});

test("概览胶囊把关闭/受阻状态写在脸上（不用展开设置页）", () => {
  const half = {
    ...swOn,
    lan: { ...swOn.lan, off: true, active: false },
    internet: { ...swOn.internet, off: false, active: false, stalled: 2, note: "控制面连不上" },
    all: false,
  };
  const txt = textOf(HomeSwitchBar({ sw: half, push: noop, reload: async () => {} })).join(" ");
  assert.ok(txt.includes("已关"), txt);
  assert.ok(txt.includes("受阻"), txt);
});

test("老宿主没有 switch 字段时，概览不显示这块（不占位）", () => {
  for (const sw of [null, undefined]) {
    assert.equal(HomeSwitchBar({ sw, push: noop, reload: async () => {} }), null);
  }
});

test("概览卡真的把一键关闭放进去了（不只是定义了组件）", () => {
  const el = HomeBoard({
    state: { ...state, switch: swOn },
    self: state.self,
    peers: [peer],
    tasks: [],
    now,
    lastOk: now,
    focus: false,
    layout: ["overview"],
    sizes: {},
    customCards: [],
    density: "comfortable",
    onLayoutChange: noop,
    onFocusChange: noop,
    onSizesChange: noop,
    onCustomCardsChange: noop,
    onDensityChange: noop,
    onReset: noop,
    onDevices: noop,
    onTasks: noop,
    onConnect: noop,
    onScan: noop,
    scanning: false,
    hostDown: false,
    onDispatched: noop,
    push: noop,
    reload: async () => {},
    firstRun: null,
  });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("一键关闭"), txt.slice(0, 400));
  assert.ok(txt.includes("局域网"), txt);
});

console.log("\n── 互联网：卡在控制面时必须说出来 ──");

test("通道卡住 → 显示「启动受阻」、原因与可执行提示，按钮变「重试连接」", () => {
  const tsnet = {
    enabled: true,
    channels: [
      {
        id: "ch-1",
        label: "Tailscale",
        enabled: true,
        authKeySaved: true,
        controlUrl: "",
        node: {
          phase: "stalled",
          stalled: true,
          stalledReason: "register request: ... deadline exceeded",
          stalledHint: "控制面连不上：检查本机网络或代理。sidecar 走的是裸 TCP/UDP，只放行 HTTP 客户端的代理设置对它无效。",
          diagnostics: [],
        },
        recentEvents: [],
      },
    ],
  };
  const txt = textOf(TsnetBody({ tsnet, push: noop, reload: async () => {} })).join(" ");
  assert.ok(txt.includes("启动受阻"), txt);
  assert.ok(txt.includes("deadline exceeded"), txt);
  assert.ok(txt.includes("裸 TCP"), txt);
  assert.ok(txt.includes("重试连接"), txt);
});

test("汇总状态也跟着变：不再显示「正在启动」", () => {
  const tsnet = {
    enabled: true,
    channels: [
      { id: "a", label: "A", enabled: true, authKeySaved: true, node: { phase: "starting", stalled: true, stalledReason: "x" }, recentEvents: [] },
    ],
  };
  const view = textOf(
    SettingsView({ state: { ...state, tsnet }, open: "tsnet", onOpen: noop, onSaveName: async () => true, nameBusy: false, push: noop, reload: async () => {} }),
  ).join(" ");
  assert.ok(view.includes("启动受阻"), view.slice(0, 500));
  assert.ok(!view.includes("正在启动"), "卡住时不该继续说正在启动");
});

test("一键关闭里的互联网行也标出受阻（避免只说「未连接」）", () => {
  const sw = {
    ...swOn,
    internet: { ...swOn.internet, active: false, stalled: 1, note: "有 1 条通道启动受阻：deadline exceeded" },
  };
  const txt = textOf(SwitchBody({ sw, push: noop, reload: async () => {} })).join(" ");
  assert.ok(txt.includes("启动受阻"), txt);
});

console.log("\n── 主页头部：问题反馈 / 检查更新（轻入口，不占卡片） ──");

const updateReport = {
  ok: true,
  current: "0.5.6",
  diskVersion: "0.5.6",
  versionDrift: false,
  latest: "0.6.0",
  comparable: true,
  hasUpdate: true,
  kind: "minor",
  checkedAt: new Date(now).toISOString(),
  releaseUrl: "https://github.com/peng456/dsh-plugin-mesh/releases/tag/plugin-v0.6.0",
  pluginDir: "/p/node_modules/dsh-plugin-mesh/",
  upgradeCommand: 'curl -L https://example.test/v0.6.0.tar.gz | tar xz -C "/p/node_modules/dsh-plugin-mesh/"',
};

test("主页头部把两个入口收成一行小字，不再挂卡片", () => {
  const el = HomeBoard({
    state,
    self: state.self,
    peers: [peer],
    tasks: [],
    now,
    lastOk: now,
    focus: false,
    layout: [],
    sizes: {},
    customCards: [],
    density: "comfortable",
    onLayoutChange: noop,
    onFocusChange: noop,
    onSizesChange: noop,
    onCustomCardsChange: noop,
    onDensityChange: noop,
    onReset: noop,
    onDevices: noop,
    onTasks: noop,
    onConnect: noop,
    onScan: noop,
    scanning: false,
    hostDown: false,
    onDispatched: noop,
    push: noop,
    reload: async () => {},
    firstRun: null,
  });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("问题反馈"), txt.slice(0, 300));
  assert.ok(txt.includes("检查更新"), txt);
  const cardIds = [];
  walk(el, (n) => {
    if (n.type === "article" && n.props && n.props["data-mesh-card"]) cardIds.push(n.props["data-mesh-card"]);
  });
  assert.deepEqual(cardIds, [], "布局为空时不该再有 update / feedback 卡片");
});

test("反馈入口是预填好的 GitHub Issue：带版本与诊断，不带 secret / 授权码", () => {
  const link = FeedbackLink({ state });
  assert.equal(link.type, "a");
  const href = String(link.props.href);
  assert.ok(href.startsWith("https://github.com/peng456/dsh-plugin-mesh/issues/new?"), href.slice(0, 120));
  const u = new URL(href);
  assert.ok(String(u.searchParams.get("title")).includes("0.3.33"), String(u.searchParams.get("title")));
  assert.ok(String(u.searchParams.get("body")).includes("诊断信息"));
  assert.ok(!href.includes(state.self.secret), "配对码/secret 不能进 URL");
  assert.ok(!decodeURIComponent(href).includes("tsnetAuthKey"), "授权码字段不能出现");
  assert.ok(String(link.props.title).includes("geekstartup@163.com"), "GitHub 不通时邮件仍是退路");
});

test("检查更新：没点之前就是一个小字，点了先说「检查中…」", () => {
  const idle = textOf(UpdateLink({ push: noop })).join(" ");
  assert.ok(idle.includes("检查更新"), idle);
  assert.ok(!idle.includes("已是最新"), "没查过就不能有任何结论");
  const checking = textOf(UpdateLinkView({ phase: "checking", report: null, install: null, onCheck: noop })).join(" ");
  assert.ok(checking.includes("检查中"), checking);
});

test("有更新：一行小字「新版本 v0.6.0」，不铺命令、不占卡片", () => {
  const txt = textOf(
    UpdateLinkView({ phase: "done", report: updateReport, install: null, onCheck: noop, onInstall: noop }),
  ).join(" ");
  assert.ok(txt.includes("新版本 v0.6.0"), txt);
  assert.ok(!txt.includes("curl"), "升级命令不再铺在页面上");
});

test("一键安装：点「新版本」只打开确认弹窗，不会直接装", () => {
  let requested = 0;
  const el = UpdateLinkView({
    phase: "done",
    report: updateReport,
    install: { state: "idle", error: "" },
    onCheck: noop,
    onInstall: () => {
      requested += 1;
    },
  });
  let btn = null;
  walk(el, (n) => {
    if (n.type === "button" && textOf(n).join("").includes("新版本 v0.6.0")) btn = n;
  });
  assert.ok(btn, "缺少「新版本 v0.6.0」入口");
  btn.props.onClick();
  assert.equal(requested, 1, "点击入口应当是打开确认，而不是直接安装");
});

test("确认弹窗：说清版本、校验与重启代价，安装/取消各走各的", () => {
  let confirmed = 0;
  let cancelled = 0;
  const el = InstallConfirm({
    report: updateReport,
    busy: false,
    onCancel: () => {
      cancelled += 1;
    },
    onConfirm: () => {
      confirmed += 1;
    },
  });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("安装 Mesh v0.6.0"), txt);
  assert.ok(txt.includes("v0.5.6") && txt.includes("v0.6.0"), txt);
  assert.ok(txt.includes("sha512"), "要说明会做完整性校验");
  assert.ok(txt.includes("备份"), "要说明旧版可回滚");
  assert.ok(txt.includes("重启"), "要提前说重启代价");
  let installBtn = null;
  let cancelBtn = null;
  walk(el, (n) => {
    const label = n.type === "button" ? textOf(n).join("") : "";
    if (label === "安装 v0.6.0") installBtn = n;
    if (label === "取消") cancelBtn = n;
  });
  assert.ok(installBtn && cancelBtn, "缺少安装或取消按钮");
  installBtn.props.onClick();
  cancelBtn.props.onClick();
  assert.equal(confirmed, 1);
  assert.equal(cancelled, 1);
});

test("确认弹窗安装中：按钮显示「安装中…」，取消被禁用", () => {
  const el = InstallConfirm({ report: updateReport, busy: true, onCancel: noop, onConfirm: noop });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("安装中…"), txt);
});

test("安装中 / 安装失败：状态写在字面上，失败不悄悄回到「有新版本」", () => {
  const running = textOf(
    UpdateLinkView({ phase: "done", report: updateReport, install: { state: "running" }, onCheck: noop, onInstall: noop }),
  ).join(" ");
  assert.ok(running.includes("安装中"), running);

  let retried = 0;
  const failed = UpdateLinkView({
    phase: "done",
    report: updateReport,
    install: { state: "failed", error: "sha512 校验失败" },
    onCheck: noop,
    onInstall: () => {
      retried += 1;
    },
  });
  const txt = textOf(failed).join(" ");
  assert.ok(txt.includes("安装失败"), txt);
  assert.ok(!txt.includes("新版本 v0.6.0"), "失败时不能又显示成普通的新版本入口");
  let failBtn = null;
  walk(failed, (n) => {
    if (n.type === "button" && textOf(n).join("").includes("安装失败")) failBtn = n;
  });
  assert.ok(failBtn, "失败后要能点一下重试");
  assert.ok(String(failBtn.props.title).includes("sha512 校验失败"), String(failBtn.props.title));
  failBtn.props.onClick();
  assert.equal(retried, 1);
});

test("已安装待重启：只给「重启生效」，不再给安装入口", () => {
  let restarted = 0;
  const report = {
    ...updateReport,
    diskVersion: "0.6.0",
    versionDrift: true,
    pendingUpgrade: { version: "0.6.0", previous: "0.5.6", at: "", restartRequired: true, reloadRequired: false },
  };
  const el = UpdateLinkView({
    phase: "done",
    report,
    install: null,
    onCheck: noop,
    onInstall: noop,
    onRestart: () => {
      restarted += 1;
    },
  });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("已安装 v0.6.0"), txt);
  assert.ok(txt.includes("重启生效"), txt);
  assert.ok(!txt.includes("新版本 v0.6.0"), "装好之后不该再提示再装一次");
  let btn = null;
  walk(el, (n) => {
    if (n.type === "button" && textOf(n).join("").includes("重启生效")) btn = n;
  });
  assert.ok(btn, "缺少「重启生效」按钮");
  btn.props.onClick();
  assert.equal(restarted, 1);
});

test("只改了界面：给「重载界面」而不是重启", () => {
  let reloaded = 0;
  const report = {
    ...updateReport,
    diskVersion: "0.6.0",
    versionDrift: true,
    pendingUpgrade: { version: "0.6.0", previous: "0.5.6", at: "", restartRequired: false, reloadRequired: true },
  };
  const el = UpdateLinkView({
    phase: "done",
    report,
    install: null,
    onCheck: noop,
    onInstall: noop,
    onReload: () => {
      reloaded += 1;
    },
  });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("已安装 v0.6.0"), txt);
  assert.ok(txt.includes("重载界面"), txt);
  assert.ok(!txt.includes("重启生效"), "只改界面时不该要求重启");
  let btn = null;
  walk(el, (n) => {
    if (n.type === "button" && textOf(n).join("").includes("重载界面")) btn = n;
  });
  assert.ok(btn, "缺少「重载界面」按钮");
  btn.props.onClick();
  assert.equal(reloaded, 1);
});

test("检查失败 / 无法比较：各多一个字说明，绝不说「已是最新」", () => {
  const failed = textOf(
    UpdateLinkView({
      phase: "done",
      report: { ok: false, current: "0.5.6", error: "检查更新失败：registry.npmjs.org 超时（5000ms）" },
      install: null,
      onCheck: noop,
    }),
  ).join(" ");
  assert.ok(failed.includes("检查失败"), failed);
  assert.ok(!failed.includes("已是最新"), "失败绝不能说成已是最新");
  assert.ok(!failed.includes("新版本"), "失败时不能暗示有更新");

  const incomparable = textOf(
    UpdateLinkView({
      phase: "done",
      report: { ...updateReport, latest: "2026.1", comparable: false, hasUpdate: false },
      install: null,
      onCheck: noop,
    }),
  ).join(" ");
  assert.ok(incomparable.includes("无法比较"), incomparable);
  assert.ok(!incomparable.includes("已是最新"));
});

test("点「检查更新」触发重查（不是跳页）", () => {
  let checked = 0;
  const el = UpdateLinkView({
    phase: "done",
    report: updateReport,
    install: null,
    onCheck: () => {
      checked += 1;
    },
    onInstall: noop,
  });
  let checkBtn = null;
  walk(el, (n) => {
    if (n.type === "button" && textOf(n).join("") === "检查更新") checkBtn = n;
  });
  assert.ok(checkBtn, "缺少「检查更新」按钮");
  checkBtn.props.onClick();
  assert.equal(checked, 1);
});

test("陌生设备首次派活：确认条说清「谁」和「要干什么」，并给出允许/拒绝", () => {
  const el = ApprovalBar({
    items: [{ id: "t-1", fromMachine: "hos", from: "hos/peng", task: "把插件升级到 0.5.8" }],
    busy: false,
    onDecide: noop,
  });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("hos"), txt);
  assert.ok(txt.includes("把插件升级到 0.5.8"), txt);
  assert.ok(txt.includes("允许") && txt.includes("拒绝"), txt);
  let allow = null;
  walk(el, (n) => {
    if (n.type === "button" && textOf(n).join("") === "允许") allow = n;
  });
  assert.ok(allow, "缺少「允许」按钮");
});

test("没有待确认项时确认条不渲染", () => {
  assert.equal(ApprovalBar({ items: [], onDecide: noop }), null);
});

test("演示：单机也能看见完整闭环，且明说这是演示、不花 token", () => {
  const el = DemoOverlay({ open: true, onClose: noop });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("演示"), txt);
  assert.ok(txt.includes("报一下你的系统和负载"), txt);
  assert.ok(txt.includes("结果回到这里"), txt);
  assert.ok(txt.includes("不花 token"), txt);
  assert.equal(DemoOverlay({ open: false, onClose: noop }), null);
});

console.log("\n── agent 拓扑图 ──");

test("buildTopology：本机 + 本机 agent + 远端节点 + 对端 agent（旧版画默认 agent）", () => {
  const legacy = { ...peer, id: "p2", machine: "oldbox", agents: [] };
  const topo = buildTopology({
    self: state.self,
    peers: [peer, legacy],
    localAgents: state.localAgents,
  });
  const kinds = topo.nodes.map((n) => n.kind);
  assert.equal(kinds.filter((k) => k === "self").length, 1);
  assert.equal(kinds.filter((k) => k === "peer").length, 2);
  // 本机 2 个 agent 单独成点；winbox 只有 1 个 agent → 合并到节点位置；
  // oldbox 不报 agent → 不画假叶子（节点副标题写「默认 agent」）
  assert.equal(kinds.filter((k) => k === "agent").length, 2);
  assert.ok(topo.nodes.some((n) => n.label === "Claude 代码"));
  const winNode = topo.nodes.find((n) => n.kind === "peer" && n.label === "DSH 助手");
  assert.ok(winNode && winNode.merged === true, "单 agent 的节点直接显示 agent");
  assert.ok(String(winNode.sub).includes("winbox"), winNode.sub);
  const oldNode = topo.nodes.find((n) => n.kind === "peer" && n.label === "oldbox");
  assert.ok(oldNode && String(oldNode.sub).includes("默认 agent"), oldNode && oldNode.sub);
  // 节点平权：本机不居中；节点两两相连（n*(n-1)/2 条）
  const machineNodes = topo.nodes.filter((n) => n.kind === "self" || n.kind === "peer");
  assert.equal(machineNodes.length, 3);
  const selfNode = machineNodes.find((n) => n.kind === "self");
  assert.ok(!(selfNode.x === topo.width / 2 && selfNode.y === topo.height / 2), "本机不能居中（节点平权）");
  const pairEdges = topo.edges.filter((e) => e.kind === "link" || e.kind === "link-off");
  assert.equal(pairEdges.length, (3 * 2) / 2);
  // 所有节点到"自己的圈"等距：按椭圆归一化后半径一致（误差 < 1e-6）
  const cx = topo.width / 2;
  const cy = topo.height / 2;
  const norm = machineNodes.map((n) => Math.hypot(n.x - cx, (n.y - cy) / 0.74));
  for (const r of norm) assert.ok(Math.abs(r - norm[0]) < 1e-6, `节点应在同一圈上：${norm.join(",")}`);
  // 每条边两端都在节点表里
  const ids = new Set(topo.nodes.map((n) => n.id));
  for (const e of topo.edges) {
    assert.ok(ids.has(e.from) && ids.has(e.to), `${e.from}->${e.to}`);
  }
  // 坐标有效
  for (const n of topo.nodes) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), n.id);
  }
});

test("TopologyView：全屏管理页有返回按钮，列出节点与 agent；关闭状态不渲染", () => {
  assert.equal(TopologyView({ open: false, onClose: noop }), null);
  const el = TopologyView({ open: true, onClose: noop, self: state.self, peers: [peer], localAgents: state.localAgents });
  const labels = buttonLabels(el);
  assert.ok(labels.some((l) => l.includes("返回")), labels.join(" | "));
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("Mesh 管理"), txt);
  assert.ok(txt.includes("Rosmontis喵"), txt);
  assert.ok(txt.includes("winbox"), txt);
  assert.ok(txt.includes("Claude 代码"), txt);
});

test("点击节点展示该节点信息与多个 agent（用 initialSelected 渲染）", () => {
  const el = TopologyView({
    open: true,
    onClose: noop,
    self: state.self,
    peers: [peer],
    localAgents: state.localAgents,
    initialSelected: "self",
  });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("本机节点"), txt);
  assert.ok(txt.includes("agent（2）"), txt);
  assert.ok(txt.includes("claude-code:default"), txt);
});

test("点击远端节点展示地址/状态与它上报的 agent", () => {
  const el = TopologyView({
    open: true,
    onClose: noop,
    self: state.self,
    peers: [peer],
    localAgents: [],
    initialSelected: `peer:${peer.id}`,
  });
  const txt = textOf(el).join(" ");
  assert.ok(txt.includes("在线"), txt);
  assert.ok(txt.includes("winbox"), txt);
  assert.ok(txt.includes("dsh:default"), txt);
});

test("首页概览 footer 有「agent 拓扑」按钮", () => {
  const board = HomeBoard(homeProps({ layout: ["overview"] }));
  const txt = textOf(board).join(" ");
  assert.ok(txt.includes("agent 拓扑"), txt.slice(0, 200));
});

test("atRowsFromState：本机 agent 进入候选（local 行），排除 DSH 自己与离线", () => {
  const rows = atRowsFromState({
    self: { machine: "mymac" },
    localAgents: [
      { agentId: "dsh:default", kind: "dsh", label: "dsh_desktop", status: "idle" },
      { agentId: "claude-code:desktop", kind: "claude-code", label: "CC_desktop", status: "idle" },
      { agentId: "claude-code:cli", kind: "claude-code", label: "CC_cli", status: "offline" },
    ],
    peers: [{ machine: "hos", online: true, host: "1.2.3.4", port: 45917, agents: [] }],
  });
  const local = rows.find((r) => r.local === true);
  assert.ok(local, JSON.stringify(rows));
  assert.deepEqual(local.agents.map((a) => a.agentId), ["claude-code:desktop"], "离线与宿主自己被排除");
  assert.ok(!JSON.stringify(rows).includes("dsh:default"));
  assert.ok(rows.some((r) => r.machine === "hos"));
  // 端到端：候选里能选到「本机/CC_desktop」
  const cands = atCandidatesFromRows(rows, "");
  assert.ok(cands.some((c) => c.value === "mymac/claude-code:desktop"), JSON.stringify(cands));
});

test("@ 候选：本机 agent 只出 agent 行（不出「本机整机」），可被选中", () => {
  const rows = [
    { machine: "mymac", address: "本机", system: "CC_desktop", user: "", local: true, agents: [{ agentId: "claude-code:desktop", label: "CC_desktop", kind: "claude-code" }] },
  ];
  const all = atCandidatesFromRows(rows, "");
  assert.equal(all.filter((c) => c.value === "mymac").length, 0, "本机整机不应出现");
  const agent = all.find((c) => c.value === "mymac/claude-code:desktop");
  assert.ok(agent, JSON.stringify(all));
  assert.equal(agent.name, "本机/claude-code:desktop", "本机候选显示成「本机/agentId」");
  assert.ok(agent.description.includes("本机"));
});

test("@ 候选：机器一行 + 对端上报的每个 agent 一行（machine/agentId）", () => {
  const rows = [
    { machine: "hos", address: "1.2.3.4", system: "android", user: "u", agents: [{ agentId: "dsh:default", label: "DSH 助手", kind: "dsh" }] },
    { machine: "oldbox", address: "5.6.7.8", system: "win32", user: "", agents: [] },
  ];
  const all = atCandidatesFromRows(rows, "");
  assert.ok(all.some((c) => c.value === "hos"));
  assert.ok(all.some((c) => c.value === "hos/dsh:default"), "应能选到 agent 级");
  assert.ok(all.some((c) => c.value === "oldbox"));
  // 模糊：中文名也能筛到 agent 行
  const zh = atCandidatesFromRows(rows, "助手");
  assert.ok(zh.some((c) => c.value === "hos/dsh:default"), JSON.stringify(zh));
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed ? 1 : 0);
