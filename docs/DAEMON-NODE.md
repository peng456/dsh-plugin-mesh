# daemon-node：把 mesh 节点搬进 daemon

## 目标

一个**独立于 DSH**的长驻进程（`lib/node/daemon-node.mjs`），一机一个，承担：

1. 本机 / 远端 agent 的消息中转（队列 + 认领租约 + 回执路由）；
2. agent 注册与可被发现（名片里带 agentId / 能力 / 版本）；
3. 发现其他机器与它们的 agent；
4. 发现方式与现插件一致：UDP 组播、主动扫描、手动对端、tailnet(tsnet)；
5. 自带 Web UI：节点/agent/队列可视化、消息流转 trace、发消息与测试入口。

DSH 插件退化成**唤醒桥**：订阅 daemon 的队列 → 用 `ctx.agents` 唤醒/resume
会话 → 把结果交回 daemon。

## 为什么不能一步到位

- **唤醒只能发生在 DSH 内部**：`agents.resume` / `followup` 是宿主服务，
  独立进程叫不动。daemon 必须把"该唤醒哪个会话"告诉桥，由桥执行并把回执送回。
- **一机一个 45917**：迁移期 daemon 与现役节点不能同时绑同一端口/组播 ID。
- **tsnet sidecar** 目前由插件管理（`lib/tsnet/manager.js`），归属需要决定。

## 分阶段

### Phase 1 —— shadow 节点（已落地）

`daemon-node.mjs`：默认 **45918** 端口、socket 名 `node-<id>-daemon.sock`、组播
**默认关闭**（`--announce` 才开）。可与现役 DSH 节点并存，互不抢端口。

已具备：agent 经 UDS 注册（复用 `registry`/`runtime`，语义与现节点一致：pending +
claim 租约 + ack）、`/mesh/v1/health`、`/mesh/v1/peers`、`/mesh/v1/task`
（**只做本机投递**；远端派发明确回 501，不假装送达）。

自测：`lib/_selftest-daemon-node.mjs`（注册 → 投递 → 拉取 → 认领 → ack、
health/peers 形状、远端 501）。

### Phase 2 —— 发现与远端派发（已落地，部分）

- [x] 手动对端：`--peer name=host:port`（也用于跨网段手填），复用 `discovery.note`；
- [x] 组播发现：`--announce` 打开（默认关，避免和现役节点抢广播）；
- [x] 配对码：`--secret` 或读 `state.json` 的 secret；`--require-pairing` 或
      `state.requirePairing` 打开时，除 health/hello 外一律要 `x-dsh-mesh-token`；
- [x] 远端派发：`POST /mesh/v1/task {peer:"<机器>"}` → 转发到对端（带配对码）；
      对端收到后按本机投递（payload.peer 置 "local"，避免二次转发回环）；
- [ ] 组播名片里的能力/agent 刷新已有（5s 一次），但 tsnet 通道、主动扫描、
      完整 route-policy（token/open 分级）还没搬 —— 切换前必须补齐。

自测：`_selftest-daemon-node.mjs` 覆盖「A 经手动对端把任务送到 B 的队列」、
「配对码错误明确失败（502）」、「开了配对码无 token 入站被 403」。

### Phase 3 —— 唤醒桥

- DSH 插件订阅 daemon：`subscribe(sessionId, agentId)`；daemon 有任务时发"唤醒请求"；
- 桥用 `agents.resume({ resumeSessionId })` 接回会话并注入；处理完把 `answers` 交回；
- 没有 DSH 在跑时，队列仍在 daemon 里排队（不丢），DSH 起来后补投。

### Phase 4 —— 切换

- daemon 先探活 45917/socket，拿不到才绑定（选主）；
- 插件改配置切到"桥模式"（`MESH_BRIDGE=1`），保留回滚：daemon 停掉，插件自建节点；
- UI 长驻在 daemon（`/mesh/v1/ui` 迁过去），DSH 面板保留跳转。

## 回滚

任一阶段都可以只停 daemon、把插件切回自建节点（现行为）。shadow 阶段不写任何
现有状态文件，也不绑 45917，风险最低。

## 已知约束

- 同一台机器上两个节点共用一个 machine-id 派生 nodeId：shadow 阶段用独立 id，
  Phase 4 切换后只保留一个。
- 队列目前落盘在 DSH 侧（`node-inbox.json`）；Phase 3 起改由 daemon 拥有，
  需要一次性迁移（或从空队列开始，旧消息留给旧节点处理完）。
