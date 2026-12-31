/**
 * dsh-plugin-mesh —— 主机侧（Host half）
 *
 * 做四件事：
 *   1. 用 UDP 组播自动发现局域网内的其他 DSH 实例
 *   2. 起一个对端 HTTP 服务，接受其他 DSH 派来的任务
 *   3. 注册 agent 工具（mesh_peers / mesh_run / mesh_tasks），让 agent 能"下命令"
 *   4. 在本地 web server 上开 /mesh/api/*，给 UI 页面用
 *
 * 收到对端任务时怎么唤醒本机 agent（双路，见 IM协作架构设计.md）：
 *   · 会话键命中且该会话仍活跃 → followup() 注入原会话（originSession 只是回信地址，不复用）
 *   · 否则                                 → 自己建会话并 followup（自包含实现）
 *
 * 安全模型：发现是公开的（同一网段谁都能看见谁），但所有控制操作都要过共享配对码。
 *           首次运行自动生成配对码，用户在 UI 上复制到另一台机器即可。
 */
import { createServer } from "node:http";
import { connect as netConnect } from "node:net";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { join, dirname, basename, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  homedir,
  hostname,
  userInfo,
  platform,
  arch,
  loadavg,
  cpus,
  freemem,
  totalmem,
  release as osRelease,
  uptime,
} from "node:os";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
/**
 * A compile-time brand: the value it returns is the value it was given.
 *
 * It used to be imported from `@deepseek-ai/dsh-brand`, which is the right place
 * for the *type*. At runtime it is an identity function, and not every dsh line
 * ships it to every target — the browser build pins an older release whose
 * module is empty — so importing it turns a type-level nicety into a hard
 * dependency on a version this plugin does not otherwise care about.
 * @param {string} value - the string.
 * @returns the same string.
 */
const brandString = (value) => value;
import { MeshDiscovery, preferredAddress, lanIPv4Addresses, macForAddress, orderedEndpoints } from "./discovery.js";
import { discoverWebPeers, tunnelUrl } from "./web-peers.js";
import { candidateAddresses, scanForPeers } from "./scan.js";
import { machineFingerprint, rawMachineId, deriveNodeId } from "./identity.js";
import {
  profileDirFromModuleUrl,
  isProfileDir,
  chooseMeshRoot,
  receiveWorkspaceDir,
  legacyMeshDir,
  copyLegacyFiles,
} from "./layout.js";
import {
  startCapabilities,
  currentCapabilities,
  summarizeCapabilities,
  describePeerCapabilities,
  augmentedPath,
  CAPABILITY_REFRESH_MS,
  CAPABILITY_STALE_MS,
} from "./capabilities.js";
import { conversationKey, replyTarget } from "./conversation.js";
import { buildDiagnostics, entryInfo, readPackageVersion } from "./diagnostics.js";
import { buildUpdateReport, compareVersions, fetchLatestVersion, pluginDirFromUrl } from "./update.js";
import {
  clearUpgradeMarker,
  installUpdate,
  readUpgradeMarker,
  requestHostReload,
  requestHostRestart,
  trustedControlRequest,
} from "./upgrade.js";
import { buildPrompt } from "./prompt.js";
import { matchLeadingMentions, buildAtPrompt } from "./at-mention.js";
import { replyHintFor } from "./reply-hint.js";
import { resolvePairing } from "./pairing.js";
import { classifyRoute, AUTH_PUBLIC, AUTH_TOKEN, AUTH_OPEN } from "./route-policy.js";
import { UI_HTML, uiHtml, buildUiData, isLoopbackAddress } from "./ui-page.js";
import { serializeRoutes, restoreRoutes } from "./node/route-store.js";

/**
 * 读 CC 侧 MCP daemon 写的状态（mcp-daemon-*.json，一身份一份）。
 * 读不到就是没 daemon 在跑 —— 状态页显示空表，不当错误。
 */
async function readDaemonStatuses() {
  const dir = (() => {
    try {
      return meshRoot();
    } catch {
      return "";
    }
  })();
  if (!dir) return [];
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => /^mcp-daemon-.*\.json$/.test(f));
  } catch {
    return [];
  }
  const rows = [];
  for (const f of files) {
    try {
      const d = readJsonFile(join(dir, f)).data;
      if (d && typeof d === "object") rows.push(d);
    } catch {
      /* 单个文件坏了跳过 */
    }
  }
  // 顺带探一下 socket：状态文件可能残留（daemon 崩了没删），"可连"才是真活着。
  return await Promise.all(
    rows.map(
      (d) =>
        new Promise((resolve) => {
          const sock = String(d?.socket ?? "");
          if (!sock) return resolve({ ...d, reachable: false });
          let done = false;
          const finish = (ok) => {
            if (done) return;
            done = true;
            resolve({ ...d, reachable: ok });
          };
          try {
            const c = netConnect(sock);
            c.setTimeout(300);
            c.once("connect", () => {
              c.destroy();
              finish(true);
            });
            c.once("timeout", () => {
              c.destroy();
              finish(false);
            });
            c.once("error", () => finish(false));
          } catch {
            finish(false);
          }
        }),
    ),
  );
}
import { nodeRole } from "./node/election.js";
import { registerAgentRuntime, currentAgents, seedAgents, seedAgentRuntime, pruneOffline, applyAgentAliases, normalizeAgentAlias, findAliasConflict } from "./node/registry.js";
import { resolveInboundAgent, peerAgentSupportNote, isLocalPeer, resolveLocalAgent, localReplyRoute } from "./node/route-agent.js";
import { buildSender, detectDshSurface, detectHost, sanitizeSender } from "./node/sender.js";
import { udsPath } from "./node/uds.js";
import { writeNodeManifest } from "./node/manifest.js";
import { createRemoteNode } from "./node/remote-node.mjs";
import { startAppPresence } from "./node/app-presence.mjs";
import * as __fs from "node:fs";
(globalThis.__meshFs ??= __fs);
import { createRemoteDiscovery } from "./node/remote-discovery.mjs";
import { startBridgeSupervisor } from "./node/bridge-supervisor.mjs";
import { stopDaemon } from "./node/ensure-daemon.mjs";
import { repairMeshSessionCwds } from "./node/repair-session-cwd.mjs";
import { outboundForPeer, withDefaultAgent } from "./compat.js";
import {
  approvePeer,
  isReplyToOutbound,
  needsApproval,
  needsApprovalFor,
  resolveApprovalPolicy,
  sanitizeApprovalPolicy,
  replySessionIds,
  normalizeApproved,
  peerOfTask,
  replyClaim,
  revokePeer,
} from "./approval.js";
import {
  applyMeshSwitch,
  describeMeshSwitch,
  normalizeSwitchScope,
  resolveMeshSwitch,
  MESH_SWITCH_LABEL,
} from "./switch.js";
import {
  loadTaskHistory,
  saveTaskHistory,
  loadPeerSnapshot,
  savePeerSnapshot,
} from "./persist.js";
import { preserveCorrupt, readJsonFile, writeJsonFile } from "./state.js";
import { normalizePeerList, parsePeerAddress } from "./peer-address.js";
import { TsnetNode, channelKey, channelSignature } from "./tsnet/manager.js";
import { resolveTailnetChannels } from "./tsnet/channels.js";
import { tailnetFetch, tailnetOrigin, isTailnetAddress } from "./tsnet/bridge.js";
import { createWebProxy } from "./web-proxy.js";
import { planWebTarget, needsReachabilityProbe, isLoopbackHost } from "./web-target.js";
import { probeApiFence } from "./web-fence.js";
import { planSshTarget, sshDirectCandidates } from "./ssh-target.js";
import { createSecretReader } from "./desktop-auth.js";
import {
  PEER_WEB_PREFIX,
  PEER_WEB_TICKET_HEADER,
  createPeerWebForwarder,
  createPeerWebTicket,
  verifyPeerWebTicket,
} from "./peer-web.js";
import { acceptUpgrade } from "./ws-mini.js";
import {
  createDesktopWebForwarder,
  createDesktopWebUpgrade,
  DESKTOP_WEB_PREFIX,
  DESKTOP_WEB_STREAM_PATH,
} from "./desktop-web.js";

export const name = "dsh-plugin-mesh";
export const inject = ["tools", "webServer"];

const VERSION = "0.5.118";
// 诊断用：进程启动时间 + 入口真实路径。磁盘上的版本**不在这里缓存** ——
// 升级之后进程还跑旧代码，版本号必须现读磁盘才能立刻反映出来（真踩过：
// 磁盘升到 0.5.1，进程还在 0.5.0，界面显示 0.5.0）。
const PROCESS_STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);
const ENTRY_INFO = entryInfo(import.meta.url);
/** 本插件的安装目录：一键升级要在这里替换文件，手工命令也用它填路径。 */
const PLUGIN_DIR = pluginDirFromUrl(import.meta.url);
/** 一次性取文件用的 nonce：进程每次启动都换，写进日志给运维/agent 取。 */
const FILE_TRANSFER_NONCE = randomBytes(9).toString("base64url");
const RULE_ID = "mesh-inbound";
const RULE_KIND = "mesh";
const MAX_BODY = 256 * 1024;
const MAX_HISTORY = 200;
/** 默认固定端口：内网里"扫这个端口 + ping 一下"就能建立连接，无需任何配置。 */
export const MESH_DEFAULT_PORT = 45917;

/**
 * 「陌生设备首次派活要本机点一次允许」这道闸，默认**开**（`requireApproval`）。
 *
 * 默认开：同一网段里任何连得上 45917 的机器都能让本机开 agent 会话跑东西，
 * 对"自己家三台电脑"是方便，对"公司网络 / 合租 / 咖啡厅"就是敞着门。所以
 * 陌生设备第一次派活先停在 needs-approval（HTTP 202），本机点过一次「允许」
 * 之后这台机器才不再问。想回到"零确认"就设 `requireApproval: false`。
 * 配对码（requirePairing）比它更强：开了配对码就不再重复问。
 */
/** 对端 DSH Web 的部署默认端口（回环代理拿不到对端自报地址时按它拼）。 */
const WEB_PANEL_DEFAULT_PORT = 3080;
/**
 * 探测「对端自报的 GUI 地址从本机能不能到」的超时。
 *
 * 只有**跨网段**地址才会走这项探测（同网段失败会立刻报错，不必等）；
 * 1.5 秒是上限而不是目标：局域网/Tailscale 直连都在几十毫秒内出结果。
 */
const WEB_DIRECT_PROBE_MS = 1500;
/**
 * 探测「对端开了 desktopWebPort 转发」的超时。
 *
 * 这一步以前是**串行** 2s×N：一台同时上报局域网 + 两条 tailnet 的对端，
 * 前三条不通的地址就是 6 秒白等（2026-11-28 实测 POST /mesh/api/web-panel
 * 6117ms，用户看到的就是"点了没反应"）。现在并行探测，900ms 兜住慢端点；
 * 局域网内这个 __probe 是毫秒级的。
 */
const WEB_PANEL_PROBE_MS = 900;
/** SSH 直连候选的探测超时：局域网内几毫秒就有结果，1.2 秒只用于兜住黑洞地址。 */
const SSH_PROBE_MS = 1200;

/**
 * 面板回环代理的**固定**端口（按机器名派生）。
 *
 * 为什么值得固定：浏览器缓存按 **origin** 存，端口一变就是新 origin —— 对端那个
 * 单个 13.8MB 的插件 bundle（上游明确给了 immutable + 一年）每次重开面板都要重下
 * 一遍、重解析一遍。端口稳定之后第二次基本全命中磁盘缓存。
 * 端口若被别人占用，web-proxy 会退回随机端口，不会因此开不起来。
 */
function panelPortFor(machine) {
  let hash = 0;
  const text = String(machine || "");
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return 41000 + (hash % 1000);
}

/**
 * 互联网自组网（tailnet）通道：通道 id → 节点句柄。
 *
 * 宿主机路由不到 100.x.y.z，所有指向 tailnet 对端的请求都要经对应 sidecar
 * 中转，所以这里用模块级引用，让 peerFetch / scanTailnet 能拿到当前实例。
 * 一台机器可以同时有多条通道（多个 tailnet），每个通道一个 sidecar。
 */
const tailnetNodes = new Map();

/**
 * 当前实例的发现注册表。
 * peerFetch 用它回报每条端点的成败（成功刷新、失败进冷却），所以发送路径会
 * 反过来驱动发现层的健康状态 —— 这也是"主动健康探测"的一半：不用额外心跳，
 * 真正发过请求就是最好的探针。
 */
let activeDiscovery = null;
/** 节点 manifest 的定期刷新句柄（重绑时清旧换新，避免泄漏定时器）。 */
let manifestRefreshTimer = null;
/** 节点侧的本地 UDS 运行时（客户端注册/派活/回执走这里）。 */
let nodeRuntime = null;
/** 本机互发的任务路由：taskId → 发起 agent 的 stableId（回执据此送回）。 */
const localRoutes = new Map();
/**
 * 宿主日志落一份到 mesh 目录：cordis 的 log/warn 只进应用日志，用户和我们
 * 都拿不到。resume 失败、路由丢失这类"回执为什么没回来"的原因必须可查。
 */
function hostLogLine(level, msg) {
  try {
    const dir = meshRoot();
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "host.log"), `${new Date().toISOString()} ${level} ${String(msg)}\n`);
  } catch {
    /* 记不下来不能影响主流程 */
  }
}
/** 回执路由落盘（节点重启后仍能把回执送回发起会话）。路径在节点启动时确定。 */
let localRoutesFile = "";
/** 桥接模式开关：非空 = 不自建节点，当 daemon-node 的客户端（见 docs/DAEMON-NODE.md）。 */
let bridgeSocket = "";
/** daemon 的 HTTP 前缀（工具/路由转发用；不写成完整路由字面量，避免被当成插件自身路由）。 */
const DAEMON_HTTP = "/mesh/v1";
import("node:fs").then((fs) => {}).catch(() => {});
/** 临时：把桥接启动的每一步落到 /tmp/bridge-debug.log（排查用，稳定后删）。 */
function dbgStep(step, extra = "") {
  try {
    const { appendFileSync } = globalThis.__meshFs ?? {};
    if (appendFileSync) appendFileSync("/tmp/bridge-debug.log", new Date().toISOString() + " " + step + (extra ? " " + extra : "") + "\n");
  } catch { /* 调试失败不影响 */ }
}
/** 桥接模式下共享底座目录（如 ~/.mesh）；非桥接模式回落到 profile 的 meshRoot()。 */
function sharedMeshRoot() {
  return bridgeSocket ? dirname(bridgeSocket) : meshRoot();
}
function bridgeMeshHome() {
  if (!bridgeSocket) return "";
  const dir = dirname(bridgeSocket);
  return resolve(dir) !== resolve(meshRoot()) ? dir : "";
}
/** 桥接进度标记：写到共享底座与本 profile 的 mesh/bridge-state.json（模块级——startPeerServer 里也要用）。 */
function bridgeMark(step, extra = {}) {
  if (!bridgeSocket) return;
  const payload = {
    step,
    at: new Date().toISOString(),
    pid: process.pid,
    socket: bridgeSocket,
    ...extra,
  };
  const primary = sharedMeshRoot();
  const roots = resolve(primary) !== resolve(meshRoot()) ? [primary, meshRoot()] : [primary];
  for (const dir of roots) {
    try {
      writeJsonFile(join(dir, "bridge-state.json"), payload);
    } catch {
      /* 标记失败不影响主流程 */
    }
  }
}
function persistLocalRoutes() {
  if (!localRoutesFile) return;
  try {
    writeJsonFile(localRoutesFile, serializeRoutes(localRoutes));
  } catch {
    /* 落盘失败只影响重启恢复，不影响本次回执 */
  }
}
function setLocalRoute(taskId, route) {
  localRoutes.set(String(taskId), String(route ?? ""));
  persistLocalRoutes();
}
function dropLocalRoute(taskId) {
  localRoutes.delete(String(taskId));
  persistLocalRoutes();
}

/** 节点 manifest 刷新间隔：远小于 manifest.js 的 staleMs(30s)，留出判死余量。 */
const MANIFEST_REFRESH_MS = 15_000;

/**
 * 传输开关（一键关闭）：`true` = 这条路径可用。
 *
 * 由 applyUnsafe 按 state.json 里的 `shutdown` 维护，发送路径（peerFetch）、
 * 扫描（runScan / scanTailnet）、保活（pingKnownPeers）都读它 —— 关掉一条
 * 路径之后，不能再"从别的地方偷偷用它"：那正是这类开关最典型的 bug
 * （界面显示已关闭，实际还在发包）。
 *
 * 放模块级的原因和 activeDiscovery 一样：peerFetch / runScan / pingKnownPeers
 * 都是模块级函数，而开关状态属于本次挂载的实例。
 */
export const transportGate = { lan: true, internet: true };

/**
 * 会话键 → 正在为它建会话期间堆积的消息。
 *
 * 为什么需要：`followup` 注入是**同步**的（所以同一会话内的到达顺序天然保住），
 * 但**建会话是异步的** —— 两条同会话键的消息几乎同时到达时，第二条查 threadState
 * 仍然查不到（第一条的 wakeAgent 还没落库），于是也去建会话，**同一场对话被建出
 * 两个 session**：上下文分裂，threads.json 只记住最后一个。
 *
 * 这里做"占位锁 + 排队"：第一条建会话期间把这个键占住，后来的消息排队等它，
 * 会话建好后按到达顺序排空 —— 顺序与"只建一个"同时得到保证。
 */
const pendingByConv = new Map();

/**
 * 宿主替用户派发过的 thread → 时间戳。
 *
 * 用途：会话里的 agent 看到「我派发了一个任务」，很可能自己再调一次 mesh_run，
 * 对端就会收到两份。这里记一笔，mesh_run 命中同一 thread 且调用方正是被绑定的
 * 那个会话时直接拒绝。
 *
 * 放模块级而不是 applyUnsafe 内部：`/mesh/api/send` 与 `mesh_run` 分属两个
 * 注册函数，只有模块级才同时可见（踩过：声明在里面 → "hostDispatched is not defined"）。
 */
const hostDispatched = new Map();

/**
 * 单个会话的排队上限。超过就**背压**：明确回一个"忙"，而不是无脑排队。
 *
 * 为什么需要：无脑排队会让对方以为"已受理"，实际上消息可能永远等不到会话
 * （会话建失败时队列已经排了）；而且队列无上限时对方的失控循环会在这里堆内存。
 */
const MAX_PENDING_PER_CONV = 8;

export const Config = z.object({
  enabled: z.boolean().default(true),
  /** 本机在对端列表里显示的名字；留空用主机名 */
  machineName: z.string().default(""),
  /**
   * 对端 HTTP 端口。默认固定，这样可以直接扫端口发现彼此。
   * 同机跑多个实例时会被占用，此时自动退回随机端口（仍能用组播互相发现）。
   */
  port: z.natural().default(MESH_DEFAULT_PORT),
  /**
   * 本机另一个 DSH 引擎（通常是桌面 App）的 Web 端口：0 = 关闭这条前缀代理。
   * 开了之后 `<本机>:<port>/mesh/web/...` 会转发到 127.0.0.1:<desktopWebPort>，
   * 并自带签名 cookie —— 供手机在应用内查看"有历史会话的那个引擎"。
   */
  desktopWebPort: z.natural().max(65535).default(0),
  announceIntervalMs: z.natural().default(5000),
  /** 超过这么久没心跳、也没 ping 通，算离线 */
  peerTtlMs: z.natural().default(20000),
  requestTimeoutMs: z.natural().default(20000),

  /**
   * 桥接模式：填 daemon-node 的 UDS 路径（例如
   * `~/.dsh/profiles/desktop/mesh/node-<id>-daemon.sock`）时，本插件**不再自建节点**，
   * 而是作为它的客户端：dsh:default 注册过去、任务经桥唤醒会话、回执经 daemon 路由。
   * 留空 = 现行为（自建节点）。用于 Phase 4 切换前的灰度验证。
   */
  bridgeSocket: z.string().default(""),
  /**
   * 回执认领窗口（毫秒）。对端带了 `replyTo` 时按 id 精确认领、不受此限；
   * 只有**没有声明**的老对端才靠"同机器同 thread 上最近的派发"认领，超过这个
   * 窗口的派发不再被认领 —— 否则一条没等到回执的派发会永远吃掉同 thread 的新任务。
   */
  replyWindowMs: z.natural().default(30 * 60_000),

  // ── 发现方式（两者互补，默认都开）──
  /** 用 UDP 组播做被动发现：零配置、即时 */
  useMulticast: z.boolean().default(true),
  /** 启动时主动扫一遍本网段的固定端口：组播被路由器/防火墙挡掉时靠它兜底 */
  scanOnStart: z.boolean().default(true),
  /** 周期性重扫（毫秒），0 = 关闭。默认 60s：一次扫描约 1~2 秒，代价很低 */
  scanIntervalMs: z.natural().default(60000),
  /** 额外要扫的网段，如 ["192.168.1.0/24"]；留空则扫本机所在 /24 */
  scanRanges: z.array(String).default([]),
  /** 除了本机端口，额外还要扫的端口（同机多实例、或对端端口被占用时会用到） */
  scanPorts: z.array(z.natural()).default([]),
  scanConcurrency: z.natural().default(64),
  scanTimeoutMs: z.natural().default(800),
  /** 定期 ping 已知对端（毫秒），0 = 关闭。这条让发现不依赖组播也能保活 */
  pingIntervalMs: z.natural().default(10000),

  // ── 页面（浏览器）模式 ──────────────────────────────────────────────
  /**
   * 汇合点地址：页面从它加载，也从它拿名单、走它的同源隧道连桌面。
   * 留空则用页面自己的 origin —— 页面永远是从某个 webdsh 上加载的。
   */
  webHub: z.string().default(""),
  /** 页面里是否扫本网段（汇合点所在 /24）。手填永远生效，这个只是兜底 */
  webScan: z.boolean().default(true),
  /** 页面里手填的对端地址，如 ["192.168.1.9:45917"] */
  manualPeers: z.array(String).default([]),
  /** 页面里重新发现一轮的间隔（毫秒），0 = 只在启动时 */
  webDiscoverIntervalMs: z.natural().default(120000),
  /**
   * tailnet 通道的探测间隔（毫秒）。局域网走 pingIntervalMs。
   *
   * 为什么单独一个更慢的节奏：局域网免费且不占用户态网络栈，可以勤快；tailnet
   * 要走 sidecar 的隧道（跨网时还会经 DERP 中继），没必要跟局域网一样频繁。
   * 但**必须探**——没验证过的备份通道不算备份，等真需要时才发现不通就晚了。
   */
  tsnetProbeIntervalMs: z.natural().default(60000),

  // ── 访问控制 ──
  /**
   * 是否要求两端配对码一致。默认 false —— 内网里发现即可连，零配置。
   * 如果你在不完全可信的网络里（合租、公司、有访客设备），把它设为 true。
   */
  requirePairing: z.boolean().default(false),
  /**
   * 陌生设备的任务要不要用户手动允许。**默认 false（默认允许）**。
   * 细粒度开关在 Mesh 面板的设备列表里：agent 整体级 / 单个设备级；
   * 这里 true 会把节点级钉成 ask（部署方可强制）。
   */
  requireApproval: z.boolean().default(false),

  /** 对端任务在本机新建会话时用的 agent preset */
  agentPreset: z.string().default("standard"),
  /** 对端任务在本机新建会话时的权限；默认不给 danger-full-access */
  permissionPreset: z.string().default("workspace-write"),
  /** 对端任务新建会话的工作目录；留空用用户主目录 */
  workspaceRoot: z.string().default(""),

  // ── 聊天窗口 @ 派发 ──
  /**
   * 聊天窗口里 `@` 一台在线机器后，发送时把这段正文直接派发过去（默认开）。
   *
   * 关掉后 `@` 只当普通文本：想自己决定派不派、或者让本机 agent 用 mesh_run
   * 时用它。识别规则只有一条 —— **消息开头**的 @机器名（见 lib/at-mention.js）。
   */
  atDispatch: z.boolean().default(true),

  // ── 互联网自组网（Tailscale / tsnet）──
  //
  // 开启后插件会自动下载一个用户态 Tailscale 节点（sidecar）并加入 tailnet，
  // 让发现与派发跨互联网可用，与局域网路径同等级。
  // 终端用户不需要装 Go，也不需要装 Tailscale 客户端：二进制随插件自动下载。
  // 一台机器可以同时加入**多个 tailnet**：每个通道一个 sidecar、一个 tailnet
  // 地址。设备身份仍然只有一个（instanceId 不变），通道只是多条可达路径。
  // 下面三个 tsnetAuthKey / tsnetControlUrl / tsnetHostname 是**旧版单通道**
  // 字段，保留以兼容已部署的配置与界面；有多通道需求时用 tsnetChannels。
  /** 是否启用互联网自组网（旧版单通道开关；仅在 tsnetChannels 为空时生效） */
  tsnetEnabled: z.boolean().default(false),
  /** Tailscale 授权码（tskey-auth-...）；旧版单通道字段，也可以只在界面上填 */
  tsnetAuthKey: z.string().default(""),
  /** 控制服务器地址；旧版单通道字段。留空用官方 Tailscale，Headscale 用户填自己的 */
  tsnetControlUrl: z.string().default(""),
  /** tailnet 节点名（合法 DNS label）；旧版单通道字段。留空用机器名 */
  tsnetHostname: z.string().default(""),
  /**
   * 多 tailnet 通道。每项：
   *   { id, label, authKey, controlUrl, hostname, enabled }
   *
   * `id` 是稳定标识（进 sidecar 状态目录，决定 tailnet 里的设备身份），
   * 配置文件里手写时**务必显式给**；留空会按 label + controlUrl 推导，
   * 改显示名就会变成新设备。界面添加的通道由宿主生成 `ch-xxxxxxxx`。
   *
   * 这里配了通道后优先于 state.json（配置钉死），也优先于上面三个旧字段。
   */
  tsnetChannels: z
    .array(
      z.object({
        id: z.string().default(""),
        label: z.string().default(""),
        authKey: z.string().default(""),
        controlUrl: z.string().default(""),
        hostname: z.string().default(""),
        enabled: z.boolean().default(true),
      }),
    )
    .default([]),
  /** 自定义下载源前缀，可含 {url} 占位符；留空用内置镜像列表 */
  tsnetDownloadSources: z.array(String).default([]),
  /**
   * tailnet 对端任务在本机使用的权限 preset；**留空 = 与局域网完全一致**。
   *
   * 单独留一个开关，是因为两者的信任边界不同：进局域网要物理接入，
   * 进 tailnet 只要拿到授权码；而一旦进网，对方就能对你所有机器下 mesh_run。
   * 想收紧就填 "workspace-write" 之类。
   */
  tsnetPermissionPreset: z.string().default(""),

  // ── 循环熔断（2026-09-17 加）──
  //
  // 背景：入站任务会自动新建会话并立刻开跑，而插件原本没有任何回合数上限、
  // 没有派发冷却。两个 agent 互相回执时（如 diet-reconcile 线程）会形成
  // 自持的 ping-pong：实测 2.5 小时内自动开了 54 个会话、约 800 万 token。
  // 下面这些开关就是刹车，任何一条触发都只入箱、不再唤醒 agent。
  //
  // maxWakesPerThread 是**滑动窗口**限速，不是终身配额：只统计最近
  // threadWindowMs 内的唤醒。这样正常的跨机长线程（几轮/小时）永不触发，
  // 而失控循环（那次约 22 轮/小时）会被拦。早先版本是累计计数、进程内
  // 不重置，会把复用的 thread 名字永久毒死，已改掉。
  /** 每个 thread 在窗口内最多自动唤醒多少次；超过后只入箱。0 = 不限制 */
  maxWakesPerThread: z.natural().default(30),
  /** 上面那个计数的滑动窗口长度（毫秒）。默认 1 小时 */
  threadWindowMs: z.natural().default(3600000),
  /**
   * 两次自动唤醒之间的最小间隔（毫秒），管突发；0 = 不限制。
   *
   * 默认 5s：冷却只在**需要新建会话**时生效（注入已有会话不受它约束）。
   * 原来 20s 对对话语义太激进 —— 人连发两条后续，第二条就被静默吞掉了。
   * 突发建会话已由排队锁接管，冷却现在只是一层安全网，不需要那么长。
   */
  threadCooldownMs: z.natural().default(5000),
  /**
   * 单条任务正文短于这个长度就只入箱不唤醒（挡掉 ping/ack 这类寒暄）。
   *
   * 默认从 24 降到 8：中文的信息密度远高于英文，24 字对中文太苛刻 ——
   * 「查看你的硬件配置，已经网络环境」只有 15 字，是一条真实任务，却被静默
   * 吞成 noted-only（真机反馈）。真正该挡的寒暄由 NOTICE_ONLY 正则负责，
   * 长度闸门只留一个很小的地板值。
   */
  minTaskChars: z.natural().default(8),
});

// ───────────────────────── 本地状态（配对码） ─────────────────────────

/** 旧版共享目录：<DSH_HOME>/mesh。只用于迁移，不再写新状态。 */
function legacyRoot() {
  return legacyMeshDir({ dshHome: process.env.DSH_HOME, homeDir: homedir() });
}

function migrateLegacyState(root) {
  copyLegacyFiles(root, legacyRoot());
}

let cachedMeshRoot = "";

/** mesh 根目录：<profile>/mesh。 */
function meshRoot() {
  if (cachedMeshRoot) return cachedMeshRoot;
  const profileDir = currentProfileDir();
  let root = chooseMeshRoot({
    profileDir,
    dshHome: process.env.DSH_HOME,
    homeDir: homedir(),
  });
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch {
    root = chooseMeshRoot({ dshHome: process.env.DSH_HOME, homeDir: homedir() });
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
    } catch {
      /* 交给后续读写报错 */
    }
  }
  cachedMeshRoot = root;
  migrateLegacyState(root);
  return root;
}

/**
 * 机器级 mesh 目录（**跨 profile**）：<DSH_HOME>/mesh —— 即 ~/.dsh/mesh。
 *
 * 一机一节点：节点清单（node.json）必须放这里，同机其它 profile 的客户端才
 * 找得到同一个节点。profile 级的 meshRoot() 仍用于各 profile 自己的状态。
 */
let cachedMachineMeshRoot = "";
function machineMeshRoot() {
  if (cachedMachineMeshRoot) return cachedMachineMeshRoot;
  const root = chooseMeshRoot({ dshHome: process.env.DSH_HOME, homeDir: homedir() });
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch {
    /* 交给后续读写报错 */
  }
  cachedMachineMeshRoot = root;
  return root;
}

function stateDir() {
  return meshRoot();
}

function statePath() {
  return join(stateDir(), "state.json");
}

function threadsPath() {
  return join(stateDir(), "threads.json");
}

/**
 * 本插件所在的 profile 名与根目录。
 *
 * 开发目录（不是 DSH profile）会被 isProfileDir 拒绝，退回到 DSH_PROFILE /
 * DSH_HOME 推导，避免把 mesh/ 建到仓库根目录。
 */
function currentProfileDir() {
  const fromPath = profileDirFromModuleUrl(import.meta.url);
  if (fromPath && isProfileDir(fromPath)) return fromPath;
  const profile = String(process.env.DSH_PROFILE ?? "").trim();
  if (!profile) return "";
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  const fromEnv = join(home, "profiles", profile);
  return isProfileDir(fromEnv) ? fromEnv : "";
}

function currentProfileName() {
  const dir = currentProfileDir();
  if (dir) return basename(dir) || "default";
  return String(process.env.DSH_PROFILE ?? "").trim() || "default";
}

/**
 * 稳定的实例标识。
 *
 * 为什么必须持久化：instanceId 是"同名机器里区分是哪一台"的依据。原来每次
 * 插件加载都随机生成，于是**对端每重启一次就换一个新身份**，旧记录要等
 * keepMs（默认 5 分钟）才过期 —— 这 5 分钟里同一个名字出现两次，既弹
 * 「有重名」警告，派发也会因为分不清目标而失败。
 *
 * 按 profile 分别保存（不是整机一个）：同一台机器上跑 desktop / meshtest
 * 两个实例时，它们共用同一个 state.json，若共用一个 id 就会互相顶替、
 * 状态来回翻。
 */
function resolveInstanceId() {
  const profile = currentProfileName();
  const st = loadState();
  // 已经持久化过：永远优先（现有部署的 nodeId 不因升级而变，对端记录不受影响）。
  const saved = st.instanceIds?.[profile];
  if (typeof saved === "string" && /^[0-9a-f]{16}$/.test(saved)) return saved;
  // 新节点：身份**先来自机器本身**（machine-id + profile 派生，hash 后广播，
  // 不暴露硬件 ID 原文）；拿不到 machine-id（Android、容器等）才在应用层随机
  // 生成并持久化。派生路径的好处：state.json 丢了/重装后仍得到同一个 nodeId，
  // 不依赖"指纹认领"去补救。
  const derived = deriveNodeId(rawMachineId(), profile);
  const id = derived || randomBytes(8).toString("hex");
  try {
    saveState({ instanceIds: { ...(st.instanceIds ?? {}), [profile]: id } });
  } catch {
    /* 落盘失败只是退化成"每次重启换 id"，不该影响启动 */
  }
  return id;
}

/**
 * 读取唤醒账本（thread → { wakesAt: number[], sessionId }）。
 *
 * 为什么要落盘：限速账本如果只存内存，重启 DSH 就归零 —— 对端只要等到
 * 你重启就能重新灌满窗口，等于没限。落盘后窗口跨重启连续。
 */
function loadThreads() {
  const out = new Map();
  try {
    const raw = JSON.parse(readFileSync(threadsPath(), "utf8"));
    for (const [key, val] of Object.entries(raw?.threads ?? {})) {
      const wakesAt = Array.isArray(val?.wakesAt) ? val.wakesAt.filter((n) => Number.isFinite(n)) : [];
      out.set(key, { wakesAt, sessionId: typeof val?.sessionId === "string" ? val.sessionId : "" });
    }
  } catch {
    /* 首次运行 / 文件损坏：都当空账本 */
  }
  return out;
}

/**
 * 用户手动提高的上限：thread → 次数。
 *
 * 达到限速上限时不再静默丢弃，而是在 Mesh 页面提示用户，由用户决定是否
 * 提高。这个覆盖值落盘，重启后仍有效；只在内存里会一重启就退回默认值。
 */
function loadCapOverrides() {
  const out = new Map();
  try {
    const raw = JSON.parse(readFileSync(threadsPath(), "utf8"));
    for (const [key, val] of Object.entries(raw?.capOverrides ?? {})) {
      if (Number.isFinite(val) && val > 0) out.set(key, val);
    }
  } catch {
    /* 同上 */
  }
  return out;
}

function saveThreads(map, capOverrides) {
  try {
    const dir = stateDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const threads = {};
    for (const [key, val] of map) threads[key] = { wakesAt: val.wakesAt, sessionId: val.sessionId || "" };
    // 未显式传入时保留磁盘上已有的覆盖值 —— 否则"记一次唤醒"这种高频写入
    // 会把用户手动提高的上限冲掉。
    const caps = {};
    for (const [key, val] of capOverrides ?? loadCapOverrides()) caps[key] = val;
    writeJsonFile(threadsPath(), { version: 1, threads, capOverrides: caps });
  } catch {
    /* 落盘失败不该影响派发本身 */
  }
}

/**
 * state.json 最近一次读取的健康状况。
 *
 * `ok=false` 表示主文件与 `.bak` 都读不出来 —— 这时**不能**把它当成空状态
 * 用下去：配对开关就存在这个文件里，静默回落等于把配对关掉（fail-open）。
 */
let stateHealth = { ok: true, recovered: false, error: "", preserved: false };

function loadState() {
  const { data, health } = readJsonFile(statePath());
  // preserved 是一次损坏只留一份现场的开关；恢复正常后复位
  stateHealth = { ...health, preserved: health.ok ? false : stateHealth.preserved };
  return data;
}

function saveState(patch) {
  const current = loadState();
  if (!stateHealth.ok && !stateHealth.preserved) {
    // 保留现场：secret / instanceIds / tsnet 配置还能从这里找回
    stateHealth.preserved = !!preserveCorrupt(statePath());
  }
  const next = { ...current, ...patch };
  writeJsonFile(statePath(), next);
  return next;
}

/**
 * 配对码是否真的要用 —— **每次请求都现算**，所以界面上一开关就立即生效。
 *
 * 两种来源，规则和 tsnet 一致：
 *   · 配置里写 `requirePairing: true` → **钉死开启**（部署方强制，界面关不掉）
 *   · 否则看 `state.json` 里的 `requirePairing` —— 那是界面上那个开关写的
 *
 * 为什么要界面开关：原来只有配置文件一条路，页面上写着"未启用（默认）"却
 * 没有开关，用户只能去翻 YAML。用户实测就卡在这里（"启动开关在哪？"）。
 * 默认值仍然是**关闭** —— 这一点没变，打开只是变得可发现、可操作。
 */
function pairingState(config) {
  // healthy=false → resolvePairing 走 fail-closed（required=true）
  return resolvePairing({ config, state: loadState(), healthy: stateHealth.ok });
}

function pairingRequired(config) {
  return pairingState(config).required;
}

/** 配置是否把开关钉死了（钉死时界面只能显示、不能改）。 */
function pairingPinned(config) {
  return pairingState(config).pinned;
}

/**
 * 本机信任过的设备（state.json 的 `approvedPeers`）。
 *
 * 和配对码的区别：配对码是"同一个密钥"，对整网生效；这张表是"这台机器点过
 * 一次允许"，逐台生效。第一次派活的确认闸门（见 lib/approval.js）就靠它。
 */
function approvedPeers() {
  return normalizeApproved(loadState().approvedPeers);
}

/** 记下一台被允许的设备；写盘失败不该让"允许"这个动作本身失败。 */
function rememberApprovedPeer(peer) {
  try {
    const next = approvePeer(approvedPeers(), peer, new Date().toISOString());
    saveState({ approvedPeers: next });
    return next;
  } catch {
    return approvedPeers();
  }
}

/** 撤销一台设备的信任；写盘失败时返回原列表，界面据返回值刷新。 */
function forgetApprovedPeer(target) {
  try {
    const next = revokePeer(approvedPeers(), target);
    saveState({ approvedPeers: next });
    return next;
  } catch {
    return approvedPeers();
  }
}

/**
 * 这条入站任务要不要先等本机点一次「允许」。
 *
 * 只看信任层：配置开关、配对码是否已开、这台设备是否已在 approvedPeers 里。
 * 路由与闸门（太短/寒暄/限速）是另一层，不在这里判断。
 */
function inboundNeedsApproval(config, task) {
  // 目标 agent：指定了就按它取策略；没指定就是节点自己的 dsh agent。
  const agentId = String(task?.toAgent ?? "").trim()
    ? (resolveInboundAgent(currentAgents(), { toAgent: task.toAgent }).agentId ?? String(task.toAgent))
    : "dsh:default";
  return needsApprovalFor({
    policy: resolveApprovalPolicy({ config, state: loadState() }),
    agentId,
    approved: approvedPeers(),
    peer: peerOfTask(task),
    pairingRequired: pairingRequired(config),
  });
}

/**
 * 解析 tailnet 的**有效通道列表**（多 tailnet）。
 *
 * 一台机器可以同时加入多个 tailnet：个人账号、公司 tailnet、自建 Headscale
 * 各一个，每个通道一个 sidecar、一个 tailnet 地址。设备身份只有一个，通道只是
 * 这个节点的多条可达路径（见 MESH-DEFINITION.md）。
 *
 * 解析规则（配置 > state.json > 旧版单通道字段）在 lib/tsnet/channels.js 里，
 * 那里是纯函数、有独立自测 —— 这段只负责把磁盘上的 state 读出来。
 */
function effectiveTailnetChannels(config) {
  return resolveTailnetChannels({ config, state: loadState() });
}

/** 通道的对外视图：**绝不回传授权码内容**，只回报是否已配置。 */
function tailnetChannelView(channel, node) {
  const status = node ? node.status() : null;
  return {
    id: channel.id,
    label: channel.label,
    controlUrl: channel.controlUrl,
    hostname: channel.hostname || status?.hostname || "",
    enabled: channel.enabled === true,
    authKeySaved: Boolean(channel.authKey),
    source: channel.source,
    node: status,
    recentEvents: node ? node.recentEvents().slice(-12) : [],
  };
}

/** 当前运行的通道节点里，每条的 tailnet 地址（写进对外名片，供对端提前记下）。 */
function tailnetMetaAddresses() {
  const out = [];
  for (const node of tailnetNodes.values()) {
    if (node.phase !== "running") continue;
    const ip = node.selfIpv4;
    if (ip) out.push(ip);
  }
  return out;
}

/** 把本机的 tailnet 地址同步进名片（任何一条通道起落都要调）。 */
function syncTailnetMeta(discovery) {
  if (!discovery) return;
  discovery.setMeta({ tailnetIps: tailnetMetaAddresses() });
}

/** 当前在跑的通道节点。 */
function runningTailnetNodes() {
  return [...tailnetNodes.values()].filter((n) => n.phase === "running");
}

/**
 * 端点 → 能拨它的通道节点。
 *
 * 端点的 `channel` 形如 `tsnet:<id>`（`endpointKeyOf` 的约定）。名字对不上
 * （老名片、或 sidecar 重启后换了 id）时退回"任意一条在跑的通道"：100.x 属于
 * 哪条 tailnet 由连通性说话，猜不如试。
 */
function tailnetNodeForEndpoint(ep) {
  const key = String(ep?.channel ?? "");
  if (key.startsWith("tsnet:")) {
    const node = tailnetNodes.get(key.slice("tsnet:".length));
    if (node?.phase === "running") return node;
  }
  return runningTailnetNodes()[0] ?? null;
}

/**
 * 启动（或重建）一条 tailnet 通道。
 *
 * 授权码/控制服务器/主机名任何一项变了都要重建 sidecar：一个 tsnet 节点只
 * 认一个 tailnet，沿用旧进程会继续待在旧网络里。
 *
 * **失败只影响这条通道**：异常原样抛给调用方，局域网与其它通道不受影响。
 */
async function startTailnetChannel(channel, { config, discovery, log, warn, machineName }) {
  const existing = tailnetNodes.get(channel.id);
  // 配置没变、节点还活着（含等待授权）→ 复用。重试不该把登录流程推倒重来；
  // 配置变了才重建，否则会一直在旧 tailnet 里。
  const signature = channelSignature(channel);
  const live = existing && ["running", "needs-login", "starting", "downloading"].includes(existing.phase);
  if (live && existing.signature === signature) {
    if (existing.phase === "running" && discovery?.port) {
      await existing.registerForward(discovery.port).catch(() => {});
    }
    return { node: existing, reused: true };
  }
  if (existing) {
    tailnetNodes.delete(channel.id);
    await existing.stop().catch(() => {});
  }

  const tag = `tailnet:${channel.label}`;
  const tsnode = new TsnetNode({
    config,
    channel,
    log: (m) => log(`[${tag}] ${m}`),
    warn,
    machineName,
  });
  tailnetNodes.set(channel.id, tsnode);
  tsnode.on("status", (s) => {
    if (s.phase === "error" && s.error) warn(`通道 ${channel.label}：${s.error}`);
    // 侧车起落会改变本机的 tailnet 地址，名片要跟着更新
    syncTailnetMeta(discovery);
  });

  try {
    const { reused } = await tsnode.start();
    // 让本机 mesh 服务在**这条** tailnet 上可达（tailnet :port → 127.0.0.1:port）。
    // 多条通道可以注册同一个端口：每个 sidecar 的监听在各自的用户态网络栈里。
    if (discovery?.port) await tsnode.registerForward(discovery.port);
    syncTailnetMeta(discovery);
    return { node: tsnode, reused };
  } catch (err) {
    // 节点留在表里：界面要能看到这条通道的错误与诊断，而不是"它凭空消失了"
    syncTailnetMeta(discovery);
    throw err;
  }
}

/** 停掉一条通道（不传 id 停全部）。返回实际停掉的通道数。 */
async function stopTailnetChannel(id, discovery) {
  const ids = id ? [String(id)] : [...tailnetNodes.keys()];
  let stopped = 0;
  for (const key of ids) {
    const node = tailnetNodes.get(key);
    if (!node) continue;
    tailnetNodes.delete(key);
    await node.stop().catch(() => {});
    stopped += 1;
  }
  if (stopped > 0) syncTailnetMeta(discovery);
  return stopped;
}


/** 首次运行生成配对码；用户只需把它复制到另一台机器。 */
function ensureSecret() {
  const st = loadState();
  if (stateHealth.ok && typeof st.secret === "string" && st.secret.length >= 16) return st.secret;
  const secret = randomBytes(24).toString("base64url");
  // state.json 与 .bak 都坏了：重建一份**开着配对**的状态。
  //
  // 只重建 secret 不够 —— 下一次 loadState 读到的是新文件，如果里面没有
  // `requirePairing: true`，fail-closed 就只维持到这一刻，配对随即变回关闭。
  const patch = stateHealth.ok
    ? { secret, createdAt: new Date().toISOString() }
    : { secret, createdAt: new Date().toISOString(), requirePairing: true, recoveredFromCorrupt: true };
  saveState(patch);
  return secret;
}

function currentSecret() {
  const s = loadState().secret;
  return typeof s === "string" ? s : "";
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ""), "utf8");
  const bb = Buffer.from(String(b ?? ""), "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** 可被 stop 打断的等待（定时器 unref，不阻止进程退出）。 */
function sleep(ms) {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

function safeUser() {
  try {
    return userInfo().username;
  } catch {
    return "unknown";
  }
}

// ───────────────────────── 身份与命名 ─────────────────────────

/**
 * 本机名字的解析优先级：**插件配置 > 用户首次启动时填的 > 主机名**。
 *
 * @returns {{name: string, source: 'config'|'saved'|'hostname'}}
 *   source 用来决定 UI 要不要弹"给这台机器起个名字"——
 *   只有落到 hostname 时才算"用户还没命名过"。
 */
function resolveMachineName(config) {
  const fromConfig = String(config.machineName ?? "").trim();
  if (fromConfig) return { name: fromConfig, source: "config" };
  const saved = String(loadState().machineName ?? "").trim();
  if (saved) return { name: saved, source: "saved" };
  return { name: hostname(), source: "hostname" };
}

/** 校验用户填的名字；地址格式是「机器名/agent 名」，所以斜杠要挡住。 */
function validateMachineName(raw) {
  const name = String(raw ?? "").trim();
  if (!name) throw new Error("名字不能为空");
  if (name.length > 32) throw new Error("名字最长 32 个字符");
  if (name.includes("/") || name.includes("\\")) throw new Error("名字不能包含斜杠 —— 地址格式是「机器名/agent 名」");
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(name)) throw new Error("名字不能包含控制字符");
  return name;
}

// ───────────────────────── 插件入口 ─────────────────────────

export function apply(ctx, config) {
  if (config.enabled === false) {
    ctx.logger?.info?.("mesh: 已禁用");
    return;
  }
  // 安全网：这是个"附加能力"插件，任何自身故障都不该让 DSH 起不来。
  // 出问题时只禁用自己，并把原因写进日志。
  try {
    applyUnsafe(ctx, config);
  } catch (err) {
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    try { hostLogLine("error", `初始化失败（插件已停用）：${detail}`); } catch { /* 日志失败不影响 */ }
    ctx.logger?.error?.(`mesh: 初始化失败，插件已停用（不影响 DSH 其他功能）：${detail}`);
    try {
      ctx.logger?.warn?.("mesh: 插件已停用；修好后重启 DSH 即可恢复。");
    } catch {
      /* logger 本身不可用 */
    }
  }
}

function applyUnsafe(ctx, config) {

  // 桥接开关先算出来：发现实现（本地组播 vs daemon 快照）要在最前面选。
  // 优先级：插件配置 > 环境变量 > profile 里的 bridge.json（切换脚本写这个，
  // 因为 profile patch 的 config 覆盖实测不生效）。
  const bridgeFileSocket = (() => {
    try {
      const d = readJsonFile(join(meshRoot(), "bridge.json")).data;
      return d && typeof d.socket === "string" ? d.socket.trim() : "";
    } catch {
      return "";
    }
  })();
  bridgeSocket = String(config.bridgeSocket || process.env.MESH_BRIDGE_SOCKET || bridgeFileSocket || "").trim();

  // 诊断标记：每次启动写一份，说明"这一版到底按什么模式跑"（切换排障用）。
  try {
    writeJsonFile(join(meshRoot(), "boot.json"), {
      at: new Date().toISOString(),
      pid: process.pid,
      version: VERSION,
      bridgeSocket,
      fromConfig: Boolean(config.bridgeSocket),
      fromEnv: Boolean(process.env.MESH_BRIDGE_SOCKET),
      fromFile: Boolean(bridgeFileSocket),
    });
  } catch {
    /* 标记失败不影响启动 */
  }
  const resolved = resolveMachineName(config);
  const identity = { name: resolved.name, source: resolved.source };
  ensureSecret();
  const instanceId = resolveInstanceId();
  const log = (m) => {
    ctx.logger?.info?.(`mesh: ${m}`);
    try { hostLogLine("info", m); } catch { /* 日志失败不影响主流程 */ }
  };
  const warn = (m) => {
    if (m === undefined) {
      try { hostLogLine("warn", "undefined ← " + String(new Error().stack).split("\n").slice(1, 5).join(" | ")); } catch { /* ignore */ }
    }
    ctx.logger?.warn?.(`mesh: ${m}`);
    try { hostLogLine("warn", m); } catch { /* 同上 */ }
  };

  // DSH 0.4 起 session header 必须有 cwd（恢复/加载历史都要求）：旧代码用
  // workspace.path（新版已无此字段）当 meta.cwd，建出的 mesh 会话缺 cwd，被存到
  // sessions/_no-cwd/ 下，打开就报「历史加载失败：session ... not found」。
  // 这里在启动时把历史里缺 cwd 的 mesh 会话补上 cwd 并挪回按 cwd 的项目目录
  // （幂等；改前有备份；失败只告警，不影响启动）。
  try {
    const sessionsRoot = join(process.env.DSH_HOME || join(homedir(), ".dsh"), "sessions");
    const repair = repairMeshSessionCwds({ sessionsRoot, cwd: resolveWorkspace(config, "") });
    if (repair.fixed > 0) log(`已修复 ${repair.fixed} 个缺失 cwd 的 mesh 会话（补 cwd + 挪回项目目录）`);
    if (repair.errors.length > 0) warn(`mesh 会话 cwd 修复有 ${repair.errors.length} 条失败：${repair.errors.slice(0, 3).join("; ")}`);
  } catch (err) {
    warn(`mesh 会话 cwd 修复异常（忽略）：${err?.message ?? err}`);
  }

  const inbound = [];
  const outbound = [];

  // ── 任务记录的持久化 ──
  //
  // 这两个数组原来是纯内存态（上限各 200 条），重启即清空 —— 排查"刚才到底
  // 派发了什么"只能去翻会话记录。启动时捞回上次的记录，之后每次增删延时落盘。
  const restoredHistory = loadTaskHistory(stateDir());
  if (restoredHistory.inbound.length > 0) inbound.push(...restoredHistory.inbound);
  if (restoredHistory.outbound.length > 0) outbound.push(...restoredHistory.outbound);
  if (inbound.length > 0 || outbound.length > 0) {
    log(
      `已恢复重启前的任务记录：收件 ${inbound.length} 条 / 发件 ${outbound.length} 条` +
        (restoredHistory.savedAt ? `（快照 ${new Date(restoredHistory.savedAt).toISOString()}）` : ""),
    );
  }
  let historyTimer = null;
  /** 延时落盘：一次密集来包可能连推好几条，没必要每条都写一次磁盘。 */
  const scheduleHistorySave = () => {
    if (historyTimer) return;
    historyTimer = setTimeout(() => {
      historyTimer = null;
      saveTaskHistory(stateDir(), inbound, outbound);
    }, 500);
    historyTimer.unref?.();
  };
  /**
   * 每个 thread 的唤醒账本：{ wakesAt: number[], sessionId }。
   * wakesAt 只保留滑动窗口内的时间戳，既给限速/冷却用，也让后续消息
   * 能复用同一个会话。落盘到 threads.json —— 重启不清零，否则对端等到
   * 你重启就能重新灌满窗口。
   */
  const threadState = loadThreads();
  /** 用户手动提高的上限：thread → 次数（落盘） */
  const capOverrides = loadCapOverrides();
  /**
   * 被限速挡下的 thread：thread → { taskIds: string[], firstAt, lastAt, cap }。
   * 只用来在 Mesh 页面提示用户"要不要提高上限"；任务本身仍在 inbound 收件箱里。
   */
  const throttled = new Map();
  /** 该 thread 的生效上限：用户覆盖值优先，否则用配置默认 */
  const capFor = (key) => capOverrides.get(key) ?? config.maxWakesPerThread ?? 0;
  // 剪掉早已过期的 thread，别让文件随时间无限长大
  {
    const cutoff = Date.now() - (config.threadWindowMs ?? 3600000);
    for (const [k, v] of threadState) {
      v.wakesAt = (v.wakesAt ?? []).filter((t) => t > cutoff);
      if (v.wakesAt.length === 0 && !v.sessionId) threadState.delete(k);
    }
  }

  const discovery = bridgeSocket
    ? createRemoteDiscovery({ socketPath: bridgeSocket, self: { id: instanceId, machine: identity.name, version: VERSION } })
    : new MeshDiscovery({
    id: instanceId,
    port: 0,
    meta: {
      machine: identity.name,
      user: safeUser(),
      profile: process.env.DSH_PROFILE ?? "",
      version: VERSION,
      // 认领指纹：对端 state.json 丢了/插件重装时，靠它认出"这是同一台物理机"，
      // 从而立刻顶掉旧记录而不是多出一条重名。见 lib/identity.js 里
      // 为什么不用 MAC 当身份（多网卡 / 随机 MAC / Android 拿不到）。
      fingerprint: machineFingerprint(),
    },
    intervalMs: config.announceIntervalMs,
    ttlMs: config.peerTtlMs,
  });
  if (bridgeSocket) discovery.start();
  // 让发送路径能回报端点成败（见 peerFetch）
  activeDiscovery = discovery;
  // 本机默认 agent：DSH 宿主自己就是 delegate（L3，能自动唤醒），挂进注册表，
  // 名片刻给对端看（"单机多 agent"的第一步 —— 现在只有一个 dsh，将来 CC/Codex
  // 经 UDS/MCP 注册进来，agents[] 会随之变多）。
  const dshAgentEntry = {
    agentId: "dsh:default",
    kind: "dsh",
    // 显示名用 agentType（dsh_desktop / dsh_cli / dsh_web / dsh_browser），
    // 与 CC_desktop / CC_cli / Codex_cli 同一套命名，面板上可直接对照。
    label: dshSurface(),
    tier: "full",
    // 稳定身份 = 本实例的持久 UUID。名字（agentId/machine）可改，这个不能改 ——
    // 回执路由靠它定位"到底哪个 agent"，也顺便解决"多实例同名"问题。
    stableId: instanceId,
    workspace: config.workspaceRoot ?? "",
    wake: { mode: "delegate", cmd: "", args: [], timeoutMs: 900000, concurrency: 1 },
    wakeLevel: 3,
  };
  registerAgentRuntime(dshAgentEntry);
  // 心跳：名片按心跳判离线，宿主自己也要按节奏报"我还活着"。
  const dshHeartbeat = setInterval(() => registerAgentRuntime(dshAgentEntry), 15_000);
  dshHeartbeat.unref?.();
  discovery.on("diagnostic", (m) => warn(m));
  discovery.on("change", () => {
    try {
      ctx.emit?.("mesh/peers-changed", discovery.peers());
    } catch {
      /* 没有监听者 */
    }
  });

  // ── 机器列表的持久化 ──
  //
  // 重启后不必干等组播/扫描重新发现：先把上次见过的机器按「离线但已知地址」
  // 放回来（restore 保留原 lastSeen，不会假装在线）。离线机器尤其需要它 ——
  // 对端关机时永远等不到重新发现，页面就会一直是空的。
  {
    const snap = loadPeerSnapshot(stateDir());
    if (snap.peers.length > 0) {
      const restored = discovery.restore(snap.peers);
      if (restored > 0) {
        log(
          `已恢复 ${restored} 台上次见过的机器（离线，重新发现后转为在线）` +
            (snap.savedAt ? `，快照时间 ${new Date(snap.savedAt).toISOString()}` : ""),
        );
      }
    }
  }
  let peerSnapshotTimer = null;
  const schedulePeerSnapshot = () => {
    if (peerSnapshotTimer) return;
    peerSnapshotTimer = setTimeout(() => {
      peerSnapshotTimer = null;
      savePeerSnapshot(stateDir(), discovery.peers());
    }, 2000);
    peerSnapshotTimer.unref?.();
  };
  discovery.on("change", schedulePeerSnapshot);

  // ── 能力采集（Placement 步骤 ①）──
  //
  // 尽早启动：采集是异步的、绝不阻塞启动（首轮可能要等 GPU 探测 ~3.5s）。
  // 采集结果**缓存**在 capabilities.js 里，心跳只重复携带缓存值 ——
  // 每 5 秒 spawn 9 个进程是不可接受的。
  //
  // 采完立刻重播一次心跳，对端不必等下一个周期。注意这里**不写 #meta**：
  // selfRecord() 直接读缓存，能力只有一个数据源（见 discovery.js 里的说明）。
  ctx.effect(() =>
    startCapabilities((caps) => {
      const found = summarizeCapabilities(caps) || "（未探测到运行时）";
      log(`能力采集完成：${found}`);
      // 探测失败必须**说出原因**，否则"机器忙导致超时"和"确实没装"在数据上
      // 长得一模一样，Placement 会把能跑的机器排除掉。实测就是被这个坑到：
      // dev 实例报"什么运行时都没有"，查了半天才发现是探测本身没成功。
      const failed = Object.entries(caps.probeErrors ?? {});
      if (failed.length > 0) {
        warn(
          `能力探测有 ${failed.length} 项未成功：${failed.map(([k, v]) => `${k}=${v}`).join(", ")}` +
            `${caps.runtimesIncomplete ? "（含「不确定」项，这份名片不能用来断言「没有某运行时」）" : ""}\n` +
            `  探测用 PATH=${augmentedPath()}`,
        );
      }
      discovery.announceNow();
    }, { refreshMs: CAPABILITY_REFRESH_MS, hints: config.workspaceRoot ? [config.workspaceRoot] : [] }),
  );

  // 入站唤醒的"能力位"：服务齐备后由 setupInbound 置位
  const waker = { ready: false, ctx: undefined };

  /** 诊断块：进程自述版本 / 磁盘版本 / 入口 mtime / 安全字段的配置 / 能力摘要。 */
  const diagnosticsPayload = () =>
    buildDiagnostics({
      version: VERSION,
      packageVersion: readPackageVersion(import.meta.url),
      entry: ENTRY_INFO.path,
      entryMtimeMs: ENTRY_INFO.mtimeMs,
      startedAt: PROCESS_STARTED_AT,
      machine: identity.name,
      hostname: hostname(),
      platform: platform(),
      arch: arch(),
      config,
      capabilities: currentCapabilities(),
    });

  // ── 一键关闭（kill switch）的运行时 ──
  //
  // 三条原则：
  //   1. **不卸载插件、不注销 UI 路由**。关掉之后面板还得能打开 —— 否则
  //      「一键关闭」就成了「一键把自己锁在外面」。
  //   2. 关掉一条路径之后，任何出站/入站都不能再偷偷用它（发送、扫描、ping、
  //      对端 HTTP 都读 transportGate）。这类开关最典型的 bug 就是界面显示
  //      已关闭、实际还在发包。
  //   3. 期望状态和真实状态**分开回报**。重绑回环失败时界面必须看得见，
  //      不能拿"用户点了关闭"当"已经关好了"。
  //
  // 局域网关 = 组播停发、不再扫本网段 / ping，对端端口从 0.0.0.0 收回 127.0.0.1
  // （tailnet 的 sidecar 是反代到本机回环的，所以互联网那半还能用）。
  // 互联网关 = 停掉全部 tailnet sidecar；通道配置保留，打开即恢复。
  // 期望状态写进 state.json 的 shutdown，重启后照旧。
  let switchDesired = resolveMeshSwitch(loadState());
  transportGate.lan = !switchDesired.lan;
  transportGate.internet = !switchDesired.internet;

  /** 当前监听中的对端服务句柄：{ port, host, server }。关闭时为 null。 */
  let peerServer = null;
  /** 上一次成功监听的端口：重开时优先沿用它，别让对端记着的地址失效。 */
  let lastPort = 0;
  /** 互联网是否已经尝试启动过（避免每次点开关都重走一遍 sidecar 启动）。 */
  let internetUp = false;
  /** 本次运行时起的定时器（扫描 / ping），重排时统一清掉。 */
  let runtimeTimers = [];
  /** 每次重排 +1：旧的异步扫描循环靠它自杀，不会在关闭后继续发包。 */
  let lanGeneration = 0;
  /** discovery 当前是否带组播启动（null = 没启动）。 */
  let discoveryMulticast = null;
  /** 运行时偏差说明：非空 = 没能完全按开关执行，界面要显示。 */
  const switchNote = { lan: "", internet: "" };
  /** 开关操作串行化：界面和 agent 可能同时点，不能让两个 reconcile 交错。 */
  let switching = Promise.resolve();

  const serialize = (fn) => {
    const run = switching.then(fn, fn);
    switching = run.then(() => undefined, () => undefined);
    return run;
  };

  const shutRuntimeTimers = () => {
    for (const t of runtimeTimers) clearInterval(t);
    runtimeTimers = [];
  };

  /**
   * 关掉对端服务并等它真正释放端口。
   *
   * 必须等 close 回调：紧接着就要在同一端口用另一个地址重新 listen，
   * 不等的话会撞 EADDRINUSE，重绑静默失败 —— 那正是"显示关了、其实还开着"。
   * 1.5s 兜底：极端情况下不让开关卡死。
   */
  const closePeerServer = () =>
    new Promise((resolveClose) => {
      const handle = peerServer;
      peerServer = null;
      if (!handle || !handle.server) {
        resolveClose();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolveClose();
      };
      try {
        handle.server.closeAllConnections?.();
      } catch {
        /* 老版本 Node 没有这个方法 */
      }
      try {
        handle.server.close(done);
      } catch {
        done();
      }
      const t = setTimeout(done, 1500);
      t.unref?.();
    });

  /**
   * 起 / 重绑对端服务。`bindHost` 决定局域网是否可达：
   *   0.0.0.0   → 局域网可连（局域网打开时）
   *   127.0.0.1 → 只有本机（和 sidecar 反代）能连
   *
   * 重绑沿用**上一次的真实端口**，否则对端记着的地址、tailnet 的 forward 全部失效。
   */
  const ensurePeerServer = async (bindHost) => {
    bridgeMark("ensurePeerServer", { bindHost });
    if (peerServer && peerServer.host === bindHost) return peerServer;
    const keepPort = peerServer ? peerServer.port : lastPort || undefined;
    await closePeerServer();
    const handle = await startPeerServer(ctx, {
      config,
      discovery,
      inbound,
      outbound,
      log,
      warn,
      waker,
      threadState,
      capFor,
      capOverrides,
      throttled,
      onHistoryChange: scheduleHistorySave,
      diagnostics: diagnosticsPayload,
      uiSend: (input) =>
        dispatchTaskToPeer(
          { discovery, config, outbound, threadState, hostDispatched, onHistoryChange: scheduleHistorySave },
          input,
        ),
      port: keepPort,
      bindHost,
    });
    peerServer = handle;
    lastPort = handle.port;
    discovery.setPort(handle.port);
    // The card has to say which transports this build offers, or a peer never
    // learns it can skip plain HTTP. Set here because it becomes true exactly
    // when the server — and therefore `/mesh/v1/ws` — is listening.
    discovery.transports = ["lan", "ws"];
    return handle;
  };

  /**
   * 起互联网（tailnet）通道。
   *
   * 串行启动：每条 sidecar 首次都要下载 30MB 二进制，并发会互相抢。
   * 一条失败不影响其它条，也不影响局域网 —— 这是硬要求。
   */
  const ensureInternet = async (reason = "") => {
    if (!transportGate.internet) return;
    const channels = effectiveTailnetChannels(config).filter((c) => c.enabled);
    if (channels.length === 0) {
      log("互联网自组网未启用（没有启用的 tailnet 通道）");
      return;
    }
    internetUp = true;
    switchNote.internet = "";
    for (const channel of channels) {
      if (bridgeSocket) {
        // 桥接模式下由常驻 daemon-node 统一持有 tsnet sidecar 生命周期（退出 DSH 不再断网）。
        return;
      }
      if (!transportGate.internet) {
        // 启动途中被关掉：立刻收手，并把可能已经拉起来的 sidecar 收干净
        await stopTailnetChannel(channel.id, discovery).catch(() => 0);
        return;
      }
      try {
        const { node, reused } = await startTailnetChannel(channel, {
          config,
          discovery,
          log,
          warn,
          machineName: identity.name,
        });
        const st = node.status();
        log(
          `通道「${channel.label}」已启动：节点=${node.hostname} tailnet=${st.selfIpv4 || "待登录"}` +
            `${reused ? "（复用已有 sidecar）" : ""}${st.authUrl ? ` 授权链接=${st.authUrl}` : ""}`,
        );
      } catch (err) {
        warn(`通道「${channel.label}」启动失败（局域网与其它通道不受影响）：${err?.message ?? err}`);
        switchNote.internet = `通道「${channel.label}」启动失败：${err?.message ?? err}`;
      }
    }
    if (!transportGate.internet) return;
    // 所有通道都起来之后再扫一轮，让 tailnet 设备尽快进列表
    await scanTailnet({
      discovery,
      config,
      log,
      reason: reason || "tailnet 启动扫描",
      ports: scanPortList(discovery, config),
    }).catch(() => {});
  };

  /**
   * 局域网发现：启动扫描（含退避重试）与周期扫描。
   * ping 保活由 syncRuntime 统一管（互联网开着也要 ping）。
   */
  const startLanDiscovery = () => {
    const gen = lanGeneration;
    if (config.scanOnStart) {
      // 启动扫描常常抢在对方起来之前跑完，所以没找到就退避重试几次。
      // 这直接决定"刚装好能不能自动发现"，值得多试几下。
      const delays = [0, 8000, 20000, 45000];
      (async () => {
        for (let i = 0; i < delays.length; i += 1) {
          if (gen !== lanGeneration || !transportGate.lan) return;
          if (delays[i] > 0) await sleep(delays[i]);
          if (gen !== lanGeneration || !transportGate.lan) return;
          await runScan({ discovery, config, log, warn, reason: `启动扫描#${i + 1}` });
          if (discovery.peers().length > 0) return; // 找到了就不再重试
        }
        log("启动扫描未发现对端；之后靠组播与周期扫描继续尝试");
      })().catch(() => {});
    }
    if (config.scanIntervalMs > 0) {
      const t = setInterval(
        () => runScan({ discovery, config, log, warn, reason: "周期扫描" }).catch(() => {}),
        config.scanIntervalMs,
      );
      t.unref?.();
      runtimeTimers.push(t);
    }
  };

  /**
   * 把运行时对齐到期望的开关状态。幂等：启动时调一次，之后每次开关都调。
   */
  const syncRuntime = async ({ reason = "" } = {}) => {
    lanGeneration += 1;
    shutRuntimeTimers();
    const wantLan = !switchDesired.lan;
    const wantNet = !switchDesired.internet;
    transportGate.lan = wantLan;
    transportGate.internet = wantNet;

    // ── 互联网 ──
    if (!wantNet) {
      const stopped = await stopTailnetChannel("", discovery).catch(() => 0);
      internetUp = false;
      switchNote.internet = "";
      if (stopped > 0) log(`互联网 mesh 已关闭：停止 ${stopped} 条 tailnet 通道（通道配置保留）`);
    }

    // ── 局域网 ──
    if (!wantLan && !wantNet) {
      await closePeerServer();
      if (discoveryMulticast !== null) {
        discovery.stop();
        discoveryMulticast = null;
      }
      switchNote.lan = "";
    } else {
      // 互联网开着就必须留着对端服务（tailnet 入站靠 sidecar 反代到本机回环）
      const bindHost = wantLan ? "0.0.0.0" : "127.0.0.1";
      try {
        await ensurePeerServer(bindHost);
        switchNote.lan = "";
      } catch (err) {
        switchNote.lan = `对端服务未能监听 ${bindHost}:${discovery.port || "?"} —— ${err?.message ?? err}`;
        warn(switchNote.lan);
      }
      // 组播只在局域网打开时启用：关掉之后连收包都不做。
      // 桥接模式：发现归 daemon，本插件不再启动/停止组播。
      const multicast = !bridgeSocket && wantLan && config.useMulticast !== false;
      if (!bridgeSocket && discoveryMulticast !== multicast) {
        if (discoveryMulticast !== null) discovery.stop();
        discovery.start({ multicast });
        discoveryMulticast = multicast;
      }
      if (multicast) {
        discovery.announceNow();
      } else if (wantNet) {
        log("局域网 mesh 已关闭：不广播、不扫本网段，对端端口只绑回环");
      } else {
        log("已关闭组播，仅使用主动扫描 + ping");
      }
      if (wantLan && !bridgeSocket) startLanDiscovery();
    }

    // ── 页面与汇合点 ──
    //
    // A browser page is the one shape that cannot be found and cannot be dialed:
    // no multicast, no listening socket. So it does the only thing it can —
    // attaches to the server it was loaded from, and learns peers from there.
    // Desktops pointed at the same hub get the reverse: they see the pages in
    // that registry and dispatch to them through it.
    if (inPage()) {
      meshHub = config.webHub !== "" ? String(config.webHub) : location.origin;
      meshTunnelToken = String(config.tunnelToken ?? "");
      discovery.transports = ["ws"];
      try {
      if (stopHub === undefined) {
        stopHub = attachHub({
          hubBase: meshHub,
          token: meshTunnelToken,
          identity: { id: discovery.selfRecord().id, machine: config.machineName || hostname() },
          log,
        });
      }
      const runWebDiscovery = async () => {
        try {
          const result = await discoverWebPeers({
            hubBase: meshHub,
            discovery,
            port: discovery.port || MESH_DEFAULT_PORT,
            manual: config.manualPeers ?? [],
            scan: config.webScan !== false,
            token: meshTunnelToken,
            concurrency: 24,
            onProgress: (record, host) => log(`页面发现：${record.machine || "?"} @ ${host}`),
          });
          if (result.found.length > 0) log(`页面发现 ${String(result.found.length)} 台对端`);
        } catch (error) {
          warn(`页面发现失败：${error?.message ?? error}`);
        }
      };
      } catch (error) {
        warn(`页面接入汇合点失败：${error?.message ?? String(error)}`);
      }
      void runWebDiscovery();
      if (webDiscoveryTimer === undefined && config.webDiscoverIntervalMs > 0) {
        webDiscoveryTimer = setInterval(() => { void runWebDiscovery() }, config.webDiscoverIntervalMs);
        webDiscoveryTimer.unref?.();
      }
    } else if (config.webHub !== "") {
      // Desktop pointed at a hub: the pages there are peers whose only address
      // is the hub itself.
      meshHub = String(config.webHub);
      meshTunnelToken = String(config.tunnelToken ?? "");
      void discoverHubPages({ hubBase: meshHub, discovery, log, warn, port: MESH_DEFAULT_PORT });
    }

    // ── 互联网启动（后台跑：首次要下载 sidecar，不能让界面/接口干等）──
    if (wantNet && !internetUp) {
      void ensureInternet(reason).catch((err) => warn(`互联网通道启动异常：${err?.message ?? err}`));
    }

    // ── ping 保活：只要还有一条通道活着就要跑；pingKnownPeers 自己按开关过滤 ──
    if ((wantLan || wantNet) && config.pingIntervalMs > 0) {
      const t = setInterval(
        () => pingKnownPeers({ discovery, config, warn }).catch(() => {}),
        config.pingIntervalMs,
      );
      t.unref?.();
      runtimeTimers.push(t);
    }
  };

  /**
   * 对外回报的开关状态：期望值 + 真实运行情况 + 偏差说明。
   * 界面和 agent 都读这一份，避免两处各编一套说法。
   */
  const switchStatus = () => {
    const lanOff = switchDesired.lan;
    const netOff = switchDesired.internet;
    const bind = peerServer?.host ?? "";
    let lanNote = switchNote.lan;
    // 说得到就要做得到：关闭状态下如果还听着 0.0.0.0，必须明说。
    if (lanOff && bind && bind !== "127.0.0.1" && bind !== "::1" && bind !== "::ffff:127.0.0.1") {
      lanNote = lanNote || "端口仍对局域网开放（未能收回回环，检查端口占用）";
    }
    const running = runningTailnetNodes().length;
    // 互联网侧的真实麻烦（连不上控制面 / 授权码失效）必须出现在这里：
    // 「开启但没连上」如果只说成"未连接"，用户会以为是正常在等。
    const stalled = [...tailnetNodes.values()]
      .map((n) => n.status())
      .filter((s) => s && s.stalled);
    const internetNote =
      switchNote.internet ||
      (stalled.length > 0
        ? `有 ${stalled.length} 条通道启动受阻：${stalled[0].stalledReason || "控制面没有回应"}` +
          (stalled[0].stalledHint ? `（${stalled[0].stalledHint}）` : "")
        : "");
    return {
      lan: {
        off: lanOff,
        // active 表示"真的在监听"，不是"用户说它开着" —— 绑定失败时要能看出来
        active: !lanOff && Boolean(peerServer),
        bind,
        port: peerServer?.port ?? 0,
        multicast: discoveryMulticast === true,
        note: lanNote,
      },
      internet: {
        off: netOff,
        active: !netOff && running > 0,
        running,
        configured: effectiveTailnetChannels(config).filter((c) => c.enabled).length,
        /** 启动受阻的通道数（卡在控制面/登录，界面要说话，不能一直转圈） */
        stalled: stalled.length,
        note: internetNote,
      },
      all: lanOff && netOff,
      at: switchDesired.at,
      by: switchDesired.by,
      summary: describeMeshSwitch(switchDesired),
    };
  };

  /**
   * 执行一次开关操作（界面按钮与 mesh_switch 工具共用）。
   *
   * 先落盘再动运行时：写盘失败时**不**去停服务，避免"这一秒关了、重启又开着"
   * 这种更糟的半态。
   */
  const setSwitch = (opts = {}) =>
    serialize(async () => {
      const scope = normalizeSwitchScope(opts.scope);
      if (!scope) throw new Error(`未知的开关范围：${String(opts.scope)}（应为 all / lan / internet）`);
      const next = applyMeshSwitch(switchDesired, { scope, off: opts.off, by: opts.by ?? "ui" });
      const before = { lan: switchDesired.lan, internet: switchDesired.internet };
      saveState({ shutdown: next });
      switchDesired = resolveMeshSwitch({ shutdown: next });
      const changed = before.lan !== switchDesired.lan || before.internet !== switchDesired.internet;
      if (changed) {
        const label = MESH_SWITCH_LABEL[scope] ?? scope;
        log(`一键关闭「${label}」→ ${describeMeshSwitch(switchDesired)}（来源 ${next.by}，立即生效，重启后保持）`);
        await syncRuntime({ reason: `一键关闭：${label}` });
        // 桥接模式：全部关闭 = 本机不再当节点，daemon 也一起停（避免幽灵节点继续广播）。
        if (bridgeSocket && scope === "all" && opts.off !== false) {
          void stopDaemon({ socketPath: bridgeSocket, port: 45917 })
            .then((r) => log(`桥接：已停 daemon（${r.ok ? "确认退出" : "未确认"}）`))
            .catch((err) => warn(`桥接：停 daemon 失败（${err?.message ?? err}）`));
        }
      }
      return { changed, scope, status: switchStatus() };
    });

  // 1) 按开关状态起对端服务与发现；局域网/互联网各自独立
  (async () => {
    await syncRuntime({ reason: "启动" });
    log(
      `已启动 machine=${identity.name}（来源 ${identity.source}）` +
        ` 文件搬运 nonce=${FILE_TRANSFER_NONCE}` +
        ` 地址=${preferredAddress()}:${discovery.port || "?"} 实例=${instanceId} ` +
        `配对要求=${config.requirePairing ? "开" : "关"} ` +
        `开关=${describeMeshSwitch(switchDesired)}`,
    );
    if (switchDesired.all) {
      log("上次退出前处于「全部关闭」状态：保持关闭，Mesh 面板里可以重新打开");
    }
  })().catch((err) => warn(`对端服务启动失败，发现功能未启用: ${err?.message ?? err}`));

  // 2) 入站唤醒：注册一次 webhook 规则，之后每个任务只 dispatch
  setupInbound(ctx, config, log, warn, waker);

  /** 一键关闭的对外门面：UI 路由与 agent 工具共用同一份实现。 */
  const meshSwitch = { status: switchStatus, set: setSwitch };

  // 3) agent 工具
  registerTools(ctx, { discovery, config, inbound, outbound, log, warn, threadState, hostDispatched, onHistoryChange: scheduleHistorySave, meshSwitch });

  // 4) UI 接口
  registerUiRoutes(ctx, { discovery, config, identity, inbound, outbound, log, warn, threadState, hostDispatched, capFor, capOverrides, throttled, waker, onHistoryChange: scheduleHistorySave, diagnostics: diagnosticsPayload, meshSwitch });

  // 5) 聊天窗口 @ 设备：消息以 @机器名 开头时，发送即派发到那台机器
  registerAtMentions(ctx, { discovery, identity, config, outbound, threadState, hostDispatched, log, warn, onHistoryChange: scheduleHistorySave, meshSwitch, bridgeSocket });

  // 6) 桌面端 app 的常驻存在感：桥接模式下由 daemon-node 直接托管 bridge-host，
  // 仅在独立 DSH 节点模式（非桥接）时才在 DSH 进程内启动保活，避免依赖 DSH Desktop。
  let appPresence = { stop() {} };
  const presenceTimer = !bridgeSocket
    ? setTimeout(() => {
        try {
          appPresence = startAppPresence({
            meshRoot: sharedMeshRoot(),
            meshHome: bridgeMeshHome(),
            profile: currentProfileName(),
            dshHome: process.env.DSH_HOME || join(homedir(), ".dsh"),
            log,
            warn,
          });
          if (appPresence.list.length) log(`桌面端 app 存在感：${appPresence.list.map((x) => x.agentType).join("、")}`);
          if (appPresence.acpList?.length) log(`ACP 唤醒桥托管：${appPresence.acpList.map((x) => x.agentId).join("、")}`);
        } catch (err) {
          warn(`桌面端 app 存在感启动失败：${err?.message ?? err}`);
        }
      }, 3000)
    : null;
  presenceTimer?.unref?.();

  ctx.effect(() => () => {
    if (presenceTimer) clearTimeout(presenceTimer);
    appPresence.stop();
    // 卸载时一并收干净：定时器、对端端口、tailnet sidecar。
    // 一键关闭只是"暂停"，卸载才是"拆走"。
    lanGeneration += 1;
    shutRuntimeTimers();
    clearInterval(dshHeartbeat);
    void closePeerServer();
    if (nodeRuntime) {
      nodeRuntime.close().catch(() => {});
      nodeRuntime = null;
    }
    for (const node of tailnetNodes.values()) node.stop().catch(() => {});
    tailnetNodes.clear();
    discovery.stop();
    log("已停止");
  });
}

function machineOf(discovery) {
  return discovery.selfRecord().machine;
}

/**
 * 本机 agent 列表（面板/工具/诊断共用）。桥接模式下节点在 daemon，实时注册表在
 * daemon 的 /peers self.agents 里（remote-discovery 每 2s 刷新，含 lastSeenAt）；
 * 用插件自己的 currentAgents 会漏掉 daemon 里的客户端 agent。
 */
function localAgentView(discovery, bridgeMode) {
  if (bridgeMode && discovery && typeof discovery.selfRecord === "function") {
    try {
      const ags = discovery.selfRecord()?.agents;
      if (Array.isArray(ags) && ags.length) {
        return pruneOffline(
          ags.map((a) => ({
            ...a,
            agentId: a.agentId,
            kind: a.kind ?? "",
            label: a.label ?? a.kind ?? a.agentId,
            wakeLevel: a.wakeLevel ?? 3,
            status: a.status === "busy" ? "busy" : a.status === "offline" ? "offline" : "idle",
          })),
          new Date().toISOString(),
          45000,
        );
      }
    } catch {
      /* 拿不到就退回本地缓存 */
    }
  }
  return pruneOffline(currentAgents(), new Date().toISOString(), 45000);
}

/** 本机 DSH 宿主形态（缓存一次：进程生命周期内不会变）。 */
let cachedDshSurface = "";
function dshSurface() {
  if (!cachedDshSurface) {
    cachedDshSurface = detectDshSurface({
      env: process.env,
      versions: process.versions,
      argv: process.argv,
      inPage: typeof inPage === "function" ? inPage() : false,
    });
  }
  return cachedDshSurface;
}

/** 本机主机信息（缓存一次）。 */
let cachedSelfHost = null;
function selfHost() {
  if (!cachedSelfHost) {
    cachedSelfHost = detectHost({ platform: process.platform, release: osRelease(), arch: arch(), env: process.env });
  }
  return cachedSelfHost;
}

/**
 * 对端的系统身份，单行文本（mesh_peers 工具用）。
 * 新对端有结构化 osInfo；老对端只有 os 字符串，原样回退。
 */
function osLine(peer) {
  const info = peer?.osInfo;
  if (!info) return peer?.os || "?";
  const label = [info.name, info.version].filter(Boolean).join(" ") || peer?.os || "?";
  const extra = [info.arch, info.distro, info.desktop].filter(Boolean).join(" / ");
  return extra ? `${label} (${extra})` : label;
}

/** 一台机器的全部系统（宿主机 + WSL 等），单行文本。 */
function systemsLine(peer) {
  const list = Array.isArray(peer?.systems) && peer.systems.length ? peer.systems : null;
  if (!list) return osLine(peer);
  return list
    .map((s) => {
      const label = [s.name, s.version].filter(Boolean).join(" ") || s.platform || "?";
      const extra = [s.kind === "wsl" ? "WSL" : "", s.distro, s.desktop, s.arch].filter(Boolean).join("/");
      return extra ? `${label} (${extra})` : label;
    })
    .join(" + ");
}

/**
 * 把对端的能力名片渲染成几行文本（mesh_peers 工具用）。
 * 渲染逻辑在 capabilities.js 里（可单测），这里只做转发。
 */
function capabilityLine(peer) {
  return describePeerCapabilities(peer);
}

/**
 * 按"机器名 / 实例 id / ip:port"查找对端，返回**所有**匹配。
 * 名字是用户手填的，可能重复，所以调用方必须处理多匹配的情况 ——
 * 随便挑一台会把任务派到错的机器上。
 */
function findPeersByName(discovery, name) {
  const q = String(name ?? "").trim();
  if (!q) return [];
  return discovery.peers().filter(
    (p) => p.machine === q || p.id === q || `${p.host}:${p.port}` === q,
  );
}

/**
 * 对端「收下了但没唤醒 agent」的入站状态。
 *
 * 这三种都不算投递失败（消息在收件箱里），但**用户会以为任务跑了** ——
 * 聊天窗口 @ 派发要把它们翻成一句人话（见 at-mention.js 的 buildAtPrompt）。
 */
const NOT_WOKEN_STATUS = new Set(["noted-only", "stored-only", "throttled"]);

/**
 * 在「同名时优先选唯一在线的那台」规则下解析一个派发目标。
 *
 * `/mesh/api/send`、`mesh_run` 和聊天窗口 @ 三条路共用同一套判断 —— 名字是
 * 用户手填的，可能重复，随便挑一台就会把任务派到错的机器上。
 *
 * @returns {{ peer: object } | { error: string }} 失败时 `error` 是给人看的中文原因。
 */
function resolvePeerTarget(discovery, name) {
  const matches = findPeersByName(discovery, name);
  if (matches.length === 0) return { error: `找不到机器 ${name}` };
  if (matches.length > 1) {
    // 重名时优先选**唯一在线**的那台：对端重启后 instanceId 变了，旧记录要等
    // keepMs 才过期，此时目标是明确的。只有"在线的也不止一台"才需要用户指定。
    const online = matches.filter((p) => p.online);
    if (online.length === 1) return { peer: online[0] };
    return { error: `名字 "${name}" 匹配到 ${matches.length} 台机器，请用 <ip>:<port> 指定` };
  }
  return { peer: matches[0] };
}

/**
 * 宿主替用户派发一条任务到某台机器（`/mesh/api/send` 与聊天窗口 @ 共用）。
 *
 * 与 `mesh_run` 的差别只在入口：这里不拼提示词、不做工具参数校验，只负责
 * 「先绑定会话键 → HTTP 派发 → 记流水」。绑定必须在 HTTP **之前**，因为对端
 * 可能先回执；失败也保留绑定（超时不等于没送到）。
 *
 * @param {object} deps 需要 discovery / config / outbound / threadState / onHistoryChange。
 * @param {object} input target、task、thread、originSession、noWake、newSession、workspace。
 * @returns {Promise<{ ok: boolean, id: string, error?: string, conflict?: string }>}
 */
async function dispatchTaskToPeer(
  { discovery, config, outbound, threadState, hostDispatched, onHistoryChange },
  input,
) {
  const target = input.target;
  // 按对端能力裁剪出站字段（老对端不认识 agent/session 字段）。
  const compat = outboundForPeer(target, input);
  input = compat.input;
  const id = input.id ? String(input.id) : `t-${randomBytes(6).toString("hex")}`;
  const payload = {
    id,
    from: `${machineOf(discovery)}/${safeUser()}`,
    fromMachine: machineOf(discovery),
    // 机器身份（权威）：机器名可改，nodeId 不可改。
    fromNodeId: discovery.instanceId,
    task: String(input.task ?? ""),
    thread: String(input.thread ?? ""),
    noWake: input.noWake === true,
    newSession: input.newSession === true,
    workspace: input.workspace ? String(input.workspace) : "",
    originSession: input.originSession ? String(input.originSession) : "",
    // ── 会话级寻址（camelCase 发送；入站同时接受 snake_case）──
    // fromSessionId：产生这条消息的会话（本机）
    // toSessionId：  要投递到的对端会话（没有就由对端按会话键决定）
    // fromTurnId：   产生消息的对话中的轮次（宿主给得出才带）
    ...(input.fromSessionId ? { fromSessionId: String(input.fromSessionId) } : {}),
    ...(input.toSessionId ? { toSessionId: String(input.toSessionId) } : {}),
    ...(input.fromTurnId !== undefined && input.fromTurnId !== "" ? { fromTurnId: String(input.fromTurnId) } : {}),
    // 人手动派发的（聊天窗口 @ / Mesh 面板「派发任务」）。
    // 对端据此跳过"太短 / 纯寒暄"闸门 —— 那道闸门是给 agent 互刷准备的，
    // 不是用来吞掉人敲的一句「看下磁盘」的。
    human: input.human === true,
    // 指定对端的哪个 agent。低版本对端会忽略这个字段（按它的默认 agent 处理），
    // 所以下面还要给发送方一个"对端版本低"的提示，不假装按 agent 路由成功。
    ...(String(input.toAgent ?? "").trim() ? { toAgent: String(input.toAgent).trim() } : {}),
    // 客户端回执：声明在回答哪条任务（对端据此精确认领 + 换回会话 id）。
    ...(String(input.answers ?? "").trim() ? { answers: String(input.answers).trim() } : {}),
    // 发送方元信息：版本 / agent 类型 / 主机。老对端忽略未知字段（纯增量）。
    // 客户端（CC/Codex）派发时由节点补上自己的 version/host，agentType 用客户端的。
    sender: buildSender({
      version: VERSION,
      agentType: input.senderAgentType || dshSurface(),
      // agent 身份：客户端派发用它的 stableId；本机 dsh 派发用 dsh 自己的 stableId
      // （= instanceId）。两者都不随改名变化。
      agentId: input.senderAgentId || discovery.instanceId,
      host: selfHost(),
      // 机器身份 = nodeId（持久 UUID，机器名可改、它不能改）。
      nodeId: discovery.instanceId,
    }),
  };
  // 没给 thread 就自己生成一个：没有 thread → 没有会话键 → 对端回执只能新开会话。
  if (!payload.thread) payload.thread = `ui-${id}`;

  const replyKey = conversationKey({ fromMachine: target.machine, thread: payload.thread });
  if (replyKey && payload.originSession) {
    if (pendingByConv.has(replyKey)) {
      return { ok: false, id, conflict: "pending", error: "此 thread 正在建立会话，请稍后重试" };
    }
    const previous = threadState.get(replyKey);
    if (previous?.sessionId && previous.sessionId !== payload.originSession) {
      return { ok: false, id, conflict: "bound", error: "该 thread 已绑定另一会话，请换一个 thread" };
    }
    threadState.set(replyKey, { ...previous, wakesAt: previous?.wakesAt ?? [], sessionId: payload.originSession });
    saveThreads(threadState);
    hostDispatched.set(payload.thread, Date.now());
    // 顺手清理过期条目，别让它无限增长
    for (const [thread, at] of hostDispatched) {
      if (Date.now() - at > 3600_000) hostDispatched.delete(thread);
    }
  }

  try {
    const r = await peerFetch(target, "/mesh/v1/task", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Dsh-Mesh-Token": currentSecret() },
      body: JSON.stringify(payload),
      timeoutMs: input.timeoutMs ?? config.requestTimeoutMs,
    });
    const rb = await r.json().catch(() => ({}));
    // 对端"收下了但没唤醒 agent"要能看出来。旧版本对端不回 status，
    // 这时只能当"已派发"（绝不倒过来假装失败 —— 送达是事实）。
    const notWoken = NOT_WOKEN_STATUS.has(String(rb?.status ?? ""))
      ? { status: String(rb.status), reason: String(rb?.routeDecision ?? "") }
      : null;
    // 对端第一次收到这台机器的活：它要点一次「允许」才执行（202）。
    // 这不是失败 —— 送达了，只是在等人。界面要能看出这个中间态。
    const pendingApproval = r.status === 202 && rb?.pendingApproval === true;
    // 对端版本低：名片里没有 agents[] 就说明它不认识 toAgent，任务会落到它的
    // 默认 agent。任务照发（未知字段会被忽略），但要把这件事说出来。
    const agentCompatNote = input.toAgent ? peerAgentSupportNote(target) : "";
    outbound.push({
      ...payload,
      toMachine: target.machine,
      // 对端机器身份（权威）：回执认领优先按 nodeId 匹配，机器名可改。
      toNodeId: String(target.id ?? ""),
      // 这条派发来自哪个本机 agent：空 = 本地 dsh（回执注入本地会话）；非空 =
      // 某个客户端（CC/Codex）经节点派发，回执要路由回那个客户端。
      fromAgent: String(input.fromAgent ?? "").trim() || "dsh:default",
      at: new Date().toISOString(),
      ok: r.ok,
      status: r.status,
      remoteStatus: pendingApproval ? "needs-approval" : (rb?.status ?? ""),
      ...(pendingApproval ? { noted: true, note: "等对端点一次「允许」" } : {}),
      ...(notWoken ? { noted: true, note: notWoken.reason } : {}),
      ...(agentCompatNote ? { agentCompatNote } : {}),
    });
    onHistoryChange?.();
    if (outbound.length > MAX_HISTORY) outbound.shift();
    if (!r.ok) {
      return {
        ok: false,
        id,
        status: r.status,
        error:
          String(rb?.error ?? `HTTP ${r.status}`) +
          (r.status === 403 ? "（对端开启了 requirePairing 且两端配对码不一致 —— 在「配对码」里对齐）" : ""),
      };
    }
    return {
      ok: true,
      id,
      status: r.status,
      noted: notWoken,
      pendingApproval,
      ...(agentCompatNote ? { agentCompatNote } : {}),
    };
  } catch (err) {
    outbound.push({
      ...payload,
      toMachine: target.machine,
      fromAgent: String(input.fromAgent ?? "").trim() || "dsh:default",
      at: new Date().toISOString(),
      ok: false,
      error: String(err?.message ?? err),
    });
    onHistoryChange?.();
    if (outbound.length > MAX_HISTORY) outbound.shift();
    return { ok: false, id, error: err?.name === "TimeoutError" ? "派发超时（对方可能仍在处理）" : String(err?.message ?? err) };
  }
}

/**
 * 聊天窗口 @ 设备：消息以 @机器名 开头时，把正文直接派发到那台机器。
 *
 * 与 `/mesh/api/send` 走同一份派发实现，只是入口不同：用户在 composer 里
 * 打 @、从菜单里选中在线设备，发送时就等于把这句正文交给了那台机器。
 * 识别规则与失败文案在 lib/at-mention.js（纯逻辑，单测覆盖）。
 *
 * 三条必须守住的边界：
 *   1. 只认**消息开头**的 @；正文中间的 @ 不自动派发（多半是"提到某台机器"）。
 *   2. 派发失败必须说出来，并且明确"没有在本机执行" —— 静默失败会让人以为
 *      任务已经在对面跑了，或者让 agent 顺手在本机把远端任务执行一遍。
 *   3. 同一条消息只派发一次：pre-step 在某些路径上会拿到同一批 claimed 消息，
 *      按 message.id 记账即可（改写后的正文里已经没有 @ 了，但重试路径拿到的
 *      仍是原始消息）。
 */
function registerAtMentions(
  ctx,
  { discovery, identity, config, outbound, threadState, hostDispatched, log, warn, onHistoryChange, meshSwitch, bridgeSocket = "" },
) {
  // 派发依赖集中一份：dispatchTaskToPeer 与 /mesh/api/send 用同一组入参。
  const deps = { discovery, config, outbound, threadState, hostDispatched, onHistoryChange };
  if (config.atDispatch === false) {
    log("聊天窗口 @ 派发已关闭（config.atDispatch = false）");
    return;
  }
  if (typeof ctx?.on !== "function") {
    log("聊天窗口 @ 派发未启用：本机 DSH 没有 agent/pre-step 事件");
    return;
  }

  /** 已派发过的消息 id（上限 200 条，只用来挡 pre-step 的重复投喂）。 */
  const handled = new Set();
  const markHandled = (id) => {
    if (!id) return;
    handled.add(id);
    if (handled.size > 200) handled.delete(handled.values().next().value);
  };

  /** 目前已知的机器名（含离线）：mention 必须先命中一个已知名字。 */
  const knownNames = () =>
    [...new Set([identity.name, ...discovery.peers().map((p) => String(p?.machine ?? "").trim())])].filter(Boolean);

  /**
   * 处理一条消息：认出开头的 @目标 → 派发 → 返回改写后的消息（没有目标时返回 null）。
   *
   * @returns {Promise<object|null>} 改写后的消息；null = 这条消息不需要动。
   */
  async function dispatchMessage(message, agent, signal) {
    const head = Array.isArray(message?.content) ? message.content[0] : undefined;
    if (!head || head.type !== "text" || typeof head.text !== "string") return null;
    const parsed = matchLeadingMentions(head.text, knownNames());
    if (parsed.mentions.length === 0) return null;
    if (message.id && handled.has(message.id)) return null;

    const originSession = agent?.session?.id ? String(agent.session.id) : "";
    const results = [];
    const body = parsed.body;
    for (const mention of parsed.mentions) {
      if (signal?.aborted) break;
      const mentionAgent = String(mention.agent ?? "").trim();
      if (!body) {
        results.push({ machine: mention.machine, agent: mentionAgent, error: "消息里只有 @ 设备名，没有正文" });
        continue;
      }
      // 本机（@本机/agent）：直接投递到本机节点的 agent 队列，免审批。
      if (String(mention.machine).toLowerCase() === String(identity.name).toLowerCase()) {
        if (!mentionAgent) {
          results.push({ machine: mention.machine, error: "派给本机要指定 agent（写成 @本机/CC_desktop 这种）" });
          continue;
        }
        // 桥接模式下 agent 注册在 daemon 里：currentAgents() 只有宿主自己注册的
        // dsh:default，客户端 agent（CC/Codex/Antigravity…）要用 daemon 快照
        // （localAgentView）。直接读 currentAgents() 会误报「本机没有 agent」。
        const hit = resolveLocalAgent(localAgentView(discovery, bridgeSocket), { agent: mentionAgent });
        if (!hit) {
          results.push({ machine: mention.machine, agent: mentionAgent, error: `本机没有 agent「${mentionAgent}」` });
          continue;
        }
        if (!nodeRuntime) {
          results.push({ machine: mention.machine, agent: mentionAgent, error: "本机节点未就绪（Mesh 面板可查看状态）" });
          continue;
        }
        const localId = `t-${randomBytes(6).toString("hex")}`;
        // 回执要回到**发起这条消息的会话**：记 session:<id>，节点侧注入回会话。
        setLocalRoute(localId, originSession ? `session:${originSession}` : "");
        // 客户端 agent（CC/Codex）没有 DSH 的会话上下文：必须把"回执给谁、
        // 用哪个 answers"写进任务正文，否则它只在本地回答，发起方永远等不到。
        const hint = replyHintFor(
          { id: localId, fromMachine: identity.name },
          { selfMachine: identity.name, originAgent: "dsh:default" },
        );
        const delivery = nodeRuntime.enqueue(hit.agentId, {
          id: localId,
          local: true,
          from: `${identity.name}/${safeUser()}`,
          fromMachine: identity.name,
          // 机器/agent/会话身份：与跨机任务保持同一套字段，回执不必靠猜。
          fromNodeId: discovery.instanceId,
          fromAgent: discovery.instanceId,
          fromAgentId: discovery.instanceId,
          fromSessionId: originSession,
          sender: buildSender({
            version: VERSION,
            agentType: dshSurface(),
            agentId: discovery.instanceId,
            host: selfHost(),
            nodeId: discovery.instanceId,
          }),
          task: `${body}${hint}`,
          thread: `at-${localId}`,
          toAgent: hit.agentId,
          human: true,
          receivedAt: new Date().toISOString(),
          status: "delivered-local",
        });
        results.push({ machine: mention.machine, agent: mentionAgent, id: localId, queued: delivery === "queued", local: true });
        continue;
      }
      const found = resolvePeerTarget(discovery, mention.machine);
      if (found.error) {
        results.push({ machine: mention.machine, agent: mentionAgent, error: found.error });
        continue;
      }
      const target = found.peer;
      if (String(target.machine) === identity.name) {
        results.push({ machine: target.machine, error: "这就是本机，不需要跨机派发" });
        continue;
      }
      if (!target.online) {
        results.push({
          machine: target.machine,
          error:
            orderedEndpoints(target).length === 0
              ? "这台机器当前离线，且没有已知地址"
              : "这台机器当前离线（心跳过期；组播被挡时常见，可先 mesh_scan 重扫）",
        });
        continue;
      }
      if (meshSwitch && meshSwitch.status().all) {
        results.push({ machine: target.machine, error: "本机 mesh 已全部关闭（局域网 + 互联网）" });
        continue;
      }
      const id = `t-${randomBytes(6).toString("hex")}`;
      const result = await dispatchTaskToPeer(deps, {
        id,
        target,
        task: body,
        // 每条 @ 派发各自一个 thread：回执落回这个会话，不同机器/不同条不串线。
        thread: `at-${id}`,
        originSession,
        // 交互式发送要等人：不能因为一条通道挂着就把用户这一轮卡满 20 秒。
        timeoutMs: Math.min(Number(config.requestTimeoutMs) || 8000, 8000),
        // 聊天窗口里的话是人敲的：对端不该用"太短/寒暄"闸门把它吞成「仅记录」。
        human: true,
        // @机器/agent 精确到对端的某个 agent；不写就交给对端默认 agent。
        ...(mentionAgent ? { toAgent: mentionAgent } : {}),
      });
      if (result.ok && result.noted) {
        results.push({
          machine: target.machine,
          agent: mentionAgent,
          id: result.id,
          note: result.noted.reason || result.noted.status || "对端没有唤醒 agent",
        });
      } else if (result.ok) {
        results.push({ machine: target.machine, id: result.id });
      } else {
        results.push({ machine: target.machine, error: result.error || "派发失败" });
      }
    }

    markHandled(message.id);
    const summary = results
      .map((r) => (r.id ? `${r.machine}（${r.id}）` : `${r.machine} 未派发：${r.error}`))
      .join("；");
    log(`聊天窗口 @ 派发：${summary}`);
    return {
      ...message,
      content: [{ type: "text", text: buildAtPrompt({ body, results }) }, ...message.content.slice(1)],
    };
  }

  ctx.on(
    "agent/pre-step",
    async ({ agent, messages, signal }, next) => {
      const decision = await next();
      if (!decision || decision.kind === "reject" || !Array.isArray(decision.messages)) return decision;
      let changed = false;
      const rewritten = [];
      for (const message of decision.messages) {
        if (message?.role !== "user" || message?.source?.kind !== "user") {
          rewritten.push(message);
          continue;
        }
        let replaced = null;
        try {
          replaced = await dispatchMessage(message, agent, signal);
        } catch (err) {
          // 派发出错不能让这一轮直接失败：消息原样放行，把原因留在日志里。
          warn(`聊天窗口 @ 派发出错（消息未改写）：${err?.message ?? err}`);
        }
        if (replaced) {
          rewritten.push(replaced);
          changed = true;
        } else {
          rewritten.push(message);
        }
      }
      return changed ? { ...decision, messages: rewritten } : decision;
    },
    { prepend: true },
  );
  log("聊天窗口 @ 设备已就绪（消息以 @机器名 开头时，发送即派发到那台机器）");
}

// ───────────────────────── 入站唤醒（自包含） ─────────────────────────

/**
 * 入站唤醒所需的官方服务。
 *
 * 这里刻意**不复用 @deepseek-ai/dsh-webhook**：那是个独立插件，桌面 profile 默认不启用，
 * 靠补丁替用户插一行会带来两个问题 ——
 *   1. 用户看到"装一个插件却多出两行"，困惑
 *   2. 万一它已经被启用（比如以后装了 GitHub webhook 插件），
 *      cordis 的 provide 遇到重名会直接抛错，且那是在它的构造函数里，本插件的安全网拦不住
 * 所以这里按官方 createWebhookSession 的做法自己走一遍，插件真正做到自包含。
 */
const WAKE_SERVICES = [
  "agents",
  "agentPresets",
  "permissionPresets",
  "sessionTitle",
  "workspaceRegistry",
  "agentDefaultModel",
];

/**
 * 入站任务该用哪个权限 preset。
 *
 * 默认两者完全一致（tailnet 与局域网功能同等级）。留出这个开关是因为信任
 * 边界不同 —— 进局域网要物理接入，进 tailnet 只要拿到授权码；而一旦进网，
 * 对方就能对你所有机器下 mesh_run。只想收紧互联网那一侧就填它。
 */
function permissionPresetFor(config, task) {
  if (task?.transport === "tsnet") return config.tsnetPermissionPreset || config.permissionPreset;
  return config.permissionPreset;
}

/** 探测服务是否齐备；齐了就置位 waker，入站任务才能真唤醒 agent。 */
function setupInbound(ctx, config, log, warn, waker) {
  ctx.inject(WAKE_SERVICES, (scoped) => {
    const missing = WAKE_SERVICES.filter((n) => {
      const svc = scoped[n] ?? scoped.get?.(n);
      return svc === undefined || svc === null;
    });
    if (missing.length > 0) {
      // 记下来，稍后写进任务记录，让对端能远程读到到底缺哪个服务
      waker.missing = missing;
      warn(`入站唤醒不可用（缺少服务 ${missing.join(", ")}）；任务仍会进收件箱，但不会自动开跑`);
      return;
    }
    waker.ready = true;
    waker.ctx = scoped;
    // 提前校验 preset，配错了在启动时就能看到，而不是等收到任务才失败
    try {
      scoped.permissionPresets.resolve(config.permissionPreset);
      const tsnetPreset = config.tsnetPermissionPreset || config.permissionPreset;
      if (tsnetPreset !== config.permissionPreset) scoped.permissionPresets.resolve(tsnetPreset);
      log(
        `入站唤醒已就绪（自包含实现，权限 preset=${config.permissionPreset}` +
          (tsnetPreset !== config.permissionPreset ? `，tailnet=${tsnetPreset}` : "，tailnet 同局域网") +
          "）",
      );
    } catch (err) {
      waker.ready = false;
      warn(`permissionPreset "${config.permissionPreset}" 无效，入站唤醒已停用：${err?.message ?? err}`);
    }
  });
}

/**
 * 建一个会话并让 agent 开跑 —— 等价于官方 webhook runtime 的 createWebhookSession，
 * 但用本插件自己的会话前缀，便于在会话列表里一眼认出来源。
 */
async function wakeAgent(waker, config, task, warn = () => {}) {
  const c = waker.ctx;
  const preset = await c.agentPresets.resolve(config.agentPreset);
  // standingKeyFor 不是所有 DSH 版本都有。
  //
  // 实测踩过：Android/Termux 那台报 "c.agentPresets.standingKeyFor is not a
  // function"，于是**所有入站任务永远 dispatch-failed**，而当时状态里只记了
  // status、没记原因，查了好几轮才定位。它是给 preset 取"常驻键"的；真正把
  // preset 挂到会话上的是后面的 mount()，所以缺失时跳过即可，不该让整条入站
  // 唤醒链断掉。
  if (typeof c.agentPresets.standingKeyFor === "function") {
    await c.agentPresets.standingKeyFor(preset.id);
  } else {
    warn(`本机 DSH 的 agentPresets 没有 standingKeyFor（版本较旧？），已跳过；继续尝试建会话`);
  }

  const sessionId = brandString(`mesh-${randomUUID()}`);
  const workspaceDir = resolveWorkspace(config, sessionId);
  const workspace = await c.workspaceRegistry.create(workspaceDir);
  // cwd 在 DSH 0.4 是 header 的硬字段：不能再用新版已不存在的 workspace.path。
  const cwd = workspaceCwdOf(c, workspace, workspaceDir);
  const selection = c.agentDefaultModel.currentSelection();

  const handle = await c.agents.create({
    sessionId,
    meta: { cwd, agentPreset: preset.id },
    agentOptions: {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    },
    setup: async (agentCtx) => {
      await c.agentPresets.mount(agentCtx, preset.id);
    },
  });

  let attached = false;
  try {
    await workspace.attachSession(sessionId);
    attached = true;
    c.permissionPresets.set(handle.agent.session, permissionPresetFor(config, task));
    c.sessionTitle.rename(handle.agent.session, `Mesh 任务 ${task.id.slice(0, 14)} ← ${task.from}`);
    handle.agent.followup(
      createUserMessage({
        content: [{ type: "text", text: buildPrompt(task) }],
        source: {
          kind: "webhook",
          provider: RULE_KIND,
          source: task.from,
          deliveryId: task.id,
          ruleId: RULE_ID,
          form: "notice",
          summary: `mesh task from ${task.from}`,
        },
      }),
    );
  } catch (err) {
    // 尽力回滚，别留下半个会话
    if (attached) {
      try {
        await workspace.detachSession(sessionId);
      } catch {
        /* 回滚失败不覆盖原始错误 */
      }
    }
    try {
      await handle.dispose();
    } catch {
      /* 同上 */
    }
    throw err;
  }
  return sessionId;
}

/**
 * 只建一个**空**会话（不注入任何提示、不启动一轮 agent），供「派发时预建会话」用。
 *
 * 为什么要预建：页面手动派发时，回执需要一个已存在的会话可以注入。只靠 UI 传
 * 当前会话 id 不够 —— 面板拿不到 selection 时那个 id 是空的，绑定就被整段跳过，
 * 回执只能新开一个会话（真机反馈「mac 没有预先生成会话」）。
 *
 * 为什么不直接复用 wakeAgent：那会在派发时就注入一条提示、立刻烧一轮 token。
 * 预建只需要「会话存在且可注入」，等回执真的回来了再让 agent 开跑。
 */
async function createIdleSession(waker, config, task, warn = () => {}, announce = null) {
  const c = waker.ctx;
  const preset = await c.agentPresets.resolve(config.agentPreset);
  if (typeof c.agentPresets.standingKeyFor === "function") {
    await c.agentPresets.standingKeyFor(preset.id);
  }
  const sessionId = brandString(`mesh-${randomUUID()}`);
  const workspaceDir = resolveWorkspace(config, sessionId);
  const workspace = await c.workspaceRegistry.create(workspaceDir);
  // cwd 在 DSH 0.4 是 header 的硬字段：不能再用新版已不存在的 workspace.path。
  const cwd = workspaceCwdOf(c, workspace, workspaceDir);
  const selection = c.agentDefaultModel.currentSelection();
  const handle = await c.agents.create({
    sessionId,
    meta: { cwd, agentPreset: preset.id },
    agentOptions: {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    },
    setup: async (agentCtx) => {
      await c.agentPresets.mount(agentCtx, preset.id);
    },
  });
  let attached = false;
  try {
    await workspace.attachSession(sessionId);
    attached = true;
    c.permissionPresets.set(handle.agent.session, permissionPresetFor(config, task));
    c.sessionTitle.rename(handle.agent.session, `Mesh 派发 ${String(task.thread || task.id).slice(0, 16)} → ${task.toMachine || "对端"}`);
    if (announce?.text) {
      // 消息必须可见，而可见的文字 agent 也读得到 —— DSH 的用户气泡是纯文本
      // 渲染（white-space: pre-wrap），没有 markdown/注释可以藏字；而
      // session.append 无论在建会话后还是 setup 里写，都会让 agent loop 跑起来
      // （setup 里写甚至会让 create 直接失败）。
      // 所以调用方在正文末尾拼一行极短说明：已派发、等待回执、无需在本机执行。
      // 少了这行，agent 会把原文当成本地任务直接执行（真机反馈）。
      handle.agent.followup(
        createUserMessage({ content: [{ type: "text", text: announce.text }], source: { kind: "user" } }),
      );
    }
  } catch (err) {
    if (attached) {
      try {
        await workspace.detachSession(sessionId);
      } catch {
        /* 回滚失败不覆盖原始错误 */
      }
    }
    try {
      await handle.dispose();
    } catch {
      /* 同上 */
    }
    throw err;
  }
  return sessionId;
}

/**
 * 把一条入站任务喂进一个**已存在但已结束**的会话，而不是新建一个。
 *
 * 为什么需要：`liveSession()` 看的是 DSH 内存里的 agent 注册表，重启 DSH 或
 * 会话空闲被回收之后，注册表里就没有它了 —— 哪怕磁盘上的对话记录完好无损。
 * 原来的做法是直接 `agents.create` 一个全新的 `mesh-<uuid>`，于是每重启一次，
 * 所有跨机对话线都在下一次回传时静默断开（上下文还在旧会话里，新会话从零开始）。
 *
 * DSH 本身支持按 id 从持久化日志恢复会话：`agents.resume({ resumeSessionId })`。
 * 这里就用它把旧会话接回来再注入。
 *
 * 失败（版本太旧没有 resume、会话记录被删、没配 sessionPersistence）时返回 null，
 * 由调用方回退到新建会话 —— 恢复是**尽力而为**，不能因为它挂了就让回传丢失。
 */
async function resumeAgent(waker, config, task, sessionId, warn = () => {}, promptText = "") {
  const c = waker.ctx;
  if (typeof c.agents?.resume !== "function") {
    warn("本机 DSH 的 agents 没有 resume，无法恢复已结束的会话；将新建会话");
    hostLogLine("warn", "resume 不可用：agents.resume 不是函数");
    return null;
  }
  const preset = await c.agentPresets.resolve(config.agentPreset);
  if (typeof c.agentPresets.standingKeyFor === "function") {
    await c.agentPresets.standingKeyFor(preset.id);
  }
  const selection = c.agentDefaultModel.currentSelection();
  const handle = await c.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    },
    setup: async (agentCtx) => {
      await c.agentPresets.mount(agentCtx, preset.id);
    },
  });
  try {
    c.permissionPresets.set(handle.agent.session, permissionPresetFor(config, task));
    // 恢复的会话**不重命名**：原标题承载着"这场对话原来是什么"，改掉就丢了这段历史。
    handle.agent.followup(
      createUserMessage({
        content: [{ type: "text", text: promptText || buildPrompt(task) }],
        source: {
          kind: "webhook",
          provider: RULE_KIND,
          source: task.from,
          deliveryId: task.id,
          ruleId: RULE_ID,
          form: "notice",
          summary: `mesh task from ${task.from} (resumed)`,
        },
      }),
    );
  } catch (err) {
    try {
      await handle.dispose();
    } catch {
      /* 回滚失败不覆盖原始错误 */
    }
    throw err;
  }
  return sessionId;
}

/**
 * 唤醒会话：能恢复就恢复，恢复不了才新建。
 *
 * 优先级是「接续旧上下文」高于「开一个干净的新会话」—— 后者会让用户丢掉
 * 整场对话的记忆，而这个 plugin 的全部价值就在于把上下文带过去。
 */
async function wakeAgentOrResume(waker, config, task, resumeSessionId, warn = () => {}) {
  if (resumeSessionId && task?.newSession !== true) {
    try {
      const resumed = await resumeAgent(waker, config, task, resumeSessionId, warn);
      if (resumed) return resumed;
    } catch (err) {
      // 恢复失败不该让这条回传丢掉：退回新建，并把原因记下来。
      warn(`恢复会话 ${String(resumeSessionId).slice(0, 20)}… 失败，改为新建：${err?.message ?? err}`);
      hostLogLine("warn", `恢复会话 ${resumeSessionId} 失败，改为新建：${err?.stack ?? err?.message ?? err}`);
    }
  }
  return wakeAgent(waker, config, task, warn);
}

function resolveWorkspace(config, sessionId) {
  if (config.workspaceRoot && isAbsolute(config.workspaceRoot)) return config.workspaceRoot;
  // 每个 profile 一个 mesh-receive-task 工作区：既按实例隔离，又不会按会话爆炸。
  const dir = receiveWorkspaceDir(meshRoot());
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    /* 交给 workspaceRegistry.create 报错 */
  }
  return dir;
}

/**
 * 取 Workspace 的主目录作为 session header 的 cwd。
 *
 * DSH 0.4.0-rc.2 起 Workspace 不再有 `.path`（目录由 environments 管）：
 * 读 `workspace.path` 得到 undefined → `agents.create({meta:{cwd:undefined}})` 写出的
 * session header 没有 cwd → 新 DSH 的 resumeObserved 会判它「session not found」，
 * 打开这些会话报「历史加载失败」。新 API 的 environments.mainDirectory 优先，
 * 老 DSH 回退 workspace.path，再不行就用我们传给 create 的目录。
 */
function workspaceCwdOf(c, workspace, fallback) {
  try {
    const envs = c && c.workspaceRegistry && c.workspaceRegistry.environments;
    if (envs && typeof envs.mainDirectory === "function" && workspace && workspace.defaultEnvironmentId) {
      const dir = envs.mainDirectory(workspace.defaultEnvironmentId);
      if (typeof dir === "string" && dir) return dir;
    }
  } catch {
    /* 新 API 不可用 → 回退 */
  }
  try {
    if (workspace && typeof workspace.path === "string" && workspace.path) return workspace.path;
  } catch {
    /* 旧 DSH 也没有 path 的场合 */
  }
  return fallback;
}


/**
 * 只值一条回执、不值得开一个 agent 会话的内容。
 *
 * 挡的是"礼貌性往返"：ping / ack / 收到 / 好的 / 谢谢…… 这类消息一旦被
 * 当成任务开跑，就会走完一整套探索 + 回派，而对端又会回一句 ack —— 循环
 * 就是这么起来的。注意这里只判"整条正文就是一个寒暄词"，不误伤正文本体。
 */
const NOTICE_ONLY = /^\s*(?:\[?(?:ping|pong|ack|ok|roger|hello|hi|hey)\]?|收到|好的|好|了解|明白|在吗|谢谢|多谢|辛苦了|确认|已阅)\s*[.!。！？~]*\s*$/i;

/**
 * 判断一条入站任务该不该唤醒 agent。
 *
 * `kind` 让调用方能区分"为什么被挡"：只有 `cap` 值得提示用户去提高上限，
 * 寒暄/冷却/过短都是正常拦截，不该打扰人。
 *
 * @param {(thread: string) => number} capFor 取该 thread 的生效上限（含用户手动提高的覆盖值）
 * @returns {{wake: true} | {wake: false, kind: string, reason: string}}
 */
function classifyInbound(task, threadState, config, now, capFor, { canInject = false, humanReply = false, isReply = false } = {}) {
  const body = String(task.task ?? "").trim();
  // 回执（包括本机 agent 的回执）是用户/发起方正在等的答案：内容闸门、
  // 唤醒上限、冷却都不该把它吞掉。它们防的是 agent 互刷 ping/ack，不是答案。
  const replyBypass = isReply === true;
  // 人手动派发的（聊天窗口 @ 设备 / 面板「派发任务」），以及**它们的回执**，
  // 不适用下面两道内容闸门：闸门是给 agent 互刷 ping/ack 用的，不是用来吞掉
  // 人敲的一句话（「看下磁盘」4 个字）或它的答案的。
  const humanTask = task.human === true;
  const bypassGates = humanTask || humanReply || replyBypass;

  // 1) 显式豁免：发送方声明"这条只回执，别开跑"
  //
  //    例外：这是**人发起的派发**的回执（humanReply）。人性的期待是"我 @ 了它、
  //    它会答"，而对端 agent 常把自己的结果也标成"回执"→ noWake → 被扣在收件箱
  //    （2026-10-30 真机：dshgo-dsh 的机器状态回报停在 noted-only，会话里看不到）。
  //    回执本身就是用户问题的答案，必须投递。
  if (task.noWake === true && !humanReply) return { wake: false, kind: "noWake", reason: "发送方标记 noWake" };

  // 2) 内容闸门：太短或纯寒暄
  const minChars = config.minTaskChars ?? 24;
  if (!bypassGates && body.length < minChars) {
    return { wake: false, kind: "short", reason: `正文仅 ${body.length} 字符 < minTaskChars(${minChars})` };
  }
  if (!bypassGates && NOTICE_ONLY.test(body)) return { wake: false, kind: "notice", reason: "纯寒暄/回执内容" };

  // 3) 限速：同一**会话**在滑动窗口内的自动唤醒次数（不是终身配额）
  //
  // 键用 conversationKey 而不是裸 thread：限速是按这个键记账的，两个来源用
  // 同名 thread 会互相误伤（对方刷它的 "deploy"，把你的 "deploy" 一起限掉）。
  const key = conversationKey(task);
  if (!key) return { wake: true }; // 没 thread 的一次性任务，不参与限速

  const st = threadState.get(key);
  if (!st) return { wake: true };

  const maxWakes = typeof capFor === "function" ? capFor(key) : config.maxWakesPerThread ?? 0;
  if (maxWakes > 0 && !replyBypass) {
    const windowMs = config.threadWindowMs ?? 3600000;
    const since = now - windowMs;
    const inWindow = (st.wakesAt ?? []).filter((t) => t > since).length;
    if (inWindow >= maxWakes) {
      const oldest = Math.min(...st.wakesAt.filter((t) => t > since));
      const freeIn = Math.max(0, Math.ceil((oldest + windowMs - now) / 1000));
      return {
        wake: false,
        kind: "cap",
        reason: `会话 ${key} 近 ${Math.round(windowMs / 60000)} 分钟内已唤醒 ${inWindow} 次（上限 ${maxWakes}），约 ${freeIn}s 后释放`,
      };
    }
  }

  // 4) 节流：同一会话两次唤醒之间的冷却，管突发
  //
  // **只在需要新建会话时生效**。注入已有会话是便宜的（不建会话、不放大成本），
  // 而冷却要防的"建会话风暴"已由 pendingByConv 的排队锁接管（突发只会建一个
  // 会话，其余排队后被排空进去）。所以能注入时空过冷却。
  //
  // 不改的话会出现实测到的问题：人在 20 秒内对同一场对话连发两条后续，
  // 第二条被静默吞掉（status='noted-only'、routeDecision=None）。
  // 失控互刷仍由会话级上限 maxWakesPerThread 挡住 —— 那才是它的职责。
  const cooldown = canInject || replyBypass ? 0 : (config.threadCooldownMs ?? 0);
  const lastWakeAt = st.wakesAt?.length ? Math.max(...st.wakesAt) : 0;
  if (cooldown > 0 && lastWakeAt && now - lastWakeAt < cooldown) {
    const wait = Math.ceil((cooldown - (now - lastWakeAt)) / 1000);
    return { wake: false, kind: "cooldown", reason: `会话 ${key} 冷却中，还需 ${wait}s` };
  }

  return { wake: true };
}

/**
 * 收到对端任务：会话键命中且会话仍活跃就复用，否则新建，
 * 最后才新建会话。复用是为了避免"每条消息都从零重新探索上下文"。
 */
/**
 * 新任务的 agent 路由：命中客户端就投递并返回 handled，否则交给调用方走 dsh。
 *
 * 兼容规则（与 lib/node/route-agent.js 一致）：
 *   · 不带 toAgent（低版本对端）→ 不处理，调用方走 dsh，行为不变；
 *   · 指定了本机没有的 agent → 404 + 候选，**不回落 dsh**（不猜）；
 *   · 命中客户端（CC/Codex）→ 进节点队列（push 直推 / poll 等待），不唤 dsh；
 *   · 命中 dsh → 不处理，走原唤醒路径。
 *
 * 两处共用：POST /mesh/v1/task 与面板「允许」之后补投（否则批准后的任务会绕过
 * agent 路由、被塞给 dsh）。
 */
function deliverToAgentIfTargeted(task, { log, onHistoryChange, selfMachine = "", selfNodeId = "" }) {
  if (!task?.toAgent || task.toAgent === "dsh:default") return { handled: false };
  const aliasMap = readJsonFile(join(sharedMeshRoot(), "agent-aliases.json")).data ?? {};
  const routed = resolveInboundAgent(applyAgentAliases(currentAgents(), aliasMap), { toAgent: task.toAgent });
  if (routed.target === "dsh") return { handled: false };
  if (routed.target === "none") {
    task.status = "rejected";
    task.routeDecision = `${routed.error}（候选：${routed.candidates.join("、") || "无"}）`;
    onHistoryChange?.();
    return {
      handled: true,
      status: 404,
      body: {
        ok: false,
        id: task.id,
        error: task.routeDecision,
        candidates: routed.candidates,
        hint: "指定了不存在的 agent；未执行，也未回落默认 agent",
      },
    };
  }
  if (!nodeRuntime) {
    task.status = "failed";
    task.routeDecision = `要交给 ${routed.agentId}，但节点运行时未就绪`;
    onHistoryChange?.();
    return { handled: true, status: 503, body: { ok: false, id: task.id, error: task.routeDecision } };
  }
  // 本机来源的任务（面板派发 / 本机 agent 互发）：登记回执路由，回执按
  // answers 回到发起会话或发起 agent；没有会话信息就置空，回执落到 dsh 时
  // 由节点唤醒会话投递（不丢）。
  const fromNodeId = String(task.fromNodeId ?? "").trim();
  const fromMachine = String(task.fromMachine ?? "").trim();
  const isLocalTask =
    (!fromNodeId && (!fromMachine || !selfMachine || fromMachine === selfMachine)) ||
    (!!selfNodeId && fromNodeId === selfNodeId);
  const originSession = String(task.fromSessionId ?? task.originSession ?? "").trim();
  const originAgent = String(task.fromAgent ?? task.fromAgentId ?? task.sender?.agentId ?? "").trim();
  if (isLocalTask && task.id) {
    setLocalRoute(String(task.id), localReplyRoute(originSession, originAgent, currentAgents()));
  }
  // 任务进了客户端 agent 的收件箱后，它没有上下文知道要回执给谁：
  // 把回执目标（peer + answers）写进正文，否则它只在本地回答。
  // 本机任务不知道发起 agent 时默认 dsh:default —— 即使进程重启丢了
  // localRoutes，回执也能靠这个 agent 落到 DSH 会话，而不是报"缺 agent"。
  const hintAgent = isLocalTask ? originAgent || "dsh:default" : "";
  const hint = replyHintFor(task, { selfMachine, originAgent: hintAgent });
  nodeRuntime.enqueue(routed.agentId, hint ? { ...task, task: `${task.task ?? ""}${hint}` } : task);
  task.status = "delivered-agent";
  task.routeDecision = routed.waitingUser
    ? `已投递给 ${routed.agentId}（L1 收件箱：需要对方主动拉取，不会自动执行）`
    : `已投递给 ${routed.agentId}`;
  onHistoryChange?.();
  log(`任务 ${task.id} 已按 agent 投递给 ${routed.agentId}`);
  return {
    handled: true,
    status: 200,
    body: { ok: true, id: task.id, status: task.status, routeDecision: task.routeDecision, waitingUser: routed.waitingUser },
  };
}

function handleInboundTask(ctx, task, inbound, config, log, warn, waker, threadState, capFor, throttled, onHistoryChange, outbound) {
  const now = Date.now();
  // ── 这条入站是「回执」还是「新任务」？ ──
  //
  // 判据见 approval.js 的 `replyClaim`：对端声明了 `answers` 就按 id 精确认领；
  // 没有声明时回退到"同机器同 thread 上最早一条未认领的派发"。**认领一次就
  // 落 `replyAt`**，所以同一 thread 的第 2 轮起不会再被当成回执（D-001 / #33）。
  // 是回执的话，提示词要明确禁止再回派，否则两边会互相回执形成循环
  // （2026-10-21 手动派发实测：一轮几十条）。
  let claimed = null;
  if (task?.thread || task?.answers) {
    const explicitReply = task.isReply === true;
    const explicitHumanReply = task.humanReply === true;
    claimed = replyClaim(outbound, task, now, config.replyWindowMs);
    task.isReply = !!claimed || explicitReply;
    // 人发起的派发（聊天窗口 @ / 面板手动派发）的回执：即使发送方标了 noWake，
    // 也要投递回会话 —— 那是用户等着的答案，不是可以静默丢掉的寒暄。
    task.humanReply = (task.isReply && claimed?.human === true) || explicitHumanReply;
    if (claimed && !claimed.replyAt) {
      claimed.replyAt = new Date(now).toISOString();
      onHistoryChange?.();
    }
  }
  const rec = inbound.find((t) => t.id === task.id);
  // 记下"回信地址"，与"本机用哪个会话处理"是两件事。对端可以 GET
  // /mesh/v1/tasks 读到它，调试时能看清结果该送回哪里。
  if (rec) rec.replyTo = replyTarget(task);

  // 回执路由：这条回执如果是某个客户端（CC/Codex）经节点派发的（outbound 记录
  // 里有 fromAgent），路由回那个客户端，**不唤醒本地 dsh 会话**。这是"谁派出去、
  // 回执回给谁"的命门 —— 桌面派的回桌面、CLI 派的回 CLI，绝不串线。
  if (task.isReply && claimed?.fromAgent && claimed.fromAgent !== "dsh:default" && task.localReply !== true) {
    if (nodeRuntime) {
      nodeRuntime.enqueue(claimed.fromAgent, task);
      if (rec) rec.routeDecision = `回执路由回客户端 ${claimed.fromAgent}`;
      log(`回执 ${task.id} 路由回客户端 ${claimed.fromAgent}`);
    } else {
      warn(`回执 ${task.id} 应路由回客户端 ${claimed.fromAgent}，但节点运行时未就绪，回执丢失`);
      if (rec) rec.routeDecision = `回执应回客户端 ${claimed.fromAgent}（节点未就绪，丢失）`;
    }
    return;
  }

  // 会话键：把发送方机器名揉进去，避免不同来源的同名 thread 撞车。
  // **必须在函数开头声明** —— 下面的 canInject 判断在闸门之前就要用到它。
  const key = conversationKey(task);

  /** 本机某个会话是否还活着且可注入；不可用返回 null。 */
  const liveSession = (sessionId) => {
    if (!sessionId) return null;
    try {
      const live = ctx.get?.("agents")?.get?.(sessionId);
      return live && typeof live.followup === "function" ? live : null;
    } catch {
      return null;
    }
  };

  // 闸门：先判断值不值得开跑，再决定走哪条路径
  // 先判断"能不能注入已有会话"：能的话冷却不适用（见 classifyInbound 的说明）
  // 发送方**显式指定**了要投递到的会话（toSessionId）：只要那个会话还活着就用它，
  // 这比"按会话键猜"更精确（对端明确知道要进哪个对话）。
  const explicitSession = String(task.toSessionId ?? "").trim();
  const explicitLive = explicitSession ? !!liveSession(explicitSession) : false;
  // 指定了会话就**以它为准**（即使当前不在内存）：后续 wakeAgentOrResume 会
  // 按 id 从磁盘恢复。之前只在 live 时才认，于是"指定回某个已空闲会话"永远
  // 落不到那个会话上 —— 回执就断了。
  const knownSessionId = explicitSession || (key ? (threadState.get(key)?.sessionId ?? "") : "");
  if (explicitSession && !explicitLive && rec) {
    rec.routeDecision = `指定的会话 ${explicitSession} 当前不在内存，将尝试恢复`;
  }
  // 发送方显式要求新起会话时，"能注入"对它是无效的 —— 它就是要一个新的。
  // 冷却对它照常生效（因为确实要建会话）。
  const canInject = task.newSession !== true && !!liveSession(knownSessionId);

  if (task.noWake === true && task.humanReply === true) {
    log(`任务 ${task.id} 标了 noWake，但它是人发起派发的回执：照常投递到会话`);
  }
  const verdict = classifyInbound(task, threadState, config, now, capFor, { canInject, humanReply: task.humanReply === true, isReply: task.isReply === true });
  if (!verdict.wake) {
    if (rec) {
      rec.status = verdict.kind === "cap" ? "throttled" : "noted-only";
      onHistoryChange?.();
      // 原因必须写出来。之前这里什么都不记，于是 status='noted-only' 时
      // routeDecision 是 None —— 看不出为什么没处理，又回到"只能靠猜"的老路
      rec.routeDecision = `未唤醒：${verdict.reason}`;
    }
    // 只有"撞上限"值得提示用户去提高上限；寒暄/冷却/过短都是正常拦截
    if (verdict.kind === "cap") {
      const k = String(task.thread || "").trim();
      const entry = throttled.get(k) ?? { taskIds: [], firstAt: now, lastAt: now, cap: capFor(key), key };
      // The ledger and the cap override are keyed by conversationKey (machine +
      // thread), not by the bare thread label the UI displays. Remember it so
      // "/mesh/api/throttle/raise" can write the override under the right key.
      entry.key = key || entry.key || "";
      entry.taskIds.push(task.id);
      entry.lastAt = now;
      entry.cap = capFor(entry.key || k);
      throttled.set(k, entry);
      warn(`任务 ${task.id} 因限速未唤醒（${verdict.reason}）；可在 Mesh 页面提高 ${k} 的上限`);
    } else {
      log(`任务 ${task.id} 仅入箱未唤醒（${verdict.reason}）`);
    }
    return;
  }

  // 放行了：这个 thread 不再处于"被限速"状态
  if (task.thread && throttled.has(String(task.thread).trim())) throttled.delete(String(task.thread).trim());

  // 注：会话键 key 已提到函数开头声明 —— 它现在被闸门之前的 canInject 判断用到，
  // 留在原位会形成 TDZ（const 在声明前使用 → ReferenceError，而且会被入站处理的
  // try/catch 吞掉，任务永远停在 accepted，属于静默失败）。
  /**
   * 记一次唤醒：追加时间戳并剪掉窗口外的旧记录，然后落盘。
   * 只留窗口内的点，账本不会无限增长。
   */
  const noteWake = () => {
    if (!key) return;
    const windowMs = config.threadWindowMs ?? 3600000;
    const st = threadState.get(key) ?? { wakesAt: [], sessionId: "" };
    const cutoff = now - windowMs;
    st.wakesAt = [...st.wakesAt.filter((t) => t > cutoff), now];
    threadState.set(key, st);
    saveThreads(threadState);
  };

  /**
   * 记下"这个会话正在回答哪条入站任务"。worker 会话回派时带上 `answers`，
   * 对端就能按 id 精确认领，不必猜（D-001 / issue #33）。
   *
   * 只记**任务型**入站：回执被注入某个会话之后，那个会话接着发出的东西是新的
   * 请求（同一 thread 的第 2 轮），标记必须清掉，否则发起端自己的第二轮会被
   * 对端当成回执吞掉 —— 那正是这个缺陷的另一半。
   */
  const noteAnswering = (sessionId) => {
    if (!key) return;
    const st = threadState.get(key) ?? { wakesAt: [], sessionId: "" };
    st.sessionId = String(sessionId);
    if (task.isReply === true) delete st.answering;
    else st.answering = { id: task.id, sessionId: String(sessionId), at: now };
    threadState.set(key, st);
    saveThreads(threadState);
  };

  /**
   * 把一个任务注入本机某个仍在运行的会话。
   *
   * 泛化成收 targetTask/targetRec（而不是闭包捕外层 task），因为排空队列时要
   * 把**排队中的那些**消息依次注入同一个会话。
   */
  const injectTaskInto = (sessionId, targetTask, targetRec, status, label) => {
    const live = liveSession(sessionId);
    if (!live) return false;
    try {
      live.followup(
        createUserMessage({
          content: [{ type: "text", text: buildPrompt(targetTask) }],
          source: {
            kind: "webhook",
            provider: RULE_KIND,
            source: targetTask.from,
            deliveryId: targetTask.id,
            ruleId: RULE_ID,
            form: "notice",
          },
        }),
      );
      if (targetRec) {
        targetRec.status = status;
        onHistoryChange?.();
        // 决策留痕：对端可以 GET /mesh/v1/tasks 读到"为什么这么路由"。
        // 没有这个，出问题时只能靠猜（dispatchError 那次就是这么加的）。
        targetRec.routeDecision = `${label} ${sessionId}（会话键 ${conversationKey(targetTask) || "无"}）`;
      }
      if (targetTask === task) noteWake();
      log(`任务 ${targetTask.id} 已注入${label} ${sessionId}`);
      return true;
    } catch (err) {
      warn(`注入${label} ${sessionId} 失败: ${err?.message ?? err}`);
      return false;
    }
  };

  /** 复用已有会话的简写（针对当前这条消息） */
  const injectInto = (sessionId, status, label) => injectTaskInto(sessionId, task, rec, status, `复用${label}`);

  // 路径 A：同 thread 已有活跃会话 → 复用它，保持上下文连续
  // 除非发送方显式要求新起会话（task.newSession），此时跳过复用直接建新的
  if (task.newSession !== true) {
    const direct = explicitLive ? explicitSession : "";
    const known = direct || (key ? threadState.get(key)?.sessionId : "");
    if (known && injectInto(known, direct ? "injected-explicit-session" : "injected-thread-session", direct ? "指定会话" : "同 thread 会话")) {
      noteAnswering(known);
      return;
    }
  }

  // 路径 B 已移除 —— 原来这里是拿 `task.originSession` 去本机找活跃会话。
  //
  // 那是个**设计错误**：originSession 是**发送方**的 session id，那台机器上的
  // 会话在本机根本不存在，所以这个分支永远返回 false。它不只是死代码，还会
  // 误导人以为"可以复用对方的会话"。
  //
  // 它的正确语义是**回信地址**：结果要送回发送方的哪个会话。那件事由回派的
  // payload 承担，跟"本机用哪个会话处理"没有关系。

  // 路径 C：都没有 → 新建会话
  if (!waker?.ready) {
    if (rec) {
      rec.status = "stored-only";
      onHistoryChange?.();
      rec.routeDecision = key ? `无法新建会话（会话键 ${key}）` : "无法新建会话（无会话键）";
      // 记下原因，让对端能远程读到（GET /mesh/v1/tasks）。一台没有界面或
      // 日志访问权的机器（比如 Android/Termux）出问题，否则只能靠猜。
      rec.dispatchError = waker?.missing?.length ? `唤醒所需服务缺失：${waker.missing.join(", ")}` : "唤醒能力不可用";
    }
    warn(`任务 ${task.id} 已入收件箱，但唤醒能力不可用，未开跑`);
    return;
  }
  // ── 同一会话键的并发保护 + 背压 ──
  //
  // 建会话是异步的，两条同键消息几乎同时到达时，第二条查 threadState 仍查不到
  // （第一条还没落库），于是也去建会话 → **同一场对话被建出两个 session**。
  // 这里占位：第一条建会话期间把键占住，后来的排队等它，建好后按到达顺序排空。
  if (key) {
    const pending = pendingByConv.get(key);
    if (pending) {
      if (pending.length >= MAX_PENDING_PER_CONV) {
        // 背压：明确回"忙"，而不是无脑排队让对方以为已受理
        if (rec) {
          rec.status = "busy";
          onHistoryChange?.();
          rec.routeDecision = `会话 ${key} 积压 ${pending.length} 条（上限 ${MAX_PENDING_PER_CONV}），已背压`;
        }
        warn(`任务 ${task.id} 被背压：会话 ${key} 积压已达上限 ${MAX_PENDING_PER_CONV}`);
        return;
      }
      pending.push({ task, rec });
      if (rec) {
        rec.status = "queued-for-session";
        onHistoryChange?.();
        rec.routeDecision = `会话 ${key} 正在建会话，已排队（队内第 ${pending.length} 条）`;
      }
      log(`任务 ${task.id} 排队等待会话 ${key} 建立`);
      return;
    }
    pendingByConv.set(key, []);
  }

  noteWake();
  // 走到这里说明「能注入」不成立。若这个键绑过会话，先试着把它**恢复**回来
  // （重启 DSH / 会话被回收后，记录还在磁盘，注册表里却没有了），
  // 恢复不了再新建 —— 见 wakeAgentOrResume。
  wakeAgentOrResume(waker, config, task, knownSessionId, warn)
    .then((sessionId) => {
      if (rec) {
        rec.status = "dispatched";
        onHistoryChange?.();
        // 三分支文案要互斥：恢复成功时不能再挂「首次出现，或原会话已结束」——
        // 那句话正好与事实相反（实测时读出来自相矛盾）。
        const resumed = sessionId === knownSessionId;
        const why = resumed
          ? "重启或会话被回收后接回原上下文"
          : task.newSession === true
            ? "发送方显式要求新会话"
            : "首次出现，或原会话已结束";
        rec.routeDecision = key
          ? `${resumed ? "恢复了已结束的会话" : "新建会话"}并绑定会话键 ${key}（${why}）`
          : "新建会话（无会话键，一次性任务，用完不绑定）";
      }
      if (key) noteAnswering(sessionId);
      log(`任务 ${task.id} 已派发，会话 ${String(sessionId).slice(0, 20)}…`);

      // 排空队列：排队那些消息和第一条属于同一场对话，按到达顺序注入同一个会话
      const queued = pendingByConv.get(key) ?? [];
      pendingByConv.delete(key);
      let drained = 0;
      for (const item of queued) {
        if (!injectTaskInto(sessionId, item.task, item.rec, "injected-queued", "排队消息注入")) break;
        drained += 1;
      }
      if (queued.length > 0) log(`会话 ${key} 建好后注入 ${drained}/${queued.length} 条排队消息`);
      // 注不进去的（会话可能已结束）不能无声消失，明确标出来
      for (const item of queued.slice(drained)) {
        if (item.rec) {
          item.rec.status = "queued-lost";
          onHistoryChange?.();
          item.rec.routeDecision = `会话 ${key} 建好后已不可注入（会话可能已结束）`;
        }
      }
    })
    .catch((err) => {
      // 建会话失败必须释放占位，否则同键的后续消息会被永久卡在队列里
      if (key) pendingByConv.delete(key);
      if (rec) {
        rec.status = "dispatch-failed";
        onHistoryChange?.();
        // 同上：原因必须随任务记录一起能被远端读到
        rec.dispatchError = String(err?.message ?? err);
        rec.routeDecision = `${key ? `新建会话（会话键 ${key}）` : "新建会话（无会话键，一次性任务）"} → 失败`;
      }
      warn(`派发任务 ${task.id} 失败: ${err?.message ?? err}`);
    });
}

// ───────────────────────── 主动发现与保活 ─────────────────────────

/** 端点的稳定 key：`lan` / `tsnet:<通道 id>`（兼容旧端点的 `tsnet`）。 */
function endpointKeyOf(ep) {
  return String(ep?.channel ?? ep?.transport ?? "lan");
}

/**
 * 按端点健康**逐个失败切换**地发一个请求。
 *
 * 这是"多条通道绑一台设备"的实际收益：局域网不通就走某条 tailnet，一条
 * tailnet 不通还可以走另一条。以前只看 `peer.transport`（最后探测到的那个），
 * 一条通道坏掉整个对端就不可达。
 *
 * 只有**网络层失败**才切换通道：HTTP 4xx/5xx 说明端点本身是通的，换一条也
 * 一样，不该白试一遍、更不该把好端点的健康记录打坏。
 *
 * 顺带承担一半的"主动健康探测"：真正发过请求就是最好的探针，成功刷新该端点、
 * 失败累计到阈值就把它打进冷却，之后排序自然把它排到最后。
 */
async function peerFetch(peer, path, opts = {}) {
  const { timeoutMs = 20000, ...rest } = opts;
  const all = orderedEndpoints(peer);
  if (all.length === 0) throw new Error(`对端 ${peer?.machine ?? "?"} 没有任何已知通道`);

  // 一键关闭掉的路径不许用于出站。
  // 宁可明确说"这条通道关了"，也不要让它退化成"所有通道都失败" —— 后者会让
  // 用户以为对端掉线了，实际是本机自己关的（这类误判在这个项目里踩过）。
  const eps = all.filter((ep) => (ep.transport === "tsnet" ? transportGate.internet : transportGate.lan));
  // (`ws` and `hub` are both lan-scoped: same network, different framing.)
  // (`ws` is a lan-scoped transport: same host, same port, different framing.)
  if (eps.length === 0) {
    const closed = new Set();
    for (const ep of all) {
      const transport = ep.transport === "tsnet" ? "internet" : "lan";
      if (!transportGate[transport]) closed.add(transport === "internet" ? "互联网 mesh" : "局域网 mesh");
    }
    throw new Error(
      `本机已关闭${[...closed].join("、")}，对端 ${peer?.machine ?? "?"} 没有可用通道。` +
        "可在 Mesh 面板「连接 → 一键关闭」里打开后重试。",
    );
  }

  const failures = [];
  for (const ep of eps) {
    // URL 必须**按这一条端点**现拼，不能由调用方用 peer.host/peer.port 预先拼好。
    //
    // peer.host/port 只是"当前选中端点"的投影值：当一个端点都不算 alive 时
    // （全在冷却、或还没验证过），投影出来是空串和 0，于是会拼出
    // `http://:0/mesh/v1/hello` —— 端点明明选对了，URL 却是坏的。
    // 实测就是这个报错：`Get "http://:0/mesh/v1/hello": lookup : no such host`。
    if (!ep.host || !ep.port) {
      failures.push(`${endpointKeyOf(ep)} 端点地址不完整（${ep.host}:${ep.port}）`);
      continue;
    }
    const url = `http://${ep.host}:${ep.port}${path}`;
    const started = Date.now();
    try {
      const res =
        ep.transport === "tsnet"
          ? await fetchViaTailnet(ep, url, { ...rest, timeoutMs })
          : ep.transport === "ws"
            ? await fetchViaMeshWs(ep, url, { ...rest, timeoutMs })
            : ep.transport === "hub"
              ? await fetchViaHub(ep, url, { ...rest, timeoutMs })
              : await fetchViaLan(ep, url, { ...rest, timeoutMs });
      activeDiscovery?.markEndpoint(peer.id, endpointKeyOf(ep), { ok: true, rttMs: Date.now() - started });
      return res;
    } catch (err) {
      failures.push(`${endpointKeyOf(ep)}(${ep.host}:${ep.port}) ${err?.message ?? err}`);
      activeDiscovery?.markEndpoint(peer.id, endpointKeyOf(ep), { ok: false });
    }
  }
  throw new Error(`所有通道都失败 —— ${failures.join("；")}`);
}

/** 局域网直连。 */
async function fetchViaLan(ep, url, opts = {}) {
  const { timeoutMs = 20000, ...rest } = opts;
  return fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
}

/**
 * 经 sidecar 的用户态隧道出去。
 * 宿主机没有 TUN 设备，`fetch("http://100.x.y.z:...")` 会直接 ENETUNREACH。
 *
 * 出口选择：
 *   · 端点带通道（`tsnet:<id>`）→ 优先走那条通道的 sidecar；它不可用时再依次
 *     试其它通道（IP 本来就属于哪条 tailnet 是连通性说的，不必猜）。
 *   · 端点没有通道（对端名片里报来的候选地址）→ 依次试所有通道。
 *
 * 多条 tailnet 可能有重叠的 100.x 网段，所以"试"是唯一可靠的做法；失败的
 * 通道不会留下状态（真实健康记录由调用方 markEndpoint 写）。
 */
async function fetchViaTailnet(ep, url, opts = {}) {
  const key = endpointKeyOf(ep);
  const wantId = key.startsWith("tsnet:") ? key.slice("tsnet:".length) : "";
  const wanted = wantId ? tailnetNodes.get(wantId) : null;
  const candidates = [];
  if (wanted && wanted.phase === "running") candidates.push(wanted);
  for (const node of runningTailnetNodes()) {
    if (!candidates.includes(node)) candidates.push(node);
  }
  if (candidates.length === 0) throw new Error("tailnet 节点尚未启动");
  let lastErr = null;
  for (const node of candidates) {
    try {
      return await tailnetFetch(node, url, opts);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("没有可用的 tailnet 通道");
}

/**
 * 借每条 tailnet 通道的 sidecar 节点表做第二轮探测。
 *
 * 与局域网扫描刻意保持同构：拿候选地址 → 探 /mesh/v1/health → 自述记录进
 * 同一个注册表。区别是：候选地址来自 tailnet，请求必须走对应的 sidecar 隧道，
 * 且**每条通道各扫一遍** —— 一台设备可能在多个 tailnet 里，每个 tailnet 给的
 * 地址不同，端点要按通道分别记录。
 *
 * @param channelId 只扫某一条通道；省略 = 所有在跑的通道
 */
async function scanTailnet({ discovery, config, log, reason, ports, channelId = "" }) {
  // 互联网 mesh 被一键关闭时一律不扫：sidecar 已经停了，扫也只会报一堆
  // "节点未启动"，反而像故障。
  if (!transportGate.internet) return { scanned: 0, found: 0, channels: [], closed: true };
  const nodes = runningTailnetNodes().filter((n) => !channelId || n.channelKey === channelId);
  if (nodes.length === 0) return { scanned: 0, found: 0, channels: [] };

  // tailnet 上没有"端口先验"，但同机单实例 + 默认端口是常态，命中率很高。
  const targetPorts = [...new Set([...ports, MESH_DEFAULT_PORT])].filter((p) => Number(p) > 0);
  const probeIntervalMs = Math.max(config.pingIntervalMs, config.tsnetProbeIntervalMs ?? 60000);
  const perChannel = [];

  await Promise.all(
    nodes.map(async (node) => {
      const channel = `tsnet:${node.channelKey}`;
      const summary = { id: node.channelKey, label: node.label, scanned: 0, found: 0, error: "" };
      perChannel.push(summary);

      let peers;
      try {
        peers = await node.peersRemote();
      } catch (err) {
        summary.error = String(err?.message ?? err);
        log(`${reason}(${node.label}): 取节点表失败 —— ${summary.error}`);
        return;
      }

      // 只看在线且有 IPv4 的；自己不在 Peer 列表里，不用排除。
      const candidates = peers.filter((p) => p.online && p.ipv4);
      summary.scanned = candidates.length * targetPorts.length;
      if (candidates.length === 0) return;

      let found = 0;
      let added = 0;
      await Promise.all(
        candidates.flatMap((p) =>
          targetPorts.map(async (tp) => {
            try {
              const started = Date.now();
              const res = await tailnetFetch(node, `http://${p.ipv4}:${tp}/mesh/v1/health`, {
                timeoutMs: Math.min(4000, config.requestTimeoutMs),
              });
              if (!res.ok) return;
              const body = await res.json();
              if (body?.app !== "dsh-mesh" || !body.id) return;
              found += 1;
              // 强制记 tailnet IP：对端自述的 host 是它的局域网地址，跨互联网不可达。
              // 通道 key 必须带上：同一台设备可能同时出现在多条 tailnet 里，
              // 不区分就会互相覆盖，一条通道断了另一条也跟着消失。
              // 同时带上探测间隔与 RTT —— 漏了 interval 会让这条通道按默认 TTL(20s)
              // 判活，而它 60s 才探一次，于是探完 20 秒就"死了"、整台设备假离线。
              // 实测踩过：ok=4 fail=0 rtt=473ms 却显示 online=False。
              if (
                discovery.note(body, p.ipv4, {
                  transport: "tsnet",
                  channel,
                  port: tp,
                  rttMs: Date.now() - started,
                  probeIntervalMs,
                })
              )
                added += 1;
            } catch {
              /* 该地址上没有 DSH 节点，或端口没开 —— 正常情况，不打扰用户 */
            }
          }),
        ),
      );

      summary.found = found;
      if (found > 0) log(`${reason}(${node.label}): 命中 ${found} 台（新登记 ${added}）`);
    }),
  );

  const found = perChannel.reduce((n, c) => n + c.found, 0);
  const scanned = perChannel.reduce((n, c) => n + c.scanned, 0);
  return { scanned, found, channels: perChannel };
}

/**
 * 扫描要探的端口列表。
 *
 * 手动扫描和周期扫描**必须共用这一份**：手动扫描曾经硬编码成
 * [本机端口, 默认端口]，漏掉了 scanPorts —— 于是对端跑在非默认端口时
 * （同机多实例、或端口被占用退回随机端口），只有启动扫描能找到它，
 * 用户点「扫描 tailnet」反而找不到，看起来像功能坏了。
 * 局域网路径也一样需要它，所以做成共用的一个来源。
 */
function scanPortList(discovery, config) {
  return [...new Set([discovery.port, MESH_DEFAULT_PORT, ...(config.scanPorts ?? [])])].filter((p) => Number(p) > 0);
}

/**
 * 生效的手动对端列表：插件配置里的 `manualPeers` 与 state.json 里的并集。
 *
 * 配置是"部署方钉死"，state 是"界面上手动加的"；两者都要探测，地址统一
 * 规范化成 `host:port`（解析/去重在 peer-address.js，单独可测）。
 */
function manualPeerList(config) {
  const fromConfig = Array.isArray(config?.manualPeers) ? config.manualPeers : [];
  const fromState = loadState().manualPeers;
  return normalizePeerList([...fromConfig, ...(Array.isArray(fromState) ? fromState : [])]);
}

/**
 * 探测用户手填的对端（手动添加的 ip:port，含 ssh 转发的本地端口）。
 *
 * 与网段扫描的关键区别：**登记时用用户填的端口**，不用对端自报的 `port`。
 * 隧道场景里对端自报的是它自己监听的端口（例如 45917），而从本机看过去，
 * 那条连接落在本地转发口（例如 45931）上——用自报端口会把发送指向错误的位置。
 *
 * 探测成功即走 `discovery.note()`；之后由 pingKnownPeers 按该端点的 host/port
 * 保活，不再依赖这里重复探测。
 */
async function probeManualPeers({ discovery, config, log }) {
  const list = manualPeerList(config);
  if (list.length === 0) return { probed: 0, found: 0 };
  const timeoutMs = Math.max(800, Number(config.scanTimeoutMs) || 800);
  let found = 0;
  await Promise.all(
    list.map(async (key) => {
      const target = parsePeerAddress(key);
      if (!target) return;
      try {
        const res = await fetch(`http://${target.host}:${target.port}/mesh/v1/health`, {
          signal: AbortSignal.timeout(timeoutMs),
          headers: { accept: "application/json" },
        });
        if (!res.ok) return;
        const body = await res.json();
        if (!body || body.app !== "dsh-mesh" || !body.id) return;
        discovery.note(body, target.host, {
          transport: "lan",
          port: target.port,
          rttMs: 0,
          probeIntervalMs: config.pingIntervalMs,
        });
        found += 1;
      } catch {
        /* 单个地址不通不影响其它对端；它会在下一轮重试 */
      }
    }),
  );
  if (found > 0 && found < list.length) log(`手动对端：${found}/${list.length} 台在线`);
  return { probed: list.length, found };
}

/**
 * 扫本网段的固定端口，命中即登记为对端。
 * 这是"组播被挡时"的兜底路径，也是首次连接最快的方式。
 * tailnet 是并行的第二条路径，见 scanTailnet。
 */
async function runScan({ discovery, config, log, warn, signal, reason = "扫描", ranges = undefined }) {
  const port = discovery.port;
  if (!port) return { scanned: 0, found: 0 };
  // 手动指定网段（ranges）只扫该网段；配置里的 scanRanges 是"额外网段"，仍带本机网段。
  const explicit = Array.isArray(ranges) && ranges.length > 0;
  const addresses = candidateAddresses(explicit ? ranges : (config.scanRanges ?? []), explicit ? 1024 : 2048, { includeLocal: !explicit });
  const ports = scanPortList(discovery, config);
  let lanFound = 0;

  // 局域网 mesh 一键关闭后不再发任何探测包（这是一条真实的出网行为，
  // 不能因为"只是扫描"就留着）。tailnet 那半段仍按各自的开关决定。
  if (!transportGate.lan) {
    log(`${reason}: 局域网 mesh 已关闭，只扫互联网通道`);
    const tailOnly = await scanTailnet({ discovery, config, log, reason, ports });
    return { scanned: tailOnly.scanned, found: tailOnly.found, lan: false, tailnet: tailOnly };
  }

  if (addresses.length === 0) {
    warn(`${reason}: 没有可扫描的地址（检查 scanRanges 是否合法 / 网卡是否存在）`);
  }
  if (addresses.length > 0) {
    log(`${reason}: 探测 ${addresses.length} 个地址的 ${ports.join("/")} 端口…`);
    const started = Date.now();
    const found = await scanForPeers({
      ports,
      addresses,
      timeoutMs: config.scanTimeoutMs,
      concurrency: config.scanConcurrency,
      signal,
    });

    let added = 0;
    for (const rec of found) {
      if (discovery.note(rec, rec.sourceAddress)) added += 1;
    }
    const elapsed = Date.now() - started;
    if (found.length > 0) {
      log(`${reason}完成: 命中 ${found.length} 台（新登记 ${added}），耗时 ${elapsed}ms → ${found.map((r) => r.machine).join(", ")}`);
    } else {
      log(`${reason}完成: 未命中，耗时 ${elapsed}ms`);
    }
    lanFound = found.length;
  }

  // 手动添加的对端（含 ssh 转发口）每轮重探一次：隧道重连、对端换端口后，
  // 它们不会像局域网机器那样自己广播回来，只能靠这里续上。
  const manual = await probeManualPeers({ discovery, config, log });

  const tail = await scanTailnet({ discovery, config, log, reason, ports });
  return {
    scanned: addresses.length + tail.scanned,
    found: lanFound + tail.found + manual.found,
    manual,
    tailnet: tail,
  };
}

/**
 * 定期 ping 已知对端。
 * 这条让"发现"不再依赖组播：即使组播完全不通，只要扫描见过一次，
 * 之后就能靠 ping 维持在线状态、并在对方重启换端口后重新对齐。
 */
async function pingKnownPeers({ discovery, config, warn }) {
  const peers = discovery.peers();
  if (peers.length === 0) return;
  const now = Date.now();

  await Promise.all(
    peers.map(async (p) => {
      const endpoints = Array.isArray(p.endpoints) ? p.endpoints : [];
      if (endpoints.length === 0) return;

      // 每条通道都要探，但**节奏不同**。
      //
      // 最初按"局域网通就不探 tailnet"做（省 DERP 流量和用户态网络栈开销），
      // 但那样备选通道永远是「未探测」状态 —— 而**没验证过的备份不算备份**：
      // 等真需要时才发现不通就晚了。所以改成：局域网按 pingIntervalMs 常规保活，
      // tailnet 按 tsnetProbeIntervalMs（默认 60s）低频验证；另外**还没探通过的
      // 通道立刻探一次**，让它尽快有个真实状态而不是停在"未探测"。
      const tsnetInterval = Math.max(config.pingIntervalMs, config.tsnetProbeIntervalMs ?? 60000);
      const targets = endpoints.filter((ep) => (ep.transport === "tsnet" ? transportGate.internet : transportGate.lan)).filter((ep) => {
        const interval = ep.transport === "tsnet" ? tsnetInterval : config.pingIntervalMs;
        if (ep.verified === false) {
          // 首次立刻探一次；失败后按通道节奏重试，并尊重 markEndpoint 记下
          // 的冷却时间。原来的 `return true` 让未验证端点每个 ping tick 都
          // 被探一次（默认 10s），完全绕过 tsnetProbeIntervalMs（60s）。
          if (!ep.lastFailAt) return true;
          if (Number(ep.downUntil ?? 0) > now) return false;
          return now - Number(ep.lastFailAt ?? 0) >= interval;
        }
        return now - Number(ep.lastSeen ?? 0) >= interval;
      });
      if (targets.length === 0) return;

      await Promise.all(
        targets.map(async (ep) => {
          if (!ep.host || !ep.port) return;
          const started = Date.now();
          try {
            const res = await peerFetchEndpoint(ep, `http://${ep.host}:${ep.port}/mesh/v1/health`, {
              timeoutMs: Math.min(3000, config.requestTimeoutMs),
              headers: { accept: "application/json" },
            });
            if (!res.ok) {
              // 端点通但返回错误：不打坏健康记录，也不换通道重试（换了也一样）
              discovery.markEndpoint(p.id, endpointKeyOf(ep), { ok: true, rttMs: Date.now() - started });
              return;
            }
            const body = await res.json();
            if (body?.app === "dsh-mesh" && body.id) {
              // 对方可能重启过、换了端口 —— 以 ping 到的为准，并刷新这条端点。
              // channel 用**这条端点自己的 key**：多 tailnet 时若统一写成 tsnet，
              // 不同通道会互相覆盖，一条断了另一条也跟着假死。
              // 候选端点（tsnet:cand:…）探通后就此转正，保持同一个 key，
              // 发送时按"依次试所有通道"解析。
              discovery.note(body, ep.host, {
                transport: ep.transport,
                channel: endpointKeyOf(ep),
                port: ep.port,
                // 把探测结果一起带上：note() 是成功路径的入口，RTT 与探测间隔
                // 在这里接住，通道的存活窗口才会跟着自己的节奏走
                rttMs: Date.now() - started,
                probeIntervalMs: ep.transport === "tsnet" ? tsnetInterval : config.pingIntervalMs,
              });
            }
          } catch {
            // 这条通道不通：记一次失败，累计到阈值就进冷却，排序会把它排到最后
            discovery.markEndpoint(p.id, endpointKeyOf(ep), {
              ok: false,
              probeIntervalMs: ep.transport === "tsnet" ? tsnetInterval : config.pingIntervalMs,
            });
          }
        }),
      );
    }),
  );
}

/** 按**指定**端点发一个请求（保活探测用，不做失败切换）。 */
/**
 * One request over the peer's mesh WebSocket.
 *
 * The frame carries what the HTTP request carried — method, path, body — and the
 * peer hands it to the same route handler, so a caller cannot tell which
 * transport answered. This is the path a page uses for everything: it can dial
 * out and read replies, and it can be reached by nothing.
 *
 * The pairing code travels in the first frame rather than a header, because a
 * browser cannot set headers on a WebSocket handshake; the URL would put it in
 * every proxy log on the way.
 * @param ep - the endpoint (`host`, `port`, `transport: "ws"`).
 * @param url - the absolute URL the caller built, of which only path/query matter.
 * @param opts - `method`, `headers`, `body`, `timeoutMs`.
 * @returns a `Response`, like the HTTP path returns.
 */
/** Whether this host half is running inside a browser page. */
const inPage = () => typeof window !== "undefined" && typeof location !== "undefined";

/**
 * The hub a page came from, and its token.
 *
 * Module-level rather than threaded through every call: a page has exactly one
 * hub — the origin that served it — and the endpoint objects discovery stores
 * carry only host and port. Set once during apply, read on each send.
 */
let meshHub = "";
let meshTunnelToken = "";

/** The hub attachment (page mode) and the rediscovery timer. */
let stopHub;
let webDiscoveryTimer;

/**
 * Put every page the hub knows about into the peer table.
 *
 * A page has no address of its own, so its endpoint is the hub plus its id —
 * `fetchViaHub` turns that back into the relay request. Desktops need this to
 * dispatch to a page at all.
 * @param options.hubBase - the hub origin.
 * @param options.discovery - the registrar.
 * @returns how many pages were added.
 */
async function discoverHubPages({ hubBase, discovery, log, warn, port }) {
  try {
    const response = await fetch(new URL("/__mesh/api/peers", hubBase), { cache: "no-store" });
    if (!response.ok) return 0;
    const body = await response.json();
    const hub = new URL(hubBase);
    let added = 0;
    for (const page of body?.pages ?? []) {
      if (typeof page?.id !== "string") continue;
      const record = {
        app: "dsh-mesh",
        id: String(page.id),
        machine: String(page.machine ?? page.id),
        port,
        transports: ["hub"],
      };
      const changed = discovery.note(record, hub.hostname, {
        transport: "hub",
        channel: `hub:${page.id}`,
        port: Number(hub.port) || (hub.protocol === "https:" ? 443 : 80),
        probeIntervalMs: 60_000,
      });
      if (changed) added += 1;
    }
    if (added > 0) log(`汇合点上有 ${String(added)} 个页面节点`);
    return added;
  } catch (error) {
    warn(`读取汇合点名单失败：${error?.message ?? error}`);
    return 0;
  }
}

/** The hub origin: configured, else the page's own. */
function hubOrigin() {
  return meshHub !== "" ? meshHub : (typeof location !== "undefined" ? location.origin : "");
}

/** The tunnel token, when the hub requires one. */
function tunnelToken() {
  return meshTunnelToken;
}

/** Routes one frame through this instance's peer-server routes (page mode). */
let frameRouter;

/**
 * Attach this page to its hub: announce, then answer what the hub relays.
 *
 * The socket is the page's only inbound path — nothing can POST to a browser —
 * so a task addressed to this page arrives here as a `request` frame, goes
 * through the same routes an HTTP caller would have hit, and its answer goes
 * back on the socket. Reconnects on close: a page that sleeps (a backgrounded
 * tab) wakes up as a peer again without a reload.
 * @param options.hubBase - the hub origin.
 * @param options.token - tunnel/signal token, when the hub requires one.
 * @param options.identity - `{ id, machine, capabilities }` to announce.
 * @param options.log - progress sink.
 * @returns a stop function.
 */
function attachHub({ hubBase, token = "", identity, log }) {
  let stopped = false;
  let socket;
  let retry = 1000;
  const connect = () => {
    if (stopped) return;
    const url = new URL("/__mesh/signal", hubBase);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (token !== "") url.searchParams.set("t", token);
    try {
      socket = new WebSocket(url.href);
    } catch (error) {
      log?.(`页面接入汇合点失败：${error?.message ?? error}`);
      return;
    }
    socket.onopen = () => {
      retry = 1000;
      socket.send(JSON.stringify({ type: "hello", ...identity, kind: "page" }));
      log?.("已接入汇合点");
    };
    socket.onmessage = async (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message?.type !== "request") return;
      // The hub asked this page to handle something. Answer even when routing
      // throws — a caller waiting on a reply must get one, not a timeout.
      let answer;
      try {
        answer = await frameRouter?.({ method: message.method, path: message.path, body: message.body });
      } catch (error) {
        answer = { status: 500, body: JSON.stringify({ ok: false, error: error?.message ?? String(error) }) };
      }
      try {
        socket.send(JSON.stringify({
          type: "answer",
          id: message.id,
          status: answer?.status ?? 500,
          body: answer?.body ?? "",
        }));
      } catch { /* 已断开，重连后再来 */ }
    };
    socket.onclose = (event) => {
      if (stopped) return;
      setTimeout(connect, (retry = Math.min(retry * 2, 15000)));
    };
    socket.onerror = () => { try { socket.close() } catch { /* 已关 */ } };
  };
  connect();
  return () => { stopped = true; try { socket?.close() } catch { /* 已关 */ } };
}

/**
 * One request relayed to a page that only the hub can reach.
 *
 * The desktop keeps an ordinary `fetch` here: it posts to the hub's relay
 * endpoint and the hub turns that into a frame on the page's own outbound
 * socket. Which is why a page can be a full peer without ever being able to
 * accept a connection.
 * @param ep - endpoint with `channel: "hub:<pageId>"` and the hub's host/port.
 * @param url - the absolute URL the caller built; only path/query travel.
 * @param opts - `method`, `body`, `timeoutMs`.
 * @returns a `Response`, like the HTTP path returns.
 */
async function fetchViaHub(ep, url, opts = {}) {
  const { timeoutMs = 120000, method = "GET", body } = opts;
  const parsed = new URL(url);
  const pageId = String(ep.channel ?? "").replace(/^hub:/, "");
  const target = `http://${ep.hubHost}:${ep.hubPort}/__mesh/api/task?target=${encodeURIComponent(pageId)}`;
  const response = await fetch(target, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      method,
      path: `${parsed.pathname}${parsed.search}`,
      body: body === undefined ? undefined : (typeof body === "string" ? body : Buffer.from(body).toString("utf8")),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  return new Response(text, { status: response.status, headers: { "content-type": "application/json; charset=utf-8" } });
}

async function fetchViaMeshWs(ep, url, opts = {}) {
  const { timeoutMs = 20000, method = "GET", headers = {}, body } = opts;
  const parsed = new URL(url);
  // In a page every socket has to leave through the server the page came from:
  // an https page cannot open `ws://`, and the peer has no certificate. The
  // tunnel completes the last hop on the private network, so this build only
  // ever needs the one certificate the browser already trusts.
  const target = inPage()
    ? tunnelUrl(`${ep.host}:${ep.port}`, hubOrigin(), tunnelToken())
    : `ws://${ep.host}:${ep.port}/mesh/v1/ws`;
  return await new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let socket;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.close(); } catch { /* 已关 */ }
      fn(value);
    };
    const timer = setTimeout(() => finish(rejectPromise, new Error(`ws ${ep.host}:${ep.port} timed out`)), timeoutMs);
    const requestId = randomBytes(6).toString("hex");
    try {
      socket = new WebSocket(target);
    } catch (error) {
      finish(rejectPromise, error);
      return;
    }
    socket.onopen = () => {
      socket.send(JSON.stringify({ type: "hello", token: currentSecret() ?? "" }));
    };
    socket.onmessage = (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message?.type === "hello") {
        socket.send(JSON.stringify({
          type: "req",
          id: requestId,
          method,
          path: `${parsed.pathname}${parsed.search}`,
          headers,
          ...(body === undefined ? {} : { body: typeof body === "string" ? body : Buffer.from(body).toString("utf8") }),
        }));
        return;
      }
      if (message?.type === "error") {
        finish(rejectPromise, new Error(`ws ${ep.host}:${ep.port}: ${message.error ?? "refused"}`));
        return;
      }
      if (message?.type === "res" && message.id === requestId) {
        finish(resolvePromise, new Response(String(message.body ?? ""), {
          status: Number(message.status) || 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        }));
      }
    };
    socket.onerror = () => finish(rejectPromise, new Error(`ws ${ep.host}:${ep.port} unreachable`));
    socket.onclose = () => finish(rejectPromise, new Error(`ws ${ep.host}:${ep.port} closed before a reply`));
  });
}

async function peerFetchEndpoint(ep, url, opts = {}) {
  const { timeoutMs = 20000, ...rest } = opts;
  if (ep.transport === "tsnet") return fetchViaTailnet(ep, url, { ...rest, timeoutMs });
  if (ep.transport === "ws") return fetchViaMeshWs(ep, url, { ...rest, timeoutMs });
  if (ep.transport === "hub") return fetchViaHub(ep, url, { ...rest, timeoutMs });
  return fetchViaLan(ep, url, { ...rest, timeoutMs });
}

// ───────────────────────── 对端 HTTP 服务 ─────────────────────────

/**
 * 起一个对端 HTTP 服务。
 *
 * 返回值从"端口号"改成了句柄 `{ port, host, server }`：一键关闭需要把监听
 * 从 0.0.0.0 收回到 127.0.0.1（局域网不可达，tailnet 的 sidecar 反代仍在
 * 本机回环上），恢复时再重新绑回去。没有句柄就没法做这件事。
 *
 * @param options.port 指定端口；省略用 config.port。重绑时传上一次的真实端口，
 *   否则对端记着的端口会变（tailnet 的 forward 也会失效）。
 * @param options.bindHost 监听地址。局域网关着时传 "127.0.0.1"。
 */
function startPeerServer(ctx, { config, discovery, inbound, outbound, log, warn, waker, threadState, capFor, capOverrides, throttled, onHistoryChange, diagnostics, uiSend, port: fixedPort, bindHost = "0.0.0.0" }) {
  // mesh 口的**实际**监听端口（被占用时会退回随机），隧道地址要用它而不是配置值。
  let meshPort = 0;
  // 对端 GUI 的隧道：请求进到这里就转发给本机 127.0.0.1:<Web 端口>，
  // 认证（会话 cookie）与来源改写都在 peer-web.js 里完成。
  const peerWeb = createPeerWebForwarder({
    portOf: () => ctx.get("webServer")?.port ?? 0,
    secretOf: createSecretReader(join(process.env.DSH_HOME || join(homedir(), ".dsh"), ".credentials.yaml")),
    log,
    warn,
  });

  const send = (res, code, payload) => {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length });
    res.end(body);
  };

  // 默认免配对：内网里发现即可连。开启配对后才校验配对码。
  // 注意这里调 pairingRequired() 而**不是**读 config —— 界面上的开关要立即生效，
  // 不能要求重启（重启会打断用户正在做的事）。
  // 两个闸门（见 lib/route-policy.js）：
  //   tokenAuthed —— 只认配对码，**不看配对开关**。敏感路由（web-url / 诊断 /
  //                  任务列表 / 文件 / 对端列表 / GUI 隧道）用它：无论配对开没开
  //                  都要码，否则同网段谁都能读这些"读了就有害"的东西。
  //   authed      —— 配对开关门：开关关着就放行，开着才验码。派发 / 传输
  //                  （task、ws）用它，这样零配置互派不受影响。
  const tokenAuthed = (req) => safeEqual(req.headers["x-dsh-mesh-token"], currentSecret());
  const authed = (req) => !pairingRequired(config) || tokenAuthed(req);

  /**
   * 一键关闭的入站闸门。
   *
   * 只绑回环已经能挡住局域网（连接直接被拒），但这一层仍必须有：重绑失败
   * （端口被占、系统限制）时不能变成"界面显示关了、实际还收任务"。tailnet
   * 的入站由 sidecar 反代到回环，带 X-Forwarded-For，按 transport 区分。
   */
  const inboundClosedReason = (req) => {
    const origin = tailnetOrigin(req);
    if (origin.transport === "tsnet") return transportGate.internet ? "" : "互联网 mesh 已关闭";
    return transportGate.lan ? "" : "局域网 mesh 已关闭";
  };

  const handleRequest = async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    const self = { ...discovery.selfRecord(), instanceId: discovery.instanceId };

    // 关闭期间连 health 都不答（否则对端会认为我们还活着）。503 带上原因，
    // 排障时能一眼看出是本机自己关的，而不是网络不通。
    const closed = inboundClosedReason(req);
    if (closed) return send(res, 503, { ok: false, closed: true, error: `本机已关闭${closed}（Mesh 面板可重新打开）` });

    // 免鉴权：只暴露身份，用于连通性探测、主动扫描与配对握手
    if (path === "/mesh/v1/health") return send(res, 200, { ok: true, ...self, requirePairing: pairingRequired(config) });
    if (path === "/mesh/v1/hello") {
      return send(res, 200, {
        ok: true,
        ...self,
        requirePairing: pairingRequired(config),
        // true = 由插件配置钉死，界面上不能关（界面据此禁用开关并说明原因）
        requirePairingPinned: pairingPinned(config),
        peerPaired: authed(req),
      });
    }

    // 本机只读状态页：任务、回执、收件箱现在什么样，人得有个地方看。
    // **只给回环**：页面里有任务正文，而 45917 可能监听在 0.0.0.0。
    // 非回环一律 403（不看配对码 —— 这不是"对端"该用的东西）。
    if ((path === "/mesh/v1/ui" || path === "/mesh/v1/ui/data") && req.method === "GET") {
      if (!isLoopbackAddress(req.socket?.remoteAddress)) {
        return send(res, 403, { ok: false, error: "只允许本机访问（127.0.0.1）" });
      }
      if (path === "/mesh/v1/ui/data") {
        // 桥接模式/进度直接给页面看（排障不用翻日志）。
    const bridgeState = (() => {
      try {
        return readJsonFile(join(sharedMeshRoot(), "bridge-state.json")).data ?? readJsonFile(join(meshRoot(), "bridge-state.json")).data ?? null;
      } catch {
        return null;
      }
    })();
    return send(res, 200, buildUiData({
      bridge: { mode: Boolean(bridgeSocket), socket: bridgeSocket, state: bridgeState },
          self,
          agents: currentAgents(),
          peers: discovery.peers(),
          inbound,
          outbound,
          pending: nodeRuntime && typeof nodeRuntime.pendingSnapshot === "function" ? nodeRuntime.pendingSnapshot() : {},
          daemons: await readDaemonStatuses(),
        }));
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(uiHtml());
      return;
    }

    // 状态页的**写**入口：发消息 / 认领消息 / 启停 daemon。
    // 安全边界与读一致：只回环；另外要求自定义头 x-mesh-ui（跨站表单带不上它），
    // 避免任意网页对着 127.0.0.1:45917 发 POST。
    // 注意：这里只能用它所在闭包里真实存在的变量（nodeRuntime/discovery/readJson/…），
    // 别引用 applyUnsafe 里的东西 —— 之前随手引了 meshSwitch，宿主当场崩。
    if (path.startsWith("/mesh/v1/ui/") && req.method === "POST") {
      if (!isLoopbackAddress(req.socket?.remoteAddress)) {
        return send(res, 403, { ok: false, error: "只允许本机访问（127.0.0.1）" });
      }
      if (req.headers["x-mesh-ui"] !== "1") {
        return send(res, 403, { ok: false, error: "缺少 x-mesh-ui 头（状态页脚本会自带）" });
      }
      const body = await readJson(req);
      if (path === "/mesh/v1/ui/send") {
        const peerName = String(body?.peer ?? "").trim();
        const text = String(body?.task ?? "").trim();
        const wantAgent = String(body?.agent ?? "").trim();
        if (!peerName || !text) return send(res, 400, { ok: false, error: "peer 和 task 必填" });
        const selfMachine = discovery.selfRecord().machine;
        if (peerName !== "local" && peerName !== selfMachine) {
          const peer = discovery.peers().find((p) => p.machine === peerName || p.id === peerName);
          if (!peer) return send(res, 404, { ok: false, error: `找不到对端：${peerName}` });
          if (typeof uiSend !== "function") return send(res, 503, { ok: false, error: "本版本不支持远端发送" });
          try {
            const r = await uiSend({ target: peer, task: text, toAgent: wantAgent, human: true, thread: body?.thread ? String(body.thread) : "" });
            if (!r.ok) return send(res, 502, { ok: false, error: r.error ?? `HTTP ${r.status}`, id: r.id });
            return send(res, 200, { ok: true, id: r.id, status: r.status, pendingApproval: Boolean(r.pendingApproval), noted: r.noted ?? null });
          } catch (err) {
            return send(res, 502, { ok: false, error: String(err?.message ?? err) });
          }
        }
        if (!nodeRuntime) return send(res, 503, { ok: false, error: "本机节点还没起来" });
        const id = `t-${randomBytes(6).toString("hex")}`;
        try {
          const { udsRequest } = await import("./node/uds-channel.js");
          const ack = await udsRequest({
            socketPath: nodeRuntime.socketPath,
            message: {
              type: "task",
              task: {
                id,
                peer: "local",
                from: `${selfMachine}/${process.env.USER || "user"}`,
                fromMachine: selfMachine,
                fromNodeId: discovery.instanceId,
                fromAgent: discovery.instanceId,
                fromAgentId: discovery.instanceId,
                task: text,
                thread: body?.thread ? String(body.thread) : "",
                toAgent: wantAgent,
                human: true,
              },
            },
            timeoutMs: Number(config.requestTimeoutMs) || 5000,
          });
          const r = ack?.result;
          if (!ack?.ok || !r?.ok) return send(res, 502, { ok: false, error: r?.error ?? ack?.error ?? "本机派发失败" });
          return send(res, 200, { ok: true, id: r.id, local: true, delivery: r.delivery ?? "" });
        } catch (err) {
          return send(res, 502, { ok: false, error: String(err?.message ?? err) });
        }
      }
      if (path === "/mesh/v1/ui/ack") {
        const agent = String(body?.agent ?? "").trim();
        const ids = Array.isArray(body?.ids) ? body.ids.map(String) : [];
        if (!agent || !ids.length) return send(res, 400, { ok: false, error: "agent 和 ids 必填" });
        if (!nodeRuntime) return send(res, 503, { ok: false, error: "本机节点还没起来" });
        try {
          const { udsRequest } = await import("./node/uds-channel.js");
          const ack = await udsRequest({ socketPath: nodeRuntime.socketPath, message: { type: "ack", agentId: agent, ids } });
          return send(res, 200, { ok: true, removed: ack?.removed ?? 0 });
        } catch (err) {
          return send(res, 502, { ok: false, error: String(err?.message ?? err) });
        }
      }
      if (path === "/mesh/v1/ui/daemon") {
        const action = String(body?.action ?? "").trim();
        const identity = String(body?.identity ?? "").trim();
        if (!["start", "stop"].includes(action) || !identity) {
          return send(res, 400, { ok: false, error: "action=start|stop 且 identity 必填" });
        }
        try {
          const { spawnSync } = await import("node:child_process");
          const cli = join(ENTRY_INFO.path, "..", "..", "lib", "node", "mesh-daemonctl.mjs");
          const out = spawnSync(process.execPath, [cli, action, "--identity", identity, "--profile", currentProfileName()], {
            encoding: "utf8",
            timeout: 8000,
          });
          return send(res, out.status === 0 ? 200 : 502, {
            ok: out.status === 0,
            out: String(out.stdout ?? "").trim().slice(0, 400),
            error: String(out.stderr ?? "").trim().slice(0, 400),
          });
        } catch (err) {
          return send(res, 502, { ok: false, error: String(err?.message ?? err) });
        }
      }
      return send(res, 404, { ok: false, error: `未知状态页接口：${path}` });
    }

    // 对端 GUI 隧道：访问策略与 Mesh Agent 保持一致（requirePairing + approval）+ 12h 签名票据。
    if (path === PEER_WEB_PREFIX || path.startsWith(`${PEER_WEB_PREFIX}/`)) {
      if (!authed(req)) return send(res, 403, { ok: false, error: "未配对：两台机器的配对码不一致（本机开启了 requirePairing）" });
      if (!pairingRequired(config) && !tokenAuthed(req) && inboundNeedsApproval(config, { from: String(req.headers["x-dsh-mesh-machine"] ?? ""), sourceAddress: req.socket?.remoteAddress })) {
        return send(res, 403, { ok: false, error: "需要在本机 Mesh 面板批准该设备" });
      }
      const ticket = String(req.headers[PEER_WEB_TICKET_HEADER] ?? url.searchParams.get("t") ?? "");
      const verdict = verifyPeerWebTicket(currentSecret(), ticket);
      if (!verdict) return send(res, 403, { ok: false, error: "隧道票据无效或已过期，请在对端重新打开面板" });
      // 帧路由（页面/WS 传输）没有 pipe，也不该被当成 HTTP 转发。
      if (typeof req.pipe !== "function") {
        return send(res, 400, { ok: false, error: "GUI 隧道只接受 HTTP 载体" });
      }
      peerWeb.handle(req, res);
      return;
    }

    // 路由分级闸门（lib/route-policy.js 是唯一事实来源）：
    //   token —— 敏感路由，无论配对开关如何都要配对码；
    //   open  —— 派发/传输，配对开关关着就放行、开着才验码。
    // 未登记的路由按 token 处理（fail-closed），加新路由必须先登记（自测会盯着）。
    const authLevel = classifyRoute(path);
    if (authLevel === AUTH_TOKEN && !tokenAuthed(req)) {
      return send(res, 403, { ok: false, error: "需要配对码：两台机器的配对码不一致（x-dsh-mesh-token 不对）" });
    }
    if (authLevel !== AUTH_PUBLIC && !authed(req)) {
      return send(res, 403, { ok: false, error: "未配对：两台机器的配对码不一致（本机开启了 requirePairing）" });
    }

    // 一次性文件搬运：给对端取本机插件包里的文件（同版本部署用）。
    // 只认启动时生成的 nonce，且路径必须落在插件包目录内 —— 不是通用文件服务。
    if (path === "/mesh/v1/file" && req.method === "GET") {
      const nonce = url.searchParams.get("k") ?? "";
      // 两个都认：进程内的随机 nonce，或本机的 mesh 密钥（可从 state.json 读到，
      // 方便"人在旁边"时一次搬运；两者都不用改配置）。
      if (!safeEqual(nonce, FILE_TRANSFER_NONCE) && !safeEqual(nonce, currentSecret())) {
        return send(res, 403, { ok: false, error: "nonce 不对" });
      }
      const wanted = url.searchParams.get("path") ?? "";
      const packageRoot = resolve(ENTRY_INFO.path, "..", "..");
      const absolute = resolve(wanted);
      if (!absolute.startsWith(`${packageRoot}/`)) {
        return send(res, 400, { ok: false, error: "路径超出插件包目录" });
      }
      try {
        const body = readFileSync(absolute);
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(body.length),
        });
        res.end(body);
        return;
      } catch (err) {
        return send(res, 404, { ok: false, error: String(err?.message ?? err) });
      }
    }

    // 诊断：进程版本 vs 磁盘版本。**必须在对端鉴权之后** —— 里面有本机路径。
    if (path === "/mesh/v1/diagnostics") return send(res, 200, diagnostics());

    // 本机 DSH Web GUI 的入口地址（带启动 token）。
    //
    // 只在这里按需发放，**绝不**放进 discovery 广播：那条是明文组播，
    // 谁加入组播谁就能读到 token，等于把本机的 RCE 交给整个网段。
    // 走这条路径时要过 authed()，也就是跟着配对开关一起受保护。
    //
    // token 是进程级的、随重启轮换；浏览器第一次带 token 打开后会拿到
    // 一枚 30 天、绑定 authority 的签名 cookie，之后不带 token 也能开。
    if (path === "/mesh/v1/web-url" && req.method === "GET") {
      if (!pairingRequired(config) && !tokenAuthed(req) && inboundNeedsApproval(config, { from: String(req.headers["x-dsh-mesh-machine"] ?? ""), sourceAddress: req.socket?.remoteAddress })) {
        return send(res, 403, { ok: false, error: "需要在本机 Mesh 面板批准该设备" });
      }
      try {
        const connection = ctx.get("connection");
        const port = ctx.get("webServer")?.port;
        const bind = ctx.get("webServer")?.host ?? "";
        if (!connection || typeof connection.authenticatedUrl !== "function" || !port) {
          return send(res, 200, { ok: false, supported: false, error: "本端没有可用的 Web GUI（不是 web profile）" });
        }
        const lanHost = preferredAddress();
        // 只绑了回环时如实说：地址虽然给得出来，但局域网里连不通。
        const lanReachable = bind === "0.0.0.0" && !!lanHost;
        const host = lanReachable ? lanHost : "127.0.0.1";
        // 走 mesh 口的隧道：零证书、零新端口，转发发生在**我这边**的进程里，
        // 所以 GUI 不必对外监听（DSH Desktop 甚至连改都改不了，硬编码回环）。
        //
        // 只要 mesh 口在，就**一律**给隧道，不再只限"我只听回环"的情况。
        // 判据必须留在观看端：我这边唯一说得准的是"我绑了哪个地址"，而
        // `bind=0.0.0.0` 并不意味着观看端能到——手机在移动数据下 host 是运营商
        // CGNAT 的 10.x，而 tailnet 里能到的只有 mesh 口那一个端口（sidecar 只
        // 转发它）。那种对端以前既拿不到隧道、又拨不通自报地址，面板必然 502。
        //
        // 隧道只给**相对前缀**，不给绝对地址：主机部分必须由观看端用它自己能到
        // 的那条通道去填。`url` 字段留给老版本观看端（它只会照抄绝对地址）。
        const tunnelPrefix = meshPort ? PEER_WEB_PREFIX : "";
        const ticket = tunnelPrefix ? createPeerWebTicket(currentSecret()) : "";
        const tunnelUrl = tunnelPrefix && lanHost && meshPort ? `http://${lanHost}:${meshPort}${PEER_WEB_PREFIX}/` : "";
        return send(res, 200, {
          ok: true,
          supported: true,
          url: connection.authenticatedUrl(`http://${host}:${port}/`),
          bind,
          lanReachable,
          port,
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
        });
      } catch (err) {
        return send(res, 200, { ok: false, supported: false, error: String(err?.message ?? err) });
      }
    }

    if (path === "/mesh/v1/peers") return send(res, 200, { ok: true, peers: discovery.peers() });

    if (path === "/mesh/v1/tasks" && req.method === "GET") {
      return send(res, 200, { ok: true, tasks: inbound.slice(-50).reverse() });
    }

    if (path === "/mesh/v1/task" && req.method === "POST") {
      const body = await readJson(req);
      if (!body || typeof body.task !== "string" || !body.task.trim()) {
        return send(res, 400, { ok: false, error: "task 必填" });
      }
      // tailnet 的入站流量是 sidecar 反代来的，socket 上是 127.0.0.1，
      // 真实来源在 X-Forwarded-For 里（且只在回环来源时才采信）。
      const origin = tailnetOrigin(req);
      const task = {
        id: body.id || `t-${randomBytes(6).toString("hex")}`,
        from: String(body.from || "unknown"),
        fromMachine: String(body.fromMachine || ""),
        task: body.task,
        thread: body.thread ? String(body.thread) : "",
        originSession: body.originSession ? String(body.originSession) : "",
        answers: body.answers ? String(body.answers) : "",
        noWake: body.noWake === true,
        newSession: body.newSession === true,
        workspace: body.workspace ? String(body.workspace) : "",
        // 人手动派发（聊天窗口 @ / 面板「派发任务」）。旧版本发送方不带这个字段，
        // 缺省 false —— 对它们保持原来的闸门行为。
        human: body.human === true,
        // 指定交给本机哪个 agent（agentId 或 stableId）。**旧版本对端不带**，
        // 缺省空串 = 走 dsh，行为与今天完全一致。
        toAgent: body.toAgent ? String(body.toAgent).trim() : "",
        // 会话级寻址：camelCase 优先，兼容 snake_case（旧调用方/脚本）。
        fromSessionId: String(body.fromSessionId ?? body.from_session_id ?? "").trim().slice(0, 200),
        toSessionId: String(body.toSessionId ?? body.to_session_id ?? "").trim().slice(0, 200),
        fromTurnId: String(body.fromTurnId ?? body.from_turn_id ?? "").trim().slice(0, 100),
        // 发送方元信息（版本/agent 类型/主机）。网络输入 → 清洗后存；老对端没有 → null。
        sender: sanitizeSender(body.sender),
        // 发送方**机器身份**：nodeId 是权威（机器名可改）。兼容顺序：
        //   fromNodeId（新）→ sender.nodeId（新）→ instanceId（早期/中间版本可能带）
        // 都没有 → 空，回执认领退回机器名匹配（老对端行为不变）。
        fromNodeId: String(body.fromNodeId ?? body.sender?.nodeId ?? body.instanceId ?? "")
          .trim()
          .slice(0, 64),
        // 发送方 agent 身份（stableId，不随改名变化）。fromAgent 是任务信封里的
        // 规范字段（客户端 UDS 派发一直用它）；fromAgentId 是同一个值的可读别名。
        fromAgent: String(body.fromAgent ?? body.fromAgentId ?? body.sender?.agentId ?? "")
          .trim()
          .slice(0, 64),
        fromAgentId: String(body.fromAgent ?? body.fromAgentId ?? body.sender?.agentId ?? "")
          .trim()
          .slice(0, 64),
        // 这条任务是交给谁：明确指定就用指定的；没指定 = 本机 DSH 默认 agent。
        toAgent: String(body.toAgent ?? "").trim().slice(0, 64) || "dsh:default",
        receivedAt: new Date().toISOString(),
        sourceAddress: origin.address,
        transport: origin.transport,
        status: "accepted",
      };
      const duplicate = inbound.some((t) => t.id === task.id);
      if (!duplicate) {
        inbound.push(task);
        onHistoryChange?.();
        if (inbound.length > MAX_HISTORY) inbound.shift();
      }
      log(`收到任务 ${task.id} 来自 ${task.from}${duplicate ? "（重复，忽略）" : ""}`);
      // 信任闸门：陌生设备第一次派活，先存着，等本机点一次「允许」。
      //
      // 回执不算：同一台机器 + 同一个 thread 上我们确实往外派过任务，那这条
      // 就是对方在回答案，不是新活儿 —— 对回执再要一次确认会把整条回路卡死。
      const replyFromPeer = isReplyToOutbound(task, outbound, Date.now(), config.replyWindowMs);
      if (!replyFromPeer && inboundNeedsApproval(config, task)) {
        task.status = "needs-approval";
        task.routeDecision = `等待本机确认：还没有允许「${peerOfTask(task).machine || task.sourceAddress || "未知设备"}」`;
        onHistoryChange?.();
        log(`任务 ${task.id} 来自未允许的设备 ${task.from}，等本机确认后才执行`);
        return send(res, 202, {
          ok: true,
          id: task.id,
          pendingApproval: true,
          status: "needs-approval",
          from: task.from,
          message: "对端还没允许这台机器，等本机确认后才会执行",
        });
      }
      // ── 按 agent 分发（新任务才走；回执在 handleInboundTask 里按 fromAgent 路由）──
      if (!duplicate && !replyFromPeer) {
        const routed = deliverToAgentIfTargeted(task, { log, onHistoryChange, selfMachine: discovery.selfRecord().machine, selfNodeId: discovery.instanceId });
        if (routed.handled) return send(res, routed.status, routed.body);
      }
      if (!duplicate) {
        try {
          handleInboundTask(ctx, task, inbound, config, log, warn, waker, threadState, capFor, throttled, onHistoryChange, outbound);
        } catch (err) {
          warn(`处理入站任务异常: ${err?.message ?? err}`);
        }
      }
      // 路由结论同步可见：闸门类拦截（太短/寒暄/限速/唤醒不可用）在
      // handleInboundTask 里是**同步**写进记录的，所以这里已经能读到；
      // 派发成功是异步的，此时通常还是 accepted，发送方按"已派发"处理即可。
      return send(res, 200, {
        ok: true,
        id: task.id,
        duplicate,
        status: task.status,
        routeDecision: task.routeDecision ?? "",
      });
    }

    return send(res, 404, { ok: false, error: "not found" });
  };

  const runRequest = (req, res) => {
    Promise.resolve()
      .then(() => handleRequest(req, res))
      .catch((err) => {
        warn(`mesh 请求处理异常（插件继续运行）：${err instanceof Error ? err.stack ?? err.message : String(err)}`);
        try {
          if (typeof res.writeHead === "function" && !res.headersSent) {
            res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, error: "插件内部错误（已记录日志）" }));
          } else if (typeof res.end === "function") {
            res.end();
          }
        } catch {
          /* 连接可能已经断了 */
        }
      });
  };
  const server = createServer((req, res) => { runRequest(req, res); });

  // A page has no reachable server, so its own copy of these routes is only
  // ever entered through frames from the hub. Publishing the router instead of
  // duplicating it is what keeps one implementation of every route.
  frameRouter = async (frame) => await new Promise((resolvePromise) => {
    runRequest(frameRequest(frame), frameResponse(resolvePromise));
  });

  /** Which transports this build offers; echoed in `hello` so peers need not probe. */
  const wsTransports = () => ["lan", "ws"];

  /**
   * The same routes, over a WebSocket, for peers that cannot make an inbound
   * HTTP connection to this machine.
   *
   * A browser page is exactly that: it can dial out, and nothing can dial in.
   * Running the page as a full peer therefore needs a transport the page itself
   * can open and read replies on — so this endpoint speaks frames that carry the
   * same `{method, path, body}` a caller would have sent over HTTP, hands them
   * to the very same route handler, and returns `{status, body}`. Nothing in the
   * routes below knows which transport the request arrived on.
   *
   * Auth moves from a header to the first frame: a browser cannot set
   * `x-dsh-mesh-token` on a WebSocket handshake, and putting the pairing code in
   * a URL would write it into every proxy log on the way.
   */
  const wsConnections = new Set();

  /** A request object with the surface `handleRequest` reads. */
  const frameRequest = ({ method, path, headers, body } = {}) => {
    const request = new EventEmitter();
    request.method = String(method ?? "GET").toUpperCase();
    request.url = String(path ?? "/");
    // 与 HTTP 侧对齐：Node 会把收到的头名统一小写，ws 帧里却是发送方原样大小写。
    // 这里也归一成小写，否则 `req.headers["x-dsh-mesh-token"]` 在 ws 帧路径上取不到
    // （发送方写的是 X-Dsh-Mesh-Token），配对码检查会静默失效。
    request.headers = Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    request.socket = {
      remoteAddress: String(request.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || "127.0.0.1",
    };
    request.setTimeout = () => request;
    setImmediate(() => {
      if (body !== undefined && body !== null) {
        request.emit("data", Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8"));
      }
      request.emit("end");
    });
    return request;
  };

  /** A response object that resolves the frame the peer is waiting for. */
  const frameResponse = (resolve) => {
    const chunks = [];
    let status = 200;
    let headers = {};
    return {
      writeHead(code, next) { status = code; headers = next ?? {}; return this; },
      setHeader() { return this; },
      write(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); return true; },
      end(chunk) {
        if (chunk) chunks.push(Buffer.from(chunk));
        resolve({ status, headers, body: Buffer.concat(chunks).toString("utf8") });
      },
    };
  };

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    // GUI 隧道的流式载波（/api/remote.mux）：缺了这条，对端界面会一直"重新连接中"。
    if (url.pathname.startsWith(`${PEER_WEB_PREFIX}/`)) {
      // 与 HTTP 侧同一套：GUI 隧道无论配对开关如何都要带共享密钥。
      if (!tokenAuthed(req)) {
        socket.destroy();
        return;
      }
      const ticket = String(req.headers[PEER_WEB_TICKET_HEADER] ?? url.searchParams.get("t") ?? "");
      if (!verifyPeerWebTicket(currentSecret(), ticket)) {
        socket.destroy();
        return;
      }
      peerWeb.upgrade(req, socket, head);
      return;
    }
    if (url.pathname !== "/mesh/v1/ws") {
      // Other upgrade routes belong to someone else on this origin; leave the
      // socket alone rather than destroying a desktop-web stream.
      return;
    }
    const self = { ...discovery.selfRecord(), instanceId: discovery.instanceId };
    let authenticated = false;
    let handle;
    const send = (payload) => handle?.send(JSON.stringify(payload));
    const timer = setTimeout(() => {
      if (!authenticated) {
        send({ type: "error", error: "unauthenticated: no hello within 5s" });
        handle?.close();
      }
    }, 5000);

    handle = acceptUpgrade(req, socket, head, {
      onMessage: (text) => {
        let message;
        try { message = JSON.parse(text); } catch { return; }
        if (!authenticated) {
          if (message?.type !== "hello") return;
          const ok = !pairingRequired(config) || safeEqual(String(message.token ?? ""), currentSecret());
          if (!ok) {
            send({ type: "error", error: "unauthenticated: wrong pairing code" });
            handle?.close();
            return;
          }
          authenticated = true;
          clearTimeout(timer);
          wsConnections.add(handle);
          // `transports` tells the caller which channels this build offers, so a
          // peer knows to prefer ws without probing for it on every send.
          send({ type: "hello", ...self, transports: wsTransports(), instanceId: discovery.instanceId });
          return;
        }
        if (message?.type === "ping") { send({ type: "pong", at: Date.now() }); return; }
        if (message?.type !== "req") return;
        const response = frameResponse((result) => send({ type: "res", id: message.id, status: result.status, body: result.body }));
        runRequest(frameRequest(message), response);
      },
      onClose: () => {
        clearTimeout(timer);
        if (handle) wsConnections.delete(handle);
      },
    });
  });

  return new Promise((resolvePromise, rejectPromise) => {
    const wanted = fixedPort ?? config.port ?? MESH_DEFAULT_PORT;
    const start = (port, isFallback) => {
      server.once("error", (err) => {
        // 固定端口被占 = 另一实例已经是本机节点。P1 的目标是这里降级为**客户端**
        // （走本地 UDS 挂到节点上），而不是退随机端口。判定已收敛到 nodeRole（有
        // 自测盯着）；UDS 客户端还没接上，先保持旧行为（退随机端口），行为不变。
        if (!isFallback && nodeRole({ errorCode: err?.code, port: wanted, fixedPort: wanted }) === "client") {
          warn(`端口 ${wanted} 被占用，退回随机端口（组播仍可用，但主动扫描扫不到本机）`);
          start(0, true);
          return;
        }
        rejectPromise(err);
      });
      const onListen = async () => {
        try {
        dbgStep("onListen-enter", "bridge=" + bridgeSocket);
        bridgeMark("onListen");
        // 桥接模式：端口归 daemon，这里用占位 addr（不 listen）。
        const addr = bridgeSocket ? { port: 0, address: bindHost } : server.address();
        meshPort = addr.port;
        log(`对端服务监听 ${addr.address}:${addr.port}${isFallback ? "（随机）" : "（固定）"}`);
        // 只有**固定端口绑定成功**才是本机节点：写 manifest 让同机客户端能找到它，
        // 并定期刷新 `at` 让客户端判断节点死活。退随机端口的实例不是节点（是
        // 待降级的客户端），不能覆盖 manifest。
        if (!isFallback) {
          if (!bridgeSocket) {
          const nodeId = discovery.instanceId;
          const socketPath = udsPath(meshRoot(), nodeId);
          const writeManifest = () => {
            // 机器级主路径：<DSH_HOME>/mesh/node.json —— 同机其它 profile 的客户端
            // 靠它找到**同一个**节点（一机一节点）。同时保留 profile 级那份，兼容
            // 旧读取方/回滚。
            const manifestRoots = [machineMeshRoot(), meshRoot()];
            if (!process.env.DSH_HOME) {
              const sharedMeshHome = process.env.MESH_HOME || join(homedir(), ".mesh");
              if (!manifestRoots.includes(sharedMeshHome)) manifestRoots.unshift(sharedMeshHome);
            }
            for (const root of manifestRoots) {
              try {
                mkdirSync(root, { recursive: true });
                writeNodeManifest({ meshRoot: root, instanceId: nodeId, socketPath, port: addr.port });
              } catch (err) {
                warn(`写节点 manifest 失败（${root}）：${err?.message ?? err}`);
              }
            }
          };
          dbgStep("manifest-block-end");
          writeManifest();
          if (manifestRefreshTimer) clearInterval(manifestRefreshTimer);
          manifestRefreshTimer = setInterval(writeManifest, MANIFEST_REFRESH_MS);
          manifestRefreshTimer.unref?.();
          }

          // 节点侧的本地 UDS 运行时：接受客户端（CC/Codex）注册、派活、回执。
          // **懒加载** runtime.js：它 import node:net，若在 index.js 模块加载时
          // 就拽进来，_selftest-reply-route 用 node:vm 加载 index.js 会卡死
          // （实测卡了 2h+）。所以只在节点真正 bind 成功时才 import。
          // 重绑时先关旧再起新（socket 路径不变，但不能叠两个）。
          dbgStep("before-close");
          if (nodeRuntime) {
            nodeRuntime.close().catch(() => {});
            nodeRuntime = null;
          }
          dbgStep("before-bridge-block", "bridge=" + bridgeSocket);
          // 桥接模式：非空 = 不自建节点，改当 daemon-node 的客户端（docs/DAEMON-NODE.md）。
          if (bridgeSocket) {
            bridgeMark("node-setup");
            log(`桥接模式：使用 daemon-node ${bridgeSocket}（本插件不自建节点、不做发现）`);
          }
          try {
            const { createNode } = await import("./node/runtime.js");
            const nodeDeps = { discovery, config, outbound, threadState, hostDispatched, onHistoryChange };
            // 落盘的 agent 列表：节点重启后恢复（客户端未必会自动重注册）。
            // 恢复出来的 lastSeenAt 是旧的，agentStatus 会如实判成 offline ——
            // 名片上能看到，toAgent 投递也能排队等它下次来拉。
            const agentsFile = join(meshRoot(), "node-agents.json");
            try {
              const saved = readJsonFile(agentsFile).data;
              // 只补齐**当前不存在**的 agent：已注册的（如本机 dsh）以实时注册为准，
              // 否则磁盘上的旧 label/状态会覆盖刚刚注册的新值（真踩过：dsh 标签
              // 被恢复成旧的「DSH 助手」而不是 dsh_desktop）。
              const live = currentAgents();
              const merged = seedAgents(live, Array.isArray(saved?.agents) ? saved.agents : []);
              for (const a of merged.slice(live.length)) seedAgentRuntime(a);
            } catch {
              /* 没有/坏了就空表起步 */
            }
            // 本机→DSH 投递：走与入站任务同一条链路（复用/新建会话 → 注入提示词）。
            // 用于本机派发给 dsh:default（delegate，没有收件箱轮询），以及本机
            // agent 的回执但发起会话已结束（回执不能丢）。human 跳过寒暄/过短闸门。
            const selfMachineName = discovery.selfRecord().machine;
            const deliverToLocalDsh = (input, label) => {
              const synthetic = {
                id: input.id || `t-${randomBytes(6).toString("hex")}`,
                from: String(input.from || `${selfMachineName}/local`),
                fromMachine: String(input.fromMachine || selfMachineName),
                task: String(input.task ?? ""),
                toAgent: String(input.toAgent ?? "").trim() || "dsh:default",
                thread: String(input.thread || ""),
                human: input.human !== false,
                // 会话级寻址 / 回执标记：走 handleInboundTask 的统一逻辑
                // （live 注入 → resume → 新建），不在节点侧另写一套。
                ...(input.toSessionId ? { toSessionId: String(input.toSessionId) } : {}),
                ...(input.answers ? { answers: String(input.answers) } : {}),
                ...(input.isReply === true ? { isReply: true } : {}),
                ...(input.humanReply === true ? { humanReply: true } : {}),
                ...(input.localReply === true ? { localReply: true } : {}),
                receivedAt: new Date().toISOString(),
                sourceAddress: "127.0.0.1",
                transport: "local",
                status: "accepted",
              };
              if (!inbound.some((t) => t.id === synthetic.id)) {
                inbound.push(synthetic);
                onHistoryChange?.();
                if (inbound.length > MAX_HISTORY) inbound.shift();
              }
              try {
                handleInboundTask(ctx, synthetic, inbound, config, log, warn, waker, threadState, capFor, throttled, onHistoryChange, outbound);
              } catch (err) {
                warn(`本机→DSH 投递（${label}）异常: ${err?.message ?? err}`);
              }
              log(`本机→DSH（${label}）：${synthetic.id}`);
              return synthetic;
            };
            // 收件箱落盘：节点重启后待收消息不丢（CC/Codex 没开会话时排队的那些）。
            // 回执路由也要落盘：重启后回执还得找得到发起会话（否则会被当成
            // 新任务，又唤起一个新会话 —— 真机就是这么丢的）。
            localRoutesFile = join(meshRoot(), "node-routes.json");
            try {
              restoreRoutes(readJsonFile(localRoutesFile).data, localRoutes);
            } catch {
              /* 没有/坏了就从空开始：最坏退化成"路由丢失"投递 */
            }
            const inboxFile = join(meshRoot(), "node-inbox.json");
            let initialPending = {};
            try {
              const savedInbox = readJsonFile(inboxFile).data;
              if (savedInbox && typeof savedInbox.inbox === "object") initialPending = savedInbox.inbox;
            } catch {
              /* 没有/坏了就从空开始 */
            }
            nodeRuntime = bridgeSocket
              ? createRemoteNode({ socketPath: bridgeSocket, log: warn })
              : createNode({
              socketPath,
              initialPending,
              onPendingChange: (snapshot) => {
                try {
                  writeJsonFile(inboxFile, { inbox: snapshot });
                } catch {
                  /* 落盘失败不阻断投递 */
                }
              },
              onAgentsChanged: (agents) => {
                try {
                  writeJsonFile(agentsFile, { agents });
                } catch {
                  /* 落盘失败只影响重启恢复 */
                }
              },
              onTask: async (task) => {
                // ── 本机内部互发（agent 之间）──
                //
                // 同一台机器上的 agent 共享节点与用户，**免审批**：直接进目标的
                // 收件箱（poll）或推送（push）。判据见 isLocalPeer：
                // peer 为空 / "local" / 本机机器名 都算本机。
                const selfMachine = discovery.selfRecord().machine;
                const isLocal = isLocalPeer({ peer: task?.peer, selfMachine });

                // 本机任务的回执：answers 指向我们登记过的本地任务 → 送回发起 agent。
                const localAnswers = String(task?.answers ?? "").trim();
                if (localAnswers && localRoutes.has(localAnswers)) {
                  const origin = localRoutes.get(localAnswers);
                  dropLocalRoute(localAnswers);
                  if (!origin) {
                    // 没有可注入的发起会话（例如发起时拿不到 session id）：
                    // 回执不能丢，走统一的会话投递（能 resume 就 resume，否则新建）。
                    deliverToLocalDsh(
                      {
                        id: `t-${randomBytes(6).toString("hex")}`,
                        from: String(task.from || "local"),
                        fromMachine: String(task.fromMachine || selfMachine),
                        task: String(task.task ?? "").trim(),
                        thread: String(task.thread || ""),
                        answers: localAnswers,
                        isReply: true,
                        humanReply: true,
                        localReply: true,
                      },
                      "回执（发起方未知）",
                    );
                    // answered: 这是回执本身，发起方不会再回第二份。客户端据此立即返回，
                    // 而不是像普通派发那样空等 5 分钟（CC 侧就是这么卡住的）。
                    return { ok: true, id: task.id ?? localAnswers, status: 200, local: true, delivery: "dispatched", answered: true };
                  }
                  if (origin.startsWith("session:")) {
                    // 与远端入站任务走同一套会话投递：handleInboundTask 决定
                    //   live 注入 → agents.resume（接回空闲/已结束的原会话）
                    //   → 新建会话（记录被删/旧版 DSH）。
                    // 回执正文由 buildPrompt 的 isReply 文案负责
                    // （转述给用户，不再回派），不再在节点侧维护第二套注入逻辑。
                    const sid = origin.slice("session:".length);
                    deliverToLocalDsh(
                      {
                        id: `t-${randomBytes(6).toString("hex")}`,
                        from: String(task.from || "local"),
                        fromMachine: String(task.fromMachine || selfMachine),
                        task: String(task.task ?? "").trim(),
                        thread: String(task.thread || ""),
                        toSessionId: sid,
                        answers: localAnswers,
                        isReply: true,
                        humanReply: true,
                        localReply: true,
                      },
                      "回执（发起会话）",
                    );
                    // answered: 这是回执本身，发起方不会再回第二份。客户端据此立即返回，
                    // 而不是像普通派发那样空等 5 分钟（CC 侧就是这么卡住的）。
                    return { ok: true, id: task.id ?? localAnswers, status: 200, local: true, delivery: "dispatched", answered: true };
                  }
                  // 回执也要带 id：客户端按 id 认领（ack），没 id 的回执会永远留在
                  // 收件箱里被下一轮 peek 当成新任务（实测：CC 回执后 ack 不掉）。
                  nodeRuntime.enqueue(origin, {
                    ...task,
                    id: String(task.id ?? localAnswers),
                    local: true,
                    fromMachine: selfMachine,
                  });
                  return { ok: true, id: task.id ?? localAnswers, status: 200, local: true, answered: true };
                }

                if (isLocal && localAnswers && !localRoutes.has(localAnswers)) {
                  // 回执，但路由丢了（节点重启过 / 从没登记）：**不能再当新任务** ——
                  // 那会给它补"请回执"提示并新起会话，变成回执套回执。按回执投递。
                  warn(`回执 ${localAnswers} 的本地路由已丢失：按回执投递（可能落到新会话）`);
                  hostLogLine("warn", `回执 ${localAnswers} 的本地路由丢失（节点重启过？），回退为新建会话投递`);
                  deliverToLocalDsh(
                    {
                      id: String(task.id ?? localAnswers),
                      from: String(task.from || "local"),
                      fromMachine: String(task.fromMachine || selfMachine),
                      task: String(task.task ?? "").trim(),
                      thread: String(task.thread || ""),
                      answers: localAnswers,
                      isReply: true,
                      humanReply: true,
                      localReply: true,
                    },
                    "回执（路由丢失）",
                  );
                  return { ok: true, id: task.id ?? localAnswers, status: 200, local: true, answered: true, delivery: "woken" };
                }

                if (isLocal) {
                  const wantAgent = String(task?.toAgent ?? task?.agent ?? "").trim();
                  if (!wantAgent) {
                    // 回执但路由已丢（例如节点重启前派出的任务，localRoutes
                    // 是内存态）：不能报"缺 agent"把回执扔掉 —— 唤醒一个 DSH
                    // 会话投递，用户至少能看到结果。
                    const answers = String(task?.answers ?? "").trim();
                    if (answers) {
                      deliverToLocalDsh(
                        {
                          id: `t-${randomBytes(6).toString("hex")}`,
                          from: String(task.from || "local"),
                          fromMachine: String(task.fromMachine || selfMachine),
                          task: `[Mesh 本机 agent 回执]\n${String(task.task ?? "").trim()}`,
                          thread: String(task.thread || ""),
                        },
                        "回执（本地路由丢失）",
                      );
                      return { ok: true, id: task.id ?? answers, status: 200, local: true, delivery: "woken" };
                    }
                    return { ok: false, error: "本机派发需要 agent（先 mesh_peers 看本机有哪些 agent）" };
                  }
                  const hit = resolveLocalAgent(currentAgents(), { agent: wantAgent });
                  if (!hit) {
                    const candidates = currentAgents().map((a) => a.agentId);
                    return { ok: false, error: `本机没有 agent「${wantAgent}」（候选：${candidates.join("、") || "无"}）` };
                  }
                  const id = task.id || `t-${randomBytes(6).toString("hex")}`;
                  const originAgent = String(task.fromAgent ?? task.stableId ?? "").trim();
                  // 记下"这条本地任务是谁发的"，回执（answers=id）据此送回。
                  // 有真实发起会话（DSH 宿主派发）时优先 session 路由：回执要
                  // 注入那个会话，而不是丢给 dsh 的收件箱（dsh 不轮询）。
                  // 客户端的 fromSessionId 默认等于自己的 stableId，那不是会话。
                  const originSession = String(task.fromSessionId ?? task.originSession ?? "").trim();
                  setLocalRoute(id, localReplyRoute(originSession, originAgent, currentAgents()));
                  const delivered = {
                    ...task,
                    id,
                    local: true,
                    fromMachine: selfMachine,
                    // 补齐机器/agent/会话身份：客户端可能只带了 agentType。
                    fromNodeId: String(task.fromNodeId || discovery.instanceId),
                    fromAgent: originAgent || String(task.fromAgent ?? task.sender?.agentId ?? ""),
                    fromAgentId: originAgent || String(task.fromAgent ?? task.sender?.agentId ?? ""),
                    fromSessionId: String(task.fromSessionId ?? ""),
                    originSession: String(task.originSession ?? ""),
                    sender: {
                      ...(task.sender && typeof task.sender === "object" ? task.sender : {}),
                      version: VERSION,
                      agentId: originAgent || String(task.sender?.agentId ?? ""),
                      nodeId: discovery.instanceId,
                      host: selfHost(),
                    },
                    toAgent: hit.agentId,
                    task: String(task.task ?? ""),
                    receivedAt: new Date().toISOString(),
                    status: "delivered-local",
                  };
                  if (hit.kind === "dsh") {
                    // dsh 是 delegate：没有收件箱轮询，必须唤醒会话。
                    // 同时登记本地回执路由：dsh 用 mesh_run({answers:id, peer:"local",
                    // agent:"<发起方 stableId>"}) 回复时，节点据此送回发起 agent。
                    const originStable = String(task.fromAgent ?? task.stableId ?? "").trim();
                    // 不要覆盖上面算好的 session 路由：重算一次，规则同上。
                    setLocalRoute(id, localReplyRoute(originSession, originStable, currentAgents()));
                    const replyHint = originStable
                      ? `\n\n（完成后请用 mesh_run 回复发起方：peer="local", agent="${originStable}", answers="${id}"。）`
                      : "";
                    deliverToLocalDsh(
                      {
                        id,
                        from: delivered.from,
                        fromMachine: selfMachine,
                        task: `${delivered.task}${replyHint}`,
                        thread: delivered.thread,
                      },
                      "本机派发给 dsh",
                    );
                    return {
                      ok: true,
                      id,
                      status: 200,
                      local: true,
                      deliveredTo: hit.agentId,
                      delivery: "woken",
                      // 有发起 agent 时，回执会经 mesh 回来（不是"只能在 DSH 对话里看"）。
                      repliesViaMesh: !!originStable,
                    };
                  }
                  const hint = replyHintFor(delivered, { selfMachine, originAgent });
                  const delivery = nodeRuntime.enqueue(
                    hit.agentId,
                    hint ? { ...delivered, task: `${delivered.task}${hint}` } : delivered,
                  );
                  delivered.routeDecision =
                    delivery === "queued"
                      ? `已放入 ${hit.agentId} 的收件箱（对方需主动拉取，不会自动执行）`
                      : `已实时推送给 ${hit.agentId}`;
                  log(`本机互发：${originAgent || "?"} → ${hit.agentId}（${id}，${delivery}）`);
                  return { ok: true, id, status: 200, local: true, deliveredTo: hit.agentId, delivery };
                }

                // 客户端派活（远端）：把 `peer`（机器名）解析成对端，再走同一套派发。
                const name = String(task?.peer ?? "").trim();
                if (!name) return { ok: false, error: "task 缺 peer" };
                const found = resolvePeerTarget(discovery, name);
                if (found.error) return { ok: false, error: found.error };
                // 客户端是在回某条入站任务（answers）吗？是的话做会话 id 换向：
                // 回执 from = 接收端会话，to = 发起端会话。
                const answered = task.answers ? inbound.find((t) => t.id === String(task.answers)) : null;
                const swap = answered ? replySessionIds(answered) : null;
                return dispatchTaskToPeer(nodeDeps, {
                  id: task.id,
                  target: found.peer,
                  task: String(task.task ?? ""),
                  thread: task.thread,
                  noWake: task.noWake === true,
                  newSession: task.newSession === true,
                  workspace: task.workspace,
                  human: task.human === true,
                  answers: task.answers ? String(task.answers) : "",
                  // 客户端自报**稳定身份**（stableId，register 时生成的持久 UUID），
                  // 回执据此精确路由回它 —— 名字(agentId)可改，这个不能改。
                  fromAgent: String(task.fromAgent ?? task.stableId ?? "").trim(),
                  // 客户端可以指定对端的哪个 agent（可选）。
                  toAgent: String(task.toAgent ?? task.agent ?? "").trim(),
                  // 会话级寻址：回执时按入站记录换向，普通派发原样透传。
                  fromSessionId: swap?.fromSessionId || String(task.fromSessionId ?? task.from_session_id ?? "").trim(),
                  toSessionId: swap?.toSessionId || String(task.toSessionId ?? task.to_session_id ?? "").trim(),
                  fromTurnId: String(task.fromTurnId ?? task.from_turn_id ?? "").trim(),
                  // 客户端的 agent 类型（CC_desktop / Codex_cli…），进发送方元信息。
                  senderAgentType: String(task.sender?.agentType ?? "").trim(),
                  // 客户端的 agent 身份（stableId）—— fromAgent 本来就是它。
                  senderAgentId: String(task.fromAgent ?? task.sender?.agentId ?? "").trim(),
                  timeoutMs: Number(config.requestTimeoutMs) || 20000,
                });
              },
              onReply: async (taskId) => {
                // 回执路由待接：把客户端的回执转回原对端（需要 outbound 记录带上
                // 来源 agent 的关联）。先记一笔，别静默吞掉。
                log(`收到客户端回执 ${taskId}（回执路由待接）`);
              },
              // 节点把"收件箱被取走"写进宿主日志（见 runtime.js onPoll）：
              // 没有这行，消息消失就永远是悬案。
              log,
              // 对端列表（只读）：MCP resources 用它把每台设备暴露成
              // `mesh://peers/<machine>`，客户端若支持 @ 引用就能看到。
              onWorkbench: () => ({
                self: discovery.selfRecord(),
                peers: discovery.peers().map((p) => ({
                  id: String(p.id ?? ""),
                  machine: String(p.machine ?? ""),
                  online: p.online === true,
                  host: String(p.host ?? ""),
                  port: Number(p.port) || 0,
                  os: String(p.os ?? ""),
                  version: String(p.version ?? ""),
                  agents: Array.isArray(p.agents) ? p.agents : [],
                  defaultAgent: p.defaultAgent ?? null,
                  capabilitySummary: String(p.capabilitySummary ?? ""),
                })),
                localAgents: localAgentView(discovery, bridgeSocket),
                inbound: inbound.slice(-50),
                outbound: outbound.slice(-50),
              }),
              onPeers: () => ({
                peers: discovery.peers().map((p) => ({
                  nodeId: String(p.id ?? ""),
                  machine: String(p.machine ?? ""),
                  online: p.online === true,
                  host: String(p.host ?? ""),
                  port: Number(p.port) || 0,
                  os: String(p.os ?? ""),
                  version: String(p.version ?? ""),
                  agents: (Array.isArray(p.agents) ? p.agents : [])
                    .map((a) => ({ agentId: String(a?.agentId ?? ""), kind: String(a?.kind ?? ""), label: String(a?.label ?? "") }))
                    .filter((a) => a.agentId),
                  defaultAgent: p.defaultAgent ?? null,
                })),
                // 本机也有 agent（DSH/CC/Codex 都注册在节点上）：交互选择时一并列出，
                // 中文名（如「Claude 代码」）因此也能被模糊匹配到。
                self: {
                  machine: discovery.selfRecord().machine,
                  agents: currentAgents().map((a) => ({ agentId: a.agentId, kind: a.kind, label: a.label ?? a.kind })),
                },
              }),
            });

            if (bridgeSocket) {
              // 桥接：交给守护（版本握手 + 看门狗 + 断了自动重注册），并把本机 DSH Web 端口同步给 daemon-node。
              const localWebPort = Number(ctx.get?.("webServer")?.port) || 0;
              const localWebBind = String(ctx.get?.("webServer")?.host ?? "");
              bridgeMark("supervisor-start", { ...(localWebPort ? { webPort: localWebPort, webBind: localWebBind } : {}) });
              const supervisor = startBridgeSupervisor({
                socketPath: bridgeSocket,
                meshHome: bridgeMeshHome(),
                dshHome: bridgeMeshHome() ? "" : (process.env.DSH_HOME || join(homedir(), ".dsh")),
                port: 45917,
                version: VERSION,
                agentId: "dsh:default",
                stableId: discovery.instanceId,
                agent: { kind: "dsh", label: dshSurface() },
                log: (m) => log(`[bridge] ${m}`),
                // daemon 发现表变化 → 立刻刷新 remote-discovery 快照（mesh_peers 实时可见）。
                onPeersChanged: () => { void discovery.refreshNow?.().catch(() => {}); },
                warn,
                onTask: async (task, api) => {
                  const id = String(task?.id ?? "");
                  const text = String(task?.task ?? "");
                  const fromAgent = String(task?.fromAgent ?? "").trim();
                  const fromMachine = String(task?.fromMachine ?? "").trim();
                  const isLocalTask = task?.local === true || !fromMachine;
                  const replyPeer = isLocalTask ? "local" : fromMachine;
                  const replyArgs = [
                    `peer="${replyPeer}"`,
                    ...(fromAgent ? [`agent="${fromAgent}"`] : []),
                    `answers="${id}"`,
                  ].join(", ");
                  const hint = String(task?.answers ?? "").trim()
                    ? ""
                    : `\n\n（完成后直接调用 mesh_run 回执发起方：${replyArgs}，不要额外探测发起方信息。无法回执时请如实说明。）`;
                  // 回执认领：task.answers 指回我们发出过的任务 → 给那条流水盖 replyAt，
                  // 右侧「本会话任务流转」才能显示「已回执」。
                  try {
                    const answerId = String(task?.answers ?? "").trim();
                    if (answerId) {
                      const rec = outbound.find((o) => o && String(o.id) === answerId);
                      if (rec && !rec.replyAt) {
                        rec.replyAt = new Date().toISOString();
                        onHistoryChange?.();
                      }
                    }
                  } catch {
                    /* 记流水失败不影响投递 */
                  }
                  try {
                    deliverToLocalDsh(
                      {
                        id,
                        from: isLocalTask ? `local/${fromAgent || "agent"}` : String(task?.from ?? "mesh"),
                        fromMachine: isLocalTask ? "local" : fromMachine,
                        fromAgent,
                        task: `${text}${hint}`,
                        thread: String(task?.thread ?? ""),
                      },
                      "桥接入站",
                    );
                  } finally {
                    await api.ack([id]);
                  }
                },
              });
              bridgeMark("supervisor-started", { ...(localWebPort ? { webPort: localWebPort, webBind: localWebBind } : {}) });
              ctx.effect?.(() => () => supervisor.stop());
            }
          } catch (err) {
            warn(`起节点 UDS 运行时失败：${err?.message ?? err}`);
          }
        }
        resolvePromise({ port: addr.port, host: addr.address, server });
        } catch (err) {
          // 启动回调里的异常绝不能让宿主崩：插件只是附加能力，坏了只该停用它自己。
          warn(`节点启动异常（插件已停用，DSH 不受影响）：${err instanceof Error ? err.stack ?? err.message : String(err)}`);
          try { server.close(); } catch { /* 可能还没开始监听 */ }
          try { rejectPromise(err); } catch { /* 调用方可能已放弃 */ }
        }
      };
      if (bridgeSocket) {
        // 桥接：不监听，但照样跑节点初始化（ensureDaemon + startBridge）。
        void onListen().catch((err) => {
          warn(`桥接启动异常：${err?.message ?? err}`);
          try { rejectPromise(err); } catch { /* 调用方已放弃 */ }
        });
      } else {
        server.listen(port, bindHost, () => { void onListen(); });
      }
    };
    // 之前这次调用被误删 → start 从未执行，端口永远不监听（普通模式也挂）。
    start(wanted, false);
  });
}

function readJson(req) {
  return new Promise((resolvePromise) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        req.destroy();
        resolvePromise(null);
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolvePromise(null);
      }
    });
    req.on("error", () => resolvePromise(null));
  });
}

// ───────────────────────── agent 工具 ─────────────────────────

function registerTools(ctx, { discovery, config, inbound, outbound, log, warn, threadState, hostDispatched, onHistoryChange, meshSwitch }) {
  const text = (v) => [{ type: "text", text: v }];
  /**
   * 当前开关的一行摘要。所有工具的输出都带上它 —— agent 看到"没有对端"
   * 时，第一件要能分清的事是"真没有"还是"本机自己关了"（这个项目里
   * 把"没答"当成"没有"已经出过一次事故）。
   */
  const switchLine = () => (meshSwitch ? meshSwitch.status().summary : "局域网 开启 · 互联网 开启");
  const lanOff = () => !!(meshSwitch && meshSwitch.status().lan.off);
  const netOff = () => !!(meshSwitch && meshSwitch.status().internet.off);
  const allOff = () => !!(meshSwitch && meshSwitch.status().all);

  ctx.tools.register(
    defineTool({
      name: "mesh_peers",
      description:
        "列出局域网内自动发现的其他 DSH 机器（在线状态、地址、系统、**各自的 agent**）" +
        "以及本机节点上的 agent。派任务前先用它确认目标：可以是机器名，也可以精确到 " +
        "`机器/agentId`；本机 agent 直接互发（peer 写 local）。",
      parameters: {
        includeOffline: { type: "boolean", description: "是否也列出离线机器，默认 true" },
      },
      output: { schema: { type: "string" }, render: (_a, v) => text(v) },
      async execute(args) {
        // 桥接模式：discovery 是 daemon 的快照，先"抽"一次最新（daemon 变了就立刻有）。
        if (typeof discovery.refreshNow === "function") await discovery.refreshNow().catch(() => {});
        const peers = discovery.peers();
        const list = args?.includeOffline === false ? peers.filter((p) => p.online) : peers;
        if (list.length === 0) {
          if (allOff()) {
            return (
              `本机 mesh 已全部关闭（${switchLine()}），所以看不到任何对端 —— 这不代表网络里没有机器。\n` +
              "需要时用 mesh_switch（scope=all, action=on）打开，或让用户在 Mesh 面板「连接 → 一键关闭」里打开。"
            );
          }
          if (lanOff()) {
            return (
              `本机局域网 mesh 已关闭（${switchLine()}），本网段的机器目前不可见。\n` +
              "互联网通道若已配置，可继续用 mesh_peers 看到 tailnet 上的机器。"
            );
          }
          return (
            "没有发现其他 DSH 机器。\n" +
            "用 mesh_scan 主动扫一次本网段（组播常被路由器/防火墙挡住）。\n" +
            "仍找不到就排查：1) 两台机器是否同一网段 2) 对端是否装了 dsh-plugin-mesh 并已重启 DSH " +
            "3) 对端防火墙是否放行这个 TCP 端口\n" +
            `本机: ${machineOf(discovery)} (${preferredAddress()})  · 开关: ${switchLine()}`
          );
        }
        const lines = list.map((p) => {
          const caps = capabilityLine(p);
          const addr = orderedEndpoints(p).length > 0;
          return (
            `${p.online ? "● 在线" : "○ 离线"}  ${p.machine}  ${p.host}:${p.port}  ` +
            `${addr ? "可派发" : "不可寻址（没有 host/port）"}  ${systemsLine(p)}  user=${p.user ?? "?"}` +
            (p.hostname ? `\n    hostname=${p.hostname}` : "") +
            (p.mac ? `  mac=${p.mac}` : "") +
            (caps ? `\n${caps}` : "")
          );
        });
        // 本机 agent：可本机互发（免审批）。标出「你自己」，/ca 选择时要排除它。
        const local = localAgentView(discovery, bridgeSocket);
        const localLines = local.map((a) => {
          const self = a.kind === "dsh";
          return (
            `${a.status === "busy" ? "◐ 忙" : a.status === "offline" ? "○ 离线" : "● 空闲"}  ` +
            `${a.label || a.kind}  ${a.agentId}${self ? "（就是你自己）" : ""}`
          );
        });
        const agentsOf = (p) => {
          const ags = (Array.isArray(p.agents) ? p.agents : []).filter((a) => a && a.agentId);
          return ags.length
            ? `\n    agents: ${ags.map((a) => `${a.agentId}${a.label ? `（${a.label}）` : ""}`).join("、")}`
            : "\n    agents: （旧版对端未上报，交给默认 agent）";
        };
        const peerLines = list.map((p) => {
          const caps = capabilityLine(p);
          // "在线"（组播收得到）≠"可派发"（有 host:port 能连上）。分开写清楚。
          const addressable = orderedEndpoints(p).length > 0;
          const addrTag = addressable ? "可派发" : "不可寻址（没有可用 host/port）";
          return (
            `${p.online ? "● 在线" : "○ 离线"}  ${p.machine}  ${p.host || "?"}:${p.port || "?"}  ${addrTag}  ` +
            `${systemsLine(p)}  user=${p.user ?? "?"}` +
            (p.hostname ? `\n    hostname=${p.hostname}` : "") +
            agentsOf(p) +
            (caps ? `\n${caps}` : "")
          );
        });
        return (
          `发现 ${list.length} 台机器：\n${peerLines.join("\n")}\n\n` +
          `本机 agent（直接互发，peer 写 local；选择目标时排除「你自己」）：\n${localLines.join("\n") || "（无）"}\n\n` +
          `本机: ${machineOf(discovery)} (${preferredAddress()})  · 开关: ${switchLine()}`
        );
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "mesh_scan",
      description:
        "主动扫描网段的 mesh 端口，寻找还没被发现的其他 DSH 机器。" +
        "组播被路由器或防火墙挡住时用这个。可传 range（CIDR，如 192.168.1.0/24）只扫指定网段；" +
        "不传 = 自动网段。扫描需要几秒。",
      parameters: {
        range: { type: "string", description: "可选：CIDR 网段，如 192.168.1.0/24；不传 = 自动网段" },
      },
      output: { schema: { type: "string" }, render: (_a, v) => text(v) },
      async execute(args) {
        const range = String(args?.range ?? "").trim();
        if (allOff()) {
          return "未扫描：本机 mesh 已全部关闭。用 mesh_switch（scope=all, action=on）打开后再扫。";
        }
        if (lanOff()) {
          return (
            "未扫描：本机局域网 mesh 已关闭（不会向本网段发包）。\n" +
            (netOff()
              ? "互联网 mesh 也关着，所以两条路径都不可用。"
              : "互联网通道仍可用：需要找 tailnet 上的机器请用 mesh_switch 之外的方式，或先打开局域网。")
          );
        }
        const before = discovery.peers().length;
        let r;
        if (bridgeSocket) {
          // 桥接模式：节点在 daemon，扫描要打在 daemon 上才会进它的发现表。
          const resp = await fetch(`http://127.0.0.1:45917${DAEMON_HTTP}/scan`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(range ? { range } : {}),
            signal: AbortSignal.timeout(20000),
          });
          const j = await resp.json().catch(() => ({}));
          if (!resp.ok || j.ok === false) return `扫描失败：${j?.error ?? `HTTP ${resp.status}`}`;
          r = { scanned: j.scanned ?? 0, found: j.found ?? 0 };
        } else {
          r = await runScan({ discovery, config, log, warn, reason: "agent 触发扫描", ranges: range ? [range] : undefined });
        }
        const after = discovery.peers();
        const lines = after.map((p) => `${p.online ? "●" : "○"}  ${p.machine}  ${p.host}:${p.port}`).join("\n");
        return (
          `扫描完成：探测 ${r.scanned} 个地址，命中 ${r.found} 台，` +
          `对端总数 ${before} → ${after.length}。\n` +
          (lines || "（仍未发现任何机器）")
        );
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "mesh_peer_add",
      description: "手动添加对端节点地址（ip:port）。用于跨网 / ssh 转发 / VPN 固定地址这类自动发现够不着的情况；会立即探测并持久化。",
      parameters: { address: { type: "string", required: true, description: "对端地址 ip:port，如 127.0.0.1:45931" } },
      output: { schema: { type: "string" }, render: (_a, v) => text(v) },
      async execute(args) {
        const parsed = parsePeerAddress(args?.address);
        if (!parsed) return "地址格式应为 ip:port，例如 127.0.0.1:45931";
        const key = `${parsed.host}:${parsed.port}`;
        if (bridgeSocket) {
          const r = await fetch(`http://127.0.0.1:45917${DAEMON_HTTP}/peer`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ address: key }),
            signal: AbortSignal.timeout(10000),
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || j.ok === false) return `添加失败：${j?.error ?? `HTTP ${r.status}`}`;
          return j.duplicate ? `${key} 已在列表里` : `已添加 ${key}（daemon 正在探测）`;
        }
        const current = manualPeerList(config);
        if (current.includes(key)) return `${key} 已在列表里`;
        const next = [...current, key];
        saveState({ manualPeers: next });
        log(`手动添加对端 ${key}`);
        await probeManualPeers({ discovery, config: { ...config, manualPeers: next }, log }).catch(() => {});
        return `已添加 ${key}，已探测`;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "mesh_peer_remove",
      description: "移除手动添加的对端地址（ip:port）。只删手动列表，不拉黑对方。",
      parameters: { address: { type: "string", required: true, description: "要移除的 ip:port" } },
      output: { schema: { type: "string" }, render: (_a, v) => text(v) },
      async execute(args) {
        const key = String(args?.address ?? "").trim();
        if (!parsePeerAddress(key)) return "地址格式应为 ip:port";
        if (bridgeSocket) {
          const r = await fetch(`http://127.0.0.1:45917${DAEMON_HTTP}/peer/remove`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ address: key }),
            signal: AbortSignal.timeout(10000),
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || j.ok === false) return `移除失败：${j?.error ?? `HTTP ${r.status}`}`;
          return `已移除 ${key}`;
        }
        saveState({ manualPeers: manualPeerList(config).filter((x) => x !== key) });
        log(`手动移除对端 ${key}`);
        return `已移除 ${key}`;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "mesh_run",
      description:
        "把一条任务派给局域网内另一台 DSH 机器上的 agent 执行。异步：立刻返回『已派发』，" +
        "不代表已完成。对端会新建一个会话来跑这个任务，完成后会用同样的方式回派结果。" +
        "注意：纯回执/确认（收到、好的、ack、ping）不要用本工具，那会凭空开一个 agent 会话；" +
        "确实要发这类内容就带 noWake: true。" +
        "同一件事请始终复用同一个 thread 值 —— 对端会据此复用同一个会话，" +
        "既省 token 也让它记得前几轮的结论。不同发起会话请使用不同 thread，避免回复串线。",
      parameters: {
        peer: { type: "string", required: true, description: "目标机器名（用 mesh_peers 查）" },
        task: { type: "string", required: true, description: "任务内容，自然语言描述清楚" },
        thread: { type: "string", description: "线程标识，把同一件事的多条消息串起来；对端据此复用会话" },
        noWake: {
          type: "boolean",
          description: "true = 对端只收进收件箱、不唤醒 agent（用于纯回执/确认，避免开新会话）",
        },
        newSession: {
          type: "boolean",
          description:
            "true = 强制新起一个会话（但会话键不变，仍属于同一场对话）。" +
            "用于『同一件事，但想把上下文清干净重开』；默认 false = 复用同 thread 的既有会话",
        },
        workspace: { type: "string", description: "建议对端使用的工作目录（绝对路径）" },
        agent: {
          type: "string",
          description:
            "交给对端的哪个 agent（agentId 或 stableId，如 claude-code:default）；不填 = 对端默认 agent。对端版本低时会被忽略",
        },
        session: {
          type: "string",
          description:
            "可选：投递到对端的哪个会话（会话 id）。不填 = 对端按会话键自己决定。回执会自动回到本会话",
        },
        answers: {
          type: "string",
          description:
            "可选：在回答哪条任务（填原任务 id，如 t-xxx）。回执发起方时必须带上此参数",
        },
      },
      output: { schema: { type: "string" }, render: (_a, v) => text(v) },
      async execute(args, exec) {
        const peerName = String(args?.peer ?? "").trim();
        const task = String(args?.task ?? "").trim();
        if (!peerName || !task) return "peer 和 task 都必填。";
        if (allOff()) {
          return (
            "任务未派发：本机 mesh 已全部关闭（局域网 + 互联网）。\n" +
            "用 mesh_switch（scope=all, action=on）打开，或请用户在 Mesh 面板「连接 → 一键关闭」里打开。"
          );
        }

        // ── 本机 agent 互发：peer 写 local / 本机 / 本机机器名 ──
        //
        // 技能文案一直这么教（`peer:"local"`），但工具原来只查对端，导致本机
        // 派发失败或走别的入口、任务字段缺失。这里把任务交给**本机节点**统一
        // 处理：本地回执路由、dsh 唤醒、客户端收件箱、replyHint、sender 元信息
        // 都只有一份实现（node/runtime.js 的 onTask），避免两边逻辑漂移。
        //
        // 注意：onTask 先认领 answers（回执），所以同一个分支也能发回执。
        const selfMachine = machineOf(discovery);
        if (isLocalPeer({ peer: peerName, selfMachine })) {
          const targetSocket = bridgeSocket || nodeRuntime?.socketPath;
          if (!targetSocket) return "本机节点未就绪（Mesh 面板可查看状态）。";
          const wantAgent = String(args?.agent ?? "").trim();
          const answers = String(args?.answers ?? "").trim();
          if (!wantAgent && !answers) {
            return "派给本机 agent 需要 agent（先用 mesh_peers 看本机有哪些 agent）。";
          }
          const originSession = exec?.agent?.session?.id ? String(exec.agent.session.id) : "";
          let ack;
          try {
            // 懒加载：uds-channel 依赖 node:net，不能在 index.js 顶层 import
            // （_selftest-reply-route 用 node:vm 加载 index.js 时会卡死）。
            const { udsRequest } = await import("./node/uds-channel.js");
            ack = await udsRequest({
              socketPath: targetSocket,
              message: {
                type: "task",
                task: {
                  peer: "local",
                  from: `${selfMachine}/${safeUser()}`,
                  fromMachine: selfMachine,
                  fromNodeId: discovery.instanceId,
                  fromAgent: discovery.instanceId,
                  fromAgentId: discovery.instanceId,
                  fromSessionId: originSession,
                  originSession,
                  sender: buildSender({
                    version: VERSION,
                    agentType: dshSurface(),
                    agentId: discovery.instanceId,
                    host: selfHost(),
                    nodeId: discovery.instanceId,
                  }),
                  task,
                  thread: args?.thread ? String(args.thread) : "",
                  toAgent: wantAgent,
                  answers,
                  human: false,
                },
              },
              timeoutMs: Number(config.requestTimeoutMs) || 5000,
            });
          } catch (err) {
            return `本机派发失败：${err?.message ?? err}`;
          }
          const r = ack?.result;
          if (!ack?.ok || !r?.ok) {
            return `本机派发失败：${r?.error ?? ack?.error ?? "无响应"}`;
          }
          if (answers) return `已回执给发起方（answers=${answers}）。`;
          // 记录本机派发流水：右侧「本会话任务流转」要能看到这一类任务。
          try {
            outbound.push({
              id: String(r.id ?? ""),
              task,
              thread: args?.thread ? String(args.thread) : "",
              from: `${selfMachine}/${safeUser()}`,
              fromMachine: selfMachine,
              fromNodeId: discovery.instanceId,
              fromSessionId: originSession,
              originSession,
              fromAgent: "dsh:default",
              toAgent: wantAgent,
              toMachine: selfMachine,
              toNodeId: discovery.instanceId,
              at: new Date().toISOString(),
              ok: true,
              status: 200,
              remoteStatus: r.delivery === "queued" ? "queued" : "accepted",
            });
            if (outbound.length > MAX_HISTORY) outbound.shift();
            onHistoryChange?.();
          } catch {
            /* 记流水失败不影响派发 */
          }
          if (r.delivery === "queued") {
            return (
              `已放入 ${wantAgent} 的收件箱（任务 ${r.id}）。客户端需要主动拉取/定时任务处理，可能稍慢；\n` +
              "处理完回执会经 mesh 作为新消息回到本会话。"
            );
          }
          return (
            `已派给本机 ${wantAgent}（任务 ${r.id}）。\n` +
            (r.repliesViaMesh ? "回执会经 mesh 作为新消息回到本会话。" : "回复会出现在那台机器的 DSH 对话里。")
          );
        }

        const matches = findPeersByName(discovery, peerName);
        if (matches.length === 0) {
          const known = discovery.peers().map((p) => p.machine).join(", ") || "（无）";
          return `找不到机器 ${peerName}。当前发现的是: ${known}`;
        }
        if (matches.length > 1) {
          const list = matches.map((p) => `  ${p.machine} @ ${p.host}:${p.port}`).join("\n");
          return (
            `名字 "${peerName}" 同时匹配到 ${matches.length} 台机器，无法确定目标：\n${list}\n` +
            "请改用 <ip>:<port> 指定，或者给其中一台改个名字（Mesh 页面里可以改）。"
          );
        }
        const target = matches[0];
        if (!target.online && orderedEndpoints(target).length === 0) {
          return `机器 ${target.machine} 当前离线，且没有已知地址，任务未派发。`;
        }
        // 显示离线但端点已知：继续派发（心跳过期/组播被挡不代表不可达）。

        const id = `t-${randomBytes(6).toString("hex")}`;
        const payload = {
          id,
          from: `${machineOf(discovery)}/${safeUser()}`,
          fromMachine: machineOf(discovery),
          // 机器身份（权威）：机器名可改，nodeId 不可改。
          fromNodeId: discovery.instanceId,
          task,
          thread: args?.thread ? String(args.thread) : "",
          noWake: args?.noWake === true,
          newSession: args?.newSession === true,
          workspace: args?.workspace ? String(args.workspace) : "",
          originSession: exec?.agent?.session?.id ? String(exec.agent.session.id) : "",
          ...(args?.agent ? { toAgent: String(args.agent).trim() } : {}),
          ...(args?.answers ? { answers: String(args.answers).trim() } : {}),
          // 会话级寻址：from = 产生这条消息的本机会话；to = 指定的对端会话。
          ...(exec?.agent?.session?.id ? { fromSessionId: String(exec.agent.session.id) } : {}),
          ...(args?.session ? { toSessionId: String(args.session).trim() } : {}),
          // 轮次：宿主给得出才带（拿不到就不编）。
          ...(exec?.agent?.session?.turnId !== undefined
            ? { fromTurnId: String(exec.agent.session.turnId) }
            : exec?.agent?.session?.turn !== undefined
              ? { fromTurnId: String(exec.agent.session.turn) }
              : {}),
        };

        // 宿主已经替用户派发过这个 thread：同一个会话再调一次就是对端收两份。
        // 真机上 agent 看到会话里的「派发」很容易这么做，所以在入口挡住。
        if (payload.thread && hostDispatched.has(payload.thread)) {
          const bound = threadState.get(conversationKey({ fromMachine: target.machine, thread: payload.thread }))?.sessionId;
          const here = exec?.agent?.session?.id ? String(exec.agent.session.id) : "";
          if (bound && here && bound === here) {
            return "这条任务已经由宿主发出去（会话里已记录），不需要再调用 mesh_run。请直接告诉用户「等待回执」。";
          }
        }

        // Replies arrive from the target machine, so bind its inbound key
        // before HTTP: the peer may reply before this request completes.
        const replyKey = conversationKey({ fromMachine: target.machine, thread: payload.thread });
        if (replyKey && payload.originSession) {
          if (pendingByConv.has(replyKey)) return "任务未派发：此 thread 正在建立会话，请稍后重试。";
          const previous = threadState.get(replyKey);
          if (previous?.sessionId && previous.sessionId !== payload.originSession) {
            return "任务未派发：thread 已绑定另一会话，请使用新的 thread。";
          }
          threadState.set(replyKey, { ...previous, wakesAt: previous?.wakesAt ?? [], sessionId: payload.originSession });
          saveThreads(threadState);
          // Retain the binding on failure: a timeout does not prove non-delivery.

          // 这条派发是在回某条入站任务吗？是的话声明 `answers`，对端据此按 id
          // 精确认领，不必再靠"同 thread 派过没有"去猜（D-001 / issue #33）。
          //
          // 只认**任务型**入站发出的回执：回执被注入某个会话之后，那个会话接着
          // 发出的东西是新的请求（同一 thread 的第 2 轮），不是回执 —— 否则发起端
          // 自己的第二轮会被对端当成回执吞掉。
          const answering = threadState.get(replyKey)?.answering;
          if (answering && String(answering.sessionId || "") === payload.originSession) {
            payload.answers = String(answering.id);
            // 会话级寻址：回执把会话 id 换回来 ——
            // 原消息 from=A → to=B；回执 from=B（本会话）→ to=A（发起的那个会话）。
            const answered = inbound.find((t) => t.id === payload.answers);
            if (answered) {
              const swap = replySessionIds(answered);
              if (swap.fromSessionId) payload.fromSessionId = swap.fromSessionId;
              if (swap.toSessionId) payload.toSessionId = swap.toSessionId;
            }
            const st = threadState.get(replyKey);
            delete st.answering; // 一次任务只认一次回执；后续派发按新任务算
            threadState.set(replyKey, st);
            saveThreads(threadState);
          }
        }

        const started = Date.now();
        try {
          const res = await peerFetch(target, "/mesh/v1/task", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Dsh-Mesh-Token": currentSecret() },
            body: JSON.stringify(payload),
            timeoutMs: config.requestTimeoutMs,
          });
          const body = await res.json().catch(() => ({}));
          outbound.push({ ...payload, toMachine: target.machine, toNodeId: String(target.id ?? ""), at: new Date().toISOString(), ok: res.ok, status: res.status });
          onHistoryChange?.();
          if (outbound.length > MAX_HISTORY) outbound.shift();

          if (!res.ok) {
            return (
              `派发失败（HTTP ${res.status}）：${body?.error ?? "未知错误"}\n` +
              (res.status === 403 ? "对端开启了 requirePairing 且两端配对码不一致 —— 在插件页面的「配对码」里对齐。" : "")
            );
          }
          const agentNote = payload.toAgent ? peerAgentSupportNote(target) : "";
          return (
            `已派发给 ${target.machine}，任务 id = ${id}，耗时 ${Date.now() - started}ms。\n` +
            (agentNote ? `注意：${agentNote}。\n` : "") +
            "注意：这只代表对方已接收。对端 agent 会在它自己的会话里执行，完成后会把结果回派给你。"
          );
        } catch (err) {
          outbound.push({ ...payload, toMachine: target.machine, toNodeId: String(target.id ?? ""), at: new Date().toISOString(), ok: false, error: String(err?.message ?? err) });
          onHistoryChange?.();
          return `派发失败：${err?.name === "TimeoutError" ? "超时" : err?.message ?? err}`;
        }
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "mesh_tasks",
      description: "查看本机收到的 mesh 任务（对端派来的）和本机派出去的记录。",
      parameters: {},
      output: { schema: { type: "string" }, render: (_a, v) => text(v) },
      async execute() {
        const fmt = (t) => `  [${t.id}] ${t.status}  ${t.from ?? t.toMachine} — ${String(t.task).slice(0, 70)}`;
        const inc = inbound.slice(-20).reverse().map(fmt).join("\n") || "  （无）";
        const out = outbound.slice(-20).reverse().map(fmt).join("\n") || "  （无）";
        return `本机收到的任务:\n${inc}\n\n本机派出的任务:\n${out}`;
      },
    }),
  );

  /**
   * 一键关闭 / 打开。
   *
   * 为什么做成工具而不只是界面按钮：用户经常是在对话里说"把 mesh 关了"，
   * 而且关掉之后往往正是要 agent 继续干活（离线跑长任务）。做成工具，agent
   * 能自己执行并立刻回报"现在还有哪条通道是活的"。
   *
   * 默认动作是**关闭**：这是主动作，也是用户说"关掉"时的意思；打开必须显式传。
   */
  ctx.tools.register(
    defineTool({
      name: "mesh_switch",
      description:
        "一键关闭 / 打开本机 mesh。三种范围：all（全部）、lan（局域网）、internet（互联网 tailnet）。" +
        "关闭立即生效：局域网关闭后不再组播广播、不再扫本网段，对端端口只绑回环；" +
        "互联网关闭后停掉全部 tailnet sidecar（通道配置保留）。" +
        "状态写入 state.json，重启 DSH 后仍保持，直到显式打开。" +
        "界面上同一组开关在 Mesh 面板「连接 → 一键关闭」。",
      parameters: {
        scope: {
          type: "string",
          required: true,
          description: "关闭/打开的范围：all（全部 mesh）、lan（局域网 mesh）、internet（互联网 mesh）",
        },
        action: {
          type: "string",
          description: "off = 关闭（默认），on = 打开",
        },
      },
      output: { schema: { type: "string" }, render: (_a, v) => text(v) },
      async execute(args) {
        if (!meshSwitch) return "本机没有可用的 mesh 开关实现（插件版本过旧）。";
        const scope = normalizeSwitchScope(args?.scope);
        if (!scope) {
          return `scope 不合法：${String(args?.scope ?? "")}。用 all / lan / internet 之一。`;
        }
        const rawAction = String(args?.action ?? "off").trim().toLowerCase();
        if (!["off", "on", "close", "open", "disable", "enable"].includes(rawAction)) {
          return `action 不合法：${rawAction}。用 off（关闭）或 on（打开）。`;
        }
        const wantOff = ["off", "close", "disable"].includes(rawAction);
        const result = await meshSwitch.set({ scope, off: wantOff, by: "tool" });
        const st = result.status;
        const label = MESH_SWITCH_LABEL[scope] ?? scope;
        const lines = [
          `${label}已${wantOff ? "关闭" : "打开"}${result.changed ? "" : "（状态本来就是这样，没有变化）"}。`,
          `当前：${st.summary}`,
          `局域网：${st.lan.off ? "已关闭" : "开启"}` +
            (st.lan.off
              ? ` · 对端端口${st.lan.bind ? `只绑 ${st.lan.bind}` : "已停"}`
              : ` · 监听 ${st.lan.bind || "—"}:${st.lan.port || "—"} · 组播 ${st.lan.multicast ? "开" : "关"}`) +
            (st.lan.note ? ` · 注意：${st.lan.note}` : ""),
          `互联网：${st.internet.off ? "已关闭" : "开启"}` +
            (st.internet.off
              ? ` · 运行中 sidecar ${st.internet.running} 条（配置里启用 ${st.internet.configured} 条，配置保留）`
              : ` · 运行中 ${st.internet.running}/${st.internet.configured} 条`) +
            (st.internet.note ? ` · 注意：${st.internet.note}` : ""),
        ];
        if (!wantOff && scope !== "lan" && st.internet.configured === 0) {
          lines.push("提示：互联网 mesh 没有启用的 tailnet 通道，需要在 Mesh 面板里添加授权码。");
        }
        return lines.join("\n");
      },
    }),
  );

  log("已注册工具 mesh_peers / mesh_run / mesh_tasks / mesh_switch");
}

// ───────────────────────── UI 接口（本地回环） ─────────────────────────

function registerUiRoutes(ctx, { discovery, config, identity, inbound, outbound, log, warn, threadState, hostDispatched, capFor, capOverrides, throttled, waker, onHistoryChange, diagnostics, meshSwitch }) {
  const send = (res, code, payload) => {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length });
    res.end(body);
  };

  const route = (path, handler) =>
    ctx.effect(() =>
      ctx.webServer.register({
        kind: "exact",
        path,
        handler: async (req, res) => {
          try {
            await handler(req, res);
          } catch (err) {
            warn(`UI 路由 ${path} 异常: ${err?.message ?? err}`);
            if (!res.headersSent) send(res, 500, { ok: false, error: String(err?.message ?? err) });
          }
        },
      }),
    );

  /**
   * POST-only wrapper for state-changing routes.
   *
   * Without this a GET (an <img>, a link prefetch, or any local process) can
   * trigger mutations. "/mesh/api/pairing" was the worst: readJson() returns
   * null for a body-less GET, `body?.enabled === true` becomes false, and the
   * empty result was persisted as "pairing disabled" -- a fail-open.
   */
  const post = (path, handler) =>
    route(path, (req, res) =>
      req.method === "POST"
        ? handler(req, res)
        : send(res, 405, { ok: false, error: `method ${req.method} not allowed; use POST` }),
    );

  /** 返回 { peer } 或 { error }，避免撞名时静默挑错机器（规则见模块级 resolvePeerTarget） */
  const findPeer = (name) => resolvePeerTarget(discovery, name);

  /** 重名检测：名字是人手填的，撞名会让 mesh_run --peer 有歧义 */
  /**
   * 重名检测：只在**真正会造成歧义**时报警，即同名且在线的不止一台。
   *
   * 离线的那条不该算 —— 派发本来就会跳过它（findPeer 优先选唯一在线的），
   * 而且它多半是对端重启后的残留、几分钟内自动过期。原来把离线也算进去，
   * 于是对端每重启一次就弹一次「有重名」，用户既改不了（那台机器已经没了），
   * 又要等到过期才消失。
   */
  const duplicateNames = () => {
    const groups = new Map();
    for (const p of discovery.peers()) {
      if (!groups.has(p.machine)) groups.set(p.machine, []);
      groups.get(p.machine).push(p);
    }
    if (!groups.has(identity.name)) groups.set(identity.name, []);
    groups.get(identity.name).push({ host: preferredAddress(), port: discovery.port, online: true, self: true });

    return [...groups.entries()]
      .filter(([, list]) => list.filter((p) => p.online).length > 1)
      .map(([name, list]) => {
        // 带上地址，用户才知道要去哪台机器上改名
        const where = list.filter((p) => p.online).map((p) => `${p.host}:${p.port}`).join("、");
        return `${name}（${where}）`;
      });
  };

  let cachedDaemonTailnet = null;
  let cachedDaemonTailnetAt = 0;
  let daemonTailnetInFlight = false;
  const refreshDaemonTailnet = () => {
    if (!bridgeSocket || daemonTailnetInFlight) return;
    daemonTailnetInFlight = true;
    fetch("http://127.0.0.1:45917/mesh/v1/tailnet", { signal: AbortSignal.timeout(2000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.channels)) {
          cachedDaemonTailnet = data;
          cachedDaemonTailnetAt = Date.now();
        }
      })
      .catch(() => {})
      .finally(() => { daemonTailnetInFlight = false; });
  };
  const daemonTailnetChannelView = (c) => {
    const phase = String(c?.phase || (c?.enabled ? "stopped" : "disabled"));
    const hasLiveState = phase !== "stopped" && phase !== "disabled";
    return {
      id: String(c?.id || ""),
      label: String(c?.label || c?.id || ""),
      controlUrl: String(c?.controlUrl || ""),
      hostname: String(c?.hostname || ""),
      enabled: c?.enabled !== false,
      authKeySaved: Boolean(c?.authKeySaved),
      source: "daemon",
      node: hasLiveState
        ? {
            phase,
            selfIpv4: String(c?.selfIpv4 || ""),
            hostname: String(c?.hostname || ""),
            authUrl: String(c?.authUrl || ""),
            error: String(c?.error || ""),
            hint: String(c?.hint || ""),
            peers: [],
            peersCount: Number(c?.peersCount) || 0,
            reused: Boolean(c?.reused),
          }
        : null,
      recentEvents: [],
    };
  };

  const state = () => {
    // state.json 只读一次：这个接口会被页面轮询，而通道解析内部每次都读文件，
    // 逐字段调用会把一次轮询变成多次磁盘读。
    let channelViews;
    if (bridgeSocket) {
      if (Date.now() - cachedDaemonTailnetAt > 4000) refreshDaemonTailnet();
      channelViews = Array.isArray(cachedDaemonTailnet?.channels)
        ? cachedDaemonTailnet.channels.map(daemonTailnetChannelView)
        : effectiveTailnetChannels(config).map((c) => tailnetChannelView(c, null));
    } else {
      const tailnetChannels = effectiveTailnetChannels(config);
      channelViews = tailnetChannels.map((c) => tailnetChannelView(c, tailnetNodes.get(c.id) ?? null));
    }
    // 兼容旧界面：node / hostname / authKeySaved 取"第一条启用的通道"
    const primary = channelViews.find((c) => c.enabled) ?? channelViews[0] ?? null;
    // 磁盘版本**每次现读**：装好新版本但没重启时，这个接口要立刻显示"磁盘已是新版"，
    // 否则界面会一直按启动时的常量说"没有更新"。
    const diskVersion = readPackageVersion(import.meta.url);
    return {
      ok: true,
      self: {
        machine: identity.name,
        machineSource: identity.source,
        needsName: identity.source === "hostname",
        hostname: hostname(),
        mac: macForAddress(preferredAddress()),
        host: preferredAddress(),
        port: discovery.port,
        instanceId: discovery.instanceId,
        addresses: lanIPv4Addresses(),
        platform: platform(),
        version: VERSION,
        // 磁盘上的版本 vs 本进程加载的版本。两者不一致 = 升级了但没重启，
        // 界面要明说"重启后生效"，否则用户会拿旧行为当新版本的 bug 报上来。
        diskVersion,
        versionDrift: !!diskVersion && diskVersion !== VERSION,
        secret: currentSecret(),
        // 本机的能力名片（对端看到的也是这一份）。**本机直接读采集缓存**，
        // 不走网络 —— 和 mac 一样，"自己的信息"没必要绕一圈。
        capabilities: currentCapabilities(),
        capabilitySummary: summarizeCapabilities(currentCapabilities()),
        // 探测用的 PATH。**只在自检/排障时有意义**：能力采集是在子进程里跑的，
        // 而 DSH 从 GUI 启动时继承的 PATH 可能极简（Homebrew / ~/go/bin 都不在），
        // 于是"机器上明明装了 python 却报没有"。把实际用的 PATH 摆出来，
        // 这类问题一眼可查，不必再靠猜。
        capabilityProbePath: augmentedPath(),
      },
      config: {
        agentPreset: config.agentPreset,
        permissionPreset: config.permissionPreset,
        workspaceRoot: config.workspaceRoot,
        peerTtlMs: config.peerTtlMs,
        announceIntervalMs: config.announceIntervalMs,
        // 必须用生效值，不能用 config —— 这个接口是 UI 读的，
        // 界面开关一改就得立刻反映出来（端到端测试就是在这抓到过一次 stale）。
        requirePairing: pairingRequired(config),
        requirePairingPinned: pairingPinned(config),
        // 生效的节点级审批模式（默认 allow）。界面开关用它渲染。
        requireApproval: resolveApprovalPolicy({ config, state: loadState() }).mode === "ask",
        useMulticast: config.useMulticast !== false,
        scanOnStart: config.scanOnStart !== false,
        scanIntervalMs: config.scanIntervalMs,
        pingIntervalMs: config.pingIntervalMs,
        scanRanges: config.scanRanges ?? [],
        // 手动添加的对端（配置 ∪ state.json）。界面用它在「连接」页列出与删除。
        manualPeers: (() => {
          const own = manualPeerList(config);
          if (!bridgeSocket) return own;
          try {
            const d = readJsonFile(join(meshRoot(), "daemon-manual-peers.json")).data;
            const list = Array.isArray(d?.manualPeers) ? d.manualPeers : [];
            return [...new Set([...own, ...list])];
          } catch {
            return own;
          }
        })(),
        // 对端能力名片超过这个年龄就按"未知"处理（UI 用它渲染"能力信息已过期"）
        capabilityStaleMs: CAPABILITY_STALE_MS,
      },
      // 互联网自组网状态。注意：**绝不回传授权码本身**，只回报"是否已配置"。
      tsnet: {
        // 多 tailnet 通道列表：UI 的主视图
        channels: channelViews,
        /** 有任意一条启用的通道即为 true（旧界面兼容） */
        enabled: channelViews.some((c) => c.enabled),
        /** 旧单通道字段：取第一条启用通道 */
        authKeySaved: Boolean(primary?.authKeySaved),
        controlUrl: primary?.controlUrl ?? "",
        hostname: primary?.hostname ?? "",
        permissionPreset: config.tsnetPermissionPreset || "",
        /** 留空时实际生效的权限，与局域网一致 */
        permissionPresetEffective: config.tsnetPermissionPreset || config.permissionPreset,
        node: primary?.node ?? null,
        recentEvents: primary?.recentEvents ?? [],
      },
      // 一键关闭：期望值 + 真实运行情况 + 偏差说明（界面按它渲染三个开关）
      switch: meshSwitch ? meshSwitch.status() : null,
      // 两级审批策略（默认 allow）：界面根据它渲染开关。
      approvalPolicy: resolveApprovalPolicy({ config, state: loadState() }),
      // 本机节点上的 agent（彼此可见、可互发）。设备详情里展示。
      localAgents: applyAgentAliases(localAgentView(discovery, bridgeSocket), readJsonFile(join(sharedMeshRoot(), "agent-aliases.json")).data ?? {}).map((a) => ({
        agentId: a.agentId,
        kind: a.kind,
        label: a.label ?? a.kind,
        ...(a.defaultLabel ? { defaultLabel: a.defaultLabel } : {}),
        ...(Array.isArray(a.roles) && a.roles.length ? { roles: a.roles } : {}),
        ...(a.note ? { note: a.note } : {}),
        tier: a.tier ?? "",
        wakeLevel: a.wakeLevel,
        status: a.status,
        ...(a.presence ? { presence: a.presence } : {}),
        ...(a.delivery ? { delivery: a.delivery } : {}),
        ...(a.healthView ? { healthView: a.healthView } : {}),
      })),
      // 老对端不上报 agents：给它在展示层补一个「默认 agent」，否则界面 agent 页
      // 里像"看不到这台机器"（派发时仍按 legacy 裁掉 toAgent）。
      peers: discovery.peers().map(withDefaultAgent),
      duplicateNames: duplicateNames(),
      // state.json 的健康状况：损坏 / 从 .bak 恢复时界面要提示，免得用户以为
      // 配对被关掉是自己点的
      stateHealth: { ok: stateHealth.ok, recovered: stateHealth.recovered, error: stateHealth.error },
      // 陌生设备第一次派活时留下的待确认项（本机点「允许」后才执行）
      approvals: inbound
        .filter((t) => t.status === "needs-approval")
        .slice(-10)
        .reverse()
        .map((t) => ({
          id: t.id,
          from: t.from,
          fromMachine: t.fromMachine || "",
          address: t.sourceAddress || "",
          task: String(t.task || "").slice(0, 400),
          receivedAt: t.receivedAt || "",
          human: t.human === true,
        })),
      // 已经点过「允许」的设备：界面可以列出并撤销
      approvedPeers: approvedPeers(),
      inbound: inbound.slice(-30).reverse(),
      outbound: outbound.slice(-30).reverse(),
      // 被限速挡下的 thread：给页面渲染"是否提高上限"的提示
      throttled: [...throttled.entries()].map(([thread, v]) => ({
        thread,
        blocked: v.taskIds.length,
        cap: v.cap,
        defaultCap: config.maxWakesPerThread ?? 0,
        windowMs: config.threadWindowMs ?? 3600000,
        key: v.key || thread,
        overridden: capOverrides.has(v.key || thread),
        firstAt: new Date(v.firstAt).toISOString(),
        lastAt: new Date(v.lastAt).toISOString(),
      })),
    };
  };

  route("/mesh/api/state", (_req, res) => send(res, 200, state()));

  /**
   * 演示用的一次性快照：本机的**真实**系统数据。
   *
   * 为什么需要它：核心价值是"派活出去、结果回来"，但体验它需要第二台机器。
   * 没有第二台机器的人只能看到一个空面板 —— 然后用脚投票。这个接口给
   * 「看演示」提供真实数字（而不是硬编码的假数据），让单机用户也能看到
   * 一次完整的「派发 → 在跑 → 结果」长什么样。
   *
   * 只读、不含任何秘密（没有配对码、没有路径）。演示本身在客户端里跑，
   * 不会建会话、不会花 token、不会写收件箱。
   */
  route("/mesh/api/demo", (_req, res) => {
    const caps = currentCapabilities() ?? {};
    const cores = Number(caps.cpuCores) || cpus().length || 0;
    const memMb = Number(caps.memMb) || Math.round(totalmem() / 1024 / 1024);
    send(res, 200, {
      ok: true,
      demo: true,
      machine: identity.name || hostname(),
      at: new Date().toISOString(),
      platform: platform(),
      release: osRelease(),
      arch: arch() || caps.arch || "",
      hostname: hostname(),
      cpuModel: caps.cpuModel || cpus()[0]?.model || "",
      cpuCores: cores,
      memTotalGb: Math.round((memMb / 1024) * 10) / 10,
      memFreeGb: Math.round((freemem() / 1024 ** 3) * 10) / 10,
      load1: Math.round(loadavg()[0] * 100) / 100,
      uptimeHours: Math.round((uptime() / 3600) * 10) / 10,
      runtimes: Object.entries(caps.runtimes ?? {})
        .slice(0, 4)
        .map(([name, version]) => ({ name, version: String(version) })),
      capabilitySummary: summarizeCapabilities(caps),
    });
  });
  // 只读诊断：UI 的「诊断」卡片用它；与 /mesh/v1/diagnostics 同一份数据。
  route("/mesh/api/diagnostics", (_req, res) => send(res, 200, diagnostics()));

  /**
   * 检查更新：向 npm registry 问一次最新版本。
   *
   * 只读（GET），但要带缓存：
   *   · 成功缓存 30 分钟 —— 主页每次进入都会问一次，不能让面板变成 registry 的
   *     高频客户端；
   *   · 失败只缓存 1 分钟 —— 网络刚恢复时用户点「重新检查」应该马上能成功，
   *     但也不能让离线状态下的反复点按变成打点风暴。
   * 失败一律返回 200 + `{ok:false,error}`：这是「没问到」，不是 HTTP 故障，
   * 界面要把它和「已是最新」分开显示。
   */
  const UPDATE_OK_TTL_MS = 30 * 60 * 1000;
  const UPDATE_FAIL_TTL_MS = 60 * 1000;
  let updateCache = null;
  /** 升级完成后的「待生效」标记：进程仍是旧代码，界面据它给重启/重载而不是再装一次。 */
  const upgradeMarkerPath = () => join(stateDir(), "upgrade.json");
  const pendingUpgradeFrom = (diskVersion) => {
    if (!diskVersion || compareVersions(diskVersion, VERSION) !== 1) return null;
    const marker = readUpgradeMarker(upgradeMarkerPath());
    if (marker && marker.version === diskVersion) {
      return {
        version: diskVersion,
        previous: String(marker.previous || VERSION),
        at: String(marker.at || ""),
        restartRequired: marker.restartRequired === true,
        reloadRequired: marker.reloadRequired === true,
        inferred: false,
      };
    }
    // 没有标记但磁盘比进程新 = 手工装过（或标记没写成），只能保守地提示重启。
    return {
      version: diskVersion,
      previous: VERSION,
      at: "",
      restartRequired: true,
      reloadRequired: false,
      inferred: true,
    };
  };

  route("/mesh/api/update", async (req, res) => {
    const force = /[?&]force=1(?:&|$)/.test(String(req.url || ""));
    const now = Date.now();
    if (!force && updateCache) {
      const ttl = updateCache.report.ok ? UPDATE_OK_TTL_MS : UPDATE_FAIL_TTL_MS;
      if (now - updateCache.at < ttl) {
        return send(res, 200, { ...updateCache.report, cached: true });
      }
    }
    // 磁盘版本**每次现读**：装好新版本但没重启时，这里必须立刻反映磁盘上的版本。
    const diskVersion = readPackageVersion(import.meta.url);
    const marker = readUpgradeMarker(upgradeMarkerPath());
    if (marker && marker.version === VERSION) {
      clearUpgradeMarker(upgradeMarkerPath()); // 已经重启生效
    } else if (marker && marker.version !== diskVersion) {
      clearUpgradeMarker(upgradeMarkerPath()); // 磁盘被回滚或手工改过，标记已失效
    }
    const pendingUpgrade = pendingUpgradeFrom(diskVersion);
    // 5 秒：主页是首屏，等不起更久；两源合计最坏也就 10 秒。
    const latest = await fetchLatestVersion({ timeoutMs: 5000 });
    const report = buildUpdateReport({
      current: VERSION,
      diskVersion,
      latest,
      pluginDir: PLUGIN_DIR,
      pendingUpgrade,
      now: Date.now(),
    });
    updateCache = { at: Date.now(), report };
    if (!report.ok) log(`检查更新失败（不是「已是最新」）: ${report.error}`);
    send(res, 200, report);
  });

  /**
   * 一键升级（写操作，POST + 同源回环守卫）。
   *
   * 顺序：下载新包 → sha512 校验 → 解包到 staging → 真实 import 可加载检查
   * → 备份旧目录 → 原子替换。任何一步失败都保留旧版；只有 ok:true 且
   * installed:true 才代表磁盘已换新（进程仍跑旧代码，需重启或重载界面）。
   */
  let upgradeRunning = false;
  post("/mesh/api/upgrade", async (req, res) => {
    if (!trustedControlRequest(req)) {
      return send(res, 403, { ok: false, error: "升级接口只接受同源回环请求" });
    }
    if (upgradeRunning) return send(res, 409, { ok: false, error: "已经有一次升级在进行中" });
    const body = await readJson(req);
    const version = String(body?.version ?? "").trim();
    const diskVersion = readPackageVersion(import.meta.url);
    // 磁盘已经是目标版本：不重复下载/覆盖，直接按"已装好"回报。
    if (diskVersion === version && compareVersions(version, VERSION) === 1) {
      const pendingUpgrade = pendingUpgradeFrom(diskVersion);
      return send(res, 200, {
        ok: true,
        installed: false,
        upToDate: true,
        version,
        changed: null,
        restartRequired: pendingUpgrade ? pendingUpgrade.restartRequired : true,
        reloadRequired: pendingUpgrade ? pendingUpgrade.reloadRequired : false,
      });
    }
    upgradeRunning = true;
    try {
      const report = await installUpdate({
        version,
        current: VERSION,
        pluginDir: PLUGIN_DIR,
        markerPath: upgradeMarkerPath(),
        log,
      });
      updateCache = null; // 下一次 /update 重新读磁盘版本
      if (!report.ok) warn(`升级失败（${report.stage || "?"}）：${report.error}`);
      send(res, 200, report);
    } finally {
      upgradeRunning = false;
    }
  });

  /**
   * 重启宿主，让新装好的宿主半生效。
   *
   * 走 DSH Desktop 自带的 `desktopSettingsController.restart()`（原生确认 + 有序
   * relaunch，和切换 profile 同一条路）；没有这个入口的宿主返回 mode:"manual"，
   * 让界面明确告诉用户手动重启 —— 不用 shell 脚本，也就没有重启循环那类风险。
   */
  post("/mesh/api/upgrade/restart", async (req, res) => {
    if (!trustedControlRequest(req)) {
      return send(res, 403, { ok: false, error: "重启接口只接受同源回环请求" });
    }
    if (upgradeRunning) return send(res, 409, { ok: false, error: "升级还没结束，稍后再重启" });
    send(res, 200, await requestHostRestart(ctx));
  });

  /**
   * 重载渲染器，让只改了 client 的新版本生效（不重启宿主）。
   * DSH Desktop 有内置入口；其它宿主返回 mode:"self"，由页面自己 reload。
   */
  post("/mesh/api/upgrade/reload", async (req, res) => {
    if (!trustedControlRequest(req)) {
      return send(res, 403, { ok: false, error: "重载接口只接受同源回环请求" });
    }
    send(res, 200, requestHostReload(ctx));
  });

  /**
   * 用户决定提高某个 thread 的限速上限。
   *
   * 提高后立刻放行**最近被挡的那一条**（对话的最新一环），其余仍留在收件箱 ——
   * 一次性全部重放会造成一个新的突发，反而失去限速的意义。
   */
  post("/mesh/api/throttle/raise", async (req, res) => {
    const body = await readJson(req);
    const thread = String(body?.thread ?? "").trim();
    if (!thread) return send(res, 400, { ok: false, error: "thread 必填" });
    const entry = throttled.get(thread);
    if (!entry) return send(res, 404, { ok: false, error: `thread "${thread}" 当前没有被限速` });

    const capKey = entry.key || thread;
    const current = capFor(capKey);
    const requested = Number(body?.cap);
    // 默认在当前基础上翻倍（至少 +10），也可由调用方指定
    const next = Number.isFinite(requested) && requested > current
      ? Math.floor(requested)
      : Math.max(current + 10, current * 2);
    capOverrides.set(capKey, next);
    // 必须显式传入，否则 saveThreads 会从磁盘读回旧值、把手动提高冲掉
    saveThreads(threadState, capOverrides);

    // 放行最新一条；其余保留在收件箱
    const lastId = entry.taskIds[entry.taskIds.length - 1];
    const task = inbound.find((t) => t.id === lastId);
    throttled.delete(thread);
    if (task) {
      log(`用户将 thread "${thread}" 上限提高到 ${next}，放行最新任务 ${lastId}`);
      handleInboundTask(ctx, task, inbound, config, log, warn, waker, threadState, capFor, throttled, onHistoryChange, outbound);
    } else {
      log(`用户将 thread "${thread}" 上限提高到 ${next}（未找到可重放的任务）`);
    }
    return send(res, 200, {
      ok: true,
      thread,
      cap: next,
      replayed: task ? lastId : null,
      remaining: Math.max(0, entry.taskIds.length - 1),
    });
  });

  /** 用户选择"忽略"：清掉提示，不改上限。任务仍留在收件箱。 */
  post("/mesh/api/throttle/dismiss", async (req, res) => {
    const body = await readJson(req);
    const thread = String(body?.thread ?? "").trim();
    if (!thread) return send(res, 400, { ok: false, error: "thread 必填" });
    const entry = throttled.get(thread);
    throttled.delete(thread);
    log(`用户忽略了 thread "${thread}" 的限速提示（上限不变，${entry?.taskIds.length ?? 0} 条仍在收件箱）`);
    return send(res, 200, { ok: true, thread });
  });

  // 首次启动的"起名"接口：存进 state.json，并立刻重新广播
  post("/mesh/api/name", async (req, res) => {
    const body = await readJson(req);
    let name;
    try {
      name = validateMachineName(body?.name);
    } catch (err) {
      return send(res, 400, { ok: false, error: String(err?.message ?? err) });
    }
    if (identity.source === "config") {
      return send(res, 409, {
        ok: false,
        error: "名字由插件配置里的 machineName 指定；要改请改配置，页面上的修改会被配置覆盖。",
      });
    }
    const previous = identity.name;
    saveState({ machineName: name });
    identity.name = name;
    identity.source = "saved";
    discovery.setMachine(name);
    log(`机器名已从 "${previous}" 改为 "${name}"，已重新广播`);
    send(res, 200, { ok: true, name, previous });
  });

  // 自定义本机 agent 的显示名与简短备注（给 LLM 自动选人参考；不改 agentId/stableId）。
  post("/mesh/api/agent-alias", async (req, res) => {
    const body = await readJson(req);
    const agentId = String(body?.agentId ?? "").trim();
    if (!agentId || agentId.length > 200) {
      return send(res, 400, { ok: false, error: "agentId 无效" });
    }
    const aliasPath = join(sharedMeshRoot(), "agent-aliases.json");
    const curRaw = readJsonFile(aliasPath).data;
    const map = curRaw && typeof curRaw === "object" && !Array.isArray(curRaw) ? { ...curRaw } : {};
    const nextAlias = normalizeAgentAlias({ label: body?.label ?? "", roles: body?.roles ?? [], note: body?.note ?? "" });
    if (nextAlias?.label) {
      const conflict = findAliasConflict(localAgentView(discovery, bridgeSocket), map, { agentId, label: nextAlias.label });
      if (conflict) {
        return send(res, 409, {
          ok: false,
          error: `显示名「${nextAlias.label}」已被 ${conflict.conflictAgentId} 使用，请换一个名字`,
          conflict,
        });
      }
    }
    if (nextAlias) map[agentId] = nextAlias;
    else delete map[agentId];
    try {
      writeJsonFile(aliasPath, map);
    } catch (err) {
      return send(res, 500, { ok: false, error: `保存失败：${err?.message ?? err}` });
    }
    log(`agent 别名已更新：${agentId} → ${nextAlias ? JSON.stringify(nextAlias) : "(恢复默认)"}`);
    return send(res, 200, { ok: true, agentId, alias: nextAlias });
  });

  post("/mesh/api/refresh", (_req, res) => {
    const st = meshSwitch ? meshSwitch.status() : null;
    // 关着局域网时 announceNow 是空操作。如实回报，别让界面以为"广播过了"。
    const announced = Boolean(st && !st.lan.off && st.lan.multicast);
    if (announced) discovery.announceNow();
    send(res, 200, { ok: true, announced });
  });

  /**
   * 从设备列表里删掉一条记录。
   *
   * body: `{ id: "<对端 id>" }`
   *
   * 只删记录，不拉黑：`discovery.forget()` 把活跃注册表和「上次见过」缓存
   * 一起抹掉，对方只要还在广播就会在下个心跳周期重新出现。这是刻意的 ——
   * 一台还在线的机器删掉后应该"自己回来"，而不是被永久藏起来（真要它别
   * 出现，去关掉那台机器的 Mesh）。
   *
   * `id` 必填且不能是本机：删本机没有语义，返回 400 而不是静默成功。
   */
  post("/mesh/api/forget", async (req, res) => {
    const body = await readJson(req);
    const id = String(body?.id ?? "").trim();
    if (!id) return send(res, 400, { ok: false, error: "id 必填（对端 id，不是机器名）" });
    if (id === discovery.instanceId) {
      return send(res, 400, { ok: false, error: "不能删除本机" });
    }
    const removed = discovery.forget(id);
    const peers = discovery.peers();
    if (removed) log(`已从设备列表删除 ${id}（对方若还在广播，会重新出现）`);
    send(res, 200, { ok: true, removed, peers });
  });

  /** 桥接模式：这些"作用在节点上"的接口要转给 daemon（插件自己不再当节点）。 */
  const DAEMON_V1 = "/mesh/v1"; // 避免把 daemon 的 /mesh/v1/* 字面量当成插件自己的路由登记
  const daemonProxy = async (path, body) => {
    const r = await fetch(`http://127.0.0.1:45917${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(12000),
    });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, json: j };
  };

  post("/mesh/api/scan-ranges", async (req, res) => {
    const body = await readJson(req);
    if (bridgeSocket) {
      try {
        const r = await daemonProxy(`${DAEMON_V1}/scan-ranges`, body ?? { action: "get" });
        return send(res, r.status, r.json);
      } catch (err) {
        return send(res, 502, { ok: false, error: `daemon 不可用：${err?.message ?? err}` });
      }
    }
    const cur = Array.isArray(loadState().scanRanges) ? loadState().scanRanges : [];
    if (body?.action === "get") return send(res, 200, { ok: true, ranges: cur });
    const raw = body?.ranges !== undefined ? body.ranges : (body?.range ?? "");
    const list = (Array.isArray(raw) ? raw : String(raw).split(/[,，;\s]+/)).map((x) => String(x).trim()).filter(Boolean);
    saveState({ scanRanges: list });
    return send(res, 200, { ok: true, ranges: list });
  });

  post("/mesh/api/scan", async (req, res) => {
    if (bridgeSocket) {
      const body = await readJson(req);
      try {
        const r = await daemonProxy(`${DAEMON_V1}/scan`, body ?? {});
        return send(res, r.status, r.json);
      } catch (err) {
        return send(res, 502, { ok: false, error: `daemon 不可用：${err?.message ?? err}` });
      }
    }
    // 局域网关着就别发包（按钮叫「局域网探测」，不能偷偷改成只扫 tailnet）
    if (meshSwitch && meshSwitch.status().lan.off) {
      return send(res, 409, {
        ok: false,
        closed: true,
        error: "局域网 mesh 已关闭 —— 在「连接 → 一键关闭」里打开后再探测",
      });
    }
    const body = await readJson(req);
    const range = String(body?.range ?? "").trim();
    try {
      const result = await runScan({ discovery, config, log, warn, reason: "手动扫描", ranges: range ? [range] : undefined });
      send(res, 200, { ok: true, ...result, peers: discovery.peers() });
    } catch (err) {
      send(res, 500, { ok: false, error: String(err?.message ?? err) });
    }
  });

  /**
   * 手动添加一个对端地址（`ip:port`）。
   *
   * 用途：对端不在同一网段、组播也不通，但有一条确定的通路（ssh 端口转发、
   * VPN 里的固定地址、跨网映射）。写进 state.json 的 `manualPeers`，重启后仍在；
   * 立刻探一次，成功就直接出现在设备列表里，不用等下一轮扫描。
   *
   * body: `{ address: "127.0.0.1:45931" }`
   */
  post("/mesh/api/peers/manual", async (req, res) => {
    const body = await readJson(req);
    if (bridgeSocket) {
      try {
        const r = await daemonProxy(`${DAEMON_V1}/peer`, { address: body?.address });
        return send(res, r.status, r.json);
      } catch (err) {
        return send(res, 502, { ok: false, error: `daemon 不可用：${err?.message ?? err}` });
      }
    }
    const parsed = parsePeerAddress(body?.address);
    if (!parsed) {
      return send(res, 400, { ok: false, error: "地址格式应为 ip:port，例如 127.0.0.1:45931" });
    }
    const key = `${parsed.host}:${parsed.port}`;
    const current = manualPeerList(config);
    if (current.includes(key)) {
      return send(res, 200, { ok: true, duplicate: true, manualPeers: current, peers: discovery.peers() });
    }
    const next = [...current, key];
    saveState({ manualPeers: next });
    log(`手动添加对端 ${key}`);
    // 先探一次：让界面上的「添加」立刻有反应，而不是等 60 秒后的下一轮扫描
    try {
      await probeManualPeers({ discovery, config: { ...config, manualPeers: next }, log });
    } catch {
      /* 探测失败不影响"已保存"这件事 */
    }
    send(res, 200, { ok: true, manualPeers: next, peers: discovery.peers() });
  });

  /**
   * 删除一个手动添加的对端地址。
   *
   * 只从手动列表里删（state.json），**不拉黑**：如果它同时能被组播/扫描发现，
   * 下一个心跳周期照样会回来 —— 这里删的是"我手动指定的这条路"，不是这台机器。
   *
   * body: `{ address: "127.0.0.1:45931" }`
   */
  post("/mesh/api/peers/manual/remove", async (req, res) => {
    const body = await readJson(req);
    if (bridgeSocket) {
      try {
        const r = await daemonProxy(`${DAEMON_V1}/peer/remove`, { address: body?.address });
        return send(res, r.status, r.json);
      } catch (err) {
        return send(res, 502, { ok: false, error: `daemon 不可用：${err?.message ?? err}` });
      }
    }
    const key = String(body?.address ?? "").trim();
    if (!parsePeerAddress(key)) {
      return send(res, 400, { ok: false, error: "地址格式应为 ip:port" });
    }
    const pinnedByConfig = (Array.isArray(config.manualPeers) ? config.manualPeers : [])
      .some((raw) => {
        const p = parsePeerAddress(raw);
        return p && `${p.host}:${p.port}` === key;
      });
    const next = manualPeerList(config).filter((addr) => addr !== key);
    saveState({ manualPeers: next });
    log(`手动移除对端 ${key}${pinnedByConfig ? "（配置文件里仍钉着这一条）" : ""}`);
    send(res, 200, {
      ok: true,
      manualPeers: next,
      pinnedByConfig,
      peers: discovery.peers(),
    });
  });

  /**
   * 审批策略开关（两级）：节点级 / agent 整体级 / agent 内单设备级。
   *
   * 默认**允许**；把某级设为 ask 才需要用户手动点允许。写 state.json 的
   * `approval`（配置里 requireApproval 仍可钉死节点级）。
   *
   * 用法：
   *   {mode:"ask"}                        → 节点级
   *   {agentId:"dsh:default", mode:"ask"} → agent 整体级
   *   {agentId, peer:"hos", mode:"ask"}   → 单设备；mode:null 删除该条
   */
  post("/mesh/api/approval/policy", async (req, res) => {
    const body = await readJson(req);
    const mode = body?.mode;
    const agentId = String(body?.agentId ?? "").trim();
    const peerKey = String(body?.peer ?? "").trim().toLowerCase();
    if (mode !== undefined && mode !== null && mode !== "allow" && mode !== "ask" && mode !== "inherit") {
      return send(res, 400, { ok: false, error: "mode 只能是 allow / ask / inherit" });
    }
    const current = sanitizeApprovalPolicy(loadState().approval);
    if (!agentId && !peerKey) {
      if (mode !== "allow" && mode !== "ask") return send(res, 400, { ok: false, error: "节点级 mode 只能是 allow / ask" });
      current.mode = mode;
      saveState({ approval: current });
      log(`审批策略：节点级 → ${mode}`);
      return send(res, 200, { ok: true, approval: current });
    }
    // 节点级单设备（面板设备列表上的开关）：{peer, mode}
    if (!agentId) {
      if (mode === null) delete current.peers[peerKey];
      else if (mode === "allow" || mode === "ask") current.peers[peerKey] = mode;
      else return send(res, 400, { ok: false, error: "单设备 mode 只能是 allow / ask / null" });
      saveState({ approval: current });
      log(`审批策略：设备 ${peerKey} → ${mode ?? "默认"}`);
      return send(res, 200, { ok: true, approval: current });
    }
    const agent = current.agents[agentId] ?? { mode: "inherit", peers: {} };
    if (peerKey) {
      if (mode === null) delete agent.peers[peerKey];
      else if (mode === "allow" || mode === "ask") agent.peers[peerKey] = mode;
      else return send(res, 400, { ok: false, error: "单设备 mode 只能是 allow / ask / null" });
    } else {
      agent.mode = mode ?? "inherit";
    }
    current.agents[agentId] = agent;
    saveState({ approval: current });
    log(`审批策略：${agentId}${peerKey ? ` / ${peerKey}` : ""} → ${mode ?? "inherit"}`);
    return send(res, 200, { ok: true, approval: current });
  });

  /**
   * 界面上的「配对码开关」。
   *
   * 为什么需要这个接口：原来开启配对只能改 profile 的 cordis.patch.yml 再重启，
   * 而页面上却明晃晃写着"未启用（默认）"—— 用户在页面上找不到开关，实测就问
   * 了一句"启动开关在哪？"。状态能看见、却改不了，比不显示更让人困惑。
   *
   * 写进 state.json 而不是改写用户的配置文件：配置文件是用户手写的、还带着注释，
   * 程序去改它风险太大（YAML 注释会被吃掉）。这也是 tsnet 开关一直在用的做法。
   * 配置里写死 requirePairing: true 的情况仍然优先（部署方能强制）。
   */
  post("/mesh/api/pairing", async (req, res) => {
    const body = await readJson(req);
    if (typeof body?.enabled !== "boolean") {
      return send(res, 400, { ok: false, error: "enabled 必须是布尔值" });
    }
    const want = body.enabled;
    if (pairingPinned(config)) {
      return send(res, 409, {
        ok: false,
        error: "配对码已由插件配置 requirePairing: true 固定开启，界面无法关闭",
      });
    }
    saveState({ requirePairing: want });
    log(`配对码${want ? "已启用" : "已停用"}（界面切换，立即生效，无需重启）`);
    return send(res, 200, { ok: true, requirePairing: want });
  });

  /**
   * 陌生设备第一次派活：本机点「允许」或「拒绝」。
   *
   * body: `{ id: string, action: "allow" | "deny" }`
   *
   * 允许 = 把这台设备写进 state.json 的 approvedPeers，并**立刻**执行那条
   * 被扣下的任务（它一直躺在收件箱里，状态 needs-approval）；拒绝 = 只把记录
   * 标成 rejected，不执行。两者都不改用户的配置文件。
   */
  post("/mesh/api/approval", async (req, res) => {
    const body = await readJson(req);
    const id = String(body?.id ?? "").trim();
    const action = String(body?.action ?? "").trim();
    if (!id || (action !== "allow" && action !== "deny")) {
      return send(res, 400, { ok: false, error: "需要 id 与 action（allow / deny）" });
    }
    const rec = inbound.find((t) => t.id === id);
    if (!rec) return send(res, 404, { ok: false, error: "这条派发已经不在收件箱里（可能已处理）" });
    if (rec.status !== "needs-approval") {
      return send(res, 409, { ok: false, error: `这条派发当前是「${rec.status}」，不需要再确认` });
    }
    const peer = peerOfTask(rec);
    if (action === "deny") {
      rec.status = "rejected";
      rec.routeDecision = "本机拒绝：未信任这台设备";
      onHistoryChange?.();
      log(`已拒绝来自 ${rec.from} 的派发 ${rec.id}`);
      return send(res, 200, { ok: true, action, id });
    }
    rememberApprovedPeer(peer);
    rec.status = "accepted";
    rec.routeDecision = `已允许「${peer.machine || peer.address}」，开始处理`;
    onHistoryChange?.();
    log(`已允许 ${peer.machine || peer.address}，继续处理 ${rec.id}`);
    // 指定了 agent 的任务，批准后也要走同一套路由（否则会被塞给 dsh）。
    const routed = deliverToAgentIfTargeted(rec, { log, onHistoryChange, selfMachine: discovery.selfRecord().machine, selfNodeId: discovery.instanceId });
    if (!routed.handled) {
      try {
        handleInboundTask(ctx, rec, inbound, config, log, warn, waker, threadState, capFor, throttled, onHistoryChange, outbound);
      } catch (err) {
        warn(`允许后处理入站任务异常: ${err?.message ?? err}`);
      }
    }
    return send(res, 200, { ok: true, action, id, from: rec.from, machine: peer.machine });
  });

  /** 撤销一台设备的信任：下次它再派活会重新问一遍。 */
  post("/mesh/api/approval/revoke", async (req, res) => {
    const body = await readJson(req);
    const target = String(body?.machine ?? body?.address ?? "").trim();
    if (!target) return send(res, 400, { ok: false, error: "machine 必填" });
    const next = forgetApprovedPeer(target);
    log(`已撤销对「${target}」的信任（剩 ${next.length} 台）`);
    return send(res, 200, { ok: true, approvedPeers: next });
  });

  /**
   * 界面上的「一键关闭」。
   *
   * body: `{ scope: "all"|"lan"|"internet", off: boolean }`
   *
   * 和配对码开关一样写 state.json（不改用户的 cordis.patch.yml），
   * 但**会跨重启保持**：一键关闭的语义是"我现在不想让这台机器被找到、被派活"，
   * 重启后自己悄悄恢复是最坏的结果。
   *
   * `off` 必须是布尔值：`body?.off === true` 这种写法在 GET/空 body 上会变成
   * false，那是"悄悄打开"—— 和 pairing 那次 fail-open 同一类错误，这里直接
   * 400 拒掉。
   */
  post("/mesh/api/switch", async (req, res) => {
    const body = await readJson(req);
    const scope = normalizeSwitchScope(body?.scope);
    if (!scope) {
      return send(res, 400, { ok: false, error: "scope 必须是 all / lan / internet 之一" });
    }
    if (typeof body?.off !== "boolean") {
      return send(res, 400, { ok: false, error: "off 必须是布尔值（true = 关闭，false = 打开）" });
    }
    if (!meshSwitch) return send(res, 503, { ok: false, error: "开关实现不可用（插件版本过旧）" });
    try {
      const result = await meshSwitch.set({ scope, off: body.off, by: "ui" });
      return send(res, 200, { ok: true, changed: result.changed, scope, switch: result.status });
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err?.message ?? err) });
    }
  });

  post("/mesh/api/secret", async (req, res) => {
    const body = await readJson(req);
    const secret = String(body?.secret ?? "").trim();
    if (secret.length < 16) return send(res, 400, { ok: false, error: "配对码至少 16 个字符" });
    saveState({ secret });
    discovery.announceNow();
    log("配对码已更新");
    send(res, 200, { ok: true });
  });

  // ─────────────── 互联网自组网（tailnet）───────────────

  // 无论节点是启动时创建还是后来从界面启动的，插件卸载时都收干净。
  ctx.effect(() => () => {
    for (const node of tailnetNodes.values()) node.stop().catch(() => {});
    tailnetNodes.clear();
  });

  /** 通道列表是否被插件配置钉死（此时界面只能看，不能改）。 */
  const tailnetChannelsPinned = () => Array.isArray(config.tsnetChannels) && config.tsnetChannels.length > 0;

  /** 把当前生效的通道列表转成对外视图（不回传授权码）。 */
  const tailnetViews = () =>
    effectiveTailnetChannels(config).map((c) => tailnetChannelView(c, tailnetNodes.get(c.id) ?? null));

  /**
   * 保存 tailnet 配置（多通道）。
   *
   * 两种形态：
   *   · `{ channels: [...] }` —— 整体替换通道列表（界面走这条）
   *   · 旧的单通道字段 `{ authKey, controlUrl, hostname, enabled }` —— 兼容老页面
   *
   * 授权码存进 state.json（0600），所以**只需要输入一次**，重启不用再填。
   * 某项的 `authKey` 传空串表示"不改动已保存的值"；要清掉就传
   * `clearAuthKey: true`，避免界面回显后又被空值覆盖。
   */
  post("/mesh/api/tsnet/config", async (req, res) => {
    const body = await readJson(req);
    if (bridgeSocket) {
      try {
        const r = await fetch("http://127.0.0.1:45917/mesh/v1/tailnet/config", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body ?? {}),
          signal: AbortSignal.timeout(8000),
        });
        const data = await r.json().catch(() => ({ ok: false, error: "daemon 响应异常" }));
        if (r.ok && Array.isArray(data?.channels)) {
          cachedDaemonTailnet = data;
          cachedDaemonTailnetAt = Date.now();
        }
        return send(res, r.status, data);
      } catch (err) {
        return send(res, 502, { ok: false, error: `转发 daemon tailnet/config 失败：${err?.message ?? err}` });
      }
    }

    if (Array.isArray(body?.channels)) {
      if (tailnetChannelsPinned()) {
        return send(res, 409, {
          ok: false,
          error: "通道列表已由插件配置 tsnetChannels 固定，界面不能修改",
        });
      }
      const existing = effectiveTailnetChannels(config);
      const byId = new Map(existing.map((c) => [c.id, c]));
      const used = new Set();
      const next = [];
      for (const item of body.channels) {
        if (!item || typeof item !== "object") continue;
        const rawLabel = String(item.label ?? "").trim().slice(0, 60);
        const rawControl = String(item.controlUrl ?? "").trim();
        let id = channelKey(item.id, "");
        if (!id) {
          // 新通道：宿主生成稳定 id。之后改显示名不会改变设备身份。
          do {
            id = `ch-${randomBytes(4).toString("hex")}`;
          } while (used.has(id) || byId.has(id) && !item.id);
        }
        if (used.has(id)) {
          return send(res, 400, { ok: false, error: `通道 id 重复：${id}` });
        }
        used.add(id);
        const prev = byId.get(id);
        const incomingKey = typeof item.authKey === "string" ? item.authKey.trim() : "";
        const authKey = item.clearAuthKey === true ? "" : incomingKey || prev?.authKey || "";
        next.push({
          id,
          label: rawLabel || prev?.label || `Tailnet ${next.length + 1}`,
          authKey,
          controlUrl: rawControl || prev?.controlUrl || "",
          hostname: String(item.hostname ?? "").trim() || prev?.hostname || "",
          enabled: item.enabled !== false,
        });
      }
      // 允许清空：这是"彻底关掉跨网络组网"的唯一可靠路径。必须同时清掉旧版
      // 单通道字段 —— 否则空列表会退回旧字段，把刚删掉的通道又变出来。
      if (next.length === 0) {
        await stopTailnetChannel("", discovery);
        saveState({
          tsnetChannels: [],
          tsnetEnabled: false,
          tsnetAuthKey: "",
          tsnetControlUrl: "",
          tsnetHostname: "",
        });
        log("tailnet 通道已全部删除，跨网络组网关闭");
        return send(res, 200, { ok: true, channels: [], enabled: false, authKeySaved: false, controlUrl: "", hostname: "" });
      }
      saveState({
        tsnetChannels: next,
        // 旧字段跟着走，避免老版本页面/回退时看到"未启用"
        tsnetEnabled: next.some((c) => c.enabled),
      });
      // 停掉被删掉、已禁用、或连接参数已变的通道；新配置由 /tsnet/start 拉起。
      // 参数变了却继续跑旧 sidecar，会留下"配置显示 A、实际连的是 B"的假象。
      for (const [id, node] of [...tailnetNodes.entries()]) {
        const spec = next.find((c) => c.id === id);
        const keep = spec && spec.enabled && node.signature === channelSignature(spec);
        if (!keep) {
          tailnetNodes.delete(id);
          await node.stop().catch(() => {});
        }
      }
      syncTailnetMeta(discovery);
      const views = tailnetViews();
      log(`tailnet 通道已保存：${next.map((c) => `${c.label}(${c.id})`).join("、")}`);
      return send(res, 200, {
        ok: true,
        channels: views,
        // 旧界面字段（取第一条启用通道）
        enabled: next.some((c) => c.enabled),
        authKeySaved: views.some((v) => v.authKeySaved),
        controlUrl: views[0]?.controlUrl ?? "",
        hostname: views[0]?.hostname ?? "",
      });
    }

    // ── 旧版单通道字段（兼容已部署页面 / 脚本）──
    //
    // 如果已经有多通道列表，就作用到第一条（优先 default）通道上。
    // 直接忽略会变成"界面说保存成功、实际什么都没变"—— 这个项目最怕的静默失败。
    const currentChannels = effectiveTailnetChannels(config);
    if (currentChannels.length > 0 && !tailnetChannelsPinned()) {
      const next = currentChannels.map((c) => ({
        id: c.id,
        label: c.label,
        authKey: c.authKey,
        controlUrl: c.controlUrl,
        hostname: c.hostname,
        enabled: c.enabled,
      }));
      const target = next.find((c) => c.id === "default") ?? next[0];
      if (typeof body?.authKey === "string" && body.authKey.trim()) target.authKey = body.authKey.trim();
      if (body?.clearAuthKey === true) target.authKey = "";
      if (typeof body?.controlUrl === "string") target.controlUrl = body.controlUrl.trim();
      if (typeof body?.hostname === "string") target.hostname = body.hostname.trim();
      if (typeof body?.enabled === "boolean") target.enabled = body.enabled;
      saveState({ tsnetChannels: next, tsnetEnabled: next.some((c) => c.enabled) });
      log(`tailnet 配置已更新（作用于通道 ${target.id}）：启用=${target.enabled} 授权码=${target.authKey ? "已保存" : "未设置"}`);
      const views = tailnetViews();
      return send(res, 200, {
        ok: true,
        channels: views,
        authKeySaved: views.some((v) => v.authKeySaved),
        controlUrl: target.controlUrl ?? "",
        hostname: target.hostname ?? "",
        enabled: views.some((v) => v.enabled),
      });
    }

    const patch = {};
    if (typeof body?.authKey === "string" && body.authKey.trim()) patch.tsnetAuthKey = body.authKey.trim();
    if (body?.clearAuthKey === true) patch.tsnetAuthKey = "";
    if (typeof body?.controlUrl === "string") patch.tsnetControlUrl = body.controlUrl.trim();
    if (typeof body?.hostname === "string") patch.tsnetHostname = body.hostname.trim();
    if (typeof body?.enabled === "boolean") patch.tsnetEnabled = body.enabled;
    const saved = saveState(patch);
    log(
      `tailnet 旧版单通道配置已更新：启用=${saved.tsnetEnabled === true} ` +
        `授权码=${patch.tsnetAuthKey ? "已保存" : saved.tsnetAuthKey ? "保留原值" : "未设置"} ` +
        `控制服务器=${saved.tsnetControlUrl || "官方"}`,
    );
    return send(res, 200, {
      ok: true,
      channels: tailnetViews(),
      // 绝不回传授权码内容，只回报是否已配置
      authKeySaved: Boolean(saved.tsnetAuthKey),
      controlUrl: saved.tsnetControlUrl ?? "",
      hostname: saved.tsnetHostname ?? "",
      enabled: saved.tsnetEnabled === true,
    });
  });

  /**
   * 启动（或按最新配置重启）tailnet 通道。
   *
   * body.id 省略 = 启动所有启用的通道（兼容旧页面点「只启动」）。
   */
  post("/mesh/api/tsnet/start", async (req, res) => {
    if (bridgeSocket) {
      const body = await readJson(req);
      try {
        const r = await fetch("http://127.0.0.1:45917/mesh/v1/tailnet/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body ?? {}),
          signal: AbortSignal.timeout(30000),
        });
        const data = await r.json().catch(() => ({ ok: false, error: "daemon 响应异常" }));
        if (r.ok && Array.isArray(data?.channels)) {
          cachedDaemonTailnet = data;
          cachedDaemonTailnetAt = Date.now();
        }
        return send(res, r.status, data);
      } catch (err) {
        return send(res, 502, { ok: false, error: `转发 daemon tailnet/start 失败：${err?.message ?? err}` });
      }
    }
    if (meshSwitch && meshSwitch.status().internet.off) {
      return send(res, 409, {
        ok: false,
        closed: true,
        error: "互联网 mesh 已关闭 —— 在「连接 → 一键关闭」里打开后再启动通道",
      });
    }
    const body = await readJson(req);
    const wantId = String(body?.id ?? "").trim();
    const all = effectiveTailnetChannels(config);
    const targets = wantId ? all.filter((c) => c.id === channelKey(wantId)) : all.filter((c) => c.enabled);
    if (targets.length === 0) {
      return send(res, 404, { ok: false, error: wantId ? `没有 id 为 ${wantId} 的通道` : "没有启用的 tailnet 通道" });
    }
    const started = [];
    for (const channel of targets) {
      try {
        const { reused } = await startTailnetChannel(channel, {
          config,
          discovery,
          log,
          warn,
          machineName: identity.name,
        });
        started.push({ id: channel.id, ok: true, reused });
      } catch (err) {
        started.push({ id: channel.id, ok: false, error: String(err?.message ?? err) });
      }
    }
    await runScan({ discovery, config, log, warn, reason: "tailnet 手动扫描" }).catch(() => {});
    const ok = started.some((r) => r.ok);
    const first = targets[0];
    return send(res, 200, {
      ok,
      results: started,
      error: ok ? undefined : started.map((r) => `${r.id}: ${r.error}`).join("；"),
      node: tailnetNodes.get(first.id)?.status() ?? null,
      channels: tailnetViews(),
    });
  });

  /**
   * 停止 tailnet 通道（body.id 省略 = 全部）。
   *
   * 这里**不能**传 keepRemote：stop() 在 "非 owner 或 keepRemote" 时走保留分支，
   * 而无条件传 true 会让本实例自己拉起的 sidecar 也停不掉（实测点「停止」后
   * 进程仍在跑、rendezvous 也没清）。不传参数即按归属判断：自己拉起的关掉，
   * 复用别人的只注销自己的 forward。
   */
  post("/mesh/api/tsnet/stop", async (req, res) => {
    const body = await readJson(req);
    if (bridgeSocket) {
      try {
        const r = await fetch("http://127.0.0.1:45917/mesh/v1/tailnet/stop", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body ?? {}),
          signal: AbortSignal.timeout(10000),
        });
        const data = await r.json().catch(() => ({ ok: false, error: "daemon 响应异常" }));
        if (r.ok && Array.isArray(data?.channels)) {
          cachedDaemonTailnet = data;
          cachedDaemonTailnetAt = Date.now();
        }
        return send(res, r.status, data);
      } catch (err) {
        return send(res, 502, { ok: false, error: `转发 daemon tailnet/stop 失败：${err?.message ?? err}` });
      }
    }
    const wantId = String(body?.id ?? "").trim();
    const stopped = await stopTailnetChannel(wantId ? channelKey(wantId) : "", discovery);
    log(`tailnet ${wantId ? `通道 ${wantId} ` : "全部通道"}已停止（${stopped} 个）`);
    return send(res, 200, { ok: true, stopped, channels: tailnetViews() });
  });

  /** 清掉节点身份重新登录（授权码失效 / 换账号时用）。body.id 省略 = 所有在跑的通道。 */
  post("/mesh/api/tsnet/relogin", async (req, res) => {
    const body = await readJson(req);
    if (bridgeSocket) {
      try {
        const r = await fetch("http://127.0.0.1:45917/mesh/v1/tailnet/relogin", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body ?? {}),
          signal: AbortSignal.timeout(15000),
        });
        const data = await r.json().catch(() => ({ ok: false, error: "daemon 响应异常" }));
        if (r.ok && Array.isArray(data?.channels)) {
          cachedDaemonTailnet = data;
          cachedDaemonTailnetAt = Date.now();
        }
        return send(res, r.status, data);
      } catch (err) {
        return send(res, 502, { ok: false, error: `转发 daemon tailnet/relogin 失败：${err?.message ?? err}` });
      }
    }
    const wantId = String(body?.id ?? "").trim();
    const ids = wantId ? [channelKey(wantId)] : [...tailnetNodes.keys()];
    const nodes = ids.map((id) => tailnetNodes.get(id)).filter(Boolean);
    if (nodes.length === 0) return send(res, 409, { ok: false, error: "互联网组网未启动" });
    const done = [];
    for (const node of nodes) {
      try {
        await node.relogin();
        if (discovery.port) await node.registerForward(discovery.port);
        done.push({ id: node.channelKey, ok: true, node: node.status() });
      } catch (err) {
        done.push({ id: node.channelKey, ok: false, error: String(err?.message ?? err), node: node.status() });
      }
    }
    syncTailnetMeta(discovery);
    const ok = done.some((r) => r.ok);
    return send(res, 200, {
      ok,
      results: done,
      node: nodes[0].status(),
      channels: tailnetViews(),
    });
  });

  /**
   * 重新下载 sidecar 二进制（下载损坏或换平台时用）。
   *
   * 二进制是**整机共享**的：先停掉所有通道再换文件，否则 Windows 上文件锁着
   * 换不掉；换完不自动重启，按旧行为留给用户点「连接」。
   */
  post("/mesh/api/tsnet/reinstall", async (req, res) => {
    const body = await readJson(req);
    const wantId = String(body?.id ?? "").trim();
    const channels = effectiveTailnetChannels(config);
    const target = (wantId ? channels.find((c) => c.id === channelKey(wantId)) : null) ?? channels[0] ?? null;
    if (!target) return send(res, 409, { ok: false, error: "还没有配置 tailnet 通道" });
    await stopTailnetChannel("", discovery);
    const node = new TsnetNode({ config, channel: target, log, warn, machineName: identity.name });
    try {
      const r = await node.reinstallBinary();
      return send(res, 200, { ok: true, path: r.path, source: r.source });
    } catch (err) {
      return send(res, 200, { ok: false, error: String(err?.message ?? err) });
    }
  });

  /** 只扫 tailnet，不扫局域网。body.id 省略 = 所有在跑的通道。 */
  post("/mesh/api/tsnet/scan", async (req, res) => {
    if (meshSwitch && meshSwitch.status().internet.off) {
      return send(res, 409, {
        ok: false,
        closed: true,
        error: "互联网 mesh 已关闭 —— 在「连接 → 一键关闭」里打开后再扫描",
      });
    }
    const body = await readJson(req);
    const wantId = String(body?.id ?? "").trim();
    const before = new Set(discovery.peers().map((p) => p.id));
    const result = await scanTailnet({
      discovery,
      config,
      log,
      reason: "tailnet 手动扫描",
      ports: scanPortList(discovery, config),
      channelId: wantId ? channelKey(wantId) : "",
    });
    const added = discovery.peers().filter((p) => !before.has(p.id));
    return send(res, 200, {
      ok: true,
      ...result,
      added: added.map((p) => ({ machine: p.machine, host: p.host, port: p.port, channel: p.channel })),
    });
  });

  post("/mesh/api/send", async (req, res) => {
    const body = await readJson(req);
    const peerName = String(body?.peer ?? "").trim();
    const task = String(body?.task ?? "").trim();
    if (!peerName || !task) return send(res, 400, { ok: false, error: "peer 和 task 必填" });
    if (meshSwitch && meshSwitch.status().all) {
      return send(res, 409, {
        ok: false,
        closed: true,
        error: "本机 mesh 已全部关闭 —— 在「连接 → 一键关闭」里打开后再派发",
      });
    }
    const found = findPeer(peerName);
    if (found.error) return send(res, found.error.startsWith("名字") ? 409 : 404, { ok: false, error: found.error });
    const target = found.peer;

    const id = `t-${randomBytes(6).toString("hex")}`;
    // 页面派发如果没填 thread，就自己生成一个。
    //
    // 「线程标识（可选）」留空时没有绑定键 → 对端按提示词里的兜底（thread 填任务 id）
    // 回执 → 我们这边算出的键完全对不上，只能新开会话。真机复测就是这样：
    // 回执的 thread 是 t-xxxx（对方任务 id）。
    const thread = body?.thread ? String(body.thread) : `ui-${id}`;
    let originSession = body?.originSession ? String(body.originSession) : "";
    let createdSessionId = "";

    // 页面派发时**预建一个会话**，回执才有地方可去。
    //
    // 只靠 UI 传当前会话不够：Mesh 面板拿不到 selection 时 sessionId 是空的，
    // 绑定整段被跳过，回执就只能新开会话（真机反馈「mac 没有预先生成会话」）。
    // 这里在宿主侧兜底：还没绑定、但有 thread、且唤醒能力可用 → 先建一个空会话。
    if (!originSession && waker?.ready) {
      try {
        originSession = await createIdleSession(
          waker,
          config,
          {
            id,
            from: `${machineOf(discovery)}/${safeUser()}`,
            thread,
            toMachine: target.machine,
            transport: target.transport,
          },
          warn,
          // 格式（用户指定）：第一行「向 X 发送的消息」→ 原文 → 末行「等待 X 回复」。
          // 末行同时承担「别在本机执行」的职责：只写「等待回复」是状态描述，
          // agent 仍会把上面的原文当任务执行，必须让它明确知道别动手。
          { text: `向 ${target.machine} 发送的消息 如下:\n${task}\n———\n[Mesh 已派发 → ${target.machine}／${id}] 现在什么都不用做：不要调用任何工具、不要回派，回一句「等待回执」即可。` },
        );
        createdSessionId = originSession;
      } catch (err) {
        warn(`预建会话失败（回执将新建会话）：${err?.message ?? err}`);
      }
    }

    const result = await dispatchTaskToPeer(
      { discovery, config, outbound, threadState, hostDispatched, onHistoryChange },
      {
        id,
        target,
        task,
        thread,
        originSession,
        noWake: body?.noWake === true,
        newSession: body?.newSession === true,
        workspace: body?.workspace ? String(body.workspace) : "",
        human: true,
        // 可选：派给对端的某个 agent（不填 = 对端按自己的默认 agent 处理）。
        ...(String(body?.agent ?? "").trim() ? { toAgent: String(body.agent).trim() } : {}),
      },
    );
    if (!result.ok && result.conflict) return send(res, 409, { ok: false, error: result.error });
    return send(res, result.ok ? 200 : 502, {
      ok: result.ok,
      id: result.id,
      sessionId: originSession || createdSessionId,
      error: result.error,
      ...(result.noted ? { noted: true, reason: result.noted.reason } : {}),
      ...(result.pendingApproval ? { pendingApproval: true } : {}),
    });
  });

  /**
   * 本机 agent 快速派发（右侧 Mesh 会话页签的「快速派发」用）。
   *
   * 和 DSH 的 mesh_run(peer:"local") 走同一条 UDS 任务通道（daemon 的 onTask →
   * deliverLocal），这样本地回执路由 / dsh 唤醒 / 客户端收件箱都只有一份实现。
   * 唯一的区别是入口：这里带上当前会话 id，回执回到会话里。
   */
  post("/mesh/api/local-send", async (req, res) => {
    const body = await readJson(req);
    const agent = String(body?.agent ?? "").trim();
    const task = String(body?.task ?? "").trim();
    const sessionId = String(body?.sessionId ?? "").trim();
    if (!agent || !task) return send(res, 400, { ok: false, error: "agent 和 task 必填" });
    if (meshSwitch && meshSwitch.status().all) {
      return send(res, 409, { ok: false, error: "本机 mesh 已全部关闭 —— 在「连接 → 一键关闭」里打开后再派发" });
    }
    if (!nodeRuntime?.socketPath) return send(res, 409, { ok: false, error: "本机节点未就绪" });
    const selfMachine = machineOf(discovery);
    try {
      const { udsRequest } = await import("./node/uds-channel.js");
      const ack = await udsRequest({
        socketPath: nodeRuntime.socketPath,
        message: {
          type: "task",
          task: {
            peer: "local",
            from: `${selfMachine}/${safeUser()}`,
            fromMachine: selfMachine,
            fromNodeId: discovery.instanceId,
            fromAgent: discovery.instanceId,
            fromAgentId: discovery.instanceId,
            fromSessionId: sessionId,
            originSession: sessionId,
            sender: buildSender({
              version: VERSION,
              agentType: dshSurface(),
              agentId: discovery.instanceId,
              host: selfHost(),
              nodeId: discovery.instanceId,
            }),
            task,
            thread: "",
            toAgent: agent,
            answers: "",
            human: true,
          },
        },
        timeoutMs: Number(config.requestTimeoutMs) || 5000,
      });
      const r = ack?.result;
      if (!ack?.ok || !r?.ok) {
        return send(res, 502, { ok: false, error: r?.error ?? ack?.error ?? "无响应" });
      }
      // 记一条 outbound 流水：右侧「本会话任务流转」按 fromSessionId 过滤时才看得到。
      try {
        outbound.push({
          id: String(r.id ?? ""),
          task,
          thread: "",
          from: `${selfMachine}/${safeUser()}`,
          fromMachine: selfMachine,
          fromNodeId: discovery.instanceId,
          fromSessionId: sessionId,
          originSession: sessionId,
          fromAgent: "dsh:default",
          toAgent: agent,
          toMachine: selfMachine,
          toNodeId: discovery.instanceId,
          at: new Date().toISOString(),
          ok: true,
          status: 200,
          remoteStatus: r.delivery === "queued" ? "queued" : "accepted",
        });
        if (outbound.length > MAX_HISTORY) outbound.shift();
        onHistoryChange?.();
      } catch {
        /* 记流水失败不影响派发 */
      }
      return send(res, 200, { ok: true, id: r.id ?? "", delivery: r.delivery ?? "", agent });
    } catch (err) {
      return send(res, 500, { ok: false, error: String(err?.message ?? err) });
    }
  });

  post("/mesh/api/probe", async (req, res) => {
    const body = await readJson(req);
    const found = findPeer(String(body?.peer ?? "").trim());
    if (found.error) return send(res, 404, { ok: false, error: found.error });
    const target = found.peer;
    try {
      const r = await peerFetch(target, "/mesh/v1/hello", {
        headers: { "X-Dsh-Mesh-Token": currentSecret() },
        timeoutMs: 6000,
      });
      const rb = await r.json().catch(() => ({}));
      return send(res, 200, { ok: true, reachable: r.ok, paired: rb?.peerPaired === true, remote: rb });
    } catch (err) {
      return send(res, 200, { ok: true, reachable: false, paired: false, error: String(err?.message ?? err) });
    }
  });

  post("/mesh/api/web-url", async (req, res) => {
    const body = await readJson(req);
    const found = findPeer(String(body?.peer ?? "").trim());
    if (found.error) return send(res, 404, { ok: false, error: found.error });
    const target = found.peer;
    const wantedAgent = String(body?.agent ?? "").trim();
    const webUrlPath = "/mesh/v1/web-url" + (wantedAgent ? `?agent=${encodeURIComponent(wantedAgent)}` : "");
    try {
      const r = await peerFetch(target, webUrlPath, {
        headers: { "X-Dsh-Mesh-Token": currentSecret() },
        timeoutMs: 5000,
      });
      const rb = await r.json().catch(() => ({}));
      // 400/404 = 对端是老版本插件，没有这条路由。如实区分"不支持"和"取不到"。
      if (!r.ok || rb?.ok !== true || typeof rb?.url !== "string") {
        return send(res, 200, {
          ok: false,
          supported: rb?.supported === true,
          ...(Array.isArray(rb?.webApps) ? { webApps: rb.webApps } : {}),
          error: rb?.error || `对端 HTTP ${r.status}`,
        });
      }
      return send(res, 200, {
        ok: true,
        ...(rb.agentId ? { agentId: rb.agentId } : {}),
        ...(rb.label ? { label: rb.label } : {}),
        ...(rb.kind ? { kind: rb.kind } : {}),
        url: rb.url,
        bind: rb.bind ?? "",
        lanReachable: rb.lanReachable === true,
        port: rb.port ?? 0,
        ...(Array.isArray(rb.webApps) ? { webApps: rb.webApps } : {}),
        // 隧道描述必须原样透出：这是诊断「对端到底给了没给隧道」的唯一凭据。
        // 以前这里只转发 url/bind/lanReachable，害得排障时把「对端已给隧道」
        // 误判成「对端还是老版本」——把证据吃掉比没有证据更糟（AGENTS.md 硬约束 1）。
        ...(rb.tunnel && typeof rb.tunnel === "object" ? { tunnel: rb.tunnel } : {}),
      });
    } catch (err) {
      return send(res, 200, { ok: false, supported: false, error: String(err?.message ?? err) });
    }
  });

  // ── 对端 DSH Web 的应用内面板（回环反代 + 服务端认证）─────────────────
  //
  // 为什么不直接把对端地址塞进 iframe：对端会话 cookie 是 SameSite=Strict，
  // 跨站 iframe 里不发送，token 又随对端重启轮换 —— 页面会永远停在 401。
  // 所以认证搬到服务端：代理用 token 换一次 cookie，之后每个请求自己带；
  // 浏览器只跟本机 127.0.0.1 的这个端口说话。
  const webPanels = new Map(); // 机器名 -> { proxy, remote }

  // 对端会话 cookie 落盘：token 每次重启都会轮换，而 cookie 是 30 天、由对端
  // 持久密钥签名的 —— 存住它就等于以后不必再问 token（到期或换密钥再补一次）。
  const panelStatePath = () => join(stateDir(), "web-panels.json");
  const readPanelCookies = () => {
    try {
      const value = JSON.parse(readFileSync(panelStatePath(), "utf8"));
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  };
  const writePanelCookie = (origin, cookie) => {
    try {
      const all = readPanelCookies();
      all[origin] = cookie;
      mkdirSync(stateDir(), { recursive: true });
      writeFileSync(panelStatePath(), JSON.stringify(all, null, 2));
    } catch (err) {
      warn(`保存对端 cookie 失败：${err?.message ?? err}`);
    }
  };

  const closeWebPanels = async () => {
    const entries = [...webPanels.values()];
    webPanels.clear();
    for (const entry of entries) {
      try {
        await entry.proxy.close();
      } catch (err) {
        warn(`关闭 Web 面板代理失败：${err?.message ?? err}`);
      }
      try {
        await entry.stream?.node?.closeStream(entry.stream.address);
      } catch (err) {
        warn(`关闭 tailnet 出站流失败：${err?.message ?? err}`);
      }
    }
  };
  ctx.effect(() => () => {
    void closeWebPanels();
  });

  // 空闲面板的定期回收：宽限期到了才真的关代理、收回 tailnet 出站流。
  // 60 秒扫一次足够——宽限期是分钟级的，不需要更细。
  ctx.effect(() => {
    const timer = setInterval(() => {
      void sweepWebPanels();
    }, 60 * 1000);
    if (typeof timer.unref === "function") timer.unref();
    return () => clearInterval(timer);
  });

  /** 取对端的 Web 地址与启动 token；老版本对端只能退回按约定拼地址。 */
  /**
   * 取对端的 Web 地址与启动 token。
   * @param target - 对端名片
   * @param tokenOverride - 调用方手工给的 token（对端插件还没升级时的逃生口）
   */
  async function resolveWebTarget(target, tokenOverride = "", wantedAgent = "") {
    // 优先：对端开了 desktopWebPort 时，会有一条 /mesh/web/ 前缀转发到它自己的
    // 另一个引擎（桌面 App 那个，有历史会话）。有就直接用它，认证在对端完成。
    // 端点可能有多个（局域网 + tailnet），且顺序会变 —— 逐个试，但**不要串行等超时**：
    // 一台对端常常同时上报局域网 + 两条 tailnet，不通的那几条串行 2s 就是 6 秒白等。
    // 并行探测，仍按端点顺序取第一个成功的（局域网排在前面，行为不变）。
    if (!wantedAgent || wantedAgent === "dsh:default") {
      const candidates = orderedEndpoints(target).filter((ep) => ep && ep.host);
      const probed = await Promise.all(candidates.map(async (ep) => {
        const base = `http://${ep.host}:${WEB_PANEL_DEFAULT_PORT}`;
        try {
          const probe = await fetch(`${base}${DESKTOP_WEB_PREFIX}/__probe`, { signal: AbortSignal.timeout(WEB_PANEL_PROBE_MS) });
          const body = await probe.json().catch(() => ({}));
          return probe.ok && body?.ok === true ? { base, target: body.target } : null;
        } catch {
          return null; // 这条端点不通
        }
      }));
      const hit = probed.find(Boolean);
      if (hit) {
        return {
          remoteBase: `${hit.base}/`,
          pathPrefix: DESKTOP_WEB_PREFIX,
          passthrough: true,
          lanReachable: true,
          note: `转发到对端 ${hit.target}`,
        };
      }
    }

    let remoteBase = "";
    let token = tokenOverride;
    let lanReachable;
    let note = "";
    /** 对端给的 mesh 口隧道描述（新版本是相对前缀，老版本是绝对地址）。 */
    let tunnel = null;
    /** 对端 GUI 自己监听的端口（不等于 mesh 口端口）。 */
    let guiPort = WEB_PANEL_DEFAULT_PORT;
    /** 对端 GUI 的 bind 地址；空串 = 对端没报（老版本）。 */
    let guiBind = "";
    try {
      const webUrlPath = "/mesh/v1/web-url" + (wantedAgent ? `?agent=${encodeURIComponent(wantedAgent)}` : "");
      const r = await peerFetch(target, webUrlPath, {
        headers: { "X-Dsh-Mesh-Token": currentSecret() },
        timeoutMs: 5000,
      });
      const rb = await r.json().catch(() => ({}));
      if (rb?.ok === true && typeof rb.url === "string") {
        const parsed = new URL(rb.url);
        token = parsed.searchParams.get("token") || token;
        // token 只用来换 cookie，别留在浏览器的地址栏里。
        parsed.searchParams.delete("token");
        remoteBase = parsed.href;
        lanReachable = rb.lanReachable === true;
        if (Number(rb.port) > 0) guiPort = Number(rb.port);
        if (typeof rb.bind === "string") guiBind = rb.bind;
        tunnel = rb.tunnel && typeof rb.tunnel === "object" ? rb.tunnel : null;
      } else {
        note = rb?.error ? String(rb.error) : `对端 HTTP ${r.status}`;
      }
    } catch (err) {
      note = String(err?.message ?? err);
    }
    if (!remoteBase) {
      const ep = orderedEndpoints(target)[0];
      if (!ep?.host) return { error: note || "对端没有上报地址" };
      remoteBase = `http://${ep.host}:${WEB_PANEL_DEFAULT_PORT}/`;
    }
    if (!token) note = note || "对端没有给出 token（对端插件需升级到带 /mesh/v1/web-url 的版本）";

    // 自报地址**不等于**本机能到的地址：手机在移动数据下把自己报成运营商
    // CGNAT 的 10.x，而 `lanReachable` 只是"我绑了 0.0.0.0"。所以这里补一道
    // 本机可达性判断，拨不通就改走 mesh 通道（tailnet 字节流）。
    const direct = await verifyWebBase(remoteBase);
    // 拨通 ≠ 能用：对端 `/api` 的浏览器信任围栏可能只认它自己的权威（回环 / 已登记），
    // 那页面能打开、串流（`/api/remote.mux`）却永远 403 —— 界面就停在「重新连接中…」。
    // 只有对端给了隧道时才花这一次探测：没隧道的话知道答案也没别的路可走。
    const fence = tunnel ? await probeApiFence(remoteBase) : { fenced: undefined, note: "" };
    if (fence.fenced === true) log(`对端 /api 围栏拒绝本机权威，改走隧道：${fence.note}`);
    const plan = planWebTarget({
      reportedBase: remoteBase,
      reportedPort: guiPort,
      reachable: direct.reachable,
      tunnel,
      tsnetHost: tailnetHostOf(target, remoteBase),
      meshPort: meshPortOf(target),
      // 对端没报 bind 时不猜"只听回环"：老版本做不到这条隧道，保持旧行为。
      guiBoundEverywhere: guiBind ? guiBind === "0.0.0.0" : undefined,
      probeNote: direct.note,
      apiFenceNote: fence.fenced === true ? fence.note : "",
    });
    if (plan.mode === "stream") {
      const passthrough = Boolean(plan.ticket);
      const upstreamHeaders = passthrough
        ? { [plan.header || PEER_WEB_TICKET_HEADER]: plan.ticket, "x-dsh-mesh-token": currentSecret() }
        : {};
      // 快路：对端除了相对前缀，还把隧道的**局域网绝对地址**（tunnel.url）给了。
      // 同网段时直接打那个地址：sidecar 拨 tailnet 要多一跳，遇到 DERP 中继还会
      // 明显变慢——页面所有请求都吃这个延迟。拨不通再回落到 tailnet 出站流。
      const lanBase = lanTunnelBase(tunnel);
      if (lanBase) {
        const probe = await verifyWebBase(lanBase);
        if (probe.reachable !== false) {
          const lanNote = `经对端局域网 mesh 口隧道（${lanBase}${String(plan.prefix || "").replace(/^\//, "")}）`;
          return {
            remoteBase: lanBase,
            pathPrefix: plan.prefix || "",
            passthrough,
            lanReachable: true,
            token,
            guiPort,
            guiBind,
            stream: null,
            upstreamHeaders,
            note: fence.fenced === true ? `${fence.note} → ${lanNote}` : lanNote,
          };
        }
      }
      const opened = await openWebStream(target, plan.address);
      if (opened.error) {
        return { error: `${plan.note}，但${opened.error}` };
      }
      return {
        remoteBase: `http://127.0.0.1:${opened.port}/`,
        pathPrefix: plan.prefix || "",
        passthrough,
        lanReachable: true,
        token,
        guiPort,
        guiBind,
        stream: { address: plan.address, node: opened.node },
        upstreamHeaders,
        note: plan.note,
      };
    }
    if (plan.mode === "none") note = [plan.note, note].filter(Boolean).join("；");
    return { remoteBase, token, lanReachable, guiPort, guiBind, note };
  }

  /**
   * 本机真的能从这个地址拿到 HTTP 响应吗？
   *
   * 只问"能不能拿到响应"，不判 200：对端 401/403 也说明这条网络路径是通的。
   * 失败时如实返回原因 —— 超时只代表"1.5 秒内没有回答"，不代表对端关着。
   */
  async function verifyWebBase(base) {
    let host = "";
    try {
      host = new URL(base).hostname;
    } catch {
      return { reachable: false, note: `地址 ${base} 解析不了` };
    }
    // 同网段与回环地址不多花那 1.5 秒：拨不通的报错本来就准确、也来得快。
    if (!needsReachabilityProbe(host, selfAddresses())) return { reachable: undefined, note: "" };
    try {
      const res = await fetch(base, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(WEB_DIRECT_PROBE_MS),
      });
      return { reachable: true, note: `HTTP ${res.status}` };
    } catch (err) {
      return {
        reachable: false,
        note: `${WEB_DIRECT_PROBE_MS}ms 内没有响应（${err?.message ?? err}）`,
      };
    }
  }

  /**
   * 对端给的局域网绝对隧道地址（`tunnel.url`，形如 `http://192.168.1.5:45930/mesh/web/`）。
   *
   * 只取 `scheme://host:port/` 这一截：路径前缀由 pathPrefix 单独拼，避免拼两次。
   * 回环地址一律不用——那是"对端自己"的地址，拨过去只会打到本机。
   */
  function lanTunnelBase(tunnel) {
    try {
      const raw = String(tunnel?.url ?? "").trim();
      if (!raw) return "";
      const u = new URL(raw);
      if (!u.hostname || isLoopbackHost(u.hostname)) return "";
      return `${u.protocol}//${u.host}/`;
    } catch {
      return "";
    }
  }

  /** 在对端名片的 tailnet 端点（100.64/10）上开会话出口。 */
  async function openWebStream(target, address) {
    const ep = orderedEndpoints(target).find((item) => item?.transport === "tsnet" && item.host);
    const node = tailnetNodeForEndpoint(ep);
    if (!node) return { error: "本机没有在跑的 tailnet 通道（Mesh 面板可开启互联网）" };
    try {
      const port = await node.openStream(address);
      return { port, node };
    } catch (err) {
      return { error: `开启 tailnet 出站流失败：${err?.message ?? err}` };
    }
  }

  /** 本机 IPv4 列表（同网段判断用）。 */
  function selfAddresses() {
    try {
      return lanIPv4Addresses().map((item) => item.address);
    } catch {
      return [];
    }
  }

  /**
   * 对端能被 tailnet 通道到达的地址；没有就返回空串。
   *
   * 只认 100.64/10：别的地址（尤其 10.x）在 tailnet 里根本没有路由，拿它当
   * "通道地址"会把 502 换一个地方重现。
   */
  function tailnetHostOf(target, fallbackBase) {
    for (const ep of orderedEndpoints(target)) {
      if (ep?.transport === "tsnet" && ep.host && isTailnetAddress(ep.host)) return ep.host;
    }
    try {
      const host = new URL(fallbackBase).hostname;
      if (isTailnetAddress(host)) return host;
    } catch {
      /* 地址不可解析就当没有 */
    }
    return "";
  }

  /** 对端 mesh 口的端口（隧道挂在这个端口上）；不知道就 0。 */
  function meshPortOf(target) {
    for (const ep of orderedEndpoints(target)) {
      if (ep?.host && Number(ep.port) > 0) return Number(ep.port);
    }
    return 0;
  }

  /**
   * 面板关掉后代理与出站流**保留多久**。
   *
   * 为什么不是立刻销毁：关掉面板/切走再回来只隔几秒，重新解析目标 + 重新拨
   * tailnet 出站流 + 重新握手，代价是好几秒（移动网络下更久），页面还要重新
   * 渲染一遍。留一段宽限期，期间再打开直接复用同一个代理和端口，页面只是
   * iframe 重新加载，会话 cookie 也还在。
   */
  const WEB_PANEL_IDLE_MS = (() => {
    const raw = Number(process.env.DSH_MESH_WEBPANEL_IDLE_MS);
    return Number.isFinite(raw) && raw >= 0 ? raw : 10 * 60 * 1000;
  })();

  /** 关掉超时的面板代理（保留期内不动）。 */
  async function sweepWebPanels() {
    const now = Date.now();
    for (const [machine, entry] of [...webPanels.entries()]) {
      if (now - (entry.lastUsedAt ?? now) < WEB_PANEL_IDLE_MS) continue;
      webPanels.delete(machine);
      try {
        await entry.proxy.close();
      } catch (err) {
        warn(`回收超时 Web 面板代理失败：${err?.message ?? err}`);
      }
      await closePanelStream(entry);
      log(`Web 面板代理已回收（空闲超过 ${Math.round(WEB_PANEL_IDLE_MS / 1000)}s）：${machine}`);
    }
  }

  post("/mesh/api/web-panel", async (req, res) => {
    const body = await readJson(req);
    const found = findPeer(String(body?.peer ?? "").trim());
    if (found.error) return send(res, 404, { ok: false, error: found.error });
    const target = found.peer;
    const machine = target.machine || String(body?.peer ?? "");
    const wantedAgent = String(body?.agent ?? "").trim();
    const panelKey = wantedAgent ? `${machine}::${wantedAgent}` : machine;

    // 快速复用：宽限期内再次打开，连目标都不重新解析 —— 解析本身就要打一次
    // 对端 /mesh/v1/web-url，出站流重建更贵。这里是"秒开"的关键。
    const reused = webPanels.get(panelKey);
    if (reused && Date.now() - (reused.lastUsedAt ?? 0) < WEB_PANEL_IDLE_MS) {
      reused.lastUsedAt = Date.now();
      return send(res, 200, {
        ok: true,
        url: reused.proxy.url,
        remote: reused.proxy.remote,
        hasSession: reused.proxy.hasSession(),
        note: "复用上一次的面板代理（未重新建连）",
        lanReachable: true,
        reused: true,
      });
    }

    const resolved = await resolveWebTarget(
      target,
      typeof body?.token === "string" ? body.token.trim() : "",
      wantedAgent,
    );
    if (resolved.error) return send(res, 400, { ok: false, error: resolved.error });

    // 票据与出口写进签名：隧道票据会过期、tailnet 出站端口会随通道重建而变，
    // 重开面板时拿到新的就该重建代理（别复用旧票据/旧端口）。
    const signature = `${resolved.remoteBase}|${resolved.pathPrefix || ""}|${resolved.passthrough ? "p" : "c"}|${resolved.ticket ?? ""}`;
    try {
      const existing = webPanels.get(panelKey);
      if (existing && existing.signature === signature) {
        return send(res, 200, {
          ok: true,
          url: existing.proxy.url,
          remote: existing.proxy.remote,
          hasSession: existing.proxy.hasSession(),
          note: resolved.note,
          lanReachable: resolved.lanReachable,
        });
      }
      if (existing) {
        webPanels.delete(panelKey);
        await existing.proxy.close();
        await closePanelStream(existing);
      }
      const proxy = await createWebProxy({
        remoteBase: resolved.remoteBase,
        token: resolved.token,
        nonce: randomBytes(18).toString("base64url"),
        // 端口固定 → iframe/webview 的 origin 稳定，对端那些 immutable 的 bundle
        // 才能真正命中缓存（否则每次重开都是新一轮 13.8MB）。
        preferredPort: panelPortFor(panelKey),
        initialCookie: readPanelCookies()[resolved.remoteBase] || "",
        onCookie: (cookie) => writePanelCookie(resolved.remoteBase, cookie),
        pathPrefix: resolved.pathPrefix || "",
        passthrough: resolved.passthrough === true,
        // 隧道票据 + mesh 密钥：走 mesh 口时每一跳都要带，配对码打开时对端还要校验。
        // tailnet 出站流（无票据那种）只带 mesh 密钥即可。
        upstreamHeaders: resolved.upstreamHeaders
          ? resolved.upstreamHeaders
          : resolved.ticket
            ? {
                [PEER_WEB_TICKET_HEADER]: resolved.ticket,
                "x-dsh-mesh-token": currentSecret(),
              }
            : {},
        log,
        warn,
      });
      webPanels.set(panelKey, { proxy, remote: resolved.remoteBase, signature, stream: resolved.stream, lastUsedAt: Date.now() });
      return send(res, 200, {
        ok: true,
        url: proxy.url,
        remote: proxy.remote,
        hasSession: proxy.hasSession(),
        note: resolved.note,
        lanReachable: resolved.lanReachable,
      });
    } catch (err) {
      return send(res, 502, { ok: false, error: String(err?.message ?? err) });
    }
  });

  post("/mesh/api/web-panel/close", async (req, res) => {
    const body = await readJson(req);
    const machine = String(body?.peer ?? "").trim();
    const wantedAgent = String(body?.agent ?? "").trim();
    const panelKey = wantedAgent ? `${machine}::${wantedAgent}` : machine;
    const entry = webPanels.get(panelKey);
    if (!entry) return send(res, 200, { ok: true });
    // 关面板 ≠ 立刻拆连接：留一段宽限期，短时间再打开直接复用（秒开，
    // 会话 cookie 也还在）。真正的回收交给 sweepWebPanels 按空闲时长做。
    // 需要立刻释放的调用方显式传 force:true。
    if (body?.force === true) {
      webPanels.delete(panelKey);
      try {
        await entry.proxy.close();
      } catch (err) {
        warn(`关闭 Web 面板代理失败：${err?.message ?? err}`);
      }
      await closePanelStream(entry);
      return send(res, 200, { ok: true, closed: true });
    }
    entry.lastUsedAt = Date.now();
    entry.idle = true;
    return send(res, 200, {
      ok: true,
      kept: true,
      idleMs: WEB_PANEL_IDLE_MS,
    });
  });

  /** 关掉面板时顺手收回它用的 tailnet 出站流（端口不回收会一直挂着）。 */
  async function closePanelStream(entry) {
    const address = entry?.stream?.address;
    const node = entry?.stream?.node;
    if (!address || !node) return;
    try {
      await node.closeStream(address);
    } catch (err) {
      warn(`关闭 tailnet 出站流失败：${err?.message ?? err}`);
    }
  }

  // ── 「本机另一个引擎」的前缀转发（desktopWebPort > 0 才开）────────────
  //
  // 同一台机器上通常有两个引擎：桌面 App（有历史会话，只听 loopback）和
  // CLI/web 引擎（就是我们）。手机要看的往往是前者，所以这里开一条
  // `/mesh/web/...`：去掉前缀转发到 127.0.0.1:<desktopWebPort>，并自带
  // 签名 cookie（密钥与那个引擎共用，见 desktop-auth.js）。
  if (typeof config.desktopWebPort === "number" && config.desktopWebPort > 0) {
    const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
    const secretOf = createSecretReader(join(dshHome, ".credentials.yaml"));
    const targetPort = config.desktopWebPort;
    const handle = createDesktopWebForwarder({ port: targetPort, secretOf, log, warn });
    ctx.effect(() =>
      ctx.webServer.register({
        kind: "prefix",
        path: DESKTOP_WEB_PREFIX,
        handler: async (req, res) => {
          try {
            await handle(req, res);
          } catch (err) {
            warn(`桌面引擎转发异常：${err?.message ?? err}`);
            if (!res.headersSent) {
              res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
              res.end("monitor forwarder failed\n");
            }
          }
        },
      }),
    );
    // 流式载波（WebSocket）：工作区/会话的实时数据走它，缺了这条前端会一直"自动重连中"。
    const upgrade = createDesktopWebUpgrade({ port: targetPort, secretOf, log, warn });
    ctx.effect(() => ctx.webServer.registerUpgrade({ path: DESKTOP_WEB_STREAM_PATH, handler: upgrade }));
    log(`已开启本机引擎转发：${DESKTOP_WEB_PREFIX}/* → 127.0.0.1:${targetPort}（含 ${DESKTOP_WEB_STREAM_PATH}）`);
  }

  // ── 应用内 SSH 终端 ───────────────────────────────────────────────────
  //
  // 入口在设备行（与「访问 DSH Web」同一位置）。会话由本机发起，凭据只存本机；
  // 传输走同源 WebSocket（/mesh/api/ssh/ws），所以不需要经过上面对端的 web 转发。
  // The SSH terminal is the one part of this plugin that cannot exist in a
  // browser: it needs `crypto.generateKeyPairSync` and a raw socket. Ask for it
  // by a runtime-visible name so a page gets `undefined` here instead of a
  // module-loader failure that takes the whole plugin down with it.
  /**
   * 决定这次 SSH 连哪儿。
   *
   * 顺序：能直连的候选（局域网优先，逐个真实 TCP 探测）→ 都不通、但对端有 tailnet
   * 端点时，让 sidecar 在本机开回环端口把字节流打进 tailnet，SSH 连 127.0.0.1。
   * 两条都不成立就抛出**带原因**的错误，别让 ssh2 报一句笼统的 timed out。
   */
  async function resolveSshTarget(machine, requestedHost, port) {
    let target = null;
    try {
      const found = machine ? findPeer(machine) : { error: "缺少机器名" };
      target = found?.peer ?? null;
    } catch {
      /* 解析失败就当没名片，只用客户端给的地址 */
    }
    const endpoints = target ? orderedEndpoints(target) : [];
    for (const host of sshDirectCandidates(endpoints, requestedHost)) {
      if (await probeTcp(host, port, SSH_PROBE_MS)) return { host, port, note: `直连 ${host}:${port}` };
    }
    const tsnetEp = endpoints.find((ep) => ep?.transport === "tsnet" && ep.host && isTailnetAddress(ep.host));
    const plan = planSshTarget({ endpoints, port, requestedHost, tsnetHost: tsnetEp?.host ?? "" });
    if (plan.mode === "stream") {
      const node = tailnetNodeForEndpoint(tsnetEp);
      if (!node) throw new Error("本机没有在跑的 tailnet 通道（Mesh 面板可开启互联网）");
      const localPort = await node.openStream(plan.address);
      log(`SSH 经 tailnet：127.0.0.1:${localPort} → ${plan.address}`);
      return { host: "127.0.0.1", port: localPort, note: plan.note };
    }
    throw new Error(plan.note);
  }

  /** 用一次真实 TCP 连接判断候选能不能连（不能只看地址长什么样）。 */
  function probeTcp(host, port, timeoutMs) {
    return new Promise((resolvePromise) => {
      let done = false;
      const socket = netConnect({ host, port });
      const finish = (ok) => {
        if (done) return;
        done = true;
        try {
          socket.destroy();
        } catch {
          /* 已关 */
        }
        resolvePromise(ok);
      };
      socket.setTimeout(timeoutMs);
      socket.once("connect", () => finish(true));
      socket.once("timeout", () => finish(false));
      socket.once("error", () => finish(false));
    });
  }

  let ssh;
  {
    // Loaded on demand for the same reason the module no longer sits at the top
    // of this file: RSA key generation and raw sockets do not exist in a page,
    // and a static import would take the whole plugin down over a feature the
    // page cannot have anyway. Routes registered below check `ssh` when they
    // run, so settling a moment later is fine.
    const specifier = "./ssh-host.js";
    import(/* @vite-ignore */ specifier).then((module) => {
      ssh = module.createSshManager({
        stateDir: stateDir(),
        credentialsPath: join(stateDir(), "ssh-credentials.json"),
        log,
        warn,
      });
      ctx.effect(() => () => ssh?.closeAll());
    }).catch((error) => {
      warn(`SSH 终端不可用（${error?.message ?? error}）；其余 mesh 功能不受影响`);
    });
  }

  post("/mesh/api/ssh/known", async (req, res) => {
    const body = await readJson(req);
    const machine = String(body?.machine ?? "").trim();
    // 只回用户名与"是否已部署密钥"，不回密码：密码没有再穿过一次网络的理由
    if (ssh === undefined) return send(res, 503, { ok: false, error: "SSH 终端在这个环境里不可用" });
    const info = ssh.describe(machine);
    return send(res, 200, { ok: true, username: info.username, hasKey: info.hasKey, port: info.port, saved: !!info.username });
  });

  post("/mesh/api/ssh/sessions", (_req, res) => send(res, 200, { ok: true, sessions: ssh?.list() ?? [] }));

  /**
   * 把本机的 SSH 端口暴露到 tailnet（让对端能 `ssh` 过来）。
   *
   * 只接受同源回环请求：这是"把本机 sshd 放到 tailnet 上"的开关，不能让页面上
   * 任意来源随手打开。暴露是裸 TCP（sidecar 的 /__tsnet/listen），只存在于
   * userspace tailnet 里 —— 宿主与局域网看不到，比现在 sshd 监听 0.0.0.0 更收敛。
   */
  post("/mesh/api/ssh/expose", async (req, res) => {
    if (!trustedControlRequest(req)) return send(res, 403, { ok: false, error: "只接受同源回环请求" });
    const body = await readJson(req);
    const port = Number(body?.port) > 0 ? Number(body.port) : 22;
    const on = body?.on !== false;
    const nodes = runningTailnetNodes();
    if (nodes.length === 0) return send(res, 503, { ok: false, error: "本机没有在跑的 tailnet 通道" });
    const results = [];
    for (const [index, node] of nodes.entries()) {
      const channel = `channel#${index + 1}`;
      try {
        if (on) await node.exposePort(port);
        else await node.unexposePort(port);
        results.push({ channel, ok: true });
      } catch (err) {
        results.push({ channel, ok: false, error: String(err?.message ?? err) });
      }
    }
    const ok = results.some((item) => item.ok);
    log(`SSH ${on ? "暴露到" : "从"} tailnet${on ? "" : " 收回"} :${port}（${results.map((r) => `${r.channel}:${r.ok ? "ok" : "失败"}`).join(" ")}）`);
    return send(res, ok ? 200 : 502, { ok, port, on, results });
  });

  // 一条 upgrade 路由承载所有终端（按会话 id 多路复用）
  const sshUpgrade = (req, socket, head) => {
    if (ssh === undefined) {
      try { socket.end("HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n"); } catch { /* 已断 */ }
      return;
    }
    const chan = acceptUpgrade(req, socket, head, {
      onMessage: async (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        try {
          if (msg?.type === "open") {
            const cols = Number(msg.cols) > 0 ? Number(msg.cols) : 80;
            const rows = Number(msg.rows) > 0 ? Number(msg.rows) : 24;
            // 地址不要直接信客户端传来的 peer.host：端点顺序会变（tailnet 可能排前面），
            // 用 tailnet 地址去连 22 端口会卡到 "timed out waiting for handshake"。
            // 这里按 discover 的端点表优先挑局域网地址，其次才用它给的。
            const machine = String(msg.machine ?? "");
            const port = Number(msg.port) > 0 ? Number(msg.port) : 22;
            const username = String(msg.username ?? "");
            // 先把「用户想用的端口」记到设备上，再解析路径：resolved.port 在走 tailnet
            // 出站流时会变成一次性回环端口，那个绝对不能当回填值存下来。
            ssh.remember(machine, { username, port });
            // 不再按"端点顺序"猜地址：宿主没有 100.x 路由，拿 tailnet 地址去连
            // 22 端口必然卡在 "timed out waiting for handshake"。这里实测哪个
            // 候选能连上，连不上再让 sidecar 开一条 tailnet 字节流。
            const resolved = await resolveSshTarget(machine, String(msg.host ?? ""), port);
            const id = await ssh.open({
              host: resolved.host,
              port: resolved.port,
              username,
              password: typeof msg.password === "string" ? msg.password : "",
              cols,
              rows,
              machine,
            });
            chan.send(JSON.stringify({ type: "ready", id, buffer: ssh.ring(id) }));
            ssh.subscribe(id, (chunk) => {
              chan.send(JSON.stringify(chunk === null ? { type: "exit", id } : { type: "data", id, data: chunk }));
            });
            return;
          }
          const id = String(msg?.id ?? "");
          if (msg?.type === "input") ssh.write(id, String(msg.data ?? ""));
          else if (msg?.type === "resize") ssh.resize(id, Number(msg.cols) || 80, Number(msg.rows) || 24);
          else if (msg?.type === "close") ssh.close(id);
        } catch (error) {
          // 端口填错时 ssh2 只会给一句 read ECONNRESET / ECONNREFUSED，看不出是端口问题；
          // 补一句人话，省得人以为是密码错或者网络断。
          const raw = String(error?.message ?? error);
          const netFail = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|timed out/i.test(raw);
          const where = `${String(msg?.machine ?? "") || "对端"}:${Number(msg?.port) > 0 ? Number(msg.port) : 22}`;
          chan.send(
            JSON.stringify({
              type: "error",
              message: netFail ? `${raw}（连不上 ${where}：确认对端 sshd 监听端口，面板里可以改端口）` : raw,
            }),
          );
        }
      },
    });
  };
  ctx.effect(() => ctx.webServer.registerUpgrade({ path: "/mesh/api/ssh/ws", handler: sshUpgrade }));

  log("UI 接口已挂载: /mesh/api/state|diagnostics|update|upgrade|upgrade/restart|upgrade/reload|refresh|secret|send|probe|web-url|web-panel|ssh|forget");
}
