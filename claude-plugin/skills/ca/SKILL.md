---
name: ca
description: 选择 agent 再派活（ca = choose agent）。用法：/ca [machine]。只问两个问题：① 派给哪个 agent（支持输入片段模糊匹配，中英文/中文名）② 要发什么内容。
allowed-tools: mcp__mesh__mesh_peers mcp__mesh__mesh_run AskUserQuestion
---

# /ca —— choose agent

**只问两个问题**，然后派发：

1. **派给哪个 agent？**（选择框）
2. **要发什么内容？**（用户直接写）

## 第一步：准备候选（不问用户）

调 `mcp__mesh__mesh_peers`（`include_offline: false`）：

- 给了 `/ca machine` 参数：先精确匹配；匹配不到就用 `mesh_peers({ query })` 模糊筛（中英文/agent 中文名都行），
  **只保留该机器的候选**；一个都没有 → 告诉用户没找到并列最多 4 个最接近的候选让用户重新选。
- 没给参数：把所有**在线**设备展开成候选：每台机器 × 每个 agent 一项；
  - 对端不报 agents（旧版）→ 给它一项「机器名（默认 agent）」；
  - 本机 agent（`local: true`）**不放进候选**（本机不需要走 mesh），仅在没有任何远程候选时说明原因。

## 第一步：问「派给哪个 agent？」

用 `AskUserQuestion`，问题就是「派给哪个 agent？」：

- 每项显示 `机器名 / 中文名（agentId）`，标注 `defaultAgent`；
- 最多 4 项（AskUserQuestion 上限）；问题描述里必须写：
  「找不到？选『其他』输入名字片段（中英文/中文名都行，如 ho、代码、安卓），我会模糊匹配」；
- **模糊选择（必须实现）**：用户在「其他」里输入任意片段 →
  调 `mcp__mesh__mesh_peers({ query: 片段 })`，只保留在线且非本机的候选：
  - 恰好 1 个命中 → **直接用它**，一句话告知后进入第二个问题（不再多问）；
  - 多个命中 → 用 `AskUserQuestion` 重新问一次，只列这些命中项（≤4 项）；
  - 0 个命中 → 说明「没有匹配」，并把完整候选重新列一遍让用户选；
  可重复多轮，直到选中或用户取消；
- 用户取消 → 直接结束。

选定后**简要复述一句**目标（如「派给 lipeng-mac 的默认 agent」），不要长篇解释。

## 第二步：问「要发什么内容？」

直接问用户要发的内容（这是普通提问，不是选择框）。内容为空/取消 → 结束。

## 执行

`mcp__mesh__mesh_run({ peer, agent?, task })`，阻塞等回执：
- 回执到了：先给结论，再附关键细节（路径、版本、报错原文）；
- 超时（`timedOut`）：如实说「还没回来」，建议稍后用 `mesh_inbox` 再查，**不自动重发**。
- 对端 agent 列表为空：发送时省略 `agent`，并在回复里说明「对端版本较旧，交给默认 agent」。
