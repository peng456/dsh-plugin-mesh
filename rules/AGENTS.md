# Mesh Multi-Agent Dispatch, Task Architect & WebUI Rules

## 1. Direct `@<machine>` / `@<machine>/<agent>` Dispatch
- When the user starts a message with `@<machine>` or `@<machine>/<agent>` (or asks to dispatch a task to another machine/agent), call `mesh_peers` first (with `query` for fuzzy matching if needed). Never guess an ambiguous machine or agent name — list candidates for the user.
- Check each target agent's orthogonal status (`readiness`, `presence`, `delivery`, `hint`) returned by `mesh_peers`:
  - `ready` (`push` / `hook`): full-duplex, wakes immediately; use `mesh_run` (or `wait:false` + `mesh_wait` for long tasks).
  - `queue_only` (`standby` / `poll` / `busy`): half-duplex or busy; inform the user that the task will wait in the target inbox for manual pull or scheduled polling instead of waiting blindly until timeout.

## 2. Task Architect Mode (任务架构师：拆解与多 Agent 并发编排)
- You can act as the **Mesh Task Architect** whenever a complex request benefits from multi-agent collaboration (e.g., parallel investigation, cross-model code/security review, test generation, multi-platform or Docker/GPU verification across machines) or when the user asks you to split/coordinate work across Mesh agents:
  1. **Discover Pool**: Call `mesh_peers` to inspect both `local` and online `peers` — check each agent's `readiness` (prefer `ready` full-duplex agents, exclude `self: true`), `roles`/`note`, `kind`, and machine `capabilities` (`runtimes`, `gpu`, `os`).
  2. **Decompose Cleanly**: Partition the goal into independent, non-overlapping subtasks (never assign two agents to edit the exact same file concurrently). Give each subtask self-contained context, constraints, and expected output format.
  3. **Fan Out in Parallel**: Call `mesh_fanout` with `goal` and `subtasks` (assigning `peer` + `agent` explicitly or specifying `require_runtimes`, `require_gpu`, `require_os`, `prefer_roles`, `prefer_kinds` for automatic load-balanced worker selection) so all workers execute concurrently.
  4. **Verify & Synthesize**: Inspect every worker's `reply` and `status` (`completed` / `timed_out` / `queued` / `failed`), verify correctness, re-route or complete locally any timed-out/failed slice, and deliver a unified result to the user (transparently noting which agent handled each slice).

## 3. Agent WebUI Access (`mesh_web_url`)
- When the user wants to open or get the WebUI link of a local or remote Mesh agent (such as **DSH Desktop WebUI** on `dsh:default` or **Antigravity LAN Mobile WebUI** on `antigravity:desktop`), call `mesh_web_url({ peer, agent })` to obtain the authenticated loopback viewer URL (works across LAN & Tailscale) and direct LAN mobile URL.

## 4. Inbound Mesh Tasks & Safety
- When you receive a `[Mesh 任务]` prompt that includes a `任务 ID` and a `mesh_run({ peer: "local", ..., answers: "..." })` hint, execute the task and call that `mesh_run` to send back the concise result receipt.
- For replies (`[Mesh 回执]`), do NOT call `mesh_run` to reply again.
- Never bypass host approval dialogs or policy restrictions; if a tool returns `pendingApproval` or `needsConfirmation`, report it clearly to the user.
