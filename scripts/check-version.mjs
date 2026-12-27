/**
 * 校验所有清单文件里的版本号与 package.json 的 version 一致。
 *
 * 为什么单独做这一步：一包多态在根目录和子插件里各有 manifest，发版时漏改一个
 * 就会出现「安装端显示旧版本」或「校验不通过」。
 *
 * 跑法：node scripts/check-version.mjs   （已挂在 npm run check 里）
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const want = pkg.version;

const checks = [
  {
    file: "lib/index.js",
    read: (s) => /^const VERSION = "([^"]+)";/m.exec(s)?.[1] ?? null,
    hint: '找不到 `const VERSION = "...";`',
  },
  {
    file: "plugin.json",
    read: (s) => JSON.parse(s).version ?? null,
  },
  {
    file: "agy-plugin/plugin.json",
    read: (s) => JSON.parse(s).version ?? null,
  },
  {
    file: ".claude-plugin/plugin.json",
    read: (s) => JSON.parse(s).version ?? null,
  },
  {
    file: "gemini-extension.json",
    read: (s) => JSON.parse(s).version ?? null,
  },
  {
    file: "cursor-extension/package.json",
    read: (s) => JSON.parse(s).version ?? null,
  },
  {
    file: "opencode-plugin/package.json",
    read: (s) => JSON.parse(s).version ?? null,
  },
  {
    file: "opencode-plugin/gui/plugin.toml",
    read: (s) => /^version\s*=\s*"([^"]+)"/m.exec(s)?.[1] ?? null,
  },
];

const mismatches = [];
for (const c of checks) {
  const full = join(root, c.file);
  if (!existsSync(full)) {
    mismatches.push({ file: c.file, got: "(文件缺失)" });
    continue;
  }
  const got = c.read(readFileSync(full, "utf8"));
  if (!got) {
    mismatches.push({ file: c.file, got: c.hint || "(未找到 version 字段)" });
  } else if (got !== want) {
    mismatches.push({ file: c.file, got });
  }
}

if (mismatches.length) {
  console.error(`✗ 版本号不一致（基准 package.json = ${want}）：`);
  for (const m of mismatches) {
    console.error(`    ${m.file.padEnd(34)} : ${m.got}`);
  }
  console.error("  所有清单必须与 package.json 保持一致。");
  process.exit(1);
}

console.log(`✓ 版本号一致（${checks.length + 1} 处）：${want}`);
