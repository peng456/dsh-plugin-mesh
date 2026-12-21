# Mesh Multi-Agent Dispatch Rules

- When the user starts a message with `@<machine>` or `@<machine>/<agent>` (or asks to dispatch a task to another machine/agent), call `mesh_peers` first (with `query` for fuzzy matching if needed). Never guess an ambiguous machine or agent name — list candidates for the user.
- Check each target agent's orthogonal status (`readiness`, `presence`, `delivery`, `hint`) returned by `mesh_peers`:
  - `ready` (`push` / `hook`): full-duplex, can wake immediately; use `mesh_run` (or `wait:false` + `mesh_wait` for long tasks).
  - `queue_only` (`standby` / `poll` / `busy`): half-duplex or busy; inform the user that the task will wait in the target inbox for manual pull or scheduled polling instead of waiting blindly until timeout.
- When you receive a `[Mesh 任务]` prompt that includes a `任务 ID` and a `mesh_run({ peer: "local", ..., answers: "..." })` hint, execute the task and call that `mesh_run` to send back the concise result receipt.
- For replies (`[Mesh 回执]`), do NOT call `mesh_run` to reply again.
- Never bypass host approval dialogs or policy restrictions; if a tool returns `pendingApproval` or `needsConfirmation`, report it clearly to the user.
