---
name: mesh-schedule
description: 生成「定时消化 mesh 收件箱」的提示词（粘贴到 Claude.app 的 Scheduled 任务）。用法：/mesh-schedule
---

# 生成 mesh 收件箱定时任务提示词

用户调用本技能时，**不要执行任何派发**，只做一件事：把与当前形态匹配的那段提示词
**原样放进一个代码块**输出，供用户粘贴到 Scheduled 任务里。

先判断自己属于哪一档（MCP instructions 或自身形态都会写明）：

| 形态 | 档位 | 使用哪段 |
|---|---|---|
| CC_cli | full | 第 3 段 |
| CC_desktop_code | dispatch | 第 2 段 |
| CC_desktop_home | display | 第 1 段 |

判断不了就默认用第 2 段（dispatch），并在开头说明「按 dispatch 档生成，若是纯 home 形态请用第 1 段」。

## 第 1 段 · display（只统计、不投递）

```text
检查 mesh 收件箱：调用 mesh_inbox_peek。
如果有消息：只做**统计与展示**——按来源机器/agent 分组，列出任务数量与内容摘要，汇报给用户；
**不要**尝试投递到会话或唤醒 agent；**不要** ack（保留给能处理的形态）。
没有消息就什么都不做，不要打扰用户。
```

## 第 2 段 · dispatch（阻塞等待 + 常驻等待器）

```text
阻塞等待 mesh 收件箱：
- 调 mesh_inbox_wait({ timeout_ms: 55000 })（CC 对单次 MCP 调用约 60s 上限，别填更大）。
- count>0 → 逐条处理（规则见下），处理完再调一次 mesh_inbox_wait。
- timedOut:true → 结束本轮，不要循环重调。Stop hook 会立刻指示你用
  Bash(run_in_background=true) 起常驻等待器（mesh-wait-inbox），照着执行；
  它只在定向到本会话的消息到达时唤醒你。
- toSessionId 以 local_ 开头（CC 会话）：用 ccd_session_mgmt.send_message 原样注入，
  保留尾部回执提示与任务 id；注入成功就 mesh_inbox_ack。
- toSessionId 以 session- 或 mesh- 开头（DSH 会话）：在本会话用 mesh_run(answers=任务id) 回执后 ack。
- 没有 toSessionId：用 ccd_session__start_session 开新会话处理（正文原样作首条消息），
  成功后立刻 mesh_inbox_ack；start_session 失败则退回本会话处理并说明原因。
- 等待超时不要打扰用户；处理完消息后继续等下一轮。
```

## 第 3 段 · full（hook/等待器优先，定时只兜底）

```text
检查 mesh 收件箱：
- CC_cli 有 hook 与常驻等待器，实时由它们负责；定时任务只兜底。
- 兜底时调 mesh_inbox_wait({ timeout_ms: 55000 })；count>0 就整理/回执并 mesh_inbox_ack，
  timedOut 就如实说没有消息并结束本轮（不要循环调用）。
```

## 备注

- 建议调度间隔 = 每小时（兜底）；实时性靠 `mesh_inbox_wait` + hook arm 的常驻等待器，
  不要每 10 秒空跑。
- 阻塞等待时 CC 对单次 MCP 调用有 ~60s 硬上限，所以用 `timeout_ms:55000` + 循环/hook 等待器。
- App 会话只起 `desktop_code` 面的等待器（entrypoint 分闸），终端 CLI 只起 `cli` 面。
- MCP 已连接时，同样的内容也可以用 `/mcp__mesh__mesh_schedule` 生成。
