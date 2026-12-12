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
检查 mesh 收件箱：调用 mesh_inbox_peek。有消息时逐条处理：
- toSessionId 以 local_ 开头（CC 会话）：用 ccd_session_mgmt.send_message 把任务内容**原样**注入该会话——
  必须保留末尾「用 mesh_run 回复发起方：peer=… answers=…」的提示与任务 id，不要摘要、不要改写；注入成功后 mesh_inbox_ack。
- toSessionId 以 session- 或 mesh- 开头（DSH 会话）：**不要注入**（CC 注入不了 DSH 会话），在本会话处理，
  用 mesh_run({peer:"local", agent:"<提示里的 agent>", answers:"<任务 id>", task:"结果"}) 回执，节点会把它接回那个 DSH 会话；然后 ack。
- 没有 toSessionId：用 ccd_session__start_session 开一个**新会话**处理——把整条任务正文（含尾部回执提示与任务 id）
  原样作为该会话的第一条消息；启动成功即 mesh_inbox_ack；start_session 失败则退回本会话处理，并在汇报里说明原因。
- 目标会话不存在：按无目标处理，并在汇报时说明。
没有消息就不要打扰用户。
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
