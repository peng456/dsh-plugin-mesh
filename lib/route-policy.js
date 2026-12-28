/**
 * 对端 HTTP 口（45917）上 `/mesh/v1/*` 路由的鉴权分级 —— 单一起源。
 *
 * 为什么单独成模块：默认配置下"同网段谁都能连 45917"意味着每个路由的鉴权
 * 决策都是安全边界。埋进 3000 行的 index.js 里的散落 `if (!authed)` 会有人
 * 加新路由时忘掉，而且这种"漏鉴权"的后果是**静默**的 —— 一切照常工作，只是
 * 门开着。所以：
 *   · 这里登记**全部**路由（含前缀），是唯一事实来源；
 *   · `classifyRoute` 对未登记路由一律按 `token` 处理（fail-closed）；
 *   · `_selftest-routes.mjs` 扫 index.js 源码，任何没在这里登记的路由都会让
 *     测试变红 —— 加路由必须先做一次鉴权决策（AGENTS.md 第 7 条：证明闸门有牙）。
 *
 * 三级：
 *   · public —— 免凭据：身份探测（health）与配对握手（hello）。除此之外没有任何
 *     一个路由能在没有配对码的情况下被读到。
 *   · token  —— 一律要配对码（`x-dsh-mesh-token` 与本机 secret 一致），**与配对
 *     开关无关**。这类是"读了就有害"的信息/控制面：GUI 登录地址、诊断（含本机
 *     路径）、任务历史、文件搬运、对端列表、GUI 隧道。
 *   · open   —— 派发/传输：配对关闭时开放（零配置互派靠它），配对开启时按配对码
 *     校验。任务派发（task POST）另有一道"首次确认"闸门（requireApproval）。
 */
import { PEER_WEB_PREFIX } from "./peer-web.js";

export const AUTH_PUBLIC = "public";
export const AUTH_TOKEN = "token";
export const AUTH_OPEN = "open";

/**
 * 免凭据。别往这里加东西：多一个公开路由就多一扇不用钥匙的门。
 *
 * 唯一例外是本机状态页的两条：它们**不是**真公开 —— index.js 在处理函数里
 * 先查 isLoopbackAddress(req.socket.remoteAddress)，非回环一律 403。放在
 * public 只是为了不让"配对码闸门"挡住本机浏览器（配对码只该管对端机器）。
 * 它们只读，没有任何写入口。
 */
export const PUBLIC_ROUTES = [
  "/mesh/v1/health",
  "/mesh/v1/hello",
  "/mesh/v1/ui",
  "/mesh/v1/ui/data",
  // 状态页的写入口：同样"登记 public + 处理函数里回环闸门"，另外要求
  // x-mesh-ui 自定义头（跨站表单带不上），见 index.js。
  "/mesh/v1/ui/send",
  "/mesh/v1/ui/ack",
  "/mesh/v1/ui/daemon",
];

/** 一律要配对码（与配对开关无关）。 */
export const TOKEN_ROUTES = [
  "/mesh/v1/diagnostics",
  "/mesh/v1/tasks",
  "/mesh/v1/file",
  "/mesh/v1/peers",
  "/mesh/v1/tailnet",
  "/mesh/v1/tailnet/config",
  "/mesh/v1/tailnet/start",
  "/mesh/v1/tailnet/stop",
  "/mesh/v1/tailnet/relogin",
];

/** 派发/传输/WebUI 隧道：配对关闭时按 approval 策略开放，配对开启时校验配对码。 */
export const OPEN_ROUTES = ["/mesh/v1/task", "/mesh/v1/ws", "/mesh/v1/web-url"];

/** 完整路由表（PEER_WEB_PREFIX 是前缀，单独标记）。 */
export const ROUTE_POLICY = [
  ...PUBLIC_ROUTES.map((path) => ({ path, auth: AUTH_PUBLIC })),
  { path: PEER_WEB_PREFIX, auth: AUTH_OPEN, prefix: true },
  ...TOKEN_ROUTES.map((path) => ({ path, auth: AUTH_TOKEN })),
  ...OPEN_ROUTES.map((path) => ({ path, auth: AUTH_OPEN })),
];

/**
 * 路由 → 鉴权级别。未登记一律按 `token` 处理（fail-closed：宁可不答，不放行）。
 *
 * @param {string} pathname 例如 `/mesh/v1/web-url` 或 `/mesh/peer-web/xyz`
 * @returns {typeof AUTH_PUBLIC | typeof AUTH_TOKEN | typeof AUTH_OPEN}
 */
export function classifyRoute(pathname) {
  const p = String(pathname ?? "");
  if (PUBLIC_ROUTES.includes(p)) return AUTH_PUBLIC;
  if (p === PEER_WEB_PREFIX || p.startsWith(`${PEER_WEB_PREFIX}/`)) return AUTH_OPEN;
  if (TOKEN_ROUTES.includes(p)) return AUTH_TOKEN;
  if (OPEN_ROUTES.includes(p)) return AUTH_OPEN;
  return AUTH_TOKEN;
}
