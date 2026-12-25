---
name: mesh-architect
description: Act as the Mesh Task Architect to decompose complex tasks, match subtasks to the best local or remote Mesh agents by full-duplex readiness, roles, and machine capabilities (runtimes/GPU/OS), fan out in parallel via mesh_fanout, and synthesize verified results.
---

# Mesh Task Architect (任务架构师)

Use this workflow when orchestrating multiple agents across the local machine and remote LAN/Tailscale peers in Mesh.

## Workflow

1. **Survey Available Workers & Capabilities**
   - Call `mesh_peers()` to inspect:
     - `local.agents` and `local.capabilities` (exclude the entry with `self: true`).
     - Online `peers[]`, their `capabilities` (`runtimes`: `node`, `python`, `go`, `docker`, `rustc`, `adb`, `java`, `ffmpeg`; `gpu`; `os`), and their `agents[]`.
   - Prioritize `readiness: "ready"` (`delivery: "push"` or `"hook"`) agents for synchronous parallel execution. Avoid assigning blocking steps to `queue_only` (`poll`) agents unless explicitly requested by the user.

2. **Partition into Disjoint Subtasks**
   - Keep **architecture, shared interfaces, and final integration** in your own hands.
   - Split parallelizable slices so workers have **zero file-write conflicts**:
     - **Parallel Research / Audit**: e.g., Worker A audits security & edge cases, Worker B analyzes performance & test coverage, Worker C checks remote Linux/Docker compatibility.
     - **Environment-Specific Execution**: route `require_runtimes: ["docker"]`, `require_gpu: true`, or `require_os: "linux" | "windows" | "mac"` subtasks to the peer whose capability card matches.
     - **Disjoint Module / Test Authoring**: assign distinct files or read-only analysis + patch proposals that you review and apply cleanly.
   - Each subtask's `task` prompt must be **self-contained** ( workers do not see your current chat history): state exact file paths/context, constraints, and what concise receipt to return.

3. **Parallel Dispatch via `mesh_fanout`**
   - Call `mesh_fanout({ goal, subtasks, wait: true, timeout_ms: 180000 })`:
     - Either specify `peer` + `agent` explicitly, OR set `require_runtimes`, `require_gpu`, `require_os`, `prefer_roles`, `prefer_kinds` to let `mesh_fanout` auto-select and load-balance across distinct `ready` workers.
   - For multi-minute build/benchmark jobs, pass `wait: false` and collect receipts later with `mesh_wait({ task_id })`.

4. **Review, Fallback & Synthesis**
   - Never blindly trust worker outputs: verify key claims, run tests/checks on integrated code, and handle any `timed_out` or `failed` subtask by either re-dispatching to another `ready` worker or completing that slice directly.
   - Present a clear summary showing which `<peer>/<agent>` executed each subtask and the synthesized final outcome.
