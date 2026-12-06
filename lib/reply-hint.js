/**
 * 给"派给客户端 agent"的任务补一段回执提示 —— 纯函数，便于单测。
 *
 * 背景：CC / Codex 这类 agent 不是 DSH 的会话，任务进了它的收件箱后，它**没有
 * 上下文**知道"这条任务来自 mesh、处理完要回执给谁"。之前本地 @ 派给
 * CC_desktop_code 的消息就是这样：它取走并回答了，但从未调用 mesh_run，
 * 发起方 DSH 永远等不到回复。
 *
 * 规则：
 *   · 任务本身已是回执（answers 非空）→ 不再补，避免回执套回执；
 *   · 来源是本机（fromMachine 为空 / 等于 selfMachine）→ peer="local"，
 *     本机回执按 answers 路由回发起会话/发起 agent；
 *   · 来源是远端 → peer="<fromMachine>"，对端按 answers 认领。
 *   · id 必须带：回执靠它精确对账。
 */

/**
 * @param {{id?: string, fromMachine?: string, answers?: string}} task
 * @param {{selfMachine?: string, originAgent?: string}} [opts]
 * @returns {string} 要拼到任务正文末尾的提示；不需要补时返回空串
 */
export function replyHintFor(task, { selfMachine = "", originAgent = "" } = {}) {
  const id = String(task?.id ?? "").trim();
  if (!id) return "";
  if (String(task?.answers ?? "").trim()) return ""; // 这是回执，别再回执

  const from = String(task?.fromMachine ?? "").trim();
  const self = String(selfMachine ?? "").trim();
  const local = !from || (self && from.toLowerCase() === self.toLowerCase());
  const agent = String(originAgent ?? "").trim();

  const target = local ? `peer="local"${agent ? `, agent="${agent}"` : ""}` : `peer="${from}"`;
  return `\n\n（处理完后请用 mesh_run 回复发起方：${target}, answers="${id}"。无法回执时请如实说明原因。）`;
}
