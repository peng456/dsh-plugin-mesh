/**
 * hook 的"这条消息是不是给本会话的"判定 —— 纯函数，便于单测。
 *
 * 背景：CC 侧的收件箱是 **agent 级**（claude-code:desktop_code），不是会话级。
 * 同一个 agent 下开两个会话时，任何一个会话结束一轮都会 peek 到同一个箱子，
 * 于是"给 A 会话的消息"可能被 B 会话先注入处理掉。
 *
 * 判定规则（保守优先）：
 *   · 任务没有 toSessionId        → 谁醒谁处理（保持原行为，否则没人收）；
 *   · toSessionId 不像 CC 会话 id → 不按会话过滤（可能是 DSH 会话 id 被误填）；
 *   · 拿不到当前会话 id           → 不过滤（宁可重复处理，也不能吞消息）；
 *   · 其余情况                    → 归一化后必须相等。
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** CC 会话 id 归一化：去掉 local_ 前缀、统一小写。 */
export function normalizeCcSessionId(value) {
  return String(value ?? "").trim().replace(/^local_/i, "").toLowerCase();
}

/** 这个 toSessionId 看起来是不是 CC 会话（local_xxx 或裸 UUID）。 */
export function isCcSessionTarget(value) {
  const t = String(value ?? "").trim();
  if (!t) return false;
  if (/^local_/i.test(t)) return true;
  return UUID.test(t);
}

/**
 * @param {{toSessionId?: string}} task
 * @param {string} currentSessionId 来自 hook stdin 的 session_id
 * @returns {boolean} true = 本会话该处理
 */
export function shouldHandleInSession(task, currentSessionId) {
  const to = String(task?.toSessionId ?? "").trim();
  if (!to) return true;
  if (!isCcSessionTarget(to)) return true;
  const cur = normalizeCcSessionId(currentSessionId);
  if (!cur) return true;
  return normalizeCcSessionId(to) === cur;
}
