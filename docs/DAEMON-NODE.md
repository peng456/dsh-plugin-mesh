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
- [x] 回执路由：taskId → 回给谁（outbound/inbound/local 三类）；对端回执经
      `replyTo` 转回，本机回执入发起 agent 队列。实测 A→B→A 全链路。
- [x] 主动扫描：`--scan`（默认关，`--scan-interval` 可调），复用 `scan.js`，
      命中即 `discovery.note` —— 组播被挡时的兜底；
- [x] route-policy 对齐：health/hello 公开、**peers 永远要 token**、task 仅在配对
      打开时要 token（与 `lib/route-policy.js` 同构）；
- [x] 状态页：daemon 自己提供 `/mesh/v1/ui` 与 `/ui/data`（同一份 ui.html；
      数据来自 daemon 的 agents/peers/队列 + 最近 200 条入站出站缓冲）
- [x] tsnet 归属定了：**不搬**。通道配置与 UI 都在插件（`/mesh/api/tsnet/*`），
      sidecar 转发目标是 `discovery.port` —— 桥接模式下 discovery 由 daemon 快照
      提供（port=45917），所以 tailnet 流量自然落到 daemon，无需迁移。

自测：`_selftest-daemon-node.mjs` 覆盖「A 经手动对端把任务送到 B 的队列」、
「配对码错误明确失败（502）」、「开了配对码无 token 入站被 403」。

### Phase 3 —— 唤醒桥（传输层已落地）

- `lib/node/bridge.mjs`：DSH 侧的桥传输 —— 连 daemon 的 UDS、注册 agent、
  claim 任务、回调 `onTask`、用 `answers` 回执；**不 import 宿主**，可独立测；
- 实测：A 派任务 → B 上的 bridge 认领 → 回调回执 → A 的发起 agent 收到（10 条自测）；
- [x] 插件侧接入：`lib/node/remote-node.mjs` 把 daemon 伪装成 nodeRuntime；
      `index.js` 在 `bridgeSocket` 非空时**不自建节点**，改为：
      · nodeRuntime = createRemoteNode(daemon socket)
      · startBridge({ agentId:"dsh:default" }) → 任务到达调 deliverToLocalDsh
        （走现有「live 注入 → resume → 新建」逻辑），回执由 agent 用 mesh_run
      · 开关：插件配置 `bridgeSocket`，或环境变量 `MESH_BRIDGE_SOCKET`
      · 留空 = 现行为（自建节点），可随时回滚

启用步骤（灰度）：

1. `node .../daemon-node.mjs --profile desktop --announce`
2. 在 profile 的 `cordis.patch.yml` 里给 mesh 的 config 加
   `bridgeSocket: /Users/…/.dsh/profiles/desktop/mesh/node-<id>-daemon.sock`
   （注意：patch 的 `config:` 是整体替换，其它键要原样保留）
3. 重启 DSH；日志里应出现「桥接模式」与 `[bridge] 已注册`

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

## 与 0.5.27 老客户端的兼容（0.5.89）

老客户端（dsd-mesh 0.5.27 及更早）有四条硬契约，daemon 全部兼容：

| 环节 | 老端判据 | daemon 的做法 |
|---|---|---|
| 组播收件 | `app === "dsh-mesh"` | **双心跳**：一个周期发两份名片（daemon 版 + legacy 版，legacy 用旧 id/machine） |
| 记录准入 | app/id/v/proto | legacy 名片 `app:"dsh-mesh"`、`v:2`、`proto:"dsh-mesh"`、id 沿用升级前 manifest 的 nodeId（16 位 hex）、machine 沿用 state.json |
| 主动扫描 | `/health` 的 `app === "dsh-mesh"` | `/mesh/v1/health` **默认返回 legacy 形状**；新客户端用 `?v=2` 或 `Accept: application/vnd.dsh-mesh.v2+json` 取 daemon 形状 |
| 派发 | 9 字段、无 agent | 无 `X-Dsh-Mesh-Proto: 2` 头时缺省 `toAgent = "dsh:default"`；带该头才严格校验多 agent |
| 回读 | `GET /mesh/v1/tasks` | 已提供 `{ok:true, tasks:[…]}` |
| 握手 | `/mesh/v1/hello` 只读 ok/id/machine/requirePairing | 保持兼容 |

注意：老端仍只扫自己网卡的 /24，热点/蜂窝场景组播可能收不到；**主动扫描是主路**，
daemon 保证同网段 + legacy 名片即可被发现。
