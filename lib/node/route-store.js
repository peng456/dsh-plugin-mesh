/**
 * 本机回执路由的落盘格式 —— 纯函数，node 侧不依赖宿主。
 *
 * 为什么必须落盘：localRoutes 是 taskId → 会话/agent 的内存映射，节点重启
 * 就清零。真机事故：派给 CC 的任务在重启前登记了 session 路由，CC 回执在
 * 重启后到达 → 查不到路由 → 被当成**新任务**又唤醒一个新会话（回执回了，
 * 但没回发起会话）。落盘后重启只是"重载一张表"。
 */

/** 最多保留多少条（防止无限增长；超出丢最旧）。 */
export const MAX_ROUTES = 500;

/** Map → 可落盘的对象。只保留字符串值（路由只有 "" / "session:…" / agent id）。 */
export function serializeRoutes(map) {
  const entries = [...map.entries()].filter(([k, v]) => typeof k === "string" && k && typeof v === "string");
  return { v: 1, routes: Object.fromEntries(entries.slice(-MAX_ROUTES)) };
}

/** 落盘对象 → Map（就地填充并返回；坏数据静默跳过，不阻断启动）。 */
export function restoreRoutes(data, map = new Map()) {
  const src = data && typeof data === "object" && data.routes && typeof data.routes === "object" ? data.routes : {};
  for (const [k, v] of Object.entries(src)) {
    if (typeof k === "string" && k && typeof v === "string") map.set(k, v);
  }
  return map;
}
