---
name: mesh
description: 把任务派给 mesh 上的另一台机器并阻塞等回执。用法：/mesh <machine>[/<agent>] <任务…>；不带参数则走选择流程；用户消息以 @机器名 开头（如「@hos 报状态」）时也按派活处理。
allowed-tools: mcp__mesh__mesh_peers mcp__mesh__mesh_run mcp__mesh__mesh_inbox AskUserQuestion
---

# Mesh 派活

把一条任务派给另一台装了 DSH 的机器，等它跑完把结果带回来。

## 参数解析

`/mesh` 后面第一个词是**目标**，其余全部是**任务正文**（原样保留，不要改写、不要省略）：

```
/mesh hos 报一下状态
/mesh lipeng-mac/claude-code:desktop 跑一下构建，把报错发回来
/mesh                        ← 不写目标：弹选择框（机器 × agent）→ 再弹内容
```

> 需要"先选 agent 再派活"的引导式流程，可用 `/ca`（choose agent）：它与本技能
> 规则一致，只是以 agent 选择为第一步。

- 目标形如 `machine` 或 `machine/agent`。**只在第一个 `/` 处切分**（agentId 里可能有 `:`，如 `claude-code:desktop`）。
- 任务正文为空 → 不能派发：用 `AskUserQuestion` 问「要发什么内容？」（3 个常用模板 + 「其他」直接输入）。

## 解析与匹配规则（必须严格遵守）

1. 调 `mcp__mesh__mesh_peers`（带 `include_offline: true`）拿设备列表。
2. **先精确匹配**（去掉首尾空格后逐字符相等）；精确命中就直接用。
3. 精确匹配不到 → **模糊匹配**：调 `mcp__mesh__mesh_peers({ query: 用户写的名字 })`。
   它按匹配度（完全相同 > 前缀 > 包含 > 子序列）返回候选，覆盖机器名、agentId 和
   **agent 中文名**（如「Claude 代码」「DSH 助手」），中英文都支持（`ho`→`hos`、`代码`→`Claude 代码`）。
   **一律用 `AskUserQuestion`**（点选更快）：候选 ≤4 个全部列出；>4 个时先列前 3 个，
   第 4 项「更多…（还有 N 个）」翻页。每项 `机器名[/agentId]（中文名）`，
   文案写「没有名字完全等于 X，最接近的是…；找不到可选『其他』输入片段」。
   **绝不静默选第一个。**
4. 带 `/agent` 时：
   - 该设备的 `agents` **非空**且包含这个 agentId（或中文名/模糊命中）→ 用它；
   - `agents` **非空**但不匹配 → `AskUserQuestion` 让用户从现有 agent 里选，或明确选择「仍按我写的发」；
   - `agents` **为空**（对端是旧版本，不报 agent 列表）→ 仍按用户写的 agent 发送，并在最终回复里提醒「对端版本较旧，可能不支持按 agent 路由」。
   - 候选里带 `local: true` 的是本机 agent：告诉用户「这是本机 agent，不需要走 mesh」，不要派发。
5. 不带任何参数 → 选择流程：
   - `mesh_peers` 列在线设备 → 只有一台直接用并告知；多台时：
     - **候选 ≤4、且不需要再选 agent** → **一次 `AskUserQuestion` 调用里同时问两件事**：
       问题①「派给哪台机器？」问题②「要发什么内容？」（3 个模板 + 「其他」自由输入）。
       用户一次提交就派发，不再分两轮。
     - **候选 >4、或该机器有多个 agent** → 先问目标（>4 时第 4 项「更多…」翻页），
       再问内容；agent 只有一个/旧版对端不报 agents 时不额外问。
   - 用户任何一步取消 → 直接结束，不要自行补全。

## 执行

1. 调 `mcp__mesh__mesh_run`：`{ peer: machine, task: 任务正文, agent?: 选定的 agentId }`。
2. 它是**阻塞**调用：拿到回执后再回复。超时返回 `timedOut` 时，如实说「对端还没回」，建议稍后用 `mesh_inbox` 再查；**不要**自动重发（避免同一任务被执行两次），除非用户明确要求。
3. 回执回复的格式：先说结论，再附关键细节（路径、版本、报错原文）；对端声明了 `timedOut`/等待确认（`waitingUser`）等状态时要原样说明。
4. **长任务**（构建/安装/下载，预计 >2 分钟）：先 `mesh_run({ wait: false })` 拿到 `task_id`，
   再用 `mesh_wait({ task_id })` 分段等，避免一个工具调用挂太久。
5. 回执是 `pendingApproval`：说明对端还没点「允许」，直接告诉用户「已送达，等对方允许」，不要重试。
6. `queued`（对方只能主动拉取）：按「形态与能力分级」处理——
   **full** 启动常驻等待器；**dispatch** 走定时任务投递；**display** 汇总给用户。**不要让用户手动敲 mesh_inbox。**
   `woken` 且 `repliesViaMesh: true`（本机 DSH）：节点已唤醒 DSH 会话，`mesh_run` 会**阻塞直到回执经 mesh 返回**，按普通回执处理，不要再等收件箱。
   `woken` 且 `repliesViaMesh: false`（旧版对端/无发起方）：回复只出现在那台机器的 DSH 对话里，如实告诉用户去那边看。

## 本机 agent 互发（免审批）

同一台机器上的 agent 共享节点与用户，**不需要任何审批**：直接把 `peer` 写成
`local`（或本机机器名），`agent` 写目标 agentId：

```
/mesh local/claude-code:cli 把构建结果整理一下
```

- 目标必须精确（agentId 或 stableId）；匹配不到会报错并列出本机 agent，不猜。
- 本机 agent 列表用 `mesh_peers` 看（返回里的 `local.agents`）。
- 回执会按发起 agent 自动送回（同一条本地路由）。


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

- `peer` 只填机器名，**不要**写 `machine/user`。
- 同一件事复用同一个 `thread`（若用户给了「这是同一个任务」的语义）；默认不传。
- 不要替用户修改任务正文；不要合并多条任务。
