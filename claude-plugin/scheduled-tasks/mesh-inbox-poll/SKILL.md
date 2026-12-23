---
name: mesh-inbox-poll
description: 阻塞等待 mesh 收件箱（mesh_inbox_wait 循环）；有消息就处理并 ack，超时继续等，不结束会话
---

**阻塞等待** mesh 收件箱（不要用 mesh_inbox_peek 空转结束）：
- 调 `mesh_inbox_wait({ timeout_ms: 55000 })`（CC 对单次 MCP 调用约 60s 上限；调用期间会自动向 mesh daemon 注册实时监听，面板将本 agent 判定为实时在线）。
- 有消息（`count > 0`）→ 逐条处理（规则见下），处理完再调一次 mesh_inbox_wait。
- 若你是被后台常驻等待器（`mesh-wait-inbox`）唤醒：先调 `mesh_inbox_peek`（或 `mesh_inbox_claim`）取回带 `toSessionId`/`thread`/`answers` 的完整消息，再按以下规则投递并 `mesh_inbox_ack`。
- `timedOut:true` → **结束本轮，不要循环重调**。Stop hook 会立刻指示你用
  `Bash(run_in_background=true)` 起常驻等待器（mesh-wait-inbox），照着 hook 的指令执行；
  它会在新消息到达时立刻把你会话唤醒并保持节点实时在线，比每 55s 空转省 token、也不刷屏。
- 只有拿到消息（`count > 0`）才跳出等待，逐条处理：
- toSessionId 以 local_ 开头（CC 会话）：用 ccd_session_mgmt.send_message 原样注入，
  保留尾部「用 mesh_run 回复发起方：peer=… answers=…」提示与任务 id；注入成功就 ack。
- toSessionId 以 session- 或 mesh- 开头（DSH 会话）：不要注入（CC 注入不了），
  在本会话处理，用 mesh_run(answers=<任务id>) 回执，节点会把它接回那个 DSH 会话，然后 ack。
- 没有 toSessionId：用 ccd_session__start_session 开一个**新会话**处理这条消息 ——
  把整条任务正文（含尾部回执提示和任务 id）原样作为该会话的第一条消息，
  不要在 routine 会话里处理；新会话启动成功后立刻 mesh_inbox_ack。
  如果 start_session 失败，退回本会话处理并在汇报里说明原因。
- 目标会话不存在：按无目标处理，汇报时说明。
- 一次等待超时 → 不打扰用户；按 Stop hook 指示起常驻等待器，等它唤醒。
- 处理完消息后：再调一次 mesh_inbox_wait；若超时则按 hook 指示重新起等待器。
- 用户中断/会话结束时停止（等待器进程随会话结束退出）。