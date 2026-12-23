---
name: mesh-inbox-poll
description: 轮询/阻塞等待 WorkBuddy 的 mesh 收件箱并自动执行与回执，适合用于 WorkBuddy 自动化任务（Automations）或手动触发
---

收到本 Skill 或在 **WorkBuddy Automations** 中触发时，按以下步骤处理发给本机的 Mesh 任务：

1. **等待 / 检查收件箱**：
   - 优先调用 `mesh_inbox_wait({ timeout_ms: 55000 })`（若客户端单次调用超时较短，可改用 `mesh_inbox_peek()` 先检查）。
   - 如果 `count === 0` 或收件箱为空：直接结束本轮，不要打扰用户。

2. **逐条执行并回执**：
   - 按 `id` 先调用 `mesh_inbox_claim({ ids: [...] })` 认领（防并发重复处理）。
   - 认真执行每条任务的 `task` 内容。
   - 若不是纯回执（`answers` 为空），务必调用 `mesh_run` 把结果回传给发起方：
     - `peer` 填消息的 `from`（本机互发时填 `"local"`）
     - `answers` 填原任务的 `id`
     - `to_session` 填原消息的 `fromSessionId`（如有）
   - 确认处理或回执完毕后，调用 `mesh_inbox_ack({ ids: [...] })` 清理收件箱。
