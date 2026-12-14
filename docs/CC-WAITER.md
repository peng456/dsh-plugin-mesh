# CC 侧收件箱等待器（固化）

面向 Claude Code（CC）的"收件箱消息怎么实时到会话"的约定。适用于 0.5.100+。

## 组件

| 文件 | 作用 |
|---|---|
| `lib/node/mesh-hook-inbox.mjs` | Claude Code 的 Stop / SessionStart hook 脚本：注入待处理消息，或在合适时指示 CC 起常驻等待器 |
| `lib/node/hook-gate.js` | 纯函数：`surfaceAllowed()`（entrypoint 分闸）、`shouldArmWaiter()`（busy 规则） |
| `lib/node/mesh-wait-inbox.mjs` | 后台等待器：`pollTasks` 长轮询，收到消息打印后退出（可选 `--no-ack`） |
| `lib/node/mcp-core.mjs` | MCP 工具 `mesh_inbox_wait`（阻塞，默认 120s）、`mesh_run` 写 `busy-<agent>.json` |
| `claude-plugin/scheduled-tasks/mesh-inbox-poll/SKILL.md` | 每小时兜底 routine 的提示词（仓库唯一来源，`scripts/sync-claude-app-plugin.sh` 同步到 `~/.claude/scheduled-tasks/`） |
| `claude-plugin/skills/mesh-schedule/SKILL.md` | `/mesh-schedule` 生成定时任务提示词（按形态给 dispatch/full 两套） |

## 规则

1. **busy 标记**：`mesh_run` 与 `mesh_inbox_wait` 都会写 `mesh/busy-<agent>.json`；
   hook 只有在 busy 新鲜（默认 60 分钟）且该 agent 没有存活等待器时才 arm。
2. **entrypoint 分闸**（`surfaceAllowed`）：CC 注入 `CLAUDE_CODE_ENTRYPOINT`。
   * 桌面 App（`claude-desktop*`）：只允许 `--surface desktop_code`，`cli` 直接退出；
   * 终端 CLI（`cli`）：只允许 `--surface cli`。
   `~/.claude/settings.json` 里 Stop / SessionStart 各配了 cli 与 desktop_code 两条 hook，
   靠这个分闸避免在 App 里多起一个永远等不到消息的 cli 等待器。
3. **空收件箱也要 arm**：hook 不再以"有消息"为前提才发 arm 指令；空收件箱 + busy 新鲜
   → 让 CC 用 `Bash(run_in_background=true)` 启动等待器（10 分钟限频）。
4. **routine 提示词**：调一次 `mesh_inbox_wait({timeout_ms:55000})`；`timedOut` →
   结束本轮（由 hook arm 等待器），不要循环重调工具；`count>0` 才处理消息并 ack。
5. **等待器只等定向消息**：arm 命令带 `--session <本会话 id>`，只唤醒本会话的
   `toSessionId` 消息；无 `toSessionId` 的新任务仍由每小时 routine 的 `mesh_inbox_wait` 兜底。

## 沙箱/网络备注

CC 的模型网关是 `https://api.deepseek.com/anthropic`。若 CC 进程继承了失效的
`HTTP(S)_PROXY`（例如 Clash 没开但端口 7897 还在），会出现 `ECONNREFUSED` 重试 10 次。
`~/.claude/settings.json` 的 `env.NO_PROXY` 已把 `.deepseek.com,api.deepseek.com`
加入直连白名单；或保持代理软件运行。

## 验证

```bash
node lib/_selftest-hookgate.mjs      # surfaceAllowed + shouldArmWaiter
node lib/_selftest-hooksession.mjs   # 会话匹配
# 模拟 App 内 cli hook：应输出 0 字节
echo '{"session_id":"test"}' | CLAUDE_CODE_ENTRYPOINT=claude-desktop-3p \
  node lib/node/mesh-hook-inbox.mjs --profile desktop --kind claude-code --surface cli --mode stop | wc -c
```
