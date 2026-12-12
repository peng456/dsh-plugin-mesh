# AGENTS.md — operating guide for coding agents

This file is for AI agents working **on** this repository. If you only want to
**use** the plugin, read [`llms.txt`](./llms.txt) instead — it is short and factual.

Project: `dsh-plugin-mesh`, a cordis plugin for DeepSeek Harness (dsh). MIT.
Language note: `README.md` is Chinese and long (it contains design rationale and
post-mortems). This file is the English, task-oriented entry point.

---

## 1. What this codebase is

A dsh plugin has two halves that ship in one npm package:

| Half | Entry | Runs in |
|---|---|---|
| Host | `lib/index.js` | the dsh host process (Node) |
| Client | `client/client.js` | the browser/Electron renderer |

`client/client.js` is a **hand-written bundle**, not built by a bundler. It must
call `window.__ModuleLoader__.load({ id: "<package name>", factory })` and the `id`
must equal the package name exactly. It may only `require("react")` and
`require("react/jsx-runtime")`.

The plugin is mounted by `dsh.bundle.patch` → `cordis.patch.yml`, which does one
`insert` of `{ id: mesh, name: dsh-plugin-mesh }`. Client UI is declared by
`dsh.client.platform = "web"` plus an `exports["./client"]` entry.

There is a third, separate program: `sidecar/` is a **Go** binary that runs a
userspace Tailscale node (tsnet). It is compiled per platform, published as GitHub
release assets, and downloaded at runtime by `lib/tsnet/download.js`.

## 2. Iteration discipline — read this before your first slice

Time, people and upstream support are all uncertain here, and the surrounding stack
(models, SDKs, plugin formats) changes weekly. The only iteration style that survives
that is **AI drives AI, in small released steps, verified by use** — not by design
review up front.

A *slice* is one behaviour an agent can use this week. Not an architecture, not a
refactor with no user, not a plan written ahead of the work.

1. **A slice ships or it gets cut.** If it cannot go `check → test → live → release`
   in one sitting, shrink it until it can. Two unreleased behaviours stacked in the
   working tree is the failure this section exists to prevent: **WIP = 1**. If you
   find two behaviours uncommitted, split them into two commits before anything else.
2. **Live proof, not green tests.** Done means a real dispatch exercised it —
   `mesh_run` to another machine (Mac / `hos` / `文超-win`) or the two-instance dev
   host — and the receipt is quoted in the commit or release note:
   `receipt: Mac → hos · 1 mesh_run · 3.1s · session reused ✓`.
   `npm run check` only proves the file parses.
3. **Requirements come from agent usage.** Dispatch failures, inbox receipts and
   friction an agent actually hit outrank anything in a roadmap. A feature nobody
   dispatched is a hypothesis, not a feature.
4. **Reversible first.** A slice lands with its rollback path — atomic upgrade/rollback,
   a kill switch, or a flag whose default restores the old behaviour — and with proof
   the gate has teeth (hard constraint 7), in the same commit.
5. **Explore in parallel, promote only what is proven.** Volatile unknowns (new
   models, SDK shapes, plugin APIs) get probed by subagents or throwaway scripts;
   only results that survived the probe enter `main`.
6. **Patch bumps, dense cadence.** One behaviour, one version, one release-note line
   stating what an agent can now do. Never hold a release to accumulate changes.
7. **Delete as you go.** If a slice makes docs, flags or adapters wrong, it deletes
   them in the same commit. Stale instructions are bugs here (hard constraint 2).

Definition of done — all of it, not most of it:

```bash
npm run check     # always
npm test          # whenever shared code moved (~90 s, network-free)
npm run cadence   # rhythm check: commits/day, uncommitted age, release tags
# then a live dispatch, with the receipt quoted in the commit / release note
```

`npm run cadence` prints an idle streak. Two or more consecutive days with no
landing, or an uncommitted change older than two days, means the slice is too big
or nobody is finishing it — shrink it the same day.

Known anti-patterns from this repo's own history: "wired but not connected", a gate
that only exists in a comment, docs written before the code, and "should work" — the
git log is the counter-argument to all four.

The goal this serves: mesh should be the best way for agents to talk to each other
before AGI arrives. That is measured in dispatches that actually succeeded between
real agents, not in features on a roadmap.

---

## 3. Zero to running (development)

```bash
npm install                       # dev deps only; @deepseek-ai/* come from the host
npm run check                     # fast, always run this first
npm test                          # full suite, ~90 s, network-free
```

To run a real isolated host (two instances can discover each other on one machine):

```bash
MACHINE=meshdev PORT=45918 ./dev-setup.sh meshtest /tmp/dsh-mesh-dev
DSH_HOME=/tmp/dsh-mesh-dev ELECTRON_RUN_AS_NODE=1 \
  "/Applications/DSH Desktop.app/Contents/MacOS/DSH Desktop" \
  dev-boot.mjs --profile meshtest --port 8877 --no-open
```

`dev-setup.sh` copies the plugin into the profile's `node_modules`; a **symlink
will not work** — dsh's profile package resolver rejects packages whose realpath
is outside `<profile>/node_modules`.

`dev-boot.mjs` exists because `desktop-cli.js` only installs the profile package
resolver inside `app.asar`; this installation is unpacked, so the resolver has to
be installed manually.

The dev host's web server is **not** behind DSH Desktop's request gate, so
`/mesh/api/*` can be driven with curl there — production cannot (it returns 403
unless the request carries the renderer token).

## 4. Hard constraints — do not violate

1. **Never let a probe failure look like a negative fact.** `ENOENT` means "not
   installed"; a timeout means "we did not get an answer". These must stay
   distinguishable and visible (`probeErrors`, `runtimesIncomplete`,
   `routeDecision`, `dispatchError`). Collapsing them caused a real incident: a
   busy Mac reported "no runtimes installed".
2. **Never leave a documented command that does not exist.** The README is served
   verbatim on the npm page, and the plugin catalog explicitly checks descriptions
   against code. A made-up flag was caught in review.
3. **Changing a schema `.default()` is usually not enough.** `cordis.patch.yml` in
   the repo and in the user's profile pin values that override the default. Check
   all three:
   ```bash
   grep -rn "theKey" cordis.patch.yml ~/.dsh/profiles/*/cordis.patch.yml
   ```
4. **`config:` in a patch is replaced wholesale, not merged.** Adding one key
   without restating the others silently resets them to schema defaults.
5. **Verify side-effecting scripts by running them, not by `bash -n`.** A reference
   to an undefined `$REPO_ROOT` passed syntax checking and turned "delayed restart"
   into a silent no-restart. Use `scripts/restart-dsh.sh --check-only` to exercise
   the preflight without touching the running app.
6. **`node --check` cannot catch TDZ.** `scripts/check-tdz.mjs` exists for that;
   keep it in `npm run check`.
7. **Do not trust "it looks fine".** This project has repeatedly shipped
   "wired but not actually connected" changes (a gate that was only mentioned in a
   comment, `install.sh` not copying `scripts/`, a placeholder that hid a missing
   file). When you add a gate, prove it has teeth: break the input and watch it fail.
8. **No runtime dependencies that need build scripts.** Installing must be plain
   unpacking. 0.5.6–0.5.20 pulled `ssh2` into `dependencies`; its `install: node
   install.js` script made the **whole install fail on iPad** (DSH Go):
   `[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: cpu-features, ssh2`, while
   0.5.5 (zero deps) installed clean in the same installer. `optionalDependencies`
   does **not** help — same error. Optional features (SSH/`ssh2`) must be lazily
   `require()`d with an actionable message when absent. `scripts/check-install-safe.mjs`
   enforces this in `npm run check`.
   The optional feature is now *shipped*, not depended on: `lib/vendor/ssh2`
   is a script-free, pure-JS copy produced by `scripts/vendor-ssh2.mjs` (upstream
   `install.js` / `binding.gyp` / `src/` stripped, tarball sha256 pinned). It unpacks
   like any other file, so hosts that refuse build scripts get SSH too. Never add the
   real `ssh2` back to `dependencies`, and never edit `lib/vendor/**` by hand —
   `npm run check:vendor` recomputes its hashes offline and rejects install scripts.

## 5. Architecture map

```
lib/index.js          host half: config schema, discovery orchestration, peer HTTP
                      server, agent tools, UI routes, inbound task routing, wake logic
lib/discovery.js      UDP multicast registry, endpoint-level liveness, fingerprint claim
lib/scan.js           active subnet scan
lib/identity.js       persistent UUID + OS machine fingerprint (claim only)
lib/conversation.js   conversation key + reply target (both sides compute independently)
lib/capabilities.js   runtime/GPU/capability collection, sanitising, staleness
lib/prompt.js         task prompt text generation (pure, unit-tested)
lib/at-mention.js     chat-window `@machine` parsing + rewritten prompt (pure, unit-tested)
lib/switch.js         one-click shutdown resolver (pure, unit-tested): state.json `shutdown`
lib/update.js         version comparison + npm registry lookup (pure + injectable fetch, unit-tested)
lib/upgrade.js        one-click upgrade: sha512 verify, tar extract, loadability gate, atomic swap (unit-tested)
lib/tsnet/            sidecar download/verify, per-channel process manager, tailnet HTTP bridge,
                      channel-list resolution (channels.js, pure and unit-tested)
client/client.js      renderer: sidebar icon + Mesh panel, hand-written bundle
sidecar/              Go: tsnet node + control HTTP API + port forwarding
scripts/              build/release/verify/push/submit tooling
docs/                 GitHub Pages showcase site
```

Key data flow for an inbound task: `POST /mesh/v1/task` → `handleInboundTask` →
`classifyInbound` (gates: noWake, min length, greeting, per-thread cap, cooldown) →
reuse the session bound to the conversation key, or create one via `wakeAgent` →
inject the prompt → the peer's agent replies by calling `mesh_run`.

## 6. Test map

| Suite | Command | Covers |
|---|---|---|
| Core / tsnet | `npm run selftest` | discovery, multi-channel endpoints, channel resolution, conversation keys, stall detection (76) |
| Capabilities | `npm run selftest:caps` | sanitising, GPU parsing, retry-on-timeout, claim rules (72) |
| Client render | `npm run selftest:client` | bundle loads, `apply()` registers slots, component output, kill-switch rows + overview bar, chat-window @ source (72) |
| Prompt | `npm run selftest:prompt` | reply target must be a machine name, not `machine/user`; results must not carry noWake (16) |
| Chat-window @ | `npm run selftest:at` | leading `@machine` parsing, name-with-spaces matching, failure wording (19) |
| Chat-window @ (host) | `npm run selftest:at:host` | real `agent/pre-step` → loopback POST, dedupe, offline/ambiguous/closed failures, inbound gate bypass for human tasks (17) |
| Reply hint | `npm run selftest:replyhint` | tasks handed to client agents carry `peer`/`answers` reply instructions; local vs remote, no hint on replies, missing id (7) |
| Kill switch | `npm run selftest:switch` | shutdown merge rules: `off` defaults to true, `all` closes both scopes, strict booleans only (15) |
| Update check | `npm run selftest:update` | version compare/prerelease, registry fallback, "failure is not up-to-date" (22) |
| One-click upgrade | `npm run selftest:upgrade` | integrity, tar paths, change classification, atomic swap/rollback (26) |
| `ssh2` resolution | `npm run selftest:sshdep` | precedence (local install > vendored copy), the vendored copy really gets used, "not installed" is said with a fix command and never as "peer rejected our key" |
| Live upgrade verify | `npm run selftest:verify-live` (judge self-test, in `npm test`) · `npm run verify:upgrade-live` (manual, needs a running host) | the process really runs the version on disk: `/mesh/v1/diagnostics` vs `package.json`, no drift, `state.json` healthy, pid stable, no restart job left. "Did not answer" and "403 pairing" stay distinguishable from "version mismatch" |

`lib/_selftest-newsession.mjs` is a manual end-to-end check that needs a dev host
running; it is deliberately not part of `npm test` because it creates real agent
sessions (costs tokens).

Everything in `npm test` is **network-free** — the discovery self-test uses a
private multicast group so it cannot pollute a real LAN.

## 7. Releasing

**Normal path: merge to `main` and stop touching it.** `.github/workflows/release.yml`
tests, decides the version from the commit message, bumps `package.json` +
`lib/index.js`, publishes to npm with provenance, tags `plugin-v<version>`, and
creates the GitHub release with the source tarball. Docs-only commits
(`docs:`/`chore:`/`ci:`/`test:`/`style:`/`build:`) deliberately do **not** release.

```bash
npm run release:plan            # what would the pipeline do? (no network, no writes)
npm run release:plan -- --since HEAD~5 --npm-latest 0.3.33
npm run release:plan -- --bump patch --apply   # bump locally instead of by hand
```

If you must release from this machine (offline, or the pipeline is broken):

```bash
npm run check && npm test
./scripts/release-plugin.sh --publish   # tarball -> GitHub release -> LAN mirror
npm publish                           # npm; publishConfig pins the public registry
```

Then upgrade other machines with the command printed by `release-plugin.sh`.
If the dsh host is on this machine, `scripts/restart-dsh.sh --install [delay]`
restarts it from launchd so the restart survives killing the app.

Notes:
- **Never hand-edit the version.** Two places must agree (`package.json` and the
  `VERSION` constant in `lib/index.js`); `scripts/release-plan.mjs --apply` writes
  both, and `check-version.mjs` rejects a mismatch.
- The bump rule lives in `scripts/release-plan.mjs` and is unit-tested
  (`scripts/_selftest-release-plan.mjs`). Change the rule *and* the test together.
- `scripts/check-tarball.mjs` validates the **published artifact**, not the source
  tree, because `files` in `package.json` decides what users actually get.
- npm's "staged publishing" makes a new version appear in metadata before its
  tarball is downloadable. Do not declare success until the tarball returns 200 —
  the workflow already polls for this; if you publish by hand, poll manually.
- Keep `llms.txt` and `docs/llms.txt` identical: `npm run check` verifies it.
- Anything non-obvious about the pipeline (state machine, retries, rollback,
  branch-protection caveat) belongs in `docs/RELEASE.md`, not in this file.

## 8. Things that will waste your time if you do not know them

- **Android has no `/tmp`** (read-only root). Use `$TMPDIR`.
- **GUI-launched dsh inherits a minimal `PATH`**; runtime probes must augment it.
- **Windows**: `%LOCALAPPDATA%\Microsoft\WindowsApps` is full of zero-byte Store
  alias stubs — it must not be treated as evidence that a runtime exists.
- **git-over-https to github.com is blocked on the author's network.** Use
  `scripts/push-via-api.py` (exact commit replication via the REST API) instead of
  `git push`.
- **`github.io` reachability varies** in mainland China.
- The author's machines: a Mac (this repo), `hos` (Android), `文超-win` (Windows).
  Tasks are dispatched between them with `mesh_run`.

## 9. Contact

geekstartup@163.com · https://github.com/peng456/dsh-plugin-mesh/issues
