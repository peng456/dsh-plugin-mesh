---
name: ca
description: 选择 agent 再派活（ca = choose agent）。用法：/ca [machine]。只问两个问题：① 派给哪个 agent ② 要发什么内容。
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
- 最多 4 项（AskUserQuestion 上限），超出的在问题描述里说「还有 N 个，可输入名字筛选」；
- 用户选了「其他」并输入名字 → 用 `mesh_peers({ query })` 模糊筛后重新问一次（仍然只列 ≤4 项）；
- 用户取消 → 直接结束。

选定后**简要复述一句**目标（如「派给 lipeng-mac 的默认 agent」），不要长篇解释。

## 第二步：问「要发什么内容？」

直接问用户要发的内容（这是普通提问，不是选择框）。内容为空/取消 → 结束。

## 执行

`mcp__mesh__mesh_run({ peer, agent?, task })`，阻塞等回执：
- 回执到了：先给结论，再附关键细节（路径、版本、报错原文）；
- 超时（`timedOut`）：如实说「还没回来」，建议稍后用 `mesh_inbox` 再查，**不自动重发**。
- 对端 agent 列表为空：发送时省略 `agent`，并在回复里说明「对端版本较旧，交给默认 agent」。
