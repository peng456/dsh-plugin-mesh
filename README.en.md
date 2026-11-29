# dsh-plugin-mesh — English quickstart

> Discover other DeepSeek Harness (dsh) instances on your network and dispatch tasks
> between machines in both directions. No pairing codes, no IP entry, no Tailscale
> client to install.

[中文完整文档](README.md) · [llms.txt](llms.txt) (machine-oriented facts) · [AGENTS.md](AGENTS.md) (for coding agents)

---

## What it is

A dsh plugin. Install it on two or more machines and the agents find each other on
the LAN, show up in a sidebar panel, and hand work to one another. The receiving
agent decides how to do it, and the result is dispatched back into **Tasks** —
dispatch only means "delivered", the result arrives on its own.

This is **agent-to-agent delegation**, not remote execution: you state the outcome,
the other agent runs the commands.

### Examples

| Scenario | You say | The peer agent does | You get |
|---|---|---|---|
| Compile on the PC | “Build the Windows target, send the artifact and errors.” | pulls, builds, collects | artifact path, exit code, errors |
| Deploy & verify on Android | “Install that build on the Android device, launch it, send a screenshot and logs.” | installs, launches, screenshots, logs | screenshot, key logs, launch status |
| Plugin adaptation | “On Windows, install the latest build, restart, confirm health reports the new version.” | upgrades, restarts, probes health | version, whether it took effect |

Chains work too: A sends to B to compile, B hands it to C to deploy, and the result
comes back to A. Each hop is just another `mesh_run` — no central scheduler.

When machines are not on the same network, an optional bundled userspace Tailscale
node (tsnet) provides a second channel. It is a separate Go binary, downloaded per
platform on first use — end users need neither a Go toolchain nor the Tailscale
client.

## Install

```bash
dsh plugin add dsh-plugin-mesh                 # 'desktop' profile: in DSH Desktop's own terminal
dsh plugin --profile web add dsh-plugin-mesh   # other profiles: a normal terminal works
```

From source: `git clone https://github.com/peng456/dsh-plugin-mesh && cd dsh-plugin-mesh && ./install.sh`

**Restart the dsh host afterwards** — plugins load at startup. You should then see a
**Mesh** entry in the sidebar.

## Three steps

1. Install on every machine.
2. Restart dsh on every machine.
3. Open the **Mesh** panel. Seeing another machine means it worked.

If the panel is empty, check in this order: (a) same LAN, (b) the peer also installed
and restarted, (c) the peer's firewall allows TCP `45917` and UDP `45892`. Multicast
is often blocked by routers — the panel's **Scan subnet** button works around that.

## What you get

- **Zero-config discovery** — UDP multicast heartbeat on `239.255.42.99:45892`, plus
  an active subnet scan when multicast is blocked.
- **Capability cards** — each machine reports its runtimes (Node / Python / Go /
  Docker / …), CPU cores, memory and GPU, so you can tell before dispatching whether
  a machine can do the job.
- **Bidirectional dispatch** — the peer's agent can dispatch results back; both sides
  compute the same conversation key independently, without negotiation.
- **Two channels with automatic failover** — LAN first, tsnet as backup (a free
  Tailscale account and an auth key are required; create one at
  <https://console.tailscale.com/admin/settings/keys>, and tick **Reusable**). The backup
  channel is actively probed even while the LAN is healthy, so it is known-good
  rather than assumed-good.
- **Traceable routing** — every task records why it went where it went, and why it
  failed if it did. Both are readable from the peer.
- **A demo that needs one machine** — the panel's **看演示 / demo** entry plays the
  whole dispatch → run → result loop locally (no network, no agent session, no
  tokens), so a single-machine user can see what it is for.

## Security defaults — read this

**Dispatch works out of the box, but a stranger's first task waits for your OK.**
By default (`requireApproval: true`) the first task from a machine you have not
allowed is held as `needs-approval` (HTTP 202) until you allow it in the panel; after
that it runs unprompted. For a zero-conf home LAN, set `requireApproval: false`.

Separately, the sensitive peer routes — `/mesh/v1/web-url` (GUI login token),
`/mesh/v1/diagnostics`, `/mesh/v1/tasks`, `/mesh/v1/file`, `/mesh/v1/peers` and the
GUI tunnel — require the pairing token to match **regardless of the pairing switch**;
only `health` and `hello` are public. So even with pairing off, a same-LAN stranger
cannot read your GUI token or diagnostics. See [`lib/route-policy.js`](lib/route-policy.js).

Discovery is intentionally public so you can see machines before deciding to talk to
them. On an untrusted network (café, dorm, office) also turn on pairing:

1. Flip the switch in the Mesh panel's **pairing** card — it takes effect immediately, no restart. (Writing `requirePairing: true` in `cordis.patch.yml` also works and pins it on, so the UI cannot turn it off.) A dispatch whose `x-dsh-mesh-token` header does not match this machine's secret is rejected with HTTP 403; discovery and health probes stay public.
2. Make the pairing secret identical on both machines (the Mesh panel has a field for it).

Note the token travels in a plain HTTP header: it guards against stray devices on
the network, not against a network sniffer. It lives in `~/.dsh/mesh/state.json`
(mode 0600) and is never included in the multicast card.

## Configuration

Override by id in the profile's `cordis.patch.yml`:

```yaml
- id: mesh
  config:
    requirePairing: true
    permissionPreset: workspace-write
```

`config:` is replaced **wholesale**, not merged — restate any keys you want to keep.
The full key list with defaults is in [`llms.txt`](llms.txt#configuration).

## Requirements

- A dsh host that can load cordis plugins with a client half (DSH Desktop, or `dsh web`).
- Node >= 20 for development. `@deepseek-ai/*` packages are supplied by the host.

## More

| | |
|---|---|
| Full documentation (Chinese) | [README.md](README.md) |
| Machine-oriented facts / config table | [llms.txt](llms.txt) |
| Guide for coding agents | [AGENTS.md](AGENTS.md) |
| Contributors (what each PR / issue changed) | [CONTRIBUTORS.md](CONTRIBUTORS.md) |
| Showcase page (Chinese) | https://peng456.github.io/dsh-plugin-mesh/ |
| Issues | https://github.com/peng456/dsh-plugin-mesh/issues |
| Contact | geekstartup@163.com |

---

## Contributors

This is not a one-person project. Much of 0.5.x came from other people's machines,
other people's stack traces, and other people's PRs:

| | |
|---|---|
| **[@sakikoTGW](https://github.com/sakikoTGW)** | **23 PRs**: Windows/Android platform fixes, the three-OS CI matrix, system identity and diagnostics, the card workbench, mobile layout, per-profile `mesh/` — the backbone of 0.5.0 |
| **[@geekstartup42](https://github.com/geekstartup42)** | #34 stopped multi-round tasks on one thread from being treated as receipts (0.5.22); #35 made `state.json` atomic and fail-closed (0.5.23) |
| **[@chengle0575](https://github.com/chengle0575)** | #22, the first external code fix attempt (a patch for issue #1) |
| **[@WinWindWing](https://github.com/WinWindWing)** | #1, the first external issue: dispatch never registered `threadState`, so results never landed in the originating session — where thread routing started |
| **[@sillywhalebot](https://github.com/sillywhalebot)** | #33, a second dispatch on the same thread treated as a receipt — exact repro steps, version, and the peer's prompt, which produced #34 |
| **[@kingofpantheon](https://github.com/kingofpantheon)** | #31, the proposal to give threads ownership metadata and read-only retrieval — the first to name the cross-talk problem |

Bots deserve a line too: **[@dependabot[bot]](https://github.com/apps/dependabot)** keeps the CI
dependencies current, and github-actions keeps test → publish → release running.

Per-contribution detail (which PR changed what, which issue led to which fix) is in
[`CONTRIBUTORS.md`](CONTRIBUTORS.md) (Chinese). To join the list: a PR, or a reproducible
issue, is enough.

---

## Sponsors

<a href="https://omdsh.dev/"><img src="https://omdsh.dev/assets/logo-orca.png" width="22" height="22" alt="Oh My DSH"></a> **[OMDSH](https://omdsh.dev/)** (Oh My DSH) · *Beyond the default.* · DeepSeek Harness developer community

Independent and unofficial; it sponsors the model tokens (compute) for this project. Website <https://omdsh.dev/>

Thanks, OMDSH. Sponsorship is support, not a purchase: everything here is free, and sponsorship unlocks no features.

---

MIT licensed. Not affiliated with DeepSeek.
