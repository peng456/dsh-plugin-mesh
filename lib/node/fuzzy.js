/**
 * 名称模糊匹配 —— 给交互选择用（中英文都行）。
 *
 * 用途：用户敲 `/mesh ho 报状态` 或 `/mesh 安卓 报状态`、`/ca claude 代码` 时，
 * 交互层要把"最可能的候选"排好序摆出来让人点，**不静默替用户选**。
 *
 * 打分（从高到低）：
 *   100 完全相同
 *   80  目标以查询开头（hos ← ho）
 *   60  目标包含查询（含中文子串：安卓 ← 安卓手机）
 *   40  子序列匹配（hps ← hos 不成立；cld ← claude 成立）
 *   0   不匹配
 *
 * 纯函数，无 IO，便于单测。
 */

/** 归一化：小写、去掉空白与常见分隔符（`claude-code:default` → `claudecodedefault`）。 */
export function normalizeName(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[\s_\-:./·、，,（）()]+/g, "");
}

/**
 * 查询与目标的匹配分。中文按子串匹配（`安卓` 命中 `安卓手机`）。
 * @returns {number} 0 = 不匹配
 */
export function scoreMatch(query, target) {
  const q = normalizeName(query);
  const t = normalizeName(target);
  if (!q || !t) return 0;
  if (q === t) return 100;
  if (t.startsWith(q)) return 80;
  if (t.includes(q)) return 60;
  // 子序列：q 的字符按顺序出现在 t 里（够长才算，避免单字母乱命中）
  if (q.length >= 3) {
    let i = 0;
    for (const ch of t) {
      if (ch === q[i]) i += 1;
      if (i >= q.length) break;
    }
    if (i === q.length) return 40;
  }
  return 0;
}

/**
 * 在一组条目里按查询排序候选。
 *
 * @param {string} query
 * @param {Array} items
 * @param {(item: any) => string[]} keysOf 取该条目所有可匹配的名字（机器名/agent id/中文名）
 * @returns {Array<{item: any, score: number}>} 分数从高到低；不匹配的被丢掉
 */
export function rankByQuery(query, items, keysOf) {
  const out = [];
  for (const item of items) {
    let best = 0;
    for (const key of keysOf(item) ?? []) {
      const s = scoreMatch(query, key);
      if (s > best) best = s;
    }
    if (best > 0) out.push({ item, score: best });
  }
  return out.sort((a, b) => b.score - a.score);
}
