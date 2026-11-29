/**
 * 节点选举 —— 一台机器同一时刻只有一个对外监听者，谁抢到固定端口谁是节点。
 *
 * 现状（0.5.x）是"端口被占就静默退回随机端口"：同机跑两个实例就变成两个节点，
 * 主动扫描还扫不到那个随机端口的（组播能发现，扫描找不到）。P1 改成：
 *
 *   · 固定端口（45917）被占（EADDRINUSE）→ 本实例**降级为客户端**，通过本地
 *     UDS 挂到已存在的节点上，不再退随机端口；
 *   · 绑定成功 → 本实例就是节点；
 *   · 其它错误（如 EACCES 权限）→ 不是"抢不到"，是**真起不来**，按节点处理并
 *     让错误向上冒泡（不能假装自己降级成了客户端、然后把问题藏起来）。
 *
 * 纯函数，便于单测：节点/客户端这个角色判定是安全边界，判错了要么一机两个节点
 * 各自为政，要么客户端连不上节点还装没事。
 */

/**
 * @param {{errorCode?: string|null, port?: number, fixedPort?: number}} input
 * @returns {"node" | "client"}
 */
export function nodeRole({ errorCode = null, port = 0, fixedPort = 0 } = {}) {
  if (errorCode === "EADDRINUSE" && Number(port) === Number(fixedPort)) {
    return "client";
  }
  return "node";
}
