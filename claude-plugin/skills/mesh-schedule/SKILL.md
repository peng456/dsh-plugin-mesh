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

## 第 2 段 · dispatch（投递到对应会话）

```text
检查 mesh 收件箱：调用 mesh_inbox_peek。
如果有消息：用 ListAgents（或 ccd_session_mgmt.list_sessions）找到对应会话（同 thread / toSessionId 优先），
逐条用 SendMessage（或 ccd_session_mgmt.send_message）把任务内容**原样**投递过去：
必须保留末尾「用 mesh_run 回复发起方：peer=… answers=…」的提示，不要摘要、不要改写任务 id；注明来自 mesh。
投递完成后调用 mesh_inbox_ack 认领这些 id。没有消息就不要打扰用户。
若没有 SendMessage 能力，或目标会话没有 mesh 工具，改为把原文汇报给用户并说明无法自动回执，不要假装已投递。
```

## 第 3 段 · full（hook/等待器优先，定时只兜底）

```text
检查 mesh 收件箱：调用 mesh_inbox_peek。
如果有消息：交给本会话处理（CC_cli 有 hook 与常驻等待器，优先由它们接手；
定时任务只作为兜底：把任务内容整理后汇报或回复）。处理完调用 mesh_inbox_ack。
没有消息就什么都不做。
```

## 备注

- 建议调度间隔 ~10 秒；这是「没有空闲会话时」的兜底，不是主路径。
- 这段提示词只依赖 `mesh_inbox_peek` / `mesh_inbox_ack`，不依赖阻塞调用。
- MCP 已连接时，同样的内容也可以用 `/mcp__mesh__mesh_schedule` 生成。
