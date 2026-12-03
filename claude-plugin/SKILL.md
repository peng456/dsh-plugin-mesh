---
name: mesh
description: 把任务派给 mesh 上的另一台机器并阻塞等回执。用法 /mesh <machine>[/<agent>] <任务…>；不带参数走选择流程；@机器名 开头按派活处理；机器名精确匹配，匹配不上就询问，不猜。
allowed-tools: mcp__mesh__mesh_peers mcp__mesh__mesh_run mcp__mesh__mesh_inbox AskUserQuestion
---

# Mesh 派活

- `/mesh hos 报一下状态` —— 派给 hos，阻塞等回执。
- `/mesh lipeng-mac/claude-code:default 跑构建` —— 精确到该机器上的某个 agent。
- `/mesh` —— 列出在线设备，让用户选择机器（有多个 agent 时再选 agent），然后输入任务。
- `/ca [machine]` —— 只做选择：先选机器、再选 agent，然后输入任务（choose agent 的简写）。

规则：machine 必须精确匹配（去掉首尾空格逐字符相等），匹配不上就用选择框询问，绝不猜测；
对端 agents 列表为空（旧版本）时仍按用户写的 agent 发送，但要在回复里提醒可能不支持。
详见 skills/mesh/SKILL.md。
