/**
 * 什么时候该让 CC 起「常驻等待器」—— 纯函数，便于单测。
 *
 * 背景（用户反馈）：Stop/SessionStart hook 在**每一次对话**结束时都可能让 CC
 * 后台起一个等待器，像是"在监听所有对话"。实际需要的只有一种情况：
 * 这个会话**真的参与过 mesh**（派过活、还在等回执）时，才值得常驻等。
 *
 * 判据（所有 surface 一视同仁）：
 *   · waiterAlive —— 已经有等待器了，不重复起；
 *   · busy 标记还新鲜（默认 60 分钟）—— 这个 surface 的会话最近真的用过 mesh
 *     （mesh_run / mesh_inbox_wait 会写它）。
 *
 * 以前 `cli` 形态无条件 arm：结果桌面端一次会话里，cli 和 desktop_code 两个 hook
 * 都各起一个等待器（cli 那个永远等不到本 agent 的消息，纯占位）。
 *
 * busy 标记由 MCP server 在每次 mesh_run 时写（每个 CC 会话一个 MCP 进程，
 * 所以这个标记天然是"会话级"的）。
 */

/** 派活后多久内算"还在等"（毫秒）。 */
export const BUSY_TTL_MS = 60 * 60_000;

/** 标记时间戳是否还新鲜；解析不了 → false（宁可不常驻，也不乱占）。 */
export function isBusyFresh(at, now = Date.now(), ttl = BUSY_TTL_MS) {
  const t = Number(at);
  return Number.isFinite(t) && t > 0 && now - t >= 0 && now - t < ttl;
}

/**
 * @param {{surface?: string, busyAt?: number, now?: number, waiterAlive?: boolean, ttl?: number}} input
 * @returns {boolean} true = 让 CC 起等待器
 */
/**
 * 这个 hook 入口（--surface X）该不该在当前 CC 环境里工作。
 * 桌面 App（entrypoint 含 claude-desktop）只认 desktop_code；终端 CLI 只认 cli。
 * settings.json 里两条 hook 都会触发，不闸住的话 App 里会多起一个 cli 等待器。
 */
export function surfaceAllowed({ surface = "", entrypoint = "" } = {}) {
  const ep = String(entrypoint ?? "").toLowerCase();
  const inDesktop = ep.includes("claude-desktop");
  const inCli = ep === "cli";
  if (inDesktop && String(surface) === "cli") return false;
  if (inCli && String(surface) === "desktop_code") return false;
  return true;
}

export function shouldArmWaiter({ surface = "", busyAt = 0, now = Date.now(), waiterAlive = false, ttl = BUSY_TTL_MS } = {}) {
  if (waiterAlive) return false;
  // surface 不再作为放行条件：只有"这个 surface 最近真的用过 mesh"才起。
  return isBusyFresh(busyAt, now, ttl);
}
