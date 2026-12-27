#!/usr/bin/env bash
# 把仓库里的 claude-plugin（技能 + connector）同步到 **Claude.app 已安装的插件副本**。
#
# 为什么需要它：Claude.app 不读 ~/.claude/skills，也不热加载插件 —— 它在安装时把
# 上传的 zip 解包成副本（cowork_plugins/uploads/... 与 skills-plugin/...），之后一直
# 用那份副本。改仓库不会生效，要么在 app 里重新上传 zip，要么用这个脚本把副本覆盖
# 成最新的，再重启 app。
#
#   ./scripts/sync-claude-app-plugin.sh            # 只同步
#   ./scripts/sync-claude-app-plugin.sh --restart  # 同步并重启 Claude.app
#
# 前提：至少上传过一次插件（否则 app 里没有副本可覆盖，脚本会明确报错）。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/claude-plugin"
[ -f "$SRC/skills/mesh/SKILL.md" ] || { echo "✗ 找不到 $SRC/skills/mesh/SKILL.md"; exit 1; }

count=0

# 1) 上传目录里的插件根（app 从这里读 skills/ 与 connector）
while IFS= read -r dir; do
  mkdir -p "$dir/skills/mesh" "$dir/skills/ca" "$dir/skills/mesh-schedule" "$dir/lib/node" "$dir/.claude-plugin"
  # 顶层 SKILL.md 已移除（避免与 skills/mesh 重复注册）；清掉旧版本残留
  rm -f "$dir/SKILL.md"
  cp "$SRC/skills/mesh/SKILL.md" "$dir/skills/mesh/SKILL.md"
  cp "$SRC/skills/ca/SKILL.md" "$dir/skills/ca/SKILL.md"
  cp "$SRC/skills/mesh-schedule/SKILL.md" "$dir/skills/mesh-schedule/SKILL.md"
  cp -R "$ROOT/lib/." "$dir/lib/"
  cp "$ROOT/.claude-plugin/plugin.json" "$dir/.claude-plugin/plugin.json"
  echo "✓ 已同步插件副本：$dir"
  count=$((count + 1))
done < <(find "$HOME/Library/Application Support" -maxdepth 10 -type d \
  -path "*cowork_plugins/uploads/local-desktop-app-uploads/mesh" 2>/dev/null)

# 2) 清理历史遗留的重复技能（mesh-dispatch 是早期另一份实现；单独注册的 mesh
#    也与插件包里的 skills/mesh 重复 —— 两者都以插件包为唯一来源）
while IFS= read -r stale; do
  rm -rf "$stale"
  echo "✓ 已移除重复技能：$stale"
done < <(find "$HOME/Library/Application Support" -maxdepth 10 -type d \
  -path "*skills-plugin*/skills/mesh-dispatch" 2>/dev/null)
while IFS= read -r stale; do
  rm -rf "$stale"
  echo "✓ 已移除重复的单独注册技能：$stale"
done < <(find "$HOME/Library/Application Support" -maxdepth 10 -type d \
  -path "*skills-plugin*/skills/mesh" 2>/dev/null)

# 3) Claude.app 内置 Claude Code（代码模式 / Scheduled）的**插件缓存**。
#    这里的 MCP server 才是跟 app 里 code 会话一起拉起的；只改 uploads 副本不够。
#    缓存里的旧副本往往还缺 env（于是注册成 CC_cli，定时任务 peek 错收件箱）。
while IFS= read -r dir; do
  mkdir -p "$dir/skills/mesh" "$dir/skills/ca" "$dir/skills/mesh-schedule" "$dir/lib/node" "$dir/.claude-plugin"
  rm -f "$dir/SKILL.md"
  cp "$SRC/skills/mesh/SKILL.md" "$dir/skills/mesh/SKILL.md"
  cp "$SRC/skills/ca/SKILL.md" "$dir/skills/ca/SKILL.md"
  cp "$SRC/skills/mesh-schedule/SKILL.md" "$dir/skills/mesh-schedule/SKILL.md"
  cp -R "$ROOT/lib/." "$dir/lib/"
  cp "$ROOT/.claude-plugin/plugin.json" "$dir/.claude-plugin/plugin.json"
  echo "✓ 已同步缓存插件：$dir"
  count=$((count + 1))
done < <(find "$HOME/Library/Caches/claude-hostloop-plugins" -maxdepth 3 -type d -name mesh 2>/dev/null)

# 4) 定时任务提示词（mesh 收件箱 routine）：仓库是唯一来源，同步到 ~/.claude
if [ -f "$SRC/scheduled-tasks/mesh-inbox-poll/SKILL.md" ]; then
  mkdir -p "$HOME/.claude/scheduled-tasks/mesh-inbox-poll"
  cp "$SRC/scheduled-tasks/mesh-inbox-poll/SKILL.md" "$HOME/.claude/scheduled-tasks/mesh-inbox-poll/SKILL.md"
  echo "✓ 已同步定时任务提示词：$HOME/.claude/scheduled-tasks/mesh-inbox-poll/SKILL.md"
fi

if [ "$count" -eq 0 ]; then
  echo "✗ 没找到 Claude.app 的插件副本 —— 先在 app 里上传一次 mesh-plugin.zip，再运行本脚本"
  exit 1
fi

echo "共同步 $count 处；技能/说明在 app 重启后生效"
if [ "${1:-}" = "--restart" ]; then
  osascript -e 'quit app "Claude"' >/dev/null 2>&1 || true
  sleep 3
  open -a "Claude" && echo "✓ 已重启 Claude.app"
fi
