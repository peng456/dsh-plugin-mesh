---
name: ca
description: 选择 agent 再派活（ca = choose agent）。用法：/ca [machine]；不给机器名就先选机器，再选 agent，然后输入任务。
allowed-tools: mcp__mesh__mesh_peers mcp__mesh__mesh_run AskUserQuestion
---

# /ca —— choose agent

先选**哪台机器上的哪个 agent**，再输入任务派过去。所有选择都用选择框，不靠猜。

## 流程

1. **机器**
   - 给了参数 `machine`：先精确匹配；匹配不到 → 调 `mcp__mesh__mesh_peers({ query })`
     做**模糊匹配**（支持中英文与 agent 中文名），把最多 4 个候选 + 取消放进
     `AskUserQuestion`，文案写「没有名字完全等于 X，最接近的是…」。**不静默选**。
   - 没给参数：只列**在线**设备 → 只有一台时**直接用它**（一句话告知），不再问；多台才用 `AskUserQuestion` 选。
2. **agent**（只有"真的需要选"时才问）
   - 该设备 `agents` 有 **1 个** → 直接用它，一句话告知即可，**不要再问**；
   - 该设备 `agents` 有 **多个** → `AskUserQuestion` 列出全部 agent，显示 `中文名（agentId）`（标注 `defaultAgent`），让用户选；
     用户也可以直接写中文名/片段，用 `mesh_peers({query})` 模糊筛；
   - 该设备 `agents` 为**空**（旧版对端不报 agent）→ **不要再问"继续吗"**：一句话说明
     「对端版本较旧，将交给它的默认 agent」，然后**直接进入第 3 步问任务**。
   - 候选里带 `local: true` 的是**本机 agent**：告诉用户「本机 agent 不需要走 mesh」，
     不要派发。
3. **任务**：问用户要派什么（必须非空）；用户取消 → 直接结束。
4. **执行**：`mcp__mesh__mesh_run({ peer, agent?, task })`，阻塞等回执。
   - 回执到了：先给结论，再附关键细节（路径、版本、报错原文）；
   - 超时（`timedOut`）：如实说「还没回来」，建议稍后用 `mesh_inbox` 再查，**不自动重发**。

## 规则

- machine 用机器名，**不要**写 `machine/user`。
- 不做前缀/模糊匹配；不替用户补全 machine 或 agent。
- 一次只派一条任务；要派多条就重复 `/ca`。
