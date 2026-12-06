---
name: ca
description: 选择 agent 再派活（ca = choose agent）。用户说 /ca、或要求"派给某台机器/某个 agent"时使用。目标与内容都给了就直接派；缺目标弹选择框，缺内容弹内容框。
version: 1.0.0
---

# /ca —— choose agent（DSH 版）

**能一句话写完就零弹窗；缺什么才弹什么。**

```
/ca hos/dsh:default 报一下状态     ← 目标+内容都给了：直接派
/ca hos                            ← 只给目标：弹「要发什么内容？」
/ca                                ← 都没给：先弹「派给哪个 agent？」再弹内容
```

## 参数解析

- 第一个词是**目标**（`machine` 或 `machine/agent`，只在第一个 `/` 处切分）；其余是**任务正文**（原样保留）。
- 目标、正文都不改写。

## 交互：两个问框（第一个选择，第二个输入）

**缺目标且缺内容时，一次 `ask_user_question` 调用里问两个问题**（`questions[]`）：

```json
{
  "questions": [
    {
      "id": "target",
      "header": "派给哪个 agent？",
      "question": "派给哪个 agent？",
      "options": [
        { "label": "hos / DSH 助手", "description": "dsh:default · 在线" },
        { "label": "winbox / DSH 助手", "description": "dsh:default · 在线" }
      ]
    },
    {
      "id": "content",
      "header": "要发什么内容？",
      "question": "要发什么内容？（直接输入，例如：报一下当前状态）",
      "detail": "常用：报一下当前状态 / 跑一次构建，把报错发回来 / 装最新版并确认版本号"
    }
  ]
}
```

- **第一个问题带 `options`** → 选择框；最多 4 项（按在线、最近使用排序），选「其他」时再单独问一次目标。
- **第二个问题不带 `options`** → 自由输入框，用户直接写要发送的消息正文。
- 只缺目标 → 只问第一个；只缺内容 → 只问第二个（不带 options 的输入框）。
- 用户取消 → 直接结束。

## 目标解析：以 **agent** 为单位，含本机（排除自己）

1. 调 `mesh_peers`：
   - 远端每台机器的 `agents`（旧版对端为空）；
   - **本机 agent 段**（可直接互发）。
2. 候选 = 每个 agent 一项，标签统一为 `机器 / 中文名（agentId）`：
   - **本机 agent 也要列出**（本机互发免审批），但**排除「你自己」**（`mesh_peers` 标了「就是你自己」的那条 —— 通常就是 dsh_desktop）；
   - 远端对端上报了 agents → 每个 agent 一项；
   - 远端对端没上报 agents（旧版）→ 一项 `机器（默认 agent）`，发送时省略 `agent` 并说明。
3. **精确匹配**优先；匹配不到再做**模糊匹配**（机器名 / agentId / 中文名）。
4. 匹配不到 → 选项里放最接近的候选，**绝不静默选第一个**。
5. 用户取消 → 直接结束。

目标与 `mesh_run` 参数的对应：
- 本机 agent → `{ peer: "local", agent: "<agentId>" }`
- 远端 agent → `{ peer: "<机器名>", agent: "<agentId>" }`
- 远端默认 agent → `{ peer: "<机器名>" }`（不带 agent）

## 执行

1. `mesh_run({ peer, agent?, task })`，异步返回「已派发」；回执会作为新消息回到本会话。
2. 等回执时若用户追问，用 `mesh_tasks` 查看最近任务与路由结论（`routeDecision` 会写明为什么没唤醒）。
3. 不要自动重发同一条任务。
- 回执是 `woken`（本机 DSH）：已唤醒 DSH 会话；`repliesViaMesh: true` 时结果会通过 mesh 回执回来——**按 queued 的方式接收**（等待器/定时任务）；否则回复只在 DSH 对话里，告诉用户去那边看。
- 回执是 `queued`（MCP 客户端等只能主动拉取的 agent）：任务已放入对方收件箱，**不会自动执行**；告诉用户「需要在那边说一句『看下 mesh_inbox』才会执行」，不要等待回执。


## 本机 agent 互发（免审批）

同一台机器上的 agent 直接发给本机节点：`mesh_run({ peer: "local", agent: "<agentId>", task: "…" })`。
目标必须精确（agentId 或 stableId）；匹配不到会报错并列候选。

## 边界

- `peer` 只填机器名，不要写 `machine/user`。
- 一次只派一条；多条就重复 `/ca`。
