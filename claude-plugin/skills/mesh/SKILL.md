---
name: mesh
description: 把任务派给 mesh 上的另一台机器并阻塞等回执。用法：/mesh <machine>[/<agent>] <任务…>；不带参数则走选择流程。
allowed-tools: mcp__mesh__mesh_peers mcp__mesh__mesh_run mcp__mesh__mesh_inbox AskUserQuestion
---

# Mesh 派活

把一条任务派给另一台装了 DSH 的机器，等它跑完把结果带回来。

## 参数解析

`/mesh` 后面第一个词是**目标**，其余全部是**任务正文**（原样保留，不要改写、不要省略）：

```
/mesh hos 报一下状态
/mesh lipeng-mac/claude-code:default 跑一下构建，把报错发回来
```

- 目标形如 `machine` 或 `machine/agent`。**只在第一个 `/` 处切分**（agentId 里可能有 `:`，如 `claude-code:default`）。
- 任务正文为空 → 不能派发，询问用户要做什么。

## 解析与匹配规则（必须严格遵守）

1. 调 `mcp__mesh__mesh_peers`（带 `include_offline: true`）拿设备列表。
2. **machine 必须精确匹配**（去掉首尾空格后逐字符相等；不做前缀、模糊、大小写猜测之外的任何匹配）。
3. 匹配不到 → **绝不猜**。用 `AskUserQuestion` 把候选列出来让用户选：
   - 选项：最接近的几台（按列表顺序，最多 4 个）+ 一项「取消」；
   - 文案里明确写「没有找到名字完全等于 X 的设备」。
4. 带 `/agent` 时：
   - 该设备的 `agents` **非空**且包含这个 agentId → 用它；
   - `agents` **非空**但不包含 → 用 `AskUserQuestion` 让用户从现有 agent 里选，或明确选择「仍按我写的 agent 发」；
   - `agents` **为空**（对端是旧版本，不报 agent 列表）→ 仍按用户写的 agent 发送，并在最终回复里提醒「对端版本较旧，可能不支持按 agent 路由」。
5. 不带任何参数 → 选择流程：
   - `mesh_peers` 列在线设备 → `AskUserQuestion` 选机器（只有一台可直接用，但要告诉用户选的是哪台）；
   - 该机器有多个 agent 时再问一次 agent（只有一个就问是否用它，旧版对端跳过这一步）；
   - 然后问任务正文。用户任何一步取消 → 直接结束，不要自行补全。

## 执行

1. 调 `mcp__mesh__mesh_run`：`{ peer: machine, task: 任务正文, agent?: 选定的 agentId }`。
2. 它是**阻塞**调用：拿到回执后再回复。超时返回 `timedOut` 时，如实说「对端还没回」，建议稍后用 `mesh_inbox` 再查；**不要**自动重发（避免同一任务被执行两次），除非用户明确要求。
3. 回执回复的格式：先说结论，再附关键细节（路径、版本、报错原文）；对端声明了 `timedOut`/等待确认（`waitingUser`）等状态时要原样说明。

## 边界

- `peer` 只填机器名，**不要**写 `machine/user`。
- 同一件事复用同一个 `thread`（若用户给了「这是同一个任务」的语义）；默认不传。
- 不要替用户修改任务正文；不要合并多条任务。
