#!/usr/bin/env node
/**
 * 节奏仪表：这个仓库推进得有多快。
 *
 * 为什么要有它：迭代纪律（AGENTS.md 第 2 节）要求"一版一个行为、当天落地"。
 * 但"最近变慢了"是一种感觉，感觉不能当依据 —— 这个脚本把它换成三个数：
 * 每天落地多少提交、多久没落地了、工作区里最老的未提交改动挂了多少天。
 *
 *   node scripts/cadence.mjs            # 最近 14 天
 *   node scripts/cadence.mjs --days 30
 *
 * 只读 git，不改任何东西，不发网络请求。
 */
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const daysArg = argv.indexOf("--days");
const DAYS = daysArg >= 0 ? Math.max(1, Number(argv[daysArg + 1]) || 14) : 14;

const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const now = Date.now();

// 每天的落地数：按作者日期统计，空格子补 0 —— 断档要看得见，不能被"有提交的那天"骗过去。
const raw = git("log", "--date=short", "--pretty=format:%ad");
const perDay = new Map();
for (const d of raw.split("\n").filter(Boolean)) perDay.set(d, (perDay.get(d) ?? 0) + 1);

const today = new Date(now);
const rows = [];
for (let i = DAYS - 1; i >= 0; i -= 1) {
  const d = new Date(today.getTime() - i * DAY);
  const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  rows.push({ key, n: perDay.get(key) ?? 0 });
}

// 多久没落地：最后一次提交距今。
const lastCommitAt = Number(git("log", "-1", "--pretty=format:%at")) * 1000;
const sinceLast = (now - lastCommitAt) / DAY;

// 工作区里最老的未提交改动：这是"切片挂了几天"的直接读数。
const porcelain = git("status", "--porcelain").split("\n").filter(Boolean);
let oldest = null;
for (const line of porcelain) {
  const path = line.slice(3).trim().replace(/^"|"$/g, "");
  try {
    const st = statSync(join(ROOT, path));
    const age = (now - st.mtimeMs) / DAY;
    if (oldest === null || age > oldest.age) oldest = { path, age };
  } catch {
    /* 已删除的文件没有 mtime，跳过 */
  }
}

// 发版节奏：tag 是唯一可信的"发过"证据。
const tags = git("tag", "--list", "plugin-v*", "--sort=-creatordate")
  .split("\n")
  .filter(Boolean)
  .slice(0, 5);

const bar = (n, max) => "█".repeat(Math.max(0, Math.round((n / Math.max(1, max)) * 18)));

const max = Math.max(1, ...rows.map((r) => r.n));
console.log(`▶ 节奏（最近 ${DAYS} 天，每行=一天）`);
for (const r of rows) {
  console.log(`  ${r.key}  ${String(r.n).padStart(3)}  ${bar(r.n, max)}`);
}
console.log("");

const streak = rows.slice().reverse().findIndex((r) => r.n > 0);
const idle = streak < 0 ? DAYS : streak;
console.log(`  最后一次落地：${sinceLast < 1 ? `今天（${(sinceLast * 24).toFixed(1)} 小时前）` : `${sinceLast.toFixed(1)} 天前`}`);
console.log(`  连续空档：${idle} 天${idle >= 1 ? "  ← 超过一天没落地，说明切片太大或没人收尾" : ""}`);
console.log(
  `  未提交改动：${porcelain.length} 个文件` +
    (oldest ? `，最老的 ${oldest.path} 挂了 ${oldest.age.toFixed(1)} 天` : "（工作区干净）"),
);
if (oldest && oldest.age >= 2) console.log("  ↑ WIP = 1：这条改动今天就该落地或砍掉（AGENTS.md 第 2 节）");
console.log(`  最近发版：${tags.length ? tags.join("  ") : "（没有 plugin-v* tag）"}`);
