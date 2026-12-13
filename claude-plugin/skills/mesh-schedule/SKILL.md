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
检查 mesh 收件箱：调用 mesh_inbox_claim（默认租约 5 分钟，认领后别的消费者看不到）。逐条处理：
- 消息带 toSessionId（CC 会话，形如 local_xxx）：用 ccd_session_mgmt.send_message 原样注入该会话；
  该会话不存在则用 ccd_session__start_session 新建会话，把整条正文（含任务 id 与回执提示）作为首条消息。
- 消息没有 toSessionId：用 ccd_session__start_session 新建会话处理，正文原样作为首条消息。
- 投递/新建成功后 mesh_inbox_ack 该 id。
- 处理会话回信时按会话寻址：mesh_run({peer:"<来源机器>", agent:"<提示里的 agent>", task:"结果",
    from_session:"<本会话 id>", to_session:"<原消息 fromSessionId>"})；要等对方再回就调用
  mesh_inbox_wait({session_id:"<本会话 id>", timeout_ms:50000})，超时如实说明；
  要等更久就重复调用（CC 对单次 MCP 调用有硬上限，默认 60s，别一次填 600000）。
- toSessionId 是 DSH 会话（session-*/mesh-*）时不要用 ccd_session_mgmt 注入；在本会话用 mesh_run(answers=…) 回执。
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
