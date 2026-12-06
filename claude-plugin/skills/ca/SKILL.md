---
name: ca
description: 选择 agent 再派活（ca = choose agent）。用法：/ca [machine[/agent]] [任务…]。写全了直接派；缺目标弹 agent 选择框，缺内容弹内容选择框。
allowed-tools: mcp__mesh__mesh_peers mcp__mesh__mesh_run AskUserQuestion
---

# /ca —— choose agent（与 /mesh 同一套交互）

**能一句话写完就零弹窗；缺什么才弹什么。**

```
/ca hos/代码 报一下状态          ← 目标+内容都给了：直接派，不弹框
/ca hos                          ← 只给目标：弹「要发什么内容？」
/ca                              ← 都没给：弹「派给哪个 agent？」→ 弹「要发什么内容？」
```

## 参数解析

- 第一个词是**目标**（`machine` 或 `machine/agent`，只在第一个 `/` 处切分）；其余全部是**任务正文**。
- 目标、正文都按用户原样使用，不改写、不合并。
- `/ca` 与 `/mesh` 的差别：目标可以写 agent，且缺目标时以"选 agent"为主流程。

## 目标解析（与 /mesh 一致）

1. 调 `mcp__mesh__mesh_peers`（`include_offline: false`）拿候选，**以 agent 为单位**：
   - 本机 agent（`local.agents`）**也要列出** —— 本机互发免审批；但**排除 `self: true` 的你自己**；
   - 远端每台上报的 agent 各一项；旧版对端给「机器名（默认 agent）」一项。
   标签统一 `机器 / 中文名（agentId）`。
2. **精确匹配**优先（去首尾空格逐字符相等）。
3. 匹配不到 → `mesh_peers({ query })` **模糊匹配**（机器名 / agentId / 中文名，中英文都行）。
4. **每次都弹选择框**：候选 ≤4 全部列出；>4 先列前 3 项，第 4 项「更多…（还有 N 个）」翻页。
   每项 `机器名 / 中文名（agentId）`，标注 `defaultAgent`；描述里写「找不到可选『其他』输入片段」。
   选「其他」→ 模糊筛后重问；**唯一命中 → 直接用**（不再多问）；0 命中 → 说明并重列。
5. 用户取消 → 直接结束。

**两者都缺时尽量一次问完**：候选 ≤4 且目标只有 1 个 agent（或旧版对端不报 agents）→
**一次 `AskUserQuestion` 调用里同时问**「派给哪个 agent？」和「要发什么内容？」，
用户一次提交就派发；候选 >4 或该目标有多个 agent 时，先问目标（分页），再单独问内容。

## 内容（只在没写正文时才问）

用 `AskUserQuestion`，问题「要发什么内容？」：
- 3 个常用模板：`报一下当前状态`、`跑一次构建，把报错发回来`、`装最新版并确认版本号`；
- 第 4 项「其他」：直接输入完整任务（支持多行）；
- 用户取消 → 结束。

## 执行

1. `mcp__mesh__mesh_run({ peer, agent?, task })`，阻塞等回执：
   - 本机 agent → `{ peer: "local", agent }`；
   - 远端 agent → `{ peer: 机器名, agent }`；
   - 远端默认 agent → `{ peer: 机器名 }`（不带 agent）。
2. 回执：先给结论，再附关键细节（路径、版本、报错原文）。
3. 超时（`timedOut`）：如实说「还没回来」，建议稍后用 `mesh_inbox` 或 `mesh_wait` 再查，**不自动重发**。
4. **长任务**（构建/安装/下载，预计 >2 分钟）：先 `mesh_run({ wait: false })` 拿 `task_id`，
   再用 `mesh_wait({ task_id })` 分段等。
5. 回执是 `pendingApproval`：说明对端还没点「允许」，直接告诉用户「已送达，等对方允许」，不要重试。
6. `queued`（对方只能主动拉取）：按「形态与能力分级」处理——
   **full** 启动常驻等待器；**dispatch** 走定时任务投递；**display** 汇总给用户。**不要让用户手动敲 mesh_inbox。**
   `woken` 且 `repliesViaMesh: true`（本机 DSH）：节点已唤醒 DSH 会话，`mesh_run` 会**阻塞直到回执经 mesh 返回**，按普通回执处理，不要再等收件箱。
   `woken` 且 `repliesViaMesh: false`（旧版对端/无发起方）：回复只出现在那台机器的 DSH 对话里，如实告诉用户去那边看。


## 常驻等待器（收到自动唤醒的关键）

如果上下文里出现「[Mesh 常驻等待器未运行]」，**立即**用 `Bash(run_in_background=true)` 执行它给出的命令
（`mesh-wait-inbox.mjs … --timeout 86400000 --heartbeat …`）。它会在后台等 mesh 消息，任意回执到达时退出并通知你；
处理完通知后**再启动下一个**，让等待器始终在跑。这样即使会话空闲，别人派来的消息也能叫醒你。


## 定时兜底（Scheduled）与工作台 Artifacts

**定时消化收件箱**（宿主有 `ListAgents` / `SendMessage` 时最优）：
- 在 CC 里建一个每 ~2 分钟运行的 Scheduled 任务，提示词就是 `/mesh_schedule` 生成的那段：
  `mesh_inbox_peek` → 用 `ListAgents` 找对应会话 → `SendMessage` 投递 → `mesh_inbox_ack`。
- 这样即使当前没有打开的会话，积压消息也会在下次运行时被投递到目标会话。
- 没有 SendMessage 时退化为：拉取并汇报给用户，不要假装已投递。

**Mesh 工作台 Artifacts**：`resources/read mesh://workbench` 返回与 DSH 面板同源的数据
（本机、对端、本机 agent、最近任务）。可以用它渲染一个 Mesh 工作台视图（节点/agent/任务），
字段与 DSH 的 Mesh 面板保持一致。


## 形态与能力分级（CC 五种拓展 / 三档能力）

CC 的扩展只有五种形态：**skill / connectors / plugins / artifacts / scheduled**。mesh 的组合是：
- **connectors**：MCP 工具（`mesh_run` / `mesh_peers` / `mesh_inbox*` / `mesh_wait`）
- **skill**：本文件（派活规则）
- **scheduled**：定时兜底（`/mesh_schedule` 生成提示词）
- **artifacts**：用 `mesh://workbench` 渲染 Mesh 工作台
- **plugins**：可选，把以上打包成一个可安装插件

三档能力（由 `MESH_AGENT_TYPE` 决定，instructions 里也写着）：

| 形态 | 档位 | 能做到 | 做不到 |
|---|---|---|---|
| `CC_cli` | **full** | 阻塞调用 + 常驻等待器 + hook：与 DSH 对等，空闲也能被唤醒 | — |
| `CC_desktop_code`（code 标签） | **dispatch** | 阻塞调用 + 定时任务：`mesh_inbox_peek` → `ListAgents`/`ccd_session_mgmt.send_message` 投递到对应会话 → `ack` | 没有 hook，空闲瞬间唤醒 |
| `CC_desktop_home`（home 标签） | **display** | 阻塞调用 + 定时任务里**统计与展示**（不投递、不 ack） | 唤醒/投递会话 |

行为约束：
- **阻塞调用优先**（`mesh_run` 默认 wait:true）；只有长任务才 `wait:false`。
- `queued` 且自己是 **full** → 启动常驻等待器；**dispatch** → 走定时任务投递；**display** → 汇总给用户。
- 不确定自己的档位时，先看 instructions 里的「你的形态是 …」。

## 边界

- `peer` 只填机器名，不要写 `machine/user`。
- 对端不上报 agents（旧版）→ 发送时省略 `agent`，并在回复里说明「对端版本较旧，交给默认 agent」。
