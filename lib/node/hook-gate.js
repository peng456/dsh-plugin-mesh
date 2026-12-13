/**
 * 什么时候该让 CC 起「常驻等待器」—— 纯函数，便于单测。
 *
 * 背景（用户反馈）：Stop/SessionStart hook 在**每一次对话**结束时都可能让 CC
 * 后台起一个等待器，像是"在监听所有对话"。实际需要的只有一种情况：
 * 这个会话**真的参与过 mesh**（派过活、还在等回执）时，才值得常驻等。
 *
 * 判据：
 *   · waiterAlive —— 已经有等待器了，不重复起；
 *   · surface=cli —— 保既有行为（CLI 有 hook + 常驻等待器，是它的主路径）；
 *   · 其余形态（desktop_code 等）—— 只有 busy 标记还新鲜（默认 60 分钟）才起。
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
export function shouldArmWaiter({ surface = "", busyAt = 0, now = Date.now(), waiterAlive = false, ttl = BUSY_TTL_MS } = {}) {
  if (waiterAlive) return false;
  if (String(surface) === "cli") return true;
  return isBusyFresh(busyAt, now, ttl);
}
