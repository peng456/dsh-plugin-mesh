---
name: mesh
description: 派任务给另一台机器（hos、文超-win 等）并阻塞等回执。用户说「派给某台机器」「让另一台机器做」时用。
allowed-tools: mcp__mesh__mesh_run mcp__mesh__mesh_inbox
---

# Mesh 派活

用 `mcp__mesh__mesh_run(peer, task, thread?)` 把任务派给另一台装了 DSH 的机器并等回执；
用 `mcp__mesh__mesh_inbox()` 拉收件箱。peer 用机器名（如 `hos`），不要写 `machine/user`。
同一件事复用同一个 thread；超时返回 timedOut，可稍后用 mesh_inbox 再查。
